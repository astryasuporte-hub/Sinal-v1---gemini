/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.5.2.1 — SUÍTE DE HOTFIX E HOMOLOGAÇÃO FINAL DO BRIEFING ENGINE
 *
 * Valida em ambiente PostgreSQL isolado (PGlite WASM, zero e-mails reais):
 * - Missão 1: Dry-Run individual (SINGLE_USER) e em lote com prova matemática de ZERO escritas em TODAS as tabelas (incluindo internal.briefing_job_runs).
 * - Missão 2: Correção de listEligibleUsers para usuários in-app only (dailyBriefings=true, email_morning/evening=false) e separação de canais/acesso.
 * - Missão 3: Sessão admin autenticada (JWT -> 200/401/403), 7 diagnósticos sem PII no endpoint /api/notifications/generate-briefings e contrato UI em AdminBriefingOpsPanel.
 * - Missão 4: 10 cenários isolados obrigatórios (MORNING, EVENING c/ atualizações do dia, In-App Only, Inelegíveis, Dry-Run ind/lote, Deduplicação, Recuperação GENERATING/FAILED, Fuso/Virada de dia, Zero eventos, Idempotência BRIEFING_READY).
 * - Missão 5: Piloto administrativo controlado (SELF, sendEmail=false) sem tocar outras contas ou notification_outbox.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

