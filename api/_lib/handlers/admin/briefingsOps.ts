/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Protected Server-Side Endpoint: /api/admin/briefings-ops
 *
 * Fornece painel operacional consolidado e EXATO (sem amostragem truncada por .limit(100))
 * de Briefings, Agendamento Multi-Fuso (mesclando user_preferences + user_settings),
 * Outbox de Notificações, Resend Deliveries e Locks para o Admin Center, sem PII.
 */

import { sendJson, setCorsHeaders, getServerKeys, readJsonBody } from '../../common.js';
import { verifyAdminRequest, verifySupabaseAdminSession } from '../../adminAuth.js';
import { safeCompare } from '../../crypto.js';
import { getServerSupabase } from '../../db.js';
import { executeSql, isPostgresConfigured } from '../../postgres.js';
import { enforceRateLimit, hasTestRateLimiterStore } from '../../rateLimiter.js';
import {
  briefingEngine,
  BriefingRunLogEntry,
  BriefingSchedulerState,
  computeNextUserBriefingAt,
  DEFAULT_BRIEFING_TIMEZONE,
  DEFAULT_EVENING_TIME,
  DEFAULT_MORNING_TIME,
  isBriefingAutomationEnabled,
  isBriefingEmailDispatchEnabled,
  normalizeScheduleTime,
  resolveTimezone,
} from '../../briefingEngine.js';
import { getResendFromEmail } from '../../resendClient.js';
import { listActiveDistributedLocks } from '../../distributedLock.js';

export type SchedulerHealthStatus = 'PAUSED' | 'FAILING' | 'SIMULATION_ONLY' | 'READY';

export interface BriefingOpsSnapshot {
  generatedAt: string;
  environment: {
    resendConfigured: boolean;
    resendFromEmail: string;
    resendWebhookSecretConfigured: boolean;
    cronSecretConfigured: boolean;
    cronBriefingsEnabledInVercel: boolean;
    externalSchedulerConfigured: boolean;
    automationEnabled: boolean;
    emailDispatchEnabled: boolean;
    githubSchedulerEnabled: boolean;
    schedulerStatus: SchedulerHealthStatus;
    configWarnings: string[];
    outboxWorkerReady?: boolean;
    activeLocks: string[];
  };
  schedulerState: {
    paused: boolean;
    pauseReason: string | null;
    pausedAt: string | null;
    pausedBy: string | null;
    hasPendingCursor: boolean;
    cursorMask: string | null;
    cursorEditionType: string | null;
    cursorLocalDate: string | null;
    cursorUpdatedAt: string | null;
    lastAutoRunId: string | null;
    lastAutoRunAt: string | null;
    lastAutoStatus: string | null;
    consecutiveFailures: number;
    stateAvailable: boolean;
  };
  briefingsSummary: {
    total: number;
    byStatus: Record<'PENDING' | 'GENERATING' | 'READY' | 'SENT' | 'FAILED' | 'CANCELED', number>;
    byType: Record<'MORNING' | 'EVENING', number>;
    last24hTotal: number;
    last24hFailed: number;
    interruptedRuns24h: number;
    skippedDisabled24h: number;
    missedRecovered24h: number;
    oldestOverdueAgeHours: number;
    retryableDeliveriesCount: number;
    averageDurationMs: number;
    lastRunAt: string | null;
    recentFailedBriefings: Array<{
      id: string;
      type: string;
      status: string;
      localDate: string | null;
      updatedAt: string | null;
    }>;
  };
  notificationsSummary: {
    totalProcessed: number;
    unreadTotal: number;
    briefingReadyCount: number;
    highRelevanceCount: number;
  };
  schedulesSummary: {
    eligibleMorningUsers: number;
    eligibleEveningUsers: number;
    inAppMorningUsers: number;
    inAppEveningUsers: number;
    weekendSubscribers: number;
    recipientsWithEmailCount: number;
    nextMorningRunUtc?: string;
    nextEveningRunUtc?: string;
  };
  resendSummary: {
    totalDeliveries: number;
    accepted: number;
    delivered: number;
    failed: number;
    bounced: number;
    retrying: number;
    recentFailedDeliveries: Array<{
      briefingId: string;
      editionType: string;
      status: string;
      attemptCount: number;
      lastHttpStatus: number | null;
      lastError: string | null;
      nextRetryAt: string | null;
      updatedAt: string | null;
    }>;
  };
  outboxSummary: {
    pending: number;
    processing: number;
    failed: number;
    deadLetter: number;
    completed: number;
    discarded?: number;
    staleProcessing?: number;
    oldestPendingAgeHours?: number;
  };
  recentBriefings: Array<{
    id: string;
    userMask: string;
    type: 'MORNING' | 'EVENING';
    status: string;
    localDate: string | null;
    scheduledFor: string | null;
    sentAt: string | null;
    updatedAt: string | null;
  }>;
  recentRunLogs: BriefingRunLogEntry[];
}

