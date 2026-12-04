/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6 — Motor Canônico de Ingestão e Intelligence Engine
 *
 * Mantém 100% de compatibilidade com os contratos existentes de esquema e testes
 * (public.topics sem category/brand_color, status legado em public.events,
 * transactional outbox atômica com SAVEPOINTs) e integra os módulos V2.6:
 * - M01 Deduplicação em 5 camadas (URL, hashes persistentes, texto PT-BR, contexto factual)
 * - M02 Agrupamento Cross-Batch + Fila Segura de Revisão para Casos Ambíguos
 * - M03 Lifecycle Editorial + Gate de Novidade Factual
 * - M04 Relevância Global Explicável
 * - M05/M06 Síntese Factual Estruturada + IA Híbrida Opcional Segura
 */

import crypto from 'crypto';
import { executeSql, withTransaction, isPostgresConfigured } from './postgres.js';
import { getServerKeys, isAllowedDomain } from './common.js';
import { SegmentedEventDispatchInput } from './notificationEngine.js';
import {
  compileEntityMatchers,
  linkEventEntities,
  loadActiveEntityCatalog,
  matchCompiledEntities,
} from './entityMatcher.js';
import { enqueueNotificationOutbox } from './notificationOutbox.js';
import {
  canonicalizeUrl as canonicalizeUrlV26,
  deduplicateArticlesBatch,
  extractFactualSignature,
  extractSignificantTokens as extractSignificantTokensV26,
} from './intelligence/deduplication.js';
import {
  CandidateDbEvent,
  ClusterableArticle,
  clusterArticlesAgainstExistingAndBatch,
  EditorialLifecycleState,
  evaluateLifecycleTransition,
  LegacyEventStatus,
  UpdateHistoryEntry,
} from './intelligence/clustering.js';
import { computeGlobalRelevanceScore } from './intelligence/relevanceAndPersonalization.js';
import { enrichClusterHybrid } from './intelligence/hybridAi.js';

// Namespace fixo oficial para UUID v5 (FatosBR News Engine)
const FATOSBR_NAMESPACE_UUID = '8f4c2c10-9b42-5f8e-a612-4f81023a845d';

export interface UpstreamArticle {
  title: string;
  url: string;
  canonicalUrl: string;
  description: string;
  sourceName: string;
  domain: string;
  author?: string;
  imageUrl?: string;
  publishedAt: string;
  category: string;
  topicSlug: string;
}

export interface DryRunClusterPreview {
  title: string;
  action: 'CREATE' | 'UPDATE' | 'ATTACH_NON_MATERIAL' | 'UNCHANGED';
  editorialState: EditorialLifecycleState;
  sourceDiversityCount: number;
  articleCount: number;
  relevanceScore: number;
  confidenceScore: number;
  hasMaterialChange: boolean;
  whatChanged: string | null;
  significantChangeReason?: string;
  entityIdsCount: number;
}

export interface DryRunSimulationSummary {
  articlesReceived: number;
  validUniqueArticles: number;
  duplicatesRemoved: number;
  wouldCreateEvents: number;
  wouldUpdateEvents: number;
  wouldAttachOnlyEvents: number;
  wouldLeaveUnchanged: number;
  wouldQueueAmbiguous: number;
  wouldLinkEntities: number;
  wouldNotifyCount: number;
  predictedAvgSourcesPerEvent: number;
  clusters: DryRunClusterPreview[];
}

export interface IngestionResult {
  executionId: string;
  success: boolean;
  dryRun?: boolean;
  articlesFetched: number;
  deduplicatedCount: number;
  articlesPersisted: number;
  eventsCreated: number;
  eventsUpdated: number;
  sourcesUpserted: number;
  entityLinksCreated?: number;
  outboxEnqueued?: number;
  notificationsCreated?: number;
  duplicatesRemoved?: number;
  ambiguousQueued?: number;
  eventsUnchanged?: number;
  aiCallsCount?: number;
  aiFailuresCount?: number;
  sqlQueriesCount?: number;
  comparisonsExecuted?: number;
  comparisonsAvoided?: number;
  clusteringDurationMs?: number;
  durationMs: number;
  providers: Record<string, { configured: boolean; count: number; error?: string }>;
  dryRunPreview?: DryRunSimulationSummary;
  error?: string;
}

export interface IngestionEngineDeps {
  withTransaction: typeof withTransaction;
  executeSql: typeof executeSql;
  isPostgresConfigured: typeof isPostgresConfigured;
  fetchUpstreamFn: typeof fetchAllUpstreamArticles;
  enqueueOutboxFn: typeof enqueueNotificationOutbox;
}

let testIngestionDeps: IngestionEngineDeps | null = null;

export function setIngestionEngineTestDeps(deps: Partial<IngestionEngineDeps> | null): void {
  if (!deps) {
    testIngestionDeps = null;
    return;
  }
  testIngestionDeps = {
    withTransaction: deps.withTransaction || withTransaction,
    executeSql: deps.executeSql || executeSql,
    isPostgresConfigured: deps.isPostgresConfigured || isPostgresConfigured,
    fetchUpstreamFn: deps.fetchUpstreamFn || fetchAllUpstreamArticles,
    enqueueOutboxFn: deps.enqueueOutboxFn || enqueueNotificationOutbox,
  };
}

function getIngestionDeps(): IngestionEngineDeps {
  return (
    testIngestionDeps || {
      withTransaction,
      executeSql,
      isPostgresConfigured,
      fetchUpstreamFn: fetchAllUpstreamArticles,
      enqueueOutboxFn: enqueueNotificationOutbox,
    }
  );
}

function parseUuidToBuffer(uuidStr: string): Buffer {
  const hex = uuidStr.replace(/-/g, '');
  return Buffer.from(hex, 'hex');
}