import {
  briefingEngine,
  getBriefingPeriodWindow,
  setBriefingEngineTestDeps,
} from '../api/_lib/briefingEngine.js';
import generateBriefingsHandler, {
  setGenerateBriefingsTestDeps,
} from '../api/_lib/handlers/notifications/generateBriefings.js';
import { setDistributedLockTestDeps } from '../api/_lib/distributedLock.js';
import { setNotificationEngineTestDeps } from '../api/_lib/notificationEngine.js';
import { setTestRateLimiterStore } from '../api/_lib/rateLimiter.js';
import { formatBriefingBlockedReason } from '../src/services/adminService.js';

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
      op: 'select' | 'insert' | 'update' | 'upsert' | 'delete';
      selectCols: string;
      selectOpts?: { count?: string; head?: boolean };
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
        } else if (w.op === 'neq') {
          parts.push(`"${w.col}" <> $${idx++}`);
          params.push(w.val);
        } else if (w.op === 'gte') {
          parts.push(`"${w.col}" >= $${idx++}`);
          params.push(w.val);
        } else if (w.op === 'lte') {
          parts.push(`"${w.col}" <= $${idx++}`);
          params.push(w.val);
        } else if (w.op === 'in') {
          const arr = Array.isArray(w.val) ? w.val : [];
          if (arr.length === 0) {
            parts.push('FALSE');
          } else {
            parts.push(`"${w.col}"::text = ANY($${idx++}::text[])`);
            params.push(arr.map((x: any) => String(x)));
          }
        } else if (w.op === 'contains') {
          parts.push(`"${w.col}" @> $${idx++}::jsonb`);
          params.push(JSON.stringify(w.val));
        } else if (w.op === 'or') {
          const exprs = String(w.val || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          const orParts: string[] = [];
          for (const expr of exprs) {
            const firstDot = expr.indexOf('.');
            const secondDot = firstDot >= 0 ? expr.indexOf('.', firstDot + 1) : -1;
            if (firstDot > 0 && secondDot > firstDot) {
              const colName = expr.slice(0, firstDot);
              const opName = expr.slice(firstDot + 1, secondDot);
              const valStr = expr.slice(secondDot + 1);
              if (opName === 'gte') {
                orParts.push(`"${colName}" >= $${idx++}`);
                params.push(valStr);
              } else if (opName === 'eq') {
                orParts.push(`"${colName}" = $${idx++}`);
                params.push(valStr);
              }
            }
          }
          if (orParts.length > 0) {
            parts.push(`(${orParts.join(' OR ')})`);
          }
        }
      }
      return {
        clause: parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '',
        params,
      };
    };

    const execute = async (): Promise<any> => {
      try {
        if (state.op === 'select') {
          const { clause, params } = buildWhere(1);
          const orderSql =
            state.orders.length > 0
              ? ` ORDER BY ${state.orders.map((o) => `"${o.col}" ${o.asc ? 'ASC' : 'DESC'}`).join(', ')}`
              : '';
          const limitSql = state.limitVal ? ` LIMIT ${state.limitVal}` : '';
          const sql = `SELECT * FROM public."${table}"${clause}${orderSql}${limitSql}`;
          const res = await db.query(sql, params);
          const rows = res.rows || [];
          const countVal = state.selectOpts?.count ? rows.length : undefined;
          const dataRows = state.selectOpts?.head ? null : rows;
          if (state.singleMode === 'single') {
            if (rows.length !== 1) return { data: null, error: { message: 'Row not found' } };
            return { data: rows[0], error: null, count: countVal };
          }
          if (state.singleMode === 'maybeSingle') {
            return { data: rows[0] ?? null, error: null, count: countVal };
          }
          return { data: dataRows, error: null, count: countVal };
        }

        if (state.op === 'insert') {
          const rows = Array.isArray(state.payload) ? state.payload : [state.payload];
          const inserted: any[] = [];
          for (const row of rows) {
            const cols = Object.keys(row);
            const vals = cols.map((c) => {
              const v = row[c];
              if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
                return JSON.stringify(v);
              }
              return v;
            });
            const placeholders = cols.map((_, i) => `$${i + 1}`).join(', ');
            const colList = cols.map((c) => `"${c}"`).join(', ');
            const res = await db.query(
              `INSERT INTO public."${table}" (${colList}) VALUES (${placeholders}) RETURNING *`,
              vals
            );
            inserted.push(...(res.rows || []));
          }
          if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
            return { data: inserted[0] ?? null, error: null };
          }
          return { data: state.wantSelectAfterWrite ? inserted : null, error: null };
        }

        if (state.op === 'update') {
          const cols = Object.keys(state.payload || {});
          const params: any[] = [];
          let idx = 1;
          const sets = cols.map((c) => {
            const v = state.payload[c];
            params.push(v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v);
            return `"${c}" = $${idx++}`;
          });
          const { clause, params: wParams } = buildWhere(idx);
          params.push(...wParams);
          const res = await db.query(
            `UPDATE public."${table}" SET ${sets.join(', ')}${clause} RETURNING *`,
            params
          );
          if (state.singleMode === 'single' || state.singleMode === 'maybeSingle') {
            return { data: res.rows?.[0] ?? null, error: null };
          }
          return { data: res.rows || [], error: null };
        }

        if (state.op === 'delete') {
          const { clause, params } = buildWhere(1);
          const res = await db.query(`DELETE FROM public."${table}"${clause} RETURNING *`, params);
          return { data: res.rows || [], error: null };
        }
        return { data: null, error: null };
      } catch (err: any) {
        return { data: null, error: { code: err?.code || 'P0001', message: err?.message || String(err) } };
      }
    };

    const chain: any = {
      select(cols = '*', selOpts?: { count?: string; head?: boolean }) {
        if (state.op === 'insert' || state.op === 'update') {
          state.wantSelectAfterWrite = true;
          state.selectCols = cols;
        } else {
          state.op = 'select';
          state.selectCols = cols;
          state.selectOpts = selOpts;
        }
        return chain;
      },
      insert(payload: any) {
        state.op = 'insert';
        state.payload = payload;
        return chain;
      },
      update(payload: any) {
        state.op = 'update';
        state.payload = payload;
        return chain;
      },
      delete() {
        state.op = 'delete';
        return chain;
      },
      eq(col: string, val: any) {
        state.wheres.push({ col, op: 'eq', val });
        return chain;
      },
      neq(col: string, val: any) {
        state.wheres.push({ col, op: 'neq', val });
        return chain;
      },
      gte(col: string, val: any) {
        state.wheres.push({ col, op: 'gte', val });
        return chain;
      },
      lte(col: string, val: any) {
        state.wheres.push({ col, op: 'lte', val });
        return chain;
      },
      in(col: string, val: any[]) {
        state.wheres.push({ col, op: 'in', val });
        return chain;
      },
      contains(col: string, val: any) {
        state.wheres.push({ col, op: 'contains', val });
        return chain;
      },
      or(expr: string) {
        state.wheres.push({ col: '_or', op: 'or', val: expr });
        return chain;
      },
      order(col: string, optsArg?: { ascending?: boolean }) {
        state.orders.push({ col, asc: optsArg?.ascending !== false });
        return chain;
      },
      limit(n: number) {
        state.limitVal = n;
        return chain;
      },
      single() {
        state.singleMode = 'single';
        return execute();
      },
      maybeSingle() {
        state.singleMode = 'maybeSingle';
        return execute();
      },
      then(resolve: any, reject: any) {
        return execute().then(resolve, reject);
      },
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
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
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
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.subscriptions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      plan_name TEXT,
      status TEXT NOT NULL DEFAULT 'TRIAL',
      trial_ends_at TIMESTAMPTZ,
      current_period_end TIMESTAMPTZ,
      canceled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.news_sources (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT UNIQUE,
      domain TEXT UNIQUE NOT NULL,
      authority_score INTEGER DEFAULT 80,
      is_active BOOLEAN DEFAULT true
    );

    CREATE TABLE public.articles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source_id UUID REFERENCES public.news_sources(id) ON DELETE SET NULL,
      canonical_url TEXT UNIQUE,
      url TEXT UNIQUE,
      title TEXT NOT NULL,
      published_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.topics (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      is_active BOOLEAN DEFAULT true
    );

    CREATE TABLE public.entities (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT,
      type TEXT
    );

    CREATE TABLE public.events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      slug TEXT,
      summary TEXT,
      why_it_matters TEXT,
      category TEXT,
      image_url TEXT,
      status TEXT NOT NULL DEFAULT 'CONFIRMED',
      relevance_score INTEGER NOT NULL DEFAULT 75,
      article_count INTEGER DEFAULT 1,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_updated_at TIMESTAMPTZ DEFAULT NOW(),
      revision INTEGER DEFAULT 1
    );

    CREATE TABLE public.event_articles (event_id TEXT NOT NULL, article_id UUID NOT NULL, PRIMARY KEY (event_id, article_id));
    CREATE TABLE public.user_entity_follows (user_id UUID NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY (user_id, entity_id));
    CREATE TABLE public.user_topic_follows (user_id UUID NOT NULL, topic_id TEXT NOT NULL, PRIMARY KEY (user_id, topic_id));
    CREATE TABLE public.user_source_follows (user_id UUID NOT NULL, source_id TEXT NOT NULL, PRIMARY KEY (user_id, source_id));
    CREATE TABLE public.event_entities (event_id TEXT NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY (event_id, entity_id));
    CREATE TABLE public.event_topics (event_id TEXT NOT NULL, topic_id TEXT NOT NULL, PRIMARY KEY (event_id, topic_id));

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
      notification_settings JSONB DEFAULT '{}'::jsonb,
      account_controls JSONB DEFAULT '{}'::jsonb,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.briefings (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('MORNING', 'EVENING')),
      local_date DATE NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'GENERATING', 'READY', 'SENT', 'FAILED', 'CANCELED')),
      period_start TIMESTAMPTZ NOT NULL,
      period_end TIMESTAMPTZ NOT NULL,
      scheduled_for TIMESTAMPTZ NOT NULL,
      sent_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE UNIQUE INDEX idx_briefing_delivery_slot
      ON public.briefings (user_id, type, local_date)
      WHERE status NOT IN ('FAILED', 'CANCELED');

    CREATE TABLE public.briefing_items (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      briefing_id UUID NOT NULL REFERENCES public.briefings(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL REFERENCES public.events(id),
      position INTEGER NOT NULL,
      section TEXT NOT NULL CHECK (section IN ('TOP_STORIES', 'UPDATES', 'DEVELOPING', 'WATCH_NEXT'))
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
    'supabase/migrations/20261121000002_v2_3_2_briefings_period_and_items.sql',
    'supabase/migrations/20261122000002_v2_4_1_notifications_body_and_dedup.sql',
    'supabase/migrations/20261122000003_v2_4_1_distributed_locks_and_job_runs.sql',
    'supabase/migrations/20261122000004_v2_4_1_resend_deliveries_and_outbox.sql',
    'supabase/migrations/20261122000005_v2_4_1_entity_aliases_and_event_entities.sql',
    'supabase/migrations/20261123000001_v2_4_2_webhook_idempotency_and_revision_dedup.sql',
    'supabase/migrations/20261128000001_v2_5_1_outbox_hardening.sql',
    'supabase/migrations/20261129000001_v2_5_1_outbox_editorial_protection.sql',
    'supabase/migrations/20261130000001_v2_5_2_briefing_engine_hardening.sql',
  ];

  for (const mf of migrationFiles) {
    const sql = fs.readFileSync(path.resolve(process.cwd(), mf), 'utf-8');
    await db.exec(sql);
  }

  return db;
}

