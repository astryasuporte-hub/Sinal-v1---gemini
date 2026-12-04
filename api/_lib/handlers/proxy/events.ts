/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Vercel Serverless Function: Events & Ingestion Proxy Handler V2.6
 *
 * Evoluções V2.6 preservando 100% dos contratos legados:
 * - Filtro de tema por `slug` e `name` em `public.topics` (com normalização sem acentos)
 * - Suporte seguro a `sort=recent|relevance|personalized`
 * - Autenticação estrita de usuário via JWT (`Authorization: Bearer <token>`) — nunca confia em `userId` de query
 * - Personalização real via `user_entity_follows`, `user_topic_follows`, `user_source_follows`, `user_saved_events`
 *   com `Cache-Control: private, no-store` e `Vary: Authorization` quando personalizado
 * - Exposição segura de campos V2.6 (`editorialState`, `whatHappened`, `whatChanged`, `relevanceBreakdown`, `timeline`)
 *   com fallback transparente caso o banco legado ainda não possua as colunas aditivas V2.6.
 */

import { executeSql, isPostgresConfigured } from '../../postgres.js';
import { getServerSupabase } from '../../db.js';
import { sendJson, setCorsHeaders, readJsonBody } from '../../common.js';
import { enforceRateLimit } from '../../rateLimiter.js';
import { safeCompare } from '../../crypto.js';
import { runServerSideIngestion } from '../../ingestionEngine.js';
import { verifyAdminRequest } from '../../adminAuth.js';
import {
  attachTelemetryHeaders,
  computeWeakEtag,
  createTraceContext,
  withSpan,
} from '../../telemetry.js';
import { normalizePtText } from '../../intelligence/deduplication.js';
import {
  rankFeedEvents,
  UserPersonalizationProfile,
} from '../../intelligence/relevanceAndPersonalization.js';

export interface EventsHandlerTestDeps {
  isPostgresConfigured?: typeof isPostgresConfigured;
  executeSql?: typeof executeSql;
  getServerSupabase?: typeof getServerSupabase;
  enforceRateLimit?: typeof enforceRateLimit;
  resolveUserIdFromToken?: (token: string) => Promise<string | null>;
}

let testEventsDeps: EventsHandlerTestDeps | null = null;

export function setEventsHandlerTestDeps(deps: EventsHandlerTestDeps | null): void {
  testEventsDeps = deps;
}

export function encodeEventCursor(publishedAt: string | Date, id: string): string {
  const iso = publishedAt instanceof Date ? publishedAt.toISOString() : String(publishedAt || '');
  return Buffer.from(JSON.stringify({ p: iso, i: String(id) }), 'utf8').toString('base64url');
}

export function decodeEventCursor(raw: string | null): { publishedAt: string; id: string } | null {
  if (!raw || typeof raw !== 'string' || raw.length > 512) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded.p !== 'string' || typeof decoded.i !== 'string') return null;
    const ms = Date.parse(decoded.p);
    const id = decoded.i.trim().slice(0, 128);
    if (!Number.isFinite(ms) || !id) return null;
    return { publishedAt: new Date(ms).toISOString(), id };
  } catch {
    return null;
  }
}

function formatRelativeTimePt(isoOrDate: string | Date | null | undefined): string {
  if (!isoOrDate) return 'Recente';
  const ms = new Date(isoOrDate).getTime();
  if (!Number.isFinite(ms)) return 'Recente';
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  if (diffMin < 5) return 'Agora';
  if (diffMin < 60) return `Há ${diffMin} min`;
  const diffHrs = Math.floor(diffMin / 60);
  if (diffHrs < 24) return `Há ${diffHrs}h`;
  const diffDays = Math.floor(diffHrs / 24);
  if (diffDays === 1) return 'Ontem';
  if (diffDays <= 7) return `Há ${diffDays} dias`;
  return new Date(ms).toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
}

const ENTITY_SELECT_COLUMNS =
  'id, type, name, slug, description, image_url, website_url, country_code, is_verified, is_active, created_at, updated_at';

const NEWS_SOURCE_SELECT_COLUMNS =
  'id, name, slug, domain, logo_url, country_code, language_code, authority_score, is_active, created_at, updated_at';

const EVENT_ENTITY_SELECT_COLUMNS =
  'ent.id, ent.type, ent.name, ent.slug, ent.description, ent.image_url, ent.website_url, ent.country_code, ent.is_verified, ent.is_active';

function mapEntityRecord(row: any) {
  const normTypeRaw = String(row?.type || 'company').trim().toLowerCase();
  const type =
    normTypeRaw === 'person'
      ? 'person'
      : normTypeRaw === 'organization'
        ? 'organization'
        : 'company';
  const imageUrl = row?.image_url || undefined;
  const website = row?.website_url || undefined;
  const brandColor =
    type === 'person' ? '#8b5cf6' : type === 'organization' ? '#3b82f6' : '#10b981';

  return {
    id: String(row.id),
    name: row.name,
    slug: row.slug || undefined,
    type,
    description: row.description || '',
    website,
    websiteUrl: website,
    countryCode: row.country_code || undefined,
    isVerified: typeof row.is_verified === 'boolean' ? row.is_verified : undefined,
    isActive: typeof row.is_active === 'boolean' ? row.is_active : true,
    imageUrl,
    logoUrl: imageUrl,
    avatarUrl: type === 'person' ? imageUrl : undefined,
    brandColor,
    isFollowed: false
  };
}

