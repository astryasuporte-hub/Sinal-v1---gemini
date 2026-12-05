/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR — Motor Server-side de Geração e Entrega de Briefings (V2.5.2)
 *
 * Separa rigorosamente as 7 etapas operacionais:
 * 1. Seleção editorial personalizada de acontecimentos reais persistidos (nunca inventa notícias)
 * 2. Criação/recuperação do slot de Briefing (type: 'MORNING' | 'EVENING', local_date, period_start, period_end, status: 'GENERATING')
 * 3. Persistência ordenada em public.briefing_items + verificação explícita de contagem (> 0)
 * 4. Atualização de status para 'READY' (ou 'FAILED' em caso de falha)
 * 5. Criação idempotente de notificação BRIEFING_READY (quando canal in-app habilitado)
 * 6. Renderização editorial via templateEngine (sem placeholders) e disparo via Resend quando habilitado
 * 7. Registro de 'SENT' e sent_at somente após confirmação real do provedor
 */

import { getServerSupabase } from './db.js';
import { getServerKeys } from './common.js';
import { notificationEngine } from './notificationEngine.js';
import { executeSql, getPostgresPool, isPostgresConfigured } from './postgres.js';
import { evaluateSubscriptionEligibility } from './payments/SubscriptionEligibility.js';
import {
  acquireDistributedLeaseLock,
  DistributedLockDeps,
  listActiveDistributedLocks,
} from './distributedLock.js';
import {
  buildBriefingEmailIdempotencyKey,
  getResendFromEmail,
  sendResendEmailWithRetry,
} from './resendClient.js';
import {
  buildEditorialBriefingHtml,
  type BriefingEmailEvent,
} from '../../src/server/templateEngine.js';
import { normalizeSlugToken } from './intelligence/userPersonalization.js';

export type BriefingEditionType = 'MORNING' | 'EVENING';
export type BriefingBatchType = BriefingEditionType | 'AUTO';

export const ALLOWED_BRIEFING_SECTIONS = [
  'TOP_STORIES',
  'UPDATES',
  'DEVELOPING',
  'WATCH_NEXT',
] as const;

export type BriefingItemSection = (typeof ALLOWED_BRIEFING_SECTIONS)[number];

export const DEFAULT_BRIEFING_TIMEZONE = 'America/Sao_Paulo';
export const DEFAULT_MORNING_TIME = '07:00';
export const DEFAULT_EVENING_TIME = '20:00';
export const MAX_BRIEFING_TIME_BUDGET_MS = 45_000;
export const DEFAULT_MISSED_RECOVERY_MAX_AGE_HOURS = 18;
export const MAX_MISSED_RECOVERY_MAX_AGE_HOURS = 48;

export function isBriefingAutomationEnabled(): boolean {
  return String(process.env.BRIEFING_AUTOMATION_ENABLED || '').trim().toLowerCase() === 'true';
}

export function isBriefingEmailDispatchEnabled(): boolean {
  return String(process.env.BRIEFING_EMAIL_DISPATCH_ENABLED || '').trim().toLowerCase() === 'true';
}

export interface BriefingSchedulerState {
  paused: boolean;
  pauseReason: string | null;
  pausedAt: string | null;
  pausedBy: string | null;
  cursorUserId: string | null;
  cursorEditionType: string | null;
  cursorLocalDate: string | null;
  cursorUpdatedAt: string | null;
  lastAutoRunId: string | null;
  lastAutoRunAt: string | null;
  lastAutoStatus: string | null;
  consecutiveFailures: number;
  stateAvailable?: boolean;
}

export interface BriefingEventCandidate {
  id: string;
  title: string;
  summary: string;
  why_it_matters?: string;
  relevance_score: number;
  published_at: string;
  updated_at?: string;
  status?: string;
  category?: string;
  image_url?: string;
  article_count?: number;
  topicIds?: string[];
  topicNames?: string[];
  sourceNames?: string[];
  isFollowedMatch?: boolean;
}

export interface PrefetchedBriefingEventPool {
  cutoffIso: string;
  candidates: BriefingEventCandidate[];
  eeRows: Array<{ event_id: string; entity_id: string }>;
  etRows: Array<{ event_id: string; topic_id: string }>;
  eaRows: Array<{ event_id: string; article_id: string }>;
  articleSourceById: Map<string, string>;
  esRows: Array<{ event_id: string; source_id: string }>;
  topicNameById: Map<string, string>;
  sourceNameById: Map<string, string>;
  eventTopicIdsMap: Map<string, string[]>;
  eventSourceNamesMap: Map<string, string[]>;
}

export interface EligibleBriefingUser {
  userId: string;
  email: string | null;
  morningEnabled: boolean;
  eveningEnabled: boolean;
  inAppEnabled: boolean;
  weekendEdition: boolean;
  timezone: string;
  morningTime: string;
  eveningTime: string;
  accessAllowed?: boolean;
  accessReason?: string;
}

export interface GenerateBriefingResult {
  userId: string;
  type: BriefingEditionType;
  status:
    | 'READY'
    | 'SENT'
    | 'FAILED'
    | 'SKIPPED_DUPLICATE'
    | 'SKIPPED_NO_EVENTS'
    | 'SKIPPED_DISABLED';
  dryRun?: boolean;
  briefingId?: string;
  localDate?: string;
  periodStart?: string;
  periodEnd?: string;
  eventsCount: number;
  itemsVerifiedCount?: number;
  selectedEventIds?: string[];
  selectedEvents?: BriefingEventCandidate[];
  htmlLength?: number;
  notificationCreated?: boolean;
  emailSent?: boolean;
  emailSkippedReason?:
    | 'DISABLED_OR_NO_EMAIL'
    | 'EMAIL_FLAG_DISABLED'
    | 'OPTED_OUT'
    | 'ALREADY_SENT'
    | 'RESEND_UNCONFIGURED'
    | 'DRY_RUN';
  isMissedRecovery?: boolean;
  accessBlockedReason?: string;
  emailError?: string;
  providerMessageId?: string;
  deliveryStatus?: string;
  reconciledFromDelivery?: boolean;
  recoveredFromStatus?: string;
  error?: string;
}

export interface BriefingRunLogEntry {
  runId: string;
  mode: 'BATCH_CYCLE' | 'SINGLE_USER';
  type: BriefingBatchType;
  localDate: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  eligibleUsers: number;
  ready: number;
  sent: number;
  skippedDuplicates: number;
  skippedNoEvents: number;
  skippedDisabled?: number;
  missedRecovered?: number;
  failed: number;
  locked: boolean;
  sendEmail: boolean;
  respectScheduleWindow: boolean;
  dryRun?: boolean;
  stoppedByTimeBudget?: boolean;
  hasMore?: boolean;
  nextCursor?: string | null;
  triggerSource?: string;
  pauseBlocked?: boolean;
  maxUsers?: number;
  error?: string;
}

interface BriefingEngineDeps {
  getServerSupabase: typeof getServerSupabase;
  getServerKeys: typeof getServerKeys;
  fetchFn: typeof fetch;
  isPostgresConfigured: typeof isPostgresConfigured;
  getPostgresPool: typeof getPostgresPool;
  executeSql: typeof executeSql;
}

let testDeps: BriefingEngineDeps | null = null;

export function setBriefingEngineTestDeps(deps: Partial<BriefingEngineDeps> | null): void {
  if (!deps) {
    testDeps = null;
    return;
  }
  testDeps = {
    getServerSupabase: deps.getServerSupabase || getServerSupabase,
    getServerKeys: deps.getServerKeys || getServerKeys,
    fetchFn: deps.fetchFn || fetch,
    isPostgresConfigured: deps.isPostgresConfigured || isPostgresConfigured,
    getPostgresPool: deps.getPostgresPool || getPostgresPool,
    executeSql: deps.executeSql || executeSql,
  };
}

function getDeps(): BriefingEngineDeps {
  return (
    testDeps || {
      getServerSupabase,
      getServerKeys,
      fetchFn: fetch,
      isPostgresConfigured,
      getPostgresPool,
      executeSql,
    }
  );
}

const recentRunLogs: BriefingRunLogEntry[] = [];
const MAX_RUN_LOGS = 50;
const STALE_GENERATING_MS = 15 * 60 * 1000;
const BRIEFING_LOCK_TTL_MS = 5 * 60 * 1000;

const BLOCKED_ACCOUNT_STATUSES = new Set([
  'SUSPENDED',
  'BLOCKED',
  'BANNED',
  'DISABLED',
  'DELETED',
  'REVOKED',
  'INACTIVE',
]);

function sanitizeRunErrorMessage(raw: unknown): string {
  const msg = String(raw || '').trim();
  if (!msg) return '';
  return msg
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email-redacted]')
    .replace(/(Bearer\s+|re_[A-Za-z0-9_]+|whsec_[A-Za-z0-9+/=]+)/gi, '[secret-redacted]')
    .slice(0, 240);
}

function getLockDepsFromEngine(): Partial<DistributedLockDeps> {
  const d = getDeps();
  return {
    executeSql: d.executeSql,
    isPostgresConfigured: d.isPostgresConfigured,
    getServerSupabase: d.getServerSupabase,
  };
}

function chunkArray<T>(items: T[], chunkSize = 100): T[][] {
  if (items.length <= chunkSize) return items.length ? [items] : [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function isMissingColumnError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  return (
    code === '42703' ||
    code === 'PGRST204' ||
    (msg.includes('column') && msg.includes('does not exist')) ||
    msg.includes('schema cache')
  );
}

function isMissingRelationError(err: any): boolean {
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '');
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    (msg.includes('relation') && msg.includes('does not exist')) ||
    msg.includes('could not find the table')
  );
}

function checkAccountControlMarkers(row: any, nowMs: number): string | null {
  if (!row || typeof row !== 'object') return null;

  if (row.deleted_at) return 'ACCOUNT_DELETED';
  if (row.is_active === false) return 'ACCOUNT_INACTIVE';
  if (row.is_suspended === true || row.suspended === true) return 'ACCOUNT_SUSPENDED';
  if (row.is_blocked === true || row.access_blocked === true || row.blocked === true) {
    return 'ACCOUNT_BLOCKED';
  }

  const rawStatus = String(row.account_status || row.status || '').trim().toUpperCase();
  if (rawStatus && BLOCKED_ACCOUNT_STATUSES.has(rawStatus)) {
    return `ACCOUNT_${rawStatus}`;
  }

  if (row.notifications_paused_until) {
    const pausedUntilMs = Date.parse(String(row.notifications_paused_until));
    if (Number.isFinite(pausedUntilMs) && pausedUntilMs > nowMs) {
      return 'NOTIFICATIONS_PAUSED';
    }
  }

  const controls =
    row.account_controls && typeof row.account_controls === 'object' ? row.account_controls : null;
  if (controls) {
    if (controls.deleted === true || controls.deletedAt) return 'ACCOUNT_DELETED';
    if (controls.suspended === true || controls.isSuspended === true) return 'ACCOUNT_SUSPENDED';
    if (
      controls.blocked === true ||
      controls.isBlocked === true ||
      controls.accessBlocked === true ||
      controls.notificationsBlocked === true ||
      controls.briefingsBlocked === true
    ) {
      return 'ACCOUNT_CONTROLS_BLOCKED';
    }
    if (controls.pausedUntil || controls.notifications_paused_until) {
      const pausedMs = Date.parse(String(controls.pausedUntil || controls.notifications_paused_until));
      if (Number.isFinite(pausedMs) && pausedMs > nowMs) {
        return 'NOTIFICATIONS_PAUSED';
      }
    }
    const ctrlStatus = String(controls.status || '').trim().toUpperCase();
    if (ctrlStatus && BLOCKED_ACCOUNT_STATUSES.has(ctrlStatus)) {
      return `ACCOUNT_CONTROLS_${ctrlStatus}`;
    }
  }

  const ns =
    row.notification_settings && typeof row.notification_settings === 'object'
      ? row.notification_settings
      : null;
  if (ns) {
    if (ns.accountBlocked === true || ns.suspended === true) {
      return 'ACCOUNT_SETTINGS_BLOCKED';
    }
    if (ns.pausedUntil || ns.notifications_paused_until) {
      const pausedMs = Date.parse(String(ns.pausedUntil || ns.notifications_paused_until));
      if (Number.isFinite(pausedMs) && pausedMs > nowMs) {
        return 'NOTIFICATIONS_PAUSED';
      }
    }
  }

  return null;
}

/**
 * Avalia políticas reais de elegibilidade/acesso da conta para briefings (mesma paridade do NotificationEngine):
 * 1. account_controls / notifications_paused_until / bloqueios em user_settings.
 * 2. public.profiles (deleted_at, is_active, suspensão/bloqueio).
 * 3. public.subscriptions + trial (SubscriptionEligibility), isentando admins de internal.user_roles.
 * Opera fail-closed em erros inesperados ao consultar profiles ou subscriptions.
 */
async function evaluateBriefingUsersAccess(
  userIds: string[],
  rawSettingsByUser: Map<string, any>,
  nowMs = Date.now()
): Promise<{
  decisions: Map<string, { allowed: boolean; reason?: string; isAdmin?: boolean }>;
  error?: string;
}> {
  const decisions = new Map<string, { allowed: boolean; reason?: string; isAdmin?: boolean }>();
  if (userIds.length === 0) return { decisions };

  const { executeSql: runSql, isPostgresConfigured: pgConfigured, getServerSupabase: getSb } = getDeps();
  const supabase = getSb() as any;

  // 1. Admins confirmados em internal.user_roles (isentos apenas da checagem de assinatura paga/trial)
  const adminUsers = new Set<string>();
  if (pgConfigured()) {
    try {
      const roleRes = await runSql(
        `SELECT user_id::text AS user_id
           FROM internal.user_roles
          WHERE user_id::text = ANY($1::text[])
            AND LOWER(role) IN ('admin', 'super_admin')`,
        [userIds]
      );
      for (const r of roleRes.rows || []) {
        if (r?.user_id) adminUsers.add(String(r.user_id));
      }
    } catch (err: any) {
      if (!isMissingRelationError(err) && !isMissingColumnError(err)) {
        console.warn('[BriefingEngine] Aviso ao consultar internal.user_roles:', err?.message);
      }
    }
  } else if (typeof supabase?.schema === 'function') {
    try {
      for (const chunk of chunkArray(userIds, 100)) {
        const { data: roleRows } = await supabase
          .schema('internal')
          .from('user_roles')
          .select('user_id, role')
          .in('user_id', chunk)
          .in('role', ['admin', 'super_admin']);
        for (const r of roleRows || []) {
          if (r?.user_id) adminUsers.add(String(r.user_id));
        }
      }
    } catch {}
  }

  // 2. Consulta public.profiles
  const profileByUser = new Map<string, any>();
  let profilesError: string | null = null;
  if (pgConfigured()) {
    try {
      const profRes = await runSql(
        `SELECT * FROM public.profiles WHERE user_id::text = ANY($1::text[]) OR id::text = ANY($1::text[])`,
        [userIds]
      );
      for (const r of profRes.rows || []) {
        const uid = String(r.user_id || r.id || '');
        if (uid) profileByUser.set(uid, r);
      }
    } catch (err: any) {
      if (isMissingColumnError(err)) {
        try {
          const profByIdRes = await runSql(
            `SELECT * FROM public.profiles WHERE id::text = ANY($1::text[])`,
            [userIds]
          );
          for (const r of profByIdRes.rows || []) {
            if (r?.id) profileByUser.set(String(r.id), r);
          }
        } catch (err2: any) {
          if (!isMissingRelationError(err2)) {
            profilesError = err2?.message || 'Erro ao consultar public.profiles';
          }
        }
      } else if (!isMissingRelationError(err)) {
        profilesError = err?.message || 'Erro ao consultar public.profiles';
      }
    }
  } else {
    try {
      for (const chunk of chunkArray(userIds, 100)) {
        let { data: profRows, error: profErr } = await supabase
          .from('profiles')
          .select('*')
          .in('user_id', chunk);

        if (profErr && isMissingColumnError(profErr)) {
          const retry = await supabase.from('profiles').select('*').in('id', chunk);
          profRows = retry.data;
          profErr = retry.error;
        }

        if (profErr) {
          if (!isMissingRelationError(profErr)) {
            profilesError = profErr.message || 'Erro ao consultar public.profiles';
          }
          break;
        } else {
          for (const r of profRows || []) {
            const uid = String(r?.user_id || r?.id || '');
            if (uid) profileByUser.set(uid, r);
          }
        }
      }
    } catch (err: any) {
      profilesError = err?.message || 'Exceção ao consultar public.profiles';
    }
  }

  if (profilesError) {
    return { decisions, error: profilesError };
  }

  // 3. Consulta public.subscriptions + auth.users.created_at
  let subscriptionsTableAvailable = false;
  const subByUser = new Map<string, any>();
  let subError: string | null = null;

  if (pgConfigured()) {
    try {
      const regRes = await runSql(`SELECT to_regclass('public.subscriptions') IS NOT NULL AS exists_flag`);
      subscriptionsTableAvailable = Boolean(regRes.rows?.[0]?.exists_flag);
      if (subscriptionsTableAvailable) {
        const subRes = await runSql(
          `SELECT * FROM public.subscriptions
            WHERE user_id::text = ANY($1::text[])
            ORDER BY updated_at DESC NULLS LAST, created_at DESC`,
          [userIds]
        );
        for (const row of subRes.rows || []) {
          const uid = row?.user_id ? String(row.user_id) : '';
          if (uid && !subByUser.has(uid)) {
            subByUser.set(uid, row);
          }
        }
      }
    } catch (err: any) {
      if (!isMissingRelationError(err)) {
        subError = err?.message || 'Erro ao consultar public.subscriptions';
      }
    }
  } else {
    try {
      const allSubRows: any[] = [];
      for (const chunk of chunkArray(userIds, 100)) {
        let subQuery = supabase.from('subscriptions').select('*').in('user_id', chunk);
        if (typeof subQuery?.order === 'function') {
          subQuery = subQuery.order('updated_at', { ascending: false });
        }
        const { data: subRows, error: sErr } = await subQuery;
        if (sErr) {
          if (!isMissingRelationError(sErr)) {
            subError = sErr.message || 'Erro ao consultar public.subscriptions';
          }
          break;
        }
        if (Array.isArray(subRows)) {
          allSubRows.push(...subRows);
        }
      }
      if (!subError) {
        subscriptionsTableAvailable = allSubRows.length > 0 || profileByUser.size > 0;
        const sorted = [...allSubRows].sort(
          (a: any, b: any) =>
            Date.parse(b?.updated_at || b?.created_at || 0) -
            Date.parse(a?.updated_at || a?.created_at || 0)
        );
        for (const row of sorted) {
          const uid = row?.user_id ? String(row.user_id) : '';
          if (uid && !subByUser.has(uid)) {
            subByUser.set(uid, row);
          }
        }
      }
    } catch (err: any) {
      subError = err?.message || 'Exceção ao consultar public.subscriptions';
    }
  }

  if (subError) {
    return { decisions, error: subError };
  }

  const authCreatedAtByUser = new Map<string, string>();
  if (subscriptionsTableAvailable) {
    const usersWithoutSub = userIds.filter((uid) => !subByUser.has(uid));
    if (usersWithoutSub.length > 0) {
      if (pgConfigured()) {
        try {
          const authRes = await runSql(
            `SELECT id::text AS id, created_at FROM auth.users WHERE id::text = ANY($1::text[])`,
            [usersWithoutSub]
          );
          for (const r of authRes.rows || []) {
            if (r?.id && r?.created_at) {
              authCreatedAtByUser.set(String(r.id), new Date(r.created_at).toISOString());
            }
          }
        } catch {}
      } else if (typeof supabase?.auth?.admin?.getUserById === 'function') {
        for (const uid of usersWithoutSub) {
          if (profileByUser.get(uid)?.created_at) continue;
          try {
            const authUserRes = await supabase.auth.admin.getUserById(uid);
            const createdAt = authUserRes?.data?.user?.created_at;
            if (createdAt) {
              authCreatedAtByUser.set(uid, new Date(createdAt).toISOString());
            }
          } catch {}
        }
      }
    }
  }

  for (const uid of userIds) {
    const settingsRow = rawSettingsByUser.get(uid);
    const settingsDeny = checkAccountControlMarkers(settingsRow, nowMs);
    if (settingsDeny) {
      decisions.set(uid, { allowed: false, reason: settingsDeny });
      continue;
    }

    const profileRow = profileByUser.get(uid);
    const profileDeny = checkAccountControlMarkers(profileRow, nowMs);
    if (profileDeny) {
      decisions.set(uid, { allowed: false, reason: profileDeny });
      continue;
    }

    if (adminUsers.has(uid)) {
      decisions.set(uid, { allowed: true, isAdmin: true });
      continue;
    }

    if (subscriptionsTableAvailable) {
      const subRow = subByUser.get(uid) || null;
      const createdAtAnchor =
        authCreatedAtByUser.get(uid) ||
        (profileRow?.created_at ? new Date(profileRow.created_at).toISOString() : null);

      if (subRow) {
        const evaluation = evaluateSubscriptionEligibility({
          row: subRow,
          userCreatedAt: createdAtAnchor,
          nowMs,
        });
        if (!evaluation.hasProAccess) {
          decisions.set(uid, {
            allowed: false,
            reason: `SUBSCRIPTION_${evaluation.canonicalStatus}`,
          });
          continue;
        }
      } else if (createdAtAnchor) {
        const evaluation = evaluateSubscriptionEligibility({
          row: null,
          userCreatedAt: createdAtAnchor,
          nowMs,
        });
        if (!evaluation.hasProAccess) {
          decisions.set(uid, {
            allowed: false,
            reason: `SUBSCRIPTION_${evaluation.canonicalStatus}`,
          });
          continue;
        }
      }
    }

    decisions.set(uid, { allowed: true });
  }

  return { decisions };
}

