/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { Event, Topic, Source, Entity, SourceReference } from '../types/sinal';
import { dedupInFlight, fetchWithTimeoutAndRetry, invalidateRequestCache, swrFetch } from './requestCache';
import { performanceMonitor } from './performanceMonitor';

const EVENT_COLUMNS = 'id, title, summary, what_happened, why_it_matters, category, published_at, updated_at, image_url, relevance_score';
const EVENT_SOURCE_COLUMNS = 'event_id, source_id, source_name, domain, logo_url, headline, url, published_at';
const TOPIC_COLUMNS = 'id, name, slug, description, icon, image_url, is_active, is_featured';
const TOPIC_COLUMNS_LEGACY = 'id, name, slug, description';
const SOURCE_COLUMNS = 'id, name, slug, domain, logo_url, country_code, language_code, authority_score, is_active';
const ENTITY_COLUMNS = 'id, type, name, slug, description, image_url, website_url, country_code, is_verified, is_active';

const TOPIC_PALETTE = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899', '#06b6d4', '#6366f1', '#14b8a6'];
function deriveTopicBrandColor(slugOrName: string): string {
  const key = String(slugOrName || 'tema').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return TOPIC_PALETTE[hash % TOPIC_PALETTE.length];
}

function mapTopicRow(t: any): Topic {
  const slug = String(t.slug || t.name || t.id || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return {
    id: String(t.id),
    name: t.name,
    slug: t.slug || slug,
    description: t.description || '',
    category: 'Tema',
    icon: t.icon ?? null,
    imageUrl: t.image_url ?? null,
    isActive: typeof t.is_active === 'boolean' ? t.is_active : true,
    isFeatured: typeof t.is_featured === 'boolean' ? t.is_featured : false,
    isFollowed: false,
    brandColor: deriveTopicBrandColor(t.slug || t.name || ''),
    recentEventsCount: typeof t.recentEventsCount === 'number' ? t.recentEventsCount : undefined
  };
}

function isTopicSchemaColumnError(error: any): boolean {
  const msg = String(error?.message || error?.details || '');
  return error?.code === '42703' || /column .* does not exist|schema cache/i.test(msg);
}

async function querySupabaseActiveTopics() {
  const primary = await supabase
    .from('topics')
    .select(TOPIC_COLUMNS)
    .or('is_active.is.null,is_active.eq.true')
    .order('name');
  if (!primary.error || !isTopicSchemaColumnError(primary.error)) {
    return primary;
  }
  return supabase
    .from('topics')
    .select(TOPIC_COLUMNS_LEGACY)
    .order('name');
}

function mapEntityRow(e: any): Entity {
  const normType = String(e.type || 'company').trim().toLowerCase();
  const type: Entity['type'] =
    normType === 'person' ? 'person' : normType === 'organization' ? 'organization' : 'company';
  const resolvedImage = e.image_url || undefined;
  const resolvedWebsite = e.website_url || e.website || undefined;
  const defaultBrandColor =
    type === 'person' ? '#8b5cf6' : type === 'organization' ? '#3b82f6' : '#10b981';

  return {
    id: String(e.id),
    name: e.name,
    slug: e.slug || undefined,
    type,
    description: e.description || '',
    website: resolvedWebsite,
    imageUrl: resolvedImage,
    avatarUrl: type === 'person' ? resolvedImage : undefined,
    logoUrl: resolvedImage,
    isFollowed: false,
    brandColor: defaultBrandColor
  };
}

function mapSourceRow(s: any): Source {
  return {
    id: String(s.id),
    name: s.name,
    slug: s.slug || undefined,
    domain: s.domain,
    category: s.category || 'Notícias',
    logoUrl: s.logo_url || undefined,
    isFollowed: false,
    brandColor: '#64748b'
  };
}

function mapEventRow(row: any, sourcesMap: Record<string, SourceReference[]>): Event {
  const attachedSources = sourcesMap[row.id] || [];
  const sourceCount = attachedSources.length;

  return {
    id: row.id,
    title: row.title,
    summary: row.summary,
    whatHappened: row.what_happened || row.summary,
    whyItMatters: row.why_it_matters || '',
    category: row.category || 'Geral',
    publishedAt: row.published_at,
    updatedAt: row.updated_at,
    imageUrl: row.image_url || undefined,
    relevanceScore: row.relevance_score || 90,
    relativeTime: 'Recente',
    sourceCountText: sourceCount > 0 ? `${sourceCount} fontes cruzadas` : 'Fonte verificada',
    entities: [],
    topics: [
      {
        id: `top-${row.id}`,
        name: row.category || 'Geral',
        slug: (row.category || 'geral').toLowerCase().replace(/\s+/g, '-'),
        description: 'Tópico monitorado',
        category: row.category || 'Geral',
        isFollowed: false
      }
    ],
    sources: attachedSources,
    timeline: [
      {
        id: `tl-${row.id}-1`,
        date: 'Data do fato',
        time: new Date(row.published_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
        title: 'Publicação e monitoramento',
        description: 'Fato registrado no banco de dados central do FatosBR.'
      }
    ]
  };
}

export interface CatalogFetchResult {
  entities: Entity[];
  sources: Source[];
  topics?: Topic[];
  unavailable?: boolean;
  partial?: boolean;
  degraded?: string[];
  warning?: string;
  error?: string;
  code?: string;
}

interface ProxyCatalogPayload {
  entities?: Entity[];
  sources?: Source[];
  topics?: Topic[];
  unavailable?: boolean;
  partial?: boolean;
  degraded?: string[];
  warning?: string;
  error?: string;
  code?: string;
}

export type FeedModeOption = 'home' | 'explore' | 'following' | 'trending';

export interface EventsPageOptions {
  limit?: number;
  offset?: number;
  cursor?: string | null;
  mode?: FeedModeOption;
  sort?: 'recent' | 'relevance' | 'personalized';
  category?: string;
  topic?: string;
  q?: string;
  entityId?: string;
  sourceId?: string;
  updatedOnly?: boolean;
  includeExploreFacets?: boolean;
  signal?: AbortSignal;
}

export interface EventsPageResult {
  events: Event[];
  hasMore: boolean;
  nextCursor?: string | null;
  mode?: FeedModeOption;
  personalized?: boolean;
  coldStart?: boolean;
  exploreFacets?: import('../types/sinal').ExploreFacetsDto;
  isEmpty?: boolean;
  unauthorized?: boolean;
  error?: string;
}

const viewedThrottleMap = new Map<string, number>();
const VIEWED_THROTTLE_MS = 20_000;

async function getBearerAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (isSupabaseConfigured) {
    try {
      const { data } = await supabase.auth.getSession();
      const token = data?.session?.access_token;
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {}
  }
  return headers;
}

async function fetchCatalogFromProxy(): Promise<ProxyCatalogPayload> {
  const result = await swrFetch('catalog:proxy', 45_000, async (): Promise<ProxyCatalogPayload> => {
    const start = performance.now();
    try {
      const res = await fetchWithTimeoutAndRetry('/api/proxy/catalog', { timeoutMs: 8000, retries: 1 }).catch(() => null);
      performanceMonitor.trackApiCall('/api/proxy/catalog', performance.now() - start, res?.status || 0);
      if (res) {
        let payload: any = null;
        try {
          payload = await res.json();
        } catch {
          payload = null;
        }
        if (res.ok && payload && !payload.error) {
          return payload as ProxyCatalogPayload;
        }
        return {
          unavailable: true,
          code: payload?.code || (res.status >= 500 ? 'CATALOG_UNAVAILABLE' : undefined),
          error: payload?.error || `Falha HTTP ${res.status} ao consultar catálogo.`
        };
      }
    } catch {}
    return {
      unavailable: true,
      code: 'CATALOG_UNAVAILABLE',
      error: 'Não foi possível conectar ao serviço de catálogo.'
    };
  });

  if (result?.unavailable) {
    invalidateRequestCache('catalog:proxy');
  }
  return result || {};
}

export const eventService = {
  /**
   * Busca paginada canônica de acontecimentos (suporta modos, filtros, cursor opaco V2 e AbortSignal).
   * Regra crítica V2.7: Se o proxy responder HTTP 200 com `events: []` legítimo, nunca polui
   * a resposta com fallback global não filtrado.
   */
  async getEventsPage(options?: EventsPageOptions): Promise<EventsPageResult> {
    const limit = Math.max(1, Math.min(50, options?.limit ?? 30));
    const offset = Math.max(0, options?.offset ?? 0);
    const params = new URLSearchParams();
    params.set('limit', String(limit));
    if (options?.cursor) {
      params.set('cursor', options.cursor);
    } else {
      params.set('offset', String(offset));
    }
    if (options?.mode) params.set('mode', options.mode);
    if (options?.sort) params.set('sort', options.sort);
    if (options?.topic) params.set('topic', options.topic);
    const topicFilter = options?.topic || (options?.category && options.category !== 'Todos' ? options.category : '');
    if (topicFilter) params.set('category', topicFilter);
    if (options?.q && options.q.trim()) params.set('q', options.q.trim());
    if (options?.entityId) params.set('entityId', options.entityId);
    if (options?.sourceId) params.set('sourceId', options.sourceId);
    if (options?.updatedOnly) params.set('updatedOnly', 'true');
    if (options?.includeExploreFacets) params.set('includeExploreFacets', 'true');

    const headers = await getBearerAuthHeaders();
    const authFingerprint = headers.Authorization ? headers.Authorization.slice(-12) : 'anon';
    const cacheKey = `events:page:${authFingerprint}:${params.toString()}`;

    const runRequest = async (): Promise<EventsPageResult> => {
      try {
        const start = performance.now();
        const proxyUrl = `/api/proxy/events?${params.toString()}`;
        const proxyRes = await fetchWithTimeoutAndRetry(proxyUrl, {
          timeoutMs: 9000,
          retries: options?.signal ? 0 : 1,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          signal: options?.signal,
        }).catch((err) => {
          if (err?.name === 'AbortError') throw err;
          return null;
        });

        performanceMonitor.trackApiCall('/api/proxy/events', performance.now() - start, proxyRes?.status || 0);

        if (proxyRes) {
          if (proxyRes.status === 401) {
            return {
              events: [],
              hasMore: false,
              nextCursor: null,
              mode: options?.mode,
              isEmpty: true,
              unauthorized: true,
              error: 'Faça login para acessar este feed personalizado.',
            };
          }

          if (proxyRes.ok) {
            const body = await proxyRes.json();
            const list = Array.isArray(body?.events) ? body.events : [];
            return {
              events: list,
              hasMore: Boolean(body?.hasMore),
              nextCursor: body?.nextCursor || null,
              mode: (body?.mode as FeedModeOption) || options?.mode,
              personalized: Boolean(body?.personalized),
              coldStart: Boolean(body?.coldStart),
              exploreFacets: body?.exploreFacets,
              isEmpty: list.length === 0,
            };
          }
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          throw err;
        }
      }

      // Nunca usar fallback sem filtro para modos autenticados/filtrados se o backend não estiver disponível
      if (
        options?.mode === 'following' ||
        options?.q ||
        options?.entityId ||
        options?.sourceId ||
        options?.updatedOnly
      ) {
        return {
          events: [],
          hasMore: false,
          nextCursor: null,
          mode: options?.mode,
          isEmpty: true,
          error: 'Não foi possível carregar este filtro no momento.',
        };
      }

      if (!isSupabaseConfigured) {
        return { events: [], hasMore: false, nextCursor: null, isEmpty: true };
      }

      try {
        const { data: eventsData, error } = await supabase
          .from('events')
          .select(EVENT_COLUMNS)
          .order('published_at', { ascending: false })
          .range(offset, offset + limit);

        if (error || !eventsData || eventsData.length === 0) {
          return { events: [], hasMore: false, nextCursor: null, isEmpty: true };
        }

        const hasMore = eventsData.length > limit;
        const pageRows = hasMore ? eventsData.slice(0, limit) : eventsData;
        const eventIds = pageRows.map((e) => e.id);
        const sourcesMap: Record<string, SourceReference[]> = {};

        try {
          const { data: sourcesData } = await supabase
            .from('event_sources')
            .select(EVENT_SOURCE_COLUMNS)
            .in('event_id', eventIds);

          if (sourcesData && sourcesData.length > 0) {
            sourcesData.forEach((row: any) => {
              if (!sourcesMap[row.event_id]) {
                sourcesMap[row.event_id] = [];
              }
              sourcesMap[row.event_id].push({
                id: `${row.event_id}-${row.source_id}`,
                sourceName: row.source_name,
                domain: row.domain,
                logoUrl: row.logo_url || undefined,
                headline: row.headline,
                url: row.url,
                publishedAt: row.published_at
              });
            });
          }
        } catch {}

        return {
          events: pageRows.map((row: any) => mapEventRow(row, sourcesMap)),
          hasMore,
          nextCursor: null,
          isEmpty: pageRows.length === 0,
        };
      } catch {
        return { events: [], hasMore: false, nextCursor: null, isEmpty: true };
      }
    };

    if (options?.signal) {
      return runRequest();
    }
    return dedupInFlight(cacheKey, runRequest);
  },

  /**
   * Busca a lista de acontecimentos (Events) cadastrados no Supabase com suas fontes e entidades reais
   */
  async getEvents(options?: EventsPageOptions): Promise<Event[]> {
    const page = await this.getEventsPage(options);
    return page.events;
  },

  /**
   * Persiste leitura de um acontecimento (`POST /api/proxy/events` action: `mark_viewed`)
   * com deduplicação local (20s) + server-side em `user_viewed_events`.
   */
  async recordEventViewed(
    eventId: string,
    eventUpdatedAt?: string | null
  ): Promise<{ success: boolean; throttled?: boolean; viewedAt?: string }> {
    if (!eventId) return { success: false };

    const now = Date.now();
    const lastRecorded = viewedThrottleMap.get(eventId) || 0;
    if (now - lastRecorded < VIEWED_THROTTLE_MS) {
      return { success: true, throttled: true };
    }
    viewedThrottleMap.set(eventId, now);

    try {
      const headers = await getBearerAuthHeaders();
      if (!headers.Authorization) {
        return { success: false };
      }
      const res = await fetchWithTimeoutAndRetry('/api/proxy/events', {
        method: 'POST',
        timeoutMs: 6000,
        retries: 0,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          action: 'mark_viewed',
          eventId,
          eventUpdatedAt: eventUpdatedAt || undefined,
        }),
      }).catch(() => null);

      if (!res || !res.ok) {
        return { success: false };
      }
      const data = await res.json().catch(() => ({}));
      return {
        success: Boolean(data?.success ?? true),
        throttled: Boolean(data?.throttled),
        viewedAt: data?.viewedAt,
      };
    } catch {
      return { success: false };
    }
  },

  /**
   * Oculta ou reexibe acontecimento para o usuário autenticado (`user_hidden_events`).
   */
  async toggleHideEvent(
    eventId: string,
    action: 'toggle_hide' | 'hide_event' | 'unhide_event' = 'hide_event'
  ): Promise<{ success: boolean; hidden?: boolean; error?: string }> {
    if (!eventId) return { success: false, error: 'eventId inválido' };
    try {
      const headers = await getBearerAuthHeaders();
      if (!headers.Authorization) {
        return { success: false, error: 'Faça login para ocultar acontecimentos.' };
      }
      const res = await fetchWithTimeoutAndRetry('/api/proxy/events', {
        method: 'POST',
        timeoutMs: 6000,
        retries: 0,
        headers: {
          'Content-Type': 'application/json',
          ...headers,
        },
        body: JSON.stringify({
          action,
          eventId,
        }),
      }).catch(() => null);

      if (!res || !res.ok) {
        return { success: false, error: 'Não foi possível atualizar visibilidade do acontecimento.' };
      }
      const data = await res.json().catch(() => ({}));
      invalidateRequestCache('events:page:');
      return {
        success: Boolean(data?.success ?? true),
        hidden: typeof data?.hidden === 'boolean' ? data.hidden : action !== 'unhide_event',
      };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Erro de rede ao ocultar acontecimento.' };
    }
  },

  /**
   * Busca tópicos cadastrados no banco com deduplicação e SWR curto (60s)
   */
  async getTopics(): Promise<Topic[]> {
    const proxyCatalog = await fetchCatalogFromProxy();
    if (
      !proxyCatalog.unavailable &&
      !(proxyCatalog.degraded || []).includes('topics') &&
      Array.isArray(proxyCatalog.topics)
    ) {
      return proxyCatalog.topics;
    }

    if (!isSupabaseConfigured) {
      return Array.isArray(proxyCatalog.topics) ? proxyCatalog.topics : [];
    }

    return swrFetch('catalog:topics', 60_000, async () => {
      try {
        const { data, error } = await querySupabaseActiveTopics();
        if (error || !data) return [];
        return data.map(mapTopicRow);
      } catch {
        return [];
      }
    });
  },

  /**
   * Busca entidades, fontes e tópicos canônicos preservando diagnósticos de indisponibilidade (503)
   * e degradação parcial (`partial: true`) para exibição segura na interface.
   */
  async getCatalogDetailed(options?: { forceRefresh?: boolean }): Promise<CatalogFetchResult> {
    if (options?.forceRefresh) {
      invalidateRequestCache('catalog:');
    }

    const proxyCatalog = await fetchCatalogFromProxy();
    if (!proxyCatalog.unavailable) {
      const entities = Array.isArray(proxyCatalog.entities) ? proxyCatalog.entities : [];
      const sources = Array.isArray(proxyCatalog.sources) ? proxyCatalog.sources : [];
      const topics = Array.isArray(proxyCatalog.topics) ? proxyCatalog.topics : [];
      const partial = Boolean(proxyCatalog.partial);
      const degraded = Array.isArray(proxyCatalog.degraded) ? proxyCatalog.degraded : undefined;
      return {
        entities,
        sources,
        topics,
        partial,
        degraded,
        warning:
          proxyCatalog.warning ||
          (partial
            ? 'Parte do catálogo está temporariamente indisponível. Alguns itens podem não aparecer.'
            : undefined),
        code: proxyCatalog.code
      };
    }

    if (isSupabaseConfigured) {
      try {
        const [entitiesRes, sourcesRes, topicsRes] = await Promise.all([
          supabase
            .from('entities')
            .select(ENTITY_COLUMNS)
            .or('is_active.is.null,is_active.eq.true')
            .order('name'),
          supabase
            .from('news_sources')
            .select(SOURCE_COLUMNS)
            .or('is_active.is.null,is_active.eq.true')
            .order('name'),
          querySupabaseActiveTopics()
        ]);

        const entitiesOk = !entitiesRes.error && Array.isArray(entitiesRes.data);
        const sourcesOk = !sourcesRes.error && Array.isArray(sourcesRes.data);
        const topicsOk = !topicsRes.error && Array.isArray(topicsRes.data);

        if (entitiesOk || sourcesOk || topicsOk) {
          const entities = entitiesOk ? entitiesRes.data!.map(mapEntityRow) : [];
          const sources = sourcesOk ? sourcesRes.data!.map(mapSourceRow) : [];
          const topics: Topic[] = topicsOk ? topicsRes.data!.map(mapTopicRow) : [];
          const degraded: string[] = [];
          if (!entitiesOk) degraded.push('entities');
          if (!sourcesOk) degraded.push('sources');
          if (!topicsOk) degraded.push('topics');
          const partial = degraded.length > 0;
          return {
            entities,
            sources,
            topics,
            partial,
            degraded: partial ? degraded : undefined,
            warning: partial
              ? 'Parte do catálogo está temporariamente indisponível. Exibindo dados parciais.'
              : undefined
          };
        }

        return {
          entities: [],
          sources: [],
          topics: [],
          unavailable: true,
          code: proxyCatalog.code || 'CATALOG_UNAVAILABLE',
          error:
            entitiesRes.error?.message ||
            sourcesRes.error?.message ||
            topicsRes.error?.message ||
            proxyCatalog.error ||
            'Catálogo temporariamente indisponível.'
        };
      } catch (err: any) {
        return {
          entities: [],
          sources: [],
          topics: [],
          unavailable: true,
          code: proxyCatalog.code || 'CATALOG_UNAVAILABLE',
          error: err?.message || proxyCatalog.error || 'Catálogo temporariamente indisponível.'
        };
      }
    }

    return {
      entities: [],
      sources: [],
      topics: [],
      unavailable: true,
      code: proxyCatalog.code || 'CATALOG_UNAVAILABLE',
      error: proxyCatalog.error || 'Catálogo temporariamente indisponível.'
    };
  },

  /**
   * Busca fontes canônicas (public.news_sources com logo_url do Supabase Storage).
   */
  async getSources(): Promise<Source[]> {
    const result = await swrFetch('catalog:sources', 60_000, async () => {
      const proxyCatalog = await fetchCatalogFromProxy();
      if (!proxyCatalog.unavailable && Array.isArray(proxyCatalog.sources)) {
        return proxyCatalog.sources;
      }

      if (isSupabaseConfigured) {
        try {
          const { data: newsSourcesData, error } = await supabase
            .from('news_sources')
            .select(SOURCE_COLUMNS)
            .or('is_active.is.null,is_active.eq.true')
            .order('name');

          if (!error && Array.isArray(newsSourcesData)) {
            return newsSourcesData.map(mapSourceRow);
          }
        } catch {}
      }

      return null;
    });

    if (result === null) {
      invalidateRequestCache('catalog:sources');
      return [];
    }
    return result;
  },

  /**
   * Busca entidades canônicas (public.entities com image_url do Supabase Storage).
   */
  async getEntities(): Promise<Entity[]> {
    const result = await swrFetch('catalog:entities', 60_000, async () => {
      const proxyCatalog = await fetchCatalogFromProxy();
      if (!proxyCatalog.unavailable && Array.isArray(proxyCatalog.entities)) {
        return proxyCatalog.entities;
      }

      if (isSupabaseConfigured) {
        try {
          const { data, error } = await supabase
            .from('entities')
            .select(ENTITY_COLUMNS)
            .or('is_active.is.null,is_active.eq.true')
            .order('name');

          if (!error && Array.isArray(data)) {
            return data.map(mapEntityRow);
          }
        } catch {}
      }

      return null;
    });

    if (result === null) {
      invalidateRequestCache('catalog:entities');
      return [];
    }
    return result;
  }
};