function mapSourceRecord(row: any) {
  return {
    id: String(row.id),
    name: row.name,
    slug: row.slug || undefined,
    domain: row.domain,
    category: 'Notícias',
    logoUrl: row.logo_url || undefined,
    countryCode: row.country_code || undefined,
    languageCode: row.language_code || undefined,
    authorityScore: typeof row.authority_score === 'number' ? row.authority_score : undefined,
    isActive: typeof row.is_active === 'boolean' ? row.is_active : true,
    brandColor: '#64748b',
    isFollowed: false
  };
}

async function resolveAuthenticatedUserId(req: any, getSb: typeof getServerSupabase): Promise<string | null> {
  const authHeader = String(req?.headers?.authorization || '').trim();
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  if (testEventsDeps?.resolveUserIdFromToken) {
    try {
      return await testEventsDeps.resolveUserIdFromToken(token);
    } catch {
      return null;
    }
  }

  try {
    const sb = getSb();
    const { data, error } = await sb.auth.getUser(token);
    if (!error && data?.user?.id) return String(data.user.id);
  } catch {}
  return null;
}

async function loadUserPersonalizationProfile(
  userId: string,
  sqlExec: typeof executeSql
): Promise<UserPersonalizationProfile> {
  const profile: UserPersonalizationProfile = {
    userId,
    followedEntityIds: new Set<string>(),
    followedTopicSlugs: new Set<string>(),
    followedTopicNames: new Set<string>(),
    followedSourceIds: new Set<string>(),
    followedSourceDomains: new Set<string>(),
    savedTopicSlugs: new Set<string>(),
    viewedEventIds: new Set<string>(),
    hiddenEventIds: new Set<string>(),
  };

  const safeQuery = async (sql: string, params: any[]) => {
    try {
      return await sqlExec(sql, params);
    } catch {
      return { rows: [] as any[] };
    }
  };

  const [entRes, topRes, srcRes, savedRes, prefsRes] = await Promise.all([
    safeQuery(`SELECT entity_id::text AS id FROM public.user_entity_follows WHERE user_id::text = $1`, [userId]),
    safeQuery(
      `SELECT t.slug, t.name
         FROM public.user_topic_follows utf
         JOIN public.topics t ON t.id = utf.topic_id
        WHERE utf.user_id::text = $1`,
      [userId]
    ),
    safeQuery(
      `SELECT ns.id::text AS id, ns.domain
         FROM public.user_source_follows usf
         JOIN public.news_sources ns ON ns.id = usf.source_id
        WHERE usf.user_id::text = $1`,
      [userId]
    ),
    safeQuery(
      `SELECT DISTINCT t.slug
         FROM public.user_saved_events usev
         JOIN public.event_topics et ON et.event_id = usev.event_id
         JOIN public.topics t ON t.id = et.topic_id
        WHERE usev.user_id::text = $1`,
      [userId]
    ),
    safeQuery(
      `SELECT selected_themes FROM public.user_preferences WHERE id::text = $1 LIMIT 1`,
      [userId]
    ),
  ]);

  for (const r of entRes.rows || []) {
    if (r.id) profile.followedEntityIds.add(String(r.id));
  }
  for (const r of topRes.rows || []) {
    if (r.slug) profile.followedTopicSlugs.add(normalizePtText(r.slug));
    if (r.name) profile.followedTopicNames.add(normalizePtText(r.name));
  }
  for (const r of srcRes.rows || []) {
    if (r.id) profile.followedSourceIds.add(String(r.id));
    if (r.domain) profile.followedSourceDomains.add(String(r.domain).toLowerCase());
  }
  for (const r of savedRes.rows || []) {
    if (r.slug) profile.savedTopicSlugs.add(normalizePtText(r.slug));
  }
  const selThemes = prefsRes.rows?.[0]?.selected_themes;
  if (Array.isArray(selThemes)) {
    for (const th of selThemes) {
      if (typeof th === 'string' && th.trim()) {
        profile.followedTopicNames.add(normalizePtText(th));
        profile.followedTopicSlugs.add(normalizePtText(th).replace(/\s+/g, '-'));
      }
    }
  }

  return profile;
}

function buildTimeline(row: any, sources: any[]): Array<{ timestamp: string; label: string; sourceName?: string; state?: string }> {
  const items: Array<{ timestamp: string; label: string; sourceName?: string; state?: string }> = [];
  let history: any[] = [];
  if (Array.isArray(row?.update_history)) history = row.update_history;
  else if (typeof row?.update_history === 'string') {
    try {
      const p = JSON.parse(row.update_history);
      if (Array.isArray(p)) history = p;
    } catch {}
  }

  for (const h of history.slice(0, 6)) {
    if (h?.whatChanged && h?.at) {
      items.push({
        timestamp: String(h.at),
        label: String(h.whatChanged),
        state: h.editorialState ? String(h.editorialState) : undefined,
      });
    }
  }

  for (const s of sources.slice(0, 4)) {
    if (s?.publishedAt && s?.headline) {
      items.push({
        timestamp: String(s.publishedAt),
        label: String(s.headline),
        sourceName: String(s.sourceName || s.domain || ''),
      });
    }
  }

  items.sort((a, b) => Date.parse(b.timestamp || '0') - Date.parse(a.timestamp || '0'));
  return items.slice(0, 8);
}