export function generateDeterministicUuidV5(name: string, namespace: string = FATOSBR_NAMESPACE_UUID): string {
  const nsBuffer = parseUuidToBuffer(namespace);
  const nameBuffer = Buffer.from(name, 'utf8');

  const hash = crypto.createHash('sha1').update(nsBuffer).update(nameBuffer).digest();

  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;

  const hex = hash.toString('hex', 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export const generateDeterministicUuid = generateDeterministicUuidV5;

export function canonicalizeUrl(rawUrl: string): string {
  return canonicalizeUrlV26(rawUrl);
}

export function generateSlug(text: string, maxLength = 80): string {
  const clean = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-');

  const truncated = clean.slice(0, maxLength).replace(/-+$/, '');
  return truncated || 'noticia-geral';
}

export const PT_STOP_WORDS = new Set([
  'brasil', 'brasileiro', 'brasileira', 'brasileiros', 'governo', 'segundo', 'afirma', 'afirmam',
  'sobre', 'apos', 'diz', 'dizem', 'veja', 'como', 'mais', 'para', 'com', 'por', 'uma', 'uns',
  'umas', 'este', 'esta', 'estes', 'estas', 'esse', 'essa', 'esses', 'essas', 'aquele', 'aquela',
  'aqueles', 'aquelas', 'isso', 'isto', 'aquilo', 'onde', 'quando', 'quem', 'qual', 'quais',
  'cujo', 'cuja', 'cujos', 'cujas', 'entre', 'contra', 'desde', 'ate', 'sem', 'sob', 'tras',
  'pelo', 'pela', 'pelos', 'pelas', 'num', 'numa', 'nuns', 'numas', 'dos', 'das', 'aos',
  'nas', 'nos', 'dele', 'dela', 'deles', 'delas', 'deste', 'desta', 'destes', 'destas',
  'desse', 'dessa', 'desses', 'dessas', 'neste', 'nesta', 'nestes', 'nestas', 'nesse',
  'nessa', 'nesses', 'nessas', 'outro', 'outra', 'outros', 'outras', 'mesmo', 'mesma',
  'mesmos', 'mesmas', 'tanto', 'tanta', 'tantos', 'tantas', 'pouco', 'pouca', 'poucos',
  'poucas', 'muito', 'muita', 'muitos', 'muitas', 'cada', 'tudo', 'nada', 'algo', 'alguem',
  'ninguem', 'tambem', 'ainda', 'sempre', 'nunca', 'jamais', 'agora', 'antes', 'depois',
  'hoje', 'ontem', 'amanha', 'ano', 'anos', 'mes', 'meses', 'dia', 'dias', 'hora', 'horas',
  'tempo', 'caso', 'pode', 'podem', 'deve', 'devem', 'sera', 'serao', 'foi', 'foram', 'era',
  'eram', 'sao', 'tem', 'temos', 'tinha', 'tinham', 'ter', 'estar', 'fazer', 'novo', 'nova',
  'novos', 'novas', 'grande', 'grandes', 'primeiro', 'primeira', 'noticia', 'noticias',
  'entenda', 'saiba', 'confira'
]);

export function extractSignificantTokens(text: string): string[] {
  return extractSignificantTokensV26(text);
}

export function calculateTokenSimilarity(tokensA: string[], tokensB: string[]): {
  sharedTokens: string[];
  overlapRatio: number;
  jaccard: number;
} {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (setA.size === 0 || setB.size === 0) {
    return { sharedTokens: [], overlapRatio: 0, jaccard: 0 };
  }
  const shared: string[] = [];
  for (const t of setA) {
    if (setB.has(t)) shared.push(t);
  }
  const unionSize = new Set([...setA, ...setB]).size;
  const overlapRatio = shared.length / Math.min(setA.size, setB.size);
  const jaccard = unionSize > 0 ? shared.length / unionSize : 0;

  return { sharedTokens: shared, overlapRatio, jaccard };
}

export function detectCategory(title: string, description: string): { category: string; topicSlug: string } {
  const text = `${title} ${description}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  if (/\b(ia|ai|llm|openai|chatgpt|nvidia)\b/.test(text) || text.includes('inteligencia artificial') ||
      text.includes('machine learning')) {
    return { category: 'Inteligência Artificial', topicSlug: 'inteligencia-artificial' };
  }
  if (/\b(tecnologia|apple|google|software|semicondutor|semicondutores|meta|celular|smartphone|computador|app)\b/.test(text)) {
    return { category: 'Tecnologia', topicSlug: 'tecnologia' };
  }
  if (/\b(dolar|inflacao|selic|juros|copom|ibovespa|economia|pib)\b/.test(text) || text.includes('banco central')) {
    return { category: 'Economia', topicSlug: 'economia' };
  }
  if (/\b(investimento|acoes|cripto|bitcoin|financas)\b/.test(text) || text.includes('mercado financeiro') ||
      text.includes('bolsa de valores')) {
    return { category: 'Finanças', topicSlug: 'financas' };
  }
  if (/\b(petrobras|vale|empresas|fusao|startup|lucro|receita)\b/.test(text)) {
    return { category: 'Empresas', topicSlug: 'empresas' };
  }
  if (/\b(lula|stf|senado|congresso|governo|politica|lei|pec|eleicoes|camara)\b/.test(text)) {
    return { category: 'Política', topicSlug: 'politica' };
  }
  if (/\b(futebol|copa|gol|selecao|campeonato|flamengo|palmeiras|esportes|atleta|olimpiadas)\b/.test(text)) {
    return { category: 'Esportes', topicSlug: 'esportes' };
  }
  if (/\b(ciencia|pesquisa|espaco|nasa|vacina|saude|medicina)\b/.test(text)) {
    return { category: 'Ciência', topicSlug: 'ciencia' };
  }
  if (/\b(filme|cinema|serie|musica|show|entretenimento|celebridade)\b/.test(text)) {
    return { category: 'Entretenimento', topicSlug: 'entretenimento' };
  }
  if (/\b(eua|china|europa|guerra|internacional|exterior|onu)\b/.test(text)) {
    return { category: 'Internacional', topicSlug: 'internacional' };
  }

  return { category: 'Economia', topicSlug: 'economia' };
}

export async function fetchAllUpstreamArticles(keywords = ['brasil', 'economia', 'tecnologia']): Promise<{
  articles: UpstreamArticle[];
  providers: Record<string, { configured: boolean; count: number; error?: string }>;
}> {
  const keys = getServerKeys();
  const collected: UpstreamArticle[] = [];
  const providers: Record<string, { configured: boolean; count: number; error?: string }> = {
    gnews: { configured: Boolean(keys.GNEWS), count: 0 },
    newsapi: { configured: Boolean(keys.NEWSAPI), count: 0 },
    worldnews: { configured: Boolean(keys.WORLD_NEWS), count: 0 }
  };

  if (keys.GNEWS) {
    for (const kw of keywords.slice(0, 3)) {
      try {
        const url = `https://gnews.io/api/v4/search?q=${encodeURIComponent(kw)}&lang=pt&country=br&max=10&apikey=${keys.GNEWS}`;
        if (isAllowedDomain(url)) {
          const ctrl = new AbortController();
          const to = setTimeout(() => ctrl.abort(), 6000);
          const res = await fetch(url, { signal: ctrl.signal });
          clearTimeout(to);

          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.articles)) {
              for (const art of data.articles) {
                if (!art.title || !art.url) continue;
                let domain = 'gnews.io';
                try { domain = new URL(art.url).hostname.replace(/^www\./, '').toLowerCase(); } catch {}
                const canUrl = canonicalizeUrl(art.url);
                const desc = String(art.description || art.content || art.title || '').trim();
                const cat = detectCategory(art.title, desc);

                collected.push({
                  title: String(art.title).trim(),
                  url: art.url,
                  canonicalUrl: canUrl,
                  description: desc,
                  sourceName: art.source?.name || domain,
                  domain,
                  imageUrl: art.image || undefined,
                  publishedAt: art.publishedAt || new Date().toISOString(),
                  category: cat.category,
                  topicSlug: cat.topicSlug
                });
                providers.gnews.count++;
              }
            }
          } else {
            providers.gnews.error = `HTTP ${res.status}`;
          }
        }
      } catch (err: any) {
        providers.gnews.error = err?.message || 'Timeout/Erro de rede';
      }
    }
  }

  if (keys.NEWSAPI) {
    for (const kw of keywords.slice(0, 3)) {
      try {
        const url = `https://newsapi.org/v2/everything?q=${encodeURIComponent(kw)}&language=pt&sortBy=publishedAt&pageSize=10&apiKey=${keys.NEWSAPI}`;
        if (isAllowedDomain(url)) {
          const ctrl = new AbortController();
          const to = setTimeout(() => ctrl.abort(), 6000);
          const res = await fetch(url, {
            signal: ctrl.signal,
            headers: { 'User-Agent': 'FatosBR-Engine/1.0' }
          });
          clearTimeout(to);

          if (res.ok) {
            const data = await res.json();
            if (Array.isArray(data.articles)) {
              for (const art of data.articles) {
                if (!art.title || !art.url || art.title.includes('[Removed]')) continue;
                let domain = 'newsapi.org';
                try { domain = new URL(art.url).hostname.replace(/^www\./, '').toLowerCase(); } catch {}
                const canUrl = canonicalizeUrl(art.url);
                const desc = String(art.description || art.content || art.title || '').trim();
                const cat = detectCategory(art.title, desc);

                collected.push({
                  title: String(art.title).trim(),
                  url: art.url,
                  canonicalUrl: canUrl,
                  description: desc,
                  sourceName: art.source?.name || domain,
                  domain,
                  author: art.author || undefined,
                  imageUrl: art.urlToImage || undefined,
                  publishedAt: art.publishedAt || new Date().toISOString(),
                  category: cat.category,
                  topicSlug: cat.topicSlug
                });
                providers.newsapi.count++;
              }
            }
          } else {
            providers.newsapi.error = `HTTP ${res.status}`;
          }
        }
      } catch (err: any) {
        providers.newsapi.error = err?.message || 'Timeout/Erro de rede';
      }
    }
  }

  if (keys.WORLD_NEWS) {
    try {
      const wnQuery = keywords[0] || 'brasil';
      const url = `https://api.worldnewsapi.com/search-news?text=${encodeURIComponent(wnQuery)}&language=pt&number=10&api-key=${keys.WORLD_NEWS}`;
      if (isAllowedDomain(url)) {
        const ctrl = new AbortController();
        const to = setTimeout(() => ctrl.abort(), 6000);
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(to);

        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.news)) {
            for (const item of data.news) {
              if (!item.title || !item.url) continue;
              let domain = 'worldnewsapi.com';
              try { domain = new URL(item.url).hostname.replace(/^www\./, '').toLowerCase(); } catch {}
              const canUrl = canonicalizeUrl(item.url);
              const desc = String(item.text || item.title || '').slice(0, 400).trim();
              const cat = detectCategory(item.title, desc);

              collected.push({
                title: String(item.title).trim(),
                url: item.url,
                canonicalUrl: canUrl,
                description: desc,
                sourceName: domain.split('.')[0].toUpperCase(),
                domain,
                author: item.authors?.[0] || undefined,
                imageUrl: item.image || undefined,
                publishedAt: item.publish_date || new Date().toISOString(),
                category: cat.category,
                topicSlug: cat.topicSlug
              });
              providers.worldnews.count++;
            }
          }
        } else {
          providers.worldnews.error = `HTTP ${res.status}`;
        }
      }
    } catch (err: any) {
      providers.worldnews.error = err?.message || 'Timeout/Erro de rede';
    }
  }

  return { articles: collected, providers };
}

