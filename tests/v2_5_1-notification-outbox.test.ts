/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.5.1 — SUÍTE DE VALIDAÇÃO DO NOTIFICATION OUTBOX WORKER (SPRINT 01)
 *
 * Executa em PostgreSQL real isolado (PGlite WASM) com migrações V2.3.1..V2.5.1:
 * 1. Idempotência da migração V2.5.1 (2x) + menor privilégio (`PUBLIC`/`anon`/`authenticated` bloqueados).
 * 2. Dry-run & preview de audiência sem mutar outbox nem inserir notificações.
 * 3. Backlog de 100 itens: arquivamento seguro de obsoletos (`DISCARDED`, sem DELETE) e drenagem em lotes.
 * 4. Políticas reais de acesso da conta (`account_controls`, `profiles`, `subscriptions`/trial, isenção admin).
 * 5. Proteção anti-flood por usuário (limite por janela e acumulador no lote/run).
 * 6. Recuperação de `PROCESSING` expirado sem loop infinito (incrementa attempts -> `DEAD_LETTER`).
 * 7. Falha parcial (progresso parcial + retry idempotente sem duplicar) e payload inválido -> `DEAD_LETTER` direto.
 * 8. Lock distribuído (`409` conflito e `503` fail-closed), replay administrativo (`403` para cron, `200` para admin),
 *    `getNotificationOutboxStats()` via RPC Supabase e rollback V2.5.1 não destrutivo.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

