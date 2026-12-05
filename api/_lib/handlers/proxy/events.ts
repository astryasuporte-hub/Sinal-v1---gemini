/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Vercel Serverless Function: Events & Ingestion Proxy Handler V2.7
 *
 * Evoluções V2.7 preservando 100% dos contratos V2.6 e legados:
 * - Feed Modes canônicos: `home`, `explore`, `following`, `trending`
 * - Busca server-side parametrizada (`q`), filtros por `topic`, `entityId`, `sourceId`, `updatedOnly`
 * - Autenticação estrita via JWT (`Authorization: Bearer <token>`) — ignora `userId` em query/body,
 *   retorna HTTP 401 explícito em token inválido ou `mode=following` / escrita sem sessão válida,
 *   e força `Cache-Control: private, no-store` + `Vary: Authorization` em respostas personalizadas/autenticadas.
 * - Paginação determinística por cursor em todos os modos (incluindo `personalized` / `home` / `following` / `explore`)
 *   sobre janela ampla de candidatos antes do ranqueamento.
 * - Continuidade de leitura (`POST /api/proxy/events` actions: `mark_viewed`, `toggle_hide`, `unhide`)
 *   persistida com deduplicação/throttling em `user_viewed_events` e `user_hidden_events`.
 * - Explainability estruturada lastreada exclusivamente em relações verificadas do banco.
 * - Contagens reais por entidade/tópico/fonte em `/api/proxy/catalog` e facetas em `mode=explore`.
 * - Telemetria PII-free em `internal.feed_request_telemetry` / ring buffer para Admin Feed Observability.
 */

import crypto from 'node:crypto';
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
  matchEventToUserFollows,
  rankFeedEvents,
  UserPersonalizationProfile,
} from '../../intelligence/relevanceAndPersonalization.js';
import {
  hasAnyPersonalizationSignal,
  loadCanonicalUserPersonalizationViaSql,
  loadCanonicalUserPersonalizationViaSupabase,
  normalizeSlugToken,
} from '../../intelligence/userPersonalization.js';
import {
  FeedAuthState,
  FeedObservabilityMode,
  recordFeedObservabilityEvent,
} from '../../intelligence/feedObservability.js';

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

export interface DecodedFeedCursor {
  version: 1 | 2;
  publishedAt?: string;
  id: string;
  offset?: number;
  mode?: string;
  filterHash?: string;
}

export function encodeEventCursor(publishedAt: string | Date, id: string): string {
  const iso = publishedAt instanceof Date ? publishedAt.toISOString() : String(publishedAt || '');
  return Buffer.from(JSON.stringify({ p: iso, i: String(id) }), 'utf8').toString('base64url');
}

export function encodeRankedCursor(params: {
  mode: string;
  offset: number;
  lastId: string;
  publishedAt?: string;
  filterHash: string;
}): string {
  return Buffer.from(
    JSON.stringify({
      v: 2,
      m: params.mode,
      o: Math.max(0, Math.round(params.offset)),
      i: String(params.lastId),
      p: params.publishedAt || '',
      fh: params.filterHash,
    }),
    'utf8'
  ).toString('base64url');
}

export function decodeEventCursor(raw: string | null): DecodedFeedCursor | null {
  if (!raw || typeof raw !== 'string' || raw.length > 512) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded.i !== 'string') return null;
    const id = decoded.i.trim().slice(0, 128);
    if (!id) return null;

    if (decoded.v === 2 && typeof decoded.o === 'number') {
      return {
        version: 2,
        offset: Math.max(0, Math.floor(decoded.o)),
        id,
        publishedAt: typeof decoded.p === 'string' ? decoded.p : undefined,
        mode: typeof decoded.m === 'string' ? decoded.m : undefined,
        filterHash: typeof decoded.fh === 'string' ? decoded.fh : undefined,
      };
    }

    if (typeof decoded.p !== 'string') return null;
    const ms = Date.parse(decoded.p);
    if (!Number.isFinite(ms)) return null;
    return {
      version: 1,
      publishedAt: new Date(ms).toISOString(),
      id,
    };
  } catch {
    return null;
  }
}

function computeFilterHash(parts: Record<string, string | boolean | null>): string {
  return crypto.createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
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

const TOPIC_SELECT_COLUMNS =
  'id, name, slug, description, icon, image_url, is_active, is_featured';

const TOPIC_SELECT_COLUMNS_LEGACY = 'id, name, slug, description';

const EVENT_ENTITY_SELECT_COLUMNS =
  'ent.id, ent.type, ent.name, ent.slug, ent.description, ent.image_url, ent.website_url, ent.country_code, ent.is_verified, ent.is_active';

const TOPIC_PALETTE = ['#3b82f6', '#10b981', '#8b5cf6', '#f59e0b', '#ec4899', '#06b6d4', '#6366f1', '#14b8a6'];

function deriveTopicColor(slugOrName: string): string {
  const input = String(slugOrName || 'tema').trim().toLowerCase();
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    hash = (hash * 31 + input.charCodeAt(i)) >>> 0;
  }
  return TOPIC_PALETTE[hash % TOPIC_PALETTE.length];
}

function isPgMissingColumnErr(err: any): boolean {
  const msg = String(err?.message || err?.details || '');
  return err?.code === '42703' || /column .* does not exist|schema cache/i.test(msg);
}

async function queryCatalogTopicsPg(sql: typeof executeSql, onQuery?: () => void) {
  try {
    onQuery?.();
    return await sql(
      `SELECT ${TOPIC_SELECT_COLUMNS}
       FROM public.topics
       WHERE COALESCE(is_active, TRUE) = TRUE
       ORDER BY name ASC`
    );
  } catch (err: any) {
    if (!isPgMissingColumnErr(err)) throw err;
  }
  try {
    onQuery?.();
    return await sql(
      `SELECT ${TOPIC_SELECT_COLUMNS_LEGACY}
       FROM public.topics
       ORDER BY name ASC`
    );
  } catch (err: any) {
    if (!isPgMissingColumnErr(err)) throw err;
  }
  try {
    onQuery?.();
    return await sql(`SELECT id, name, slug FROM public.topics ORDER BY name ASC`);
  } catch (err: any) {
    if (!isPgMissingColumnErr(err)) throw err;
  }
  onQuery?.();
  return await sql(`SELECT id, name FROM public.topics ORDER BY name ASC`);
}

async function queryCatalogTopicsSb(client: ReturnType<typeof getServerSupabase>) {
  const primary = await client
    .from('topics')
    .select(TOPIC_SELECT_COLUMNS)
    .or('is_active.is.null,is_active.eq.true')
    .order('name');
  if (!primary?.error || !isPgMissingColumnErr(primary.error)) {
    return primary;
  }
  const legacy = await client
    .from('topics')
    .select(TOPIC_SELECT_COLUMNS_LEGACY)
    .order('name');
  if (!legacy?.error || !isPgMissingColumnErr(legacy.error)) {
    return legacy;
  }
  return client.from('topics').select('id, name, slug').order('name');
}

function mapEntityRecord(row: any, recentEventsCount?: number) {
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
    isFollowed: false,
    ...(typeof recentEventsCount === 'number' ? { recentEventsCount } : {}),
  };
}

function mapSourceRecord(row: any, recentEventsCount?: number) {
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
    isFollowed: false,
    ...(typeof recentEventsCount === 'number' ? { recentEventsCount } : {}),
  };
}

