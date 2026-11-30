/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR — Serviço de Briefings Executivos Reais (Supabase Integration)
 *
 * Diretrizes V2.3:
 * 1. Não inventar briefings fictícios quando o banco estiver vazio ou falhar.
 * 2. Consultar `public.briefings` e `public.briefing_items` do usuário autenticado via Supabase.
 * 3. Associar os itens aos acontecimentos reais (`public.events`) preservando fontes e datas.
 * 4. Cache privado em localStorage indexado exclusivamente pelo `user_id` da sessão ativa.
 */

import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { Event } from '../types/sinal';

export type BriefingStatusLabel =
  | 'Agendado'
  | 'Em preparação'
  | 'Pronto'
  | 'Enviado'
  | 'Falha na geração'
  | 'Cancelado';

export type CanonicalBriefingType = 'MORNING' | 'EVENING';
export type CanonicalBriefingStatus =
  | 'PENDING'
  | 'GENERATING'
  | 'READY'
  | 'SENT'
  | 'FAILED'
  | 'CANCELED';

export const ALLOWED_BRIEFING_SECTIONS = [
  'TOP_STORIES',
  'UPDATES',
  'DEVELOPING',
  'WATCH_NEXT',
] as const;

export type BriefingItemSection = (typeof ALLOWED_BRIEFING_SECTIONS)[number];

export interface BriefingItemSectionMeta {
  code: BriefingItemSection;
  label: string;
  position: number;
}

export interface RealBriefingItem {
  id: string;
  type: 'morning' | 'evening';
  rawType: CanonicalBriefingType;
  title: string;
  description: string;
  eventsCount: number;
  readTime: string;
  timeFormatted: string;
  dateLabel: string;
  groupDate: string; // 'Hoje' | 'Ontem' | Data formatada
  localDate?: string;
  status: BriefingStatusLabel;
  rawStatus: CanonicalBriefingStatus;
  bgImage: string;
  rawEvents: Event[];
  itemSections?: Record<string, BriefingItemSectionMeta>;
  createdAt: string;
  scheduledFor: string;
  periodStart?: string;
  periodEnd?: string;
}

export interface BriefingsFetchResult {
  items: RealBriefingItem[];
  error?: string;
  sessionExpired?: boolean;
}

const MORNING_IMG = '/assets/aistudio/Amanhecer_sobre_a_cidade__1__638f4414.webp';
const EVENING_IMG = '/assets/aistudio/Horizonte_urbano_ao_anoitecer__2__4a1dd254.webp';

type SupabaseClientLike = typeof supabase;
let testBriefingClientOverride: { client: SupabaseClientLike; configured: boolean } | null = null;

export function setTestBriefingServiceClient(
  override: { client: any; configured?: boolean } | null
): void {
  if (override) {
    testBriefingClientOverride = {
      client: override.client as SupabaseClientLike,
      configured: override.configured ?? true,
    };
  } else {
    testBriefingClientOverride = null;
  }
}

function getDb(): { client: any; configured: boolean } {
  if (testBriefingClientOverride) {
    return testBriefingClientOverride;
  }
  return { client: supabase as any, configured: isSupabaseConfigured };
}

function isMissingColumnError(err: any): boolean {
  if (!err) return false;
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  return code === '42703' || code === 'PGRST204' || (msg.includes('column') && msg.includes('does not exist'));
}

function isSessionExpiredError(err: any): boolean {
  if (!err) return false;
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();
  const status = Number(err?.status || 0);
  return (
    status === 401 ||
    code === 'PGRST301' ||
    msg.includes('jwt expired') ||
    msg.includes('invalid jwt') ||
    msg.includes('session not found')
  );
}

export function normalizeBriefingType(raw: unknown): CanonicalBriefingType {
  const upper = String(raw || 'MORNING').trim().toUpperCase();
  return upper === 'EVENING' ? 'EVENING' : 'MORNING';
}