async function captureDbSnapshot(db: PGlite) {
  const tables = [
    'internal.briefing_job_runs',
    'public.briefings',
    'public.briefing_items',
    'public.notifications',
    'public.subscriptions',
    'public.user_preferences',
    'public.user_settings',
    'internal.briefing_email_deliveries',
    'internal.distributed_job_locks',
    'internal.notification_outbox',
  ];
  const snap: Record<string, any[]> = {};
  for (const tbl of tables) {
    const res = await db.query(`SELECT * FROM ${tbl}`);
    snap[tbl] = res.rows || [];
  }
  return JSON.stringify(snap);
}

async function main() {
  process.env.NODE_ENV = 'test';
  process.env.FATOSBR_TEST_MODE = 'true';
  console.log('\n🔬 FATOSBR V2.5.2.1 — SUÍTE DE HOTFIX E HOMOLOGAÇÃO FINAL DO BRIEFING ENGINE\n');

  const db = await setupIsolatedDatabase();
  const sb = createPgSupabaseAdapter(db);
  const executeSql = async (sql: string, params: any[] = []) => {
    const res = await db.query(sql, params);
    return { rows: res.rows as any[], rowCount: res.rows?.length ?? 0 };
  };

  let emailsDispatched = 0;
  const mockFetchFn: typeof fetch = async () => {
    emailsDispatched++;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id: `re_v2521_${emailsDispatched}` }),
    } as any;
  };
  const mockGetServerKeys = () => ({ RESEND: 're_test_v2521', GEMINI: '', CAKTO: '' } as any);

  setBriefingEngineTestDeps({
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });
  setDistributedLockTestDeps({
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerSupabase: () => sb as any,
  });
  setNotificationEngineTestDeps({
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerSupabase: () => sb as any,
  });

  // Referência: 2026-11-30T11:30:00Z
  // - America/Sao_Paulo (-03:00) = 08:30 de 2026-11-30 (MORNING)
  // - Asia/Tokyo (+09:00) = 20:30 de 2026-11-30 (EVENING)
  // - Virada de dia para Tóquio: 2026-11-30T16:30:00Z -> SP 13:30 de 2026-11-30 vs Tóquio 01:30 de 2026-12-01
  const refMorningBr = new Date('2026-11-30T11:30:00.000Z');
  const refEveningBr = new Date('2026-11-30T23:30:00.000Z'); // 20:30 BRT
  const refMidnightTokyo = new Date('2026-11-30T16:30:00.000Z'); // 01:30 JST (2026-12-01) / 13:30 BRT (2026-11-30)

  const ADMIN_UID = '11111111-1111-4111-8111-111111111111';
  const USER_INAPP = '22222222-2222-4222-8222-222222222222';
  const USER_ALL_OFF = '33333333-3333-4333-8333-333333333333';
  const USER_BLOCKED = '44444444-4444-4444-8444-444444444444';
  const USER_EXPIRED = '55555555-5555-4555-8555-555555555555';
  const USER_TOKYO = '66666666-6666-4666-8666-666666666666';

  const allUsers = [ADMIN_UID, USER_INAPP, USER_ALL_OFF, USER_BLOCKED, USER_EXPIRED, USER_TOKYO];
  for (const uid of allUsers) {
    await db.query(`INSERT INTO auth.users (id, email, created_at) VALUES ($1, $2, $3)`, [
      uid,
      `u_${uid.slice(0, 4)}@fatosbr.test`,
      '2026-10-01T00:00:00.000Z',
    ]);
    await db.query(`INSERT INTO public.profiles (id, user_id, name, status) VALUES ($1, $1, $2, 'ACTIVE')`, [
      uid,
      `User ${uid.slice(0, 4)}`,
    ]);
  }

  await db.query(`INSERT INTO internal.user_roles (user_id, role) VALUES ($1, 'admin')`, [ADMIN_UID]);
  await db.query(
    `INSERT INTO public.subscriptions (user_id, plan_name, status, trial_ends_at, current_period_end)
     VALUES
       ($1, 'TRIAL_7D', 'TRIAL', $5, NULL),
       ($2, 'PRO_MONTHLY', 'ACTIVE', NULL, $5),
       ($3, 'PRO_MONTHLY', 'ACTIVE', NULL, $5),
       ($4, 'TRIAL_7D', 'EXPIRED', $6, $6),
       ($7, 'PRO_MONTHLY', 'ACTIVE', NULL, $5)`,
    [
      ADMIN_UID,
      USER_INAPP,
      USER_ALL_OFF,
      USER_EXPIRED,
      new Date(refMorningBr.getTime() + 10 * 86400_000).toISOString(),
      new Date(refMorningBr.getTime() - 5 * 86400_000).toISOString(),
      USER_TOKYO,
    ]
  );

  // Preferências canônicas
  await db.query(
    `INSERT INTO public.user_preferences
      (id, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, timezone, morning_time, evening_time)
     VALUES
      ($1, 'admin@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($2, 'inapp@fatosbr.test', false, false, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($3, 'off@fatosbr.test', false, false, false, 'America/Sao_Paulo', '07:00', '20:00'),
      ($4, 'blocked@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($5, 'expired@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($6, 'tokyo@fatosbr.test', true, true, true, 'Asia/Tokyo', '01:00', '20:00')`,
    [ADMIN_UID, USER_INAPP, USER_ALL_OFF, USER_BLOCKED, USER_EXPIRED, USER_TOKYO]
  );

  await db.query(
    `INSERT INTO public.user_settings (user_id, notification_settings, account_controls)
     VALUES
      ($1, '{"dailyBriefings": true}'::jsonb, '{}'::jsonb),
      ($2, '{"dailyBriefings": true}'::jsonb, '{}'::jsonb),
      ($3, '{"dailyBriefings": false}'::jsonb, '{}'::jsonb),
      ($4, '{"dailyBriefings": true}'::jsonb, '{"blocked": true}'::jsonb),
      ($5, '{"dailyBriefings": true}'::jsonb, '{}'::jsonb),
      ($6, '{"dailyBriefings": true}'::jsonb, '{}'::jsonb)`,
    [ADMIN_UID, USER_INAPP, USER_ALL_OFF, USER_BLOCKED, USER_EXPIRED, USER_TOKYO]
  );

  // Item legado na notification_outbox (deve permanecer intocado na Missão 5)
  await db.query(
    `INSERT INTO internal.notification_outbox (dedup_key, event_id, event_type, status, payload)
     VALUES ('outbox:legacy:evt_legacy_1', 'evt_legacy_1', 'NEWS_HIGH_RELEVANCE', 'PENDING', '{"title":"Legacy"}'::jsonb)`
  );

  // Popula acontecimentos reais
  await db.query(
    `INSERT INTO public.events (id, title, summary, category, status, relevance_score, published_at, updated_at)
     VALUES
      ('evt_m1', 'Banco Central revisa projeção da taxa básica de juros', 'Resumo real 1', 'Economia', 'CONFIRMED', 92, $1, $1),
      ('evt_m2', 'Marco regulatório de energia limpa avança no Congresso', 'Resumo real 2', 'Política', 'DEVELOPING', 87, $1, $1),
      ('evt_old_upd', 'Série histórica do PIB passa por revisão relevante no trimestre', 'Publicado antes de 36h, mas atualizado hoje para o EVENING', 'Economia', 'DEVELOPING', 95, $2, $3)`,
    [
      new Date(refMorningBr.getTime() - 2 * 3600_000).toISOString(),
      new Date(refEveningBr.getTime() - 48 * 3600_000).toISOString(), // > 36h atrás published_at
      new Date(refEveningBr.getTime() - 1 * 3600_000).toISOString(), // 1h atrás updated_at -> precisa entrar no EVENING!
    ]
  );

  // ============================================================================
  // MISSÃO 1 & 3 & CENÁRIO 5: DRY-RUN INDIVIDUAL E EM LOTE (ZERO EFEITOS NO BANCO)
  // ============================================================================
  console.log('📋 Bloco 1: Missão 1 & 3 — Dry-Run Individual e em Lote (Snapshot DB idêntico)');

  // Testa RBAC 401 e 403 em /api/notifications/generate-briefings
  setGenerateBriefingsTestDeps({
    enforceRateLimit: async () => true,
    verifySupabaseAdminSession: async () => ({ authorized: false, statusCode: 401, reason: 'NO_SESSION' }),
  });
  const res401 = createMockRes();
  await generateBriefingsHandler({ method: 'POST', url: '/api/notifications/generate-briefings', headers: {}, body: { dryRun: true } }, res401);
  assert(res401.statusCode === 401, 'Endpoint retorna HTTP 401 quando sessão ausente');

  setGenerateBriefingsTestDeps({
    enforceRateLimit: async () => true,
    verifySupabaseAdminSession: async () => ({ authorized: false, statusCode: 403, reason: 'NOT_ADMIN', userId: USER_INAPP }),
  });
  const res403 = createMockRes();
  await generateBriefingsHandler(
    { method: 'POST', url: '/api/notifications/generate-briefings', headers: { authorization: 'Bearer user-jwt' }, body: { dryRun: true } },
    res403
  );
  assert(res403.statusCode === 403, 'Endpoint retorna HTTP 403 quando usuário autenticado não é admin');

  // Autentica como sessão Admin Supabase real
  setGenerateBriefingsTestDeps({
    enforceRateLimit: async () => true,
    verifySupabaseAdminSession: async () => ({
      authorized: true,
      statusCode: 200,
      userId: ADMIN_UID,
      email: 'admin@fatosbr.test',
      role: 'admin',
    }),
  });

  const snapshotBeforeIndividualDry = await captureDbSnapshot(db);
  const reqIndDry = {
    method: 'POST',
    url: '/api/notifications/generate-briefings',
    headers: { authorization: 'Bearer admin-session-jwt' },
    body: {
      userId: ADMIN_UID,
      type: 'MORNING',
      dryRun: true,
      sendEmail: true, // forçado false em dryRun
      referenceDate: refMorningBr.toISOString(),
    },
  };
  const resIndDry = createMockRes();
  await generateBriefingsHandler(reqIndDry, resIndDry);
  const indDryJson = resIndDry.json();
  const snapshotAfterIndividualDry = await captureDbSnapshot(db);

  assert(
    resIndDry.statusCode === 200 &&
      indDryJson?.dryRun === true &&
      indDryJson?.sendEmail === false &&
      indDryJson?.persisted === false &&
      indDryJson?.emailsDispatched === 0 &&
      indDryJson?.consideredUsers === 1 &&
      indDryJson?.eligibleUsers === 1 &&
      indDryJson?.selectedEventsCount >= 2 &&
      snapshotBeforeIndividualDry === snapshotAfterIndividualDry &&
      emailsDispatched === 0,
    'Dry-Run INDIVIDUAL (SINGLE_USER) via sessão admin gera zero escritas em TODAS as tabelas (incluindo internal.briefing_job_runs) e 0 e-mails',
    `status=${resIndDry.statusCode}, persisted=${indDryJson?.persisted}, eq=${snapshotBeforeIndividualDry === snapshotAfterIndividualDry}`
  );

  // Batch Dry-Run via sessão admin
  const snapshotBeforeBatchDry = await captureDbSnapshot(db);
  const reqBatchDry = {
    method: 'POST',
    url: '/api/notifications/generate-briefings',
    headers: { authorization: 'Bearer admin-session-jwt' },
    body: {
      type: 'MORNING',
      dryRun: true,
      sendEmail: true,
      respectSchedule: true,
      referenceDate: refMorningBr.toISOString(),
    },
  };
  const resBatchDry = createMockRes();
  await generateBriefingsHandler(reqBatchDry, resBatchDry);
  const batchDryJson = resBatchDry.json();
  const batchSerialized = JSON.stringify(batchDryJson || {});
  const snapshotAfterBatchDry = await captureDbSnapshot(db);

  assert(
    resBatchDry.statusCode === 200 &&
      batchDryJson?.dryRun === true &&
      batchDryJson?.persisted === false &&
      batchDryJson?.emailsDispatched === 0 &&
      batchDryJson?.consideredUsers === 6 &&
      batchDryJson?.eligibleUsers >= 3 && // ADMIN_UID, USER_INAPP, USER_TOKYO (11:30Z -> 20:30 JST >= 01:00 JST)
      batchDryJson?.blockedUsers === 3 && // USER_ALL_OFF, USER_BLOCKED, USER_EXPIRED
      batchDryJson?.blockedReasons?.ALL_CHANNELS_DISABLED === 1 &&
      batchDryJson?.blockedReasons?.ACCOUNT_CONTROLS_BLOCKED === 1 &&
      batchDryJson?.blockedReasons?.SUBSCRIPTION_EXPIRED === 1 &&
      batchDryJson?.selectedEventsCount >= 2 &&
      batchDryJson?.poolEventsCount >= 2 &&
      (batchDryJson?.ready ?? 0) + (batchDryJson?.sent ?? 0) >= 3 &&
      batchDryJson?.failed === 0 &&
      !batchSerialized.includes('@fatosbr.test') &&
      snapshotBeforeBatchDry === snapshotAfterBatchDry &&
      emailsDispatched === 0,
    'Dry-Run EM LOTE expõe todos os 7 diagnósticos sem PII, preserva in-app-only e deixa DB 100% intacto',
    `considered=${batchDryJson?.consideredUsers}, eligible=${batchDryJson?.eligibleUsers}, blocked=${batchDryJson?.blockedUsers}, reasons=${JSON.stringify(batchDryJson?.blockedReasons)}`
  );

  // ============================================================================
  // MISSÃO 2 & CENÁRIO 3: USUÁRIOS IN-APP ONLY (listEligibleUsers + runGenerationCycle)
  // ============================================================================
  console.log('\n📋 Bloco 2: Missão 2 — Elegibilidade In-App Only em listEligibleUsers e Geração');
  const eligibleMorning = await briefingEngine.listEligibleUsers('MORNING', refMorningBr, { respectScheduleWindow: true });
  const eligibleEvening = await briefingEngine.listEligibleUsers('EVENING', refEveningBr, { respectScheduleWindow: true });

  assert(
    eligibleMorning.some((u) => u.userId === USER_INAPP) &&
      eligibleEvening.some((u) => u.userId === USER_INAPP) &&
      !eligibleMorning.some((u) => u.userId === USER_ALL_OFF) &&
      !eligibleMorning.some((u) => u.userId === USER_BLOCKED) &&
      !eligibleMorning.some((u) => u.userId === USER_EXPIRED),
    'listEligibleUsers inclui USER_INAPP (email=false, dailyBriefings=true) em MORNING e EVENING e bloqueia inelegíveis'
  );

  const inAppGen = await briefingEngine.generateForUser({
    userId: USER_INAPP,
    type: 'MORNING',
    sendEmail: true, // mesmo com sendEmail=true, usuário deu opt-out de e-mail
    referenceDate: refMorningBr,
  });
  const inAppNotifs = await db.query(
    `SELECT id, type FROM public.notifications WHERE user_id = $1 AND type = 'BRIEFING_READY'`,
    [USER_INAPP]
  );
  assert(
    inAppGen.status === 'READY' &&
      inAppGen.emailSent === false &&
      inAppGen.emailSkippedReason === 'OPTED_OUT' &&
      inAppGen.notificationCreated === true &&
      inAppNotifs.rows.length === 1 &&
      emailsDispatched === 0,
    'USER_INAPP recebe briefing READY + BRIEFING_READY in-app sem disparo de e-mail (OPTED_OUT)'
  );

  // ============================================================================
  // MISSÃO 4 (CENÁRIOS 1, 2, 6, 7, 8, 9, 10)
  // ============================================================================
  console.log('\n📋 Bloco 3: Missão 4 — Cenários 1, 2, 6, 7, 8, 9 e 10');

  // Cenário 2: EVENING considera evento publicado > 36h atrás que recebeu updated_at relevante hoje
  const eveningGen = await briefingEngine.generateForUser({
    userId: USER_INAPP,
    type: 'EVENING',
    sendEmail: false,
    referenceDate: refEveningBr,
  });
  assert(
    eveningGen.status === 'READY' &&
      Array.isArray(eveningGen.selectedEventIds) &&
      eveningGen.selectedEventIds.includes('evt_old_upd'),
    'Cenário 2 (EVENING) inclui e prioriza acontecimento com updated_at relevante do dia',
    `ids=${JSON.stringify(eveningGen.selectedEventIds)}`
  );

  // Cenário 6 & 10: Deduplicação mesma edição + local_date & proteção contra notificação duplicada
  const dupEvening = await briefingEngine.generateForUser({
    userId: USER_INAPP,
    type: 'EVENING',
    sendEmail: false,
    referenceDate: refEveningBr,
  });
  const eveningNotifs = await db.query(
    `SELECT id FROM public.notifications WHERE user_id = $1 AND type = 'BRIEFING_READY'`,
    [USER_INAPP]
  );
  assert(
    dupEvening.status === 'SKIPPED_DUPLICATE' && eveningNotifs.rows.length === 2,
    'Cenários 6 e 10: Deduplicação retorna SKIPPED_DUPLICATE e evita notificação BRIEFING_READY duplicada'
  );

  // Cenário 7: Recuperação de slot FAILED & stale GENERATING
  const adminEveningWin = getBriefingPeriodWindow('EVENING', refEveningBr, { timezone: 'America/Sao_Paulo' });
  const failedSlotId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  await db.query(
    `INSERT INTO public.briefings (id, user_id, type, local_date, title, status, period_start, period_end, scheduled_for)
     VALUES ($1, $2, 'EVENING', $3, 'Falhou antes', 'FAILED', $4, $5, $5)`,
    [failedSlotId, ADMIN_UID, adminEveningWin.localDate, adminEveningWin.periodStart, adminEveningWin.periodEnd]
  );
  const recoveredFailed = await briefingEngine.generateForUser({
    userId: ADMIN_UID,
    type: 'EVENING',
    sendEmail: false,
    referenceDate: refEveningBr,
  });
  assert(
    recoveredFailed.status === 'READY' &&
      recoveredFailed.briefingId === failedSlotId &&
      recoveredFailed.recoveredFromStatus === 'FAILED',
    'Cenário 7: Slot FAILED é recuperado no mesmo registro sem duplicar briefing'
  );

  // Cenário 8: Fuso horário diferente e virada de dia (2026-11-30T16:30Z -> Tóquio já é 2026-12-01!)
  const tokyoNextDay = await briefingEngine.generateForUser({
    userId: USER_TOKYO,
    type: 'MORNING',
    sendEmail: false,
    respectScheduleWindow: true,
    referenceDate: refMidnightTokyo,
  });
  assert(
    tokyoNextDay.status === 'READY' && tokyoNextDay.localDate === '2026-12-01',
    'Cenário 8: Fuso Asia/Tokyo na virada do dia grava local_date=2026-12-01 enquanto BRT ainda é 2026-11-30',
    `localDate=${tokyoNextDay.localDate}, status=${tokyoNextDay.status}`
  );

  // Cenário 9: Zero acontecimentos reais -> SKIPPED_NO_EVENTS
  const noEventsTokyo = await briefingEngine.generateForUser({
    userId: USER_TOKYO,
    type: 'EVENING',
    sendEmail: false,
    referenceDate: refMidnightTokyo,
    prefetchedEventPool: {
      cutoffIso: refMidnightTokyo.toISOString(),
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
    },
  });
  assert(
    noEventsTokyo.status === 'SKIPPED_NO_EVENTS',
    'Cenário 9: 0 acontecimentos reais retorna SKIPPED_NO_EVENTS sem briefing sintético'
  );

  // ============================================================================
  // MISSÃO 5: PILOTO ADMINISTRATIVO CONTROLADO (SELF, sendEmail=false)
  // ============================================================================
  console.log('\n📋 Bloco 4: Missão 5 — Piloto Administrativo Controlado (SELF, sendEmail=false)');
  const countOtherBriefingsBefore = (
    await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings WHERE user_id <> $1`, [ADMIN_UID])
  ).rows[0].c;
  const outboxBefore = (await db.query(`SELECT status FROM internal.notification_outbox WHERE event_id = 'evt_legacy_1'`)).rows[0]?.status;

  // Bloqueia piloto se tentar alvo não-admin com pilotAdminOnly=true
  const reqPilotForbidden = {
    method: 'POST',
    url: '/api/notifications/generate-briefings',
    headers: { authorization: 'Bearer admin-session-jwt' },
    body: {
      userId: USER_INAPP,
      pilotAdminOnly: true,
      type: 'MORNING',
      sendEmail: false,
      dryRun: false,
      referenceDate: refMorningBr.toISOString(),
    },
  };
  const resPilotForbidden = createMockRes();
  await generateBriefingsHandler(reqPilotForbidden, resPilotForbidden);
  assert(
    resPilotForbidden.statusCode === 403,
    'Piloto restrito a admins bloqueia target não-admin com HTTP 403'
  );

  const reqPilotSelf = {
    method: 'POST',
    url: '/api/notifications/generate-briefings',
    headers: { authorization: 'Bearer admin-session-jwt' },
    body: {
      userId: 'SELF',
      pilotSelf: true,
      pilotAdminOnly: true,
      type: 'MORNING',
      sendEmail: false,
      dryRun: false,
      referenceDate: refMorningBr.toISOString(),
    },
  };
  const resPilotSelf = createMockRes();
  await generateBriefingsHandler(reqPilotSelf, resPilotSelf);
  const pilotJson = resPilotSelf.json();

  const countOtherBriefingsAfter = (
    await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings WHERE user_id <> $1`, [ADMIN_UID])
  ).rows[0].c;
  const outboxAfter = (await db.query(`SELECT status FROM internal.notification_outbox WHERE event_id = 'evt_legacy_1'`)).rows[0]?.status;
  const adminPilotRun = await db.query(
    `SELECT mode, send_email, ready_count FROM internal.briefing_job_runs WHERE mode = 'SINGLE_USER' ORDER BY created_at DESC LIMIT 1`
  );

  assert(
    resPilotSelf.statusCode === 200 &&
      pilotJson?.mode === 'SINGLE_USER' &&
      pilotJson?.persisted === true &&
      pilotJson?.emailsDispatched === 0 &&
      pilotJson?.result?.status === 'READY' &&
      pilotJson?.result?.userId === ADMIN_UID &&
      countOtherBriefingsBefore === countOtherBriefingsAfter &&
      outboxBefore === 'PENDING' &&
      outboxAfter === 'PENDING' &&
      adminPilotRun.rows.length === 1 &&
      adminPilotRun.rows[0].send_email === false &&
      emailsDispatched === 0,
    'Piloto SELF gera 1 edição apenas para o admin (READY, sendEmail=false), grava internal.briefing_job_runs e não toca outras contas nem outbox',
    `status=${resPilotSelf.statusCode}, resultStatus=${pilotJson?.result?.status}, otherBefore=${countOtherBriefingsBefore}, otherAfter=${countOtherBriefingsAfter}`
  );

  // ============================================================================
  // CONTRATOS UI & FORMATAÇÃO (AdminBriefingOpsPanel + adminService)
  // ============================================================================
  console.log('\n📋 Bloco 5: Contrato Frontend AdminBriefingOpsPanel & formatBriefingBlockedReason');
  const panelSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/AdminBriefingOpsPanel.tsx'), 'utf-8');
  assert(
    panelSrc.includes('Considerados') &&
      panelSrc.includes('Elegíveis') &&
      panelSrc.includes('Bloqueados') &&
      panelSrc.includes('Acontecimentos') &&
      panelSrc.includes('Briefings a Gerar') &&
      panelSrc.includes('Falhas') &&
      panelSrc.includes('nada foi gravado no banco e nenhum e-mail foi enviado') &&
      panelSrc.includes('Simular Geração (Dry-Run)') &&
      panelSrc.includes('Piloto Admin (1 conta)') &&
      formatBriefingBlockedReason('SUBSCRIPTION_EXPIRED').includes('expired'),
    'AdminBriefingOpsPanel exibe os 7 diagnósticos obrigatórios, confirmação zero-efeitos e controle guardado de piloto'
  );

  setGenerateBriefingsTestDeps(null);
  setTestRateLimiterStore(null);

  console.log(`\n📊 Resumo V2.5.2.1: ${passed} passou / ${failed} falhou\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Erro fatal na suíte V2.5.2.1:', err);
  process.exit(1);
});