import {
  notificationEngine,
  setNotificationEngineTestDeps,
} from '../api/_lib/notificationEngine.js';
import {
  discardObsoleteOutboxItems,
  enqueueNotificationOutbox,
  getNotificationOutboxStats,
  getOutboxOpsSnapshot,
  previewNotificationOutboxBatch,
  processNotificationOutboxBatch,
  recordOutboxJobRun,
  setNotificationOutboxTestDeps,
} from '../api/_lib/notificationOutbox.js';
import { formatOutboxErrorMessage } from '../src/services/adminService.js';
import processOutboxHandler, {
  setProcessOutboxTestDeps,
} from '../api/_lib/handlers/notifications/processOutbox.js';
import adminRouterHandler from '../api/admin/[...action].js';
import {
  acquireDistributedLeaseLock,
  setDistributedLockTestDeps,
} from '../api/_lib/distributedLock.js';
import { setTestRateLimiterStore } from '../api/_lib/rateLimiter.js';

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string, detail?: string) {
  if (cond) {
    console.log(`  ✅ [PASS] ${name}`);
    passed++;
  } else {
    console.error(`  ❌ [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

function createMockRes() {
  const res: any = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: '',
    setHeader(k: string, v: string) {
      this.headers[k] = v;
    },
    end(chunk?: string) {
      if (chunk) this.body += chunk;
    },
    json() {
      return this.body ? JSON.parse(this.body) : null;
    },
  };
  return res;
}

function createPgSupabaseAdapter(db: PGlite) {
  const from = (table: string) => {
    const state: {
      op: 'select' | 'insert' | 'update' | 'delete';
      selectCols: string;
      payload: any;
      wheres: Array<{ col: string; op: string; val: any }>;
      orders: Array<{ col: string; asc: boolean }>;
      limitVal?: number;
      wantSelectAfterWrite?: boolean;
      singleMode?: 'single' | 'maybeSingle';
    } = {
      op: 'select',
      selectCols: '*',
      payload: null,
      wheres: [],
      orders: [],
    };

    const buildWhere = (startIdx = 1) => {
      if (state.wheres.length === 0) return { clause: '', params: [] as any[] };
      const parts: string[] = [];
      const params: any[] = [];
      let idx = startIdx;
      for (const w of state.wheres) {
        if (w.op === 'eq') {
          parts.push(`"${w.col}" = $${idx++}`);
          params.push(w.val);
        } else if (w.op === 'gte') {
          parts.push(`"${w.col}" >= $${idx++}`);
          params.push(w.val);
        } else if (w.op === 'in') {
          const arr = Array.isArray(w.val) ? w.val : [];
          if (arr.length === 0) parts.push('FALSE');
          else {
            const ph = arr.map(() => `$${idx++}`).join(', ');
            parts.push(`"${w.col}"::text IN (${ph})`);
            params.push(...arr.map(String));
          }
        } else if (w.op === 'contains') {
          parts.push(`"${w.col}" @> $${idx++}::jsonb`);
          params.push(JSON.stringify(w.val));
        }
      }
      return { clause: ` WHERE ${parts.join(' AND ')}`, params };
    };

    const execute = async (): Promise<any> => {
      try {
        if (state.op === 'select') {
          const { clause, params } = buildWhere(1);
          const orderSql =
            state.orders.length > 0
              ? ` ORDER BY ${state.orders.map((o) => `"${o.col}" ${o.asc ? 'ASC' : 'DESC'}`).join(', ')}`
              : '';
          const limitSql = typeof state.limitVal === 'number' ? ` LIMIT ${state.limitVal}` : '';
          const cols = state.selectCols === '*' ? '*' : state.selectCols;
          const res = await db.query(
            `SELECT ${cols} FROM public."${table}"${clause}${orderSql}${limitSql}`,
            params
          );
          if (state.singleMode === 'maybeSingle') return { data: res.rows[0] ?? null, error: null };
          if (state.singleMode === 'single') {
            if (res.rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: 'Expected single row' } };
            return { data: res.rows[0], error: null };
          }
          return { data: res.rows, count: res.rows.length, error: null };
        }

        if (state.op === 'insert') {
          const rows = Array.isArray(state.payload) ? state.payload : [state.payload];
          const cols = Object.keys(rows[0]);
          const colList = cols.map((c) => `"${c}"`).join(', ');
          const allParams: any[] = [];
          let pIdx = 1;
          const valuesSql = rows
            .map((r) => {
              const ph = cols.map((c) => {
                const v = r[c];
                allParams.push(v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);
                return `$${pIdx++}`;
              });
              return `(${ph.join(', ')})`;
            })
            .join(', ');
          const returning = state.wantSelectAfterWrite ? ` RETURNING ${state.selectCols || '*'}` : '';
          const res = await db.query(
            `INSERT INTO public."${table}" (${colList}) VALUES ${valuesSql}${returning}`,
            allParams
          );
          if (state.singleMode === 'single') return { data: res.rows[0] ?? null, error: null };
          return { data: res.rows, error: null };
        }

        if (state.op === 'update') {
          const entries = Object.entries(state.payload || {});
          const params: any[] = [];
          let idx = 1;
          const sets = entries.map(([k, v]) => {
            params.push(v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);
            return `"${k}" = $${idx++}`;
          });
          const { clause, params: wParams } = buildWhere(idx);
          params.push(...wParams);
          const res = await db.query(
            `UPDATE public."${table}" SET ${sets.join(', ')}${clause}`,
            params
          );
          return { data: res.rows, error: null };
        }
        return { data: null, error: null };
      } catch (err: any) {
        return { data: null, error: { code: err?.code || 'P0001', message: err?.message || String(err) } };
      }
    };

    const chain: any = {
      select(cols = '*') {
        if (state.op === 'insert' || state.op === 'update') {
          state.wantSelectAfterWrite = true;
          state.selectCols = cols;
        } else {
          state.op = 'select';
          state.selectCols = cols;
        }
        return chain;
      },
      insert(payload: any) { state.op = 'insert'; state.payload = payload; return chain; },
      update(payload: any) { state.op = 'update'; state.payload = payload; return chain; },
      delete() { state.op = 'delete'; return chain; },
      eq(col: string, val: any) { state.wheres.push({ col, op: 'eq', val }); return chain; },
      gte(col: string, val: any) { state.wheres.push({ col, op: 'gte', val }); return chain; },
      in(col: string, val: any[]) { state.wheres.push({ col, op: 'in', val }); return chain; },
      contains(col: string, val: any) { state.wheres.push({ col, op: 'contains', val }); return chain; },
      order(col: string, optsArg?: { ascending?: boolean }) {
        state.orders.push({ col, asc: optsArg?.ascending !== false });
        return chain;
      },
      limit(n: number) { state.limitVal = n; return chain; },
      single() { state.singleMode = 'single'; return execute(); },
      maybeSingle() { state.singleMode = 'maybeSingle'; return execute(); },
      then(resolve: any, reject: any) { return execute().then(resolve, reject); },
    };
    return chain;
  };

  const rpc = async (fnName: string, args: Record<string, any> = {}) => {
    try {
      const entries = Object.entries(args || {});
      if (entries.length === 0) {
        const res = await db.query(`SELECT public."${fnName}"() AS data`);
        return { data: res.rows?.[0]?.data ?? null, error: null };
      }
      const params: any[] = [];
      const namedArgs = entries.map(([k, v], i) => {
        params.push(v && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);
        return `"${k}" := $${i + 1}`;
      });
      const res = await db.query(`SELECT public."${fnName}"(${namedArgs.join(', ')}) AS data`, params);
      return { data: res.rows?.[0]?.data ?? null, error: null };
    } catch (err: any) {
      return { data: null, error: { code: err?.code || 'P0001', message: err?.message || String(err) } };
    }
  };

  return { from, rpc };
}

async function setupIsolatedDatabase(): Promise<PGlite> {
  const db = new PGlite();

  await db.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        CREATE ROLE anon NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        CREATE ROLE authenticated NOLOGIN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS internal;

    CREATE TABLE auth.users (
      id UUID PRIMARY KEY,
      email TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
    LANGUAGE sql STABLE AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    CREATE TABLE internal.user_roles (
      user_id UUID NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (user_id, role)
    );

    CREATE TABLE public.profiles (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL,
      name TEXT,
      status TEXT DEFAULT 'ACTIVE',
      is_active BOOLEAN DEFAULT TRUE,
      deleted_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE public.subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      plan TEXT NOT NULL DEFAULT 'TRIAL',
      plan_id TEXT DEFAULT 'pro',
      status TEXT NOT NULL DEFAULT 'TRIAL_ACTIVE',
      provider TEXT,
      provider_subscription_id TEXT,
      payment_method TEXT,
      trial_starts_at TIMESTAMPTZ,
      trial_ends_at TIMESTAMPTZ,
      current_period_start TIMESTAMPTZ,
      current_period_end TIMESTAMPTZ,
      grace_until TIMESTAMPTZ,
      cancel_at_period_end BOOLEAN DEFAULT FALSE,
      canceled_at TIMESTAMPTZ,
      billing_metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE public.user_entity_follows (user_id UUID NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY (user_id, entity_id));
    CREATE TABLE public.user_topic_follows (user_id UUID NOT NULL, topic_id TEXT NOT NULL, PRIMARY KEY (user_id, topic_id));
    CREATE TABLE public.user_source_follows (user_id UUID NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (user_id, source_id));

    CREATE TABLE public.user_preferences (
      id UUID PRIMARY KEY,
      briefing_email TEXT,
      email_morning_briefing BOOLEAN DEFAULT TRUE,
      email_evening_briefing BOOLEAN DEFAULT TRUE,
      email_breaking_alerts BOOLEAN DEFAULT TRUE,
      weekend_edition BOOLEAN DEFAULT FALSE,
      timezone TEXT DEFAULT 'America/Sao_Paulo',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.user_settings (
      user_id UUID PRIMARY KEY,
      account_controls JSONB DEFAULT '{}'::jsonb,
      is_suspended BOOLEAN DEFAULT FALSE,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.briefings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('MORNING', 'EVENING')),
      local_date DATE NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      scheduled_for TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE public.notifications (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      type TEXT NOT NULL CHECK (type IN (
        'NEWS_HIGH_RELEVANCE', 'BRIEFING_READY', 'TRIAL_EXPIRING',
        'TRIAL_EXPIRED', 'SUBSCRIPTION_ACTIVE', 'PAYMENT_FAILED', 'SYSTEM'
      )),
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      subtitle TEXT,
      category TEXT DEFAULT 'acontecimentos',
      read BOOLEAN NOT NULL DEFAULT FALSE,
      event_id TEXT,
      entity_id TEXT,
      metadata JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const migrationFiles = [
    'supabase/migrations/20261121000001_v2_3_1_canonical_preferences_briefings_notifications.sql',
    'supabase/migrations/20261122000002_v2_4_1_notifications_body_and_dedup.sql',
    'supabase/migrations/20261122000003_v2_4_1_distributed_locks_and_job_runs.sql',
    'supabase/migrations/20261122000004_v2_4_1_resend_deliveries_and_outbox.sql',
    'supabase/migrations/20261123000001_v2_4_2_webhook_idempotency_and_revision_dedup.sql',
    'supabase/migrations/20261128000001_v2_5_1_outbox_hardening.sql',
    // Executa V2.5.1 duas vezes para comprovar idempotência estrita
    'supabase/migrations/20261128000001_v2_5_1_outbox_hardening.sql',
    'supabase/migrations/20261129000001_v2_5_1_outbox_editorial_protection.sql',
    // Executa hardening editorial duas vezes para comprovar idempotência estrita
    'supabase/migrations/20261129000001_v2_5_1_outbox_editorial_protection.sql',
  ];

  for (const mf of migrationFiles) {
    const sql = fs.readFileSync(path.resolve(mf), 'utf8');
    await db.exec(sql);
  }

  return db;
}

async function main() {
  console.log('\n==============================================================================');
  console.log('🛡️  FATOSBR V2.5.1 — SPRINT 01: NOTIFICATION OUTBOX WORKER HARDENING');
  console.log('==============================================================================\n');

  const savedCron = process.env.CRON_SECRET;
  const savedAdmin = process.env.ADMIN_SECRET;
  const savedTestMode = process.env.FATOSBR_TEST_MODE;
  process.env.CRON_SECRET = 'cron_v251_test_secret';
  process.env.ADMIN_SECRET = 'admin_v251_test_secret';
  process.env.FATOSBR_TEST_MODE = 'true';

  const db = await setupIsolatedDatabase();
  const sbAdapter = createPgSupabaseAdapter(db);

  const USER_ACTIVE = '11111111-1111-4111-8111-111111111111';
  const USER_ADMIN = '22222222-2222-4222-8222-222222222222';
  const USER_SUSPENDED = '33333333-3333-4333-8333-333333333333';
  const USER_EXPIRED = '44444444-4444-4444-8444-444444444444';
  const USER_OPT_OUT = '55555555-5555-4555-8555-555555555555';

  try {
    // -------------------------------------------------------------------------
    // 1. Segurança SQL / DCL de menor privilégio
    // -------------------------------------------------------------------------
    console.log('📋 1. Segurança SQL, Idempotência da Migração V2.5.1 & Menor Privilégio');

    let anonBlocked = false;
    let authBlocked = false;
    try {
      await db.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE anon');
        await tx.query('SELECT public.claim_notification_outbox_batch(5)');
      });
    } catch (err: any) {
      anonBlocked = String(err?.code || '') === '42501' || /permission denied/i.test(String(err?.message));
    }

    try {
      await db.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE authenticated');
        await tx.query('SELECT public.requeue_notification_outbox_items(NULL, TRUE, TRUE, 10, FALSE, TRUE)');
      });
    } catch (err: any) {
      authBlocked = String(err?.code || '') === '42501' || /permission denied/i.test(String(err?.message));
    }

    let anonEditorialBlocked = false;
    let authEditorialBlocked = false;
    try {
      await db.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE anon');
        await tx.query(`SELECT public.is_outbox_item_editorial_protected('{}'::jsonb, 'NEWS_HIGH_RELEVANCE', 'e1', NOW(), 72)`);
      });
    } catch (err: any) {
      anonEditorialBlocked = String(err?.code || '') === '42501' || /permission denied/i.test(String(err?.message));
    }

    try {
      await db.transaction(async (tx) => {
        await tx.exec('SET LOCAL ROLE authenticated');
        await tx.query(`SELECT public.discard_obsolete_notification_outbox(72, TRUE, 'TEST', NULL, 10, FALSE)`);
      });
    } catch (err: any) {
      authEditorialBlocked = String(err?.code || '') === '42501' || /permission denied/i.test(String(err?.message));
    }

    const colCheck = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM information_schema.columns
        WHERE table_schema = 'internal'
          AND table_name = 'notification_outbox'
          AND column_name IN ('discarded_at', 'discard_reason', 'stale_recovery_count', 'execution_meta', 'last_run_id')`
    );

    assert(
      anonBlocked &&
        authBlocked &&
        anonEditorialBlocked &&
        authEditorialBlocked &&
        colCheck.rows[0].cnt === 5,
      'Migrações V2.5.1 aplicadas 2x de forma idempotente, com colunas de auditoria e bloqueio para anon/authenticated (incluindo proteção editorial)',
      JSON.stringify({ anonBlocked, authBlocked, anonEditorialBlocked, authEditorialBlocked, cols: colCheck.rows[0].cnt })
    );

    // -------------------------------------------------------------------------
    // 2. Seed realista de usuários, políticas de acesso e backlog de 100 itens
    // -------------------------------------------------------------------------
    console.log('\n📋 2. Seed de Políticas de Acesso + Backlog Histórico de 100 Itens');

    const futureIso = new Date(Date.now() + 20 * 24 * 3600_000).toISOString();
    const pastIso = new Date(Date.now() - 10 * 24 * 3600_000).toISOString();

    for (const uid of [USER_ACTIVE, USER_ADMIN, USER_SUSPENDED, USER_EXPIRED, USER_OPT_OUT]) {
      await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [uid, `${uid}@fatosbr.local`]);
      await db.query(
        `INSERT INTO public.profiles (id, user_id, name, status, is_active) VALUES ($1, $1, 'User', 'ACTIVE', true)`,
        [uid]
      );
      await db.query(
        `INSERT INTO public.user_preferences (id, email_breaking_alerts) VALUES ($1, true)`,
        [uid]
      );
      await db.query(
        `INSERT INTO public.user_entity_follows (user_id, entity_id) VALUES ($1, 'ent-petro')`,
        [uid]
      );
    }

    // Políticas distintas por usuário:
    await db.query(`INSERT INTO internal.user_roles (user_id, role) VALUES ($1, 'admin')`, [USER_ADMIN]);
    await db.query(
      `INSERT INTO public.subscriptions (user_id, plan, status, current_period_end) VALUES ($1, 'PRO', 'ACTIVE', $2)`,
      [USER_ACTIVE, futureIso]
    );
    await db.query(
      `INSERT INTO public.subscriptions (user_id, plan, status, current_period_end) VALUES ($1, 'PRO', 'ACTIVE', $2)`,
      [USER_SUSPENDED, futureIso]
    );
    await db.query(
      `INSERT INTO public.subscriptions (user_id, plan, status, trial_ends_at) VALUES ($1, 'TRIAL', 'TRIAL_EXPIRED', $2)`,
      [USER_EXPIRED, pastIso]
    );
    await db.query(
      `INSERT INTO public.subscriptions (user_id, plan, status, current_period_end) VALUES ($1, 'PRO', 'ACTIVE', $2)`,
      [USER_OPT_OUT, futureIso]
    );

    await db.query(
      `INSERT INTO public.user_settings (user_id, is_suspended, account_controls, notification_settings) VALUES
        ($1, false, '{}'::jsonb, '{"urgentEvents":true,"entityUpdates":true,"onlyHighRelevance":false}'::jsonb),
        ($2, false, '{}'::jsonb, '{"urgentEvents":true,"entityUpdates":true,"onlyHighRelevance":false}'::jsonb),
        ($3, true,  '{"suspended":true}'::jsonb, '{"urgentEvents":true,"entityUpdates":true,"onlyHighRelevance":false}'::jsonb),
        ($4, false, '{}'::jsonb, '{"urgentEvents":true,"entityUpdates":true,"onlyHighRelevance":false}'::jsonb),
        ($5, false, '{}'::jsonb, '{"urgentEvents":false,"entityUpdates":true,"onlyHighRelevance":false}'::jsonb)`,
      [USER_ACTIVE, USER_ADMIN, USER_SUSPENDED, USER_EXPIRED, USER_OPT_OUT]
    );

    // Simula backlog realista de 100 itens (90 obsoletos > 96h + 9 frescos + 1 payload inválido)
    for (let i = 1; i <= 90; i++) {
      const staleAt = new Date(Date.now() - 100 * 3600_000 + i * 1000).toISOString();
      await db.query(
        `INSERT INTO internal.notification_outbox
          (dedup_key, event_id, event_type, payload, status, created_at, updated_at, next_retry_at)
         VALUES ($1, $2, 'NEWS_HIGH_RELEVANCE', $3::jsonb, 'PENDING', $4::timestamptz, $4::timestamptz, $4::timestamptz)`,
        [
          `event:old-${i}`,
          `old-${i}`,
          JSON.stringify({ eventId: `old-${i}`, title: `Evento antigo ${i}`, relevanceScore: 90, entityIds: ['ent-petro'] }),
          staleAt,
        ]
      );
    }
    for (let i = 1; i <= 9; i++) {
      await enqueueNotificationOutbox(
        {
          eventId: `fresh-${i}`,
          title: `Petrobras evento recente ${i}`,
          relevanceScore: 92,
          entityIds: ['ent-petro'],
        },
        { queryFn: (sql, params) => db.query(sql, params) }
      );
    }
    await db.query(
      `INSERT INTO internal.notification_outbox
        (dedup_key, event_id, event_type, payload, status, created_at, next_retry_at)
       VALUES ('event:corrupted-1', 'corrupted-1', 'NEWS_HIGH_RELEVANCE', '{"eventId":"corrupted-1","title":""}'::jsonb, 'PENDING', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '1 hour')`
    );

    setNotificationEngineTestDeps({
      isPostgresConfigured: () => true,
      executeSql: (sql, params) => db.query(sql, params),
      getServerSupabase: () => sbAdapter as any,
    });
    setDistributedLockTestDeps({
      isPostgresConfigured: () => true,
      executeSql: (sql, params) => db.query(sql, params),
      getServerSupabase: () => sbAdapter as any,
    });
    setNotificationOutboxTestDeps({
      isPostgresConfigured: () => true,
      executeSql: (sql, params) => db.query(sql, params),
      getServerSupabase: () => sbAdapter as any,
      dispatchFn: notificationEngine.dispatchSegmentedNotificationsForEvent.bind(notificationEngine),
    });

    const initialStats = await getNotificationOutboxStats();
    assert(initialStats.pending === 100, `Backlog inicial exato com 100 itens PENDING (got ${initialStats.pending})`);

    // -------------------------------------------------------------------------
    // 3. Dry-Run Preview & Zero Mutação
    // -------------------------------------------------------------------------
    console.log('\n📋 3. Dry-Run & Preview de Audiência (Zero Mutação)');

    // Preview focado nos 10 itens mais antigos (obsoletos)
    const previewObsoleteRes = createMockRes();
    await processOutboxHandler(
      {
        method: 'GET',
        url: '/api/notifications/process-outbox?mode=preview&limit=10&maxAgeHours=72',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
      },
      previewObsoleteRes
    );
    const previewObsJson = previewObsoleteRes.json();

    // Verifica que nada foi mutado na outbox, public.notifications nem public.subscriptions e que dry_run=true foi diferenciado no histórico
    const statsAfterPreview = await getNotificationOutboxStats();
    const notifsAfterPreview = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.notifications`);
    const subsAfterPreview = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.subscriptions`);
    const dryRunLogs = await db.query<{ dry_run: boolean; mode: string }>(
      `SELECT dry_run, mode FROM internal.outbox_job_runs WHERE run_id = $1`,
      [previewObsJson?.runLog?.runId || '']
    );
    assert(
      previewObsoleteRes.statusCode === 200 &&
        previewObsJson?.dryRun === true &&
        previewObsJson?.claimed === 10 &&
        previewObsJson?.discarded === 10 &&
        statsAfterPreview.pending === 100 &&
        statsAfterPreview.discarded === 0 &&
        notifsAfterPreview.rows[0].cnt === 0 &&
        subsAfterPreview.rows[0].cnt === 4 &&
        dryRunLogs.rows[0]?.dry_run === true &&
        dryRunLogs.rows[0]?.mode === 'preview',
      'Dry-run identifica 10 itens obsoletos sem mutar outbox/notificações/assinaturas e registra telemetria marcada com dry_run=true',
      JSON.stringify({
        previewObsJson,
        statsAfterPreview,
        notifCnt: notifsAfterPreview.rows[0].cnt,
        subsCnt: subsAfterPreview.rows[0].cnt,
        dryRunLog: dryRunLogs.rows[0],
      })
    );

    // -------------------------------------------------------------------------
    // 4. Arquivamento Seguro de Obsoletos (DISCARDED) & Guarda Admin
    // -------------------------------------------------------------------------
    console.log('\n📋 4. Arquivamento Seguro de Backlog Obsoleto (Sem DELETE & Com Guarda Admin)');

    const cronDiscardBlocked = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
        body: { mode: 'discard_obsolete', dryRun: false, maxAgeHours: 72 },
      },
      cronDiscardBlocked
    );

    const adminDiscardDry = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer admin_v251_test_secret' },
        body: { mode: 'discard_obsolete', dryRun: true, maxAgeHours: 72 },
      },
      adminDiscardDry
    );

    const adminDiscardApply = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer admin_v251_test_secret' },
        body: { mode: 'discard_obsolete', dryRun: false, maxAgeHours: 72 },
      },
      adminDiscardApply
    );

    const statsAfterDiscard = await getNotificationOutboxStats();
    const totalRowsPreserved = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM internal.notification_outbox`);

    assert(
      cronDiscardBlocked.statusCode === 403 &&
        adminDiscardDry.statusCode === 200 &&
        adminDiscardDry.json()?.discardResult?.matchedCount === 90 &&
        adminDiscardDry.json()?.discardResult?.discardedCount === 0 &&
        adminDiscardApply.statusCode === 200 &&
        adminDiscardApply.json()?.discardResult?.discardedCount === 90 &&
        statsAfterDiscard.discarded === 90 &&
        statsAfterDiscard.pending === 10 &&
        totalRowsPreserved.rows[0].cnt === 100,
      'Descarte mutante exige admin (403 p/ cron), arquiva 90 obsoletos para DISCARDED e preserva 100% dos registros',
      JSON.stringify({ cronCode: cronDiscardBlocked.statusCode, statsAfterDiscard, total: totalRowsPreserved.rows[0].cnt })
    );

    // -------------------------------------------------------------------------
    // 5. Dry-Run em Itens Frescos (Políticas de Acesso + Anti-Flood)
    // -------------------------------------------------------------------------
    console.log('\n📋 5. Dry-Run em Itens Frescos: Políticas de Acesso & Anti-Flood');

    const previewFreshRes = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
        body: { mode: 'preview', limit: 10, maxPerUserPerWindow: 2, floodWindowMinutes: 60 },
      },
      previewFreshRes
    );
    const previewFreshJson = previewFreshRes.json();
    const notifsStillZero = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.notifications`);

    assert(
      previewFreshRes.statusCode === 200 &&
        previewFreshJson?.dryRun === true &&
        previewFreshJson?.deadLettered === 1 &&
        previewFreshJson?.notificationsCreated === 4 && // 2 usuários elegíveis (ACTIVE + ADMIN) * cap 2 = 4!
        previewFreshJson?.accessBlockedSkipped >= 18 && // USER_SUSPENDED + USER_EXPIRED em 9 eventos = 18
        previewFreshJson?.floodCappedSkipped >= 14 && // 7 eventos excedentes * 2 usuários elegíveis = 14
        notifsStillZero.rows[0].cnt === 0,
      'Preview simula corretamente acesso bloqueado, opt-out, anti-flood (cap=2) e payload inválido sem escrever no banco',
      JSON.stringify({
        deadLettered: previewFreshJson?.deadLettered,
        created: previewFreshJson?.notificationsCreated,
        blocked: previewFreshJson?.accessBlockedSkipped,
        flood: previewFreshJson?.floodCappedSkipped,
        notifs: notifsStillZero.rows[0].cnt,
      })
    );

    // -------------------------------------------------------------------------
    // 6. Processamento Real em Lotes Pequenos + Anti-Flood + Políticas de Acesso
    // -------------------------------------------------------------------------
    console.log('\n📋 6. Processamento Real Controlado (Acesso, Anti-Flood & Payload Inválido -> DEAD_LETTER)');

    const processRes = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
        body: { limit: 5, maxBatches: 2, maxPerUserPerWindow: 2, floodWindowMinutes: 60 },
      },
      processRes
    );
    const procJson = processRes.json();

    const perUserNotifs = await db.query<{ user_id: string; cnt: number }>(
      `SELECT user_id::text, COUNT(*)::int AS cnt FROM public.notifications GROUP BY user_id`
    );
    const countMap = new Map(perUserNotifs.rows.map((r) => [r.user_id, r.cnt]));
    const corruptedRow = await db.query<any>(
      `SELECT status, attempts, last_error FROM internal.notification_outbox WHERE event_id = 'corrupted-1'`
    );

    assert(
      processRes.statusCode === 200 &&
        procJson?.claimed === 10 &&
        procJson?.deadLettered === 1 &&
        procJson?.completed === 9 &&
        countMap.get(USER_ACTIVE) === 2 &&
        countMap.get(USER_ADMIN) === 2 &&
        !countMap.has(USER_SUSPENDED) &&
        !countMap.has(USER_EXPIRED) &&
        !countMap.has(USER_OPT_OUT) &&
        corruptedRow.rows[0]?.status === 'DEAD_LETTER' &&
        corruptedRow.rows[0]?.attempts === 1,
      'Processamento respeita anti-flood (máx 2/usuário), bloqueia suspenso/expirado/opt-out, libera admin e move payload inválido para DEAD_LETTER',
      JSON.stringify({ procJson, counts: Object.fromEntries(countMap), corrupted: corruptedRow.rows[0] })
    );

    // -------------------------------------------------------------------------
    // 7. Recuperação de PROCESSING Expirado (Sem Loop Infinito)
    // -------------------------------------------------------------------------
    console.log('\n📋 7. Recuperação de PROCESSING Expirado (Incrementa Attempts -> DEAD_LETTER)');

    await db.query(
      `INSERT INTO internal.notification_outbox
        (dedup_key, event_id, event_type, payload, status, attempts, max_attempts, locked_until, next_retry_at)
       VALUES
        ('event:stale-crash', 'stale-crash', 'NEWS_HIGH_RELEVANCE', '{"eventId":"stale-crash","title":"Worker Crash Test","relevanceScore":90}'::jsonb,
         'PROCESSING', 1, 3, NOW() - INTERVAL '10 minutes', NOW() - INTERVAL '10 minutes')`
    );

    const claim1 = await db.query<any>(`SELECT public.claim_notification_outbox_batch(5) AS items`);
    const claimedItem = claim1.rows[0]?.items?.[0];
    // Simula segundo crash do worker expirando o lock novamente
    await db.query(
      `UPDATE internal.notification_outbox SET locked_until = NOW() - INTERVAL '10 minutes' WHERE event_id = 'stale-crash'`
    );
    const claim2 = await db.query<any>(`SELECT public.claim_notification_outbox_batch(5) AS items`);
    const staleFinalRow = await db.query<any>(
      `SELECT status, attempts, stale_recovery_count, locked_until FROM internal.notification_outbox WHERE event_id = 'stale-crash'`
    );

    assert(
      claimedItem?.event_id === 'stale-crash' &&
        Number(claimedItem?.attempts) === 2 &&
        Number(claimedItem?.stale_recovery_count) === 1 &&
        Array.isArray(claim2.rows[0]?.items) &&
        claim2.rows[0].items.length === 0 &&
        staleFinalRow.rows[0]?.status === 'DEAD_LETTER' &&
        staleFinalRow.rows[0]?.attempts === 3 &&
        staleFinalRow.rows[0]?.stale_recovery_count === 2 &&
        staleFinalRow.rows[0]?.locked_until === null,
      'PROCESSING expirado incrementa attempts + stale_recovery_count e vai para DEAD_LETTER ao atingir max_attempts',
      JSON.stringify({ claimedItem, claim2: claim2.rows[0], staleFinal: staleFinalRow.rows[0] })
    );

    // -------------------------------------------------------------------------
    // 8. Falha Parcial + Retry Idempotente (Sem Duplicar Usuário que Já Recebeu)
    // -------------------------------------------------------------------------
    console.log('\n📋 8. Falha Parcial & Retry Idempotente');

    await enqueueNotificationOutbox(
      {
        eventId: 'evt-partial-v251',
        title: 'Evento falha parcial multiusuário',
        relevanceScore: 95,
        entityIds: ['ent-petro'],
      },
      { queryFn: (sql, params) => db.query(sql, params) }
    );

    let failSecondUserOnce = true;
    const origCreateNotif = notificationEngine.createNotification.bind(notificationEngine);
    notificationEngine.createNotification = async (params) => {
      if (params.eventId === 'evt-partial-v251' && params.userId === USER_ADMIN && failSecondUserOnce) {
        failSecondUserOnce = false;
        return { success: false, error: 'SIMULATED_TRANSIENT_USER_WRITE_ERROR' };
      }
      return origCreateNotif(params);
    };

    const partialTry1 = await processNotificationOutboxBatch({
      limit: 5,
      maxPerUserPerWindow: 20,
      runId: 'run_partial_1',
    });
    const partialRow1 = await db.query<any>(
      `SELECT status, attempts, execution_meta FROM internal.notification_outbox WHERE event_id = 'evt-partial-v251'`
    );

    await db.query(
      `UPDATE internal.notification_outbox SET next_retry_at = NOW() - INTERVAL '1 second' WHERE event_id = 'evt-partial-v251'`
    );
    const partialTry2 = await processNotificationOutboxBatch({
      limit: 5,
      maxPerUserPerWindow: 20,
      runId: 'run_partial_2',
    });
    notificationEngine.createNotification = origCreateNotif;

    const partialRow2 = await db.query<any>(
      `SELECT status, dispatched_count, execution_meta FROM internal.notification_outbox WHERE event_id = 'evt-partial-v251'`
    );
    const partialNotifs = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.notifications WHERE event_id = 'evt-partial-v251'`
    );

    assert(
      partialTry1.retried === 1 &&
        partialTry1.partialFailuresCount === 1 &&
        partialRow1.rows[0]?.status === 'FAILED' &&
        partialRow1.rows[0]?.execution_meta?.partialFailure === true &&
        partialTry2.completed === 1 &&
        partialTry2.duplicatesSkipped === 1 &&
        partialTry2.notificationsCreated === 1 &&
        partialRow2.rows[0]?.status === 'COMPLETED' &&
        partialNotifs.rows[0].cnt === 2,
      'Falha parcial registra partialFailure em execution_meta, agenda retry e conclui usuário pendente sem duplicar o primeiro',
      JSON.stringify({ partialTry1, partialRow1: partialRow1.rows[0], partialTry2, partialRow2: partialRow2.rows[0], cnt: partialNotifs.rows[0].cnt })
    );

    // -------------------------------------------------------------------------
    // 9. Lock Concorrente (409), Lock Store Indisponível (503), Replay Admin & Ops
    // -------------------------------------------------------------------------
    console.log('\n📋 9. Lock (409/503), Replay Admin (403/200), Fallback Supabase RPC & Ops');

    const heldLock = await acquireDistributedLeaseLock({
      lockKey: 'fatosbr:notification-outbox:worker',
      ttlMs: 30_000,
    });
    const res409 = createMockRes();
    await processOutboxHandler(
      {
        method: 'GET',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
      },
      res409
    );
    await heldLock.release();

    setProcessOutboxTestDeps({
      acquireDistributedLeaseLock: async () => {
        const err: any = new Error('LOCK_STORE_DOWN');
        err.code = 'LOCK_STORE_UNAVAILABLE';
        err.statusCode = 503;
        throw err;
      },
    });
    const res503 = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
        body: { limit: 5 },
      },
      res503
    );
    setProcessOutboxTestDeps(null);

    // Replay exige admin (403 p/ cron; 200 p/ admin)
    const replayCronForbidden = createMockRes();
    await processOutboxHandler(
      {
        method: 'POST',
        url: '/api/notifications/process-outbox',
        headers: { authorization: 'Bearer cron_v251_test_secret' },
        body: { mode: 'replay', includeDeadLetter: true, dryRun: false },
      },
      replayCronForbidden
    );

    const replayAdminApply = createMockRes();
    await adminRouterHandler(
      {
        method: 'POST',
        url: '/api/admin/outbox-ops',
        headers: { authorization: 'Bearer admin_v251_test_secret' },
        body: { mode: 'replay', includeDeadLetter: true, includeFailed: false, limit: 1, dryRun: false },
      },
      replayAdminApply
    );

    // Ops snapshot via /api/admin/outbox-ops + getNotificationOutboxStats via Supabase RPC fallback
    const opsRes = createMockRes();
    await adminRouterHandler(
      {
        method: 'GET',
        url: '/api/admin/outbox-ops?mode=ops',
        headers: { authorization: 'Bearer admin_v251_test_secret' },
      },
      opsRes
    );
    const opsJson = opsRes.json();

    setNotificationOutboxTestDeps({
      isPostgresConfigured: () => false,
      getServerSupabase: () => sbAdapter as any,
    });
    const rpcOnlyStats = await getNotificationOutboxStats();
    const rpcOnlySnapshot = await getOutboxOpsSnapshot();

    assert(
      heldLock.acquired &&
        res409.statusCode === 409 &&
        res503.statusCode === 503 &&
        replayCronForbidden.statusCode === 403 &&
        replayAdminApply.statusCode === 200 &&
        replayAdminApply.json()?.replayResult?.requeuedCount === 1 &&
        opsRes.statusCode === 200 &&
        Array.isArray(opsJson?.snapshot?.recentRuns) &&
        opsJson.snapshot.recentRuns.length >= 4 &&
        rpcOnlyStats.discarded === 90 &&
        rpcOnlyStats.completed >= 10 &&
        rpcOnlySnapshot.recentRuns.length >= 4,
      'Lock 409/503 fail-closed, replay protegido p/ admin via /api/admin/outbox-ops, histórico outbox_job_runs e RPC Supabase fallback validados',
      JSON.stringify({
        c409: res409.statusCode,
        c503: res503.statusCode,
        c403: replayCronForbidden.statusCode,
        replay: replayAdminApply.json()?.replayResult,
        runs: opsJson?.snapshot?.recentRuns?.length,
        rpcOnlyStats,
      })
    );

    // -------------------------------------------------------------------------
    // 10. Rollback V2.5.1 Não Destrutivo em PGlite
    // -------------------------------------------------------------------------
    console.log('\n📋 10. Validação do Rollback V2.5.1 (Preservação Integral dos Registros)');

    const rollbackEditorialSql = fs.readFileSync(
      path.resolve('supabase/rollbacks/20261129000001_rollback_v2_5_1_outbox_editorial_protection.sql'),
      'utf8'
    );
    await db.exec(rollbackEditorialSql);
    const rowsAfterEditorialRollback = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM internal.notification_outbox`
    );

    const rollbackSql = fs.readFileSync(
      path.resolve('supabase/rollbacks/20261128000001_rollback_v2_5_1_outbox_hardening.sql'),
      'utf8'
    );
    await db.exec(rollbackSql);

    const rowsAfterRollback = await db.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM internal.notification_outbox`);
    const v241ClaimTest = await db.query<any>(`SELECT public.claim_notification_outbox_batch(2) AS items`);
    const jobRunsTableExists = await db.query<{ exists_flag: boolean }>(
      `SELECT to_regclass('internal.outbox_job_runs') IS NOT NULL AS exists_flag`
    );

    assert(
      rowsAfterEditorialRollback.rows[0].cnt === 102 &&
        rowsAfterRollback.rows[0].cnt === 102 &&
        Array.isArray(v241ClaimTest.rows[0]?.items) &&
        jobRunsTableExists.rows[0].exists_flag === false,
      'Rollbacks V2.5.1 (editorial + hardening) revertem objetos aditivos preservando 100% dos 102 registros e restaurando RPCs V2.4.1',
      JSON.stringify({
        rowsEd: rowsAfterEditorialRollback.rows[0].cnt,
        rows: rowsAfterRollback.rows[0].cnt,
        jobRunsExists: jobRunsTableExists.rows[0].exists_flag,
      })
    );

    // -------------------------------------------------------------------------
    // 11. Modo Supabase REST-Only (!DATABASE_URL): Hidratação de Payload & Trial Expirado sem Row
    // -------------------------------------------------------------------------
    console.log('\n📋 11. Modo Supabase REST-Only (!isPostgresConfigured): Hidratação & Bloqueio de Trial Sem Linha');

    const USER_REST_PRO = 'aaaa1111-1111-4111-8111-111111111111';
    const USER_REST_TRIAL_NO_SUB = 'bbbb2222-2222-4222-8222-222222222222';
    const recentIso = new Date(Date.now() - 2 * 3600_000).toISOString();
    const expiredCreatedAt = new Date(Date.now() - 15 * 24 * 3600_000).toISOString();

    const restTables: Record<string, any[]> = {
      events: [
        {
          id: 'evt-rest-hydrated',
          title: 'Hidratação Supabase REST Validada',
          summary: 'Resumo simulado para fallback REST.',
          relevance_score: 91,
          status: 'ACTIVE',
          revision: 1,
          published_at: recentIso,
          created_at: recentIso,
        },
      ],
      event_entities: [{ event_id: 'evt-rest-hydrated', entity_id: 'ent-vale' }],
      event_topics: [],
      event_articles: [{ event_id: 'evt-rest-hydrated', article_id: 'art-1' }],
      articles: [{ id: 'art-1', source_id: 'src-valor' }],
      user_entity_follows: [
        { user_id: USER_REST_PRO, entity_id: 'ent-vale' },
        { user_id: USER_REST_TRIAL_NO_SUB, entity_id: 'ent-vale' },
      ],
      user_topic_follows: [],
      user_source_follows: [],
      user_preferences: [
        { id: USER_REST_PRO, email_breaking_alerts: true },
        { id: USER_REST_TRIAL_NO_SUB, email_breaking_alerts: true },
      ],
      user_settings: [
        { user_id: USER_REST_PRO, is_suspended: false, account_controls: {}, notification_settings: { urgentEvents: true, entityUpdates: true } },
        { user_id: USER_REST_TRIAL_NO_SUB, is_suspended: false, account_controls: {}, notification_settings: { urgentEvents: true, entityUpdates: true } },
      ],
      profiles: [
        { id: USER_REST_PRO, user_id: USER_REST_PRO, status: 'ACTIVE', is_active: true, created_at: expiredCreatedAt },
        { id: USER_REST_TRIAL_NO_SUB, user_id: USER_REST_TRIAL_NO_SUB, status: 'ACTIVE', is_active: true, created_at: expiredCreatedAt },
      ],
      subscriptions: [
        // Apenas USER_REST_PRO tem linha; USER_REST_TRIAL_NO_SUB tem 0 linhas e created_at > 7 dias (deve ser bloqueado!)
        { user_id: USER_REST_PRO, plan: 'PRO', status: 'ACTIVE', current_period_end: futureIso },
      ],
      notifications: [],
    };

    const restMockSupabase: any = {
      schema: () => ({
        from: () => ({
          select: () => ({
            in: () => ({
              order: () => ({
                limit: async () => ({ data: null, error: { code: 'PGRST106', message: 'Invalid schema: internal' } }),
              }),
            }),
          }),
        }),
      }),
      from(table: string) {
        const rows = restTables[table] || [];
        const filters: Array<(r: any) => boolean> = [];
        let limitVal: number | undefined;
        let singleMode: 'single' | 'maybeSingle' | undefined;
        const exec = async () => {
          let filtered = rows.filter((r) => filters.every((f) => f(r)));
          if (typeof limitVal === 'number') filtered = filtered.slice(0, limitVal);
          if (singleMode === 'maybeSingle') return { data: filtered[0] ?? null, error: null };
          if (singleMode === 'single') return { data: filtered[0] ?? null, error: filtered.length === 1 ? null : { message: 'not single' } };
          return { data: filtered, error: null };
        };
        const q: any = {
          select() { return q; },
          eq(c: string, v: any) { filters.push((r) => String(r?.[c]) === String(v)); return q; },
          gte(c: string, v: any) { filters.push((r) => String(r?.[c] || '') >= String(v)); return q; },
          in(c: string, vals: any[]) {
            const set = new Set((vals || []).map(String));
            filters.push((r) => set.has(String(r?.[c])));
            return q;
          },
          contains() { return q; },
          order() { return q; },
          limit(n: number) { limitVal = n; return q; },
          single() { singleMode = 'single'; return exec(); },
          maybeSingle() { singleMode = 'maybeSingle'; return exec(); },
          then(resFn: any, rejFn: any) { return exec().then(resFn, rejFn); },
        };
        return q;
      },
      async rpc(fnName: string, args: any = {}) {
        if (fnName === 'get_outbox_ops_metrics') {
          return {
            data: {
              summary: { pending: 1, processing: 0, failed: 0, deadLetter: 0, completed: 0, discarded: 0 },
              recentRuns: [],
              attentionItems: [
                {
                  id: 'outbox-rest-1',
                  eventId: 'evt-rest-hydrated',
                  eventType: 'NEWS_HIGH_RELEVANCE',
                  status: 'PENDING',
                  attempts: 0,
                  maxAttempts: 5,
                  nextRetryAt: new Date(Date.now() - 1000).toISOString(),
                  createdAt: recentIso,
                },
              ],
            },
            error: null,
          };
        }
        if (fnName === 'check_and_increment_rate_limit') {
          return {
            data: { allowed: true, current: 1, limit: args?.p_max_requests || 20, retry_after: 0, remaining: 19 },
            error: null,
          };
        }
        return { data: null, error: { code: '42883', message: 'function does not exist' } };
      },
    };

    setNotificationEngineTestDeps({
      isPostgresConfigured: () => false,
      getServerSupabase: () => restMockSupabase,
    });
    setNotificationOutboxTestDeps({
      isPostgresConfigured: () => false,
      getServerSupabase: () => restMockSupabase,
      dispatchFn: notificationEngine.dispatchSegmentedNotificationsForEvent.bind(notificationEngine),
    });

    const restPreview = await previewNotificationOutboxBatch({ limit: 5, maxAgeHours: 72 });
    const restItem = restPreview.previewItems?.[0];

    assert(
      restPreview.claimed === 1 &&
        restPreview.deadLettered === 0 &&
        restItem?.predictedOutcome === 'PROCESS' &&
        restItem?.targetedUsers === 2 &&
        restItem?.estimatedDeliveries === 1 &&
        restItem?.estimatedBlockedByAccess === 1,
      'Modo REST (!DATABASE_URL) hidrata payload via public.events e bloqueia usuário trial expirado sem linha em subscriptions',
      JSON.stringify({ restPreview })
    );

    // -------------------------------------------------------------------------
    // 12. Rate Limiting (429 / 503 / RPC), Auth (401 vs 403) & Method Guard (405)
    // -------------------------------------------------------------------------
    console.log('\n📋 12. Rate Limiter, Separação 403/401, Method Guard 405 & Fallback RPC');

    let rlCalls = 0;
    setTestRateLimiterStore({
      async checkAndIncrement() {
        rlCalls++;
        if (rlCalls > 1) {
          return { allowed: false, current: 21, limit: 20, retry_after: 45, remaining: 0 };
        }
        return { allowed: true, current: 1, limit: 20, retry_after: 0, remaining: 19 };
      },
    });
    setProcessOutboxTestDeps({
      verifySupabaseAdminSession: async (req: any) => {
        const auth = String(req?.headers?.authorization || '');
        if (auth === 'Bearer non_admin_jwt') {
          return { authorized: false, statusCode: 403, reason: 'NOT_ADMIN', userId: 'usr-regular' };
        }
        return { authorized: false, statusCode: 401, reason: 'INVALID_SESSION' };
      },
    });

    const nonAdmin403Res = createMockRes();
    await processOutboxHandler(
      { method: 'GET', url: '/api/notifications/process-outbox?mode=ops', headers: { authorization: 'Bearer non_admin_jwt' } },
      nonAdmin403Res
    );

    const rateLimited429Res = createMockRes();
    await processOutboxHandler(
      { method: 'GET', url: '/api/notifications/process-outbox?mode=ops', headers: { authorization: 'Bearer non_admin_jwt' } },
      rateLimited429Res
    );
    setTestRateLimiterStore(null);

    const getReplay405Res = createMockRes();
    await processOutboxHandler(
      { method: 'GET', url: '/api/notifications/process-outbox?mode=replay&dryRun=false', headers: { authorization: 'Bearer admin_v251_test_secret' } },
      getReplay405Res
    );

    const getDiscardMutate405Res = createMockRes();
    await processOutboxHandler(
      { method: 'GET', url: '/api/notifications/process-outbox?mode=discard_obsolete&dryRun=false', headers: { authorization: 'Bearer admin_v251_test_secret' } },
      getDiscardMutate405Res
    );

    setProcessOutboxTestDeps({
      enforceRateLimit: async (_req: any, res: any) => {
        res.statusCode = 503;
        res.end(JSON.stringify({ code: 'RATE_LIMIT_STORE_UNAVAILABLE' }));
        return false;
      },
    });
    const rateStore503Res = createMockRes();
    await processOutboxHandler(
      { method: 'GET', url: '/api/notifications/process-outbox?mode=ops', headers: { authorization: 'Bearer admin_v251_test_secret' } },
      rateStore503Res
    );
    setProcessOutboxTestDeps({
      verifySupabaseAdminSession: async (req: any) => {
        const auth = String(req?.headers?.authorization || '');
        if (auth === 'Bearer non_admin_jwt') {
          return { authorized: false, statusCode: 403, reason: 'NOT_ADMIN', userId: 'usr-regular' };
        }
        return { authorized: false, statusCode: 401, reason: 'INVALID_SESSION' };
      },
    });
    const invalidToken401AdminRouterRes = createMockRes();
    await adminRouterHandler(
      { method: 'GET', url: '/api/admin/outbox-ops?mode=ops', headers: { authorization: 'Bearer invalid_token_xyz' } },
      invalidToken401AdminRouterRes
    );
    const nonAdmin403AdminRouterRes = createMockRes();
    await adminRouterHandler(
      { method: 'GET', url: '/api/admin/outbox-ops?mode=ops', headers: { authorization: 'Bearer non_admin_jwt' } },
      nonAdmin403AdminRouterRes
    );
    setProcessOutboxTestDeps(null);

    assert(
      nonAdmin403Res.statusCode === 403 &&
        invalidToken401AdminRouterRes.statusCode === 401 &&
        nonAdmin403AdminRouterRes.statusCode === 403 &&
        rateLimited429Res.statusCode === 429 &&
        Number(rateLimited429Res.headers['Retry-After']) >= 1 &&
        getReplay405Res.statusCode === 405 &&
        getDiscardMutate405Res.statusCode === 405 &&
        rateStore503Res.statusCode === 503,
      'JWT comum retorna 403 e token inválido retorna 401 (incluindo /api/admin/outbox-ops), Rate Limit retorna 429/503 fail-closed e GET mutante retorna 405',
      JSON.stringify({
        c403: nonAdmin403Res.statusCode,
        adminRouter401: invalidToken401AdminRouterRes.statusCode,
        adminRouter403: nonAdmin403AdminRouterRes.statusCode,
        c429: rateLimited429Res.statusCode,
        retryAfter: rateLimited429Res.headers['Retry-After'],
        replayGet: getReplay405Res.statusCode,
        discardGet: getDiscardMutate405Res.statusCode,
        c503: rateStore503Res.statusCode,
      })
    );

    // -------------------------------------------------------------------------
    // 13. Concorrência de Workers (Lock 409) & Idempotência Multi-Execução
    // -------------------------------------------------------------------------
    console.log('\n📋 13. Concorrência Entre Workers (Lock 409) & Idempotência Multi-Execução');

    const dbConcurrent = await setupIsolatedDatabase();
    try {
      const sbConc = createPgSupabaseAdapter(dbConcurrent);
      await dbConcurrent.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'conc@fatosbr.local')`, [USER_ACTIVE]);
      await dbConcurrent.query(
        `INSERT INTO public.profiles (id, user_id, name, status, is_active) VALUES ($1, $1, 'Conc', 'ACTIVE', true)`,
        [USER_ACTIVE]
      );
      await dbConcurrent.query(`INSERT INTO public.user_preferences (id, email_breaking_alerts) VALUES ($1, true)`, [USER_ACTIVE]);
      await dbConcurrent.query(`INSERT INTO public.user_entity_follows (user_id, entity_id) VALUES ($1, 'ent-conc')`, [USER_ACTIVE]);
      await dbConcurrent.query(
        `INSERT INTO public.subscriptions (user_id, plan, status, current_period_end) VALUES ($1, 'PRO', 'ACTIVE', $2)`,
        [USER_ACTIVE, futureIso]
      );
      await dbConcurrent.query(
        `INSERT INTO public.user_settings (user_id, is_suspended, account_controls, notification_settings) VALUES ($1, false, '{}'::jsonb, '{"urgentEvents":true,"entityUpdates":true}'::jsonb)`,
        [USER_ACTIVE]
      );
      await enqueueNotificationOutbox(
        {
          eventId: 'evt-conc-1',
          title: 'Evento Concorrência Idempotente',
          relevanceScore: 95,
          entityIds: ['ent-conc'],
        },
        { queryFn: (sql, params) => dbConcurrent.query(sql, params) }
      );

      setNotificationEngineTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbConcurrent.query(sql, params),
        getServerSupabase: () => sbConc as any,
      });
      setDistributedLockTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbConcurrent.query(sql, params),
        getServerSupabase: () => sbConc as any,
      });
      setNotificationOutboxTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbConcurrent.query(sql, params),
        getServerSupabase: () => sbConc as any,
        dispatchFn: async (input, opts) => {
          // Simula atraso pequeno no worker 1 enquanto worker 2 tenta adquirir lock
          await new Promise((r) => setTimeout(r, 40));
          return notificationEngine.dispatchSegmentedNotificationsForEvent(input, opts);
        },
      });

      const worker1Res = createMockRes();
      const worker2Res = createMockRes();
      await Promise.all([
        processOutboxHandler(
          { method: 'POST', url: '/api/notifications/process-outbox', headers: { authorization: 'Bearer cron_v251_test_secret' }, body: { limit: 5 } },
          worker1Res
        ),
        (async () => {
          await new Promise((r) => setTimeout(r, 10));
          return processOutboxHandler(
            { method: 'POST', url: '/api/notifications/process-outbox', headers: { authorization: 'Bearer cron_v251_test_secret' }, body: { limit: 5 } },
            worker2Res
          );
        })(),
      ]);

      // Segunda execução sequencial após conclusão não deve duplicar notificações
      const worker3Res = createMockRes();
      await processOutboxHandler(
        { method: 'POST', url: '/api/notifications/process-outbox', headers: { authorization: 'Bearer cron_v251_test_secret' }, body: { limit: 5 } },
        worker3Res
      );

      const concNotifs = await dbConcurrent.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.notifications`);
      const statuses = [worker1Res.statusCode, worker2Res.statusCode].sort();

      assert(
        statuses[0] === 200 &&
          statuses[1] === 409 &&
          worker3Res.statusCode === 200 &&
          worker3Res.json()?.notificationsCreated === 0 &&
          worker1Res.json()?.runRecorded === true &&
          concNotifs.rows[0].cnt === 1,
        'Concorrência garante 1 vencedor (200) + 1 bloqueado (409), runRecorded=true e zero notificações duplicadas em reexecução',
        JSON.stringify({ statuses, w1: worker1Res.json()?.runRecorded, w3Created: worker3Res.json()?.notificationsCreated, concNotifs: concNotifs.rows[0].cnt })
      );
    } finally {
      await dbConcurrent.close();
    }

    // -------------------------------------------------------------------------
    // 14. Propagação de Erro RPC Silencioso (completeOutboxItemCompat / recordOutboxJobRun)
    // -------------------------------------------------------------------------
    console.log('\n📋 14. Propagação de Falha de Persistência RPC & Retorno de recordOutboxJobRun');

    let failCalls = 0;
    const brokenRpcSb: any = {
      rpc: async (fnName: string) => {
        if (fnName === 'claim_notification_outbox_batch') {
          return {
            data: [
              {
                id: 'rpc-err-item-1',
                dedup_key: 'event:rpc-err-1',
                event_id: 'rpc-err-1',
                event_type: 'NEWS_HIGH_RELEVANCE',
                payload: { eventId: 'rpc-err-1', title: 'Teste Erro RPC', relevanceScore: 90, entityIds: ['e1'] },
                status: 'PROCESSING',
                attempts: 1,
                max_attempts: 5,
                next_retry_at: new Date().toISOString(),
                created_at: new Date().toISOString(),
              },
            ],
            error: null,
          };
        }
        if (fnName === 'complete_notification_outbox_item') {
          return { data: null, error: { code: '57P01', message: 'PG_CONNECTION_DROPPED_ON_COMPLETE' } };
        }
        if (fnName === 'fail_notification_outbox_item') {
          failCalls++;
          return { data: { status: 'FAILED' }, error: null };
        }
        if (fnName === 'record_outbox_job_run') {
          return { data: null, error: { code: '57P01', message: 'PG_DOWN' } };
        }
        return { data: null, error: null };
      },
    };

    setNotificationOutboxTestDeps({
      isPostgresConfigured: () => false,
      getServerSupabase: () => brokenRpcSb,
      dispatchFn: async () => ({
        targetedUsers: 1,
        created: 1,
        duplicatesSkipped: 0,
        preferencesSkipped: 0,
        accessBlockedSkipped: 0,
        floodCappedSkipped: 0,
        errors: 0,
        notifications: [],
        errorDetails: [],
      }),
    });

    const rpcErrBatch = await processNotificationOutboxBatch({ limit: 1, maxAgeHours: 72 });
    const runRecordedFailed = await recordOutboxJobRun({
      runId: 'run_rpc_fail',
      mode: 'process',
      dryRun: false,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 10,
      limit: 1,
      maxBatches: 1,
      batchesExecuted: 1,
      claimed: 1,
      completed: 0,
      retried: 1,
      deadLettered: 0,
      discarded: 0,
      notificationsCreated: 0,
      duplicatesSkipped: 0,
      preferencesSkipped: 0,
      accessBlockedSkipped: 0,
      floodCappedSkipped: 0,
      partialFailuresCount: 0,
      errorsCount: 1,
    });

    assert(
      rpcErrBatch.completed === 0 &&
        rpcErrBatch.retried === 1 &&
        failCalls === 1 &&
        rpcErrBatch.errors.some((e) => e.includes('PG_CONNECTION_DROPPED_ON_COMPLETE')) &&
        runRecordedFailed === false,
      'Erro real em complete_notification_outbox_item não é engolido, aciona fail fallback e recordOutboxJobRun sinaliza false',
      JSON.stringify({ rpcErrBatch, failCalls, runRecordedFailed })
    );

    // -------------------------------------------------------------------------
    // 15. Proteção por Relevância Editorial + Resiliência a Timeout & Time Budget
    // -------------------------------------------------------------------------
    console.log('\n📋 15. Proteção Editorial (Sem Descarte Cego) + Resiliência a Timeout & Time Budget');

    const dbEditorial = await setupIsolatedDatabase();
    try {
      const sbEd = createPgSupabaseAdapter(dbEditorial);
      await dbEditorial.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'ed@fatosbr.local')`, [USER_ACTIVE]);
      await dbEditorial.query(
        `INSERT INTO public.profiles (id, user_id, name, status, is_active) VALUES ($1, $1, 'Editorial', 'ACTIVE', true)`,
        [USER_ACTIVE]
      );
      await dbEditorial.query(`INSERT INTO public.user_preferences (id, email_breaking_alerts) VALUES ($1, true)`, [USER_ACTIVE]);
      await dbEditorial.query(`INSERT INTO public.user_entity_follows (user_id, entity_id) VALUES ($1, 'ent-ed')`, [USER_ACTIVE]);
      await dbEditorial.query(
        `INSERT INTO public.subscriptions (user_id, plan, status, current_period_end) VALUES ($1, 'PRO', 'ACTIVE', $2)`,
        [USER_ACTIVE, futureIso]
      );
      await dbEditorial.query(
        `INSERT INTO public.user_settings (user_id, is_suspended, account_controls, notification_settings) VALUES ($1, false, '{}'::jsonb, '{"urgentEvents":true,"entityUpdates":true}'::jsonb)`,
        [USER_ACTIVE]
      );

      const age80h = new Date(Date.now() - 80 * 3600_000).toISOString();
      const age36h = new Date(Date.now() - 36 * 3600_000).toISOString();

      // A) >72h crítico (rel 96 + STATUS_CONFIRMED) -> protegido (não descartado por maxAgeHours=72)
      await dbEditorial.query(
        `INSERT INTO internal.notification_outbox
          (dedup_key, event_id, event_type, payload, status, created_at, updated_at, next_retry_at)
         VALUES ('event:ed-critical-80h', 'ed-critical-80h', 'NEWS_HIGH_RELEVANCE', $1::jsonb, 'PENDING', $2::timestamptz, $2::timestamptz, $2::timestamptz)`,
        [
          JSON.stringify({
            eventId: 'ed-critical-80h',
            title: 'Decisão Crítica Confirmada (80h)',
            relevanceScore: 96,
            significantChangeReason: 'STATUS_CONFIRMED',
            entityIds: ['ent-ed'],
          }),
          age80h,
        ]
      );

      // B) >72h comum (rel 88, sem exceção crítica) -> descartado por maxAgeHours=72
      await dbEditorial.query(
        `INSERT INTO internal.notification_outbox
          (dedup_key, event_id, event_type, payload, status, created_at, updated_at, next_retry_at)
         VALUES ('event:ed-stale-80h', 'ed-stale-80h', 'NEWS_HIGH_RELEVANCE', $1::jsonb, 'PENDING', $2::timestamptz, $2::timestamptz, $2::timestamptz)`,
        [
          JSON.stringify({
            eventId: 'ed-stale-80h',
            title: 'Notícia Antiga Sem Exceção (80h)',
            relevanceScore: 88,
            entityIds: ['ent-ed'],
          }),
          age80h,
        ]
      );

      // C) 36h alta relevância (rel 90) -> protegido mesmo quando simulação usa maxAgeHours=24
      await dbEditorial.query(
        `INSERT INTO internal.notification_outbox
          (dedup_key, event_id, event_type, payload, status, created_at, updated_at, next_retry_at)
         VALUES ('event:ed-recent-36h', 'ed-recent-36h', 'NEWS_HIGH_RELEVANCE', $1::jsonb, 'PENDING', $2::timestamptz, $2::timestamptz, $2::timestamptz)`,
        [
          JSON.stringify({
            eventId: 'ed-recent-36h',
            title: 'Atualização Relevante (36h)',
            relevanceScore: 90,
            entityIds: ['ent-ed'],
          }),
          age36h,
        ]
      );

      // D) >72h sem relevanceScore e sem public.events -> fail-closed (preservado contra descarte cego!)
      await dbEditorial.query(
        `INSERT INTO internal.notification_outbox
          (dedup_key, event_id, event_type, payload, status, created_at, updated_at, next_retry_at)
         VALUES ('event:ed-nometa-80h', 'ed-nometa-80h', 'NEWS_HIGH_RELEVANCE', $1::jsonb, 'PENDING', $2::timestamptz, $2::timestamptz, $2::timestamptz)`,
        [
          JSON.stringify({
            eventId: 'ed-nometa-80h',
            title: 'Sem Metadados Editoriais (80h)',
            entityIds: ['ent-ed'],
          }),
          age80h,
        ]
      );

      setNotificationEngineTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbEditorial.query(sql, params),
        getServerSupabase: () => sbEd as any,
      });
      setDistributedLockTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbEditorial.query(sql, params),
        getServerSupabase: () => sbEd as any,
      });
      setNotificationOutboxTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbEditorial.query(sql, params),
        getServerSupabase: () => sbEd as any,
        dispatchFn: notificationEngine.dispatchSegmentedNotificationsForEvent.bind(notificationEngine),
      });

      const preview24 = await previewNotificationOutboxBatch({ limit: 10, maxAgeHours: 24 });
      const previewCritical = preview24.previewItems?.find((i) => i.eventId === 'ed-critical-80h');
      const previewRecent36 = preview24.previewItems?.find((i) => i.eventId === 'ed-recent-36h');
      const previewStale80 = preview24.previewItems?.find((i) => i.eventId === 'ed-stale-80h');
      const previewNometa80 = preview24.previewItems?.find((i) => i.eventId === 'ed-nometa-80h');

      // Chamada SQL DIRETA (sem TS wrapper): prova proteção editorial nativa no PostgreSQL!
      const directSqlDiscard = await dbEditorial.query<any>(
        `SELECT public.discard_obsolete_notification_outbox(72, FALSE, 'DIRECT_SQL_GUARD_TEST', NULL, 500, FALSE) AS res`
      );
      const directSqlRes = directSqlDiscard.rows[0]?.res || {};
      const edRowsAfterDiscard = await dbEditorial.query<{ event_id: string; status: string }>(
        `SELECT event_id, status FROM internal.notification_outbox ORDER BY event_id`
      );
      const statusMap = new Map(edRowsAfterDiscard.rows.map((r) => [r.event_id, r.status]));

      // Marca ed-nometa-80h como DISCARDED para testar especificamente override em ed-critical-80h
      await dbEditorial.query(`UPDATE internal.notification_outbox SET status = 'DISCARDED' WHERE event_id = 'ed-nometa-80h'`);

      // Guardas de segurança para ignoreEditorialProtection via API:
      // 1) GET bloqueado (405)
      const overrideGetBlocked = createMockRes();
      await adminRouterHandler(
        {
          method: 'GET',
          url: '/api/admin/outbox-ops?mode=preview&ignoreEditorialProtection=true',
          headers: { authorization: 'Bearer admin_v251_test_secret' },
        },
        overrideGetBlocked
      );

      // 2) CRON_SECRET bloqueado (403 ADMIN_REQUIRED_FOR_MODE)
      const overrideCronBlocked = createMockRes();
      await processOutboxHandler(
        {
          method: 'POST',
          url: '/api/notifications/process-outbox',
          headers: { authorization: 'Bearer cron_v251_test_secret' },
          body: { mode: 'process', limit: 1, ignoreEditorialProtection: true, confirmIgnoreEditorialProtection: true },
        },
        overrideCronBlocked
      );

      // 3) Admin sem confirmIgnoreEditorialProtection bloqueado (400 EDITORIAL_PROTECTION_CONFIRMATION_REQUIRED)
      const overrideNoConfirmBlocked = createMockRes();
      await adminRouterHandler(
        {
          method: 'POST',
          url: '/api/admin/outbox-ops',
          headers: { authorization: 'Bearer admin_v251_test_secret' },
          body: { mode: 'discard_obsolete', dryRun: false, maxAgeHours: 72, ignoreEditorialProtection: true },
        },
        overrideNoConfirmBlocked
      );

      // 4) Admin com POST + ignoreEditorialProtection=true + confirmIgnoreEditorialProtection=true executa (200)
      const overrideConfirmedRes = createMockRes();
      await adminRouterHandler(
        {
          method: 'POST',
          url: '/api/admin/outbox-ops',
          headers: { authorization: 'Bearer admin_v251_test_secret' },
          body: {
            mode: 'discard_obsolete',
            dryRun: false,
            maxAgeHours: 72,
            limit: 50,
            ignoreEditorialProtection: true,
            confirmIgnoreEditorialProtection: true,
          },
        },
        overrideConfirmedRes
      );

      // Fail-closed em modo REST quando leitura de public.events falha e RPC 6-arg ainda não existe
      const failingEventsSupabase: any = {
        schema: () => ({
          from: () => ({
            select: () => ({
              in: () => ({
                order: () => ({
                  limit: async () => ({ data: null, error: { code: 'PGRST106', message: 'Invalid schema: internal' } }),
                }),
              }),
            }),
          }),
        }),
        from(table: string) {
          return {
            select() { return this; },
            in() {
              if (table === 'events') {
                return Promise.resolve({ data: null, error: { code: '57P01', message: 'EVENTS_READ_TIMEOUT' } });
              }
              return Promise.resolve({ data: [], error: null });
            },
          };
        },
        async rpc(fnName: string, args: any = {}) {
          if (fnName === 'discard_obsolete_notification_outbox' && 'p_ignore_editorial_protection' in args) {
            return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } };
          }
          if (fnName === 'get_outbox_ops_metrics') {
            return {
              data: {
                summary: { pending: 1, processing: 0, failed: 0, deadLetter: 0, completed: 0, discarded: 0 },
                recentRuns: [],
                attentionItems: [
                  {
                    id: 'rest-fail-closed-1',
                    eventId: 'evt-missing-meta',
                    eventType: 'NEWS_HIGH_RELEVANCE',
                    status: 'PENDING',
                    attempts: 0,
                    maxAttempts: 5,
                    createdAt: age80h,
                  },
                ],
              },
              error: null,
            };
          }
          if (fnName === 'acquire_distributed_job_lock') {
            return { data: { acquired: true, owner_id: 'test-owner' }, error: null };
          }
          if (fnName === 'release_distributed_job_lock') {
            return { data: { released: true }, error: null };
          }
          if (fnName === 'check_and_increment_rate_limit') {
            return { data: { allowed: true, current: 1, limit: 20, retry_after: 0, remaining: 19 }, error: null };
          }
          return { data: { matched_count: 0, discarded_count: 0 }, error: null };
        },
      };

      setDistributedLockTestDeps({
        isPostgresConfigured: () => false,
        getServerSupabase: () => failingEventsSupabase,
      });
      setNotificationOutboxTestDeps({
        isPostgresConfigured: () => false,
        getServerSupabase: () => failingEventsSupabase,
      });
      const failClosedRestRes = createMockRes();
      await adminRouterHandler(
        {
          method: 'POST',
          url: '/api/admin/outbox-ops',
          headers: { authorization: 'Bearer admin_v251_test_secret' },
          body: { mode: 'discard_obsolete', dryRun: false, maxAgeHours: 72 },
        },
        failClosedRestRes
      );

      // Restaura DB editorial para testar timeout + timeBudgetMs
      await dbEditorial.query(`UPDATE internal.notification_outbox SET status = 'DISCARDED' WHERE event_id = 'ed-recent-36h'`);
      await enqueueNotificationOutbox(
        { eventId: 'ed-timeout-1', title: 'Teste Timeout Dispatch 1', relevanceScore: 92, entityIds: ['ent-ed'] },
        { queryFn: (sql, params) => dbEditorial.query(sql, params) }
      );
      await enqueueNotificationOutbox(
        { eventId: 'ed-timeout-2', title: 'Teste Timeout Dispatch 2', relevanceScore: 92, entityIds: ['ent-ed'] },
        { queryFn: (sql, params) => dbEditorial.query(sql, params) }
      );
      await enqueueNotificationOutbox(
        { eventId: 'ed-timeout-3', title: 'Teste Time Budget Remaining', relevanceScore: 92, entityIds: ['ent-ed'] },
        { queryFn: (sql, params) => dbEditorial.query(sql, params) }
      );

      setDistributedLockTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbEditorial.query(sql, params),
        getServerSupabase: () => sbEd as any,
      });

      let dispatchCalls = 0;
      setNotificationOutboxTestDeps({
        isPostgresConfigured: () => true,
        executeSql: (sql, params) => dbEditorial.query(sql, params),
        getServerSupabase: () => sbEd as any,
        dispatchFn: async (input, opts) => {
          dispatchCalls++;
          if (input.eventId === 'ed-timeout-1') {
            throw new Error('ETIMEDOUT_SIMULATED_DISPATCH');
          }
          if (input.eventId === 'ed-timeout-2') {
            await new Promise((r) => setTimeout(r, 2050));
          }
          return notificationEngine.dispatchSegmentedNotificationsForEvent(input, opts);
        },
      });

      // 1) Primeiro batch falha por timeout -> vai para FAILED com backoff e 0 notificações
      const timeoutRes = createMockRes();
      await processOutboxHandler(
        {
          method: 'POST',
          url: '/api/notifications/process-outbox',
          headers: { authorization: 'Bearer cron_v251_test_secret' },
          body: { limit: 1, maxBatches: 1, maxAgeHours: 72 },
        },
        timeoutRes
      );

      // 2) Segundo ciclo com timeBudgetMs=2000 e dispatch demorando 2050ms -> encerra após 1 lote deixando ed-timeout-3 PENDING
      const budgetRes = createMockRes();
      await processOutboxHandler(
        {
          method: 'POST',
          url: '/api/notifications/process-outbox',
          headers: { authorization: 'Bearer cron_v251_test_secret' },
          body: { limit: 1, maxBatches: 3, timeBudgetMs: 2000, maxAgeHours: 72 },
        },
        budgetRes
      );
      const budgetJson = budgetRes.json();

      const timeoutRow = await dbEditorial.query<any>(
        `SELECT status, attempts, last_error FROM internal.notification_outbox WHERE event_id = 'ed-timeout-1'`
      );
      const thirdRow = await dbEditorial.query<any>(
        `SELECT status FROM internal.notification_outbox WHERE event_id = 'ed-timeout-3'`
      );
      const edNotifs = await dbEditorial.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM public.notifications WHERE event_id = 'ed-timeout-1'`
      );

      assert(
        previewCritical?.editorialProtected === true &&
          previewCritical?.predictedOutcome === 'PROCESS' &&
          previewRecent36?.editorialProtected === true &&
          previewRecent36?.predictedOutcome === 'PROCESS' &&
          previewStale80?.predictedOutcome === 'DISCARD_OBSOLETE' &&
          previewNometa80?.editorialProtected === true &&
          Number(directSqlRes.preserved_by_editorial_count) === 2 &&
          Number(directSqlRes.discarded_count) === 1 &&
          statusMap.get('ed-critical-80h') === 'PENDING' &&
          statusMap.get('ed-nometa-80h') === 'PENDING' &&
          statusMap.get('ed-recent-36h') === 'PENDING' &&
          statusMap.get('ed-stale-80h') === 'DISCARDED' &&
          overrideGetBlocked.statusCode === 405 &&
          overrideCronBlocked.statusCode === 403 &&
          overrideNoConfirmBlocked.statusCode === 400 &&
          overrideNoConfirmBlocked.json()?.error === 'EDITORIAL_PROTECTION_CONFIRMATION_REQUIRED' &&
          overrideConfirmedRes.statusCode === 200 &&
          overrideConfirmedRes.json()?.discardResult?.discardedCount === 1 &&
          failClosedRestRes.statusCode === 503 &&
          failClosedRestRes.json()?.error === 'OUTBOX_EDITORIAL_VALIDATION_READ_FAILED' &&
          timeoutRes.statusCode === 200 &&
          timeoutRow.rows[0]?.status === 'FAILED' &&
          String(timeoutRow.rows[0]?.last_error || '').includes('ETIMEDOUT_SIMULATED_DISPATCH') &&
          edNotifs.rows[0].cnt === 0 &&
          budgetRes.statusCode === 200 &&
          budgetJson?.batchesExecuted === 1 &&
          budgetJson?.stoppedByTimeBudget === true &&
          thirdRow.rows[0]?.status === 'PENDING' &&
          dispatchCalls >= 2,
        'Proteção editorial SQL/TS fail-closed, guardas de override (405/403/400/200), timeout -> FAILED e timeBudgetMs validados',
        JSON.stringify({
          previewCritical,
          previewNometa80,
          directSqlRes,
          statusMap: Object.fromEntries(statusMap),
          overrideGet: overrideGetBlocked.statusCode,
          overrideCron: overrideCronBlocked.statusCode,
          overrideNoConfirm: overrideNoConfirmBlocked.statusCode,
          overrideConfirmed: overrideConfirmedRes.statusCode,
          failClosedRest: { code: failClosedRestRes.statusCode, body: failClosedRestRes.json() },
          timeoutRow: timeoutRow.rows[0],
          budgetJson,
        })
      );
    } finally {
      await dbEditorial.close();
    }

    // -------------------------------------------------------------------------
    // 16. Contrato do Admin Center, Mobile View & Mensagens de Erro Humanizadas
    // -------------------------------------------------------------------------
    console.log('\n📋 16. Contrato UI Admin Center (6 Controles, Telemetria, Mobile & Erros Legíveis)');

    const adminOpsSrc = fs.readFileSync(path.resolve('src/components/AdminBriefingOpsPanel.tsx'), 'utf8');
    const adminPanelSrc = fs.readFileSync(path.resolve('src/components/AdminPanel.tsx'), 'utf8');
    const adminMobileSrc = fs.readFileSync(path.resolve('src/components/AdminMobileView.tsx'), 'utf8');

    const requiredButtons = [
      'Pré-visualizar',
      'Simular descarte',
      'Processar lote',
      'Reprocessar falhas',
      'Descartar obsoletos',
      'Atualizar estatísticas',
    ];
    const missingButtons = requiredButtons.filter((b) => !adminOpsSrc.includes(b));

    const errLocked = formatOutboxErrorMessage('OUTBOX_WORKER_ALREADY_RUNNING');
    const errRate = formatOutboxErrorMessage('RATE_LIMIT_EXCEEDED');
    const errEditorial = formatOutboxErrorMessage('PRESERVED_BY_EDITORIAL_RELEVANCE');
    const errFailClosed = formatOutboxErrorMessage('OUTBOX_EDITORIAL_VALIDATION_READ_FAILED');
    const errConfirmOverride = formatOutboxErrorMessage('EDITORIAL_PROTECTION_CONFIRMATION_REQUIRED');

    assert(
      adminOpsSrc.includes('Notification Outbox — Central de Notificações') &&
        missingButtons.length === 0 &&
        adminOpsSrc.includes('Deduplicação & Idempotência') &&
        adminOpsSrc.includes('Filtragem por Preferências, Acesso & Anti-Flood') &&
        adminOpsSrc.includes('PROTEGIDO (RELEVÂNCIA)') &&
        adminOpsSrc.includes('internal.outbox_job_runs') &&
        adminPanelSrc.includes('Briefings & Notificações') &&
        adminMobileSrc.includes('<AdminBriefingOpsPanel') &&
        adminMobileSrc.includes('Briefings & Notificações') &&
        errLocked.includes('já existe outra execução'.replace('j', 'J')) &&
        errRate.includes('Limite temporário') &&
        errEditorial.includes('regras editoriais') &&
        errFailClosed.includes('fail-closed') &&
        errConfirmOverride.includes('confirmação administrativa explícita'),
      'Admin Center expõe título, 6 controles separados, blocos de deduplicação/preferências, proteção editorial, mobile integrado e erros traduzidos',
      JSON.stringify({
        missingButtons,
        hasTitle: adminOpsSrc.includes('Notification Outbox — Central de Notificações'),
        hasMobileMount: adminMobileSrc.includes('<AdminBriefingOpsPanel'),
        errFailClosed,
        errConfirmOverride,
      })
    );
  } finally {
    setTestRateLimiterStore(null);
    setNotificationEngineTestDeps(null);
    setNotificationOutboxTestDeps(null);
    setDistributedLockTestDeps(null);
    setProcessOutboxTestDeps(null);
    if (savedCron === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = savedCron;
    if (savedAdmin === undefined) delete process.env.ADMIN_SECRET;
    else process.env.ADMIN_SECRET = savedAdmin;
    if (savedTestMode === undefined) delete process.env.FATOSBR_TEST_MODE;
    else process.env.FATOSBR_TEST_MODE = savedTestMode;
    await db.close();
  }

  console.log('\n------------------------------------------------------------------------------');
  console.log(`Resultado Final V2.5.1: ${passed} passou | ${failed} falhou`);
  console.log('------------------------------------------------------------------------------\n');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('❌ Erro fatal na suíte V2.5.1:', err);
  process.exit(1);
});