export function mapBriefingSectionLabel(raw: unknown): {
  code: BriefingItemSection;
  label: string;
} {
  const upper = String(raw || 'TOP_STORIES').trim().toUpperCase();
  switch (upper) {
    case 'TOP_STORIES':
      return { code: 'TOP_STORIES', label: 'Principais fatos' };
    case 'UPDATES':
      return { code: 'UPDATES', label: 'Atualizações' };
    case 'DEVELOPING':
      return { code: 'DEVELOPING', label: 'Em andamento' };
    case 'WATCH_NEXT':
      return { code: 'WATCH_NEXT', label: 'Para acompanhar' };
    default:
      return { code: 'TOP_STORIES', label: 'Principais fatos' };
  }
}

export function mapBriefingStatus(raw: unknown): {
  rawStatus: CanonicalBriefingStatus;
  label: BriefingStatusLabel;
} {
  const upper = String(raw || 'PENDING').trim().toUpperCase();
  switch (upper) {
    case 'PENDING':
      return { rawStatus: 'PENDING', label: 'Agendado' };
    case 'GENERATING':
    case 'PROCESSING':
      return { rawStatus: 'GENERATING', label: 'Em preparação' };
    case 'READY':
      return { rawStatus: 'READY', label: 'Pronto' };
    case 'SENT':
      return { rawStatus: 'SENT', label: 'Enviado' };
    case 'FAILED':
      return { rawStatus: 'FAILED', label: 'Falha na geração' };
    case 'CANCELED':
    case 'CANCELLED':
      return { rawStatus: 'CANCELED', label: 'Cancelado' };
    default:
      // Nunca apresenta estado desconhecido como 'Pronto'
      return { rawStatus: 'PENDING', label: 'Agendado' };
  }
}

function mapDbEventToFrontendEvent(dbEv: any): Event | null {
  if (!dbEv || !dbEv.id) return null;
  const published = dbEv.published_at || dbEv.updated_at || dbEv.created_at || new Date().toISOString();
  return {
    id: String(dbEv.id),
    title: dbEv.title || 'Acontecimento registrado',
    summary: dbEv.summary || dbEv.what_happened || '',
    whatHappened: dbEv.what_happened || dbEv.summary || '',
    whyItMatters: dbEv.why_it_matters || 'Fato apurado pelo motor editorial da FatosBR.',
    category: dbEv.category || 'Brasil',
    relevanceScore: Number(dbEv.relevance_score || 70),
    imageUrl: dbEv.image_url || undefined,
    publishedAt: published,
    updatedAt: dbEv.updated_at || published,
    relativeTime: new Date(published).toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }),
    sources: Array.isArray(dbEv.sources) ? dbEv.sources : [],
    entities: Array.isArray(dbEv.entities) ? dbEv.entities : [],
    topics: Array.isArray(dbEv.topics) ? dbEv.topics : [],
    timeline: Array.isArray(dbEv.timeline) ? dbEv.timeline : []
  };
}

