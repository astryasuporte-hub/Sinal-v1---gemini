/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Protected Server-Side Endpoint: /api/notifications/generate-briefings
 *
 * Executa o ciclo real de geração de briefings (MORNING / EVENING / AUTO) no servidor,
 * com suporte a dryRun, maxUsers, timeBudgetMs (guarda Hobby <= 45s) e rate limiting.
 * Protegido estritamente por CRON_SECRET, ADMIN_SECRET ou sessão administrativa Supabase (internal.user_roles).
 */

import { sendJson, setCorsHeaders, readJsonBody } from '../../common.js';
import { verifyAdminRequest, verifySupabaseAdminSession } from '../../adminAuth.js';
import { safeCompare } from '../../crypto.js';
import { isPostgresConfigured } from '../../postgres.js';
import { enforceRateLimit, hasTestRateLimiterStore } from '../../rateLimiter.js';
import {
  briefingEngine,
  BriefingBatchType,
  BriefingEditionType,
  DEFAULT_BRIEFING_TIMEZONE,
  getZonedDateParts,
} from '../../briefingEngine.js';

interface GenerateBriefingsTestDeps {
  verifyAdminRequest: typeof verifyAdminRequest;
  verifySupabaseAdminSession?: typeof verifySupabaseAdminSession;
  enforceRateLimit: typeof enforceRateLimit;
}

let testHandlerDeps: Partial<GenerateBriefingsTestDeps> | null = null;

export function setGenerateBriefingsTestDeps(
  deps: Partial<GenerateBriefingsTestDeps> | null
): void {
  testHandlerDeps = deps;
}

function normalizeEditionOrAuto(raw: any): BriefingBatchType | null {
  const upper = String(raw || '').trim().toUpperCase();
  if (upper === 'MORNING' || upper === 'MANHA') return 'MORNING';
  if (upper === 'EVENING' || upper === 'NOITE') return 'EVENING';
  if (upper === 'AUTO') return 'AUTO';
  return null;
}

function parseBoolFlag(raw: unknown, defaultValue: boolean): boolean {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  if (typeof raw === 'boolean') return raw;
  const s = String(raw).trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no') return false;
  return defaultValue;
}

function parseBoundedInt(
  raw: unknown,
  min: number,
  max: number
): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function maskUserId(rawId: unknown): string {
  const s = String(rawId || '').trim();
  if (!s) return 'usr_anon';
  if (s.length <= 8) return `usr_${s.slice(0, 2)}…`;
  return `usr_${s.slice(0, 4)}…${s.slice(-4)}`;
}

async function authorizeTrigger(req: any): Promise<{
  authorized: boolean;
  statusCode: 200 | 401 | 403;
  source?: 'CRON_SECRET' | 'ADMIN_SECRET' | 'SUPABASE_ADMIN' | 'TEST_MOCK';
  adminUserId?: string;
}> {
  const authHeader = String(req?.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) {
    return { authorized: false, statusCode: 401 };
  }
  const token = authHeader.slice(7).trim();
  if (!token) return { authorized: false, statusCode: 401 };

  const cronSecret = (process.env.CRON_SECRET || '').trim();
  if (cronSecret && safeCompare(token, cronSecret)) {
    return { authorized: true, statusCode: 200, source: 'CRON_SECRET' };
  }

  const adminSecret = (process.env.ADMIN_SECRET || '').trim();
  if (adminSecret && safeCompare(token, adminSecret)) {
    return { authorized: true, statusCode: 200, source: 'ADMIN_SECRET' };
  }

  if (testHandlerDeps?.verifyAdminRequest && !testHandlerDeps?.verifySupabaseAdminSession) {
    const ok = await testHandlerDeps.verifyAdminRequest(req);
    return ok
      ? { authorized: true, statusCode: 200, source: 'TEST_MOCK' }
      : { authorized: false, statusCode: 401 };
  }

  const verifySessionFn =
    testHandlerDeps?.verifySupabaseAdminSession || verifySupabaseAdminSession;
  const sessionRes = await verifySessionFn(req);
  if (sessionRes.authorized) {
    return {
      authorized: true,
      statusCode: 200,
      source: 'SUPABASE_ADMIN',
      adminUserId: sessionRes.userId,
    };
  }

  return {
    authorized: false,
    statusCode: sessionRes.statusCode === 403 ? 403 : 401,
  };
}

