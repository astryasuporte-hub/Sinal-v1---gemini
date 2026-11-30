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
    | 'OPTED_OUT'
    | 'ALREADY_SENT'
    | 'RESEND_UNCONFIGURED'
    | 'DRY_RUN';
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
  failed: number;
  locked: boolean;
  sendEmail: boolean;
  respectScheduleWindow: boolean;
  dryRun?: boolean;
  stoppedByTimeBudget?: boolean;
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
    }
  ): Promise<BriefingEventCandidate[]> {
    const { getServerSupabase: getSb } = getDeps();
    const supabase = getSb();
    const limit = Math.max(1, Math.min(10, options?.limit ?? 6));
    const windowHours = Math.max(6, options?.windowHours ?? 36);
    const anchorMs = (options?.referenceDate || new Date()).getTime();
    const cutoffIso = new Date(anchorMs - windowHours * 3600 * 1000).toISOString();
    const pool = options?.prefetchedPool;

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

    const [entFollowRes, topicFollowRes, sourceFollowRes, recentEventsRes] = await Promise.all([
      safeSelect(() => (supabase as any).from('user_entity_follows').select('entity_id').eq('user_id', userId)),
      safeSelect(() => (supabase as any).from('user_topic_follows').select('topic_id').eq('user_id', userId)),
      safeSelect(() => (supabase as any).from('user_source_follows').select('source_id').eq('user_id', userId)),
      pool
        ? Promise.resolve({ data: pool.candidates, error: null })
        : queryEventsWithColumnFallback(supabase, cutoffIso, 60),
    ]);

    if (recentEventsRes.error) {
      throw new Error(`Falha ao consultar acontecimentos reais: ${recentEventsRes.error.message}`);
    }

    const candidates: BriefingEventCandidate[] = pool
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
          _effectiveScore: c.relevance_score + followBoost + periodBoost,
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
        const nextRetryMs = prefetchedDelivery.next_retry_at
          ? new Date(prefetchedDelivery.next_retry_at).getTime()
          : Number.POSITIVE_INFINITY;
        isReconcilingReadyEmail = Number.isFinite(nextRetryMs) && nextRetryMs <= Date.now();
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
    });
    if (selectedEvents.length === 0 && !isReconcilingReadyEmail) {
      return {
        userId: params.userId,
        type: params.type,
        status: 'SKIPPED_NO_EVENTS',
        ...(isDryRun ? { dryRun: true } : {}),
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

    // Etapas 6 & 7: Envio por e-mail somente se solicitado, opt-in ativo, não enviado antes e Resend operacional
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

  /**
   * Executa um ciclo completo de geração para usuários elegíveis (MORNING, EVENING ou AUTO multi-fuso),
   * com proteção por trava distribuída persistente fail-closed, maxUsers, timeBudgetMs (<= 45s) e dryRun.
   */
  async runGenerationCycle(options: {
    type: BriefingBatchType;
    sendEmail?: boolean;
    dryRun?: boolean;
    referenceDate?: Date;
    respectScheduleWindow?: boolean;
    maxUsers?: number;
    timeBudgetMs?: number;
  }): Promise<{
    locked?: boolean;
    lockKey?: string;
    dryRun?: boolean;
    localDate?: string;
    durationMs: number;
    stoppedByTimeBudget?: boolean;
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
          failed: 0,
          locked: true,
          sendEmail: effectiveSendEmail,
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          dryRun: isDryRun,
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
        rawSettings?: any;
        accessDecision?: { allowed: boolean; reason?: string };
      };

      const tasks: CycleTask[] = [];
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
            if (!u.weekendEdition && isWeekendInTimezone(refDate, u.timezone)) {
              addBlockedReason('WEEKEND_DISABLED');
              skippedDisabled++;
              continue;
            }

            let queuedForUser = 0;
            let disabledEditions = 0;
            const editions: BriefingEditionType[] = ['MORNING', 'EVENING'];
            for (const edition of editions) {
              const editionEmailOn = edition === 'EVENING' ? u.eveningEnabled : u.morningEnabled;
              if (!editionEmailOn && !u.inAppEnabled) {
                disabledEditions++;
                continue;
              }
              if (options.respectScheduleWindow !== false && !isUserWithinScheduleWindow(u, edition, refDate)) {
                continue;
              }
              tasks.push({
                user: u,
                edition,
                rawSettings: rawSettingsByUser.get(u.userId),
                accessDecision: accessDecision || { allowed: true },
              });
              queuedForUser++;
            }

            if (queuedForUser === 0) {
              addBlockedReason(
                disabledEditions === editions.length ? 'ALL_CHANNELS_DISABLED' : 'OUTSIDE_SCHEDULE_WINDOW'
              );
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
          tasks.push({
            user: u,
            edition: options.type,
            accessDecision: { allowed: true },
          });
        }
      }

      const cappedTasks = maxUsers !== undefined ? tasks.slice(0, maxUsers) : tasks;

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
      let failed = 0;
      let emailsDispatched = 0;
      let stoppedByTimeBudget = false;

      for (let i = 0; i < cappedTasks.length; i++) {
        if (i > 0 && Date.now() - startedMs >= effectiveBudgetMs - 1500) {
          stoppedByTimeBudget = true;
          break;
        }
        const task = cappedTasks[i];
        const u = task.user;
        const res = await this.generateForUser({
          userId: u.userId,
          type: task.edition,
          briefingEmail: u.email,
          sendEmail: effectiveSendEmail,
          dryRun: isDryRun,
          referenceDate: refDate,
          timezone: u.timezone,
          morningTime: u.morningTime,
          eveningTime: u.eveningTime,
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
        results.push(res);

        if (Array.isArray(res.selectedEventIds)) {
          for (const eid of res.selectedEventIds) {
            if (eid) uniqueSelectedEventIds.add(eid);
          }
        }
        if (!isDryRun && res.emailSent) {
          emailsDispatched++;
        }

        if (res.status === 'READY') ready++;
        else if (res.status === 'SENT') sent++;
        else if (res.status === 'SKIPPED_DUPLICATE') skippedDuplicates++;
        else if (res.status === 'SKIPPED_NO_EVENTS') skippedNoEvents++;
        else if (res.status === 'SKIPPED_DISABLED') {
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
          failed,
          locked: false,
          sendEmail: effectiveSendEmail,
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          dryRun: isDryRun,
          stoppedByTimeBudget,
          maxUsers,
        },
        { skipDbPersist: true }
      );
      if (!isDryRun) {
        await persistJobRunToStore(successEntry);
      }

      return {
        locked: false,
        lockKey: lock.lockKey,
        dryRun: isDryRun,
        localDate: brParts.localDate,
        durationMs,
        stoppedByTimeBudget,
        consideredUsers,
        eligibleUsers: cappedTasks.length,
        eligibleTotalUsers: tasks.length,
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
          failed: 1,
          locked: false,
          sendEmail: effectiveSendEmail,
          respectScheduleWindow: Boolean(options.respectScheduleWindow),
          dryRun: isDryRun,
          error: err?.message || 'Erro no ciclo de geração.',
        },
        { skipDbPersist: true }
      );
      if (!isDryRun) {
        await persistJobRunToStore(failedEntry);
      }
      throw err;
    } finally {
      await lock.release();
    }
  },
};