function maskUserId(rawId: unknown): string {
  const s = String(rawId || '').trim();
  if (!s) return 'usr_anon';
  if (s.length <= 8) return `usr_${s.slice(0, 2)}…`;
  return `usr_${s.slice(0, 4)}…${s.slice(-4)}`;
}

let testOpsDeps: {
  verifyAdminRequest?: typeof verifyAdminRequest;
  verifySupabaseAdminSession?: typeof verifySupabaseAdminSession;
  enforceRateLimit?: typeof enforceRateLimit;
  getServerSupabase?: typeof getServerSupabase;
  isPostgresConfigured?: typeof isPostgresConfigured;
  executeSql?: typeof executeSql;
} | null = null;

export function setBriefingsOpsTestDeps(
  deps: {
    verifyAdminRequest?: typeof verifyAdminRequest;
    verifySupabaseAdminSession?: typeof verifySupabaseAdminSession;
    enforceRateLimit?: typeof enforceRateLimit;
    getServerSupabase?: typeof getServerSupabase;
    isPostgresConfigured?: typeof isPostgresConfigured;
    executeSql?: typeof executeSql;
  } | null
): void {
  testOpsDeps = deps;
}

async function authorizeBriefingsOps(req: any): Promise<{
  authorized: boolean;
  statusCode: 200 | 401 | 403;
  actorMask: string;
}> {
  if (testOpsDeps?.verifyAdminRequest && !testOpsDeps?.verifySupabaseAdminSession) {
    const ok = await testOpsDeps.verifyAdminRequest(req);
    return ok
      ? { authorized: true, statusCode: 200, actorMask: 'admin_test' }
      : { authorized: false, statusCode: 401, actorMask: '' };
  }

  const authHeader = String(req?.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) {
    return { authorized: false, statusCode: 401, actorMask: '' };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { authorized: false, statusCode: 401, actorMask: '' };
  }

  const adminSecret = (process.env.ADMIN_SECRET || '').trim();
  if (adminSecret && safeCompare(token, adminSecret)) {
    return { authorized: true, statusCode: 200, actorMask: 'admin_secret' };
  }

  const verifySessionFn =
    testOpsDeps?.verifySupabaseAdminSession || verifySupabaseAdminSession;
  const sessionRes = await verifySessionFn(req);
  if (sessionRes.authorized) {
    return {
      authorized: true,
      statusCode: 200,
      actorMask: sessionRes.userId ? maskUserId(sessionRes.userId) : 'supabase_admin',
    };
  }

  return {
    authorized: false,
    statusCode: sessionRes.statusCode === 403 ? 403 : 401,
    actorMask: '',
  };
}

async function fetchExactCount(
  queryFn: (q: any) => any,
  supabase: any,
  table: string,
  fallbackRows: any[],
  predicate: (r: any) => boolean
): Promise<number> {
  try {
    const q = queryFn(supabase.from(table).select('id', { count: 'exact', head: true }));
    const res = await q;
    if (!res?.error && typeof res?.count === 'number') {
      return res.count;
    }
  } catch {}
  return fallbackRows.filter(predicate).length;
}