export default async function handler(req: any, res: any) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'POST' && req.method !== 'GET') {
    return sendJson(res, 405, {
      success: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Método não permitido. Utilize POST ou GET autenticado.',
    });
  }

  const shouldEnforceRateLimit =
    Boolean(testHandlerDeps?.enforceRateLimit) ||
    hasTestRateLimiterStore() ||
    isPostgresConfigured() ||
    Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

  if (shouldEnforceRateLimit) {
    const rateLimitFn = testHandlerDeps?.enforceRateLimit || enforceRateLimit;
    const allowed = await rateLimitFn(req, res, 'admin', 'generate-briefings');
    if (!allowed) return;
  }

  const auth = await authorizeTrigger(req);
  if (!auth.authorized) {
    if (auth.statusCode === 403) {
      return sendJson(res, 403, {
        success: false,
        error: 'FORBIDDEN',
        message: 'Acesso negado: esta operação exige uma sessão de administrador autenticada.',
      });
    }
    return sendJson(res, 401, {
      success: false,
      error: 'UNAUTHORIZED',
      message: 'Sessão administrativa expirada ou CRON_SECRET obrigatório para gerar briefings.',
    });
  }

  try {
    const urlObj = new URL(req.url || '/api/notifications/generate-briefings', 'http://localhost');
    const body = req.method === 'POST' ? await readJsonBody(req) : {};

    let referenceDate = new Date();
    const rawRefDate = body?.referenceDate ?? urlObj.searchParams.get('referenceDate');
    if (rawRefDate) {
      const parsed = new Date(String(rawRefDate));
      if (Number.isNaN(parsed.getTime())) {
        return sendJson(res, 400, {
          success: false,
          error: 'INVALID_REFERENCE_DATE',
          message: 'referenceDate inválido. Informe uma data ISO-8601 válida.',
        });
      }
      referenceDate = parsed;
    }

    const defaultBrParts = getZonedDateParts(referenceDate, DEFAULT_BRIEFING_TIMEZONE);
    const inferredEdition: BriefingEditionType = defaultBrParts.hour >= 17 ? 'EVENING' : 'MORNING';
    const explicitType = normalizeEditionOrAuto(body?.type ?? urlObj.searchParams.get('type'));
    const requestedType: BriefingBatchType = explicitType || inferredEdition;

    const dryRun = parseBoolFlag(body?.dryRun ?? urlObj.searchParams.get('dryRun'), false);
    const sendEmail = dryRun
      ? false
      : parseBoolFlag(body?.sendEmail ?? urlObj.searchParams.get('sendEmail'), false);
    const respectScheduleWindow = parseBoolFlag(
      body?.respectSchedule ?? urlObj.searchParams.get('respectSchedule'),
      false
    );
    const maxUsers = parseBoundedInt(
      body?.maxUsers ?? urlObj.searchParams.get('maxUsers'),
      1,
      500
    );
    const timeBudgetMs = parseBoundedInt(
      body?.timeBudgetMs ?? urlObj.searchParams.get('timeBudgetMs'),
      2000,
      45000
    );

    const pilotSelf = parseBoolFlag(body?.pilotSelf, false);
    const pilotAdminOnly = parseBoolFlag(body?.pilotAdminOnly, false);
    const rawTargetUserId = body?.userId ? String(body.userId).trim() : '';
    let targetUserId = rawTargetUserId;

    if (pilotSelf || rawTargetUserId.toUpperCase() === 'SELF') {
      if (!auth.adminUserId) {
        return sendJson(res, 400, {
          success: false,
          error: 'PILOT_SELF_REQUIRES_ADMIN_SESSION',
          message: 'O modo piloto SELF exige sessão administrativa Supabase autenticada.',
        });
      }
      targetUserId = auth.adminUserId;
    }

    const briefingEmail = body?.briefingEmail ? String(body.briefingEmail).trim() : undefined;

    if (targetUserId) {
      if (pilotAdminOnly && auth.adminUserId && targetUserId !== auth.adminUserId) {
        const accessMap = await briefingEngine.evaluateUsersAccess([targetUserId], referenceDate);
        if (!accessMap.get(targetUserId)?.isAdmin) {
          return sendJson(res, 403, {
            success: false,
            error: 'PILOT_TARGET_NOT_ADMIN',
            message: 'Modo piloto restrito exclusivamente a contas administrativas autorizadas.',
          });
        }
      }

      const singleType: BriefingEditionType =
        requestedType === 'AUTO' ? inferredEdition : requestedType;
      const startedMs = Date.now();
      const startedAt = new Date(startedMs).toISOString();
      const result = await briefingEngine.generateForUser({
        userId: targetUserId,
        type: singleType,
        briefingEmail,
        sendEmail,
        dryRun,
        respectScheduleWindow,
        referenceDate,
      });

      const durationMs = Date.now() - startedMs;

      // Quando dryRun=true, NÃO persiste log de execução em internal.briefing_job_runs
      if (!dryRun) {
        briefingEngine.recordRunLog({
          mode: 'SINGLE_USER',
          type: singleType,
          localDate: result.localDate || defaultBrParts.localDate,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs,
          eligibleUsers: result.status === 'SKIPPED_DISABLED' ? 0 : 1,
          ready: result.status === 'READY' ? 1 : 0,
          sent: result.status === 'SENT' ? 1 : 0,
          skippedDuplicates: result.status === 'SKIPPED_DUPLICATE' ? 1 : 0,
          skippedNoEvents: result.status === 'SKIPPED_NO_EVENTS' ? 1 : 0,
          skippedDisabled: result.status === 'SKIPPED_DISABLED' ? 1 : 0,
          failed: result.status === 'FAILED' ? 1 : 0,
          locked: false,
          sendEmail,
          respectScheduleWindow,
          dryRun: false,
          error: result.error || result.emailError,
        });
      }

      const isBlocked = result.status === 'SKIPPED_DISABLED';
      const blockedReason = result.accessBlockedReason || 'ACCESS_BLOCKED';
      const statusCode = result.status === 'FAILED' ? 500 : 200;

      return sendJson(res, statusCode, {
        success: result.status !== 'FAILED',
        mode: 'SINGLE_USER',
        type: singleType,
        dryRun,
        sendEmail,
        respectScheduleWindow,
        localDate: result.localDate || defaultBrParts.localDate,
        durationMs,
        consideredUsers: 1,
        eligibleUsers: isBlocked ? 0 : 1,
        blockedUsers: isBlocked ? 1 : 0,
        blockedReasons: isBlocked ? { [blockedReason]: 1 } : {},
        poolEventsCount: result.eventsCount || 0,
        selectedEventsCount: result.eventsCount || 0,
        processed: 1,
        ready: result.status === 'READY' ? 1 : 0,
        sent: result.status === 'SENT' ? 1 : 0,
        skippedDuplicates: result.status === 'SKIPPED_DUPLICATE' ? 1 : 0,
        skippedNoEvents: result.status === 'SKIPPED_NO_EVENTS' ? 1 : 0,
        skippedDisabled: isBlocked ? 1 : 0,
        failed: result.status === 'FAILED' ? 1 : 0,
        failedErrors:
          result.status === 'FAILED' && (result.error || result.emailError)
            ? [String(result.error || result.emailError)]
            : [],
        persisted: !dryRun && (result.status === 'READY' || result.status === 'SENT'),
        emailsDispatched: !dryRun && result.emailSent ? 1 : 0,
        result,
      });
    }

    const cycleSummary = await briefingEngine.runGenerationCycle({
      type: requestedType,
      sendEmail,
      dryRun,
      referenceDate,
      respectScheduleWindow,
      maxUsers,
      timeBudgetMs,
    });

    if (cycleSummary.locked) {
      return sendJson(res, 409, {
        success: false,
        error: 'BRIEFING_CYCLE_ALREADY_RUNNING',
        message: 'Já existe um ciclo de geração em execução para esta edição e data.',
        mode: 'BATCH_CYCLE',
        type: requestedType,
        dryRun,
        persisted: false,
        emailsDispatched: 0,
        lockKey: cycleSummary.lockKey,
      });
    }

    const sanitizedResults = cycleSummary.results.map(
      ({ selectedEvents: _omitEvents, userId, ...rest }) => ({
        ...rest,
        userId: maskUserId(userId),
      })
    );

    return sendJson(res, 200, {
      success: true,
      mode: 'BATCH_CYCLE',
      type: requestedType,
      dryRun,
      sendEmail,
      respectScheduleWindow,
      ...cycleSummary,
      persisted: !dryRun,
      emailsDispatched: dryRun ? 0 : cycleSummary.emailsDispatched,
      results: sanitizedResults,
    });
  } catch (err: any) {
    if (err?.code === 'LOCK_STORE_UNAVAILABLE' || err?.statusCode === 503) {
      return sendJson(res, 503, {
        success: false,
        error: 'BRIEFING_LOCK_STORE_UNAVAILABLE',
        message: 'Armazenamento de trava distribuída indisponível no momento (fail-closed).',
      });
    }
    return sendJson(res, 500, {
      success: false,
      error: 'BRIEFING_GENERATION_FAILED',
      message: err?.message || 'Erro interno ao executar geração de briefings.',
    });
  }
}
