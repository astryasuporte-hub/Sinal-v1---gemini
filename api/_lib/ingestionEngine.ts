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
  compileEntityMatchersWithDiagnostics,
  EntityCatalogDiagnostics,
  linkEventEntities,
  loadActiveEntityCatalogWithDiagnostics,
  matchCompiledEntities,
} from './entityMatcher.js';
import { enqueueNotificationOutbox } from './notificationOutbox.js';
import {
  executeResilientProviderJsonFetch,
  ProviderRunTelemetry,
  sanitizeProviderErrorMessage,
} from './intelligence/providerResilience.js';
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

export interface DryRunDecisionItem {
  clusterKey: string;
  action: 'CREATE_EVENT' | 'UPDATE_EVENT' | 'UNCHANGED';
  matchedEventId?: string | null;
  title: string;
  articlesCount: number;
  domains: string[];
  editorialState: string;
  confidenceScore: number;
  matchedEntityIds: string[];
}

export interface DryRunSimulationSummary {
  articlesReceived: number;
  validUniqueArticles: number;
  duplicatesRemoved: number;
  wouldCreateEvents: number;
  wouldUpdateEvents: number;
  wouldAttachOnlyEvents: number;
  wouldLeaveUnchanged: number;
  wouldKeepUnchanged: number;
  wouldQueueAmbiguous: number;
  wouldLinkEntities: number;
  wouldNotifyCount: number;
  predictedAvgSourcesPerEvent: number;
  clusters: DryRunClusterPreview[];
  decisions: DryRunDecisionItem[];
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
  entityDiagnostics?: EntityCatalogDiagnostics;
  entityLinkErrors?: string[];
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
  providers: Record<string, ProviderRunTelemetry | { configured: boolean; count: number; error?: string }>;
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

export interface FetchUpstreamOptions {
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  randomFn?: () => number;
  maxRetries?: number;
  maxInlineRetryWaitMs?: number;
  defaultCooldownMsOn429?: number;
  cacheTtlMs?: number;
}

function createInitialProviderTelemetry(configured: boolean): ProviderRunTelemetry {
  return {
    configured,
    count: 0,
    requestsAttempted: 0,
    requestsSucceeded: 0,
    retriesExecuted: 0,
    rateLimited429Count: 0,
    cacheHits: 0,
    failuresCount: 0,
    lastHttpStatus: null,
    httpStatuses: [],
    state: configured ? 'HEALTHY' : 'UNCONFIGURED',
    cooldownUntil: null,
    nextAllowedAttemptAt: null,
    retryAfterSeconds: null,
    durationMs: 0,
  };
}

function applyResilientOutcomeToProviderTelemetry(
  telemetry: ProviderRunTelemetry,
  outcome: Awaited<ReturnType<typeof executeResilientProviderJsonFetch>>
): void {
  telemetry.requestsAttempted += outcome.attempts;
  if (outcome.ok && !outcome.fromCache) telemetry.requestsSucceeded++;
  telemetry.retriesExecuted += outcome.retriesExecuted;
  telemetry.rateLimited429Count += outcome.rateLimited429Count;
  if (outcome.fromCache) telemetry.cacheHits++;
  if (!outcome.ok) telemetry.failuresCount++;
  telemetry.durationMs += outcome.durationMs;
  if (outcome.httpStatus !== null) telemetry.lastHttpStatus = outcome.httpStatus;
  if (outcome.httpStatuses.length > 0) {
    telemetry.httpStatuses.push(...outcome.httpStatuses);
  }
  if (outcome.cooldownUntil || outcome.skippedByCooldown) {
    telemetry.state = 'COOLDOWN';
    telemetry.cooldownUntil = outcome.cooldownUntil || telemetry.cooldownUntil;
    telemetry.nextAllowedAttemptAt = outcome.cooldownUntil || telemetry.nextAllowedAttemptAt;
    telemetry.retryAfterSeconds = outcome.retryAfterSeconds ?? telemetry.retryAfterSeconds;
  } else if (!outcome.ok && telemetry.state !== 'COOLDOWN') {
    telemetry.state = 'DEGRADED';
  }
  if (outcome.error) {
    telemetry.error = sanitizeProviderErrorMessage(outcome.error);
  }
}

export async function fetchAllUpstreamArticles(
  keywords = ['brasil', 'economia', 'tecnologia'],
  options?: FetchUpstreamOptions
): Promise<{
  articles: UpstreamArticle[];
  providers: Record<string, ProviderRunTelemetry>;
}> {
  const keys = getServerKeys();
  const collected: UpstreamArticle[] = [];
  const normalizedKeywords = Array.from(
    new Set(
      (Array.isArray(keywords) && keywords.length > 0 ? keywords : ['brasil', 'economia', 'tecnologia'])
        .map((k) => String(k || '').trim())
        .filter(Boolean)
    )
  ).slice(0, 3);

  const providers: Record<string, ProviderRunTelemetry> = {
    gnews: createInitialProviderTelemetry(Boolean(keys.GNEWS)),
    newsapi: createInitialProviderTelemetry(Boolean(keys.NEWSAPI)),
    worldnews: createInitialProviderTelemetry(Boolean(keys.WORLD_NEWS)),
  };

  if (keys.GNEWS) {
    for (const kw of normalizedKeywords) {
      const url = `https://gnews.io/api/v4/search?q=${encodeURIComponent(kw)}&lang=pt&country=br&max=10&apikey=${keys.GNEWS}`;
      const outcome = await executeResilientProviderJsonFetch<any>({
        provider: 'gnews',
        url,
        cacheKey: `gnews:${kw.toLowerCase()}`,
        maxRetries: options?.maxRetries,
        maxInlineRetryWaitMs: options?.maxInlineRetryWaitMs,
        defaultCooldownMsOn429: options?.defaultCooldownMsOn429,
        cacheTtlMs: options?.cacheTtlMs,
        fetchFn: options?.fetchFn,
        sleepFn: options?.sleepFn,
        nowFn: options?.nowFn,
        randomFn: options?.randomFn,
      });

      applyResilientOutcomeToProviderTelemetry(providers.gnews, outcome);

      if (outcome.ok && Array.isArray(outcome.data?.articles)) {
        for (const art of outcome.data.articles) {
          if (!art?.title || !art?.url) continue;
          let domain = 'gnews.io';
          try {
            domain = new URL(art.url).hostname.replace(/^www\./, '').toLowerCase();
          } catch {}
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
            topicSlug: cat.topicSlug,
          });
          providers.gnews.count++;
        }
      }

      // Se entrou em cooldown (HTTP 429), interrompe apenas as próximas keywords deste provedor
      // preservando cota e seguindo para os demais provedores (fallback gracioso).
      if (providers.gnews.state === 'COOLDOWN') {
        break;
      }
    }
  }

  if (keys.NEWSAPI) {
    for (const kw of normalizedKeywords) {
      const url = `https://newsapi.org/v2/everything?q=${encodeURIComponent(kw)}&language=pt&sortBy=publishedAt&pageSize=10&apiKey=${keys.NEWSAPI}`;
      const outcome = await executeResilientProviderJsonFetch<any>({
        provider: 'newsapi',
        url,
        cacheKey: `newsapi:${kw.toLowerCase()}`,
        headers: { 'User-Agent': 'FatosBR-Engine/1.0' },
        maxRetries: options?.maxRetries,
        maxInlineRetryWaitMs: options?.maxInlineRetryWaitMs,
        defaultCooldownMsOn429: options?.defaultCooldownMsOn429,
        cacheTtlMs: options?.cacheTtlMs,
        fetchFn: options?.fetchFn,
        sleepFn: options?.sleepFn,
        nowFn: options?.nowFn,
        randomFn: options?.randomFn,
      });

      applyResilientOutcomeToProviderTelemetry(providers.newsapi, outcome);

      if (outcome.ok && Array.isArray(outcome.data?.articles)) {
        for (const art of outcome.data.articles) {
          if (!art?.title || !art?.url || String(art.title).includes('[Removed]')) continue;
          let domain = 'newsapi.org';
          try {
            domain = new URL(art.url).hostname.replace(/^www\./, '').toLowerCase();
          } catch {}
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
            topicSlug: cat.topicSlug,
          });
          providers.newsapi.count++;
        }
      }

      if (providers.newsapi.state === 'COOLDOWN') {
        break;
      }
    }
  }

  if (keys.WORLD_NEWS) {
    const wnQuery = normalizedKeywords[0] || 'brasil';
    const url = `https://api.worldnewsapi.com/search-news?text=${encodeURIComponent(wnQuery)}&language=pt&number=10&api-key=${keys.WORLD_NEWS}`;
    const outcome = await executeResilientProviderJsonFetch<any>({
      provider: 'worldnews',
      url,
      cacheKey: `worldnews:${wnQuery.toLowerCase()}`,
      maxRetries: options?.maxRetries,
      maxInlineRetryWaitMs: options?.maxInlineRetryWaitMs,
      defaultCooldownMsOn429: options?.defaultCooldownMsOn429,
      cacheTtlMs: options?.cacheTtlMs,
      fetchFn: options?.fetchFn,
      sleepFn: options?.sleepFn,
      nowFn: options?.nowFn,
      randomFn: options?.randomFn,
    });

    applyResilientOutcomeToProviderTelemetry(providers.worldnews, outcome);

    if (outcome.ok && Array.isArray(outcome.data?.news)) {
      for (const item of outcome.data.news) {
        if (!item?.title || !item?.url) continue;
        let domain = 'worldnewsapi.com';
        try {
          domain = new URL(item.url).hostname.replace(/^www\./, '').toLowerCase();
        } catch {}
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
          topicSlug: cat.topicSlug,
        });
        providers.worldnews.count++;
      }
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
  providerFetchOptions?: FetchUpstreamOptions;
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
    const { articles: rawArticles, providers } = options?.providerFetchOptions
      ? await deps.fetchUpstreamFn(options?.keywords, options.providerFetchOptions)
      : await deps.fetchUpstreamFn(options?.keywords);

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
                wouldKeepUnchanged: 0,
                wouldQueueAmbiguous: 0,
                wouldLinkEntities: 0,
                wouldNotifyCount: 0,
                predictedAvgSourcesPerEvent: 0,
                clusters: [],
                decisions: [],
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
    let entityDiagnostics: EntityCatalogDiagnostics | undefined;
    const entityLinkErrors: string[] = [];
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

      const entityRes = await loadActiveEntityCatalogWithDiagnostics((sql, p) => qRead(sql, p));
      entityDiagnostics = entityRes.diagnostics;
      const entityMatchers = compileEntityMatchersWithDiagnostics(entityRes.catalog).matchers;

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
          entityDiagnostics,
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
            wouldKeepUnchanged: initialDedup.unique.length,
            wouldQueueAmbiguous: 0,
            wouldLinkEntities: 0,
            wouldNotifyCount: 0,
            predictedAvgSourcesPerEvent: 0,
            clusters: [],
            decisions: [],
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
      const decisionItems: DryRunDecisionItem[] = [];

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
          decisionItems.push({
            clusterKey: cl.existingDbEvent?.id || primary.canonicalUrl,
            action:
              action === 'CREATE'
                ? 'CREATE_EVENT'
                : action === 'UPDATE'
                  ? 'UPDATE_EVENT'
                  : 'UNCHANGED',
            matchedEventId: cl.existingDbEvent?.id || null,
            title: structured.title,
            articlesCount: lifecycle.totalArticleCount,
            domains: Array.from(new Set(cl.articles.map((a) => a.article.domain))),
            editorialState: lifecycle.editorialState,
            confidenceScore: cl.confidenceScore,
            matchedEntityIds: allEntityIds,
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
        entityDiagnostics,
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
          wouldKeepUnchanged: wouldLeaveUnchanged,
          wouldQueueAmbiguous: outcome.ambiguousReviews.length,
          wouldLinkEntities,
          wouldNotifyCount,
          predictedAvgSourcesPerEvent,
          clusters: clusterPreviews,
          decisions: decisionItems,
        },
      };
    }

    await deps.withTransaction(async (client) => {
      const q = async (text: string, params?: any[]) => {
        sqlQueriesCount++;
        return client.query(text, params);
      };

      // 0. Sonda única de capacidade do esquema (evita dezenas de SAVEPOINT/RELEASE por artigo/evento)
      let schemaKnown = false;
      let hasArticleV26Cols = true;
      let hasEventV26Cols = true;
      let hasSourceDiversityCol = true;
      try {
        const colRes = await q(
          `SELECT table_name, column_name
             FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name IN ('articles', 'events')
              AND column_name IN ('id', 'content_hash', 'editorial_state', 'source_diversity_count')`
        );
        const colRows = colRes.rows || [];
        if (colRows.length > 0) {
          schemaKnown = true;
          hasArticleV26Cols = colRows.some(
            (r: any) => r.table_name === 'articles' && r.column_name === 'content_hash'
          );
          hasEventV26Cols = colRows.some(
            (r: any) => r.table_name === 'events' && r.column_name === 'editorial_state'
          );
          hasSourceDiversityCol = colRows.some(
            (r: any) => r.table_name === 'events' && r.column_name === 'source_diversity_count'
          );
        }
      } catch {}

      // 1. Prefetch em lote: catálogo de entidades com diagnóstico + tópicos existentes
      const entityRes = await loadActiveEntityCatalogWithDiagnostics((sql, p) => q(sql, p));
      entityDiagnostics = entityRes.diagnostics;
      const entityMatchers = compileEntityMatchersWithDiagnostics(entityRes.catalog).matchers;

      const topicMap = new Map<string, string>();
      const existingTopics = await q(
        `SELECT id, slug, name FROM public.topics WHERE is_active = true OR is_active IS NULL`
      );
      for (const row of existingTopics.rows) {
        if (row.slug && row.id) topicMap.set(row.slug, row.id);
      }

      // Garante tópicos faltantes em lote único (sem N queries por tópico)
      const missingTopicsMap = new Map<string, { id: string; name: string; slug: string }>();
      for (const art of initialDedup.unique) {
        const slug = art.topicSlug;
        if (!topicMap.has(slug) && !missingTopicsMap.has(slug)) {
          missingTopicsMap.set(slug, {
            id: generateDeterministicUuidV5(`topic:${slug}`),
            name: art.category || (slug.charAt(0).toUpperCase() + slug.slice(1)),
            slug,
          });
        }
      }
      if (missingTopicsMap.size > 0) {
        const missingList = Array.from(missingTopicsMap.values());
        const placeholders: string[] = [];
        const params: any[] = [];
        let pIdx = 1;
        for (const t of missingList) {
          placeholders.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, true, false, NOW(), NOW())`);
          params.push(t.id, t.name, t.slug);
        }
        const insTopicsRes = await q(
          `INSERT INTO public.topics (id, name, slug, is_active, is_featured, created_at, updated_at)
           VALUES ${placeholders.join(', ')}
           ON CONFLICT (slug) DO NOTHING
           RETURNING id, slug`,
          params
        );
        for (const r of insTopicsRes.rows || []) {
          if (r.slug && r.id) topicMap.set(String(r.slug), String(r.id));
        }
        const stillMissingSlugs = missingList.filter((t) => !topicMap.has(t.slug)).map((t) => t.slug);
        if (stillMissingSlugs.length > 0) {
          const refetch = await q(
            `SELECT id, slug FROM public.topics WHERE slug = ANY($1::text[])`,
            [stillMissingSlugs]
          );
          for (const r of refetch.rows || []) {
            if (r.slug && r.id) topicMap.set(String(r.slug), String(r.id));
          }
          for (const t of missingList) {
            if (!topicMap.has(t.slug)) topicMap.set(t.slug, t.id);
          }
        }
      }

      // 2. Deduplicação persistente contra artigos já existentes no PostgreSQL (batch check!)
      const candidateUrls = initialDedup.unique.map((a) => a.canonicalUrl);
      const candidateHashes = initialDedup.unique.map((a) => a.contentHash);
      const knownCanonicalUrls = new Set<string>();
      const knownContentHashes = new Set<string>();

      if (schemaKnown) {
        if (hasArticleV26Cols) {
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
        } else {
          const legacyKnownRes = await q(
            `SELECT canonical_url FROM public.articles WHERE canonical_url = ANY($1::text[])`,
            [candidateUrls]
          );
          for (const r of legacyKnownRes.rows || []) {
            if (r.canonical_url) knownCanonicalUrls.add(String(r.canonical_url));
          }
        }
      } else {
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

      // 3. Upsert em lote único de fontes faltantes em public.news_sources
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

      const missingSourcesMap = new Map<string, { id: string; name: string; slug: string; domain: string }>();
      for (const art of newUniqueArticles) {
        if (sourceMap.has(art.domain) || missingSourcesMap.has(art.domain)) continue;
        const sourceUuid = generateDeterministicUuidV5(`source:${art.domain}`);
        const baseSlug = generateSlug(art.sourceName || art.domain, 40);
        missingSourcesMap.set(art.domain, {
          id: sourceUuid,
          name: art.sourceName || art.domain,
          slug: `${baseSlug}-${sourceUuid.slice(0, 8)}`,
          domain: art.domain,
        });
      }
      if (missingSourcesMap.size > 0) {
        const missingList = Array.from(missingSourcesMap.values());
        const placeholders: string[] = [];
        const params: any[] = [];
        let pIdx = 1;
        for (const s of missingList) {
          placeholders.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, 'BR', 'pt', 80, true, NOW(), NOW())`);
          params.push(s.id, s.name, s.slug, s.domain);
        }
        const srcBatchRes = await q(
          `INSERT INTO public.news_sources (
            id, name, slug, domain, country_code, language_code, authority_score, is_active, created_at, updated_at
          ) VALUES ${placeholders.join(', ')}
          ON CONFLICT (domain) DO UPDATE SET
            name = EXCLUDED.name,
            updated_at = NOW()
          RETURNING id, domain, COALESCE(authority_score, 80) AS authority_score`,
          params
        );
        for (const r of srcBatchRes.rows || []) {
          sourceMap.set(String(r.domain), {
            id: String(r.id),
            authority: Number(r.authority_score || 80),
          });
        }
        sourcesUpserted += missingList.length;
      }

      // 4. Persistência em lote das matérias novas + matching de entidades em memória
      const persistedArticleByUrl = new Map<string, { id: string; isNew: boolean }>();
      const preparedArticles = newUniqueArticles.map((art) => {
        const srcInfo = sourceMap.get(art.domain);
        const sourceId = srcInfo?.id || generateDeterministicUuidV5(`source:${art.domain}`);
        const articleUuid = generateDeterministicUuidV5(`article:${art.canonicalUrl}`);
        return { art, srcInfo, sourceId, articleUuid };
      });

      const persistArticlesBatchV26 = async (batch: typeof preparedArticles) => {
        const placeholders: string[] = [];
        const params: any[] = [];
        let pIdx = 1;
        for (const item of batch) {
          placeholders.push(
            `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, 'pt', $${pIdx++}, $${pIdx++}, $${pIdx++}, NOW(), NOW())`
          );
          params.push(
            item.articleUuid,
            item.sourceId,
            item.art.canonicalUrl,
            item.art.url,
            item.art.title,
            item.art.description,
            item.art.author || null,
            item.art.imageUrl || null,
            item.art.publishedAt ? new Date(item.art.publishedAt) : new Date(),
            item.art.contentHash,
            item.art.dedupFingerprint
          );
        }
        const artRes = await q(
          `INSERT INTO public.articles (
            id, source_id, canonical_url, url, title, description, author, image_url,
            language_code, published_at, content_hash, dedup_fingerprint, created_at, updated_at
          ) VALUES ${placeholders.join(', ')}
          ON CONFLICT (canonical_url) DO UPDATE SET
            title = EXCLUDED.title,
            description = EXCLUDED.description,
            url = EXCLUDED.url,
            content_hash = COALESCE(EXCLUDED.content_hash, public.articles.content_hash),
            dedup_fingerprint = COALESCE(EXCLUDED.dedup_fingerprint, public.articles.dedup_fingerprint),
            image_url = COALESCE(EXCLUDED.image_url, public.articles.image_url),
            updated_at = NOW()
          RETURNING id, canonical_url, (xmax = 0) AS is_new`,
          params
        );
        for (const r of artRes.rows || []) {
          persistedArticleByUrl.set(String(r.canonical_url), {
            id: String(r.id),
            isNew: Boolean(r.is_new),
          });
        }
      };

      const persistArticlesBatchLegacy = async (batch: typeof preparedArticles) => {
        const placeholders: string[] = [];
        const params: any[] = [];
        let pIdx = 1;
        for (const item of batch) {
          placeholders.push(
            `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, 'pt', $${pIdx++}, NOW(), NOW())`
          );
          params.push(
            item.articleUuid,
            item.sourceId,
            item.art.canonicalUrl,
            item.art.url,
            item.art.title,
            item.art.description,
            item.art.author || null,
            item.art.imageUrl || null,
            item.art.publishedAt ? new Date(item.art.publishedAt) : new Date()
          );
        }
        const legacyRes = await q(
          `INSERT INTO public.articles (
            id, source_id, canonical_url, url, title, description, author, image_url,
            language_code, published_at, created_at, updated_at
          ) VALUES ${placeholders.join(', ')}
          ON CONFLICT (canonical_url) DO UPDATE SET
            title = EXCLUDED.title,
            description = EXCLUDED.description,
            url = EXCLUDED.url,
            image_url = COALESCE(EXCLUDED.image_url, public.articles.image_url),
            updated_at = NOW()
          RETURNING id, canonical_url, (xmax = 0) AS is_new`,
          params
        );
        for (const r of legacyRes.rows || []) {
          persistedArticleByUrl.set(String(r.canonical_url), {
            id: String(r.id),
            isNew: Boolean(r.is_new),
          });
        }
      };

      const artChunkSize = 50;
      for (let i = 0; i < preparedArticles.length; i += artChunkSize) {
        const chunk = preparedArticles.slice(i, i + artChunkSize);
        if (schemaKnown) {
          if (hasArticleV26Cols) {
            await persistArticlesBatchV26(chunk);
          } else {
            await persistArticlesBatchLegacy(chunk);
          }
        } else {
          await q(`SAVEPOINT sp_insert_article_v26`);
          try {
            await persistArticlesBatchV26(chunk);
            await q(`RELEASE SAVEPOINT sp_insert_article_v26`);
          } catch {
            await q(`ROLLBACK TO SAVEPOINT sp_insert_article_v26`);
            await persistArticlesBatchLegacy(chunk);
          }
        }
      }

      const clusterableArticles: ClusterableArticle[] = [];
      for (const item of preparedArticles) {
        const saved = persistedArticleByUrl.get(item.art.canonicalUrl);
        const savedId = saved?.id || item.articleUuid;
        const isNew = saved ? saved.isNew : true;
        if (isNew) articlesPersisted++;

        const matchedEnts = matchCompiledEntities(
          `${item.art.title} • ${item.art.description || ''}`,
          entityMatchers
        );
        clusterableArticles.push({
          id: savedId,
          title: item.art.title,
          description: item.art.description || '',
          url: item.art.url,
          canonicalUrl: item.art.canonicalUrl,
          sourceName: item.art.sourceName,
          domain: item.art.domain,
          author: item.art.author,
          imageUrl: item.art.imageUrl,
          publishedAt: item.art.publishedAt || new Date().toISOString(),
          category: item.art.category,
          topicSlug: item.art.topicSlug,
          entityIds: matchedEnts,
          contentHash: item.art.contentHash,
          dedupFingerprint: item.art.dedupFingerprint,
          factualSignature: item.art.factualSignature,
          sourceAuthority: item.srcInfo?.authority || 80,
          isNewArticle: isNew,
        });
      }

      // 5. Prefetch em lote com janela temporal explícita dos eventos recentes do banco para Cross-Batch Clustering (M02 + M11)
      const existingDbEvents: CandidateDbEvent[] = [];
      const runPrefetchEventsV26 = async () => {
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
      };

      const runPrefetchEventsLegacy = async () => {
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
      };

      if (schemaKnown) {
        if (hasEventV26Cols) await runPrefetchEventsV26();
        else await runPrefetchEventsLegacy();
      } else {
        await q(`SAVEPOINT sp_prefetch_db_events`);
        try {
          await runPrefetchEventsV26();
          await q(`RELEASE SAVEPOINT sp_prefetch_db_events`);
        } catch {
          await q(`ROLLBACK TO SAVEPOINT sp_prefetch_db_events`);
          await runPrefetchEventsLegacy();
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

      const pendingEventArticles: Array<{
        eventId: string;
        articleId: string;
        similarityScore: number;
        isPrimary: boolean;
      }> = [];
      const pendingEventTopics: Array<{ eventId: string; topicId: string }> = [];
      const pendingEntityLinks: Array<{
        eventId: string;
        entityIds: string[];
        errorPrefix: 'ENTITY_HEAL_FAILED' | 'ENTITY_LINK_FAILED';
      }> = [];
      const pendingNewEvents: Array<{
        eventUuid: string;
        title: string;
        eventSlug: string;
        summary: string;
        whyItMatters: string;
        legacyStatus: LegacyEventStatus;
        relevanceScore: number;
        primaryArticleId: string;
        totalArticleCount: number;
        publishedAt: Date;
        keyPointsJson: string;
        enrichmentStatus: string;
        editorialState: EditorialLifecycleState;
        whatHappened: string;
        whatChanged: string | null;
        confidenceScore: number;
        sourceDiversityCount: number;
        breakdownJson: string;
        historyJson: string;
        enrichmentProvider: string;
        lastFactChangeAt: Date;
      }> = [];

      const flushEventArticlesBatch = async (
        items: Array<{ eventId: string; articleId: string; similarityScore: number; isPrimary: boolean }>
      ) => {
        for (let i = 0; i < items.length; i += 100) {
          const chunk = items.slice(i, i + 100);
          const placeholders: string[] = [];
          const params: any[] = [];
          let pIdx = 1;
          for (const it of chunk) {
            placeholders.push(`($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, NOW())`);
            params.push(it.eventId, it.articleId, it.similarityScore, it.isPrimary);
          }
          await q(
            `INSERT INTO public.event_articles (event_id, article_id, similarity_score, is_primary, created_at)
             VALUES ${placeholders.join(', ')}
             ON CONFLICT (event_id, article_id) DO UPDATE SET
               similarity_score = EXCLUDED.similarity_score`,
            params
          );
        }
      };

      const flushEventTopicsBatch = async (items: Array<{ eventId: string; topicId: string }>) => {
        for (let i = 0; i < items.length; i += 100) {
          const chunk = items.slice(i, i + 100);
          const placeholders: string[] = [];
          const params: any[] = [];
          let pIdx = 1;
          for (const it of chunk) {
            placeholders.push(`($${pIdx++}, $${pIdx++})`);
            params.push(it.eventId, it.topicId);
          }
          await q(
            `INSERT INTO public.event_topics (event_id, topic_id)
             VALUES ${placeholders.join(', ')}
             ON CONFLICT (event_id, topic_id) DO NOTHING`,
            params
          );
        }
      };

      const flushNewEventsBatch = async (rows: typeof pendingNewEvents) => {
        for (let i = 0; i < rows.length; i += 25) {
          const chunk = rows.slice(i, i + 25);
          const placeholders: string[] = [];
          const params: any[] = [];
          let pIdx = 1;
          if (hasEventV26Cols) {
            for (const ev of chunk) {
              placeholders.push(
                `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, NOW(), NOW(), $${pIdx++}, NOW(), NOW(), $${pIdx++}::jsonb, 1, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}::jsonb, $${pIdx++}::jsonb, $${pIdx++}, $${pIdx++})`
              );
              params.push(
                ev.eventUuid,
                ev.title,
                ev.eventSlug,
                ev.summary,
                ev.whyItMatters,
                ev.legacyStatus,
                ev.relevanceScore,
                ev.primaryArticleId,
                ev.totalArticleCount,
                ev.publishedAt,
                ev.keyPointsJson,
                ev.enrichmentStatus,
                ev.editorialState,
                ev.whatHappened,
                ev.whatChanged,
                ev.confidenceScore,
                ev.sourceDiversityCount,
                ev.breakdownJson,
                ev.historyJson,
                ev.enrichmentProvider,
                ev.lastFactChangeAt
              );
            }
            await q(
              `INSERT INTO public.events (
                id, title, slug, summary, why_it_matters, status, relevance_score,
                primary_article_id, article_count, first_seen_at, last_updated_at,
                published_at, created_at, updated_at, key_points, revision, enrichment_status,
                editorial_state, what_happened, what_changed, confidence_score,
                source_diversity_count, relevance_breakdown, update_history,
                enrichment_provider, last_fact_change_at
              ) VALUES ${placeholders.join(', ')}`,
              params
            );
          } else {
            for (const ev of chunk) {
              placeholders.push(
                `($${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}, NOW(), NOW(), $${pIdx++}, NOW(), NOW(), $${pIdx++}::jsonb, 1, $${pIdx++})`
              );
              params.push(
                ev.eventUuid,
                ev.title,
                ev.eventSlug,
                ev.summary,
                ev.whyItMatters,
                ev.legacyStatus,
                ev.relevanceScore,
                ev.primaryArticleId,
                ev.totalArticleCount,
                ev.publishedAt,
                ev.keyPointsJson,
                ev.enrichmentStatus
              );
            }
            await q(
              `INSERT INTO public.events (
                id, title, slug, summary, why_it_matters, status, relevance_score,
                primary_article_id, article_count, first_seen_at, last_updated_at,
                published_at, created_at, updated_at, key_points, revision, enrichment_status
              ) VALUES ${placeholders.join(', ')}`,
              params
            );
          }
        }
      };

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
        // - Ainda vincula event_articles em lote único sem poluir revision/outbox
        // - Backfill automático de entidades caso o evento estivesse sem vínculos
        // - Atualiza estado passivo se STABILIZED/CLOSED
        if (cl.existingDbEvent && !lifecycle.hasMaterialChange) {
          const prevArtIds = new Set(cl.existingDbEvent.articleIds);
          const unlinkedNewItems = cl.articles.filter((item) => !prevArtIds.has(item.article.id));
          if (unlinkedNewItems.length > 0) {
            for (const item of unlinkedNewItems) {
              pendingEventArticles.push({
                eventId: eventUuid,
                articleId: item.article.id,
                similarityScore: item.similarityScore,
                isPrimary: false,
              });
            }

            if (schemaKnown) {
              if (hasSourceDiversityCol) {
                await q(
                  `UPDATE public.events
                      SET article_count = $2,
                          source_diversity_count = $3,
                          updated_at = NOW()
                    WHERE id = $1`,
                  [eventUuid, lifecycle.totalArticleCount, lifecycle.sourceDiversityCount]
                );
              } else {
                await q(`UPDATE public.events SET article_count = $2, updated_at = NOW() WHERE id = $1`, [
                  eventUuid,
                  lifecycle.totalArticleCount,
                ]);
              }
            } else {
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
          }

          if (cl.existingDbEvent.entityIds.length === 0 && cl.entityIds.length > 0) {
            pendingEntityLinks.push({
              eventId: eventUuid,
              entityIds: cl.entityIds,
              errorPrefix: 'ENTITY_HEAL_FAILED',
            });
          }

          eventsUnchanged++;
          if (lifecycle.editorialState !== cl.existingDbEvent.editorialState) {
            if (schemaKnown) {
              if (hasEventV26Cols) {
                await q(
                  `UPDATE public.events SET status = $2, editorial_state = $3, updated_at = NOW() WHERE id = $1`,
                  [eventUuid, lifecycle.legacyStatus, lifecycle.editorialState]
                );
              } else {
                await q(
                  `UPDATE public.events SET status = $2, updated_at = NOW() WHERE id = $1`,
                  [eventUuid, lifecycle.legacyStatus]
                );
              }
            } else {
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

        const insertEventV26 = async () => {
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
        };

        const insertEventLegacy = async () => {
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
        };

        if (!cl.existingDbEvent) {
          if (schemaKnown) {
            pendingNewEvents.push({
              eventUuid,
              title: structured.title,
              eventSlug,
              summary: structured.summary,
              whyItMatters: structured.whyItMatters,
              legacyStatus: lifecycle.legacyStatus,
              relevanceScore: scoreBreakdown.total,
              primaryArticleId: primary.id,
              totalArticleCount: lifecycle.totalArticleCount,
              publishedAt: primary.publishedAt ? new Date(primary.publishedAt) : new Date(),
              keyPointsJson,
              enrichmentStatus,
              editorialState: lifecycle.editorialState,
              whatHappened: structured.whatHappened,
              whatChanged: lifecycle.whatChanged,
              confidenceScore: cl.confidenceScore,
              sourceDiversityCount: lifecycle.sourceDiversityCount,
              breakdownJson,
              historyJson,
              enrichmentProvider: structured.enrichmentProvider,
              lastFactChangeAt: lifecycle.lastFactChangeAt ? new Date(lifecycle.lastFactChangeAt) : new Date(),
            });
          } else {
            await q(`SAVEPOINT sp_insert_event_v26`);
            try {
              await insertEventV26();
              await q(`RELEASE SAVEPOINT sp_insert_event_v26`);
            } catch {
              await q(`ROLLBACK TO SAVEPOINT sp_insert_event_v26`);
              await insertEventLegacy();
            }
          }
          eventsCreated++;
        } else {
          const effectiveScore = Math.max(cl.existingDbEvent.relevanceScore, scoreBreakdown.total);
          const updateEventV26 = async () => {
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
          };

          const updateEventLegacy = async () => {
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
          };

          if (schemaKnown) {
            if (hasEventV26Cols) await updateEventV26();
            else await updateEventLegacy();
          } else {
            await q(`SAVEPOINT sp_update_event_v26`);
            try {
              await updateEventV26();
              await q(`RELEASE SAVEPOINT sp_update_event_v26`);
            } catch {
              await q(`ROLLBACK TO SAVEPOINT sp_update_event_v26`);
              await updateEventLegacy();
            }
          }
          eventsUpdated++;
        }

        // Acumula vínculos de artigos e tópicos para persistência em lote
        for (const item of cl.articles) {
          pendingEventArticles.push({
            eventId: eventUuid,
            articleId: item.article.id,
            similarityScore: item.similarityScore,
            isPrimary: !cl.existingDbEvent && item.isPrimary,
          });
        }

        const realTopicId = topicMap.get(cl.topicSlug) || generateDeterministicUuidV5(`topic:${cl.topicSlug}`);
        pendingEventTopics.push({ eventId: eventUuid, topicId: realTopicId });

        const allEntityIds = Array.from(
          new Set([
            ...cl.entityIds,
            ...matchCompiledEntities(`${structured.title} • ${structured.summary} • ${structured.whyItMatters}`, entityMatchers),
          ])
        );
        if (allEntityIds.length > 0) {
          pendingEntityLinks.push({
            eventId: eventUuid,
            entityIds: allEntityIds,
            errorPrefix: 'ENTITY_LINK_FAILED',
          });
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

      // Flush em lote respeitando FKs: events -> event_articles -> event_topics -> event_entities
      if (pendingNewEvents.length > 0) {
        await flushNewEventsBatch(pendingNewEvents);
      }
      if (pendingEventArticles.length > 0) {
        await flushEventArticlesBatch(pendingEventArticles);
      }
      if (pendingEventTopics.length > 0) {
        await flushEventTopicsBatch(pendingEventTopics);
      }
      for (const entItem of pendingEntityLinks) {
        await q(`SAVEPOINT sp_event_entities`);
        try {
          entityLinksCreated += await linkEventEntities((sql, p) => q(sql, p), entItem.eventId, entItem.entityIds);
          await q(`RELEASE SAVEPOINT sp_event_entities`);
        } catch (entErr: any) {
          await q(`ROLLBACK TO SAVEPOINT sp_event_entities`);
          entityLinkErrors.push(
            `${entItem.errorPrefix} (${entItem.eventId}): ${sanitizeProviderErrorMessage(entErr?.message || String(entErr))}`
          );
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
      entityDiagnostics,
      ...(entityLinkErrors.length > 0 ? { entityLinkErrors } : {}),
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