async function getDeliveryRecord(
  briefingId: string
): Promise<{
  status?: string;
  provider_message_id?: string | null;
  attempt_count?: number;
  max_attempts?: number;
  accepted_at?: string | null;
  next_retry_at?: string | null;
} | null> {
  const d = getDeps();
  if (d.isPostgresConfigured()) {
    try {
      const res = await d.executeSql(`SELECT public.get_briefing_email_delivery($1) AS row`, [
        briefingId,
      ]);
      return res?.rows?.[0]?.row || null;
    } catch {
      return null;
    }
  }
  try {
    const sb = d.getServerSupabase() as any;
    if (sb && typeof sb.rpc === 'function') {
      const res = await sb.rpc('get_briefing_email_delivery', { p_briefing_id: briefingId });
      if (!res?.error && res?.data) return res.data;
    }
  } catch {}
  return null;
}

async function persistDeliveryRecord(params: {
  briefingId: string;
  userId: string;
  editionType: BriefingEditionType;
  idempotencyKey: string;
  fromEmail: string;
  status: 'PENDING' | 'SENDING' | 'ACCEPTED' | 'DELIVERED' | 'FAILED' | 'BOUNCED' | 'COMPLAINED' | 'DELAYED';
  providerMessageId?: string | null;
  lastHttpStatus?: number | null;
  lastError?: string | null;
  incrementAttempt?: boolean;
  nextRetryAt?: string | null;
}): Promise<void> {
  const d = getDeps();
  const safeError = params.lastError ? sanitizeRunErrorMessage(params.lastError) : null;

  if (d.isPostgresConfigured()) {
    try {
      await d.executeSql(
        `SELECT public.upsert_briefing_email_delivery($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          params.briefingId,
          params.userId,
          params.editionType,
          params.idempotencyKey,
          params.fromEmail,
          params.status,
          params.providerMessageId || null,
          params.lastHttpStatus ?? null,
          safeError,
          Boolean(params.incrementAttempt),
          params.nextRetryAt || null,
        ]
      );
      return;
    } catch {}
  }

  try {
    const sb = d.getServerSupabase() as any;
    if (sb && typeof sb.rpc === 'function') {
      await sb.rpc('upsert_briefing_email_delivery', {
        p_briefing_id: params.briefingId,
        p_user_id: params.userId,
        p_edition_type: params.editionType,
        p_idempotency_key: params.idempotencyKey,
        p_from_email: params.fromEmail,
        p_status: params.status,
        p_provider_message_id: params.providerMessageId || null,
        p_last_http_status: params.lastHttpStatus ?? null,
        p_last_error: safeError,
        p_increment_attempt: Boolean(params.incrementAttempt),
        p_next_retry_at: params.nextRetryAt || null,
      });
    }
  } catch {}
}

async function persistJobRunToStore(entry: BriefingRunLogEntry): Promise<void> {
  if (entry.dryRun) {
    return;
  }
  const d = getDeps();
  const fallbackEdition: BriefingEditionType =
    entry.type === 'EVENING' || entry.type === 'MORNING'
      ? entry.type
      : getZonedDateParts(new Date(entry.startedAt || Date.now()), DEFAULT_BRIEFING_TIMEZONE).hour >= 17
        ? 'EVENING'
        : 'MORNING';

  if (d.isPostgresConfigured()) {
    const execRunSqlV2 = (editionVal: string) =>
      d.executeSql(
        `SELECT public.record_briefing_job_run_v2($1,$2,$3,$4::date,$5::timestamptz,$6::timestamptz,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
        [
          entry.runId,
          entry.mode,
          editionVal,
          entry.localDate,
          entry.startedAt,
          entry.finishedAt,
          entry.durationMs,
          entry.eligibleUsers,
          entry.ready,
          entry.sent,
          entry.skippedDuplicates,
          entry.skippedNoEvents,
          entry.failed,
          entry.locked,
          entry.sendEmail,
          entry.respectScheduleWindow,
          entry.error || null,
          Boolean(entry.dryRun),
          Boolean(entry.stoppedByTimeBudget),
          Boolean(entry.hasMore),
          entry.nextCursor || null,
          entry.skippedDisabled ?? 0,
          entry.missedRecovered ?? 0,
          entry.triggerSource || null,
          Boolean(entry.pauseBlocked),
        ]
      );

    try {
      await execRunSqlV2(entry.type);
      return;
    } catch (errV2: any) {
      if (entry.type === 'AUTO' && (errV2?.code === '23514' || String(errV2?.message || '').includes('edition_type'))) {
        try {
          await execRunSqlV2(fallbackEdition);
          return;
        } catch {}
      }
    }

    const execRunSql = (editionVal: string) =>
      d.executeSql(
        `SELECT public.record_briefing_job_run($1,$2,$3,$4::date,$5::timestamptz,$6::timestamptz,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
        [
          entry.runId,
          entry.mode,
          editionVal,
          entry.localDate,
          entry.startedAt,
          entry.finishedAt,
          entry.durationMs,
          entry.eligibleUsers,
          entry.ready,
          entry.sent,
          entry.skippedDuplicates,
          entry.skippedNoEvents,
          entry.failed,
          entry.locked,
          entry.sendEmail,
          entry.respectScheduleWindow,
          entry.error || null,
        ]
      );

    try {
      await execRunSql(entry.type);
      return;
    } catch (err: any) {
      if (entry.type === 'AUTO' && (err?.code === '23514' || String(err?.message || '').includes('edition_type'))) {
        try {
          await execRunSql(fallbackEdition);
          return;
        } catch {}
      }
    }
  }

  try {
    const sb = d.getServerSupabase() as any;
    if (sb && typeof sb.rpc === 'function') {
      const v2Res = await sb.rpc('record_briefing_job_run_v2', {
        p_run_id: entry.runId,
        p_mode: entry.mode,
        p_edition_type: entry.type,
        p_local_date: entry.localDate,
        p_started_at: entry.startedAt,
        p_finished_at: entry.finishedAt,
        p_duration_ms: entry.durationMs,
        p_eligible_users: entry.eligibleUsers,
        p_ready_count: entry.ready,
        p_sent_count: entry.sent,
        p_skipped_duplicates: entry.skippedDuplicates,
        p_skipped_no_events: entry.skippedNoEvents,
        p_failed_count: entry.failed,
        p_locked: entry.locked,
        p_send_email: entry.sendEmail,
        p_respect_schedule: entry.respectScheduleWindow,
        p_error_message: entry.error || null,
        p_dry_run: Boolean(entry.dryRun),
        p_stopped_by_budget: Boolean(entry.stoppedByTimeBudget),
        p_has_more: Boolean(entry.hasMore),
        p_next_cursor: entry.nextCursor || null,
        p_skipped_disabled: entry.skippedDisabled ?? 0,
        p_missed_recovered: entry.missedRecovered ?? 0,
        p_trigger_source: entry.triggerSource || null,
        p_pause_blocked: Boolean(entry.pauseBlocked),
      });
      if (!v2Res?.error) return;

      const execRpc = (editionVal: string) =>
        sb.rpc('record_briefing_job_run', {
          p_run_id: entry.runId,
          p_mode: entry.mode,
          p_edition_type: editionVal,
          p_local_date: entry.localDate,
          p_started_at: entry.startedAt,
          p_finished_at: entry.finishedAt,
          p_duration_ms: entry.durationMs,
          p_eligible_users: entry.eligibleUsers,
          p_ready_count: entry.ready,
          p_sent_count: entry.sent,
          p_skipped_duplicates: entry.skippedDuplicates,
          p_skipped_no_events: entry.skippedNoEvents,
          p_failed_count: entry.failed,
          p_locked: entry.locked,
          p_send_email: entry.sendEmail,
          p_respect_schedule: entry.respectScheduleWindow,
          p_error_message: entry.error || null,
        });

      const rpcRes = await execRpc(entry.type);
      if (
        rpcRes?.error &&
        entry.type === 'AUTO' &&
        (rpcRes.error.code === '23514' || String(rpcRes.error.message || '').includes('edition_type'))
      ) {
        await execRpc(fallbackEdition);
      }
    }
  } catch {}
}

export function resolveTimezone(rawTimezone?: string | null): string {
  const candidate = String(rawTimezone || '').trim() || DEFAULT_BRIEFING_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return DEFAULT_BRIEFING_TIMEZONE;
  }
}

export function normalizeScheduleTime(raw: unknown, fallback: string): string {
  const str = String(raw || '').trim();
  const match = /^(\d{1,2}):(\d{2})/.exec(str);
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || h < 0 || h > 23 || m < 0 || m > 59) {
    return fallback;
  }
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function parseTimeToMinutes(hhmm: string): number {
  const [hStr, mStr] = hhmm.split(':');
  return Number(hStr || 0) * 60 + Number(mStr || 0);
}

export function getZonedDateParts(
  date: Date,
  timezone = DEFAULT_BRIEFING_TIMEZONE
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  localDate: string;
  dateLabelPt: string;
  weekdayShort: string;
} {
  const tz = resolveTimezone(timezone);
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });

  const partsMap: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== 'literal') {
      partsMap[part.type] = part.value;
    }
  }

  const year = Number(partsMap.year);
  const month = Number(partsMap.month);
  const day = Number(partsMap.day);
  const rawHour = Number(partsMap.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(partsMap.minute);
  const second = Number(partsMap.second);

  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    localDate: `${year}-${mm}-${dd}`,
    dateLabelPt: `${dd}/${mm}/${year}`,
    weekdayShort: partsMap.weekday || '',
  };
}

export function shiftLocalDate(localDate: string, deltaDays: number): string {
  const [y, m, d] = localDate.split('-').map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

export function zonedWallTimeToUtcDate(
  localDate: string,
  hhmm: string,
  timezone = DEFAULT_BRIEFING_TIMEZONE,
  second = 0,
  ms = 0
): Date {
  const tz = resolveTimezone(timezone);
  const [y, m, d] = localDate.split('-').map(Number);
  const normalizedTime = normalizeScheduleTime(hhmm, '00:00');
  const [hh, mm] = normalizedTime.split(':').map(Number);

  const targetAsUtc = Date.UTC(y, m - 1, d, hh, mm, second, ms);

  const firstParts = getZonedDateParts(new Date(targetAsUtc), tz);
  const firstViewedAsUtc = Date.UTC(
    firstParts.year,
    firstParts.month - 1,
    firstParts.day,
    firstParts.hour,
    firstParts.minute,
    firstParts.second,
    ms
  );
  const refined = targetAsUtc + (targetAsUtc - firstViewedAsUtc);

  const secondParts = getZonedDateParts(new Date(refined), tz);
  const secondViewedAsUtc = Date.UTC(
    secondParts.year,
    secondParts.month - 1,
    secondParts.day,
    secondParts.hour,
    secondParts.minute,
    secondParts.second,
    ms
  );

  return new Date(refined + (targetAsUtc - secondViewedAsUtc));
}

function isWeekendInTimezone(date: Date, timezone = DEFAULT_BRIEFING_TIMEZONE): boolean {
  const tz = resolveTimezone(timezone);
  const parts = getZonedDateParts(date, tz);
  return parts.weekdayShort === 'Sat' || parts.weekdayShort === 'Sun';
}

export function getBriefingPeriodWindow(
  type: BriefingEditionType,
  referenceDate: Date,
  options?: {
    timezone?: string | null;
    morningTime?: string | null;
    eveningTime?: string | null;
  }
): {
  timezone: string;
  morningTime: string;
  eveningTime: string;
  localDate: string;
  dayStart: string;
  dayEnd: string;
  periodStart: string;
  periodEnd: string;
  scheduledFor: string;
  dateLabelPt: string;
} {
  const timezone = resolveTimezone(options?.timezone);
  const morningTime = normalizeScheduleTime(options?.morningTime, DEFAULT_MORNING_TIME);
  const eveningTime = normalizeScheduleTime(options?.eveningTime, DEFAULT_EVENING_TIME);

  const zonedNow = getZonedDateParts(referenceDate, timezone);
  const localDate = zonedNow.localDate;
  const prevLocalDate = shiftLocalDate(localDate, -1);

  const dayStart = zonedWallTimeToUtcDate(localDate, '00:00', timezone, 0, 0).toISOString();
  const dayEnd = zonedWallTimeToUtcDate(localDate, '23:59', timezone, 59, 999).toISOString();

  if (type === 'EVENING') {
    const startDate =
      parseTimeToMinutes(eveningTime) > parseTimeToMinutes(morningTime)
        ? zonedWallTimeToUtcDate(localDate, morningTime, timezone, 0, 0)
        : zonedWallTimeToUtcDate(localDate, '00:00', timezone, 0, 0);
    const endDate = zonedWallTimeToUtcDate(localDate, eveningTime, timezone, 59, 999);

    return {
      timezone,
      morningTime,
      eveningTime,
      localDate,
      dayStart,
      dayEnd,
      periodStart: startDate.toISOString(),
      periodEnd: endDate.toISOString(),
      scheduledFor: zonedWallTimeToUtcDate(localDate, eveningTime, timezone, 0, 0).toISOString(),
      dateLabelPt: zonedNow.dateLabelPt,
    };
  }

  const morningStartDate = zonedWallTimeToUtcDate(prevLocalDate, eveningTime, timezone, 0, 0);
  const morningEndDate = zonedWallTimeToUtcDate(localDate, morningTime, timezone, 59, 999);

  return {
    timezone,
    morningTime,
    eveningTime,
    localDate,
    dayStart,
    dayEnd,
    periodStart: morningStartDate.toISOString(),
    periodEnd: morningEndDate.toISOString(),
    scheduledFor: zonedWallTimeToUtcDate(localDate, morningTime, timezone, 0, 0).toISOString(),
    dateLabelPt: zonedNow.dateLabelPt,
  };
}

export function isUserWithinScheduleWindow(
  user: Pick<EligibleBriefingUser, 'timezone' | 'morningTime' | 'eveningTime'>,
  type: BriefingEditionType,
  referenceDate: Date
): boolean {
  const parts = getZonedDateParts(referenceDate, user.timezone);
  const currentLocalMinutes = parts.hour * 60 + parts.minute;
  const targetMinutes = parseTimeToMinutes(
    type === 'EVENING' ? user.eveningTime : user.morningTime
  );
  // Catch-up seguro: após o horário programado do dia local do usuário,
  // o ciclo garante entrega uma única vez para (user_id, type, local_date).
  return currentLocalMinutes >= targetMinutes;
}

export function computeNextUserBriefingAt(
  user: Pick<EligibleBriefingUser, 'timezone' | 'morningTime' | 'eveningTime' | 'weekendEdition'>,
  type: BriefingEditionType,
  referenceDate = new Date()
): string {
  const tz = resolveTimezone(user.timezone);
  const targetTime = type === 'EVENING' ? user.eveningTime : user.morningTime;
  const zonedNow = getZonedDateParts(referenceDate, tz);

  for (let offset = 0; offset <= 7; offset++) {
    const candidateDate = shiftLocalDate(zonedNow.localDate, offset);
    const candidateInstant = zonedWallTimeToUtcDate(candidateDate, targetTime, tz, 0, 0);
    if (candidateInstant.getTime() <= referenceDate.getTime()) continue;
    if (!user.weekendEdition && isWeekendInTimezone(candidateInstant, tz)) continue;
    return candidateInstant.toISOString();
  }
  return zonedWallTimeToUtcDate(shiftLocalDate(zonedNow.localDate, 1), targetTime, tz, 0, 0).toISOString();
}

/**
 * Avalia se uma edição perdida do dia local anterior (ex.: EVENING de ontem perdido por atraso
 * do agendador e recuperado na manhã seguinte) pode ser recuperada de forma segura e limitada:
 * - Nunca sobrescreve a edição do dia atual (só recupera se a janela de hoje daquela mesma edição
 *   ainda não abriu).
 * - Respeita janela máxima parametrizável (6h..48h, padrão 18h).
 * - Respeita weekendEdition na data histórica perdida.
 */
export function evaluateMissedEditionCandidate(
  user: Pick<EligibleBriefingUser, 'timezone' | 'morningTime' | 'eveningTime' | 'weekendEdition'>,
  edition: BriefingEditionType,
  referenceDate: Date,
  maxAgeHours = DEFAULT_MISSED_RECOVERY_MAX_AGE_HOURS
): {
  eligible: boolean;
  missedLocalDate?: string;
  missedReferenceDate?: Date;
  ageHours?: number;
  reason?: string;
} {
  const tz = resolveTimezone(user.timezone);
  const boundedHours = Math.max(
    6,
    Math.min(MAX_MISSED_RECOVERY_MAX_AGE_HOURS, Number(maxAgeHours) || DEFAULT_MISSED_RECOVERY_MAX_AGE_HOURS)
  );

  if (isUserWithinScheduleWindow(user, edition, referenceDate)) {
    return { eligible: false, reason: 'TODAY_WINDOW_ALREADY_OPEN' };
  }

  const todayParts = getZonedDateParts(referenceDate, tz);
  const prevLocalDate = shiftLocalDate(todayParts.localDate, -1);
  const targetTime = edition === 'EVENING' ? user.eveningTime : user.morningTime;
  const prevScheduled = zonedWallTimeToUtcDate(prevLocalDate, targetTime, tz, 0, 0);
  const ageHours = (referenceDate.getTime() - prevScheduled.getTime()) / 3_600_000;

  if (!Number.isFinite(ageHours) || ageHours <= 0) {
    return { eligible: false, reason: 'NOT_PAST_YET' };
  }
  if (ageHours > boundedHours) {
    return { eligible: false, reason: 'RECOVERY_WINDOW_EXPIRED', ageHours };
  }

  const missedReferenceDate = new Date(prevScheduled.getTime() + 60_000);
  if (!user.weekendEdition && isWeekendInTimezone(missedReferenceDate, tz)) {
    return { eligible: false, reason: 'WEEKEND_DISABLED_ON_MISSED_DATE', ageHours };
  }

  return {
    eligible: true,
    missedLocalDate: prevLocalDate,
    missedReferenceDate,
    ageHours,
  };
}

/**
 * Classificação editorial estritamente compatível com a constraint real de public.briefing_items.section:
 * 'TOP_STORIES' | 'UPDATES' | 'DEVELOPING' | 'WATCH_NEXT'.
 */
export function classifyBriefingItemSection(
  ev: BriefingEventCandidate,
  index: number,
  total: number
): BriefingItemSection {
  if (ev.isFollowedMatch || index < 2) {
    return 'TOP_STORIES';
  }
  const normalizedStatus = String(ev.status || '').trim().toUpperCase();
  if (normalizedStatus === 'DEVELOPING' || (ev.relevance_score >= 85 && index < 4)) {
    return 'DEVELOPING';
  }
  if (index === total - 1 && total >= 4) {
    return 'WATCH_NEXT';
  }
  return 'UPDATES';
}

const SECTION_LABEL_PT: Record<BriefingItemSection, string> = {
  TOP_STORIES: 'Principais fatos',
  UPDATES: 'Atualizações',
  DEVELOPING: 'Em andamento',
  WATCH_NEXT: 'Para acompanhar',
};

function formatRelativeTimePt(publishedAt: string, refDate: Date): string {
  const ts = Date.parse(String(publishedAt || ''));
  if (!Number.isFinite(ts)) return 'Recente';
  const diffMinutes = Math.max(1, Math.round((refDate.getTime() - ts) / 60_000));
  if (diffMinutes < 60) return `${diffMinutes}m atrás`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h atrás`;
  const diffDays = Math.round(diffHours / 24);
  return `${diffDays}d atrás`;
}

function normalizeTitleTokens(rawTitle: string): Set<string> {
  const normalized = rawTitle
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const stopwords = new Set([
    'a', 'o', 'as', 'os', 'de', 'do', 'da', 'dos', 'das', 'em', 'no', 'na', 'nos', 'nas',
    'e', 'um', 'uma', 'para', 'por', 'com', 'que', 'se', 'sobre', 'ao', 'aos',
  ]);
  return new Set(
    normalized
      .split(' ')
      .filter((tok) => tok.length > 2 && !stopwords.has(tok))
  );
}

function isNearDuplicateTitle(titleA: string, titleB: string): boolean {
  const normA = titleA.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  const normB = titleB.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const tokensA = normalizeTitleTokens(titleA);
  const tokensB = normalizeTitleTokens(titleB);
  if (tokensA.size === 0 || tokensB.size === 0) return false;

  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const union = tokensA.size + tokensB.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  return jaccard >= 0.72;
}

async function fetchUserSchedulePreferences(
  supabase: any,
  userId: string
): Promise<{
  timezone: string;
  morningTime: string;
  eveningTime: string;
  morningEnabled: boolean;
  eveningEnabled: boolean;
  inAppEnabled: boolean;
  weekendEdition: boolean;
  briefingEmail: string | null;
  rawSettings: any;
  error?: string;
}> {
  let prefRow: any = null;
  let settingsRow: any = null;
  let prefErrMsg: string | null = null;
  let settingsErrMsg: string | null = null;

  try {
    let { data, error } = await supabase
      .from('user_preferences')
      .select(
        'timezone, morning_time, evening_time, email_morning_briefing, email_evening_briefing, weekend_edition, briefing_email'
      )
      .eq('id', userId)
      .maybeSingle();

    if (error && isMissingColumnError(error)) {
      const retry = await supabase
        .from('user_preferences')
        .select('timezone, email_morning_briefing, email_evening_briefing, weekend_edition, briefing_email')
        .eq('id', userId)
        .maybeSingle();
      data = retry.data;
      error = retry.error;
    }
    if (error && !isMissingRelationError(error)) {
      prefErrMsg = error.message || 'Erro ao consultar user_preferences';
    } else {
      prefRow = data || null;
    }
  } catch (err: any) {
    prefErrMsg = err?.message || 'Exceção ao consultar user_preferences';
  }

  try {
    let { data, error } = await supabase
      .from('user_settings')
      .select('*')
      .eq('user_id', userId)
      .maybeSingle();

    if (error && isMissingColumnError(error)) {
      const retry = await supabase
        .from('user_settings')
        .select('timezone, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, notification_settings')
        .eq('user_id', userId)
        .maybeSingle();
      data = retry.data;
      error = retry.error;
    }
    if (error && !isMissingRelationError(error)) {
      settingsErrMsg = error.message || 'Erro ao consultar user_settings';
    } else {
      settingsRow = data || null;
    }
  } catch (err: any) {
    settingsErrMsg = err?.message || 'Exceção ao consultar user_settings';
  }

  if (settingsErrMsg && prefErrMsg) {
    return {
      timezone: DEFAULT_BRIEFING_TIMEZONE,
      morningTime: DEFAULT_MORNING_TIME,
      eveningTime: DEFAULT_EVENING_TIME,
      morningEnabled: false,
      eveningEnabled: false,
      inAppEnabled: false,
      weekendEdition: false,
      briefingEmail: null,
      rawSettings: null,
      error: `${settingsErrMsg} | ${prefErrMsg}`,
    };
  }
  if (settingsErrMsg) {
    return {
      timezone: DEFAULT_BRIEFING_TIMEZONE,
      morningTime: DEFAULT_MORNING_TIME,
      eveningTime: DEFAULT_EVENING_TIME,
      morningEnabled: false,
      eveningEnabled: false,
      inAppEnabled: false,
      weekendEdition: false,
      briefingEmail: null,
      rawSettings: null,
      error: settingsErrMsg,
    };
  }

  const ns =
    settingsRow?.notification_settings && typeof settingsRow.notification_settings === 'object'
      ? settingsRow.notification_settings
      : null;

  const rawMorningEnabled = prefRow?.email_morning_briefing ?? settingsRow?.email_morning_briefing;
  const rawEveningEnabled = prefRow?.email_evening_briefing ?? settingsRow?.email_evening_briefing;
  const rawWeekendEdition = prefRow?.weekend_edition ?? settingsRow?.weekend_edition;
  const rawEmail = prefRow?.briefing_email || settingsRow?.briefing_email || null;

  return {
    timezone: resolveTimezone(prefRow?.timezone || settingsRow?.timezone),
    morningTime: normalizeScheduleTime(
      prefRow?.morning_time || settingsRow?.morning_time,
      DEFAULT_MORNING_TIME
    ),
    eveningTime: normalizeScheduleTime(
      prefRow?.evening_time || settingsRow?.evening_time,
      DEFAULT_EVENING_TIME
    ),
    morningEnabled: rawMorningEnabled !== false,
    eveningEnabled: rawEveningEnabled !== false,
    inAppEnabled: ns?.dailyBriefings !== false,
    weekendEdition: Boolean(rawWeekendEdition),
    briefingEmail: rawEmail ? String(rawEmail).trim() : null,
    rawSettings: settingsRow,
  };
}

async function loadMergedCandidateUsers(supabase: any): Promise<{
  users: EligibleBriefingUser[];
  rawSettingsByUser: Map<string, any>;
}> {
  const fetchPrefs = async () => {
    const full = await (supabase as any)
      .from('user_preferences')
      .select(
        'id, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, timezone, morning_time, evening_time'
      );
    if (full?.error && isMissingColumnError(full.error)) {
      return (supabase as any)
        .from('user_preferences')
        .select('id, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, timezone');
    }
    return full;
  };

  const fetchSettings = async () => {
    const full = await (supabase as any).from('user_settings').select('*');
    if (full?.error && isMissingColumnError(full.error)) {
      return (supabase as any)
        .from('user_settings')
        .select(
          'user_id, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, timezone, notification_settings'
        );
    }
    return full;
  };

  const [prefsRes, settingsRes] = await Promise.all([fetchPrefs(), fetchSettings()]);

  const prefsMissing = Boolean(prefsRes?.error && isMissingRelationError(prefsRes.error));
  const settingsMissing = Boolean(settingsRes?.error && isMissingRelationError(settingsRes.error));

  if (prefsRes?.error && !prefsMissing) {
    throw new Error(`Falha ao consultar user_preferences: ${prefsRes.error.message}`);
  }
  if (settingsRes?.error && !settingsMissing) {
    throw new Error(`Falha ao consultar user_settings: ${settingsRes.error.message}`);
  }

  const mergedByUser = new Map<string, any>();
  const rawSettingsByUser = new Map<string, any>();

  for (const row of prefsRes?.data || []) {
    const uid = row?.id ? String(row.id) : '';
    if (uid) mergedByUser.set(uid, { ...row });
  }

  for (const sRow of settingsRes?.data || []) {
    const uid = sRow?.user_id ? String(sRow.user_id) : '';
    if (!uid) continue;
    rawSettingsByUser.set(uid, sRow);
    const existing = mergedByUser.get(uid) || {};
    mergedByUser.set(uid, {
      ...existing,
      briefing_email: existing.briefing_email || sRow.briefing_email,
      email_morning_briefing: existing.email_morning_briefing ?? sRow.email_morning_briefing,
      email_evening_briefing: existing.email_evening_briefing ?? sRow.email_evening_briefing,
      weekend_edition: existing.weekend_edition ?? sRow.weekend_edition,
      timezone: existing.timezone ?? sRow.timezone,
      morning_time: existing.morning_time ?? sRow.morning_time,
      evening_time: existing.evening_time ?? sRow.evening_time,
      notification_settings: sRow.notification_settings ?? existing.notification_settings,
    });
  }

  const users: EligibleBriefingUser[] = [];
  for (const [uid, row] of mergedByUser.entries()) {
    const ns =
      row.notification_settings && typeof row.notification_settings === 'object'
        ? row.notification_settings
        : null;
    users.push({
      userId: uid,
      email: row.briefing_email ? String(row.briefing_email).trim() : null,
      morningEnabled: row.email_morning_briefing !== false,
      eveningEnabled: row.email_evening_briefing !== false,
      inAppEnabled: ns?.dailyBriefings !== false,
      weekendEdition: Boolean(row.weekend_edition),
      timezone: resolveTimezone(row.timezone),
      morningTime: normalizeScheduleTime(row.morning_time, DEFAULT_MORNING_TIME),
      eveningTime: normalizeScheduleTime(row.evening_time, DEFAULT_EVENING_TIME),
    });
  }

  users.sort((a, b) => a.userId.localeCompare(b.userId));
  return { users, rawSettingsByUser };
}

async function queryEventsWithColumnFallback(
  supabase: any,
  cutoffIso: string,
  limit = 60
): Promise<any> {
  const columnSets = [
    'id, title, summary, why_it_matters, category, status, image_url, relevance_score, article_count, published_at, updated_at',
    'id, title, summary, why_it_matters, relevance_score, published_at',
    'id, title, summary, relevance_score, published_at',
  ];

  let lastRes: any = { data: [], error: null };
  for (const cols of columnSets) {
    const baseQuery = (supabase as any).from('events').select(cols);
    const filteredQuery =
      cols.includes('updated_at') && typeof baseQuery?.or === 'function'
        ? baseQuery.or(`published_at.gte.${cutoffIso},updated_at.gte.${cutoffIso}`)
        : baseQuery.gte('published_at', cutoffIso);

    const res = await filteredQuery
      .order('relevance_score', { ascending: false })
      .order('published_at', { ascending: false })
      .limit(limit);

    if (!res?.error || !isMissingColumnError(res.error)) {
      return res;
    }
    lastRes = res;
  }

  return lastRes;
}

export const briefingEngine = {
  /**
   * Avalia políticas reais de acesso/assinatura/pausa/bloqueio em lote para os userIds informados.
   */
  async evaluateUsersAccess(
    userIds: string[],
    referenceDate = new Date()
  ): Promise<Map<string, { allowed: boolean; reason?: string; isAdmin?: boolean }>> {
    const rawSettingsByUser = new Map<string, any>();
    if (userIds.length > 0) {
      const { getServerSupabase: getSb } = getDeps();
      const supabase = getSb() as any;
      try {
        for (const chunk of chunkArray(userIds, 100)) {
          const { data: settingsRows } = await supabase
            .from('user_settings')
            .select('*')
            .in('user_id', chunk);
          for (const row of settingsRows || []) {
            if (row?.user_id) {
              rawSettingsByUser.set(String(row.user_id), row);
            }
          }
        }
      } catch {}
    }

    const res = await evaluateBriefingUsersAccess(
      userIds,
      rawSettingsByUser,
      referenceDate.getTime()
    );
    if (res.error) {
      throw new Error(`Falha ao validar acesso de usuários: ${res.error}`);
    }
    return res.decisions;
  },

  /**
   * Lista usuários elegíveis a partir de public.user_preferences / public.user_settings,
   * respeitando controle de acesso/assinatura, fuso horário, horário individual e final de semana.
   */
  async listEligibleUsers(
    type: BriefingEditionType,
    referenceDate = new Date(),
    options?: {
      respectScheduleWindow?: boolean;
      diagnosticsOut?: {
        consideredUsers: number;
        blockedUsers: number;
        blockedReasons: Record<string, number>;
      };
    }
  ): Promise<EligibleBriefingUser[]> {
    const { getServerSupabase: getSb } = getDeps();
    const supabase = getSb();

    const { users: allMerged, rawSettingsByUser } = await loadMergedCandidateUsers(supabase);
    if (options?.diagnosticsOut) {
      options.diagnosticsOut.consideredUsers = allMerged.length;
      options.diagnosticsOut.blockedUsers = 0;
      options.diagnosticsOut.blockedReasons = {};
    }
    if (allMerged.length === 0) return [];

    const accessRes = await evaluateBriefingUsersAccess(
      allMerged.map((u) => u.userId),
      rawSettingsByUser,
      referenceDate.getTime()
    );
    if (accessRes.error) {
      throw new Error(`Falha ao validar acesso de usuários: ${accessRes.error}`);
    }

    const recordBlocked = (reason: string) => {
      if (!options?.diagnosticsOut) return;
      options.diagnosticsOut.blockedUsers += 1;
      options.diagnosticsOut.blockedReasons[reason] =
        (options.diagnosticsOut.blockedReasons[reason] || 0) + 1;
    };

    const eligible: EligibleBriefingUser[] = [];
    for (const u of allMerged) {
      const accessDecision = accessRes.decisions.get(u.userId);
      if (accessDecision && !accessDecision.allowed) {
        recordBlocked(accessDecision.reason || 'ACCESS_BLOCKED');
        continue;
      }

      const editionEmailEnabled = type === 'EVENING' ? u.eveningEnabled : u.morningEnabled;
      // Permite usuários com leitura in-app ativa (dailyBriefings=true) mesmo com opt-out de e-mail;
      // somente ignora quando AMBOS os canais (e-mail da edição e in-app) estão desativados.
      if (!editionEmailEnabled && !u.inAppEnabled) {
        recordBlocked('ALL_CHANNELS_DISABLED');
        continue;
      }

      if (!u.weekendEdition && isWeekendInTimezone(referenceDate, u.timezone)) {
        recordBlocked('WEEKEND_DISABLED');
        continue;
      }

      if (
        options?.respectScheduleWindow &&
        !isUserWithinScheduleWindow(u, type, referenceDate)
      ) {
        recordBlocked('OUTSIDE_SCHEDULE_WINDOW');
        continue;
      }

      eligible.push({
        ...u,
        accessAllowed: true,
        accessReason: accessDecision?.isAdmin ? 'ADMIN_EXEMPT' : undefined,
      });
    }

    return eligible;
  },

  async prefetchEventPool(
    options?: { windowHours?: number; referenceDate?: Date }
  ): Promise<PrefetchedBriefingEventPool> {
    const { getServerSupabase: getSb } = getDeps();
    const supabase = getSb();
    const windowHours = Math.max(6, options?.windowHours ?? 36);
    const anchorMs = (options?.referenceDate || new Date()).getTime();
    const cutoffIso = new Date(anchorMs - windowHours * 3600 * 1000).toISOString();

    const safeSelect = async (fn: () => Promise<any>) => {
      try {
        const res = await fn();
        if (res?.error && (isMissingRelationError(res.error) || isMissingColumnError(res.error))) {
          return { data: [], error: null };
        }
        return res;
      } catch {
        return { data: [], error: null };
      }
    };

    const recentEventsRes = await queryEventsWithColumnFallback(supabase, cutoffIso, 60);

    if (recentEventsRes.error) {
      throw new Error(`Falha ao consultar acontecimentos reais: ${recentEventsRes.error.message}`);
    }

    const rawCandidates: BriefingEventCandidate[] = (recentEventsRes.data || [])
      .filter((e: any) => e?.id && e?.title)
      .map((e: any) => ({
        id: String(e.id),
        title: String(e.title),
        summary: String(e.summary || ''),
        why_it_matters: e.why_it_matters ? String(e.why_it_matters) : undefined,
        relevance_score: Number(e.relevance_score ?? 75),
        published_at: String(e.published_at || new Date().toISOString()),
        updated_at: e.updated_at ? String(e.updated_at) : undefined,
        status: e.status ? String(e.status) : undefined,
        category: e.category ? String(e.category) : undefined,
        image_url: e.image_url ? String(e.image_url) : undefined,
        article_count: typeof e.article_count === 'number' ? e.article_count : undefined,
      }));

    if (rawCandidates.length === 0) {
      return {
        cutoffIso,
        candidates: [],
        eeRows: [],
        etRows: [],
        eaRows: [],
        articleSourceById: new Map(),
        esRows: [],
        topicNameById: new Map(),
        sourceNameById: new Map(),
        eventTopicIdsMap: new Map(),
        eventSourceNamesMap: new Map(),
      };
    }

    const candidateIds = rawCandidates.map((c) => c.id);
    const [eeRes, etRes, eaRes, esRes] = await Promise.all([
      safeSelect(() => (supabase as any).from('event_entities').select('event_id, entity_id').in('event_id', candidateIds)),
      safeSelect(() => (supabase as any).from('event_topics').select('event_id, topic_id').in('event_id', candidateIds)),
      safeSelect(() => (supabase as any).from('event_articles').select('event_id, article_id').in('event_id', candidateIds)),
      safeSelect(() => (supabase as any).from('event_sources').select('event_id, source_id').in('event_id', candidateIds)),
    ]);

    const etRows = (etRes.data || [])
      .filter((r: any) => r?.event_id && r?.topic_id)
      .map((r: any) => ({ event_id: String(r.event_id), topic_id: String(r.topic_id) }));
    const eaRows = (eaRes.data || [])
      .filter((r: any) => r?.event_id && r?.article_id)
      .map((r: any) => ({ event_id: String(r.event_id), article_id: String(r.article_id) }));
    const esRows = (esRes.data || [])
      .filter((r: any) => r?.event_id && r?.source_id)
      .map((r: any) => ({ event_id: String(r.event_id), source_id: String(r.source_id) }));

    const articleIds = Array.from(new Set(eaRows.map((r: any) => r.article_id)));
    const topicIds = Array.from(new Set(etRows.map((r: any) => r.topic_id)));
    const articleSourceById = new Map<string, string>();

    const [artRes, topicsRes] = await Promise.all([
      articleIds.length > 0
        ? safeSelect(() => (supabase as any).from('articles').select('id, source_id').in('id', articleIds))
        : Promise.resolve({ data: [] }),
      topicIds.length > 0
        ? safeSelect(() => (supabase as any).from('topics').select('id, name').in('id', topicIds))
        : Promise.resolve({ data: [] }),
    ]);

    for (const a of artRes?.data || []) {
      if (a?.id && a?.source_id) {
        articleSourceById.set(String(a.id), String(a.source_id));
      }
    }

    const topicNameById = new Map<string, string>();
    for (const t of topicsRes?.data || []) {
      if (t?.id && t?.name) {
        topicNameById.set(String(t.id), String(t.name));
      }
    }

    const allSourceIds = Array.from(
      new Set([
        ...Array.from(articleSourceById.values()),
        ...esRows.map((r: any) => r.source_id),
      ])
    );

    const sourceNameById = new Map<string, string>();
    if (allSourceIds.length > 0) {
      let srcRes = await safeSelect(() =>
        (supabase as any).from('news_sources').select('id, name').in('id', allSourceIds)
      );
      if (!srcRes?.data || srcRes.data.length === 0) {
        srcRes = await safeSelect(() =>
          (supabase as any).from('sources').select('id, name').in('id', allSourceIds)
        );
      }
      for (const s of srcRes?.data || []) {
        if (s?.id && s?.name) {
          sourceNameById.set(String(s.id), String(s.name));
        }
      }
    }

    const eventTopicIdsMap = new Map<string, string[]>();
    for (const r of etRows) {
      const list = eventTopicIdsMap.get(r.event_id) || [];
      if (!list.includes(r.topic_id)) list.push(r.topic_id);
      eventTopicIdsMap.set(r.event_id, list);
    }

    const eventSourceNamesMap = new Map<string, string[]>();
    const addSourceName = (eventId: string, sid: string) => {
      const sName = sourceNameById.get(sid);
      if (!sName) return;
      const list = eventSourceNamesMap.get(eventId) || [];
      if (!list.includes(sName)) list.push(sName);
      eventSourceNamesMap.set(eventId, list);
    };
    for (const r of eaRows) {
      const sid = articleSourceById.get(r.article_id);
      if (sid) addSourceName(r.event_id, sid);
    }
    for (const r of esRows) {
      addSourceName(r.event_id, r.source_id);
    }

    const candidates = rawCandidates.map((c) => {
      const tIds = eventTopicIdsMap.get(c.id) || [];
      const tNames = tIds.map((id) => topicNameById.get(id)).filter((n): n is string => Boolean(n));
      const sNames = eventSourceNamesMap.get(c.id) || [];
      return {
        ...c,
        topicIds: tIds,
        topicNames: tNames,
        sourceNames: sNames,
        category: c.category || tNames[0],
      };
    });

    return {
      cutoffIso,
      candidates,
      eeRows: (eeRes.data || []).map((r: any) => ({
        event_id: String(r.event_id),
        entity_id: String(r.entity_id),
      })),
      etRows,
      eaRows,
      articleSourceById,
      esRows,
      topicNameById,
      sourceNameById,
      eventTopicIdsMap,
      eventSourceNamesMap,
    };
  },

  /**
   * Etapa 1: Seleção editorial personalizada de acontecimentos reais persistidos.
   * Inclui boost para seguidos, priorização pela janela da edição, deduplicação por título
   * normalizado e diversidade temática (máx 2 por tema quando houver alternativas).
   */
  async selectEventsForUser(
    userId: string,
    options?: {
      type?: BriefingEditionType;
      periodStart?: string;
      periodEnd?: string;
      windowHours?: number;
      limit?: number;
      referenceDate?: Date;
      prefetchedPool?: PrefetchedBriefingEventPool;
      excludeEventIds?: string[];
    }
  ): Promise<BriefingEventCandidate[]> {
    const { getServerSupabase: getSb } = getDeps();
    const supabase = getSb();
    const limit = Math.max(1, Math.min(10, options?.limit ?? 6));
    const windowHours = Math.max(6, options?.windowHours ?? 36);
    const anchorMs = (options?.referenceDate || new Date()).getTime();
    const cutoffIso = new Date(anchorMs - windowHours * 3600 * 1000).toISOString();
    const pool = options?.prefetchedPool;
    const excludedSet =
      Array.isArray(options?.excludeEventIds) && options.excludeEventIds.length > 0
        ? new Set(options.excludeEventIds.map((id) => String(id)))
        : null;

    const safeSelect = async (fn: () => Promise<any>) => {
      try {
        const res = await fn();
        if (res?.error && (isMissingRelationError(res.error) || isMissingColumnError(res.error))) {
          return { data: [], error: null };
        }
        return res;
      } catch {
        return { data: [], error: null };
      }
    };

    const [entFollowRes, topicFollowRes, sourceFollowRes, userPrefsThemeRes, profileThemeRes, hiddenEventsRes, recentEventsRes] = await Promise.all([
      safeSelect(() => (supabase as any).from('user_entity_follows').select('entity_id').eq('user_id', userId)),
      safeSelect(() => (supabase as any).from('user_topic_follows').select('topic_id').eq('user_id', userId)),
      safeSelect(() => (supabase as any).from('user_source_follows').select('source_id').eq('user_id', userId)),
      safeSelect(() => (supabase as any).from('user_preferences').select('selected_themes').eq('id', userId).limit(1)),
      safeSelect(() => (supabase as any).from('profiles').select('onboarding_data').eq('user_id', userId).limit(1)),
      safeSelect(() => (supabase as any).from('user_hidden_events').select('event_id').eq('user_id', userId)),
      pool
        ? Promise.resolve({ data: pool.candidates, error: null })
        : queryEventsWithColumnFallback(supabase, cutoffIso, 60),
    ]);

    if (recentEventsRes.error) {
      throw new Error(`Falha ao consultar acontecimentos reais: ${recentEventsRes.error.message}`);
    }

    const rawMappedCandidates: BriefingEventCandidate[] = pool
      ? pool.candidates
      : (recentEventsRes.data || [])
          .filter((e: any) => e?.id && e?.title)
          .map((e: any) => ({
            id: String(e.id),
            title: String(e.title),
            summary: String(e.summary || ''),
            why_it_matters: e.why_it_matters ? String(e.why_it_matters) : undefined,
            relevance_score: Number(e.relevance_score ?? 75),
            published_at: String(e.published_at || new Date().toISOString()),
            updated_at: e.updated_at ? String(e.updated_at) : undefined,
            status: e.status ? String(e.status) : undefined,
            category: e.category ? String(e.category) : undefined,
            image_url: e.image_url ? String(e.image_url) : undefined,
            article_count: typeof e.article_count === 'number' ? e.article_count : undefined,
          }));

    const hiddenEventIds = new Set(
      (hiddenEventsRes?.data || []).map((r: any) => String(r?.event_id || '')).filter(Boolean)
    );

    const candidates = rawMappedCandidates.filter(
      (c) => (!excludedSet || !excludedSet.has(c.id)) && !hiddenEventIds.has(c.id)
    );

    if (candidates.length === 0) {
      return [];
    }

    const followedEntityIds = new Set(
      (entFollowRes.data || []).map((r: any) => String(r.entity_id)).filter(Boolean)
    );
    const followedTopicIds = new Set(
      (topicFollowRes.data || []).map((r: any) => String(r.topic_id)).filter(Boolean)
    );
    const followedSourceIds = new Set(
      (sourceFollowRes.data || []).map((r: any) => String(r.source_id)).filter(Boolean)
    );

    const canonicalInterestSlugs = new Set<string>();
    const prefThemeRow = Array.isArray(userPrefsThemeRes?.data) ? userPrefsThemeRes.data[0] : userPrefsThemeRes?.data;
    if (Array.isArray(prefThemeRow?.selected_themes)) {
      for (const th of prefThemeRow.selected_themes) {
        const s = normalizeSlugToken(th);
        if (s) canonicalInterestSlugs.add(s);
      }
    }
    const profThemeRow = Array.isArray(profileThemeRes?.data) ? profileThemeRes.data[0] : profileThemeRes?.data;
    if (Array.isArray(profThemeRow?.onboarding_data?.themes)) {
      for (const th of profThemeRow.onboarding_data.themes) {
        const s = normalizeSlugToken(th);
        if (s) canonicalInterestSlugs.add(s);
      }
    }

    const boostedEventSignals = new Map<string, number>();
    const addBoost = (eventId: string) => {
      boostedEventSignals.set(eventId, (boostedEventSignals.get(eventId) || 0) + 1);
    };
    const candidateIds = candidates.map((c) => c.id);

    if (followedEntityIds.size > 0 && candidateIds.length > 0) {
      const eeRows = pool
        ? pool.eeRows
        : (
            await safeSelect(() =>
              (supabase as any).from('event_entities').select('event_id, entity_id').in('event_id', candidateIds)
            )
          ).data || [];
      for (const r of eeRows) {
        if (followedEntityIds.has(String(r.entity_id))) {
          addBoost(String(r.event_id));
        }
      }
    }

    const standaloneTopicIdsByEvent = new Map<string, string[]>();
    if ((followedTopicIds.size > 0 || !pool) && candidateIds.length > 0) {
      const etRows = pool
        ? pool.etRows
        : (
            await safeSelect(() =>
              (supabase as any).from('event_topics').select('event_id, topic_id').in('event_id', candidateIds)
            )
          ).data || [];
      for (const r of etRows) {
        const eid = String(r.event_id || '');
        const tid = String(r.topic_id || '');
        if (!eid || !tid) continue;
        const list = standaloneTopicIdsByEvent.get(eid) || [];
        if (!list.includes(tid)) list.push(tid);
        standaloneTopicIdsByEvent.set(eid, list);
        if (followedTopicIds.has(tid)) {
          addBoost(eid);
        }
      }
    }

    if (followedSourceIds.size > 0 && candidateIds.length > 0) {
      const matchedEventsBySource = new Set<string>();
      const eaRows = pool
        ? pool.eaRows
        : (
            await safeSelect(() =>
              (supabase as any).from('event_articles').select('event_id, article_id').in('event_id', candidateIds)
            )
          ).data || [];

      if (pool) {
        for (const r of eaRows) {
          const sid = pool.articleSourceById.get(String(r.article_id));
          if (sid && followedSourceIds.has(sid) && r?.event_id) {
            matchedEventsBySource.add(String(r.event_id));
          }
        }
      } else {
        const articleIds = Array.from(
          new Set((eaRows || []).map((r: any) => (r?.article_id ? String(r.article_id) : '')).filter(Boolean))
        );
        if (articleIds.length > 0) {
          const { data: artRows } = await safeSelect(() =>
            (supabase as any).from('articles').select('id, source_id').in('id', articleIds)
          );
          const matchedArticleIds = new Set(
            (artRows || [])
              .filter((a: any) => a?.source_id && followedSourceIds.has(String(a.source_id)))
              .map((a: any) => String(a.id))
          );
          for (const r of eaRows || []) {
            if (r?.article_id && matchedArticleIds.has(String(r.article_id)) && r?.event_id) {
              matchedEventsBySource.add(String(r.event_id));
            }
          }
        }
      }

      const esRows = pool
        ? pool.esRows
        : (
            await safeSelect(() =>
              (supabase as any).from('event_sources').select('event_id, source_id').in('event_id', candidateIds)
            )
          ).data || [];
      for (const r of esRows) {
        if (r?.source_id && followedSourceIds.has(String(r.source_id)) && r?.event_id) {
          matchedEventsBySource.add(String(r.event_id));
        }
      }

      for (const eid of matchedEventsBySource) {
        addBoost(eid);
      }
    }

    const periodStartMs = options?.periodStart ? Date.parse(options.periodStart) : NaN;
    const periodEndMs = options?.periodEnd ? Date.parse(options.periodEnd) : NaN;
    const hasPeriodBounds = Number.isFinite(periodStartMs) && Number.isFinite(periodEndMs);

    const ranked = [...candidates]
      .map((c) => {
        const matchCount = boostedEventSignals.get(c.id) || 0;
        const followBoost = matchCount > 0 ? 25 + Math.min(matchCount - 1, 3) * 10 : 0;

        const candidateThemeTokens = [
          ...(c.topicNames || []).map((n) => normalizeSlugToken(n)),
          ...(c.category ? [normalizeSlugToken(c.category)] : []),
        ].filter(Boolean);
        const onboardingInterestMatch =
          matchCount === 0 &&
          canonicalInterestSlugs.size > 0 &&
          candidateThemeTokens.some((tok) => canonicalInterestSlugs.has(tok));
        const onboardingInterestBoost = onboardingInterestMatch ? 12 : 0;

        let periodBoost = 0;
        if (hasPeriodBounds) {
          const pubMs = Date.parse(c.published_at || '');
          const updMs = c.updated_at ? Date.parse(c.updated_at) : NaN;
          if (Number.isFinite(pubMs) && pubMs >= periodStartMs && pubMs <= periodEndMs) {
            periodBoost += 8;
          }
          if (
            options?.type === 'EVENING' &&
            Number.isFinite(updMs) &&
            updMs >= periodStartMs &&
            updMs <= periodEndMs &&
            (!Number.isFinite(pubMs) || updMs > pubMs)
          ) {
            periodBoost += 4;
          }
        }

        const resolvedTopicIds = c.topicIds || standaloneTopicIdsByEvent.get(c.id) || [];

        return {
          ...c,
          topicIds: resolvedTopicIds,
          isFollowedMatch: matchCount > 0,
          _effectiveScore: c.relevance_score + followBoost + onboardingInterestBoost + periodBoost,
        };
      })
      .sort((a, b) => {
        const scoreDiff = b._effectiveScore - a._effectiveScore;
        if (scoreDiff !== 0) return scoreDiff;
        const timeDiff = new Date(b.published_at).getTime() - new Date(a.published_at).getTime();
        if (timeDiff !== 0) return timeDiff;
        return a.id.localeCompare(b.id);
      })
      .map(({ _effectiveScore, ...rest }) => rest);

    // Deduplicação por título normalizado + diversidade temática (máx 2 por tema quando houver alternativas)
    const deduped: BriefingEventCandidate[] = [];
    for (const cand of ranked) {
      if (deduped.some((existing) => isNearDuplicateTitle(existing.title, cand.title))) {
        continue;
      }
      deduped.push(cand);
    }

    const topicCounts = new Map<string, number>();
    const primaryPicked: BriefingEventCandidate[] = [];
    const deferredByDiversity: BriefingEventCandidate[] = [];

    for (const cand of deduped) {
      const topicKey =
        (cand.topicIds && cand.topicIds[0]) ||
        (cand.category ? cand.category.trim().toLowerCase() : '');

      if (!topicKey) {
        primaryPicked.push(cand);
        continue;
      }

      const currentCount = topicCounts.get(topicKey) || 0;
      if (currentCount < 2) {
        topicCounts.set(topicKey, currentCount + 1);
        primaryPicked.push(cand);
      } else {
        deferredByDiversity.push(cand);
      }
    }

    const combined = [...primaryPicked, ...deferredByDiversity];
    return combined.slice(0, limit);
  },

  /**
   * Executa as etapas 1..7 para um usuário específico com controle de acesso,
   * recuperação de slots interrompidos, verificação de itens, suporte a dryRun
   * e prevenção de duplicidade por (user_id, type, local_date).
   */
  async generateForUser(params: {
    userId: string;
    type: BriefingEditionType;
    briefingEmail?: string | null;
    sendEmail?: boolean;
    dryRun?: boolean;
    respectScheduleWindow?: boolean;
    referenceDate?: Date;
    timezone?: string | null;
    morningTime?: string | null;
    eveningTime?: string | null;
    retryDelayBaseMs?: number;
    excludeEventIds?: string[];
    isMissedRecovery?: boolean;
    enforceEmailServerFlag?: boolean;
    emailRequestedBlockedByFlag?: boolean;
    prefetchedEventPool?: PrefetchedBriefingEventPool;
    prefetchedAccessDecision?: { allowed: boolean; reason?: string };
    prefetchedSchedulePrefs?: {
      timezone: string;
      morningTime: string;
      eveningTime: string;
      morningEnabled: boolean;
      eveningEnabled: boolean;
      inAppEnabled: boolean;
      weekendEdition: boolean;
      briefingEmail: string | null;
      rawSettings: any;
    };
  }): Promise<GenerateBriefingResult> {
    const d = getDeps();
    const { getServerSupabase: getSb, getServerKeys: getKeys, fetchFn } = d;
    const supabase = getSb();
    const refDate = params.referenceDate || new Date();
    const isDryRun = Boolean(params.dryRun);

    const userSchedule = params.prefetchedSchedulePrefs
      ? { ...params.prefetchedSchedulePrefs, error: undefined }
      : await fetchUserSchedulePreferences(supabase, params.userId);

    if (userSchedule.error) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'FAILED',
        ...(isDryRun ? { dryRun: true } : {}),
        eventsCount: 0,
        error: sanitizeRunErrorMessage(
          `Falha ao carregar preferências de usuário (fail-closed): ${userSchedule.error}`
        ),
      };
    }

    const effectiveTimezone = params.timezone ? resolveTimezone(params.timezone) : userSchedule.timezone;
    const effectiveMorningTime = params.morningTime
      ? normalizeScheduleTime(params.morningTime, DEFAULT_MORNING_TIME)
      : userSchedule.morningTime;
    const effectiveEveningTime = params.eveningTime
      ? normalizeScheduleTime(params.eveningTime, DEFAULT_EVENING_TIME)
      : userSchedule.eveningTime;
    const resolvedEmail =
      (params.briefingEmail ? String(params.briefingEmail).trim() : '') ||
      userSchedule.briefingEmail ||
      '';
    const userEditionOptIn =
      params.type === 'EVENING' ? userSchedule.eveningEnabled : userSchedule.morningEnabled;
    const inAppEnabled = userSchedule.inAppEnabled;

    const { localDate, dayStart, dayEnd, periodStart, periodEnd, scheduledFor, dateLabelPt } =
      getBriefingPeriodWindow(params.type, refDate, {
        timezone: effectiveTimezone,
        morningTime: effectiveMorningTime,
        eveningTime: effectiveEveningTime,
      });

    // Controle de acesso / assinatura / pausa / bloqueio (paridade NotificationEngine)
    let accessDecision = params.prefetchedAccessDecision;
    if (!accessDecision) {
      const rawSettingsMap = new Map<string, any>();
      if (userSchedule.rawSettings) {
        rawSettingsMap.set(params.userId, userSchedule.rawSettings);
      }
      const accessRes = await evaluateBriefingUsersAccess(
        [params.userId],
        rawSettingsMap,
        refDate.getTime()
      );
      if (accessRes.error) {
        return {
          userId: params.userId,
          type: params.type,
          status: 'FAILED',
          ...(isDryRun ? { dryRun: true } : {}),
          localDate,
          periodStart,
          periodEnd,
          eventsCount: 0,
          error: sanitizeRunErrorMessage(
            `Falha ao validar elegibilidade de acesso (fail-closed): ${accessRes.error}`
          ),
        };
      }
      accessDecision = accessRes.decisions.get(params.userId) || { allowed: true };
    }

    if (!accessDecision.allowed) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'SKIPPED_DISABLED',
        ...(isDryRun ? { dryRun: true } : {}),
        localDate,
        periodStart,
        periodEnd,
        eventsCount: 0,
        accessBlockedReason: accessDecision.reason || 'ACCESS_BLOCKED',
      };
    }

    // Se tanto leitura in-app quanto disparo de e-mail dessa edição estiverem desabilitados
    if (!inAppEnabled && !userEditionOptIn) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'SKIPPED_DISABLED',
        ...(isDryRun ? { dryRun: true } : {}),
        localDate,
        periodStart,
        periodEnd,
        eventsCount: 0,
        accessBlockedReason: 'ALL_CHANNELS_DISABLED',
      };
    }

    if (params.respectScheduleWindow) {
      if (!userSchedule.weekendEdition && isWeekendInTimezone(refDate, effectiveTimezone)) {
        return {
          userId: params.userId,
          type: params.type,
          status: 'SKIPPED_DISABLED',
          ...(isDryRun ? { dryRun: true } : {}),
          localDate,
          periodStart,
          periodEnd,
          eventsCount: 0,
          accessBlockedReason: 'WEEKEND_DISABLED',
        };
      }
      if (
        !isUserWithinScheduleWindow(
          {
            timezone: effectiveTimezone,
            morningTime: effectiveMorningTime,
            eveningTime: effectiveEveningTime,
          },
          params.type,
          refDate
        )
      ) {
        return {
          userId: params.userId,
          type: params.type,
          status: 'SKIPPED_DISABLED',
          ...(isDryRun ? { dryRun: true } : {}),
          localDate,
          periodStart,
          periodEnd,
          eventsCount: 0,
          accessBlockedReason: 'OUTSIDE_SCHEDULE_WINDOW',
        };
      }
    }

    // Verifica duplicidade utilizando preferencialmente (user_id, type, local_date),
    // alinhado a idx_briefing_delivery_slot, com fallback para (period_start, period_end) ou dia local.
    let existing: { id?: string; status?: string; updated_at?: string; sent_at?: string | null } | null = null;
    let dupErr: any = null;

    const selectSlotCols = async (buildQuery: (cols: string) => Promise<any>) => {
      const full = await buildQuery('id, status, updated_at, sent_at');
      if (full?.error && isMissingColumnError(full.error)) {
        return buildQuery('id, status');
      }
      return full;
    };

    const localDateCheck = await selectSlotCols((cols) =>
      (supabase as any)
        .from('briefings')
        .select(cols)
        .eq('user_id', params.userId)
        .eq('type', params.type)
        .eq('local_date', localDate)
        .maybeSingle()
    );

    if (!localDateCheck.error) {
      existing = localDateCheck.data;
    } else if (isMissingColumnError(localDateCheck.error)) {
      const periodCheck = await selectSlotCols((cols) =>
        (supabase as any)
          .from('briefings')
          .select(cols)
          .eq('user_id', params.userId)
          .eq('type', params.type)
          .eq('period_start', periodStart)
          .eq('period_end', periodEnd)
          .maybeSingle()
      );

      if (!periodCheck.error) {
        existing = periodCheck.data;
      } else if (isMissingColumnError(periodCheck.error)) {
        const dayCheck = await selectSlotCols((cols) =>
          (supabase as any)
            .from('briefings')
            .select(cols)
            .eq('user_id', params.userId)
            .eq('type', params.type)
            .gte('scheduled_for', dayStart)
            .lte('scheduled_for', dayEnd)
            .maybeSingle()
        );
        existing = dayCheck.data;
        dupErr = dayCheck.error;
      } else {
        dupErr = periodCheck.error;
      }
    } else {
      dupErr = localDateCheck.error;
    }

    if (dupErr) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'FAILED',
        ...(isDryRun ? { dryRun: true } : {}),
        localDate,
        periodStart,
        periodEnd,
        eventsCount: 0,
        error: sanitizeRunErrorMessage(`Falha ao verificar duplicidade de briefing: ${dupErr.message}`),
      };
    }

    const existingUpdatedMs = existing?.updated_at ? new Date(existing.updated_at).getTime() : 0;
    const isStaleGenerating =
      existing?.status === 'GENERATING' &&
      existingUpdatedMs > 0 &&
      refDate.getTime() - existingUpdatedMs > STALE_GENERATING_MS;

    const isRecoverableExisting = Boolean(
      existing?.id &&
        (existing.status === 'PENDING' ||
          existing.status === 'FAILED' ||
          existing.status === 'CANCELED' ||
          isStaleGenerating)
    );

    let prefetchedDelivery: Awaited<ReturnType<typeof getDeliveryRecord>> = null;
    let isReconcilingReadyEmail = false;

    if (existing?.id && existing.status === 'READY' && params.sendEmail === true && !isDryRun) {
      prefetchedDelivery = await getDeliveryRecord(String(existing.id));
      if (!prefetchedDelivery || prefetchedDelivery.status === 'PENDING') {
        isReconcilingReadyEmail = true;
      } else if (
        prefetchedDelivery.status === 'ACCEPTED' ||
        prefetchedDelivery.status === 'DELIVERED'
      ) {
        isReconcilingReadyEmail = true;
      } else if (prefetchedDelivery.status === 'FAILED') {
        const attempts = Number(prefetchedDelivery.attempt_count ?? 0);
        const maxAttempts = Number(prefetchedDelivery.max_attempts ?? 5);
        const nextRetryMs = prefetchedDelivery.next_retry_at
          ? new Date(prefetchedDelivery.next_retry_at).getTime()
          : Number.POSITIVE_INFINITY;
        isReconcilingReadyEmail =
          attempts < maxAttempts && Number.isFinite(nextRetryMs) && nextRetryMs <= Date.now();
      } else {
        isReconcilingReadyEmail = false;
      }
    }

    if (existing?.id && !isRecoverableExisting && !isReconcilingReadyEmail) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'SKIPPED_DUPLICATE',
        ...(isDryRun ? { dryRun: true } : {}),
        ...(params.isMissedRecovery ? { isMissedRecovery: true } : {}),
        briefingId: String(existing.id),
        localDate,
        periodStart,
        periodEnd,
        eventsCount: 0,
      };
    }

    // Etapa 1: Selecionar acontecimentos reais (não cria/sobrescreve briefing vazio como completo)
    const selectedEvents = await this.selectEventsForUser(params.userId, {
      type: params.type,
      periodStart,
      periodEnd,
      referenceDate: refDate,
      prefetchedPool: params.prefetchedEventPool,
      excludeEventIds: params.excludeEventIds,
    });
    if (selectedEvents.length === 0 && !isReconcilingReadyEmail) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'SKIPPED_NO_EVENTS',
        ...(isDryRun ? { dryRun: true } : {}),
        ...(params.isMissedRecovery ? { isMissedRecovery: true } : {}),
        localDate,
        periodStart,
        periodEnd,
        eventsCount: 0,
      };
    }

    const title =
      params.type === 'EVENING'
        ? `Briefing Noturno • ${dateLabelPt}`
        : `Briefing Matinal • ${dateLabelPt}`;
    const description =
      params.type === 'EVENING'
        ? 'O fechamento dos principais acontecimentos apurados ao longo do dia.'
        : 'Os principais acontecimentos consolidados para iniciar o dia.';

    const appBaseUrl = String(process.env.APP_URL || 'https://app.fatosbr.com.br').replace(/\/+$/, '');
    const mappedEmailEvents: BriefingEmailEvent[] = selectedEvents.map((ev, idx) => {
      const sec = classifyBriefingItemSection(ev, idx, selectedEvents.length);
      return {
        id: ev.id,
        title: ev.title,
        summary: ev.summary || '',
        whyItMatters: ev.why_it_matters,
        category: ev.category || ev.topicNames?.[0] || 'FatosBR',
        sectionLabel: SECTION_LABEL_PT[sec],
        isFollowedMatch: Boolean(ev.isFollowedMatch),
        imageUrl: ev.image_url,
        relativeTime: formatRelativeTimePt(ev.published_at, refDate),
        sources: (ev.sourceNames || []).map((name) => ({ name })),
      };
    });

    const renderedEmailHtml = buildEditorialBriefingHtml({
      type: params.type === 'EVENING' ? 'evening' : 'morning',
      date: dateLabelPt,
      appUrl: appBaseUrl,
      readingTime: `${Math.max(1, Math.ceil(selectedEvents.length * 0.6))} min de leitura`,
      events: mappedEmailEvents,
      includeFallbackDefaults: false,
    });

    // Modo Dry-Run: retorna exatamente o plano de geração sem escrever no banco nem enviar e-mail
    const selectedEventIds = selectedEvents.map((ev) => ev.id);
    if (isDryRun) {
      const hasResendKey = Boolean(getKeys().RESEND);
      const wouldSendEmail = Boolean(params.sendEmail && resolvedEmail && userEditionOptIn && hasResendKey);
      return {
        userId: params.userId,
        type: params.type,
        status: wouldSendEmail ? 'SENT' : 'READY',
        dryRun: true,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        selectedEventIds,
        selectedEvents,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: false,
        emailSent: false,
        emailSkippedReason: !params.sendEmail || !resolvedEmail
          ? 'DISABLED_OR_NO_EMAIL'
          : !userEditionOptIn
            ? 'OPTED_OUT'
            : !hasResendKey
              ? 'RESEND_UNCONFIGURED'
              : 'DRY_RUN',
        recoveredFromStatus: isRecoverableExisting ? String(existing?.status || '') : undefined,
      };
    }

    // Etapa 2: Criação do registro (ou recuperação / reconciliação de envio)
    let briefingId = '';
    const recoveredFromStatus = isRecoverableExisting ? String(existing?.status || '') : undefined;

    if (isReconcilingReadyEmail && existing?.id) {
      briefingId = String(existing.id);
    } else if (isRecoverableExisting && existing?.id) {
      briefingId = String(existing.id);

      try {
        await (supabase as any).from('briefing_items').delete().eq('briefing_id', briefingId);
      } catch {}

      const nowIso = new Date().toISOString();
      const recoverPayload: Record<string, any> = {
        title,
        description,
        status: 'GENERATING',
        period_start: periodStart,
        period_end: periodEnd,
        scheduled_for: scheduledFor,
        local_date: localDate,
        sent_at: null,
        updated_at: nowIso,
      };

      let { error: recErr } = await (supabase as any)
        .from('briefings')
        .update(recoverPayload)
        .eq('id', briefingId);

      if (recErr && isMissingColumnError(recErr)) {
        const msg = String(recErr.message || '').toLowerCase();
        const fallbackUpdate = { ...recoverPayload };
        if (msg.includes('local_date')) delete fallbackUpdate.local_date;
        if (msg.includes('sent_at')) delete fallbackUpdate.sent_at;
        const retry = await (supabase as any)
          .from('briefings')
          .update(fallbackUpdate)
          .eq('id', briefingId);
        recErr = retry.error;
      }

      if (recErr) {
        return {
          userId: params.userId,
          type: params.type,
          status: 'FAILED',
          briefingId,
          localDate,
          periodStart,
          periodEnd,
          eventsCount: 0,
          recoveredFromStatus,
          error: sanitizeRunErrorMessage(`Falha ao reprocessar slot ${briefingId}: ${recErr.message}`),
        };
      }
    } else {
      const baseInsertPayload = {
        user_id: params.userId,
        type: params.type,
        local_date: localDate,
        title,
        description,
        status: 'GENERATING',
        period_start: periodStart,
        period_end: periodEnd,
        scheduled_for: scheduledFor,
      };

      let { data: createdRow, error: createErr } = await (supabase as any)
        .from('briefings')
        .insert(baseInsertPayload)
        .select('id')
        .single();

      if (
        createErr &&
        isMissingColumnError(createErr) &&
        String(createErr.message || '').toLowerCase().includes('local_date')
      ) {
        const { local_date: _omitted, ...fallbackPayload } = baseInsertPayload;
        const retry = await (supabase as any)
          .from('briefings')
          .insert(fallbackPayload)
          .select('id')
          .single();
        createdRow = retry.data;
        createErr = retry.error;
      }

      if (createErr || !createdRow?.id) {
        if (createErr?.code === '23505') {
          let conflictId: string | undefined;
          const byLocalDate = await (supabase as any)
            .from('briefings')
            .select('id')
            .eq('user_id', params.userId)
            .eq('type', params.type)
            .eq('local_date', localDate)
            .maybeSingle();

          if (!byLocalDate.error && byLocalDate.data?.id) {
            conflictId = String(byLocalDate.data.id);
          } else {
            const byPeriod = await (supabase as any)
              .from('briefings')
              .select('id')
              .eq('user_id', params.userId)
              .eq('type', params.type)
              .eq('period_start', periodStart)
              .maybeSingle();
            if (byPeriod?.data?.id) {
              conflictId = String(byPeriod.data.id);
            }
          }

          return {
            userId: params.userId,
            type: params.type,
            status: 'SKIPPED_DUPLICATE',
            briefingId: conflictId,
            localDate,
            periodStart,
            periodEnd,
            eventsCount: 0,
          };
        }
        return {
          userId: params.userId,
          type: params.type,
          status: 'FAILED',
          localDate,
          periodStart,
          periodEnd,
          eventsCount: 0,
          error: sanitizeRunErrorMessage(
            createErr?.message || 'Falha ao inserir registro inicial de briefing.'
          ),
        };
      }

      briefingId = String(createdRow.id);
    }

    let notifCreated = false;
    let itemsVerifiedCount: number | undefined;
    if (!isReconcilingReadyEmail) {
      // Etapa 3: Persistir itens ordenados em public.briefing_items
      const itemsWithDualOrder = selectedEvents.map((ev, index) => ({
        briefing_id: briefingId,
        event_id: ev.id,
        position: index + 1,
        order_index: index + 1,
        section: classifyBriefingItemSection(ev, index, selectedEvents.length),
      }));

      let { error: itemsErr } = await (supabase as any).from('briefing_items').insert(itemsWithDualOrder);

      if (itemsErr && isMissingColumnError(itemsErr)) {
        const errMsg = String(itemsErr.message || '').toLowerCase();
        if (errMsg.includes('position') && !errMsg.includes('order_index')) {
          const onlyOrderIndex = itemsWithDualOrder.map(({ position: _p, ...rest }) => rest);
          const retry = await (supabase as any).from('briefing_items').insert(onlyOrderIndex);
          itemsErr = retry.error;
        } else {
          const onlyPosition = itemsWithDualOrder.map(({ order_index: _o, ...rest }) => rest);
          const retry = await (supabase as any).from('briefing_items').insert(onlyPosition);
          itemsErr = retry.error;
        }
      }

      if (itemsErr) {
        await (supabase as any)
          .from('briefings')
          .update({ status: 'FAILED', updated_at: new Date().toISOString() })
          .eq('id', briefingId);
        return {
          userId: params.userId,
          type: params.type,
          status: 'FAILED',
          briefingId,
          localDate,
          periodStart,
          periodEnd,
          eventsCount: 0,
          recoveredFromStatus,
          error: sanitizeRunErrorMessage(`Falha ao persistir itens do briefing: ${itemsErr.message}`),
        };
      }

      // Verificação explícita de integridade dos itens persistidos antes de promover para READY
      if (d.isPostgresConfigured()) {
        try {
          const cntRes = await d.executeSql(
            `SELECT COUNT(*)::int AS cnt FROM public.briefing_items WHERE briefing_id = $1`,
            [briefingId]
          );
          if (cntRes?.rows?.[0] && cntRes.rows[0].cnt !== undefined) {
            itemsVerifiedCount = Number(cntRes.rows[0].cnt);
            if (itemsVerifiedCount <= 0) {
              await (supabase as any)
                .from('briefings')
                .update({ status: 'FAILED', updated_at: new Date().toISOString() })
                .eq('id', briefingId);
              return {
                userId: params.userId,
                type: params.type,
                status: 'FAILED',
                briefingId,
                localDate,
                periodStart,
                periodEnd,
                eventsCount: 0,
                itemsVerifiedCount: 0,
                recoveredFromStatus,
                error: 'Falha de integridade: nenhum item persistido em public.briefing_items.',
              };
            }
          }
        } catch {}
      } else {
        try {
          const { count: verifiedCount, error: verifyErr } = await (supabase as any)
            .from('briefing_items')
            .select('id', { count: 'exact', head: true })
            .eq('briefing_id', briefingId);

          if (verifyErr) {
            await (supabase as any)
              .from('briefings')
              .update({ status: 'FAILED', updated_at: new Date().toISOString() })
              .eq('id', briefingId);
            return {
              userId: params.userId,
              type: params.type,
              status: 'FAILED',
              briefingId,
              localDate,
              periodStart,
              periodEnd,
              eventsCount: 0,
              recoveredFromStatus,
              error: sanitizeRunErrorMessage(
                `Falha ao verificar integridade de briefing_items: ${verifyErr.message}`
              ),
            };
          }
          if (typeof verifiedCount === 'number') {
            itemsVerifiedCount = verifiedCount;
            if (verifiedCount <= 0) {
              await (supabase as any)
                .from('briefings')
                .update({ status: 'FAILED', updated_at: new Date().toISOString() })
                .eq('id', briefingId);
              return {
                userId: params.userId,
                type: params.type,
                status: 'FAILED',
                briefingId,
                localDate,
                periodStart,
                periodEnd,
                eventsCount: 0,
                itemsVerifiedCount: 0,
                recoveredFromStatus,
                error: 'Falha de integridade: nenhum item persistido em public.briefing_items.',
              };
            }
          }
        } catch {}
      }

      // Etapa 4: Atualizar para READY
      const { error: readyErr } = await (supabase as any)
        .from('briefings')
        .update({ status: 'READY', updated_at: new Date().toISOString() })
        .eq('id', briefingId);

      if (readyErr) {
        return {
          userId: params.userId,
          type: params.type,
          status: 'FAILED',
          briefingId,
          localDate,
          periodStart,
          periodEnd,
          eventsCount: selectedEvents.length,
          itemsVerifiedCount,
          recoveredFromStatus,
          error: sanitizeRunErrorMessage(`Itens salvos, mas falhou atualização para READY: ${readyErr.message}`),
        };
      }

      // Etapa 5: Criar notificação BRIEFING_READY (somente quando canal in-app dailyBriefings estiver ativo)
      if (inAppEnabled) {
        const notifRes = await notificationEngine.createBriefingReadyNotification({
          userId: params.userId,
          briefingId,
          briefingType: params.type,
          title,
          eventsCount: selectedEvents.length,
        });
        notifCreated = Boolean(notifRes.success && !notifRes.skipped);
      }
    }

    // Etapas 6 & 7: Envio por e-mail somente se flag servidor permitir, solicitado, opt-in ativo e Resend operacional
    const serverEmailFlagEnabled = isBriefingEmailDispatchEnabled();
    const serverBlocksEmail =
      params.enforceEmailServerFlag === true
        ? !serverEmailFlagEnabled
        : process.env.BRIEFING_EMAIL_DISPATCH_ENABLED === 'false' || (!testDeps && !serverEmailFlagEnabled);

    if (
      (params.sendEmail || params.emailRequestedBlockedByFlag) &&
      serverBlocksEmail &&
      resolvedEmail &&
      userEditionOptIn
    ) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'READY',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        selectedEventIds,
        itemsVerifiedCount,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: notifCreated,
        emailSent: false,
        emailSkippedReason: 'EMAIL_FLAG_DISABLED',
        ...(params.isMissedRecovery ? { isMissedRecovery: true } : {}),
        recoveredFromStatus,
      };
    }

    if (!params.sendEmail || !resolvedEmail) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'READY',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        selectedEventIds,
        itemsVerifiedCount,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: notifCreated,
        emailSent: false,
        emailSkippedReason: 'DISABLED_OR_NO_EMAIL',
        ...(params.isMissedRecovery ? { isMissedRecovery: true } : {}),
        recoveredFromStatus,
      };
    }

    if (!userEditionOptIn) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'READY',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        selectedEventIds,
        itemsVerifiedCount,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: notifCreated,
        emailSent: false,
        emailSkippedReason: 'OPTED_OUT',
        recoveredFromStatus,
      };
    }

    try {
      const { data: sendCheck } = await (supabase as any)
        .from('briefings')
        .select('status, sent_at')
        .eq('id', briefingId)
        .maybeSingle();
      if (sendCheck && (sendCheck.status === 'SENT' || sendCheck.sent_at)) {
        return {
          userId: params.userId,
          type: params.type,
          status: 'SENT',
          briefingId,
          localDate,
          periodStart,
          periodEnd,
          eventsCount: selectedEvents.length,
          selectedEventIds,
          itemsVerifiedCount,
          notificationCreated: notifCreated,
          emailSent: false,
          emailSkippedReason: 'ALREADY_SENT',
          recoveredFromStatus,
        };
      }
    } catch {}

    const priorDelivery = prefetchedDelivery || (await getDeliveryRecord(briefingId));
    if (priorDelivery && (priorDelivery.status === 'ACCEPTED' || priorDelivery.status === 'DELIVERED')) {
      const reconciledAt = priorDelivery.accepted_at || new Date().toISOString();
      await (supabase as any)
        .from('briefings')
        .update({ status: 'SENT', sent_at: reconciledAt, updated_at: new Date().toISOString() })
        .eq('id', briefingId);

      return {
        userId: params.userId,
        type: params.type,
        status: 'SENT',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        selectedEventIds,
        itemsVerifiedCount,
        notificationCreated: notifCreated,
        emailSent: false,
        emailSkippedReason: 'ALREADY_SENT',
        providerMessageId: priorDelivery.provider_message_id || undefined,
        deliveryStatus: priorDelivery.status,
        reconciledFromDelivery: true,
        recoveredFromStatus,
      };
    }

    const apiKey = getKeys().RESEND;
    if (!apiKey) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'READY',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        selectedEventIds,
        itemsVerifiedCount,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: notifCreated,
        emailSent: false,
        emailSkippedReason: 'RESEND_UNCONFIGURED',
        emailError: 'RESEND_API_KEY não configurada no servidor.',
        recoveredFromStatus,
      };
    }

    const from = getResendFromEmail();
    const idempotencyKey = buildBriefingEmailIdempotencyKey(briefingId, params.type, localDate);

    await persistDeliveryRecord({
      briefingId,
      userId: params.userId,
      editionType: params.type,
      idempotencyKey,
      fromEmail: from,
      status: 'SENDING',
      incrementAttempt: true,
    });

    const plainTextLines = selectedEvents.map(
      (ev, i) => `${i + 1}. ${ev.title}${ev.summary ? ` — ${ev.summary}` : ''}`
    );

    const sendRes = await sendResendEmailWithRetry({
      apiKey,
      from,
      to: [resolvedEmail],
      subject: `FatosBR • ${title}`,
      html: renderedEmailHtml,
      text: `${title}\n${description}\n\n${plainTextLines.join('\n')}`,
      idempotencyKey,
      fetchFn,
      retryDelayBaseMs: params.retryDelayBaseMs ?? 150,
    });

    if (!sendRes.accepted) {
      const nextRetryAt = sendRes.retryable
        ? new Date(Date.now() + 60_000).toISOString()
        : null;
      await persistDeliveryRecord({
        briefingId,
        userId: params.userId,
        editionType: params.type,
        idempotencyKey,
        fromEmail: from,
        status: 'FAILED',
        lastHttpStatus: sendRes.statusCode,
        lastError: sendRes.error || 'RESEND_SEND_FAILED',
        nextRetryAt,
      });

      return {
        userId: params.userId,
        type: params.type,
        status: 'READY',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        itemsVerifiedCount,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: notifCreated,
        emailSent: false,
        deliveryStatus: 'FAILED',
        emailError: sanitizeRunErrorMessage(sendRes.error || `Resend HTTP ${sendRes.statusCode}`),
        recoveredFromStatus,
      };
    }

    await persistDeliveryRecord({
      briefingId,
      userId: params.userId,
      editionType: params.type,
      idempotencyKey,
      fromEmail: from,
      status: 'ACCEPTED',
      providerMessageId: sendRes.messageId || null,
      lastHttpStatus: sendRes.statusCode,
    });

    const nowIso = new Date().toISOString();
    const { error: sentUpdateErr } = await (supabase as any)
      .from('briefings')
      .update({ status: 'SENT', sent_at: nowIso, updated_at: nowIso })
      .eq('id', briefingId);

    if (sentUpdateErr) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'READY',
        briefingId,
        localDate,
        periodStart,
        periodEnd,
        eventsCount: selectedEvents.length,
        itemsVerifiedCount,
        htmlLength: renderedEmailHtml.length,
        notificationCreated: notifCreated,
        emailSent: true,
        providerMessageId: sendRes.messageId,
        deliveryStatus: 'ACCEPTED',
        emailError: sanitizeRunErrorMessage(
          `E-mail aceito pelo Resend, mas falhou persistência de SENT em public.briefings: ${sentUpdateErr.message}`
        ),
        recoveredFromStatus,
      };
    }

    return {
      userId: params.userId,
      type: params.type,
      status: 'SENT',
      briefingId,
      localDate,
      periodStart,
      periodEnd,
      eventsCount: selectedEvents.length,
      selectedEventIds,
      itemsVerifiedCount,
      htmlLength: renderedEmailHtml.length,
      notificationCreated: notifCreated,
      emailSent: true,
      ...(params.isMissedRecovery ? { isMissedRecovery: true } : {}),
      providerMessageId: sendRes.messageId,
      deliveryStatus: 'ACCEPTED',
      recoveredFromStatus,
    };
  },

  recordRunLog(
    entry: Omit<BriefingRunLogEntry, 'runId'>,
    options?: { skipDbPersist?: boolean }
  ): BriefingRunLogEntry {
    const fullEntry: BriefingRunLogEntry = {
      ...entry,
      runId: `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      error: entry.error ? sanitizeRunErrorMessage(entry.error) : undefined,
    };
    recentRunLogs.unshift(fullEntry);
    if (recentRunLogs.length > MAX_RUN_LOGS) {
      recentRunLogs.length = MAX_RUN_LOGS;
    }
    if (!options?.skipDbPersist && !entry.dryRun) {
      void persistJobRunToStore(fullEntry);
    }
    return fullEntry;
  },

  getRecentRunLogs(): BriefingRunLogEntry[] {
    return recentRunLogs.map((l) => ({ ...l }));
  },

  async listActiveLocks(): Promise<Array<{ lockKey: string; expiresAt: string; heartbeatAt: string }>> {
    return listActiveDistributedLocks(getLockDepsFromEngine());
  },

  getActiveLocks(): string[] {
    return [];
  },

  async getSchedulerState(): Promise<BriefingSchedulerState> {
    const fallback: BriefingSchedulerState = {
      paused: false,
      pauseReason: null,
      pausedAt: null,
      pausedBy: null,
      cursorUserId: null,
      cursorEditionType: null,
      cursorLocalDate: null,
      cursorUpdatedAt: null,
      lastAutoRunId: null,
      lastAutoRunAt: null,
      lastAutoStatus: null,
      consecutiveFailures: 0,
      stateAvailable: false,
    };
    const d = getDeps();
    let row: any = null;
    if (d.isPostgresConfigured()) {
      try {
        const res = await d.executeSql(`SELECT public.get_briefing_scheduler_state() AS state`);
        row = res?.rows?.[0]?.state || null;
      } catch {
        row = null;
      }
    }
    if (!row) {
      try {
        const sb = d.getServerSupabase() as any;
        if (sb && typeof sb.rpc === 'function') {
          const rpcRes = await sb.rpc('get_briefing_scheduler_state');
          if (!rpcRes?.error && rpcRes?.data) {
            row = rpcRes.data;
          }
        }
      } catch {}
    }
    if (!row || typeof row !== 'object') return fallback;
    return {
      paused: Boolean(row.paused),
      pauseReason: row.pauseReason ? String(row.pauseReason) : null,
      pausedAt: row.pausedAt ? String(row.pausedAt) : null,
      pausedBy: row.pausedBy ? String(row.pausedBy) : null,
      cursorUserId: row.cursorUserId ? String(row.cursorUserId) : null,
      cursorEditionType: row.cursorEditionType ? String(row.cursorEditionType) : null,
      cursorLocalDate: row.cursorLocalDate ? String(row.cursorLocalDate) : null,
      cursorUpdatedAt: row.cursorUpdatedAt ? String(row.cursorUpdatedAt) : null,
      lastAutoRunId: row.lastAutoRunId ? String(row.lastAutoRunId) : null,
      lastAutoRunAt: row.lastAutoRunAt ? String(row.lastAutoRunAt) : null,
      lastAutoStatus: row.lastAutoStatus ? String(row.lastAutoStatus) : null,
      consecutiveFailures: Number(row.consecutiveFailures || 0),
      stateAvailable: true,
    };
  },

  async setSchedulerPause(params: {
    paused: boolean;
    reason?: string | null;
    actor?: string | null;
  }): Promise<BriefingSchedulerState> {
    const d = getDeps();
    const cleanReason = params.reason ? sanitizeRunErrorMessage(params.reason).slice(0, 200) : null;
    const cleanActor = params.actor ? String(params.actor).slice(0, 64) : null;
    let updated = false;

    if (d.isPostgresConfigured()) {
      try {
        await d.executeSql(`SELECT public.set_briefing_scheduler_pause($1, $2, $3) AS state`, [
          Boolean(params.paused),
          cleanReason,
          cleanActor,
        ]);
        updated = true;
      } catch (err: any) {
        if (!isMissingRelationError(err) && err?.code !== '42883') {
          throw err;
        }
      }
    }

    if (!updated) {
      const sb = d.getServerSupabase() as any;
      if (sb && typeof sb.rpc === 'function') {
        const rpcRes = await sb.rpc('set_briefing_scheduler_pause', {
          p_paused: Boolean(params.paused),
          p_reason: cleanReason,
          p_actor: cleanActor,
        });
        if (rpcRes?.error) {
          throw new Error(
            rpcRes.error.message ||
              'Tabela/RPC internal.briefing_scheduler_state ausente. Aplique a migração V2.5.3.'
          );
        }
        updated = true;
      }
    }

    if (!updated) {
      throw new Error('SCHEDULER_STATE_MIGRATION_REQUIRED');
    }
    return this.getSchedulerState();
  },

  async updateSchedulerCheckpoint(params: {
    cursorUserId?: string | null;
    cursorEditionType?: string | null;
    cursorLocalDate?: string | null;
    clearCursor?: boolean;
    lastAutoRunId?: string | null;
    lastAutoStatus?: 'OK' | 'PARTIAL' | 'FAILED' | 'PAUSED' | 'LOCKED' | 'DRY_RUN' | null;
    consecutiveFailures?: number | null;
  }): Promise<void> {
    const d = getDeps();
    if (d.isPostgresConfigured()) {
      try {
        await d.executeSql(
          `SELECT public.update_briefing_scheduler_checkpoint($1, $2, $3::date, $4, $5, $6, $7)`,
          [
            params.cursorUserId ?? null,
            params.cursorEditionType ?? null,
            params.cursorLocalDate ?? null,
            Boolean(params.clearCursor),
            params.lastAutoRunId ?? null,
            params.lastAutoStatus ?? null,
            params.consecutiveFailures ?? null,
          ]
        );
        return;
      } catch {
        return;
      }
    }
    try {
      const sb = d.getServerSupabase() as any;
      if (sb && typeof sb.rpc === 'function') {
        await sb.rpc('update_briefing_scheduler_checkpoint', {
          p_cursor_user_id: params.cursorUserId ?? null,
          p_cursor_edition_type: params.cursorEditionType ?? null,
          p_cursor_local_date: params.cursorLocalDate ?? null,
          p_clear_cursor: Boolean(params.clearCursor),
          p_last_auto_run_id: params.lastAutoRunId ?? null,
          p_last_auto_status: params.lastAutoStatus ?? null,
          p_consecutive_failures: params.consecutiveFailures ?? null,
        });
      }
    } catch {}
  },

  async resetSchedulerCursor(): Promise<BriefingSchedulerState> {
    await this.updateSchedulerCheckpoint({ clearCursor: true });
    return this.getSchedulerState();
  },

  /**
   * Reprocessamento administrativo controlado de briefings com status FAILED (ou GENERATING travado > 15 min).
   * Por padrão nunca dispara e-mails (sendEmail=false) salvo liberação explícita no servidor.
   */
  async retryFailedBriefings(options?: {
    limit?: number;
    dryRun?: boolean;
    sendEmail?: boolean;
    enforceEmailServerFlag?: boolean;
    referenceDate?: Date;
    triggerSource?: string;
  }): Promise<{
    dryRun: boolean;
    matchedCount: number;
    processed: number;
    recovered: number;
    failed: number;
    skipped: number;
    results: GenerateBriefingResult[];
  }> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const refDate = options?.referenceDate || new Date();
    const isDryRun = Boolean(options?.dryRun);
    const limit = Math.max(1, Math.min(25, Number(options?.limit ?? 10) || 10));
    const effectiveSendEmail =
      !isDryRun && Boolean(options?.sendEmail) && isBriefingEmailDispatchEnabled();

    const d = getDeps();
    const supabase = d.getServerSupabase() as any;
    const staleCutoffIso = new Date(refDate.getTime() - STALE_GENERATING_MS).toISOString();
    const maxLookbackIso = new Date(refDate.getTime() - 7 * 86400 * 1000).toISOString();

    let candidates: Array<{ id: string; user_id: string; type: string; local_date: string | null; status: string; updated_at: string | null }> = [];
    if (d.isPostgresConfigured()) {
      try {
        const res = await d.executeSql(
          `SELECT id::text AS id, user_id::text AS user_id, type, local_date::text AS local_date, status, updated_at::text AS updated_at
             FROM public.briefings
            WHERE COALESCE(created_at, updated_at, scheduled_for) >= $1::timestamptz
              AND (
                UPPER(status) = 'FAILED'
                OR (UPPER(status) = 'GENERATING' AND updated_at < $2::timestamptz)
              )
            ORDER BY updated_at DESC
            LIMIT $3`,
          [maxLookbackIso, staleCutoffIso, limit]
        );
        candidates = res?.rows || [];
      } catch {}
    }

    if (candidates.length === 0 && supabase) {
      try {
        const { data } = await supabase
          .from('briefings')
          .select('id, user_id, type, local_date, status, updated_at')
          .order('updated_at', { ascending: false })
          .limit(100);
        const staleMs = Date.parse(staleCutoffIso);
        candidates = (data || [])
          .filter((b: any) => {
            const st = String(b?.status || '').toUpperCase();
            if (st === 'FAILED') return true;
            if (st === 'GENERATING' && b?.updated_at) {
              return Date.parse(String(b.updated_at)) < staleMs;
            }
            return false;
          })
          .slice(0, limit);
      } catch {}
    }

    const pool =
      candidates.length > 0 ? await this.prefetchEventPool({ referenceDate: refDate }).catch(() => undefined) : undefined;

    const results: GenerateBriefingResult[] = [];
    let recovered = 0;
    let failed = 0;
    let skipped = 0;

    for (const c of candidates) {
      const editionType: BriefingEditionType =
        String(c.type || '').toUpperCase() === 'EVENING' ? 'EVENING' : 'MORNING';
      let targetRefDate = refDate;
      if (c.local_date) {
        const parsed = new Date(`${String(c.local_date).slice(0, 10)}T12:00:00.000Z`);
        if (!Number.isNaN(parsed.getTime())) {
          targetRefDate = parsed;
        }
      }
      try {
        const r = await this.generateForUser({
          userId: String(c.user_id),
          type: editionType,
          sendEmail: effectiveSendEmail,
          dryRun: isDryRun,
          respectScheduleWindow: false,
          referenceDate: targetRefDate,
          enforceEmailServerFlag: options?.enforceEmailServerFlag ?? true,
          prefetchedEventPool: pool,
        });
        results.push(r);
        if (r.status === 'READY' || r.status === 'SENT') recovered++;
        else if (r.status === 'FAILED') failed++;
        else skipped++;
      } catch (err: any) {
        failed++;
        results.push({
          userId: String(c.user_id),
          type: editionType,
          status: 'FAILED',
          briefingId: String(c.id),
          eventsCount: 0,
          error: sanitizeRunErrorMessage(err?.message || 'Erro ao reprocessar briefing.'),
        });
      }
    }

    if (!isDryRun && candidates.length > 0) {
      const brParts = getZonedDateParts(refDate, DEFAULT_BRIEFING_TIMEZONE);
      this.recordRunLog({
        mode: 'BATCH_CYCLE',
        type: 'AUTO',
        localDate: brParts.localDate,
        startedAt,
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        eligibleUsers: candidates.length,
        ready: recovered,
        sent: results.filter((r) => r.status === 'SENT').length,
        skippedDuplicates: results.filter((r) => r.status === 'SKIPPED_DUPLICATE').length,
        skippedNoEvents: results.filter((r) => r.status === 'SKIPPED_NO_EVENTS').length,
        skippedDisabled: results.filter((r) => r.status === 'SKIPPED_DISABLED').length,
        failed,
        locked: false,
        sendEmail: effectiveSendEmail,
        respectScheduleWindow: false,
        dryRun: false,
        triggerSource: options?.triggerSource || 'ADMIN_RETRY_FAILED',
      });
    }

    return {
      dryRun: isDryRun,
      matchedCount: candidates.length,
      processed: results.length,
      recovered,
      failed,
      skipped,
      results,
    };
  },

  /**
   * Reconcilia/retenta entregas Resend recuperáveis (status='FAILED' com next_retry_at vencido
   * e attempt_count < max_attempts). Bloqueado fail-closed salvo se BRIEFING_EMAIL_DISPATCH_ENABLED='true'.
   */
  async retryPendingEmailDeliveries(options?: {
    limit?: number;
    dryRun?: boolean;
    referenceDate?: Date;
  }): Promise<{
    blockedByEmailFlag: boolean;
    dryRun: boolean;
    attempted: number;
    accepted: number;
    failedPermanent: number;
    failedRetryable: number;
  }> {
    if (!isBriefingEmailDispatchEnabled()) {
      return {
        blockedByEmailFlag: true,
        dryRun: Boolean(options?.dryRun),
        attempted: 0,
        accepted: 0,
        failedPermanent: 0,
        failedRetryable: 0,
      };
    }

    const d = getDeps();
    const isDryRun = Boolean(options?.dryRun);
    const limit = Math.max(1, Math.min(20, Number(options?.limit ?? 10) || 10));
    const refDate = options?.referenceDate || new Date();

    if (!d.isPostgresConfigured()) {
      return {
        blockedByEmailFlag: false,
        dryRun: isDryRun,
        attempted: 0,
        accepted: 0,
        failedPermanent: 0,
        failedRetryable: 0,
      };
    }

    let dueRows: Array<{
      briefing_id: string;
      user_id: string;
      edition_type: string;
      local_date: string | null;
    }> = [];
    try {
      const res = await d.executeSql(
        `SELECT d.briefing_id::text AS briefing_id,
                d.user_id::text AS user_id,
                d.edition_type,
                b.local_date::text AS local_date
           FROM internal.briefing_email_deliveries d
           LEFT JOIN public.briefings b ON b.id = d.briefing_id
          WHERE d.status = 'FAILED'
            AND d.attempt_count < d.max_attempts
            AND d.next_retry_at IS NOT NULL
            AND d.next_retry_at <= $1::timestamptz
          ORDER BY d.next_retry_at ASC
          LIMIT $2`,
        [refDate.toISOString(), limit]
      );
      dueRows = res?.rows || [];
    } catch {
      dueRows = [];
    }

    if (isDryRun || dueRows.length === 0) {
      return {
        blockedByEmailFlag: false,
        dryRun: isDryRun,
        attempted: dueRows.length,
        accepted: 0,
        failedPermanent: 0,
        failedRetryable: 0,
      };
    }

    let accepted = 0;
    let failedPermanent = 0;
    let failedRetryable = 0;

    for (const row of dueRows) {
      const editionType: BriefingEditionType =
        String(row.edition_type || '').toUpperCase() === 'EVENING' ? 'EVENING' : 'MORNING';
      let targetRefDate = refDate;
      if (row.local_date) {
        const parsed = new Date(`${String(row.local_date).slice(0, 10)}T12:00:00.000Z`);
        if (!Number.isNaN(parsed.getTime())) {
          targetRefDate = parsed;
        }
      }
      const r = await this.generateForUser({
        userId: String(row.user_id),
        type: editionType,
        sendEmail: true,
        dryRun: false,
        respectScheduleWindow: false,
        referenceDate: targetRefDate,
        enforceEmailServerFlag: true,
      });
      if (r.emailSent || r.status === 'SENT') {
        accepted++;
      } else {
        const after = await getDeliveryRecord(String(row.briefing_id));
        if (after?.next_retry_at) failedRetryable++;
        else failedPermanent++;
      }
    }

    return {
      blockedByEmailFlag: false,
      dryRun: false,
      attempted: dueRows.length,
      accepted,
      failedPermanent,
      failedRetryable,
    };
  },

  /**
   * Executa um ciclo completo de geração para usuários elegíveis (MORNING, EVENING ou AUTO multi-fuso),
   * com fila justa/determinística, cursor/checkpoint, recuperação limitada de edições perdidas,
   * isolamento de falhas por usuário, trava distribuída fail-closed, maxUsers e timeBudgetMs (<= 45s).
   */
  async runGenerationCycle(options: {
    type: BriefingBatchType;
    sendEmail?: boolean;
    dryRun?: boolean;
    referenceDate?: Date;
    respectScheduleWindow?: boolean;
    maxUsers?: number;
    timeBudgetMs?: number;
    cursor?: string | null;
    useCheckpoint?: boolean;
    recoverMissedEditions?: boolean;
    missedRecoveryMaxAgeHours?: number;
    triggerSource?: string;
    enforceEmailServerFlag?: boolean;
    emailRequestedBlockedByFlag?: boolean;
  }): Promise<{
    locked?: boolean;
    lockKey?: string;
    dryRun?: boolean;
    localDate?: string;
    durationMs: number;
    stoppedByTimeBudget?: boolean;
    hasMore?: boolean;
    nextCursor?: string | null;
    remainingCount?: number;
    missedRecovered?: number;
    consideredUsers: number;
    eligibleUsers: number;
    eligibleTotalUsers?: number;
    blockedUsers: number;
    blockedReasons: Record<string, number>;
    poolEventsCount: number;
    selectedEventsCount: number;
    processed: number;
    ready: number;
    sent: number;
    skippedDuplicates: number;
    skippedNoEvents: number;
    skippedDisabled: number;
    failed: number;
    failedErrors: string[];
    persisted: boolean;
    emailsDispatched: number;
    results: GenerateBriefingResult[];
  }> {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const refDate = options.referenceDate || new Date();
    const isDryRun = Boolean(options.dryRun);
    const effectiveSendEmail = isDryRun ? false : Boolean(options.sendEmail);
    const brParts = getZonedDateParts(refDate, DEFAULT_BRIEFING_TIMEZONE);
    const lockScope =
      options.type === 'AUTO'
        ? `AUTO:${brParts.localDate}:${String(brParts.hour).padStart(2, '0')}`
        : `${options.type}:${brParts.localDate}`;
    const lockKey = `fatosbr:briefing:${lockScope}`;
    const effectiveBudgetMs = Math.max(
      1,
      Math.min(MAX_BRIEFING_TIME_BUDGET_MS, Number(options.timeBudgetMs ?? 42_000) || 42_000)
    );
    const maxUsers =
      options.maxUsers !== undefined && Number.isFinite(Number(options.maxUsers))
        ? Math.max(1, Math.floor(Number(options.maxUsers)))
        : undefined;
    const recoverMissedEditions = Boolean(options.recoverMissedEditions);
    const missedRecoveryHours = Math.max(
      6,
      Math.min(
        MAX_MISSED_RECOVERY_MAX_AGE_HOURS,
        Number(options.missedRecoveryMaxAgeHours ?? DEFAULT_MISSED_RECOVERY_MAX_AGE_HOURS) ||
          DEFAULT_MISSED_RECOVERY_MAX_AGE_HOURS
      )
    );
    const explicitCursor = options.cursor ? String(options.cursor).trim() : null;
    const shouldUseCheckpoint = Boolean(options.useCheckpoint);

    // Em modo dryRun não adquire trava mutante nem grava no banco
    const lock = isDryRun
      ? { acquired: true, lockKey, release: async () => {} }
      : await acquireDistributedLeaseLock({
          lockKey,
          ttlMs: BRIEFING_LOCK_TTL_MS,
          metadata: { type: options.type, localDate: brParts.localDate },
          deps: getLockDepsFromEngine(),
        });

    if (!lock.acquired) {
      const durationMs = Date.now() - startedMs;
      const lockedEntry = this.recordRunLog(
        {
          mode: 'BATCH_CYCLE',
          type: options.type,
          localDate: brParts.localDate,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs,
          eligibleUsers: 0,
          ready: 0,
          sent: 0,
          skippedDuplicates: 0,
          skippedNoEvents: 0,
          skippedDisabled: 0,
          missedRecovered: 0,
          failed: 0,
          locked: true,
          sendEmail: effectiveSendEmail,
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          dryRun: isDryRun,
          triggerSource: options.triggerSource,
          error: `Ciclo concorrente bloqueado (${lock.lockKey}).`,
        },
        { skipDbPersist: true }
      );
      if (!isDryRun) {
        await persistJobRunToStore(lockedEntry);
      }
      return {
        locked: true,
        lockKey: lock.lockKey,
        dryRun: isDryRun,
        localDate: brParts.localDate,
        durationMs,
        stoppedByTimeBudget: false,
        hasMore: false,
        nextCursor: null,
        remainingCount: 0,
        missedRecovered: 0,
        consideredUsers: 0,
        eligibleUsers: 0,
        eligibleTotalUsers: 0,
        blockedUsers: 0,
        blockedReasons: {},
        poolEventsCount: 0,
        selectedEventsCount: 0,
        processed: 0,
        ready: 0,
        sent: 0,
        skippedDuplicates: 0,
        skippedNoEvents: 0,
        skippedDisabled: 0,
        failed: 0,
        failedErrors: [],
        persisted: false,
        emailsDispatched: 0,
        results: [],
      };
    }

    try {
      const { getServerSupabase: getSb } = getDeps();
      const supabase = getSb();

      type CycleTask = {
        user: EligibleBriefingUser;
        edition: BriefingEditionType;
        targetRefDate: Date;
        targetLocalDate: string;
        isMissedRecovery: boolean;
        priority: 0 | 1;
        rawSettings?: any;
        accessDecision?: { allowed: boolean; reason?: string };
      };

      const candidateTasks: CycleTask[] = [];
      let consideredUsers = 0;
      let blockedUsers = 0;
      const blockedReasons: Record<string, number> = {};
      const addBlockedReason = (reason: string) => {
        blockedUsers += 1;
        blockedReasons[reason] = (blockedReasons[reason] || 0) + 1;
      };
      let skippedDisabled = 0;

      if (options.type === 'AUTO') {
        const { users: allMerged, rawSettingsByUser } = await loadMergedCandidateUsers(supabase);
        consideredUsers = allMerged.length;
        if (allMerged.length > 0) {
          const accessRes = await evaluateBriefingUsersAccess(
            allMerged.map((u) => u.userId),
            rawSettingsByUser,
            refDate.getTime()
          );
          if (accessRes.error) {
            throw new Error(`Falha ao validar acesso de usuários: ${accessRes.error}`);
          }

          for (const u of allMerged) {
            const accessDecision = accessRes.decisions.get(u.userId);
            if (accessDecision && !accessDecision.allowed) {
              addBlockedReason(accessDecision.reason || 'ACCESS_BLOCKED');
              skippedDisabled++;
              continue;
            }

            const todayParts = getZonedDateParts(refDate, u.timezone);
            const weekendToday = !u.weekendEdition && isWeekendInTimezone(refDate, u.timezone);
            let queuedForUser = 0;
            let disabledEditions = 0;
            let weekendBlockedCount = 0;
            const editions: BriefingEditionType[] = ['MORNING', 'EVENING'];

            for (const edition of editions) {
              const editionEmailOn = edition === 'EVENING' ? u.eveningEnabled : u.morningEnabled;
              if (!editionEmailOn && !u.inAppEnabled) {
                disabledEditions++;
                continue;
              }

              const withinTodayWindow =
                options.respectScheduleWindow === false ||
                isUserWithinScheduleWindow(u, edition, refDate);

              if (withinTodayWindow) {
                if (weekendToday) {
                  weekendBlockedCount++;
                } else {
                  candidateTasks.push({
                    user: u,
                    edition,
                    targetRefDate: refDate,
                    targetLocalDate: todayParts.localDate,
                    isMissedRecovery: false,
                    priority: 0,
                    rawSettings: rawSettingsByUser.get(u.userId),
                    accessDecision: accessDecision || { allowed: true },
                  });
                  queuedForUser++;
                }
              }

              if (recoverMissedEditions && !withinTodayWindow) {
                const missed = evaluateMissedEditionCandidate(
                  u,
                  edition,
                  refDate,
                  missedRecoveryHours
                );
                if (missed.eligible && missed.missedReferenceDate && missed.missedLocalDate) {
                  candidateTasks.push({
                    user: u,
                    edition,
                    targetRefDate: missed.missedReferenceDate,
                    targetLocalDate: missed.missedLocalDate,
                    isMissedRecovery: true,
                    priority: 1,
                    rawSettings: rawSettingsByUser.get(u.userId),
                    accessDecision: accessDecision || { allowed: true },
                  });
                  queuedForUser++;
                }
              }
            }

            if (queuedForUser === 0) {
              if (disabledEditions === editions.length) {
                addBlockedReason('ALL_CHANNELS_DISABLED');
              } else if (weekendBlockedCount > 0) {
                addBlockedReason('WEEKEND_DISABLED');
              } else {
                addBlockedReason('OUTSIDE_SCHEDULE_WINDOW');
              }
              skippedDisabled++;
            }
          }
        }
      } else {
        const listDiag = {
          consideredUsers: 0,
          blockedUsers: 0,
          blockedReasons: {} as Record<string, number>,
        };
        const eligible = await this.listEligibleUsers(options.type, refDate, {
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          diagnosticsOut: listDiag,
        });
        consideredUsers = Math.max(listDiag.consideredUsers, eligible.length + listDiag.blockedUsers);
        blockedUsers = listDiag.blockedUsers;
        Object.assign(blockedReasons, listDiag.blockedReasons);
        skippedDisabled += listDiag.blockedUsers;

        for (const u of eligible) {
          const todayParts = getZonedDateParts(refDate, u.timezone);
          candidateTasks.push({
            user: u,
            edition: options.type,
            targetRefDate: refDate,
            targetLocalDate: todayParts.localDate,
            isMissedRecovery: false,
            priority: 0,
            accessDecision: { allowed: true },
          });
        }
      }

      // Ordenação determinística para fila justa e cursor estável:
      // 1) Edições do dia atual (priority 0) antes de recuperação de edições perdidas (priority 1)
      // 2) userId ascendente
      // 3) MORNING antes de EVENING
      candidateTasks.sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const uidCmp = a.user.userId.localeCompare(b.user.userId);
        if (uidCmp !== 0) return uidCmp;
        return a.edition === b.edition ? 0 : a.edition === 'MORNING' ? -1 : 1;
      });

      // Prefetch único de slots já existentes em public.briefings para:
      // - Evitar starvation filtrando slots já entregues quando paginando com cursor/maxUsers
      // - Nunca recuperar uma edição antiga se o usuário já recebeu essa edição hoje ou na data perdida
      // - Coletar event_ids recentes enviados ao usuário para evitar repetição em recuperação
      const deliveredSlotKeys = new Set<string>();
      const deliveredUserEditionDates = new Map<string, Set<string>>();
      const recentDeliveredBriefingIdsByUser = new Map<string, string[]>();

      if (candidateTasks.length > 0 && supabase) {
        try {
          const candidateUserIds = Array.from(new Set(candidateTasks.map((t) => t.user.userId)));
          const lookbackDate = shiftLocalDate(brParts.localDate, -2);
          const recentCutoffIso = new Date(refDate.getTime() - 24 * 3600 * 1000).toISOString();

          for (const chunk of chunkArray(candidateUserIds, 100)) {
            const { data: bRows, error: bErr } = await (supabase as any)
              .from('briefings')
              .select('id, user_id, type, local_date, status, updated_at')
              .in('user_id', chunk)
              .gte('local_date', lookbackDate);

            if (!bErr && Array.isArray(bRows)) {
              for (const row of bRows) {
                const uid = String(row.user_id || '');
                const bType = String(row.type || '').toUpperCase();
                const bDate = row.local_date ? String(row.local_date).slice(0, 10) : '';
                const bStatus = String(row.status || '').toUpperCase();
                const updMs = row.updated_at ? Date.parse(String(row.updated_at)) : 0;
                const isFreshGenerating =
                  bStatus === 'GENERATING' && updMs > 0 && refDate.getTime() - updMs <= STALE_GENERATING_MS;

                if (bStatus === 'READY' || bStatus === 'SENT' || isFreshGenerating) {
                  if (uid && bType && bDate) {
                    deliveredSlotKeys.add(`${uid}:${bType}:${bDate}`);
                    const dateSet = deliveredUserEditionDates.get(`${uid}:${bType}`) || new Set<string>();
                    dateSet.add(bDate);
                    deliveredUserEditionDates.set(`${uid}:${bType}`, dateSet);
                  }
                  if (row.id && (bStatus === 'READY' || bStatus === 'SENT')) {
                    const updatedRecent = updMs === 0 || updMs >= Date.parse(recentCutoffIso);
                    if (updatedRecent) {
                      const list = recentDeliveredBriefingIdsByUser.get(uid) || [];
                      list.push(String(row.id));
                      recentDeliveredBriefingIdsByUser.set(uid, list);
                    }
                  }
                }
              }
            }
          }
        } catch {}
      }

      // Filtrar recuperações de edições perdidas que conflitem com entrega já concluída na data perdida ou hoje
      const filteredTasks = candidateTasks.filter((t) => {
        if (!t.isMissedRecovery) return true;
        const missedKey = `${t.user.userId}:${t.edition}:${t.targetLocalDate}`;
        if (deliveredSlotKeys.has(missedKey)) return false;
        const todayDate = getZonedDateParts(refDate, t.user.timezone).localDate;
        const deliveredDates = deliveredUserEditionDates.get(`${t.user.userId}:${t.edition}`);
        if (deliveredDates && (deliveredDates.has(todayDate) || deliveredDates.has(t.targetLocalDate))) {
          return false;
        }
        return true;
      });

      // Se houver recuperação de edição perdida, buscar event_ids já entregues recentemente em 1 query em briefing_items
      const excludeEventsByUser = new Map<string, string[]>();
      const missedRecoveryUsers = Array.from(
        new Set(filteredTasks.filter((t) => t.isMissedRecovery).map((t) => t.user.userId))
      );
      if (missedRecoveryUsers.length > 0 && supabase) {
        const recentBriefingIdToUser = new Map<string, string>();
        const bIds: string[] = [];
        for (const uid of missedRecoveryUsers) {
          for (const bid of recentDeliveredBriefingIdsByUser.get(uid) || []) {
            bIds.push(bid);
            recentBriefingIdToUser.set(bid, uid);
          }
        }
        if (bIds.length > 0) {
          try {
            const { data: itemRows } = await (supabase as any)
              .from('briefing_items')
              .select('briefing_id, event_id')
              .in('briefing_id', bIds);
            for (const ir of itemRows || []) {
              const uid = recentBriefingIdToUser.get(String(ir.briefing_id || ''));
              if (uid && ir.event_id) {
                const list = excludeEventsByUser.get(uid) || [];
                const eid = String(ir.event_id);
                if (!list.includes(eid)) list.push(eid);
                excludeEventsByUser.set(uid, list);
              }
            }
          } catch {}
        }
      }

      // Aplicar fila justa: se houver cursor/checkpoint ou maxUsers, priorizar pendentes ainda não entregues
      const useFairQueue = Boolean(explicitCursor || shouldUseCheckpoint || maxUsers !== undefined);
      let queueTasks = filteredTasks;
      if (useFairQueue && deliveredSlotKeys.size > 0) {
        const actionable = filteredTasks.filter(
          (t) => !deliveredSlotKeys.has(`${t.user.userId}:${t.edition}:${t.targetLocalDate}`)
        );
        if (actionable.length > 0) {
          queueTasks = actionable;
        } else if (explicitCursor) {
          queueTasks = [];
        }
      }

      // Carregar checkpoint persistente quando useCheckpoint=true e cursor não foi explicitado
      let activeCursor = explicitCursor;
      let cursorFromCheckpoint = false;
      if (!activeCursor && shouldUseCheckpoint) {
        const schedState = await this.getSchedulerState();
        if (schedState.cursorUserId) {
          activeCursor = schedState.cursorUserId;
          cursorFromCheckpoint = true;
        }
      }

      let cursorAppliedTasks = queueTasks;
      if (activeCursor && queueTasks.length > 0) {
        const afterCursor = queueTasks.filter((t) => t.user.userId.localeCompare(activeCursor!) > 0);
        if (afterCursor.length > 0) {
          cursorAppliedTasks = afterCursor;
        } else if (cursorFromCheckpoint) {
          // Checkpoint chegou ao fim da fila anterior: reinicia com segurança a partir do início
          cursorAppliedTasks = queueTasks;
        } else {
          cursorAppliedTasks = [];
        }
      }

      const cappedTasks =
        maxUsers !== undefined ? cursorAppliedTasks.slice(0, maxUsers) : cursorAppliedTasks;

      const prefetchedEventPool =
        cappedTasks.length > 0 || isDryRun
          ? await this.prefetchEventPool({ referenceDate: refDate }).catch(() => undefined)
          : undefined;
      const poolEventsCount = prefetchedEventPool?.candidates.length ?? 0;

      const results: GenerateBriefingResult[] = [];
      const uniqueSelectedEventIds = new Set<string>();
      const failedErrorsSet = new Set<string>();
      let ready = 0;
      let sent = 0;
      let skippedDuplicates = 0;
      let skippedNoEvents = 0;
      let missedRecovered = 0;
      let failed = 0;
      let emailsDispatched = 0;
      let stoppedByTimeBudget = false;
      let lastProcessedUserId: string | null = null;

      for (let i = 0; i < cappedTasks.length; i++) {
        if (i > 0 && Date.now() - startedMs >= effectiveBudgetMs - 1500) {
          stoppedByTimeBudget = true;
          break;
        }
        const task = cappedTasks[i];
        const u = task.user;
        let res: GenerateBriefingResult;
        try {
          res = await this.generateForUser({
            userId: u.userId,
            type: task.edition,
            briefingEmail: u.email,
            sendEmail: effectiveSendEmail,
            dryRun: isDryRun,
            referenceDate: task.targetRefDate,
            timezone: u.timezone,
            morningTime: u.morningTime,
            eveningTime: u.eveningTime,
            excludeEventIds: task.isMissedRecovery ? excludeEventsByUser.get(u.userId) : undefined,
            isMissedRecovery: task.isMissedRecovery,
            enforceEmailServerFlag: options.enforceEmailServerFlag,
            emailRequestedBlockedByFlag: options.emailRequestedBlockedByFlag,
            prefetchedEventPool,
            prefetchedAccessDecision: task.accessDecision,
            prefetchedSchedulePrefs: {
              timezone: u.timezone,
              morningTime: u.morningTime,
              eveningTime: u.eveningTime,
              morningEnabled: u.morningEnabled,
              eveningEnabled: u.eveningEnabled,
              inAppEnabled: u.inAppEnabled,
              weekendEdition: u.weekendEdition,
              briefingEmail: u.email,
              rawSettings: task.rawSettings || null,
            },
          });
        } catch (userErr: any) {
          res = {
            userId: u.userId,
            type: task.edition,
            status: 'FAILED',
            ...(isDryRun ? { dryRun: true } : {}),
            ...(task.isMissedRecovery ? { isMissedRecovery: true } : {}),
            localDate: task.targetLocalDate,
            eventsCount: 0,
            error: sanitizeRunErrorMessage(
              userErr?.message || 'Exceção inesperada isolada ao gerar briefing para usuário.'
            ),
          };
        }

        lastProcessedUserId = u.userId;
        results.push(res);

        if (Array.isArray(res.selectedEventIds)) {
          for (const eid of res.selectedEventIds) {
            if (eid) uniqueSelectedEventIds.add(eid);
          }
        }
        if (!isDryRun && res.emailSent) {
          emailsDispatched++;
        }

        if (res.status === 'READY') {
          ready++;
          if (task.isMissedRecovery) missedRecovered++;
        } else if (res.status === 'SENT') {
          sent++;
          if (task.isMissedRecovery) missedRecovered++;
        } else if (res.status === 'SKIPPED_DUPLICATE') {
          skippedDuplicates++;
        } else if (res.status === 'SKIPPED_NO_EVENTS') {
          skippedNoEvents++;
        } else if (res.status === 'SKIPPED_DISABLED') {
          skippedDisabled++;
          addBlockedReason(res.accessBlockedReason || 'ACCESS_BLOCKED');
        } else if (res.status === 'FAILED') {
          failed++;
          const safeErr = sanitizeRunErrorMessage(res.error || res.emailError || 'Erro de execução.');
          if (safeErr && failedErrorsSet.size < 5) {
            failedErrorsSet.add(safeErr);
          }
        }
      }

      const remainingAfterStop = Math.max(0, cursorAppliedTasks.length - results.length);
      const hasMore =
        remainingAfterStop > 0 && (stoppedByTimeBudget || (maxUsers !== undefined && results.length >= maxUsers));
      const nextCursor = hasMore && lastProcessedUserId ? lastProcessedUserId : null;

      const durationMs = Date.now() - startedMs;
      const successEntry = this.recordRunLog(
        {
          mode: 'BATCH_CYCLE',
          type: options.type,
          localDate: brParts.localDate,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs,
          eligibleUsers: cappedTasks.length,
          ready,
          sent,
          skippedDuplicates,
          skippedNoEvents,
          skippedDisabled,
          missedRecovered,
          failed,
          locked: false,
          sendEmail: effectiveSendEmail,
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          dryRun: isDryRun,
          stoppedByTimeBudget,
          hasMore,
          nextCursor,
          triggerSource: options.triggerSource,
          maxUsers,
        },
        { skipDbPersist: true }
      );
      if (!isDryRun) {
        await persistJobRunToStore(successEntry);
        if (shouldUseCheckpoint || options.triggerSource === 'GITHUB_ACTIONS') {
          const prevState = await this.getSchedulerState();
          const allFailed = failed > 0 && ready === 0 && sent === 0;
          const autoStatus: 'OK' | 'PARTIAL' | 'FAILED' = allFailed
            ? 'FAILED'
            : failed > 0 || stoppedByTimeBudget
              ? 'PARTIAL'
              : 'OK';
          await this.updateSchedulerCheckpoint({
            cursorUserId: hasMore && nextCursor ? nextCursor : null,
            cursorEditionType: hasMore ? String(options.type) : null,
            cursorLocalDate: hasMore ? brParts.localDate : null,
            clearCursor: !hasMore,
            lastAutoRunId: successEntry.runId,
            lastAutoStatus: autoStatus,
            consecutiveFailures: allFailed ? prevState.consecutiveFailures + 1 : 0,
          });
        }
      }

      return {
        locked: false,
        lockKey: lock.lockKey,
        dryRun: isDryRun,
        localDate: brParts.localDate,
        durationMs,
        stoppedByTimeBudget,
        hasMore,
        nextCursor,
        remainingCount: remainingAfterStop,
        missedRecovered,
        consideredUsers,
        eligibleUsers: cappedTasks.length,
        eligibleTotalUsers: cursorAppliedTasks.length,
        blockedUsers,
        blockedReasons,
        poolEventsCount,
        selectedEventsCount: uniqueSelectedEventIds.size,
        processed: results.length,
        ready,
        sent,
        skippedDuplicates,
        skippedNoEvents,
        skippedDisabled,
        failed,
        failedErrors: Array.from(failedErrorsSet),
        persisted: !isDryRun,
        emailsDispatched: isDryRun ? 0 : emailsDispatched,
        results,
      };
    } catch (err: any) {
      const failedEntry = this.recordRunLog(
        {
          mode: 'BATCH_CYCLE',
          type: options.type,
          localDate: brParts.localDate,
          startedAt,
          finishedAt: new Date().toISOString(),
          durationMs: Date.now() - startedMs,
          eligibleUsers: 0,
          ready: 0,
          sent: 0,
          skippedDuplicates: 0,
          skippedNoEvents: 0,
          skippedDisabled: 0,
          missedRecovered: 0,
          failed: 1,
          locked: false,
          sendEmail: effectiveSendEmail,
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          dryRun: isDryRun,
          triggerSource: options.triggerSource,
          error: err?.message || 'Erro no ciclo de geração.',
        },
        { skipDbPersist: true }
      );
      if (!isDryRun) {
        await persistJobRunToStore(failedEntry);
        if (shouldUseCheckpoint || options.triggerSource === 'GITHUB_ACTIONS') {
          const prevState = await this.getSchedulerState();
          await this.updateSchedulerCheckpoint({
            lastAutoRunId: failedEntry.runId,
            lastAutoStatus: 'FAILED',
            consecutiveFailures: prevState.consecutiveFailures + 1,
          });
        }
      }
      throw err;
    } finally {
      await lock.release();
    }
  },
};