function mapTopicRecord(row: any, recentEventsCount?: number) {
  const slug = row.slug || normalizeSlugToken(row.name || '');
  return {
    id: String(row.id),
    name: row.name,
    slug,
    category: 'Tema',
    description: row.description || '',
    icon: row.icon ?? null,
    imageUrl: row.image_url ?? null,
    isActive: typeof row.is_active === 'boolean' ? row.is_active : true,
    isFeatured: typeof row.is_featured === 'boolean' ? row.is_featured : false,
    brandColor: deriveTopicColor(slug || row.name),
    isFollowed: false,
    ...(typeof recentEventsCount === 'number' ? { recentEventsCount } : {}),
  };
}

async function resolveSessionIdentity(
  req: any,
  getSb: typeof getServerSupabase
): Promise<{ userId: string | null; authState: FeedAuthState }> {
  const authHeader = String(req?.headers?.authorization || '').trim();
  if (!authHeader) {
    return { userId: null, authState: 'anonymous' };
  }
  if (!authHeader.startsWith('Bearer ')) {
    return { userId: null, authState: 'invalid_token' };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { userId: null, authState: 'invalid_token' };
  }

  if (testEventsDeps?.resolveUserIdFromToken) {
    try {
      const uid = await testEventsDeps.resolveUserIdFromToken(token);
      return uid
        ? { userId: String(uid), authState: 'authenticated' }
        : { userId: null, authState: 'invalid_token' };
    } catch {
      return { userId: null, authState: 'invalid_token' };
    }
  }

  try {
    const sb = getSb();
    const { data, error } = await sb.auth.getUser(token);
    if (!error && data?.user?.id) {
      return { userId: String(data.user.id), authState: 'authenticated' };
    }
  } catch {}
  return { userId: null, authState: 'invalid_token' };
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

const recentViewThrottle = new Map<string, number>();

export default async function handler(req: any, res: any) {
  const startedAt = Date.now();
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
  // ROTA 2: CONTINUIDADE DE LEITURA & OCULTAÇÃO (POST /api/proxy/events ou /feed)
  // ===========================================================================
  if (req.method === 'POST' && (pathname.includes('/events') || pathname.includes('/feed'))) {
    const rateLimitAllowed = await rateLimiter(req, res, 'general');
    if (!rateLimitAllowed) return;

    const session = await resolveSessionIdentity(req, getSb);
    if (!session.userId) {
      await recordFeedObservabilityEvent(
        {
          feedMode: 'reading_state',
          authState: session.authState,
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: 0,
          httpStatus: 401,
          resultCount: 0,
          isEmpty: false,
          usedCursor: false,
          cacheHit: false,
          fallbackUsed: false,
          prefsFailed: false,
          errorCode: 'UNAUTHORIZED_SESSION',
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );
      return sendJson(
        res,
        401,
        {
          success: false,
          error: 'UNAUTHORIZED',
          code: 'UNAUTHORIZED_SESSION',
          message: 'Sessão autenticada obrigatória para registrar leitura ou ocultação.',
        },
        { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      );
    }

    const body = await readJsonBody(req).catch(() => ({}));
    const action = String(body?.action || '').trim().toLowerCase();
    const eventId = String(body?.eventId || '').trim();
    const validActions = new Set(['mark_viewed', 'toggle_hide', 'hide_event', 'unhide_event']);

    if (!validActions.has(action) || !eventId || eventId.length > 128) {
      return sendJson(
        res,
        400,
        {
          success: false,
          error: 'INVALID_READING_STATE_REQUEST',
          message: 'Informe action válida (mark_viewed, toggle_hide, hide_event, unhide_event) e eventId.',
        },
        { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      );
    }

    let sqlCount = 0;
    try {
      if (action === 'mark_viewed') {
        const throttleKey = `${session.userId}:${eventId}`;
        const lastRecorded = recentViewThrottle.get(throttleKey) || 0;
        const now = Date.now();
        if (now - lastRecorded < 20_000) {
          await recordFeedObservabilityEvent(
            {
              feedMode: 'reading_state',
              authState: 'authenticated',
              durationMs: now - startedAt,
              sqlQueriesCount: 0,
              httpStatus: 200,
              resultCount: 1,
              isEmpty: false,
              usedCursor: false,
              cacheHit: true,
              fallbackUsed: false,
              prefsFailed: false,
              errorCode: null,
            },
            { sqlExec, pgConfigured: pgConfigured() }
          );
          return sendJson(
            res,
            200,
            {
              success: true,
              action,
              eventId,
              throttled: true,
              viewedAt: new Date(lastRecorded).toISOString(),
            },
            { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
          );
        }

        const eventUpdatedAt = body?.eventUpdatedAt ? String(body.eventUpdatedAt) : null;
        if (pgConfigured()) {
          sqlCount++;
          await sqlExec(
            `INSERT INTO public.user_viewed_events (user_id, event_id, viewed_at, last_event_updated_at, view_count, created_at, updated_at)
             VALUES ($1::uuid, $2::uuid, NOW(), $3::timestamptz, 1, NOW(), NOW())
             ON CONFLICT (user_id, event_id)
             DO UPDATE SET
               viewed_at = NOW(),
               last_event_updated_at = COALESCE(EXCLUDED.last_event_updated_at, public.user_viewed_events.last_event_updated_at),
               view_count = public.user_viewed_events.view_count + 1,
               updated_at = NOW()`,
            [session.userId, eventId, eventUpdatedAt]
          );
        } else {
          const sb = getSb();
          await (sb as any).from('user_viewed_events').upsert(
            {
              user_id: session.userId,
              event_id: eventId,
              viewed_at: new Date().toISOString(),
              last_event_updated_at: eventUpdatedAt,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'user_id,event_id' }
          );
        }
        recentViewThrottle.set(throttleKey, now);
        if (recentViewThrottle.size > 2000) {
          const oldest = recentViewThrottle.keys().next().value;
          if (oldest) recentViewThrottle.delete(oldest);
        }

        await recordFeedObservabilityEvent(
          {
            feedMode: 'reading_state',
            authState: 'authenticated',
            durationMs: Date.now() - startedAt,
            sqlQueriesCount: sqlCount,
            httpStatus: 200,
            resultCount: 1,
            isEmpty: false,
            usedCursor: false,
            cacheHit: false,
            fallbackUsed: false,
            prefsFailed: false,
            errorCode: null,
          },
          { sqlExec, pgConfigured: pgConfigured() }
        );

        return sendJson(
          res,
          200,
          { success: true, action, eventId, throttled: false, viewedAt: new Date(now).toISOString() },
          { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        );
      }

      // Ocultar / desocultar evento
      const isUnhide = action === 'unhide_event';
      const hideReason = body?.reason ? String(body.reason).slice(0, 120) : 'user_hidden';
      let hidden = !isUnhide;

      if (pgConfigured()) {
        if (action === 'toggle_hide') {
          sqlCount++;
          const existing = await sqlExec(
            `SELECT 1 FROM public.user_hidden_events WHERE user_id::text = $1 AND event_id::text = $2 LIMIT 1`,
            [session.userId, eventId]
          );
          if ((existing.rows || []).length > 0) {
            sqlCount++;
            await sqlExec(
              `DELETE FROM public.user_hidden_events WHERE user_id::text = $1 AND event_id::text = $2`,
              [session.userId, eventId]
            );
            hidden = false;
          } else {
            sqlCount++;
            await sqlExec(
              `INSERT INTO public.user_hidden_events (user_id, event_id, reason, created_at)
               VALUES ($1::uuid, $2::uuid, $3, NOW())
               ON CONFLICT (user_id, event_id) DO NOTHING`,
              [session.userId, eventId, hideReason]
            );
            hidden = true;
          }
        } else if (isUnhide) {
          sqlCount++;
          await sqlExec(
            `DELETE FROM public.user_hidden_events WHERE user_id::text = $1 AND event_id::text = $2`,
            [session.userId, eventId]
          );
          hidden = false;
        } else {
          sqlCount++;
          await sqlExec(
            `INSERT INTO public.user_hidden_events (user_id, event_id, reason, created_at)
             VALUES ($1::uuid, $2::uuid, $3, NOW())
             ON CONFLICT (user_id, event_id) DO NOTHING`,
            [session.userId, eventId, hideReason]
          );
          hidden = true;
        }
      } else {
        const sb = getSb();
        if (isUnhide) {
          await (sb as any).from('user_hidden_events').delete().eq('user_id', session.userId).eq('event_id', eventId);
          hidden = false;
        } else {
          await (sb as any).from('user_hidden_events').upsert(
            { user_id: session.userId, event_id: eventId, reason: hideReason },
            { onConflict: 'user_id,event_id' }
          );
          hidden = true;
        }
      }

      await recordFeedObservabilityEvent(
        {
          feedMode: 'reading_state',
          authState: 'authenticated',
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: sqlCount,
          httpStatus: 200,
          resultCount: 1,
          isEmpty: false,
          usedCursor: false,
          cacheHit: false,
          fallbackUsed: false,
          prefsFailed: false,
          errorCode: null,
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );

      return sendJson(
        res,
        200,
        { success: true, action, eventId, hidden },
        { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      );
    } catch (err: any) {
      await recordFeedObservabilityEvent(
        {
          feedMode: 'reading_state',
          authState: 'authenticated',
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: sqlCount,
          httpStatus: 500,
          resultCount: 0,
          isEmpty: true,
          usedCursor: false,
          cacheHit: false,
          fallbackUsed: false,
          prefsFailed: false,
          errorCode: 'READING_STATE_PERSISTENCE_FAILED',
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );
      return sendJson(
        res,
        500,
        {
          success: false,
          error: 'READING_STATE_PERSISTENCE_FAILED',
          message: err?.message || 'Falha ao persistir estado de leitura.',
        },
        { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      );
    }
  }

  // ===========================================================================
  // ROTA 3: CATÁLOGO PÚBLICO DE ENTIDADES, TÓPICOS & FONTES COM CONTAGENS REAIS
  // ===========================================================================
  if (req.method === 'GET' && pathname.includes('/catalog')) {
    const rateLimitAllowed = await rateLimiter(req, res, 'general');
    if (!rateLimitAllowed) return;

    let sqlCount = 0;
    try {
      let entities: any[] = [];
      let sources: any[] = [];
      let topics: any[] = [];
      let entitiesOk = false;
      let sourcesOk = false;
      let topicsOk = false;
      const entityEventCounts = new Map<string, number>();
      const sourceEventCounts = new Map<string, number>();
      const topicEventCounts = new Map<string, number>();

      if (pgConfigured()) {
        const [entSettled, srcSettled, topSettled, entCntSettled, srcCntSettled, topCntSettled] =
          await withSpan(traceCtx, 'db_catalog', () =>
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
              ),
              queryCatalogTopicsPg(sqlExec, () => {
                sqlCount++;
              }),
              sqlExec(
                `SELECT ee.entity_id::text AS id, COUNT(DISTINCT ee.event_id)::int AS cnt
                 FROM public.event_entities ee
                 JOIN public.events e ON e.id = ee.event_id
                 WHERE e.published_at >= NOW() - INTERVAL '30 days'
                 GROUP BY ee.entity_id`
              ),
              sqlExec(
                `SELECT a.source_id::text AS id, COUNT(DISTINCT ea.event_id)::int AS cnt
                 FROM public.event_articles ea
                 JOIN public.articles a ON a.id = ea.article_id
                 JOIN public.events e ON e.id = ea.event_id
                 WHERE e.published_at >= NOW() - INTERVAL '30 days' AND a.source_id IS NOT NULL
                 GROUP BY a.source_id`
              ),
              sqlExec(
                `SELECT et.topic_id::text AS id, COUNT(DISTINCT et.event_id)::int AS cnt
                 FROM public.event_topics et
                 JOIN public.events e ON e.id = et.event_id
                 WHERE e.published_at >= NOW() - INTERVAL '30 days'
                 GROUP BY et.topic_id`
              ),
            ])
          );
        sqlCount += 5;

        if (entCntSettled.status === 'fulfilled') {
          for (const r of entCntSettled.value.rows || []) {
            entityEventCounts.set(String(r.id), Number(r.cnt || 0));
          }
        }
        if (srcCntSettled.status === 'fulfilled') {
          for (const r of srcCntSettled.value.rows || []) {
            sourceEventCounts.set(String(r.id), Number(r.cnt || 0));
          }
        }
        if (topCntSettled.status === 'fulfilled') {
          for (const r of topCntSettled.value.rows || []) {
            topicEventCounts.set(String(r.id), Number(r.cnt || 0));
          }
        }

        if (entSettled.status === 'fulfilled') {
          entitiesOk = true;
          entities = (entSettled.value.rows || []).map((r: any) =>
            mapEntityRecord(r, entityEventCounts.get(String(r.id)) ?? 0)
          );
        }
        if (srcSettled.status === 'fulfilled') {
          sourcesOk = true;
          sources = (srcSettled.value.rows || []).map((r: any) =>
            mapSourceRecord(r, sourceEventCounts.get(String(r.id)) ?? 0)
          );
        }
        if (topSettled.status === 'fulfilled') {
          topicsOk = true;
          topics = (topSettled.value.rows || []).map((r: any) =>
            mapTopicRecord(r, topicEventCounts.get(String(r.id)) ?? 0)
          );
        }
      }

      if (!entitiesOk || !sourcesOk || !topicsOk) {
        try {
          const client = getSb();
          const [entRes, srcRes, topRes] = await withSpan(traceCtx, 'sb_catalog', () =>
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
                : Promise.resolve(null),
              !topicsOk ? queryCatalogTopicsSb(client) : Promise.resolve(null),
            ])
          );

          if (entRes && !entRes.error && Array.isArray(entRes.data)) {
            entitiesOk = true;
            entities = entRes.data.map((r: any) => mapEntityRecord(r, 0));
          }
          if (srcRes && !srcRes.error && Array.isArray(srcRes.data)) {
            sourcesOk = true;
            sources = srcRes.data.map((r: any) => mapSourceRecord(r, 0));
          }
          if (topRes && !topRes.error && Array.isArray(topRes.data)) {
            topicsOk = true;
            topics = topRes.data.map((r: any) => mapTopicRecord(r, 0));
          }
        } catch {}
      }

      attachTelemetryHeaders(res, traceCtx);

      if (!entitiesOk && !sourcesOk && !topicsOk) {
        await recordFeedObservabilityEvent(
          {
            feedMode: 'catalog',
            authState: 'anonymous',
            durationMs: Date.now() - startedAt,
            sqlQueriesCount: sqlCount,
            httpStatus: 503,
            resultCount: 0,
            isEmpty: true,
            usedCursor: false,
            cacheHit: false,
            fallbackUsed: true,
            prefsFailed: false,
            errorCode: 'CATALOG_UNAVAILABLE',
          },
          { sqlExec, pgConfigured: pgConfigured() }
        );
        return sendJson(
          res,
          503,
          {
            success: false,
            error: 'CATALOG_UNAVAILABLE',
            code: 'CATALOG_UNAVAILABLE',
            message: 'Catálogo temporariamente indisponível. Tente novamente em instantes.',
            entities: [],
            sources: [],
            topics: [],
          },
          { 'Cache-Control': 'no-store' }
        );
      }

      if (!entitiesOk || !sourcesOk || !topicsOk) {
        const degraded = [
          !entitiesOk ? 'entities' : null,
          !sourcesOk ? 'sources' : null,
          !topicsOk ? 'topics' : null,
        ].filter(Boolean);
        await recordFeedObservabilityEvent(
          {
            feedMode: 'catalog',
            authState: 'anonymous',
            durationMs: Date.now() - startedAt,
            sqlQueriesCount: sqlCount,
            httpStatus: 200,
            resultCount: entities.length + sources.length + topics.length,
            isEmpty: entities.length + sources.length + topics.length === 0,
            usedCursor: false,
            cacheHit: false,
            fallbackUsed: true,
            prefsFailed: false,
            errorCode: 'CATALOG_PARTIAL_UNAVAILABLE',
          },
          { sqlExec, pgConfigured: pgConfigured() }
        );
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
            sources,
            topics,
          },
          { 'Cache-Control': 'no-store' }
        );
      }

      const catalogEtag = computeWeakEtag(
        JSON.stringify({
          e: entities.map((x) => `${x.id}:${x.recentEventsCount || 0}:${x.imageUrl || ''}`),
          s: sources.map((x) => `${x.id}:${x.recentEventsCount || 0}:${x.logoUrl || ''}`),
          t: topics.map((x) => `${x.id}:${x.recentEventsCount || 0}`),
        })
      );
      const ifNoneMatch = String(req.headers?.['if-none-match'] || '').trim();
      if (ifNoneMatch && ifNoneMatch === catalogEtag) {
        await recordFeedObservabilityEvent(
          {
            feedMode: 'catalog',
            authState: 'anonymous',
            durationMs: Date.now() - startedAt,
            sqlQueriesCount: sqlCount,
            httpStatus: 304,
            resultCount: entities.length + sources.length + topics.length,
            isEmpty: false,
            usedCursor: false,
            cacheHit: true,
            fallbackUsed: false,
            prefsFailed: false,
            errorCode: null,
          },
          { sqlExec, pgConfigured: pgConfigured() }
        );
        res.setHeader('ETag', catalogEtag);
        res.setHeader('Vary', 'Accept-Encoding');
        res.statusCode = 304;
        res.end();
        return;
      }

      await recordFeedObservabilityEvent(
        {
          feedMode: 'catalog',
          authState: 'anonymous',
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: sqlCount,
          httpStatus: 200,
          resultCount: entities.length + sources.length + topics.length,
          isEmpty: false,
          usedCursor: false,
          cacheHit: false,
          fallbackUsed: false,
          prefsFailed: false,
          errorCode: null,
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );

      return sendJson(
        res,
        200,
        { success: true, partial: false, entities, sources, topics },
        { ETag: catalogEtag, Vary: 'Accept-Encoding' }
      );
    } catch {
      attachTelemetryHeaders(res, traceCtx);
      await recordFeedObservabilityEvent(
        {
          feedMode: 'catalog',
          authState: 'anonymous',
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: sqlCount,
          httpStatus: 503,
          resultCount: 0,
          isEmpty: true,
          usedCursor: false,
          cacheHit: false,
          fallbackUsed: true,
          prefsFailed: false,
          errorCode: 'CATALOG_UNAVAILABLE',
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );
      return sendJson(
        res,
        503,
        {
          success: false,
          error: 'CATALOG_UNAVAILABLE',
          code: 'CATALOG_UNAVAILABLE',
          message: 'Catálogo temporariamente indisponível. Tente novamente em instantes.',
          entities: [],
          sources: [],
          topics: [],
        },
        { 'Cache-Control': 'no-store' }
      );
    }
  }

  // ===========================================================================
  // ROTA 4: CONSULTA CANÔNICA DE ACONTECIMENTOS (GET /api/proxy/events ou /feed)
  // ===========================================================================
  if (req.method === 'GET' && (pathname.includes('/events') || pathname.includes('/feed'))) {
    const rateLimitAllowed = await rateLimiter(req, res, 'general');
    if (!rateLimitAllowed) return;

    let sqlCount = 0;
    let fallbackUsed = false;
    let prefsFailed = false;
    let feedMode: FeedObservabilityMode = 'home';
    let sessionState: { userId: string | null; authState: FeedAuthState } = {
      userId: null,
      authState: 'anonymous',
    };

    try {
      const rawMode = String(urlObj.searchParams.get('mode') || '').toLowerCase().trim();
      const requestedSort = String(urlObj.searchParams.get('sort') || '').toLowerCase().trim();
      const limit = Math.min(50, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '30', 10) || 30));
      const decodedCursor = decodeEventCursor(urlObj.searchParams.get('cursor'));
      const offset = decodedCursor?.version === 2 ? decodedCursor.offset || 0 : decodedCursor ? 0 : Math.max(0, parseInt(urlObj.searchParams.get('offset') || '0', 10) || 0);

      const categoryParam = urlObj.searchParams.get('topic') || urlObj.searchParams.get('category');
      const categoryFilter = categoryParam && categoryParam !== 'Todos' ? categoryParam.toLowerCase().trim() : null;
      const categorySlugGuess = categoryFilter ? normalizeSlugToken(categoryFilter) : null;
      const searchQueryRaw = String(urlObj.searchParams.get('q') || '').trim().slice(0, 120);
      const searchQuery = searchQueryRaw.length > 0 ? searchQueryRaw.toLowerCase() : null;
      const entityIdFilter = String(urlObj.searchParams.get('entityId') || '').trim().slice(0, 128) || null;
      const sourceIdFilter = String(urlObj.searchParams.get('sourceId') || '').trim().slice(0, 128) || null;
      const updatedOnly = urlObj.searchParams.get('updatedOnly') === 'true';
      const includeExploreFacets = urlObj.searchParams.get('includeExploreFacets') === 'true' || rawMode === 'explore';

      sessionState = await resolveSessionIdentity(req, getSb);
      const authenticatedUserId = sessionState.userId;

      if (rawMode === 'explore') feedMode = 'explore';
      else if (rawMode === 'following') feedMode = 'following';
      else if (rawMode === 'trending') feedMode = 'trending';
      else feedMode = 'home';

      // Segurança M08: Rejeitar token inválido explícito (nunca vazar ou degradar silenciosamente)
      if (sessionState.authState === 'invalid_token') {
        await recordFeedObservabilityEvent(
          {
            feedMode,
            authState: 'invalid_token',
            durationMs: Date.now() - startedAt,
            sqlQueriesCount: sqlCount,
            httpStatus: 401,
            resultCount: 0,
            isEmpty: true,
            usedCursor: Boolean(decodedCursor),
            cacheHit: false,
            fallbackUsed: false,
            prefsFailed: false,
            errorCode: 'INVALID_SESSION_TOKEN',
          },
          { sqlExec, pgConfigured: pgConfigured() }
        );
        return sendJson(
          res,
          401,
          {
            success: false,
            error: 'UNAUTHORIZED',
            code: 'INVALID_SESSION_TOKEN',
            message: 'Token de sessão inválido ou expirado.',
          },
          { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        );
      }

      // Segurança M04/M08: Seguindo exige sessão autenticada
      if (feedMode === 'following' && !authenticatedUserId) {
        await recordFeedObservabilityEvent(
          {
            feedMode: 'following',
            authState: 'anonymous',
            durationMs: Date.now() - startedAt,
            sqlQueriesCount: sqlCount,
            httpStatus: 401,
            resultCount: 0,
            isEmpty: true,
            usedCursor: Boolean(decodedCursor),
            cacheHit: false,
            fallbackUsed: false,
            prefsFailed: false,
            errorCode: 'AUTHENTICATION_REQUIRED',
          },
          { sqlExec, pgConfigured: pgConfigured() }
        );
        return sendJson(
          res,
          401,
          {
            success: false,
            error: 'AUTHENTICATION_REQUIRED',
            code: 'AUTHENTICATION_REQUIRED',
            message: 'Autenticação necessária para acessar o feed Seguindo.',
          },
          { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
        );
      }

      const sortMode: 'personalized' | 'relevance' | 'recent' | 'following' | 'explore' | 'trending' =
        feedMode === 'following'
          ? 'following'
          : feedMode === 'explore'
            ? requestedSort === 'recent'
              ? 'recent'
              : 'explore'
            : feedMode === 'trending'
              ? 'trending'
              : requestedSort === 'recent'
                ? 'recent'
                : requestedSort === 'relevance'
                  ? 'relevance'
                  : authenticatedUserId && (requestedSort === 'personalized' || !requestedSort)
                    ? 'personalized'
                    : requestedSort === 'personalized'
                      ? 'relevance'
                      : !requestedSort && !authenticatedUserId
                        ? 'recent'
                        : 'relevance';

      const isUserScoped = Boolean(authenticatedUserId) && (sortMode === 'personalized' || sortMode === 'following' || feedMode === 'home');
      const filterHash = computeFilterHash({
        feedMode,
        sortMode,
        categoryFilter,
        searchQuery,
        entityIdFilter,
        sourceIdFilter,
        updatedOnly,
      });

      // Janela ampla de candidatos antes do ranqueamento para nunca perder itens relevantes na página 1/2
      const fetchWindowLimit =
        sortMode === 'recent' && (!decodedCursor?.version || decodedCursor?.version === 1)
          ? authenticatedUserId
            ? Math.min(100, limit + 25)
            : limit + 1
          : Math.min(300, Math.max(limit * 8, 220));

      if (pgConfigured()) {
        try {
          const buildSql = (mode: 'v27' | 'v26' | 'legacy' | 'minimal') => `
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
                ${mode === 'v27'
                  ? `, e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                       e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider,
                       e.last_fact_change_at`
                  : mode === 'v26'
                    ? `, e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                         e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider,
                         NULL::timestamptz AS last_fact_change_at`
                    : ''}
              FROM public.events e
              WHERE
                ($3::text IS NULL OR EXISTS (
                  SELECT 1
                  FROM public.event_topics et_f
                  JOIN public.topics t_f ON t_f.id = et_f.topic_id
                  WHERE et_f.event_id = e.id
                    AND (
                      LOWER(t_f.id::text) = $3::text
                      OR LOWER(t_f.name) LIKE ('%' || $3::text || '%')
                      ${mode === 'minimal'
                        ? `OR ($4::text IS NOT NULL AND LOWER(t_f.name) = $4::text)`
                        : `OR LOWER(t_f.slug) = $4::text OR LOWER(t_f.slug) LIKE ('%' || $4::text || '%')`}
                    )
                ))
                AND ($5::timestamptz IS NULL OR (
                  e.published_at < $5::timestamptz
                  OR (e.published_at = $5::timestamptz AND e.id::text < $6::text)
                ))
                AND ($7::text IS NULL OR (
                  LOWER(e.title) LIKE ('%' || $7::text || '%')
                  OR LOWER(COALESCE(e.summary, '')) LIKE ('%' || $7::text || '%')
                  OR EXISTS (
                    SELECT 1
                    FROM public.event_entities ee_q
                    JOIN public.entities ent_q ON ent_q.id = ee_q.entity_id
                    WHERE ee_q.event_id = e.id
                      AND LOWER(ent_q.name) LIKE ('%' || $7::text || '%')
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM public.event_topics et_q
                    JOIN public.topics t_q ON t_q.id = et_q.topic_id
                    WHERE et_q.event_id = e.id
                      AND (
                        LOWER(t_q.name) LIKE ('%' || $7::text || '%')
                        ${mode === 'minimal' ? '' : `OR LOWER(COALESCE(t_q.slug, '')) LIKE ('%' || $7::text || '%')`}
                      )
                  )
                  OR EXISTS (
                    SELECT 1
                    FROM public.event_articles ea_q
                    JOIN public.articles a_q ON a_q.id = ea_q.article_id
                    JOIN public.news_sources ns_q ON ns_q.id = a_q.source_id
                    WHERE ea_q.event_id = e.id
                      AND LOWER(ns_q.name) LIKE ('%' || $7::text || '%')
                  )
                ))
                AND ($8::text IS NULL OR EXISTS (
                  SELECT 1 FROM public.event_entities ee_f
                  WHERE ee_f.event_id = e.id AND ee_f.entity_id::text = $8::text
                ))
                AND ($9::text IS NULL OR EXISTS (
                  SELECT 1
                  FROM public.event_articles ea_sf
                  JOIN public.articles a_sf ON a_sf.id = ea_sf.article_id
                  WHERE ea_sf.event_id = e.id AND a_sf.source_id::text = $9::text
                ))
                ${mode === 'v27' || mode === 'v26'
                  ? `AND ($10::boolean = FALSE OR (e.what_changed IS NOT NULL AND TRIM(e.what_changed) != ''))`
                  : ''}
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
              ${mode === 'v27' || mode === 'v26'
                ? `e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                   e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider,
                   e.last_fact_change_at,`
                : `e.status AS editorial_state, e.summary AS what_happened, NULL::text AS what_changed,
                   NULL::numeric AS confidence_score, NULL::int AS source_diversity_count,
                   '{}'::jsonb AS relevance_breakdown, '[]'::jsonb AS update_history, NULL::text AS enrichment_provider,
                   NULL::timestamptz AS last_fact_change_at,`}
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
                ? `'[]'::json as topic_slugs, '[]'::json as topics,`
                : `COALESCE(
                (
                  SELECT json_agg(t.slug)
                  FROM public.event_topics et2
                  JOIN public.topics t ON t.id = et2.topic_id
                  WHERE et2.event_id = e.id
                ),
                '[]'::json
              ) as topic_slugs,
              COALESCE(
                (
                  SELECT json_agg(json_build_object('id', t.id, 'name', t.name, 'slug', t.slug))
                  FROM public.event_topics et3
                  JOIN public.topics t ON t.id = et3.topic_id
                  WHERE et3.event_id = e.id
                ),
                '[]'::json
              ) as topics,`}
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
                     ${mode === 'v27' || mode === 'v26'
                       ? `, e.editorial_state, e.what_happened, e.what_changed, e.confidence_score,
                            e.source_diversity_count, e.relevance_breakdown, e.update_history, e.enrichment_provider`
                       : ''}
                     ${mode === 'v27' ? ', e.last_fact_change_at' : ''}
            ORDER BY e.published_at DESC, e.id DESC
          `;

          const queryParams = [
            fetchWindowLimit,
            sortMode === 'recent' ? offset : 0,
            categoryFilter,
            categorySlugGuess,
            sortMode === 'recent' && decodedCursor?.version === 1 ? decodedCursor.publishedAt : null,
            sortMode === 'recent' && decodedCursor?.version === 1 ? decodedCursor.id : null,
            searchQuery,
            entityIdFilter,
            sourceIdFilter,
            updatedOnly,
          ];

          const isMissingColumnErr = (err: any) =>
            err?.code === '42703' || /column .* does not exist/i.test(String(err?.message || ''));

          const legacyParams = queryParams.slice(0, 9);
          let dbRes: any;
          try {
            sqlCount++;
            dbRes = await withSpan(traceCtx, 'db_events', () => sqlExec(buildSql('v27'), queryParams));
          } catch (v27ColErr: any) {
            if (!isMissingColumnErr(v27ColErr)) throw v27ColErr;
            try {
              sqlCount++;
              dbRes = await withSpan(traceCtx, 'db_events_v26', () => sqlExec(buildSql('v26'), queryParams));
            } catch (v26ColErr: any) {
              if (!isMissingColumnErr(v26ColErr)) throw v26ColErr;
              try {
                sqlCount++;
                dbRes = await withSpan(traceCtx, 'db_events_legacy', () => sqlExec(buildSql('legacy'), legacyParams));
              } catch (legacyColErr: any) {
                if (!isMissingColumnErr(legacyColErr)) throw legacyColErr;
                sqlCount++;
                dbRes = await withSpan(traceCtx, 'db_events_minimal', () => sqlExec(buildSql('minimal'), legacyParams));
              }
            }
          }

          const rawRows = dbRes.rows || [];

          // Carregar event_entities em lote único (zero N+1)
          const entitiesByEventId = new Map<string, any[]>();
          const rowIds = rawRows.map((r: any) => String(r.id));
          if (rowIds.length > 0) {
            try {
              sqlCount++;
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
            const topicsArr = Array.isArray(row.topics)
              ? row.topics.filter((t: any) => t && t.name).map((t: any) => ({
                  id: String(t.id),
                  name: String(t.name),
                  slug: String(t.slug || normalizeSlugToken(t.name)),
                  category: itemCategory,
                  description: '',
                  isFollowed: false,
                }))
              : [];
            const topicIds = topicsArr.map((t: any) => t.id);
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
              lastFactChangeAt: row.last_fact_change_at || null,
              status: row.status || 'DEVELOPING',
              editorialState: row.editorial_state || row.status || 'DEVELOPING',
              confidenceScore: row.confidence_score !== null && row.confidence_score !== undefined ? Number(row.confidence_score) : undefined,
              sourcesConfirmedCount: divCount,
              relevanceBreakdown: row.relevance_breakdown || undefined,
              enrichmentProvider: row.enrichment_provider || undefined,
              category: itemCategory,
              topicSlugs,
              topicIds,
              topics: topicsArr,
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

          let userProfile: UserPersonalizationProfile | null = null;
          if (authenticatedUserId) {
            const loaded = await loadCanonicalUserPersonalizationViaSql(authenticatedUserId, sqlExec);
            userProfile = loaded.profile;
            sqlCount += loaded.sqlQueriesCount;
            if ((userProfile.prefsLoadErrors || 0) > 0) {
              prefsFailed = true;
            }
          }

          // Modo SEGUINDO: filtro estrito apenas por relações seguidas persistidas (nunca por visualização)
          let candidateSet = mappedAll;
          if (feedMode === 'following' && userProfile) {
            candidateSet = mappedAll.filter((ev: any) => matchEventToUserFollows(ev, userProfile).matches);
          }

          let finalEvents: any[] = [];
          let hasMore = false;
          let nextCursor: string | null = null;

          if (sortMode === 'recent') {
            const visibleRecent = userProfile
              ? candidateSet.filter((ev: any) => !userProfile!.hiddenEventIds.has(String(ev.id)))
              : candidateSet;
            hasMore = visibleRecent.length > limit;
            const sliced = hasMore ? visibleRecent.slice(0, limit) : visibleRecent;
            const rankedMeta = rankFeedEvents(sliced, userProfile, { sortMode: 'recent' });
            finalEvents = rankedMeta.map((item) => ({
              ...item.event,
              globalRelevanceScore: item.globalRelevanceScore,
              personalRelevanceScore: item.personalRelevanceScore,
              finalFeedScore: item.finalFeedScore,
              explainability: item.explainability,
              readingState: item.readingState,
              isViewed: item.readingState.isViewed,
              viewedAt: item.readingState.viewedAt || undefined,
              isSaved: item.readingState.isSaved,
              updatedSinceViewed: item.readingState.updatedSinceViewed,
            }));
            const lastRow = finalEvents.length > 0 ? finalEvents[finalEvents.length - 1] : null;
            nextCursor = hasMore && lastRow ? encodeEventCursor(lastRow.publishedAt, String(lastRow.id)) : null;
          } else {
            const ranked = rankFeedEvents(candidateSet, userProfile, { sortMode });
            let startIdx = offset;
            if (decodedCursor?.version === 2 && (!decodedCursor.filterHash || decodedCursor.filterHash === filterHash)) {
              const foundIdx = ranked.findIndex((r) => String(r.event.id) === decodedCursor.id);
              startIdx = foundIdx >= 0 ? foundIdx + 1 : (decodedCursor.offset || 0);
            }
            const sliced = ranked.slice(startIdx, startIdx + limit);
            hasMore = ranked.length > startIdx + limit;
            finalEvents = sliced.map((item) => ({
              ...item.event,
              globalRelevanceScore: item.globalRelevanceScore,
              personalRelevanceBoost: item.personalBoost,
              personalRelevanceScore: item.personalRelevanceScore,
              finalFeedScore: item.finalFeedScore,
              personalRelevanceReason: item.personalRelevanceReason,
              isDiscoverySlot: item.isDiscoverySlot,
              explainability: item.explainability,
              readingState: item.readingState,
              isViewed: item.readingState.isViewed,
              viewedAt: item.readingState.viewedAt || undefined,
              isSaved: item.readingState.isSaved,
              updatedSinceViewed: item.readingState.updatedSinceViewed,
            }));
            const lastRanked = sliced.length > 0 ? sliced[sliced.length - 1] : null;
            nextCursor =
              hasMore && lastRanked
                ? encodeRankedCursor({
                    mode: feedMode,
                    offset: startIdx + sliced.length,
                    lastId: String(lastRanked.event.id),
                    publishedAt: String(lastRanked.event.publishedAt || ''),
                    filterHash,
                  })
                : null;
          }

          // Facetas reais de Exploração calculadas diretamente dos eventos persistidos (zero dados sintéticos)
          let exploreFacets: any = undefined;
          if (includeExploreFacets) {
            const topicMap = new Map<string, { name: string; slug: string; count: number; updatedCount: number }>();
            const entityMap = new Map<string, { id: string; name: string; type: string; imageUrl?: string; brandColor?: string; count: number }>();
            const sourceMap = new Map<string, { id: string; name: string; domain?: string; logoUrl?: string; count: number }>();
            let updatedEventsCount = 0;

            for (const ev of mappedAll) {
              if (ev.whatChanged) updatedEventsCount++;
              const cats = Array.isArray(ev.topics) && ev.topics.length > 0
                ? ev.topics
                : [{ name: ev.category || 'Geral', slug: normalizeSlugToken(ev.category || 'geral') }];
              for (const t of cats) {
                const key = t.slug || normalizeSlugToken(t.name);
                if (!key) continue;
                const cur = topicMap.get(key) || { name: t.name, slug: key, count: 0, updatedCount: 0 };
                cur.count++;
                if (ev.whatChanged) cur.updatedCount++;
                topicMap.set(key, cur);
              }
              for (const ent of ev.entities || []) {
                const key = String(ent.id);
                const cur = entityMap.get(key) || {
                  id: key,
                  name: ent.name,
                  type: ent.type || 'company',
                  imageUrl: ent.imageUrl,
                  brandColor: ent.brandColor,
                  count: 0,
                };
                cur.count++;
                entityMap.set(key, cur);
              }
              for (const src of ev.sources || []) {
                const key = String(src.id || src.domain || src.sourceName || '');
                if (!key) continue;
                const cur = sourceMap.get(key) || {
                  id: String(src.id || key),
                  name: src.sourceName || src.domain || 'Fonte',
                  domain: src.domain,
                  logoUrl: src.logoUrl,
                  count: 0,
                };
                cur.count++;
                sourceMap.set(key, cur);
              }
            }

            exploreFacets = {
              totalEvaluatedEvents: mappedAll.length,
              updatedEventsCount,
              topics: Array.from(topicMap.values()).sort((a, b) => b.count - a.count).slice(0, 12),
              trendingEntities: Array.from(entityMap.values()).sort((a, b) => b.count - a.count).slice(0, 10),
              activeSources: Array.from(sourceMap.values()).sort((a, b) => b.count - a.count).slice(0, 10),
            };
          }

          attachTelemetryHeaders(res, traceCtx);

          await recordFeedObservabilityEvent(
            {
              feedMode,
              authState: sessionState.authState,
              durationMs: Date.now() - startedAt,
              sqlQueriesCount: sqlCount,
              httpStatus: 200,
              resultCount: finalEvents.length,
              isEmpty: finalEvents.length === 0,
              usedCursor: Boolean(decodedCursor),
              cacheHit: false,
              fallbackUsed,
              prefsFailed,
              errorCode: null,
            },
            { sqlExec, pgConfigured: pgConfigured() }
          );

          if (isUserScoped || sortMode === 'personalized' || sortMode === 'following') {
            return sendJson(
              res,
              200,
              {
                success: true,
                mode: feedMode,
                count: finalEvents.length,
                limit,
                offset,
                hasMore,
                nextCursor,
                sortMode,
                personalized: sortMode === 'personalized',
                coldStart: !hasAnyPersonalizationSignal(userProfile),
                events: finalEvents,
                ...(exploreFacets ? { exploreFacets } : {}),
                source: 'postgresql_canonical',
              },
              {
                'Cache-Control': 'private, no-store',
                Vary: 'Authorization, Accept-Encoding',
              }
            );
          }

          const etag = computeWeakEtag(
            JSON.stringify({
              m: feedMode,
              c: categoryFilter || '',
              q: searchQuery || '',
              s: sortMode,
              cur: decodedCursor ? `${decodedCursor.offset || decodedCursor.publishedAt}:${decodedCursor.id}` : offset,
              items: finalEvents.map((r: any) => `${r.id}:${r.updatedAt || r.publishedAt}`),
            })
          );
          const ifNoneMatch = String(req.headers?.['if-none-match'] || '').trim();
          if (ifNoneMatch && ifNoneMatch === etag) {
            res.setHeader('ETag', etag);
            res.setHeader('Vary', 'Authorization, Accept-Encoding');
            res.statusCode = 304;
            res.end();
            return;
          }

          return sendJson(
            res,
            200,
            {
              success: true,
              mode: feedMode,
              count: finalEvents.length,
              limit,
              offset,
              hasMore,
              nextCursor,
              sortMode,
              personalized: false,
              events: finalEvents,
              ...(exploreFacets ? { exploreFacets } : {}),
              source: 'postgresql_canonical',
            },
            {
              ETag: etag,
              Vary: 'Authorization, Accept-Encoding',
            }
          );
        } catch (pgErr: any) {
          fallbackUsed = true;
          console.warn('[Events API] Erro na query PostgreSQL, tentando fallback:', pgErr?.message);
        }
      } else {
        fallbackUsed = true;
      }

      // 2. Fallback via Supabase Client server-side (preserva filtros, auth e privacidade)
      try {
        const client = getSb();
        const candidateWindow =
          sortMode === 'recent'
            ? authenticatedUserId
              ? Math.min(100, limit + 25)
              : limit + 1
            : Math.min(180, Math.max(limit * 5, 100));
        const runSbEventsSelect = async (cols: string) => {
          let sbQuery = client
            .from('events')
            .select(cols)
            .order('published_at', { ascending: false });

          if (decodedCursor?.version === 1 && decodedCursor.publishedAt) {
            sbQuery = sbQuery.lt('published_at', decodedCursor.publishedAt).limit(candidateWindow);
          } else {
            sbQuery = sbQuery.range(0, candidateWindow - 1);
          }

          return withSpan(traceCtx, 'sb_events', async () => sbQuery);
        };

        let { data, error } = await runSbEventsSelect(
          'id, title, slug, summary, why_it_matters, status, published_at, updated_at, relevance_score, article_count, what_changed, last_fact_change_at'
        );
        if (error && isPgMissingColumnErr(error)) {
          ({ data, error } = await runSbEventsSelect(
            'id, title, slug, summary, why_it_matters, status, published_at, updated_at, relevance_score, article_count'
          ));
        }

        if (!error && Array.isArray(data)) {
          const pageData = data;
          const sbEntitiesByEvent = new Map<string, any[]>();
          const sbSourcesByEvent = new Map<string, any[]>();
          const sbTopicByEvent = new Map<string, string>();
          const sbTopicsByEvent = new Map<string, any[]>();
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
                let topRes: any = await client.from('topics').select(TOPIC_SELECT_COLUMNS).in('id', topicIds);
                if (topRes.error && isPgMissingColumnErr(topRes.error)) {
                  topRes = await client.from('topics').select('id, name, slug').in('id', topicIds);
                }
                const topRows = topRes.data;
                const topById = new Map<string, any>((topRows || []).map((t: any) => [String(t.id), t]));
                for (const link of etLinks) {
                  const t = topById.get(String(link.topic_id));
                  if (t?.name) {
                    const evKey = String(link.event_id);
                    if (!sbTopicByEvent.has(evKey)) sbTopicByEvent.set(evKey, String(t.name));
                    const list = sbTopicsByEvent.get(evKey) || [];
                    list.push(mapTopicRecord(t));
                    sbTopicsByEvent.set(evKey, list);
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

          let mappedSb = pageData.map((row: any) => {
            const evId = String(row.id);
            const sources = sbSourcesByEvent.get(evId) || [];
            const topicsArr = sbTopicsByEvent.get(evId) || [];
            return {
              id: row.id,
              title: row.title,
              slug: row.slug || `evento-${row.id}`,
              summary: row.summary,
              whatHappened: row.summary || row.title,
              whyItMatters: row.why_it_matters || 'Fato em acompanhamento editorial.',
              whatChanged: row.what_changed || null,
              lastFactChangeAt: row.last_fact_change_at || null,
              editorialState: row.status || 'DEVELOPING',
              category: sbTopicByEvent.get(evId) || 'Brasil',
              topics: topicsArr,
              topicSlugs: topicsArr.map((t: any) => t.slug),
              topicIds: topicsArr.map((t: any) => t.id),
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

          if (categoryFilter) {
            mappedSb = mappedSb.filter(
              (e: any) =>
                e.category.toLowerCase().includes(categoryFilter) ||
                (e.topicIds || []).some((id: string) => String(id).toLowerCase() === categoryFilter) ||
                (e.topicSlugs || []).some((s: string) => s.toLowerCase().includes(categorySlugGuess || categoryFilter)) ||
                (e.topics || []).some((t: any) => String(t.name || '').toLowerCase().includes(categoryFilter))
            );
          }
          if (searchQuery) {
            mappedSb = mappedSb.filter(
              (e: any) =>
                String(e.title || '').toLowerCase().includes(searchQuery) ||
                String(e.summary || '').toLowerCase().includes(searchQuery) ||
                (e.entities || []).some((ent: any) => String(ent.name || '').toLowerCase().includes(searchQuery)) ||
                (e.topics || []).some(
                  (t: any) =>
                    String(t.name || '').toLowerCase().includes(searchQuery) ||
                    String(t.slug || '').toLowerCase().includes(searchQuery)
                ) ||
                (e.sources || []).some(
                  (src: any) =>
                    String(src.sourceName || '').toLowerCase().includes(searchQuery) ||
                    String(src.domain || '').toLowerCase().includes(searchQuery)
                )
            );
          }
          if (entityIdFilter) {
            mappedSb = mappedSb.filter((e: any) =>
              (e.entities || []).some((ent: any) => String(ent.id) === entityIdFilter)
            );
          }
          if (sourceIdFilter) {
            mappedSb = mappedSb.filter((e: any) =>
              (e.sources || []).some((src: any) => String(src.id) === sourceIdFilter)
            );
          }
          if (updatedOnly) {
            mappedSb = mappedSb.filter((e: any) => Boolean(e.whatChanged && String(e.whatChanged).trim()));
          }

          let userProfile: UserPersonalizationProfile | null = null;
          if (authenticatedUserId) {
            userProfile = await loadCanonicalUserPersonalizationViaSupabase(authenticatedUserId, client);
            if ((userProfile.prefsLoadErrors || 0) > 0) prefsFailed = true;
          }

          if (userProfile) {
            mappedSb = mappedSb.filter((e: any) => !userProfile!.hiddenEventIds.has(String(e.id)));
          }

          if (feedMode === 'following' && userProfile) {
            mappedSb = mappedSb.filter((e: any) => matchEventToUserFollows(e, userProfile).matches);
          }

          const rankedSb = rankFeedEvents(mappedSb, userProfile, { sortMode });
          const startIdx =
            decodedCursor?.version === 2 && (!decodedCursor.filterHash || decodedCursor.filterHash === filterHash)
              ? Math.max(0, rankedSb.findIndex((r) => String(r.event.id) === decodedCursor.id) + 1 || decodedCursor.offset || 0)
              : 0;
          const sliced = rankedSb.slice(startIdx, startIdx + limit);
          const hasMore = rankedSb.length > startIdx + limit;
          const events = sliced.map((item) => ({
            ...item.event,
            globalRelevanceScore: item.globalRelevanceScore,
            personalRelevanceScore: item.personalRelevanceScore,
            finalFeedScore: item.finalFeedScore,
            explainability: item.explainability,
            readingState: item.readingState,
            isViewed: item.readingState.isViewed,
            isSaved: item.readingState.isSaved,
            updatedSinceViewed: item.readingState.updatedSinceViewed,
          }));
          const lastItem = sliced.length > 0 ? sliced[sliced.length - 1] : null;
          const nextCursor =
            hasMore && lastItem
              ? encodeRankedCursor({
                  mode: feedMode,
                  offset: startIdx + sliced.length,
                  lastId: String(lastItem.event.id),
                  publishedAt: String(lastItem.event.publishedAt || ''),
                  filterHash,
                })
              : null;

          attachTelemetryHeaders(res, traceCtx);
          await recordFeedObservabilityEvent(
            {
              feedMode,
              authState: sessionState.authState,
              durationMs: Date.now() - startedAt,
              sqlQueriesCount: sqlCount,
              httpStatus: 200,
              resultCount: events.length,
              isEmpty: events.length === 0,
              usedCursor: Boolean(decodedCursor),
              cacheHit: false,
              fallbackUsed: true,
              prefsFailed,
              errorCode: null,
            },
            { sqlExec, pgConfigured: pgConfigured() }
          );

          const respHeaders: Record<string, string> = isUserScoped
            ? { 'Cache-Control': 'private, no-store', Vary: 'Authorization, Accept-Encoding' }
            : { Vary: 'Authorization, Accept-Encoding' };

          return sendJson(
            res,
            200,
            {
              success: true,
              mode: feedMode,
              count: events.length,
              limit,
              offset: startIdx,
              hasMore,
              nextCursor,
              personalized: sortMode === 'personalized' && Boolean(authenticatedUserId),
              events,
              source: 'supabase_client',
            },
            respHeaders
          );
        }
      } catch {}

      attachTelemetryHeaders(res, traceCtx);
      await recordFeedObservabilityEvent(
        {
          feedMode,
          authState: sessionState.authState,
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: sqlCount,
          httpStatus: 200,
          resultCount: 0,
          isEmpty: true,
          usedCursor: Boolean(decodedCursor),
          cacheHit: false,
          fallbackUsed: true,
          prefsFailed,
          errorCode: null,
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );
      return sendJson(
        res,
        200,
        {
          success: true,
          mode: feedMode,
          count: 0,
          nextCursor: null,
          events: [],
          message: 'Nenhum acontecimento registrado até o momento.',
        },
        isUserScoped ? { 'Cache-Control': 'private, no-store', Vary: 'Authorization' } : undefined
      );
    } catch (err: any) {
      await recordFeedObservabilityEvent(
        {
          feedMode,
          authState: sessionState.authState,
          durationMs: Date.now() - startedAt,
          sqlQueriesCount: sqlCount,
          httpStatus: 500,
          resultCount: 0,
          isEmpty: true,
          usedCursor: false,
          cacheHit: false,
          fallbackUsed: true,
          prefsFailed,
          errorCode: 'FEED_QUERY_ERROR',
        },
        { sqlExec, pgConfigured: pgConfigured() }
      );
      return sendJson(
        res,
        200,
        {
          success: true,
          mode: feedMode,
          count: 0,
          events: [],
          warning: 'Falha temporária ao consultar banco de dados.',
          error: err?.message,
        },
        { 'Cache-Control': 'private, no-store', Vary: 'Authorization' }
      );
    }
  }

  return sendJson(res, 405, { error: 'Método não permitido.' });
}