export default async function handler(req: any, res: any) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return sendJson(res, 405, {
      success: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Método não permitido. Utilize GET ou POST.',
    });
  }

  const shouldEnforceRateLimit =
    Boolean(testOpsDeps?.enforceRateLimit) ||
    hasTestRateLimiterStore() ||
    isPostgresConfigured() ||
    Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

  if (shouldEnforceRateLimit) {
    const rateLimitFn = testOpsDeps?.enforceRateLimit || enforceRateLimit;
    const allowed = await rateLimitFn(req, res, 'admin', 'briefings-ops');
    if (!allowed) return;
  }

  const auth = await authorizeBriefingsOps(req);
  if (!auth.authorized) {
    if (auth.statusCode === 403) {
      return sendJson(res, 403, {
        success: false,
        error: 'FORBIDDEN',
        message: 'Acesso negado: esta operação exige sessão administrativa autorizada.',
      });
    }
    return sendJson(res, 401, {
      success: false,
      error: 'UNAUTHORIZED',
      message: 'Acesso restrito a administradores autenticados.',
    });
  }

  const getSb = testOpsDeps?.getServerSupabase || getServerSupabase;
  const sqlExec = testOpsDeps?.executeSql || executeSql;
  const pgCheck = testOpsDeps?.isPostgresConfigured || isPostgresConfigured;

  if (req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const rawAction = String(body?.action || '').trim().toLowerCase();

      // Flags críticas do servidor NUNCA podem ser alteradas via navegador/API
      if (
        rawAction === 'set_server_flags' ||
        rawAction === 'update_env_flags' ||
        body?.automationEnabled !== undefined ||
        body?.emailDispatchEnabled !== undefined ||
        body?.BRIEFING_AUTOMATION_ENABLED !== undefined ||
        body?.BRIEFING_EMAIL_DISPATCH_ENABLED !== undefined
      ) {
        return sendJson(res, 403, {
          success: false,
          error: 'SERVER_FLAG_IMMUTABLE_FROM_UI',
          message:
            'Flags críticas (BRIEFING_AUTOMATION_ENABLED e BRIEFING_EMAIL_DISPATCH_ENABLED) são imutáveis pelo navegador e só podem ser configuradas no ambiente do servidor.',
        });
      }

      if (rawAction === 'pause') {
        const reason = body?.reason
          ? String(body.reason).trim().slice(0, 200)
          : 'Pausa emergencial acionada no Admin Center';
        const state = await briefingEngine.setSchedulerPause({
          paused: true,
          reason,
          actor: auth.actorMask,
        });
        return sendJson(res, 200, {
          success: true,
          action: 'pause',
          schedulerState: {
            ...state,
            cursorUserId: undefined,
            hasPendingCursor: Boolean(state.cursorUserId),
            cursorMask: state.cursorUserId ? maskUserId(state.cursorUserId) : null,
          },
        });
      }

      if (rawAction === 'resume') {
        const state = await briefingEngine.setSchedulerPause({
          paused: false,
          reason: null,
          actor: auth.actorMask,
        });
        return sendJson(res, 200, {
          success: true,
          action: 'resume',
          schedulerState: {
            ...state,
            cursorUserId: undefined,
            hasPendingCursor: Boolean(state.cursorUserId),
            cursorMask: state.cursorUserId ? maskUserId(state.cursorUserId) : null,
          },
        });
      }

      if (rawAction === 'reset_cursor') {
        const state = await briefingEngine.resetSchedulerCursor();
        return sendJson(res, 200, {
          success: true,
          action: 'reset_cursor',
          schedulerState: {
            ...state,
            cursorUserId: undefined,
            hasPendingCursor: Boolean(state.cursorUserId),
            cursorMask: state.cursorUserId ? maskUserId(state.cursorUserId) : null,
          },
        });
      }

      if (rawAction === 'retry_failed_briefings') {
        const confirmed = body?.confirm === true || body?.confirmed === true;
        const dryRun = confirmed ? Boolean(body?.dryRun) : true;
        const limit = Math.max(1, Math.min(25, Number(body?.limit ?? 10) || 10));
        const retrySummary = await briefingEngine.retryFailedBriefings({
          limit,
          dryRun,
          sendEmail: false,
          enforceEmailServerFlag: true,
          triggerSource: 'ADMIN_RETRY_FAILED',
        });
        return sendJson(res, 200, {
          success: true,
          action: 'retry_failed_briefings',
          confirmed,
          ...retrySummary,
          results: retrySummary.results.map(({ selectedEvents: _omit, userId, ...rest }) => ({
            ...rest,
            userId: maskUserId(userId),
          })),
        });
      }

      return sendJson(res, 400, {
        success: false,
        error: 'INVALID_BRIEFINGS_OPS_ACTION',
        message: 'Ação operacional inválida. Utilize pause, resume, reset_cursor ou retry_failed_briefings.',
      });
    } catch (err: any) {
      return sendJson(res, 500, {
        success: false,
        error: 'BRIEFINGS_OPS_ACTION_FAILED',
        message: err?.message || 'Falha ao executar ação operacional de briefings.',
      });
    }
  }

  try {
    const supabase = getSb() as any;
    const keys = getServerKeys();

    const byStatus: BriefingOpsSnapshot['briefingsSummary']['byStatus'] = {
      PENDING: 0,
      GENERATING: 0,
      READY: 0,
      SENT: 0,
      FAILED: 0,
      CANCELED: 0,
    };
    const byType: BriefingOpsSnapshot['briefingsSummary']['byType'] = {
      MORNING: 0,
      EVENING: 0,
    };

    let dbMetrics: any = null;
    if (pgCheck()) {
      try {
        const pgRes = await sqlExec(`SELECT public.get_briefing_ops_metrics() AS metrics`);
        if (pgRes?.rows?.[0]?.metrics) {
          dbMetrics = pgRes.rows[0].metrics;
        }
      } catch {}
    }
    if (!dbMetrics && supabase && typeof supabase.rpc === 'function') {
      try {
        const rpcRes = await supabase.rpc('get_briefing_ops_metrics');
        if (!rpcRes?.error && rpcRes?.data) {
          dbMetrics = rpcRes.data;
        }
      } catch {}
    }

    let recentBriefingRows: any[] = [];
    let allBriefingsFallback: any[] = [];
    try {
      const { data, error } = await supabase
        .from('briefings')
        .select('id, user_id, type, status, local_date, scheduled_for, sent_at, updated_at, created_at')
        .order('created_at', { ascending: false })
        .limit(20);
      if (!error && Array.isArray(data)) {
        recentBriefingRows = data;
      }
    } catch {}

    let totalBriefings = 0;
    let last24hTotal = 0;
    let last24hFailed = 0;
    let averageDurationMs = 0;
    let lastRunAt: string | null = null;
    let recentFailedBriefings: BriefingOpsSnapshot['briefingsSummary']['recentFailedBriefings'] = [];

    if (dbMetrics?.briefingsSummary && typeof dbMetrics.briefingsSummary.total === 'number') {
      const bm = dbMetrics.briefingsSummary;
      totalBriefings = Number(bm.total || 0);
      byStatus.PENDING = Number(bm.pending || 0);
      byStatus.GENERATING = Number(bm.generating || 0);
      byStatus.READY = Number(bm.ready || 0);
      byStatus.SENT = Number(bm.sent || 0);
      byStatus.FAILED = Number(bm.failed || 0);
      byStatus.CANCELED = Number(bm.canceled || 0);
      byType.MORNING = Number(bm.morning || 0);
      byType.EVENING = Number(bm.evening || 0);
      last24hTotal = Number(bm.last24hTotal || 0);
      last24hFailed = Number(bm.last24hFailed || 0);
      averageDurationMs = Number(bm.averageDurationMs || 0);
      lastRunAt = bm.lastRunAt ? String(bm.lastRunAt) : null;
      if (Array.isArray(bm.recentFailedBriefings)) {
        recentFailedBriefings = bm.recentFailedBriefings.map((fb: any) => ({
          id: String(fb.id),
          type: String(fb.type || 'MORNING').toUpperCase(),
          status: String(fb.status || 'FAILED').toUpperCase(),
          localDate: fb.localDate ? String(fb.localDate) : null,
          updatedAt: fb.updatedAt ? String(fb.updatedAt) : null,
        }));
      }
    } else {
      try {
        const { data } = await supabase
          .from('briefings')
          .select('id, user_id, type, status, local_date, scheduled_for, sent_at, updated_at, created_at')
          .order('created_at', { ascending: false })
          .limit(5000);
        if (Array.isArray(data)) allBriefingsFallback = data;
      } catch {}

      const cutoffIso = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
      const cutoffMs = Date.now() - 24 * 3600 * 1000;

      const [
        cntTotal,
        cntPending,
        cntGen,
        cntReady,
        cntSent,
        cntFailed,
        cntCanceled,
        cntMorning,
        cntEvening,
        cnt24h,
        cnt24hFailed,
      ] = await Promise.all([
        fetchExactCount((q) => q, supabase, 'briefings', allBriefingsFallback, () => true),
        fetchExactCount((q) => q.eq('status', 'PENDING'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'PENDING'),
        fetchExactCount((q) => q.eq('status', 'GENERATING'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'GENERATING'),
        fetchExactCount((q) => q.eq('status', 'READY'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'READY'),
        fetchExactCount((q) => q.eq('status', 'SENT'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'SENT'),
        fetchExactCount((q) => q.eq('status', 'FAILED'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'FAILED'),
        fetchExactCount((q) => q.eq('status', 'CANCELED'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'CANCELED'),
        fetchExactCount((q) => q.eq('type', 'MORNING'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.type).toUpperCase() !== 'EVENING'),
        fetchExactCount((q) => q.eq('type', 'EVENING'), supabase, 'briefings', allBriefingsFallback, (r) => String(r.type).toUpperCase() === 'EVENING'),
        fetchExactCount((q) => q.gte('created_at', cutoffIso), supabase, 'briefings', allBriefingsFallback, (r) => new Date(r.created_at || r.scheduled_for || 0).getTime() >= cutoffMs),
        fetchExactCount((q) => q.eq('status', 'FAILED').gte('created_at', cutoffIso), supabase, 'briefings', allBriefingsFallback, (r) => String(r.status).toUpperCase() === 'FAILED' && new Date(r.created_at || r.scheduled_for || 0).getTime() >= cutoffMs),
      ]);

      totalBriefings = cntTotal;
      byStatus.PENDING = cntPending;
      byStatus.GENERATING = cntGen;
      byStatus.READY = cntReady;
      byStatus.SENT = cntSent;
      byStatus.FAILED = cntFailed;
      byStatus.CANCELED = cntCanceled;
      byType.MORNING = cntMorning;
      byType.EVENING = cntEvening;
      last24hTotal = cnt24h;
      last24hFailed = cnt24hFailed;

      const staleCutoffMs = Date.now() - 15 * 60 * 1000;
      recentFailedBriefings = (allBriefingsFallback.length > 0 ? allBriefingsFallback : recentBriefingRows)
        .filter((b) => {
          const st = String(b.status || '').toUpperCase();
          if (st === 'FAILED') return true;
          if (st === 'GENERATING' && b.updated_at) {
            return Date.parse(String(b.updated_at)) < staleCutoffMs;
          }
          return false;
        })
        .slice(0, 10)
        .map((b) => ({
          id: String(b.id),
          type: String(b.type || 'MORNING').toUpperCase(),
          status: String(b.status || 'FAILED').toUpperCase(),
          localDate: b.local_date ? String(b.local_date) : null,
          updatedAt: b.updated_at ? String(b.updated_at) : null,
        }));
    }

    let totalProcessed = 0;
    let unreadTotal = 0;
    let briefingReadyCount = 0;
    let highRelevanceCount = 0;

    if (dbMetrics?.notificationsSummary && typeof dbMetrics.notificationsSummary.totalProcessed === 'number') {
      totalProcessed = Number(dbMetrics.notificationsSummary.totalProcessed || 0);
      unreadTotal = Number(dbMetrics.notificationsSummary.unreadTotal || 0);
      briefingReadyCount = Number(dbMetrics.notificationsSummary.briefingReadyCount || 0);
      highRelevanceCount = Number(dbMetrics.notificationsSummary.highRelevanceCount || 0);
    } else {
      let allNotifFallback: any[] = [];
      try {
        const { data } = await supabase.from('notifications').select('id, type, read').limit(5000);
        if (Array.isArray(data)) allNotifFallback = data;
      } catch {}

      [totalProcessed, unreadTotal, briefingReadyCount, highRelevanceCount] = await Promise.all([
        fetchExactCount((q) => q, supabase, 'notifications', allNotifFallback, () => true),
        fetchExactCount((q) => q.eq('read', false), supabase, 'notifications', allNotifFallback, (n) => !n.read),
        fetchExactCount((q) => q.eq('type', 'BRIEFING_READY'), supabase, 'notifications', allNotifFallback, (n) => n.type === 'BRIEFING_READY'),
        fetchExactCount((q) => q.eq('type', 'NEWS_HIGH_RELEVANCE'), supabase, 'notifications', allNotifFallback, (n) => n.type === 'NEWS_HIGH_RELEVANCE'),
      ]);
    }

    // Schedules: mescla canônica de user_preferences + user_settings (mesma semântica do briefingEngine)
    let eligibleMorningUsers = 0;
    let eligibleEveningUsers = 0;
    let inAppMorningUsers = 0;
    let inAppEveningUsers = 0;
    let weekendSubscribers = 0;
    let recipientsWithEmailCount = 0;
    let nextMorningRunUtc: string | undefined;
    let nextEveningRunUtc: string | undefined;
    const now = new Date();

    try {
      const [prefRes, settingsRes] = await Promise.all([
        supabase
          .from('user_preferences')
          .select('id, email_morning_briefing, email_evening_briefing, weekend_edition, briefing_email, timezone, morning_time, evening_time'),
        supabase
          .from('user_settings')
          .select('user_id, email_morning_briefing, email_evening_briefing, weekend_edition, briefing_email, timezone, morning_time, evening_time, notification_settings'),
      ]);

      const merged = new Map<string, any>();
      for (const p of prefRes?.data || []) {
        if (p?.id) merged.set(String(p.id), { ...p });
      }
      for (const s of settingsRes?.data || []) {
        const uid = s?.user_id ? String(s.user_id) : '';
        if (!uid) continue;
        const prev = merged.get(uid) || {};
        merged.set(uid, {
          ...prev,
          email_morning_briefing: prev.email_morning_briefing ?? s.email_morning_briefing,
          email_evening_briefing: prev.email_evening_briefing ?? s.email_evening_briefing,
          weekend_edition: prev.weekend_edition ?? s.weekend_edition,
          briefing_email: prev.briefing_email || s.briefing_email,
          timezone: prev.timezone ?? s.timezone,
          morning_time: prev.morning_time ?? s.morning_time,
          evening_time: prev.evening_time ?? s.evening_time,
          notification_settings: s.notification_settings ?? prev.notification_settings,
        });
      }

      for (const row of merged.values()) {
        const tz = resolveTimezone(row.timezone || DEFAULT_BRIEFING_TIMEZONE);
        const morningTime = normalizeScheduleTime(row.morning_time, DEFAULT_MORNING_TIME);
        const eveningTime = normalizeScheduleTime(row.evening_time, DEFAULT_EVENING_TIME);
        const weekendEdition = Boolean(row.weekend_edition);
        const emailMorning = row.email_morning_briefing !== false;
        const emailEvening = row.email_evening_briefing !== false;
        const nsDaily =
          row.notification_settings && typeof row.notification_settings === 'object'
            ? row.notification_settings.dailyBriefings !== false
            : true;

        if (emailMorning) {
          eligibleMorningUsers++;
        }
        if (emailMorning || nsDaily) {
          inAppMorningUsers++;
          const candidateM = computeNextUserBriefingAt(
            { timezone: tz, morningTime, eveningTime, weekendEdition },
            'MORNING',
            now
          );
          if (!nextMorningRunUtc || candidateM < nextMorningRunUtc) nextMorningRunUtc = candidateM;
        }
        if (emailEvening) {
          eligibleEveningUsers++;
        }
        if (emailEvening || nsDaily) {
          inAppEveningUsers++;
          const candidateE = computeNextUserBriefingAt(
            { timezone: tz, morningTime, eveningTime, weekendEdition },
            'EVENING',
            now
          );
          if (!nextEveningRunUtc || candidateE < nextEveningRunUtc) nextEveningRunUtc = candidateE;
        }
        if (weekendEdition) weekendSubscribers++;
        if (row.briefing_email && String(row.briefing_email).includes('@')) {
          recipientsWithEmailCount++;
        }
      }
    } catch {}

    if (
      dbMetrics?.schedulesSummary &&
      eligibleMorningUsers === 0 &&
      eligibleEveningUsers === 0 &&
      inAppMorningUsers === 0
    ) {
      eligibleMorningUsers = Number(dbMetrics.schedulesSummary.eligibleMorningUsers || 0);
      eligibleEveningUsers = Number(dbMetrics.schedulesSummary.eligibleEveningUsers || 0);
      inAppMorningUsers = Number(dbMetrics.schedulesSummary.inAppMorningUsers ?? eligibleMorningUsers);
      inAppEveningUsers = Number(dbMetrics.schedulesSummary.inAppEveningUsers ?? eligibleEveningUsers);
      weekendSubscribers = Number(dbMetrics.schedulesSummary.weekendSubscribers || 0);
      recipientsWithEmailCount = Number(dbMetrics.schedulesSummary.recipientsWithEmailCount || 0);
    }

    if (!nextMorningRunUtc) {
      nextMorningRunUtc = computeNextUserBriefingAt(
        {
          timezone: DEFAULT_BRIEFING_TIMEZONE,
          morningTime: DEFAULT_MORNING_TIME,
          eveningTime: DEFAULT_EVENING_TIME,
          weekendEdition: true,
        },
        'MORNING',
        now
      );
    }
    if (!nextEveningRunUtc) {
      nextEveningRunUtc = computeNextUserBriefingAt(
        {
          timezone: DEFAULT_BRIEFING_TIMEZONE,
          morningTime: DEFAULT_MORNING_TIME,
          eveningTime: DEFAULT_EVENING_TIME,
          weekendEdition: true,
        },
        'EVENING',
        now
      );
    }

    const dbActiveLocks: string[] = Array.isArray(dbMetrics?.activeLocks)
      ? dbMetrics.activeLocks.map((l: any) => String(l.lockKey || l))
      : (
          await listActiveDistributedLocks({
            executeSql: sqlExec,
            isPostgresConfigured: pgCheck,
            getServerSupabase: getSb,
          })
        ).map((l) => l.lockKey);

    const dbRunLogs: BriefingRunLogEntry[] = Array.isArray(dbMetrics?.recentRunLogs)
      ? dbMetrics.recentRunLogs
      : [];
    const memRunLogs = briefingEngine.getRecentRunLogs();
    const seenRunIds = new Set<string>();
    const mergedRunLogs: BriefingRunLogEntry[] = [];
    for (const log of [...dbRunLogs, ...memRunLogs]) {
      if (!log?.runId || seenRunIds.has(log.runId)) continue;
      seenRunIds.add(log.runId);
      mergedRunLogs.push(log);
    }
    mergedRunLogs.sort(
      (a, b) => new Date(b.startedAt || 0).getTime() - new Date(a.startedAt || 0).getTime()
    );

    if (averageDurationMs === 0 && mergedRunLogs.length > 0) {
      const completedLogs = mergedRunLogs.filter((l) => !l.locked);
      if (completedLogs.length > 0) {
        averageDurationMs = Math.round(
          completedLogs.reduce((acc, l) => acc + Number(l.durationMs || 0), 0) / completedLogs.length
        );
      }
    }
    if (!lastRunAt && mergedRunLogs.length > 0) {
      lastRunAt = mergedRunLogs[0].startedAt || null;
    }

    const rs = dbMetrics?.resendSummary || {};
    const os = dbMetrics?.outboxSummary || {};
    const recentFailedDeliveries = Array.isArray(rs.recentFailedDeliveries)
      ? rs.recentFailedDeliveries.map((fd: any) => ({
          briefingId: String(fd.briefingId || ''),
          editionType: String(fd.editionType || 'MORNING'),
          status: String(fd.status || 'FAILED'),
          attemptCount: Number(fd.attemptCount || 0),
          lastHttpStatus: fd.lastHttpStatus !== null && fd.lastHttpStatus !== undefined ? Number(fd.lastHttpStatus) : null,
          lastError: fd.lastError ? String(fd.lastError) : null,
          nextRetryAt: fd.nextRetryAt ? String(fd.nextRetryAt) : null,
          updatedAt: fd.updatedAt ? String(fd.updatedAt) : null,
        }))
      : [];

    const cronConfigured = Boolean(process.env.CRON_SECRET && process.env.CRON_SECRET.trim());
    const automationEnabled = isBriefingAutomationEnabled();
    const emailDispatchEnabled = isBriefingEmailDispatchEnabled();
    const githubSchedulerEnabled = process.env.BRIEFING_SCHEDULER_ENABLED === 'true';
    const externalSchedulerConfigured = Boolean(cronConfigured && automationEnabled);

    const rawSchedulerState: BriefingSchedulerState = dbMetrics?.schedulerState
      ? {
          paused: Boolean(dbMetrics.schedulerState.paused),
          pauseReason: dbMetrics.schedulerState.pauseReason
            ? String(dbMetrics.schedulerState.pauseReason)
            : null,
          pausedAt: dbMetrics.schedulerState.pausedAt
            ? String(dbMetrics.schedulerState.pausedAt)
            : null,
          pausedBy: dbMetrics.schedulerState.pausedBy
            ? String(dbMetrics.schedulerState.pausedBy)
            : null,
          cursorUserId: dbMetrics.schedulerState.cursorUserId
            ? String(dbMetrics.schedulerState.cursorUserId)
            : null,
          cursorEditionType: dbMetrics.schedulerState.cursorEditionType
            ? String(dbMetrics.schedulerState.cursorEditionType)
            : null,
          cursorLocalDate: dbMetrics.schedulerState.cursorLocalDate
            ? String(dbMetrics.schedulerState.cursorLocalDate)
            : null,
          cursorUpdatedAt: dbMetrics.schedulerState.cursorUpdatedAt
            ? String(dbMetrics.schedulerState.cursorUpdatedAt)
            : null,
          lastAutoRunId: dbMetrics.schedulerState.lastAutoRunId
            ? String(dbMetrics.schedulerState.lastAutoRunId)
            : null,
          lastAutoRunAt: dbMetrics.schedulerState.lastAutoRunAt
            ? String(dbMetrics.schedulerState.lastAutoRunAt)
            : null,
          lastAutoStatus: dbMetrics.schedulerState.lastAutoStatus
            ? String(dbMetrics.schedulerState.lastAutoStatus)
            : null,
          consecutiveFailures: Number(dbMetrics.schedulerState.consecutiveFailures || 0),
          stateAvailable: true,
        }
      : await briefingEngine.getSchedulerState();

    const bm = dbMetrics?.briefingsSummary || {};
    const interruptedRuns24h =
      typeof bm.interruptedRuns24h === 'number'
        ? Number(bm.interruptedRuns24h)
        : mergedRunLogs.filter(
            (l) => !l.dryRun && (l.stoppedByTimeBudget || l.locked)
          ).length;
    const skippedDisabled24h =
      typeof bm.skippedDisabled24h === 'number'
        ? Number(bm.skippedDisabled24h)
        : mergedRunLogs.reduce((acc, l) => acc + Number(l.skippedDisabled || 0), 0);
    const missedRecovered24h =
      typeof bm.missedRecovered24h === 'number'
        ? Number(bm.missedRecovered24h)
        : mergedRunLogs.reduce((acc, l) => acc + Number(l.missedRecovered || 0), 0);
    const oldestOverdueAgeHours = Number(bm.oldestOverdueAgeHours || 0);
    const retryableDeliveriesCount = Number(
      rs.retryableDeliveriesCount ?? rs.retrying ?? 0
    );

    const configWarnings: string[] = [];
    if (!cronConfigured) configWarnings.push('CRON_SECRET_MISSING');
    if (!automationEnabled) configWarnings.push('AUTOMATION_IN_SIMULATION_ONLY');
    if (!emailDispatchEnabled) configWarnings.push('EMAIL_DISPATCH_DISABLED');
    if (!keys.RESEND) configWarnings.push('RESEND_KEY_MISSING');
    if (!process.env.RESEND_WEBHOOK_SECRET?.trim()) configWarnings.push('RESEND_WEBHOOK_SECRET_MISSING');
    if (rawSchedulerState.paused) configWarnings.push('SCHEDULER_PAUSED');
    if (rawSchedulerState.consecutiveFailures >= 2 || last24hFailed > 0) {
      configWarnings.push('RECENT_FAILURES_DETECTED');
    }

    const schedulerStatus: SchedulerHealthStatus = rawSchedulerState.paused
      ? 'PAUSED'
      : rawSchedulerState.consecutiveFailures >= 2 ||
          rawSchedulerState.lastAutoStatus === 'FAILED'
        ? 'FAILING'
        : automationEnabled
          ? 'READY'
          : 'SIMULATION_ONLY';

    const snapshot: BriefingOpsSnapshot = {
      generatedAt: now.toISOString(),
      environment: {
        resendConfigured: Boolean(keys.RESEND),
        resendFromEmail: getResendFromEmail(),
        resendWebhookSecretConfigured: Boolean(
          process.env.RESEND_WEBHOOK_SECRET && process.env.RESEND_WEBHOOK_SECRET.trim()
        ),
        cronSecretConfigured: cronConfigured,
        cronBriefingsEnabledInVercel: false,
        externalSchedulerConfigured,
        automationEnabled,
        emailDispatchEnabled,
        githubSchedulerEnabled,
        schedulerStatus,
        configWarnings,
        outboxWorkerReady: cronConfigured,
        activeLocks: dbActiveLocks,
      },
      schedulerState: {
        paused: rawSchedulerState.paused,
        pauseReason: rawSchedulerState.pauseReason,
        pausedAt: rawSchedulerState.pausedAt,
        pausedBy: rawSchedulerState.pausedBy
          ? rawSchedulerState.pausedBy.includes('@') || rawSchedulerState.pausedBy.length > 20
            ? maskUserId(rawSchedulerState.pausedBy)
            : rawSchedulerState.pausedBy
          : null,
        hasPendingCursor: Boolean(rawSchedulerState.cursorUserId),
        cursorMask: rawSchedulerState.cursorUserId
          ? maskUserId(rawSchedulerState.cursorUserId)
          : null,
        cursorEditionType: rawSchedulerState.cursorEditionType,
        cursorLocalDate: rawSchedulerState.cursorLocalDate,
        cursorUpdatedAt: rawSchedulerState.cursorUpdatedAt,
        lastAutoRunId: rawSchedulerState.lastAutoRunId,
        lastAutoRunAt: rawSchedulerState.lastAutoRunAt,
        lastAutoStatus: rawSchedulerState.lastAutoStatus,
        consecutiveFailures: rawSchedulerState.consecutiveFailures,
        stateAvailable: Boolean(rawSchedulerState.stateAvailable),
      },
      briefingsSummary: {
        total: totalBriefings,
        byStatus,
        byType,
        last24hTotal,
        last24hFailed,
        interruptedRuns24h,
        skippedDisabled24h,
        missedRecovered24h,
        oldestOverdueAgeHours,
        retryableDeliveriesCount,
        averageDurationMs,
        lastRunAt,
        recentFailedBriefings,
      },
      notificationsSummary: {
        totalProcessed,
        unreadTotal,
        briefingReadyCount,
        highRelevanceCount,
      },
      schedulesSummary: {
        eligibleMorningUsers,
        eligibleEveningUsers,
        inAppMorningUsers,
        inAppEveningUsers,
        weekendSubscribers,
        recipientsWithEmailCount,
        nextMorningRunUtc,
        nextEveningRunUtc,
      },
      resendSummary: {
        totalDeliveries: Number(rs.totalDeliveries || 0),
        accepted: Number(rs.accepted || 0),
        delivered: Number(rs.delivered || 0),
        failed: Number(rs.failed || 0),
        bounced: Number(rs.bounced || 0),
        retrying: Number(rs.retrying || 0),
        recentFailedDeliveries,
      },
      outboxSummary: {
        pending: Number(os.pending || 0),
        processing: Number(os.processing || 0),
        failed: Number(os.failed || 0),
        deadLetter: Number(os.deadLetter || 0),
        completed: Number(os.completed || 0),
        discarded: Number(os.discarded || 0),
        ...(os.staleProcessing !== undefined ? { staleProcessing: Number(os.staleProcessing || 0) } : {}),
        ...(os.oldestPendingAgeHours !== undefined
          ? { oldestPendingAgeHours: Number(os.oldestPendingAgeHours || 0) }
          : {}),
      },
      recentBriefings: recentBriefingRows.slice(0, 20).map((b) => ({
        id: String(b.id),
        userMask: maskUserId(b.user_id),
        type: String(b.type || 'MORNING').toUpperCase() === 'EVENING' ? 'EVENING' : 'MORNING',
        status: String(b.status || 'PENDING').toUpperCase(),
        localDate: b.local_date ? String(b.local_date) : null,
        scheduledFor: b.scheduled_for ? String(b.scheduled_for) : null,
        sentAt: b.sent_at ? String(b.sent_at) : null,
        updatedAt: b.updated_at ? String(b.updated_at) : null,
      })),
      recentRunLogs: mergedRunLogs.slice(0, 30),
    };

    return sendJson(res, 200, {
      success: true,
      snapshot,
    });
  } catch (err: any) {
    return sendJson(res, 500, {
      success: false,
      error: 'BRIEFINGS_OPS_FAILED',
      message: err?.message || 'Falha ao consolidar telemetria operacional de briefings.',
    });
  }
}