export const briefingService = {
  getUserCacheKey(userId: string): string {
    return `fatosbr_briefings_cache_${userId}`;
  },

  clearUserCache(userId: string): void {
    if (typeof window === 'undefined') return;
    try {
      localStorage.removeItem(this.getUserCacheKey(userId));
    } catch {}
  },

  /**
   * Carrega briefings reais do usuário autenticado retornando status detalhado de erro/sessão.
   */
  async getUserBriefingsDetailed(userId: string, allEvents: Event[] = []): Promise<BriefingsFetchResult> {
    const { client, configured } = getDb();
    if (!configured || !userId) {
      return { items: [] };
    }

    try {
      let { data: briefings, error: briefingsError } = await client
        .from('briefings')
        .select('id, user_id, type, local_date, title, description, status, period_start, period_end, scheduled_for, created_at, updated_at, sent_at')
        .eq('user_id', userId)
        .order('scheduled_for', { ascending: false })
        .limit(20);

      if (briefingsError && isMissingColumnError(briefingsError)) {
        const retry = await client
          .from('briefings')
          .select('id, user_id, type, title, description, status, scheduled_for, created_at, updated_at')
          .eq('user_id', userId)
          .order('scheduled_for', { ascending: false })
          .limit(20);
        briefings = retry.data;
        briefingsError = retry.error;
      }

      if (briefingsError) {
        const expired = isSessionExpiredError(briefingsError);
        return {
          items: [],
          sessionExpired: expired,
          error: expired
            ? 'Sua sessão expirou. Faça login novamente para acessar seus briefings.'
            : briefingsError.message || 'Falha ao carregar seus briefings no banco de dados.'
        };
      }

      if (!briefings || briefings.length === 0) {
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem(this.getUserCacheKey(userId), JSON.stringify([]));
          } catch {}
        }
        return { items: [] };
      }

      const briefingIds = briefings.map((b: any) => b.id);
      let items: any[] = [];

      // Busca itens usando exclusivamente colunas canônicas reais de `public.briefing_items` e `public.events`
      const { data: joinedItems, error: joinErr } = await client
        .from('briefing_items')
        .select('id, briefing_id, event_id, position, section, events(id, title, slug, summary, why_it_matters, relevance_score, article_count, published_at, updated_at)')
        .in('briefing_id', briefingIds)
        .order('position', { ascending: true });

      if (!joinErr && Array.isArray(joinedItems)) {
        items = joinedItems;
      } else {
        let { data: plainItems, error: plainErr } = await client
          .from('briefing_items')
          .select('id, briefing_id, event_id, position, section')
          .in('briefing_id', briefingIds);

        if (plainErr && isMissingColumnError(plainErr)) {
          const retryPlain = await client
            .from('briefing_items')
            .select('id, briefing_id, event_id, order_index')
            .in('briefing_id', briefingIds);
          plainItems = retryPlain.data;
          plainErr = retryPlain.error;
        }

        if (plainErr) {
          return {
            items: [],
            sessionExpired: isSessionExpiredError(plainErr),
            error: plainErr.message || 'Falha ao carregar itens dos briefings.'
          };
        }
        items = Array.isArray(plainItems) ? plainItems : [];
      }

      const eventsMap = new Map<string, Event>();
      allEvents.forEach((ev) => eventsMap.set(String(ev.id), ev));

      // Busca direta complementar caso o relacionamento aninhado não tenha retornado todos os events
      const missingEventIds = Array.from(
        new Set(
          items
            .map((it: any) => (it.event_id ? String(it.event_id) : null))
            .filter((eid: string | null): eid is string => Boolean(eid))
            .filter((eid: string) => !eventsMap.has(eid) && !items.some((x: any) => String(x.event_id) === eid && x.events))
        )
      );

      if (missingEventIds.length > 0) {
        try {
          const { data: directEvents } = await client
            .from('events')
            .select('id, title, slug, summary, why_it_matters, relevance_score, article_count, published_at, updated_at')
            .in('id', missingEventIds);
          for (const evRow of directEvents || []) {
            const mapped = mapDbEventToFrontendEvent(evRow);
            if (mapped) eventsMap.set(mapped.id, mapped);
          }
        } catch {}
      }

      // Hidratação best-effort de fontes reais quando o evento veio apenas com colunas mínimas de public.events
      const eventIdsNeedingSources = Array.from(
        new Set(
          items
            .map((it: any) => (it.event_id ? String(it.event_id) : null))
            .filter((eid: string | null): eid is string => Boolean(eid))
            .filter((eid: string) => {
              const ev = eventsMap.get(eid);
              return !ev || !ev.sources || ev.sources.length === 0;
            })
        )
      );

      const hydratedSourcesByEvent = new Map<string, Event['sources']>();
      if (eventIdsNeedingSources.length > 0) {
        try {
          const eaRes = await client
            .from('event_articles')
            .select('event_id, article_id')
            .in('event_id', eventIdsNeedingSources);
          const eaRows = !eaRes?.error && Array.isArray(eaRes?.data) ? eaRes.data : [];
          const articleIds = Array.from(
            new Set(eaRows.map((r: any) => String(r?.article_id || '')).filter(Boolean))
          );

          if (articleIds.length > 0) {
            const artRes = await client
              .from('articles')
              .select('id, source_id, title, url, published_at')
              .in('id', articleIds);
            const artRows = !artRes?.error && Array.isArray(artRes?.data) ? artRes.data : [];
            const sourceIds = Array.from(
              new Set(artRows.map((a: any) => String(a?.source_id || '')).filter(Boolean))
            );
            const sourceMap = new Map<string, { name: string; domain?: string }>();

            if (sourceIds.length > 0) {
              let srcRes = await client
                .from('news_sources')
                .select('id, name, domain')
                .in('id', sourceIds);
              if (srcRes?.error || !Array.isArray(srcRes?.data) || srcRes.data.length === 0) {
                srcRes = await client
                  .from('sources')
                  .select('id, name, domain')
                  .in('id', sourceIds);
              }
              for (const s of (!srcRes?.error && Array.isArray(srcRes?.data) ? srcRes.data : [])) {
                if (s?.id && s?.name) {
                  sourceMap.set(String(s.id), {
                    name: String(s.name),
                    domain: s.domain ? String(s.domain) : undefined
                  });
                }
              }
            }

            const artById = new Map<string, any>();
            for (const a of artRows) {
              if (a?.id) artById.set(String(a.id), a);
            }

            for (const ea of eaRows) {
              const eid = String(ea?.event_id || '');
              const art = artById.get(String(ea?.article_id || ''));
              if (!eid || !art) continue;
              const srcInfo = sourceMap.get(String(art.source_id || ''));
              const list = hydratedSourcesByEvent.get(eid) || [];
              const sourceName = srcInfo?.name || 'Veículo apurado';
              if (!list.some((x) => x.sourceName === sourceName && x.url === (art.url || ''))) {
                list.push({
                  id: String(art.id || art.source_id || sourceName),
                  sourceName,
                  domain: srcInfo?.domain || '',
                  headline: String(art.title || ''),
                  url: String(art.url || ''),
                  publishedAt: String(art.published_at || new Date().toISOString())
                });
                hydratedSourcesByEvent.set(eid, list);
              }
            }
          }
        } catch {}

        try {
          const esRes = await client
            .from('event_sources')
            .select('event_id, source_id, source_name, domain, headline, url, published_at')
            .in('event_id', eventIdsNeedingSources);
          const esRows = !esRes?.error && Array.isArray(esRes?.data) ? esRes.data : [];
          for (const es of esRows) {
            const eid = String(es?.event_id || '');
            if (!eid || !es?.source_name) continue;
            const list = hydratedSourcesByEvent.get(eid) || [];
            if (!list.some((x) => x.sourceName === es.source_name)) {
              list.push({
                id: String(es.source_id || es.source_name),
                sourceName: String(es.source_name),
                domain: String(es.domain || ''),
                headline: String(es.headline || ''),
                url: String(es.url || ''),
                publishedAt: String(es.published_at || new Date().toISOString())
              });
              hydratedSourcesByEvent.set(eid, list);
            }
          }
        } catch {}
      }

      const now = new Date();
      const todayStr = now.toLocaleDateString('pt-BR');
      const yesterday = new Date(now);
      yesterday.setDate(yesterday.getDate() - 1);
      const yesterdayStr = yesterday.toLocaleDateString('pt-BR');

      const result: RealBriefingItem[] = briefings.map((b: any) => {
        const briefingItems = items
          .filter((it: any) => it.briefing_id === b.id)
          .sort((a: any, bItem: any) => Number(a.position ?? a.order_index ?? 0) - Number(bItem.position ?? bItem.order_index ?? 0));

        const itemSections: RealBriefingItem['itemSections'] = {};
        const relatedEvents: Event[] = briefingItems
          .map((it: any, idx: number) => {
            const evId = it.event_id ? String(it.event_id) : null;
            let resolvedEvent =
              evId && eventsMap.has(evId)
                ? eventsMap.get(evId)!
                : it.events
                  ? mapDbEventToFrontendEvent(it.events)
                  : null;
            if (resolvedEvent) {
              if ((!resolvedEvent.sources || resolvedEvent.sources.length === 0) && hydratedSourcesByEvent.has(resolvedEvent.id)) {
                resolvedEvent = {
                  ...resolvedEvent,
                  sources: hydratedSourcesByEvent.get(resolvedEvent.id)!
                };
              }
              const sec = mapBriefingSectionLabel(it.section);
              itemSections[resolvedEvent.id] = {
                code: sec.code,
                label: sec.label,
                position: Number(it.position ?? it.order_index ?? idx + 1),
              };
            }
            return resolvedEvent;
          })
          .filter((ev: any): ev is Event => Boolean(ev));

        const scheduledIso = b.scheduled_for || b.created_at;
        const scheduledDate = new Date(scheduledIso);
        const dateStr = scheduledDate.toLocaleDateString('pt-BR');

        let groupDate = dateStr;
        if (dateStr === todayStr) {
          groupDate = 'Hoje';
        } else if (dateStr === yesterdayStr) {
          groupDate = 'Ontem';
        }

        const hours = scheduledDate.getHours().toString().padStart(2, '0');
        const minutes = scheduledDate.getMinutes().toString().padStart(2, '0');
        const timeFormatted = `${hours}:${minutes}`;

        const rawType = normalizeBriefingType(b.type);
        const isMorning = rawType === 'MORNING';
        const bgImage = isMorning ? MORNING_IMG : EVENING_IMG;

        const count = relatedEvents.length > 0 ? relatedEvents.length : briefingItems.length;
        const readMinutes = Math.max(1, Math.ceil(Math.max(count, 1) * 0.6));

        const { rawStatus, label: statusLabel } = mapBriefingStatus(b.status);
        const dateLabel = `${groupDate} · ${timeFormatted} · ${statusLabel}`;

        return {
          id: String(b.id),
          type: isMorning ? 'morning' : 'evening',
          rawType,
          title: b.title || (isMorning ? 'Briefing Matinal' : 'Briefing Noturno'),
          description:
            b.description ||
            (isMorning
              ? 'Os principais acontecimentos organizados para você.'
              : 'O fechamento dos mercados e acontecimentos do dia.'),
          eventsCount: count,
          readTime: `${readMinutes} min de leitura`,
          timeFormatted,
          dateLabel,
          groupDate,
          localDate: b.local_date ? String(b.local_date) : undefined,
          status: statusLabel,
          rawStatus,
          bgImage,
          rawEvents: relatedEvents,
          itemSections,
          createdAt: b.created_at,
          scheduledFor: scheduledIso,
          periodStart: b.period_start || undefined,
          periodEnd: b.period_end || undefined
        };
      });

      if (typeof window !== 'undefined') {
        try {
          localStorage.setItem(this.getUserCacheKey(userId), JSON.stringify(result));
        } catch {}
      }

      return { items: result };
    } catch (err: any) {
      return {
        items: [],
        error: err?.message || 'Erro de conexão ao carregar briefings.'
      };
    }
  },

  /**
   * Wrapper compatível que retorna apenas a lista de briefings reais
   */
  async getUserBriefings(userId: string, allEvents: Event[] = []): Promise<RealBriefingItem[]> {
    const res = await this.getUserBriefingsDetailed(userId, allEvents);
    if (res.error) {
      console.warn('[BriefingService] Falha ao carregar briefings:', res.error);
    }
    return res.items;
  }
};