export default async function handler(req: any, res: any) {
  const traceCtx = createTraceContext(req);
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  const pgConfigured = testEventsDeps?.isPostgresConfigured || isPostgresConfigured;
  const sqlExec = testEventsDeps?.executeSql || executeSql;
  const getSb = testEventsDeps?.getServerSupabase || getServerSupabase;
  const rateLimiter = testEventsDeps?.enforceRateLimit || enforceRateLimit;

  const urlObj = new URL(req.url, 'http://localhost');
  const pathname = urlObj.pathname;

  // ===========================================================================
  // ROTA 1: INGESTÃO CANÔNICA SERVER-SIDE (GET via Cron Vercel / POST via Admin)
  // ===========================================================================
  if (pathname.includes('/ingest')) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return sendJson(res, 405, {
        error: 'METHOD_NOT_ALLOWED',
        message: 'Endpoint de ingestão aceita apenas GET (Vercel Cron) ou POST (Admin Trigger).'
      });
    }

    const authHeader = String(req.headers['authorization'] || '').trim();
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    const cronSecret = process.env.CRON_SECRET || '';
    const adminSecret = process.env.ADMIN_SECRET || '';

    let isAuthorized = false;
    let authType = 'unauthorized';

    if (bearerToken && cronSecret && safeCompare(bearerToken, cronSecret)) {
      isAuthorized = true;
      authType = 'cron_secret';
    }

    if (!isAuthorized && bearerToken && adminSecret && safeCompare(bearerToken, adminSecret)) {
      isAuthorized = true;
      authType = 'admin_secret';
    }

    if (!isAuthorized && req.method === 'POST') {
      try {
        const isAdminSession = await verifyAdminRequest(req);
        if (isAdminSession) {
          isAuthorized = true;
          authType = 'admin_rbac_session';
        }
      } catch {}
    }

    if (!isAuthorized) {
      const rateLimitAllowed = await rateLimiter(req, res, 'general');
      if (!rateLimitAllowed) return;

      return sendJson(res, 401, {
        error: 'UNAUTHORIZED_CRON',
        code: 'UNAUTHORIZED_CRON',
        message: 'Acesso negado. A ingestão requer token de autorização criptográfico via Authorization: Bearer <CRON_SECRET>.'
      });
    }

    try {
      let keywords = ['brasil', 'economia', 'tecnologia'];
      let enableAiEnrichment: boolean | undefined;
      let dryRun = urlObj.searchParams.get('dryRun') === 'true';

      if (req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        if (Array.isArray(body?.keywords) && body.keywords.length > 0) {
          keywords = body.keywords.map(String).slice(0, 5);
        }
        if (typeof body?.enableAiEnrichment === 'boolean') {
          enableAiEnrichment = body.enableAiEnrichment;
        }
        if (typeof body?.dryRun === 'boolean') {
          dryRun = body.dryRun;
        }
      }

      const result = await runServerSideIngestion({ keywords, enableAiEnrichment, dryRun });

      return sendJson(res, 200, {
        success: result.success,
        ingestion: {
          executionId: result.executionId,
          dryRun: Boolean(result.dryRun),
          articlesFetched: result.articlesFetched,
          deduplicatedCount: result.deduplicatedCount,
          articlesPersisted: result.articlesPersisted,
          eventsCreated: result.eventsCreated,
          eventsUpdated: result.eventsUpdated,
          eventsUnchanged: result.eventsUnchanged ?? 0,
          duplicatesRemoved: result.duplicatesRemoved ?? 0,
          ambiguousQueued: result.ambiguousQueued ?? 0,
          entityLinksCreated: result.entityLinksCreated ?? 0,
          sourcesUpserted: result.sourcesUpserted,
          sqlQueriesCount: result.sqlQueriesCount ?? 0,
          comparisonsExecuted: result.comparisonsExecuted ?? 0,
          comparisonsAvoided: result.comparisonsAvoided ?? 0,
          clusteringDurationMs: result.clusteringDurationMs ?? 0,
          durationMs: result.durationMs,
          providers: result.providers,
          dryRunPreview: result.dryRunPreview,
          error: result.error
        },
        authType,
        serverTime: new Date().toISOString()
      });
    } catch (err: any) {
      console.error('[Ingest Handler Critical Error]', err?.message);
      return sendJson(res, 500, {
        error: 'INGESTION_FAILED',
        message: err?.message || 'Falha durante o pipeline de ingestão.'
      });
    }
  }

  // ===========================================================================
  // ROTA 2: CATÁLOGO PÚBLICO DE ENTIDADES & FONTES COM IMAGENS DO SUPABASE
  // ===========================================================================
  if (req.method === 'GET' && pathname.includes('/catalog')) {
    const rateLimitAllowed = await rateLimiter(req, res, 'general');
    if (!rateLimitAllowed) return;

    try {
      let entities: any[] = [];
      let sources: any[] = [];
      let entitiesOk = false;
      let sourcesOk = false;

      if (pgConfigured()) {
        const [entSettled, srcSettled] = await withSpan(traceCtx, 'db_catalog', () =>
          Promise.allSettled([
            sqlExec(
              `SELECT ${ENTITY_SELECT_COLUMNS}
               FROM public.entities
               WHERE COALESCE(is_active, TRUE) = TRUE
               ORDER BY name ASC`
            ),
            sqlExec(
              `SELECT ${NEWS_SOURCE_SELECT_COLUMNS}
               FROM public.news_sources
               WHERE COALESCE(is_active, TRUE) = TRUE
               ORDER BY name ASC`
            )
          ])
        );

        if (entSettled.status === 'fulfilled') {
          entitiesOk = true;
          entities = (entSettled.value.rows || []).map(mapEntityRecord);
        }
        if (srcSettled.status === 'fulfilled') {
          sourcesOk = true;
          sources = (srcSettled.value.rows || []).map(mapSourceRecord);
        }
      }

      if (!entitiesOk || !sourcesOk) {
        try {
          const client = getSb();
          const [entRes, srcRes] = await withSpan(traceCtx, 'sb_catalog', () =>
            Promise.all([
              !entitiesOk
                ? client
                    .from('entities')
                    .select(ENTITY_SELECT_COLUMNS)
                    .or('is_active.is.null,is_active.eq.true')
                    .order('name')
                : Promise.resolve(null),
              !sourcesOk
                ? client
                    .from('news_sources')
                    .select(NEWS_SOURCE_SELECT_COLUMNS)
                    .or('is_active.is.null,is_active.eq.true')
                    .order('name')
                : Promise.resolve(null)
            ])
          );

          if (entRes && !entRes.error && Array.isArray(entRes.data)) {
            entitiesOk = true;
            entities = entRes.data.map(mapEntityRecord);
          }
          if (srcRes && !srcRes.error && Array.isArray(srcRes.data)) {
            sourcesOk = true;
            sources = srcRes.data.map(mapSourceRecord);
          }
        } catch {}
      }

      attachTelemetryHeaders(res, traceCtx);

      if (!entitiesOk && !sourcesOk) {
        return sendJson(
          res,
          503,
          {
            success: false,
            error: 'CATALOG_UNAVAILABLE',
            code: 'CATALOG_UNAVAILABLE',
            message: 'Catálogo temporariamente indisponível. Tente novamente em instantes.',
            entities: [],
            sources: []
          },
          { 'Cache-Control': 'no-store' }
        );
      }

      if (!entitiesOk || !sourcesOk) {
        const degraded = [!entitiesOk ? 'entities' : null, !sourcesOk ? 'sources' : null].filter(Boolean);
        return sendJson(
          res,
          200,
          {
            success: true,
            partial: true,
            code: 'CATALOG_PARTIAL_UNAVAILABLE',
            degraded,
            warning: 'Parte do catálogo está temporariamente indisponível.',
            entities,
            sources
          },
          { 'Cache-Control': 'no-store' }
        );
      }

      const catalogEtag = computeWeakEtag(
        JSON.stringify({
          e: entities.map((x) => `${x.id}:${x.imageUrl || ''}:${x.website || ''}`),
          s: sources.map((x) => `${x.id}:${x.logoUrl || ''}`),
        })
      );
      const ifNoneMatch = String(req.headers?.['if-none-match'] || '').trim();
      if (ifNoneMatch && ifNoneMatch === catalogEtag) {
        res.setHeader('ETag', catalogEtag);
        res.setHeader('Vary', 'Accept-Encoding');
        res.statusCode = 304;
        res.end();
        return;
      }

      return sendJson(
        res,
        200,
        { success: true, partial: false, entities, sources },
        { ETag: catalogEtag, Vary: 'Accept-Encoding' }
      );
    } catch {
      attachTelemetryHeaders(res, traceCtx);
      return sendJson(
        res,
        503,
        {
          success: false,
          error: 'CATALOG_UNAVAILABLE',
          code: 'CATALOG_UNAVAILABLE',
          message: 'Catálogo temporariamente indisponível. Tente novamente em instantes.',
          entities: [],
          sources: []
        },
        { 'Cache-Control': 'no-store' }
      );
    }
  }

  // ===========================================================================
  // ROTA 3: CONSULTA CANÔNICA DE ACONTECIMENTOS (GET /api/proxy/events ou /feed)
  // ===========================================================================
  if (req.method === 'GET' && (pathname.includes('/events') || pathname.includes('/feed'))) {
    const rateLimitAllowed = await rateLimiter(req, res, 'general');
    if (!rateLimitAllowed) return;

    try {
      const limit = Math.min(50, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '30', 10) || 30));
      const decodedCursor = decodeEventCursor(urlObj.searchParams.get('cursor'));
      const offset = decodedCursor ? 0 : Math.max(0, parseInt(urlObj.searchParams.get('offset') || '0', 10) || 0);
      const categoryParam = urlObj.searchParams.get('category');
      const categoryFilter = categoryParam && categoryParam !== 'Todos' ? categoryParam.toLowerCase().trim() : null;
      const categorySlugGuess = categoryFilter ? normalizePtText(categoryFilter).replace(/\s+/g, '-') : null;

      const requestedSort = String(urlObj.searchParams.get('sort') || '').toLowerCase().trim();
      const authenticatedUserId = await resolveAuthenticatedUserId(req, getSb);
      const wantsPersonalized =
        Boolean(authenticatedUserId) && (requestedSort === 'personalized' || (!requestedSort && !decodedCursor));
      const sortMode: 'personalized' | 'relevance' | 'recent' =
        wantsPersonalized
          ? 'personalized'
          : requestedSort === 'relevance'
            ? 'relevance'
            : 'recent';

      const fetchWindowLimit = sortMode === 'recent' ? limit + 1 : Math.min(80, Math.max(limit * 2, 40));

      if (pgConfigured()) {
        try {
          const buildSql = (mode: 'v26' | 'legacy' | 'minimal') => `
            WITH paged_events AS (
              SELECT
                e.id,
                e.title,
                e.slug,
                e.summary,
                e.why_it_matters,
                ${mode === 'minimal' ? `'CONFIRMED'::text AS status,` : 'e.status,'}
                e.relevance_score,
                e.article_count,
                e.published_at,
                e.updated_at,
                ${mode === 'minimal' ? 'e.updated_at AS last_updated_at' : 'e.last_updated_at'}
                ${mode === 'v26'
                  ? `, e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                       e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider`
                  : ''}
              FROM public.events e
              WHERE
                ($3::text IS NULL OR EXISTS (
                  SELECT 1
                  FROM public.event_topics et_f
                  JOIN public.topics t_f ON t_f.id = et_f.topic_id
                  WHERE et_f.event_id = e.id
                    AND (
                      LOWER(t_f.name) LIKE ('%' || $3::text || '%')
                      ${mode === 'minimal'
                        ? `OR ($4::text IS NOT NULL AND LOWER(t_f.name) = $4::text)`
                        : `OR LOWER(t_f.slug) = $4::text OR LOWER(t_f.slug) LIKE ('%' || $4::text || '%')`}
                    )
                ))
                AND ($5::timestamptz IS NULL OR (
                  e.published_at < $5::timestamptz
                  OR (e.published_at = $5::timestamptz AND e.id::text < $6::text)
                ))
              ORDER BY e.published_at DESC, e.id DESC
              LIMIT $1 OFFSET $2
            )
            SELECT
              e.id,
              e.title,
              e.slug,
              e.summary,
              e.why_it_matters,
              e.status,
              e.relevance_score,
              e.article_count,
              e.published_at,
              e.updated_at,
              e.last_updated_at,
              ${mode === 'v26'
                ? `e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                   e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider,`
                : `e.status AS editorial_state, e.summary AS what_happened, NULL::text AS what_changed,
                   NULL::numeric AS confidence_score, NULL::int AS source_diversity_count,
                   '{}'::jsonb AS relevance_breakdown, '[]'::jsonb AS update_history, NULL::text AS enrichment_provider,`}
              COALESCE(
                (
                  SELECT a.image_url
                  FROM public.event_articles ea_img
                  JOIN public.articles a ON a.id = ea_img.article_id
                  WHERE ea_img.event_id = e.id AND a.image_url IS NOT NULL AND a.image_url != ''
                  ORDER BY ea_img.is_primary DESC
                  LIMIT 1
                ),
                NULL
              ) as image_url,
              COALESCE(
                (
                  SELECT t.name
                  FROM public.event_topics et
                  JOIN public.topics t ON t.id = et.topic_id
                  WHERE et.event_id = e.id
                  LIMIT 1
                ),
                'Brasil'
              ) as category,
              ${mode === 'minimal'
                ? `'[]'::json as topic_slugs,`
                : `COALESCE(
                (
                  SELECT json_agg(t.slug)
                  FROM public.event_topics et2
                  JOIN public.topics t ON t.id = et2.topic_id
                  WHERE et2.event_id = e.id
                ),
                '[]'::json
              ) as topic_slugs,`}
              COALESCE(
                json_agg(
                  json_build_object(
                    'id', ns.id,
                    'sourceName', COALESCE(ns.name, ns.domain, 'Fonte Verificada'),
                    'domain', ns.domain,
                    'logoUrl', ns.logo_url,
                    'headline', a.title,
                    'url', a.url,
                    'canonicalUrl', a.canonical_url,
                    'description', a.description,
                    'publishedAt', a.published_at,
                    'imageUrl', a.image_url,
                    'isPrimary', ea.is_primary
                  ) ORDER BY ea.is_primary DESC, a.published_at DESC
                ) FILTER (WHERE a.id IS NOT NULL),
                '[]'::json
              ) as sources,
              COALESCE(
                (
                  SELECT a.description
                  FROM public.event_articles ea_desc
                  JOIN public.articles a ON a.id = ea_desc.article_id
                  WHERE ea_desc.event_id = e.id
                  ORDER BY ea_desc.is_primary DESC
                  LIMIT 1
                ),
                e.summary
              ) as primary_description
            FROM paged_events e
            LEFT JOIN public.event_articles ea ON e.id = ea.event_id
            LEFT JOIN public.articles a ON ea.article_id = a.id
            LEFT JOIN public.news_sources ns ON a.source_id = ns.id
            GROUP BY e.id, e.title, e.slug, e.summary, e.why_it_matters, e.status,
                     e.relevance_score, e.article_count, e.published_at, e.updated_at, e.last_updated_at
                     ${mode === 'v26'
                       ? `, e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                            e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider`
                       : ''}
            ORDER BY e.published_at DESC, e.id DESC
          `;

          const queryParams = [
            fetchWindowLimit,
            sortMode === 'recent' ? offset : 0,
            categoryFilter,
            categorySlugGuess,
            sortMode === 'recent' && decodedCursor ? decodedCursor.publishedAt : null,
            sortMode === 'recent' && decodedCursor ? decodedCursor.id : null,
          ];

          const isMissingColumnErr = (err: any) =>
            err?.code === '42703' || /column .* does not exist/i.test(String(err?.message || ''));

          let dbRes: any;
          try {
            dbRes = await withSpan(traceCtx, 'db_events', () => sqlExec(buildSql('v26'), queryParams));
          } catch (v26ColErr: any) {
            if (!isMissingColumnErr(v26ColErr)) throw v26ColErr;
            try {
              dbRes = await withSpan(traceCtx, 'db_events_legacy', () => sqlExec(buildSql('legacy'), queryParams));
            } catch (legacyColErr: any) {
              if (!isMissingColumnErr(legacyColErr)) throw legacyColErr;
              dbRes = await withSpan(traceCtx, 'db_events_minimal', () => sqlExec(buildSql('minimal'), queryParams));
            }
          }

          const rawRows = dbRes.rows || [];

          // Carregar event_entities separadamente
          const entitiesByEventId = new Map<string, any[]>();
          const rowIds = rawRows.map((r: any) => String(r.id));
          if (rowIds.length > 0) {
            try {
              const eeRes = await withSpan(traceCtx, 'db_event_entities', () =>
                sqlExec(
                  `SELECT ee.event_id, ${EVENT_ENTITY_SELECT_COLUMNS}
                   FROM public.event_entities ee
                   JOIN public.entities ent ON ent.id::text = ee.entity_id::text
                   WHERE ee.event_id::text = ANY($1::text[])
                     AND COALESCE(ent.is_active, TRUE) = TRUE`,
                  [rowIds]
                )
              );
              for (const row of eeRes.rows || []) {
                const evKey = String(row.event_id);
                const list = entitiesByEventId.get(evKey) || [];
                list.push(mapEntityRecord(row));
                entitiesByEventId.set(evKey, list);
              }
            } catch {}
          }

          const mappedAll = rawRows.map((row: any) => {
            const rawSources = Array.isArray(row.sources) ? row.sources : [];
            // Deduplica visualmente fontes repetidas pela mesma URL canônica/manchete
            const seenSrcKey = new Set<string>();
            const dedupedSources = rawSources.filter((s: any) => {
              const k = String(s.canonicalUrl || s.url || `${s.domain}:${s.headline}`);
              if (seenSrcKey.has(k)) return false;
              seenSrcKey.add(k);
              return true;
            });

            const mainArticle = dedupedSources[0] || {};
            const itemCategory = row.category || 'Brasil';
            const topicSlugs = Array.isArray(row.topic_slugs) ? row.topic_slugs.filter(Boolean) : [];
            const divCount = Number(
              row.source_diversity_count ||
                new Set(dedupedSources.map((s: any) => String(s.domain || '').toLowerCase()).filter(Boolean)).size ||
                1
            );

            return {
              id: row.id,
              title: row.title,
              slug: row.slug || `evento-${row.id}`,
              summary: row.summary,
              whatHappened: row.what_happened || row.summary || row.primary_description || row.title,
              whyItMatters: row.why_it_matters || 'Fato apurado pelo motor editorial FatosBR.',
              whatChanged: row.what_changed || null,
              status: row.status || 'DEVELOPING',
              editorialState: row.editorial_state || row.status || 'DEVELOPING',
              confidenceScore: row.confidence_score !== null && row.confidence_score !== undefined ? Number(row.confidence_score) : undefined,
              sourcesConfirmedCount: divCount,
              relevanceBreakdown: row.relevance_breakdown || undefined,
              enrichmentProvider: row.enrichment_provider || undefined,
              category: itemCategory,
              topicSlugs,
              relevanceScore: Number(row.relevance_score || 80),
              imageUrl: row.image_url || mainArticle.imageUrl || null,
              publishedAt: row.published_at,
              updatedAt: row.last_updated_at || row.updated_at,
              relativeTime: formatRelativeTimePt(row.last_updated_at || row.published_at),
              sourceCountText: `${dedupedSources.length || row.article_count || 1} ${
                (dedupedSources.length || row.article_count || 1) === 1 ? 'fonte' : 'fontes'
              }`,
              entities: entitiesByEventId.get(String(row.id)) || [],
              sources: dedupedSources.map((s: any) => ({
                id: s.id,
                sourceName: s.sourceName,
                domain: s.domain,
                logoUrl: s.logoUrl || undefined,
                headline: s.headline,
                url: s.url,
                description: s.description,
                publishedAt: s.publishedAt
              })),
              timeline: buildTimeline(row, dedupedSources),
            };
          });

          let finalEvents = mappedAll;
          let hasMore = false;
          let nextCursor: string | null = null;

          if (sortMode === 'personalized' && authenticatedUserId) {
            const userProfile = await loadUserPersonalizationProfile(authenticatedUserId, sqlExec);
            const ranked = rankFeedEvents(mappedAll, userProfile, { sortMode: 'personalized' });
            const sliced = ranked.slice(offset, offset + limit);
            hasMore = ranked.length > offset + limit;
            finalEvents = sliced.map((item) => ({
              ...item.event,
              globalRelevanceScore: item.globalScore,
              personalRelevanceBoost: item.personalBoost,
              personalRelevanceReason: item.personalRelevanceReason,
              isDiscoverySlot: item.isDiscoverySlot,
            }));
          } else if (sortMode === 'relevance') {
            const ranked = rankFeedEvents(mappedAll, null, { sortMode: 'relevance' });
            const sliced = ranked.slice(offset, offset + limit);
            hasMore = ranked.length > offset + limit;
            finalEvents = sliced.map((item) => ({
              ...item.event,
              globalRelevanceScore: item.globalScore,
            }));
          } else {
            hasMore = mappedAll.length > limit;
            finalEvents = hasMore ? mappedAll.slice(0, limit) : mappedAll;
            const lastRow = finalEvents.length > 0 ? finalEvents[finalEvents.length - 1] : null;
            nextCursor = hasMore && lastRow ? encodeEventCursor(lastRow.publishedAt, String(lastRow.id)) : null;
          }

          attachTelemetryHeaders(res, traceCtx);

          if (sortMode === 'personalized') {
            return sendJson(
              res,
              200,
              {
                success: true,
                count: finalEvents.length,
                limit,
                offset,
                hasMore,
                nextCursor: null,
                sortMode,
                personalized: true,
                events: finalEvents,
                source: 'postgresql_canonical'
              },
              {
                'Cache-Control': 'private, no-store',
                Vary: 'Authorization, Accept-Encoding',
              }
            );
          }

          const etag = computeWeakEtag(
            JSON.stringify({
              c: categoryFilter || '',
              s: sortMode,
              cur: decodedCursor ? `${decodedCursor.publishedAt}:${decodedCursor.id}` : offset,
              items: finalEvents.map((r: any) => `${r.id}:${r.updatedAt || r.publishedAt}`),
            })
          );
          const ifNoneMatch = String(req.headers?.['if-none-match'] || '').trim();
          if (ifNoneMatch && ifNoneMatch === etag) {
            res.setHeader('ETag', etag);
            res.setHeader('Vary', 'Accept-Encoding');
            res.statusCode = 304;
            res.end();
            return;
          }

          return sendJson(
            res,
            200,
            {
              success: true,
              count: finalEvents.length,
              limit,
              offset,
              hasMore,
              nextCursor,
              sortMode,
              personalized: false,
              events: finalEvents,
              source: 'postgresql_canonical'
            },
            {
              ETag: etag,
              Vary: 'Accept-Encoding',
            }
          );
        } catch (pgErr: any) {
          console.warn('[Events API] Erro na query PostgreSQL, tentando fallback:', pgErr?.message);
        }
      }

      // 2. Fallback via Supabase Client server-side
      try {
        const client = getSb();
        const queryLimit = limit + 1;
        let sbQuery = client
          .from('events')
          .select('id, title, slug, summary, why_it_matters, status, published_at, updated_at, relevance_score, article_count')
          .order('published_at', { ascending: false });

        if (decodedCursor) {
          sbQuery = sbQuery.lt('published_at', decodedCursor.publishedAt).limit(queryLimit);
        } else {
          sbQuery = sbQuery.range(offset, offset + queryLimit - 1);
        }

        const { data, error } = await withSpan(traceCtx, 'sb_events', async () => sbQuery);

        if (!error && Array.isArray(data)) {
          const hasMore = data.length > limit;
          const pageData = hasMore ? data.slice(0, limit) : data;
          const lastRow = pageData.length > 0 ? pageData[pageData.length - 1] : null;
          const nextCursor = hasMore && lastRow ? encodeEventCursor(lastRow.published_at, String(lastRow.id)) : null;

          const sbEntitiesByEvent = new Map<string, any[]>();
          const sbSourcesByEvent = new Map<string, any[]>();
          const sbTopicByEvent = new Map<string, string>();
          const sbImageByEvent = new Map<string, string>();
          const eventIds = pageData.map((r: any) => String(r.id)).filter(Boolean);

          if (eventIds.length > 0) {
            try {
              const [eeLinksRes, eaLinksRes, etLinksRes] = await Promise.all([
                client.from('event_entities').select('event_id, entity_id').in('event_id', eventIds),
                client.from('event_articles').select('event_id, article_id, is_primary').in('event_id', eventIds),
                client.from('event_topics').select('event_id, topic_id').in('event_id', eventIds),
              ]);

              const etLinks = Array.isArray(etLinksRes?.data) ? etLinksRes.data : [];
              const topicIds = Array.from(new Set(etLinks.map((l: any) => String(l.topic_id)).filter(Boolean)));
              if (topicIds.length > 0) {
                const { data: topRows } = await client.from('topics').select('id, name, slug').in('id', topicIds);
                const topById = new Map((topRows || []).map((t: any) => [String(t.id), t]));
                for (const link of etLinks) {
                  const t = topById.get(String(link.topic_id));
                  if (t?.name && !sbTopicByEvent.has(String(link.event_id))) {
                    sbTopicByEvent.set(String(link.event_id), String(t.name));
                  }
                }
              }

              const eeLinks = Array.isArray(eeLinksRes?.data) ? eeLinksRes.data : [];
              const entityIds = Array.from(new Set(eeLinks.map((l: any) => String(l.entity_id)).filter(Boolean)));
              if (entityIds.length > 0) {
                const { data: entRows } = await client
                  .from('entities')
                  .select(ENTITY_SELECT_COLUMNS)
                  .in('id', entityIds)
                  .or('is_active.is.null,is_active.eq.true');
                const entById = new Map((entRows || []).map((e: any) => [String(e.id), mapEntityRecord(e)]));
                for (const link of eeLinks) {
                  const mappedEnt = entById.get(String(link.entity_id));
                  if (mappedEnt) {
                    const list = sbEntitiesByEvent.get(String(link.event_id)) || [];
                    list.push(mappedEnt);
                    sbEntitiesByEvent.set(String(link.event_id), list);
                  }
                }
              }

              const eaLinks = Array.isArray(eaLinksRes?.data) ? eaLinksRes.data : [];
              const articleIds = Array.from(new Set(eaLinks.map((l: any) => String(l.article_id)).filter(Boolean)));
              if (articleIds.length > 0) {
                const { data: artRows } = await client
                  .from('articles')
                  .select('id, source_id, title, url, canonical_url, description, published_at, image_url')
                  .in('id', articleIds);
                const artList = Array.isArray(artRows) ? artRows : [];
                const sourceIds = Array.from(new Set(artList.map((a: any) => String(a.source_id)).filter(Boolean)));
                let srcById = new Map<string, any>();
                if (sourceIds.length > 0) {
                  const { data: srcRows } = await client
                    .from('news_sources')
                    .select(NEWS_SOURCE_SELECT_COLUMNS)
                    .in('id', sourceIds);
                  srcById = new Map((srcRows || []).map((s: any) => [String(s.id), s]));
                }
                const artById = new Map(artList.map((a: any) => [String(a.id), a]));
                for (const link of eaLinks) {
                  const art = artById.get(String(link.article_id));
                  if (!art) continue;
                  const src = srcById.get(String(art.source_id));
                  const evId = String(link.event_id);
                  if (art.image_url && !sbImageByEvent.has(evId)) {
                    sbImageByEvent.set(evId, art.image_url);
                  }
                  const list = sbSourcesByEvent.get(evId) || [];
                  list.push({
                    id: src?.id || art.source_id,
                    sourceName: src?.name || src?.domain || 'Fonte Verificada',
                    domain: src?.domain,
                    logoUrl: src?.logo_url || undefined,
                    headline: art.title,
                    url: art.url,
                    description: art.description,
                    publishedAt: art.published_at
                  });
                  sbSourcesByEvent.set(evId, list);
                }
              }
            } catch {}
          }

          const events = pageData.map((row: any) => {
            const evId = String(row.id);
            const sources = sbSourcesByEvent.get(evId) || [];
            return {
              id: row.id,
              title: row.title,
              slug: row.slug || `evento-${row.id}`,
              summary: row.summary,
              whatHappened: row.summary || row.title,
              whyItMatters: row.why_it_matters || 'Fato em acompanhamento editorial.',
              editorialState: row.status || 'DEVELOPING',
              category: sbTopicByEvent.get(evId) || 'Brasil',
              relevanceScore: row.relevance_score || 90,
              imageUrl: sbImageByEvent.get(evId) || null,
              publishedAt: row.published_at,
              updatedAt: row.updated_at,
              relativeTime: formatRelativeTimePt(row.updated_at || row.published_at),
              sourceCountText: `${sources.length || row.article_count || 1} fonte(s)`,
              entities: sbEntitiesByEvent.get(evId) || [],
              sources
            };
          });

          attachTelemetryHeaders(res, traceCtx);
          return sendJson(res, 200, {
            success: true,
            count: events.length,
            limit,
            offset,
            hasMore,
            nextCursor,
            events,
            source: 'supabase_client'
          });
        }
      } catch {}

      attachTelemetryHeaders(res, traceCtx);
      return sendJson(res, 200, {
        success: true,
        count: 0,
        nextCursor: null,
        events: [],
        message: 'Nenhum acontecimento registrado até o momento.'
      });
    } catch (err: any) {
      return sendJson(res, 200, {
        success: true,
        count: 0,
        events: [],
        warning: 'Falha temporária ao consultar banco de dados.',
        error: err?.message
      });
    }
  }

  return sendJson(res, 405, { error: 'Método não permitido.' });
}