function safeParseJsonArray<T = any>(raw: unknown): T[] {
  if (Array.isArray(raw)) return raw as T[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Pipeline Canônico Server-Side V2.6 com execução em lote otimizada (zero N+1 por artigo/fonte)
 * e fallback gracioso para esquemas legados.
 */
export async function runServerSideIngestion(options?: {
  keywords?: string[];
  enableAiEnrichment?: boolean;
  maxAiCalls?: number;
  aiFetchFn?: typeof fetch;
  dryRun?: boolean;
  candidateWindowDays?: number;
  maxCandidateEvents?: number;
}): Promise<IngestionResult> {
  const startTime = Date.now();
  const isDryRun = options?.dryRun === true;
  const executionId = `${isDryRun ? 'dryrun' : 'ingest'}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const deps = getIngestionDeps();

  if (!deps.isPostgresConfigured()) {
    return {
      executionId,
      success: false,
      dryRun: isDryRun,
      articlesFetched: 0,
      deduplicatedCount: 0,
      articlesPersisted: 0,
      eventsCreated: 0,
      eventsUpdated: 0,
      sourcesUpserted: 0,
      durationMs: Date.now() - startTime,
      providers: {},
      error: 'PostgreSQL não configurado no ambiente server-side.'
    };
  }

  let sqlQueriesCount = 0;

  try {
    const { articles: rawArticles, providers } = await deps.fetchUpstreamFn(options?.keywords);

    // Camada 1-4 em memória inicial sobre lote bruto
    const initialDedup = deduplicateArticlesBatch(rawArticles);

    if (initialDedup.unique.length === 0) {
      return {
        executionId,
        success: true,
        dryRun: isDryRun,
        articlesFetched: rawArticles.length,
        deduplicatedCount: 0,
        articlesPersisted: 0,
        eventsCreated: 0,
        eventsUpdated: 0,
        sourcesUpserted: 0,
        duplicatesRemoved: initialDedup.duplicatesRemoved,
        ambiguousQueued: 0,
        eventsUnchanged: 0,
        aiCallsCount: 0,
        aiFailuresCount: 0,
        sqlQueriesCount: 0,
        comparisonsExecuted: 0,
        comparisonsAvoided: 0,
        clusteringDurationMs: 0,
        durationMs: Date.now() - startTime,
        providers,
        ...(isDryRun
          ? {
              dryRunPreview: {
                articlesReceived: rawArticles.length,
                validUniqueArticles: 0,
                duplicatesRemoved: initialDedup.duplicatesRemoved,
                wouldCreateEvents: 0,
                wouldUpdateEvents: 0,
                wouldAttachOnlyEvents: 0,
                wouldLeaveUnchanged: 0,
                wouldQueueAmbiguous: 0,
                wouldLinkEntities: 0,
                wouldNotifyCount: 0,
                predictedAvgSourcesPerEvent: 0,
                clusters: [],
              },
            }
          : {}),
      };
    }

    let sourcesUpserted = 0;
    let articlesPersisted = 0;
    let eventsCreated = 0;
    let eventsUpdated = 0;
    let eventsUnchanged = 0;
    let entityLinksCreated = 0;
    let outboxEnqueued = 0;
    let ambiguousQueued = 0;
    let aiCallsCount = 0;
    let aiFailuresCount = 0;
    let totalDuplicatesRemoved = initialDedup.duplicatesRemoved;
    let validUniqueCount = initialDedup.unique.length;
    let comparisonsExecuted = 0;
    let comparisonsAvoided = 0;
    let clusteringDurationMs = 0;

    const eventsToNotify: SegmentedEventDispatchInput[] = [];
    // Dry-run NUNCA chama IA paga e NUNCA grava no banco
    const enableAi =
      !isDryRun &&
      (options?.enableAiEnrichment ??
        (process.env.ENABLE_HYBRID_AI_INGESTION === 'true' && !testIngestionDeps));
    let aiBudget = isDryRun ? 0 : Math.max(0, Number(options?.maxAiCalls ?? 3));
    const candidateWindowDays = Math.max(1, Math.min(30, Number(options?.candidateWindowDays ?? 7)));
    const maxCandidateEvents = Math.max(20, Math.min(250, Number(options?.maxCandidateEvents ?? 120)));

    // =========================================================================
    // MODO DRY-RUN EDITORIAL SEGURO (M12): Zero writes SQL, zero outbox, zero IA paga
    // =========================================================================
    if (isDryRun) {
      const qRead = async (text: string, params?: any[]) => {
        sqlQueriesCount++;
        return deps.executeSql(text, params);
      };

      const entityCatalog = await loadActiveEntityCatalog((sql, p) => qRead(sql, p));
      const entityMatchers = compileEntityMatchers(entityCatalog);

      const candidateUrls = initialDedup.unique.map((a) => a.canonicalUrl);
      const candidateHashes = initialDedup.unique.map((a) => a.contentHash);
      const knownCanonicalUrls = new Set<string>();
      const knownContentHashes = new Set<string>();

      try {
        const knownRes = await qRead(
          `SELECT canonical_url, content_hash
             FROM public.articles
            WHERE canonical_url = ANY($1::text[])
               OR (content_hash IS NOT NULL AND content_hash = ANY($2::text[]))`,
          [candidateUrls, candidateHashes]
        );
        for (const r of knownRes.rows || []) {
          if (r.canonical_url) knownCanonicalUrls.add(String(r.canonical_url));
          if (r.content_hash) knownContentHashes.add(String(r.content_hash));
        }
      } catch {
        const legacyKnownRes = await qRead(
          `SELECT canonical_url FROM public.articles WHERE canonical_url = ANY($1::text[])`,
          [candidateUrls]
        );
        for (const r of legacyKnownRes.rows || []) {
          if (r.canonical_url) knownCanonicalUrls.add(String(r.canonical_url));
        }
      }

      const newUniqueArticles = initialDedup.unique.filter(
        (a) => !knownCanonicalUrls.has(a.canonicalUrl) && !knownContentHashes.has(a.contentHash)
      );
      totalDuplicatesRemoved += initialDedup.unique.length - newUniqueArticles.length;
      validUniqueCount = newUniqueArticles.length;

      if (newUniqueArticles.length === 0) {
        return {
          executionId,
          success: true,
          dryRun: true,
          articlesFetched: rawArticles.length,
          deduplicatedCount: 0,
          articlesPersisted: 0,
          eventsCreated: 0,
          eventsUpdated: 0,
          sourcesUpserted: 0,
          entityLinksCreated: 0,
          outboxEnqueued: 0,
          notificationsCreated: 0,
          duplicatesRemoved: totalDuplicatesRemoved,
          ambiguousQueued: 0,
          eventsUnchanged: initialDedup.unique.length,
          aiCallsCount: 0,
          aiFailuresCount: 0,
          sqlQueriesCount,
          comparisonsExecuted: 0,
          comparisonsAvoided: 0,
          clusteringDurationMs: 0,
          durationMs: Date.now() - startTime,
          providers,
          dryRunPreview: {
            articlesReceived: rawArticles.length,
            validUniqueArticles: 0,
            duplicatesRemoved: totalDuplicatesRemoved,
            wouldCreateEvents: 0,
            wouldUpdateEvents: 0,
            wouldAttachOnlyEvents: 0,
            wouldLeaveUnchanged: initialDedup.unique.length,
            wouldQueueAmbiguous: 0,
            wouldLinkEntities: 0,
            wouldNotifyCount: 0,
            predictedAvgSourcesPerEvent: 0,
            clusters: [],
          },
        };
      }

      const sourceMap = new Map<string, { id: string; authority: number }>();
      const uniqueDomains = Array.from(new Set(newUniqueArticles.map((a) => a.domain)));
      try {
        const existingSrcRes = await qRead(
          `SELECT id, domain, COALESCE(authority_score, 80) AS authority_score FROM public.news_sources WHERE domain = ANY($1::text[])`,
          [uniqueDomains]
        );
        for (const row of existingSrcRes.rows || []) {
          sourceMap.set(String(row.domain), {
            id: String(row.id),
            authority: Number(row.authority_score || 80),
          });
        }
      } catch {}

      const clusterableArticles: ClusterableArticle[] = newUniqueArticles.map((art) => {
        const srcInfo = sourceMap.get(art.domain);
        const matchedEnts = matchCompiledEntities(`${art.title} • ${art.description || ''}`, entityMatchers);
        return {
          id: generateDeterministicUuidV5(`article:${art.canonicalUrl}`),
          title: art.title,
          description: art.description || '',
          url: art.url,
          canonicalUrl: art.canonicalUrl,
          sourceName: art.sourceName,
          domain: art.domain,
          author: art.author,
          imageUrl: art.imageUrl,
          publishedAt: art.publishedAt || new Date().toISOString(),
          category: art.category,
          topicSlug: art.topicSlug,
          entityIds: matchedEnts,
          contentHash: art.contentHash,
          dedupFingerprint: art.dedupFingerprint,
          factualSignature: art.factualSignature,
          sourceAuthority: srcInfo?.authority || 80,
          isNewArticle: true,
        };
      });

      const existingDbEvents: CandidateDbEvent[] = [];
      try {
        const dbEvRes = await qRead(
          `SELECT
             e.id, e.title, e.slug, e.summary, e.why_it_matters, e.status,
             COALESCE(e.editorial_state, e.status, 'DEVELOPING') AS editorial_state,
             COALESCE(e.relevance_score, 70) AS relevance_score,
             COALESCE(e.article_count, 1) AS article_count,
             COALESCE(e.revision, 1) AS revision,
             e.published_at, e.last_updated_at, e.last_fact_change_at,
             e.what_changed, e.update_history, e.primary_article_id, e.enrichment_provider,
             COALESCE(
               (SELECT array_agg(DISTINCT t.slug) FROM public.event_topics et JOIN public.topics t ON t.id::text = et.topic_id::text WHERE et.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS topic_slugs,
             COALESCE(
               (SELECT array_agg(DISTINCT ee.entity_id::text) FROM public.event_entities ee WHERE ee.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS entity_ids,
             COALESCE(
               (SELECT array_agg(DISTINCT ea.article_id::text) FROM public.event_articles ea WHERE ea.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS article_ids,
             COALESCE(
               (SELECT array_agg(DISTINCT ns.domain) FROM public.event_articles ea JOIN public.articles a ON a.id::text = ea.article_id::text JOIN public.news_sources ns ON ns.id::text = a.source_id::text WHERE ea.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS domains
           FROM public.events e
           WHERE COALESCE(e.last_updated_at, e.published_at, e.created_at) >= NOW() - ($1::int * INTERVAL '1 day')
           ORDER BY COALESCE(e.last_updated_at, e.published_at, e.created_at) DESC
           LIMIT $2`,
          [candidateWindowDays, maxCandidateEvents]
        );
        for (const r of dbEvRes.rows || []) {
          existingDbEvents.push({
            id: String(r.id),
            title: String(r.title),
            slug: String(r.slug),
            summary: String(r.summary || ''),
            whyItMatters: String(r.why_it_matters || ''),
            status: (r.status || 'DEVELOPING') as LegacyEventStatus,
            editorialState: (r.editorial_state || 'DEVELOPING') as EditorialLifecycleState,
            relevanceScore: Number(r.relevance_score || 70),
            articleCount: Number(r.article_count || 1),
            revision: Number(r.revision || 1),
            publishedAt: r.published_at ? new Date(r.published_at).toISOString() : new Date().toISOString(),
            lastUpdatedAt: r.last_updated_at ? new Date(r.last_updated_at).toISOString() : new Date().toISOString(),
            lastFactChangeAt: r.last_fact_change_at ? new Date(r.last_fact_change_at).toISOString() : null,
            whatChanged: r.what_changed || null,
            updateHistory: safeParseJsonArray<UpdateHistoryEntry>(r.update_history),
            topicSlugs: Array.isArray(r.topic_slugs) ? r.topic_slugs.filter(Boolean) : [],
            entityIds: Array.isArray(r.entity_ids) ? r.entity_ids.filter(Boolean) : [],
            articleIds: Array.isArray(r.article_ids) ? r.article_ids.filter(Boolean) : [],
            domains: Array.isArray(r.domains) ? r.domains.filter(Boolean) : [],
            primaryArticleId: r.primary_article_id ? String(r.primary_article_id) : null,
            factualSignature: extractFactualSignature(`${r.title} ${r.summary || ''}`),
            enrichmentProvider: r.enrichment_provider || null,
          });
        }
      } catch {
        const legacyEvRes = await qRead(
          `SELECT e.id, e.title, e.slug, e.summary, e.why_it_matters, e.status,
                  COALESCE(e.relevance_score, 70) AS relevance_score,
                  COALESCE(e.article_count, 1) AS article_count,
                  COALESCE(e.revision, 1) AS revision,
                  e.published_at, e.last_updated_at, e.primary_article_id
             FROM public.events e
            ORDER BY COALESCE(e.last_updated_at, e.published_at, e.created_at) DESC
            LIMIT $1`,
          [maxCandidateEvents]
        );
        for (const r of legacyEvRes.rows || []) {
          existingDbEvents.push({
            id: String(r.id),
            title: String(r.title),
            slug: String(r.slug),
            summary: String(r.summary || ''),
            whyItMatters: String(r.why_it_matters || ''),
            status: (r.status || 'DEVELOPING') as LegacyEventStatus,
            editorialState: (r.status || 'DEVELOPING') as EditorialLifecycleState,
            relevanceScore: Number(r.relevance_score || 70),
            articleCount: Number(r.article_count || 1),
            revision: Number(r.revision || 1),
            publishedAt: r.published_at ? new Date(r.published_at).toISOString() : new Date().toISOString(),
            lastUpdatedAt: r.last_updated_at ? new Date(r.last_updated_at).toISOString() : new Date().toISOString(),
            updateHistory: [],
            topicSlugs: [],
            entityIds: [],
            articleIds: [],
            domains: [],
            primaryArticleId: r.primary_article_id ? String(r.primary_article_id) : null,
            factualSignature: extractFactualSignature(`${r.title} ${r.summary || ''}`),
          });
        }
      }

      const outcome = clusterArticlesAgainstExistingAndBatch(clusterableArticles, existingDbEvents);
      comparisonsExecuted = outcome.stats?.comparisonsExecuted || 0;
      comparisonsAvoided = outcome.stats?.comparisonsAvoided || 0;
      clusteringDurationMs = outcome.stats?.clusteringDurationMs || 0;

      const topicCounts = new Map<string, number>();
      for (const cl of outcome.clusters) {
        topicCounts.set(cl.topicSlug, (topicCounts.get(cl.topicSlug) || 0) + 1);
      }

      let wouldCreateEvents = 0;
      let wouldUpdateEvents = 0;
      let wouldAttachOnlyEvents = 0;
      let wouldLeaveUnchanged = 0;
      let wouldLinkEntities = 0;
      let wouldNotifyCount = 0;
      let totalPredictedSources = 0;
      const clusterPreviews: DryRunClusterPreview[] = [];

      for (const cl of outcome.clusters) {
        const primary = cl.anchorArticle;
        const preLifecycle = evaluateLifecycleTransition(cl);
        const scoreBreakdown = computeGlobalRelevanceScore({
          publishedAt: cl.existingDbEvent?.publishedAt || primary.publishedAt,
          lastUpdatedAt: primary.publishedAt,
          sourceAuthorities: cl.articles.map((a) => a.article.sourceAuthority || 80),
          sourceDiversityCount: preLifecycle.sourceDiversityCount,
          articleCount: preLifecycle.totalArticleCount,
          editorialState: preLifecycle.editorialState,
          modality: primary.factualSignature.modality,
          entityCount: cl.entityIds.length,
          hasDescriptionEvidence: Boolean(primary.description && primary.description.length > 25),
          sameTopicFrequencyInBatch: topicCounts.get(cl.topicSlug) || 1,
        });
        const lifecycle = evaluateLifecycleTransition(cl, { nextRelevanceScore: scoreBreakdown.total });

        const hasNewUnlinkedArticles =
          Boolean(cl.existingDbEvent) &&
          cl.articles.some((a) => !cl.existingDbEvent!.articleIds.includes(a.article.id));

        let action: DryRunClusterPreview['action'] = 'UNCHANGED';
        if (!cl.existingDbEvent) {
          action = 'CREATE';
          wouldCreateEvents++;
        } else if (lifecycle.hasMaterialChange) {
          action = 'UPDATE';
          wouldUpdateEvents++;
        } else if (hasNewUnlinkedArticles) {
          action = 'ATTACH_NON_MATERIAL';
          wouldAttachOnlyEvents++;
        } else {
          wouldLeaveUnchanged++;
        }

        const structured = await enrichClusterHybrid(
          cl,
          lifecycle.editorialState,
          lifecycle.whatChanged,
          { enableAi: false, dryRun: true }
        );
        const allEntityIds = Array.from(
          new Set([
            ...cl.entityIds,
            ...matchCompiledEntities(`${structured.title} • ${structured.summary} • ${structured.whyItMatters}`, entityMatchers),
          ])
        );
        const existingEntSet = new Set(cl.existingDbEvent?.entityIds || []);
        wouldLinkEntities += allEntityIds.filter((eid) => !existingEntSet.has(eid)).length;
        if (lifecycle.shouldNotify) wouldNotifyCount++;
        totalPredictedSources += lifecycle.sourceDiversityCount;

        if (clusterPreviews.length < 25) {
          clusterPreviews.push({
            title: structured.title,
            action,
            editorialState: lifecycle.editorialState,
            sourceDiversityCount: lifecycle.sourceDiversityCount,
            articleCount: lifecycle.totalArticleCount,
            relevanceScore: cl.existingDbEvent
              ? Math.max(cl.existingDbEvent.relevanceScore, scoreBreakdown.total)
              : scoreBreakdown.total,
            confidenceScore: cl.confidenceScore,
            hasMaterialChange: lifecycle.hasMaterialChange,
            whatChanged: lifecycle.whatChanged,
            significantChangeReason: lifecycle.significantChangeReason,
            entityIdsCount: allEntityIds.length,
          });
        }
      }

      const predictedAvgSourcesPerEvent =
        outcome.clusters.length > 0
          ? Number((totalPredictedSources / outcome.clusters.length).toFixed(2))
          : 0;

      return {
        executionId,
        success: true,
        dryRun: true,
        articlesFetched: rawArticles.length,
        deduplicatedCount: validUniqueCount,
        articlesPersisted: 0,
        eventsCreated: 0,
        eventsUpdated: 0,
        sourcesUpserted: 0,
        entityLinksCreated: 0,
        outboxEnqueued: 0,
        notificationsCreated: 0,
        duplicatesRemoved: totalDuplicatesRemoved,
        ambiguousQueued: 0,
        eventsUnchanged: 0,
        aiCallsCount: 0,
        aiFailuresCount: 0,
        sqlQueriesCount,
        comparisonsExecuted,
        comparisonsAvoided,
        clusteringDurationMs,
        durationMs: Date.now() - startTime,
        providers,
        dryRunPreview: {
          articlesReceived: rawArticles.length,
          validUniqueArticles: validUniqueCount,
          duplicatesRemoved: totalDuplicatesRemoved,
          wouldCreateEvents,
          wouldUpdateEvents,
          wouldAttachOnlyEvents,
          wouldLeaveUnchanged,
          wouldQueueAmbiguous: outcome.ambiguousReviews.length,
          wouldLinkEntities,
          wouldNotifyCount,
          predictedAvgSourcesPerEvent,
          clusters: clusterPreviews,
        },
      };
    }

    await deps.withTransaction(async (client) => {
      const q = async (text: string, params?: any[]) => {
        sqlQueriesCount++;
        return client.query(text, params);
      };

      // 1. Prefetch em lote: catálogo de entidades + tópicos existentes
      const entityCatalog = await loadActiveEntityCatalog((sql, p) => q(sql, p));
      const entityMatchers = compileEntityMatchers(entityCatalog);

      const topicMap = new Map<string, string>();
      const existingTopics = await q(
        `SELECT id, slug, name FROM public.topics WHERE is_active = true OR is_active IS NULL`
      );
      for (const row of existingTopics.rows) {
        if (row.slug && row.id) topicMap.set(row.slug, row.id);
      }

      // Garante tópicos faltantes (sem category ou brand_color -> previne erro 42703)
      for (const art of initialDedup.unique) {
        const slug = art.topicSlug;
        if (topicMap.has(slug)) continue;

        const topicUuid = generateDeterministicUuidV5(`topic:${slug}`);
        const topicName = art.category || (slug.charAt(0).toUpperCase() + slug.slice(1));
        const insRes = await q(
          `INSERT INTO public.topics (id, name, slug, is_active, is_featured, created_at, updated_at)
           VALUES ($1, $2, $3, true, false, NOW(), NOW())
           ON CONFLICT (slug) DO NOTHING
           RETURNING id`,
          [topicUuid, topicName, slug]
        );
        if (insRes.rows.length > 0 && insRes.rows[0].id) {
          topicMap.set(slug, insRes.rows[0].id);
        } else {
          const refetch = await q(`SELECT id FROM public.topics WHERE slug = $1 LIMIT 1`, [slug]);
          topicMap.set(slug, refetch.rows[0]?.id || topicUuid);
        }
      }

      // 2. Deduplicação persistente contra artigos já existentes no PostgreSQL (batch check!)
      const candidateUrls = initialDedup.unique.map((a) => a.canonicalUrl);
      const candidateHashes = initialDedup.unique.map((a) => a.contentHash);
      const knownCanonicalUrls = new Set<string>();
      const knownContentHashes = new Set<string>();

      await q(`SAVEPOINT sp_known_articles`);
      try {
        const knownRes = await q(
          `SELECT canonical_url, content_hash
             FROM public.articles
            WHERE canonical_url = ANY($1::text[])
               OR (content_hash IS NOT NULL AND content_hash = ANY($2::text[]))`,
          [candidateUrls, candidateHashes]
        );
        for (const r of knownRes.rows || []) {
          if (r.canonical_url) knownCanonicalUrls.add(String(r.canonical_url));
          if (r.content_hash) knownContentHashes.add(String(r.content_hash));
        }
        await q(`RELEASE SAVEPOINT sp_known_articles`);
      } catch {
        await q(`ROLLBACK TO SAVEPOINT sp_known_articles`);
        const legacyKnownRes = await q(
          `SELECT canonical_url FROM public.articles WHERE canonical_url = ANY($1::text[])`,
          [candidateUrls]
        );
        for (const r of legacyKnownRes.rows || []) {
          if (r.canonical_url) knownCanonicalUrls.add(String(r.canonical_url));
        }
      }

      // Filtra matérias já persistidas para evitar trabalho redundante e ruído no pipeline
      const newUniqueArticles = initialDedup.unique.filter(
        (a) => !knownCanonicalUrls.has(a.canonicalUrl) && !knownContentHashes.has(a.contentHash)
      );
      totalDuplicatesRemoved += initialDedup.unique.length - newUniqueArticles.length;
      validUniqueCount = newUniqueArticles.length;

      if (newUniqueArticles.length === 0) {
        eventsUnchanged = initialDedup.unique.length;
        // Registra telemetria da execução idempotente (com SAVEPOINT)
        await q(`SAVEPOINT sp_run_log_noop`);
        try {
          await q(
            `INSERT INTO internal.ingestion_intelligence_runs (
              run_id, started_at, finished_at, duration_ms, articles_received, articles_valid,
              duplicates_removed, ambiguous_queued, events_created, events_updated, events_unchanged,
              entity_links_created, ai_calls_count, ai_failures_count, sql_queries_count, provider_stats
            ) VALUES ($1, $2, NOW(), $3, $4, 0, $5, 0, 0, 0, $6, 0, 0, 0, $7, $8::jsonb)`,
            [
              executionId,
              new Date(startTime),
              Date.now() - startTime,
              rawArticles.length,
              totalDuplicatesRemoved,
              eventsUnchanged,
              sqlQueriesCount + 1,
              JSON.stringify(providers),
            ]
          );
          await q(`RELEASE SAVEPOINT sp_run_log_noop`);
        } catch {
          await q(`ROLLBACK TO SAVEPOINT sp_run_log_noop`);
        }
        return;
      }

      // 3. Upsert em lote otimizado de fontes em public.news_sources
      const sourceMap = new Map<string, { id: string; authority: number }>();
      const uniqueDomains = Array.from(new Set(newUniqueArticles.map((a) => a.domain)));
      const existingSrcRes = await q(
        `SELECT id, domain, COALESCE(authority_score, 80) AS authority_score FROM public.news_sources WHERE domain = ANY($1::text[])`,
        [uniqueDomains]
      );
      for (const row of existingSrcRes.rows || []) {
        sourceMap.set(String(row.domain), {
          id: String(row.id),
          authority: Number(row.authority_score || 80),
        });
      }

      for (const art of newUniqueArticles) {
        if (sourceMap.has(art.domain)) continue;
        const sourceUuid = generateDeterministicUuidV5(`source:${art.domain}`);
        const baseSlug = generateSlug(art.sourceName || art.domain, 40);
        const uniqueSlug = `${baseSlug}-${sourceUuid.slice(0, 8)}`;

        const srcRes = await q(
          `INSERT INTO public.news_sources (
            id, name, slug, domain, country_code, language_code, authority_score, is_active, created_at, updated_at
          ) VALUES ($1, $2, $3, $4, 'BR', 'pt', 80, true, NOW(), NOW())
          ON CONFLICT (domain) DO UPDATE SET
            name = EXCLUDED.name,
            updated_at = NOW()
          RETURNING id, COALESCE(authority_score, 80) AS authority_score`,
          [sourceUuid, art.sourceName, uniqueSlug, art.domain]
        );

        sourceMap.set(art.domain, {
          id: srcRes.rows[0]?.id || sourceUuid,
          authority: Number(srcRes.rows[0]?.authority_score || 80),
        });
        sourcesUpserted++;
      }

      // 4. Persistência das matérias novas + matching de entidades em memória
      const clusterableArticles: ClusterableArticle[] = [];
      for (const art of newUniqueArticles) {
        const srcInfo = sourceMap.get(art.domain);
        const sourceId = srcInfo?.id || generateDeterministicUuidV5(`source:${art.domain}`);
        const articleUuid = generateDeterministicUuidV5(`article:${art.canonicalUrl}`);

        await q(`SAVEPOINT sp_insert_article_v26`);
        let savedId = articleUuid;
        let isNew = true;
        try {
          const artRes = await q(
            `INSERT INTO public.articles (
              id, source_id, canonical_url, url, title, description, author, image_url,
              language_code, published_at, content_hash, dedup_fingerprint, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pt', $9, $10, $11, NOW(), NOW())
            ON CONFLICT (canonical_url) DO UPDATE SET
              title = EXCLUDED.title,
              description = EXCLUDED.description,
              url = EXCLUDED.url,
              content_hash = COALESCE(EXCLUDED.content_hash, public.articles.content_hash),
              dedup_fingerprint = COALESCE(EXCLUDED.dedup_fingerprint, public.articles.dedup_fingerprint),
              image_url = COALESCE(EXCLUDED.image_url, public.articles.image_url),
              updated_at = NOW()
            RETURNING id, (xmax = 0) AS is_new`,
            [
              articleUuid,
              sourceId,
              art.canonicalUrl,
              art.url,
              art.title,
              art.description,
              art.author || null,
              art.imageUrl || null,
              art.publishedAt ? new Date(art.publishedAt) : new Date(),
              art.contentHash,
              art.dedupFingerprint,
            ]
          );
          savedId = artRes.rows[0]?.id || articleUuid;
          isNew = Boolean(artRes.rows[0]?.is_new);
          await q(`RELEASE SAVEPOINT sp_insert_article_v26`);
        } catch {
          await q(`ROLLBACK TO SAVEPOINT sp_insert_article_v26`);
          const legacyRes = await q(
            `INSERT INTO public.articles (
              id, source_id, canonical_url, url, title, description, author, image_url,
              language_code, published_at, created_at, updated_at
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pt', $9, NOW(), NOW())
            ON CONFLICT (canonical_url) DO UPDATE SET
              title = EXCLUDED.title,
              description = EXCLUDED.description,
              url = EXCLUDED.url,
              image_url = COALESCE(EXCLUDED.image_url, public.articles.image_url),
              updated_at = NOW()
            RETURNING id, (xmax = 0) AS is_new`,
            [
              articleUuid,
              sourceId,
              art.canonicalUrl,
              art.url,
              art.title,
              art.description,
              art.author || null,
              art.imageUrl || null,
              art.publishedAt ? new Date(art.publishedAt) : new Date(),
            ]
          );
          savedId = legacyRes.rows[0]?.id || articleUuid;
          isNew = Boolean(legacyRes.rows[0]?.is_new);
        }

        if (isNew) articlesPersisted++;

        const matchedEnts = matchCompiledEntities(`${art.title} • ${art.description || ''}`, entityMatchers);
        clusterableArticles.push({
          id: savedId,
          title: art.title,
          description: art.description || '',
          url: art.url,
          canonicalUrl: art.canonicalUrl,
          sourceName: art.sourceName,
          domain: art.domain,
          author: art.author,
          imageUrl: art.imageUrl,
          publishedAt: art.publishedAt || new Date().toISOString(),
          category: art.category,
          topicSlug: art.topicSlug,
          entityIds: matchedEnts,
          contentHash: art.contentHash,
          dedupFingerprint: art.dedupFingerprint,
          factualSignature: art.factualSignature,
          sourceAuthority: srcInfo?.authority || 80,
          isNewArticle: isNew,
        });
      }

      // 5. Prefetch em lote com janela temporal explícita dos eventos recentes do banco para Cross-Batch Clustering (M02 + M11)
      const existingDbEvents: CandidateDbEvent[] = [];
      await q(`SAVEPOINT sp_prefetch_db_events`);
      try {
        const dbEvRes = await q(
          `SELECT
             e.id, e.title, e.slug, e.summary, e.why_it_matters, e.status,
             COALESCE(e.editorial_state, e.status, 'DEVELOPING') AS editorial_state,
             COALESCE(e.relevance_score, 70) AS relevance_score,
             COALESCE(e.article_count, 1) AS article_count,
             COALESCE(e.revision, 1) AS revision,
             e.published_at, e.last_updated_at, e.last_fact_change_at,
             e.what_changed, e.update_history, e.primary_article_id, e.enrichment_provider,
             COALESCE(
               (SELECT array_agg(DISTINCT t.slug) FROM public.event_topics et JOIN public.topics t ON t.id::text = et.topic_id::text WHERE et.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS topic_slugs,
             COALESCE(
               (SELECT array_agg(DISTINCT ee.entity_id::text) FROM public.event_entities ee WHERE ee.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS entity_ids,
             COALESCE(
               (SELECT array_agg(DISTINCT ea.article_id::text) FROM public.event_articles ea WHERE ea.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS article_ids,
             COALESCE(
               (SELECT array_agg(DISTINCT ns.domain) FROM public.event_articles ea JOIN public.articles a ON a.id::text = ea.article_id::text JOIN public.news_sources ns ON ns.id::text = a.source_id::text WHERE ea.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS domains
           FROM public.events e
           WHERE COALESCE(e.last_updated_at, e.published_at, e.created_at) >= NOW() - ($1::int * INTERVAL '1 day')
           ORDER BY COALESCE(e.last_updated_at, e.published_at, e.created_at) DESC
           LIMIT $2`,
          [candidateWindowDays, maxCandidateEvents]
        );
        for (const r of dbEvRes.rows || []) {
          existingDbEvents.push({
            id: String(r.id),
            title: String(r.title),
            slug: String(r.slug),
            summary: String(r.summary || ''),
            whyItMatters: String(r.why_it_matters || ''),
            status: (r.status || 'DEVELOPING') as LegacyEventStatus,
            editorialState: (r.editorial_state || 'DEVELOPING') as EditorialLifecycleState,
            relevanceScore: Number(r.relevance_score || 70),
            articleCount: Number(r.article_count || 1),
            revision: Number(r.revision || 1),
            publishedAt: r.published_at ? new Date(r.published_at).toISOString() : new Date().toISOString(),
            lastUpdatedAt: r.last_updated_at ? new Date(r.last_updated_at).toISOString() : new Date().toISOString(),
            lastFactChangeAt: r.last_fact_change_at ? new Date(r.last_fact_change_at).toISOString() : null,
            whatChanged: r.what_changed || null,
            updateHistory: safeParseJsonArray<UpdateHistoryEntry>(r.update_history),
            topicSlugs: Array.isArray(r.topic_slugs) ? r.topic_slugs.filter(Boolean) : [],
            entityIds: Array.isArray(r.entity_ids) ? r.entity_ids.filter(Boolean) : [],
            articleIds: Array.isArray(r.article_ids) ? r.article_ids.filter(Boolean) : [],
            domains: Array.isArray(r.domains) ? r.domains.filter(Boolean) : [],
            primaryArticleId: r.primary_article_id ? String(r.primary_article_id) : null,
            factualSignature: extractFactualSignature(`${r.title} ${r.summary || ''}`),
            enrichmentProvider: r.enrichment_provider || null,
          });
        }
        await q(`RELEASE SAVEPOINT sp_prefetch_db_events`);
      } catch {
        await q(`ROLLBACK TO SAVEPOINT sp_prefetch_db_events`);
        const legacyEvRes = await q(
          `SELECT
             e.id, e.title, e.slug, e.summary, e.why_it_matters, e.status,
             COALESCE(e.relevance_score, 70) AS relevance_score,
             COALESCE(e.article_count, 1) AS article_count,
             COALESCE(e.revision, 1) AS revision,
             e.published_at, e.last_updated_at, e.primary_article_id,
             COALESCE(
               (SELECT array_agg(DISTINCT t.slug) FROM public.event_topics et JOIN public.topics t ON t.id::text = et.topic_id::text WHERE et.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS topic_slugs,
             COALESCE(
               (SELECT array_agg(DISTINCT ee.entity_id::text) FROM public.event_entities ee WHERE ee.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS entity_ids,
             COALESCE(
               (SELECT array_agg(DISTINCT ea.article_id::text) FROM public.event_articles ea WHERE ea.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS article_ids,
             COALESCE(
               (SELECT array_agg(DISTINCT ns.domain) FROM public.event_articles ea JOIN public.articles a ON a.id::text = ea.article_id::text JOIN public.news_sources ns ON ns.id::text = a.source_id::text WHERE ea.event_id::text = e.id::text),
               ARRAY[]::text[]
             ) AS domains
           FROM public.events e
           WHERE COALESCE(e.last_updated_at, e.published_at, e.created_at) >= NOW() - ($1::int * INTERVAL '1 day')
           ORDER BY COALESCE(e.last_updated_at, e.published_at, e.created_at) DESC
           LIMIT $2`,
          [candidateWindowDays, maxCandidateEvents]
        );
        for (const r of legacyEvRes.rows || []) {
          existingDbEvents.push({
            id: String(r.id),
            title: String(r.title),
            slug: String(r.slug),
            summary: String(r.summary || ''),
            whyItMatters: String(r.why_it_matters || ''),
            status: (r.status || 'DEVELOPING') as LegacyEventStatus,
            editorialState: (r.status || 'DEVELOPING') as EditorialLifecycleState,
            relevanceScore: Number(r.relevance_score || 70),
            articleCount: Number(r.article_count || 1),
            revision: Number(r.revision || 1),
            publishedAt: r.published_at ? new Date(r.published_at).toISOString() : new Date().toISOString(),
            lastUpdatedAt: r.last_updated_at ? new Date(r.last_updated_at).toISOString() : new Date().toISOString(),
            updateHistory: [],
            topicSlugs: Array.isArray(r.topic_slugs) ? r.topic_slugs.filter(Boolean) : [],
            entityIds: Array.isArray(r.entity_ids) ? r.entity_ids.filter(Boolean) : [],
            articleIds: Array.isArray(r.article_ids) ? r.article_ids.filter(Boolean) : [],
            domains: Array.isArray(r.domains) ? r.domains.filter(Boolean) : [],
            primaryArticleId: r.primary_article_id ? String(r.primary_article_id) : null,
            factualSignature: extractFactualSignature(`${r.title} ${r.summary || ''}`),
          });
        }
      }

      // 6. M02 Clustering Cross-Batch + Lote + Detecção de Ambiguidade (com pré-filtragem M11)
      const clusteringRes = clusterArticlesAgainstExistingAndBatch(
        clusterableArticles,
        existingDbEvents
      );
      const { clusters, ambiguousReviews } = clusteringRes;
      comparisonsExecuted = clusteringRes.stats?.comparisonsExecuted || 0;
      comparisonsAvoided = clusteringRes.stats?.comparisonsAvoided || 0;
      clusteringDurationMs = clusteringRes.stats?.clusteringDurationMs || 0;

      // Contagem de frequência temática para anti-dominância (M04)
      const topicCounts = new Map<string, number>();
      for (const cl of clusters) {
        topicCounts.set(cl.topicSlug, (topicCounts.get(cl.topicSlug) || 0) + 1);
      }

      // 7. M03 Lifecycle + M04 Score Global + M05/M06 Síntese + Persistência Atômica
      for (const cl of clusters) {
        const primary = cl.anchorArticle;
        const eventUuid = cl.existingDbEvent
          ? cl.existingDbEvent.id
          : generateDeterministicUuidV5(`event:${primary.canonicalUrl}`);
        const baseSlug = generateSlug(primary.title, 70);
        const eventSlug = cl.existingDbEvent ? cl.existingDbEvent.slug : `${baseSlug}-${eventUuid.slice(0, 8)}`;

        const preLifecycle = evaluateLifecycleTransition(cl);

        const distinctDomainsCount = preLifecycle.sourceDiversityCount;
        const scoreBreakdown = computeGlobalRelevanceScore({
          publishedAt: cl.existingDbEvent?.publishedAt || primary.publishedAt,
          lastUpdatedAt: primary.publishedAt,
          sourceAuthorities: cl.articles.map((a) => a.article.sourceAuthority || 80),
          sourceDiversityCount: distinctDomainsCount,
          articleCount: preLifecycle.totalArticleCount,
          editorialState: preLifecycle.editorialState,
          modality: primary.factualSignature.modality,
          entityCount: cl.entityIds.length,
          hasDescriptionEvidence: Boolean(primary.description && primary.description.length > 25),
          sameTopicFrequencyInBatch: topicCounts.get(cl.topicSlug) || 1,
        });

        const lifecycle = evaluateLifecycleTransition(cl, {
          nextRelevanceScore: scoreBreakdown.total,
        });

        // Se evento existente e nenhuma mudança material ocorreu:
        // - Ainda vincula event_articles para novas fontes repetitivas sem poluir revision/outbox
        // - Backfill automático de entidades caso o evento estivesse sem vínculos
        // - Atualiza estado passivo se STABILIZED/CLOSED
        if (cl.existingDbEvent && !lifecycle.hasMaterialChange) {
          const prevArtIds = new Set(cl.existingDbEvent.articleIds);
          const unlinkedNewItems = cl.articles.filter((item) => !prevArtIds.has(item.article.id));
          if (unlinkedNewItems.length > 0) {
            for (const item of unlinkedNewItems) {
              await q(
                `INSERT INTO public.event_articles (event_id, article_id, similarity_score, is_primary, created_at)
                 VALUES ($1, $2, $3, false, NOW())
                 ON CONFLICT (event_id, article_id) DO NOTHING`,
                [eventUuid, item.article.id, item.similarityScore]
              );
            }
            await q(`SAVEPOINT sp_non_material_counts`);
            try {
              await q(
                `UPDATE public.events
                    SET article_count = $2,
                        source_diversity_count = $3,
                        updated_at = NOW()
                  WHERE id = $1`,
                [eventUuid, lifecycle.totalArticleCount, lifecycle.sourceDiversityCount]
              );
              await q(`RELEASE SAVEPOINT sp_non_material_counts`);
            } catch {
              await q(`ROLLBACK TO SAVEPOINT sp_non_material_counts`);
              await q(`UPDATE public.events SET article_count = $2, updated_at = NOW() WHERE id = $1`, [
                eventUuid,
                lifecycle.totalArticleCount,
              ]);
            }
          }

          if (cl.existingDbEvent.entityIds.length === 0 && cl.entityIds.length > 0) {
            await q(`SAVEPOINT sp_entity_heal`);
            try {
              entityLinksCreated += await linkEventEntities((sql, p) => q(sql, p), eventUuid, cl.entityIds);
              await q(`RELEASE SAVEPOINT sp_entity_heal`);
            } catch {
              await q(`ROLLBACK TO SAVEPOINT sp_entity_heal`);
            }
          }

          eventsUnchanged++;
          if (lifecycle.editorialState !== cl.existingDbEvent.editorialState) {
            await q(`SAVEPOINT sp_passive_state_update`);
            try {
              await q(
                `UPDATE public.events SET status = $2, editorial_state = $3, updated_at = NOW() WHERE id = $1`,
                [eventUuid, lifecycle.legacyStatus, lifecycle.editorialState]
              );
              await q(`RELEASE SAVEPOINT sp_passive_state_update`);
            } catch {
              await q(`ROLLBACK TO SAVEPOINT sp_passive_state_update`);
            }
          }
          continue;
        }

        const structured = await enrichClusterHybrid(
          cl,
          lifecycle.editorialState,
          lifecycle.whatChanged,
          {
            enableAi: enableAi && aiBudget > 0,
            dryRun: false,
            aiCallBudgetRemaining: aiBudget,
            fetchFn: options?.aiFetchFn,
          }
        );
        if (structured.aiCalled) {
          aiCallsCount++;
          aiBudget = Math.max(0, aiBudget - 1);
        }
        if (structured.aiFailed) {
          aiFailuresCount++;
        }

        const keyPointsJson = JSON.stringify(structured.keyPoints);
        const breakdownJson = JSON.stringify(scoreBreakdown);
        const historyJson = JSON.stringify(lifecycle.updateHistory);
        const enrichmentStatus = structured.enrichmentProvider === 'nvidia_nim_hybrid' ? 'COMPLETED' : 'PENDING';

        if (!cl.existingDbEvent) {
          await q(`SAVEPOINT sp_insert_event_v26`);
          try {
            await q(
              `INSERT INTO public.events (
                id, title, slug, summary, why_it_matters, status, relevance_score,
                primary_article_id, article_count, first_seen_at, last_updated_at,
                published_at, created_at, updated_at, key_points, revision, enrichment_status,
                editorial_state, what_happened, what_changed, confidence_score,
                source_diversity_count, relevance_breakdown, update_history,
                enrichment_provider, last_fact_change_at
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7,
                $8, $9, NOW(), NOW(),
                $10, NOW(), NOW(), $11::jsonb, 1, $12,
                $13, $14, $15, $16,
                $17, $18::jsonb, $19::jsonb,
                $20, $21
              )`,
              [
                eventUuid,
                structured.title,
                eventSlug,
                structured.summary,
                structured.whyItMatters,
                lifecycle.legacyStatus,
                scoreBreakdown.total,
                primary.id,
                lifecycle.totalArticleCount,
                primary.publishedAt ? new Date(primary.publishedAt) : new Date(),
                keyPointsJson,
                enrichmentStatus,
                lifecycle.editorialState,
                structured.whatHappened,
                lifecycle.whatChanged,
                cl.confidenceScore,
                lifecycle.sourceDiversityCount,
                breakdownJson,
                historyJson,
                structured.enrichmentProvider,
                lifecycle.lastFactChangeAt ? new Date(lifecycle.lastFactChangeAt) : new Date(),
              ]
            );
            await q(`RELEASE SAVEPOINT sp_insert_event_v26`);
          } catch {
            await q(`ROLLBACK TO SAVEPOINT sp_insert_event_v26`);
            await q(
              `INSERT INTO public.events (
                id, title, slug, summary, why_it_matters, status, relevance_score,
                primary_article_id, article_count, first_seen_at, last_updated_at,
                published_at, created_at, updated_at, key_points, revision, enrichment_status
              ) VALUES (
                $1, $2, $3, $4, $5, $6, $7,
                $8, $9, NOW(), NOW(),
                $10, NOW(), NOW(), $11::jsonb, 1, $12
              )`,
              [
                eventUuid,
                structured.title,
                eventSlug,
                structured.summary,
                structured.whyItMatters,
                lifecycle.legacyStatus,
                scoreBreakdown.total,
                primary.id,
                lifecycle.totalArticleCount,
                primary.publishedAt ? new Date(primary.publishedAt) : new Date(),
                keyPointsJson,
                enrichmentStatus,
              ]
            );
          }
          eventsCreated++;
        } else {
          const effectiveScore = Math.max(cl.existingDbEvent.relevanceScore, scoreBreakdown.total);
          await q(`SAVEPOINT sp_update_event_v26`);
          try {
            await q(
              `UPDATE public.events SET
                article_count = $2,
                status = $3,
                last_updated_at = NOW(),
                updated_at = NOW(),
                key_points = $4::jsonb,
                why_it_matters = $5,
                revision = $6,
                relevance_score = $7,
                editorial_state = $8,
                what_happened = $9,
                what_changed = $10,
                confidence_score = $11,
                source_diversity_count = $12,
                relevance_breakdown = $13::jsonb,
                update_history = $14::jsonb,
                enrichment_provider = $15,
                last_fact_change_at = $16
              WHERE id = $1`,
              [
                eventUuid,
                lifecycle.totalArticleCount,
                lifecycle.legacyStatus,
                keyPointsJson,
                structured.whyItMatters,
                lifecycle.revision,
                effectiveScore,
                lifecycle.editorialState,
                structured.whatHappened,
                lifecycle.whatChanged,
                cl.confidenceScore,
                lifecycle.sourceDiversityCount,
                breakdownJson,
                historyJson,
                structured.enrichmentProvider,
                lifecycle.lastFactChangeAt ? new Date(lifecycle.lastFactChangeAt) : new Date(),
              ]
            );
            await q(`RELEASE SAVEPOINT sp_update_event_v26`);
          } catch {
            await q(`ROLLBACK TO SAVEPOINT sp_update_event_v26`);
            await q(
              `UPDATE public.events SET
                article_count = $2,
                status = $3,
                last_updated_at = NOW(),
                updated_at = NOW(),
                key_points = $4::jsonb,
                why_it_matters = $5,
                revision = $6,
                relevance_score = $7
              WHERE id = $1`,
              [
                eventUuid,
                lifecycle.totalArticleCount,
                lifecycle.legacyStatus,
                keyPointsJson,
                structured.whyItMatters,
                lifecycle.revision,
                effectiveScore,
              ]
            );
          }
          eventsUpdated++;
        }

        // Vincula artigos ao evento
        for (const item of cl.articles) {
          const isPrimary = !cl.existingDbEvent && item.isPrimary;
          await q(
            `INSERT INTO public.event_articles (event_id, article_id, similarity_score, is_primary, created_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (event_id, article_id) DO UPDATE SET
               similarity_score = EXCLUDED.similarity_score`,
            [eventUuid, item.article.id, item.similarityScore, isPrimary]
          );
        }

        // Vincula tópico real (sempre mantendo event_topics válido)
        const realTopicId = topicMap.get(cl.topicSlug) || generateDeterministicUuidV5(`topic:${cl.topicSlug}`);
        await q(
          `INSERT INTO public.event_topics (event_id, topic_id)
           VALUES ($1, $2)
           ON CONFLICT (event_id, topic_id) DO NOTHING`,
          [eventUuid, realTopicId]
        );

        // Vincula entidades reais
        const allEntityIds = Array.from(
          new Set([
            ...cl.entityIds,
            ...matchCompiledEntities(`${structured.title} • ${structured.summary} • ${structured.whyItMatters}`, entityMatchers),
          ])
        );
        if (allEntityIds.length > 0) {
          await q(`SAVEPOINT sp_event_entities`);
          try {
            entityLinksCreated += await linkEventEntities((sql, p) => q(sql, p), eventUuid, allEntityIds);
            await q(`RELEASE SAVEPOINT sp_event_entities`);
          } catch {
            await q(`ROLLBACK TO SAVEPOINT sp_event_entities`);
          }
        }

        // Outbox apenas se novelty gate liberou notificação
        if (lifecycle.shouldNotify) {
          const clusterSourceIds = Array.from(
            new Set(
              cl.articles
                .map((r) => sourceMap.get(r.article.domain)?.id)
                .filter((sid): sid is string => Boolean(sid))
            )
          );
          eventsToNotify.push({
            eventId: eventUuid,
            title: structured.title,
            summary: structured.summary,
            relevanceScore: Math.max(cl.existingDbEvent?.relevanceScore || 0, scoreBreakdown.total),
            entityIds: allEntityIds,
            topicIds: realTopicId ? [realTopicId] : [],
            sourceIds: clusterSourceIds,
            type: !cl.existingDbEvent ? 'NEWS_HIGH_RELEVANCE' : 'EVENT_UPDATED',
            eventRevision: lifecycle.revision,
            significantChangeReason: lifecycle.significantChangeReason,
          });
        }
      }

      // 8. Fila Segura de Casos Ambíguos (M02 — zero merge destrutivo)
      for (const rev of ambiguousReviews) {
        const candidateEventId = rev.candidateEventId.startsWith('http')
          ? generateDeterministicUuidV5(`event:${rev.candidateEventId}`)
          : rev.candidateEventId;
        await q(`SAVEPOINT sp_ambiguous_review`);
        try {
          const r = await q(
            `INSERT INTO internal.editorial_cluster_reviews (
              execution_id, article_id, article_title, article_url, article_domain,
              candidate_event_id, candidate_event_title, similarity_score, confidence_score,
              signals, conflict_flags, status
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, 'PENDING')
            ON CONFLICT (article_id, candidate_event_id) DO NOTHING
            RETURNING id`,
            [
              executionId,
              rev.articleId,
              rev.articleTitle,
              rev.articleUrl,
              rev.articleDomain,
              candidateEventId,
              rev.candidateEventTitle,
              rev.similarityScore,
              rev.confidenceScore,
              JSON.stringify(rev.signals),
              JSON.stringify(rev.conflictFlags),
            ]
          );
          if ((r.rows || []).length > 0) ambiguousQueued++;
          await q(`RELEASE SAVEPOINT sp_ambiguous_review`);
        } catch {
          await q(`ROLLBACK TO SAVEPOINT sp_ambiguous_review`);
        }
      }

      // 9. Transactional Outbox Atômica (somente eventos aprovados pelo Novelty Gate M03)
      for (const evtInput of eventsToNotify) {
        await q(`SAVEPOINT sp_notification_outbox`);
        const queueRes = await deps.enqueueOutboxFn(evtInput, {
          queryFn: (sql, p) => q(sql, p),
        });

        if (queueRes.enqueued) {
          await q(`RELEASE SAVEPOINT sp_notification_outbox`);
          outboxEnqueued++;
        } else {
          await q(`ROLLBACK TO SAVEPOINT sp_notification_outbox`);
          const errMsg = String(queueRes.error || '');
          const isLegacySchemaMissing =
            queueRes.errorCode === '42883' ||
            queueRes.errorCode === '42P01' ||
            (/enqueue_notification_outbox|notification_outbox/i.test(errMsg) &&
              /does not exist|n[aã]o existe|undefined_function/i.test(errMsg));

          if (!isLegacySchemaMissing) {
            throw new Error(
              `OUTBOX_ATOMIC_ENQUEUE_FAILED (${evtInput.eventId}): ${errMsg || 'Falha durável ao enfileirar alerta na outbox'}`
            );
          }
        }
      }

      // 10. Registra execução no log de telemetria interna (M09 + M10)
      await q(`SAVEPOINT sp_run_log`);
      try {
        await q(
          `INSERT INTO internal.ingestion_intelligence_runs (
            run_id, started_at, finished_at, duration_ms, articles_received, articles_valid,
            duplicates_removed, ambiguous_queued, events_created, events_updated, events_unchanged,
            entity_links_created, ai_calls_count, ai_failures_count, sql_queries_count, provider_stats
          ) VALUES ($1, $2, NOW(), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)`,
          [
            executionId,
            new Date(startTime),
            Date.now() - startTime,
            rawArticles.length,
            validUniqueCount,
            totalDuplicatesRemoved,
            ambiguousQueued,
            eventsCreated,
            eventsUpdated,
            eventsUnchanged,
            entityLinksCreated,
            aiCallsCount,
            aiFailuresCount,
            sqlQueriesCount + 1,
            JSON.stringify(providers),
          ]
        );
        await q(`RELEASE SAVEPOINT sp_run_log`);
      } catch {
        await q(`ROLLBACK TO SAVEPOINT sp_run_log`);
      }
    });

    return {
      executionId,
      success: true,
      dryRun: false,
      articlesFetched: rawArticles.length,
      deduplicatedCount: validUniqueCount,
      articlesPersisted,
      eventsCreated,
      eventsUpdated,
      sourcesUpserted,
      entityLinksCreated,
      outboxEnqueued,
      notificationsCreated: 0,
      duplicatesRemoved: totalDuplicatesRemoved,
      ambiguousQueued,
      eventsUnchanged,
      aiCallsCount,
      aiFailuresCount,
      sqlQueriesCount,
      comparisonsExecuted,
      comparisonsAvoided,
      clusteringDurationMs,
      durationMs: Date.now() - startTime,
      providers,
    };
  } catch (err: any) {
    const durationMs = Date.now() - startTime;
    console.error(`[Ingest Engine ${executionId}] Falha crítica (${durationMs}ms):`, err?.message || err);
    return {
      executionId,
      success: false,
      dryRun: isDryRun,
      articlesFetched: 0,
      deduplicatedCount: 0,
      articlesPersisted: 0,
      eventsCreated: 0,
      eventsUpdated: 0,
      sourcesUpserted: 0,
      sqlQueriesCount,
      durationMs,
      providers: {},
      error: err?.message || 'Falha no ciclo canônico de ingestão'
    };
  }
}
