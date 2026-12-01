/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.5.3 — SUÍTE DE AUTOMAÇÃO, SCHEDULER, GOVERNANÇA E OPERAÇÕES DO BRIEFING ENGINE
 *
 * Valida integralmente os 25 cenários obrigatórios em ambiente PostgreSQL isolado (PGlite WASM):
 *  1. Workflow GitHub Actions: dryRun=true / sendEmail=false padrão fail-closed, dual gate de vars, zero logs brutos/PII.
 *  2. Endpoint /api/notifications/generate-briefings bloqueia lote real (403 BRIEFING_AUTOMATION_DISABLED) sem flag de servidor.
 *  3. Endpoint força sendEmail=false (emailBlockedByFlag=true) quando BRIEFING_EMAIL_DISPATCH_ENABLED != 'true'.
 *  4. Endpoint assume dryRun=true por padrão quando omitido (zero escritas no banco).
 *  5. Validação estrita de entrada HTTP 400 (type, booleanos, numeric params).
 *  6. Cron workflow '0 * * * *', vercel.json intacto ('0 10 * * *') e exatamente 8 funções Serverless em api/.
 *  7. Execução AUTO multi-fuso (America/Sao_Paulo, America/Manaus, Europe/Lisbon, Asia/Tokyo, America/Los_Angeles).
 *  8. Respeito a fim de semana (weekend_edition=false vs true) no fuso local e em datas históricas recuperadas.
 *  9. Recuperação limitada de edição perdida entre dias (recoverMissedEditions=true) sem sobrescrever edições de hoje.
 * 10. Recuperação exclui edições além de missedRecoveryMaxAgeHours e evita duplicar eventIds entregues recentemente.
 * 11. Fila justa determinística + paginação por cursor / checkpoint até drenar todos os 6 usuários sem starvation.
 * 12. Corte por orçamento de tempo (timeBudgetMs / stoppedByTimeBudget) grava cursor/checkpoint e retorna hasMore=true + nextCursor.
 * 13. Contenção de lock distribuído (409) e indisponibilidade de lock store fail-closed (503) + liberação em finally.
 * 14. Isolamento de falhas por usuário dentro do ciclo em lote: exceção em 1 conta não aborta demais usuários.
 * 15. Separação estrita entre entrega In-App (READY + BRIEFING_READY) e envio por e-mail bloqueado.
 * 16. Resend retryable (429/500 -> ACCEPTED/SENT) vs permanente (400/422 -> encerra retry sem next_retry_at).
 * 17. Pausa emergencial persistida (POST pause -> HTTP 423 BRIEFING_SCHEDULER_PAUSED -> POST resume libera).
 * 18. Flags críticas imutáveis via browser/UI (POST set_server_flags -> HTTP 403 SERVER_FLAG_IMMUTABLE_FROM_UI).
 * 19. RBAC estrito (401 sem token, 403 não-admin) em /api/admin/briefings-ops e /api/notifications/generate-briefings.
 * 20. Snapshot GET /api/admin/briefings-ops retorna telemetria V2.5.3 completa (schedulerState, warnings, atrasos) sem PII.
 * 21. Reprocessamento administrativo de briefings em FAILED / GENERATING travado (POST retry_failed_briefings confirm:true).
 * 22. Outbox legada (internal.notification_outbox) e notificações antigas permanecem 100% intactas.
 * 23. Contratos UI/frontend (AdminBriefingOpsPanel + adminService + .env.example).
 * 24. Idempotência da migração V2.5.3 + RLS e privilégios mínimos (REVOKE ALL -> apenas service_role).
 * 25. Rollback V2.5.3 (20261201000001_rollback) remove estruturas novas e restaura V2.5.2 preservando dados existentes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

import {
  briefingEngine,
  evaluateMissedEditionCandidate,
  setBriefingEngineTestDeps,
} from '../api/_lib/briefingEngine.js';
import generateBriefingsHandler, {
  setGenerateBriefingsTestDeps,
} from '../api/_lib/handlers/notifications/generateBriefings.js';
import briefingsOpsHandler, {
  setBriefingsOpsTestDeps,
} from '../api/_lib/handlers/admin/briefingsOps.js';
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
      op: 'select' | 'insert' | 'update' | 'delete';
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
          if (orParts.length > 0) parts.push(`(${orParts.join(' OR ')})`);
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
              return v !== null && typeof v === 'object' && !(v instanceof Date)
                ? JSON.stringify(v)
                : v;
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
    'supabase/migrations/20261201000001_v2_5_3_scheduler_operations.sql',
  ];

  for (const mf of migrationFiles) {
    const sql = fs.readFileSync(path.resolve(process.cwd(), mf), 'utf-8');
    await db.exec(sql);
  }

  return db;
}

function listAllApiFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name.startsWith('_')) continue;
      results.push(...listAllApiFiles(fullPath));
    } else if (entry.isFile() && /\.(ts|js)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

async function main() {
  process.env.NODE_ENV = 'test';
  process.env.FATOSBR_TEST_MODE = 'true';
  console.log('\n🚀 FATOSBR V2.5.3 — SUÍTE DE AUTOMAÇÃO, SCHEDULER, GOVERNANÇA E OPERAÇÕES\n');

  const prevEnv = {
    CRON_SECRET: process.env.CRON_SECRET,
    ADMIN_SECRET: process.env.ADMIN_SECRET,
    BRIEFING_AUTOMATION_ENABLED: process.env.BRIEFING_AUTOMATION_ENABLED,
    BRIEFING_EMAIL_DISPATCH_ENABLED: process.env.BRIEFING_EMAIL_DISPATCH_ENABLED,
  };
  delete process.env.BRIEFING_AUTOMATION_ENABLED;
  delete process.env.BRIEFING_EMAIL_DISPATCH_ENABLED;
  process.env.CRON_SECRET = 'v253_cron_secret_test';

  const db = await setupIsolatedDatabase();
  const sb = createPgSupabaseAdapter(db);
  const executeSql = async (sql: string, params: any[] = []) => {
    const res = await db.query(sql, params);
    return { rows: res.rows || [], rowCount: res.affectedRows ?? res.rows?.length ?? 0 };
  };

  // Seed usuários com UUIDs ordenados determinísticos
  const ADMIN_UID = '00000000-0000-4000-8000-000000000000';
  const NORMAL_UID = '00000000-0000-4000-8000-000000000999';
  const U1_BR = '00000000-0000-4000-8000-000000000101'; // Sao_Paulo 07:00
  const U2_MANAUS = '00000000-0000-4000-8000-000000000102'; // America/Manaus
  const U3_LISBON = '00000000-0000-4000-8000-000000000103'; // Europe/Lisbon
  const U4_TOKYO = '00000000-0000-4000-8000-000000000104'; // Asia/Tokyo
  const U5_LA = '00000000-0000-4000-8000-000000000105'; // America/Los_Angeles
  const U6_INAPP = '00000000-0000-4000-8000-000000000106'; // Sao_Paulo in-app only
  const U_FAIL = '00000000-0000-4000-8000-000000000107'; // Fault isolation test user

  const futurePeriod = new Date(Date.now() + 30 * 86400 * 1000).toISOString();

  await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2), ($3, $4)`, [
    ADMIN_UID,
    'admin-secret@fatosbr.local',
    NORMAL_UID,
    'reader-secret@fatosbr.local',
  ]);
  await db.query(`INSERT INTO internal.user_roles (user_id, role) VALUES ($1, 'admin')`, [ADMIN_UID]);

  const userSeeds = [
    { id: U1_BR, email: 'u1-br@fatosbr.local', tz: 'America/Sao_Paulo', m: '07:00', e: '20:00', wkend: false, mOn: true, eOn: true, daily: true },
    { id: U2_MANAUS, email: 'u2-manaus@fatosbr.local', tz: 'America/Manaus', m: '06:00', e: '19:00', wkend: false, mOn: true, eOn: true, daily: true },
    { id: U3_LISBON, email: 'u3-lisbon@fatosbr.local', tz: 'Europe/Lisbon', m: '08:00', e: '19:00', wkend: false, mOn: true, eOn: true, daily: true },
    { id: U4_TOKYO, email: 'u4-tokyo@fatosbr.local', tz: 'Asia/Tokyo', m: '07:00', e: '18:00', wkend: true, mOn: true, eOn: true, daily: true },
    { id: U5_LA, email: 'u5-la@fatosbr.local', tz: 'America/Los_Angeles', m: '07:00', e: '18:00', wkend: false, mOn: true, eOn: true, daily: true },
    { id: U6_INAPP, email: null, tz: 'America/Sao_Paulo', m: '07:00', e: '20:00', wkend: true, mOn: false, eOn: false, daily: true },
  ];

  for (const u of userSeeds) {
    await db.query(
      `INSERT INTO public.profiles (id, user_id, name, status, is_active) VALUES ($1, $1, $2, 'ACTIVE', TRUE)`,
      [u.id, `User ${u.id.slice(-3)}`]
    );
    await db.query(
      `INSERT INTO public.subscriptions (user_id, plan_name, status, current_period_end) VALUES ($1, 'PRO_MENSAL', 'ACTIVE', $2)`,
      [u.id, futurePeriod]
    );
    await db.query(
      `INSERT INTO public.user_preferences (id, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, timezone, morning_time, evening_time)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [u.id, u.email, u.mOn, u.eOn, u.wkend, u.tz, u.m, u.e]
    );
    await db.query(
      `INSERT INTO public.user_settings (user_id, notification_settings, timezone, morning_time, evening_time)
       VALUES ($1, $2::jsonb, $3, $4, $5)`,
      [u.id, JSON.stringify({ dailyBriefings: u.daily }), u.tz, u.m, u.e]
    );
  }

  // Legacy outbox & notification (devem ficar intocados em toda a execução)
  await db.query(
    `INSERT INTO internal.notification_outbox (event_id, event_type, dedup_key, payload, status)
     VALUES ('evt_legacy_175', 'NEW_EVENT', 'legacy:v253:175', '{"title":"Legado outbox"}'::jsonb, 'PENDING')`
  );
  await db.query(
    `INSERT INTO public.notifications (user_id, type, title, body, event_id, category)
     VALUES ($1, 'NEWS_HIGH_RELEVANCE', 'Alerta antigo', 'Corpo preservado', 'evt_old_keep', 'economia')`,
    [U1_BR]
  );

  // Seed acontecimentos reais para 2026-11-30 / 2026-12-01 (inclui 8 eventos distintos)
  const srcId = '55555555-5555-4555-8555-555555555555';
  await db.query(
    `INSERT INTO public.news_sources (id, name, slug, domain, authority_score)
     VALUES ($1, 'Agência Brasil', 'agencia-brasil', 'agenciabrasil.ebc.com.br', 92)`,
    [srcId]
  );
  const baseEvents = [
    { id: 'evt_v253_1', title: 'Banco Central publica ata com projeções de inflação', cat: 'Economia', score: 94, pub: '2026-12-01T08:30:00.000Z' },
    { id: 'evt_v253_2', title: 'Senado vota marco regulatório de energia limpa', cat: 'Política', score: 90, pub: '2026-12-01T07:40:00.000Z' },
    { id: 'evt_v253_3', title: 'ANP anuncia revisão nas regras de distribuição de gás', cat: 'Energia', score: 87, pub: '2026-12-01T06:20:00.000Z' },
    { id: 'evt_v253_4', title: 'Porto de Santos registra recorde de exportações de soja', cat: 'Agronegócio', score: 84, pub: '2026-12-01T04:10:00.000Z' },
    { id: 'evt_v253_5', title: 'Ministério da Fazenda detalha cronograma do Drex', cat: 'Finanças', score: 82, pub: '2026-11-30T21:30:00.000Z' },
    { id: 'evt_v253_6', title: 'Balança comercial supera US$ 7 bilhões no mês', cat: 'Economia', score: 80, pub: '2026-11-30T20:15:00.000Z' },
    { id: 'evt_v253_7', title: 'Conselho Monetário aprova ajuste técnico no crédito rural', cat: 'Agronegócio', score: 78, pub: '2026-11-30T19:00:00.000Z' },
    { id: 'evt_v253_8', title: 'Indústria automotiva amplia investimentos em híbridos flex', cat: 'Indústria', score: 76, pub: '2026-11-30T18:00:00.000Z' },
  ];
  for (const ev of baseEvents) {
    await db.query(
      `INSERT INTO public.events (id, title, slug, summary, why_it_matters, category, status, relevance_score, article_count, published_at, updated_at)
       VALUES ($1, $2, $1, $3, $4, $5, 'CONFIRMED', $6, 3, $7::timestamptz, $7::timestamptz)`,
      [
        ev.id,
        ev.title,
        `Resumo objetivo sobre ${ev.title}.`,
        `Impacto institucional e econômico de ${ev.title}.`,
        ev.cat,
        ev.score,
        ev.pub,
      ]
    );
    const artId = `66666666-6666-4666-8666-66666666660${ev.id.slice(-1)}`;
    await db.query(
      `INSERT INTO public.articles (id, source_id, canonical_url, url, title, published_at)
       VALUES ($1, $2, $3, $3, $4, $5::timestamptz)`,
      [artId, srcId, `https://agenciabrasil.ebc.com.br/${ev.id}`, ev.title, ev.pub]
    );
    await db.query(`INSERT INTO public.event_articles (event_id, article_id) VALUES ($1, $2)`, [ev.id, artId]);
  }

  let emailsDispatchedMock = 0;
  let resendForceMode: 'NONE' | 'RETRYABLE_500' | 'PERMANENT_422' | 'RECOVER_AFTER_1' = 'NONE';
  let resendAttemptsSeen = 0;

  const mockFetchFn = (async (url: any, init: any) => {
    if (String(url).includes('resend.com/emails')) {
      resendAttemptsSeen++;
      if (resendForceMode === 'RETRYABLE_500') {
        return new Response(JSON.stringify({ message: 'Transient Resend 500' }), { status: 500 });
      }
      if (resendForceMode === 'RECOVER_AFTER_1' && resendAttemptsSeen === 1) {
        return new Response(JSON.stringify({ message: 'Rate limited 429' }), { status: 429 });
      }
      if (resendForceMode === 'PERMANENT_422') {
        return new Response(JSON.stringify({ message: 'Invalid recipient payload 422' }), { status: 422 });
      }
      emailsDispatchedMock++;
      return new Response(JSON.stringify({ id: `re_msg_${emailsDispatchedMock}_${resendAttemptsSeen}` }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  const mockGetServerKeys = () => ({ GEMINI: 'test', RESEND: 're_test_v253_key' });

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
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
  });

  // ============================================================================
  // CENÁRIO 1: WORKFLOW GITHUB ACTIONS + ARQUITETURA VERCEL HOBBY (1..6)
  // ============================================================================
  console.log('📋 Cenário 1-6: Workflow GitHub Actions, flags fail-closed, validação HTTP e Vercel Hobby');

  const workflowYml = fs.readFileSync(
    path.resolve(process.cwd(), '.github/workflows/briefing-scheduler.yml'),
    'utf-8'
  );
  const vercelJson = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf-8'));
  const apiFiles = listAllApiFiles(path.resolve(process.cwd(), 'api'));

  assert(
    workflowYml.includes("cron: '0 * * * *'") &&
      workflowYml.includes("default: 'true'") &&
      workflowYml.includes("default: 'false'") &&
      workflowYml.includes('vars.BRIEFING_SCHEDULER_ENABLED') &&
      workflowYml.includes('vars.BRIEFING_REAL_RUN_ENABLED') &&
      workflowYml.includes('vars.BRIEFING_EMAIL_ENABLED') &&
      !workflowYml.includes('cat /tmp/briefing-response.json') &&
      workflowYml.includes('HAS_MORE') &&
      workflowYml.includes('NEXT_CURSOR'),
    '1. Workflow GitHub Actions possui defaults fail-closed (dryRun=true, sendEmail=false), dual vars, loop de cursor e zero cat bruto'
  );

  assert(
    Array.isArray(vercelJson.crons) &&
      vercelJson.crons.length === 1 &&
      vercelJson.crons[0].schedule === '0 10 * * *' &&
      apiFiles.length === 8,
    '6. vercel.json intacto (1 cron diário 0 10 * * *) e exatamente 8 funções serverless em api/',
    `apiFiles=${apiFiles.length}`
  );

  setGenerateBriefingsTestDeps({
    verifySupabaseAdminSession: async (req: any) => {
      const token = String(req?.headers?.authorization || '').replace('Bearer ', '').trim();
      if (token === 'admin-jwt') return { authorized: true, statusCode: 200, userId: ADMIN_UID };
      if (token === 'user-jwt') return { authorized: false, statusCode: 403, userId: NORMAL_UID };
      return { authorized: false, statusCode: 401 };
    },
    enforceRateLimit: async () => true,
  });

  // Cenário 2: Lote real bloqueado quando BRIEFING_AUTOMATION_ENABLED != 'true'
  const resBlockedAuto = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'AUTO', dryRun: false, sendEmail: true, referenceDate: '2026-12-01T10:30:00.000Z' },
    },
    resBlockedAuto
  );
  const blockedAutoJson = resBlockedAuto.json();
  const briefingsCountAfterBlock = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings`)).rows[0].c;
  assert(
    resBlockedAuto.statusCode === 403 &&
      blockedAutoJson?.error === 'BRIEFING_AUTOMATION_DISABLED' &&
      blockedAutoJson?.persisted === false &&
      blockedAutoJson?.emailsDispatched === 0 &&
      briefingsCountAfterBlock === 0 &&
      emailsDispatchedMock === 0,
    '2. Endpoint bloqueia ciclo real (HTTP 403 BRIEFING_AUTOMATION_DISABLED) quando BRIEFING_AUTOMATION_ENABLED != true'
  );

  // Cenário 3: Automação habilitada, mas e-mail bloqueado quando BRIEFING_EMAIL_DISPATCH_ENABLED != 'true'
  process.env.BRIEFING_AUTOMATION_ENABLED = 'true';
  delete process.env.BRIEFING_EMAIL_DISPATCH_ENABLED;
  const resEmailFlagOff = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: {
        type: 'MORNING',
        dryRun: false,
        sendEmail: true,
        maxUsers: 1,
        respectSchedule: false,
        referenceDate: '2026-12-01T10:30:00.000Z',
      },
    },
    resEmailFlagOff
  );
  const emailFlagOffJson = resEmailFlagOff.json();
  assert(
    resEmailFlagOff.statusCode === 200 &&
      emailFlagOffJson?.sendEmail === false &&
      emailFlagOffJson?.emailBlockedByFlag === true &&
      emailFlagOffJson?.emailsDispatched === 0 &&
      emailFlagOffJson?.ready === 1 &&
      emailFlagOffJson?.results?.[0]?.emailSkippedReason === 'EMAIL_FLAG_DISABLED' &&
      emailsDispatchedMock === 0,
    '3. Endpoint força sendEmail=false (EMAIL_FLAG_DISABLED) mantendo entrega In-App READY quando BRIEFING_EMAIL_DISPATCH_ENABLED != true',
    `status=${resEmailFlagOff.statusCode} ready=${emailFlagOffJson?.ready} reason=${emailFlagOffJson?.results?.[0]?.emailSkippedReason}`
  );

  // Limpa briefing gerado no cenário 3 para isolamento limpo dos testes seguintes
  await db.query(`DELETE FROM public.briefings`);
  await db.query(`DELETE FROM public.notifications WHERE event_id <> 'evt_old_keep' OR event_id IS NULL`);
  await db.query(`DELETE FROM internal.briefing_job_runs`);

  // Cenário 4: dryRun omitido assume true (0 escritas no banco)
  const resDefaultDry = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'AUTO', referenceDate: '2026-12-01T10:30:00.000Z' },
    },
    resDefaultDry
  );
  const defaultDryJson = resDefaultDry.json();
  assert(
    resDefaultDry.statusCode === 200 &&
      defaultDryJson?.dryRun === true &&
      defaultDryJson?.persisted === false &&
      (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings`)).rows[0].c === 0 &&
      (await db.query(`SELECT COUNT(*)::int AS c FROM internal.briefing_job_runs`)).rows[0].c === 0,
    '4. Endpoint assume dryRun=true por padrão quando omitido (0 escritas no banco)'
  );

  // Cenário 5: Validação estrita de inputs (400)
  const resBadType = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'MADNESS' },
    },
    resBadType
  );
  const resBadBool = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'AUTO', dryRun: 'talvez' },
    },
    resBadBool
  );
  assert(
    resBadType.statusCode === 400 &&
      resBadType.json()?.error === 'INVALID_BRIEFING_TYPE' &&
      resBadBool.statusCode === 400 &&
      resBadBool.json()?.error === 'INVALID_BOOLEAN_FLAG',
    '5. Entradas inválidas (type ou booleano malformado) retornam HTTP 400 fail-closed'
  );

  // ============================================================================
  // CENÁRIO 7-10: MULTI-TIMEZONE AUTO, WEEKEND & MISSED-EDITION RECOVERY
  // ============================================================================
  console.log('📋 Cenário 7-10: Multi-fuso AUTO, regra de fim de semana e recuperação de edições perdidas');

  // 2026-12-01T10:30:00.000Z (Terça-feira):
  // - U1_BR (America/Sao_Paulo UTC-3): 07:30 -> MORNING >= 07:00; EVENING ontem (2026-11-30 20:00) = 11.5h atrás <= 18h!
  // - U2_MANAUS (America/Manaus UTC-4): 06:30 -> MORNING >= 06:00; EVENING ontem (19:00) = 11.5h atrás!
  // - U3_LISBON (Europe/Lisbon UTC+0): 10:30 -> MORNING >= 08:00; EVENING ontem (19:00) = 15.5h atrás!
  // - U4_TOKYO (Asia/Tokyo UTC+9): 19:30 -> MORNING & EVENING (18:00) já passaram hoje!
  // - U5_LA (America/Los_Angeles UTC-8): 02:30 -> MORNING ainda NÃO abriu hoje! EVENING ontem (2026-11-30 18:00 local = 2026-12-01T02:00Z -> só 0.5h atrás)!
  // - U6_INAPP (America/Sao_Paulo): 07:30 -> In-App MORNING hoje + EVENING perdido de ontem!
  const refTueMorningZ = new Date('2026-12-01T10:30:00.000Z');

  // Primeiro: pré-populamos U1_BR com EVENING de 2026-11-30 que já teve evt_v253_5, evt_v253_6 (para testar deduplicação de recovery nos demais e que U1 não recupere slot já entregue!)
  await briefingEngine.generateForUser({
    userId: U1_BR,
    type: 'EVENING',
    dryRun: false,
    sendEmail: false,
    referenceDate: new Date('2026-11-30T23:30:00.000Z'), // 20:30 SP em 2026-11-30
  });
  // Também pré-populamos U3_LISBON com EVENING de 2026-11-30 -> e U5_LA ganha 1 MORNING hoje só se estivesse aberto (para U5_LA ter evento recente entregue hoje antes do recovery de ontem)
  await briefingEngine.generateForUser({
    userId: U5_LA,
    type: 'MORNING',
    dryRun: false,
    sendEmail: false,
    referenceDate: new Date('2026-11-30T16:00:00.000Z'), // 08:00 LA ontem -> entregou MORNING ontem
  });

  const cycleMultiTz = await briefingEngine.runGenerationCycle({
    type: 'AUTO',
    dryRun: false,
    sendEmail: false,
    respectScheduleWindow: true,
    recoverMissedEditions: true,
    missedRecoveryMaxAgeHours: 18,
    referenceDate: refTueMorningZ,
    triggerSource: 'GITHUB_ACTIONS',
  });

  const u1TodayM = await db.query(
    `SELECT local_date::text AS ld, status FROM public.briefings WHERE user_id = $1 AND type = 'MORNING' AND local_date = '2026-12-01'`,
    [U1_BR]
  );
  const u1YestE = await db.query(
    `SELECT COUNT(*)::int AS c FROM public.briefings WHERE user_id = $1 AND type = 'EVENING' AND local_date = '2026-11-30'`,
    [U1_BR]
  );
  const u4TokyoToday = await db.query(
    `SELECT type, status FROM public.briefings WHERE user_id = $1 AND local_date = '2026-12-01' ORDER BY type`,
    [U4_TOKYO]
  );
  const u5LaRecovered = await db.query(
    `SELECT type, local_date::text AS ld, status FROM public.briefings WHERE user_id = $1 AND local_date = '2026-11-30' AND type = 'EVENING'`,
    [U5_LA]
  );
  const u5LaToday = await db.query(
    `SELECT COUNT(*)::int AS c FROM public.briefings WHERE user_id = $1 AND local_date = '2026-12-01'`,
    [U5_LA]
  );

  assert(
    u1TodayM.rows.length === 1 &&
      u1TodayM.rows[0].status === 'READY' &&
      u1YestE.rows[0].c === 1 &&
      u4TokyoToday.rows.length === 2 &&
      u5LaRecovered.rows.length === 1 &&
      u5LaToday.rows[0].c === 0 &&
      (cycleMultiTz.missedRecovered ?? 0) >= 3,
    '7 & 9. Ciclo AUTO multi-fuso entrega horários locais distintos e recupera EVENING perdido de ontem sem sobrescrever hoje ou duplicar slot entregue',
    `u4Tokyo=${u4TokyoToday.rows.length} missedRecovered=${cycleMultiTz.missedRecovered} u5LaToday=${u5LaToday.rows[0].c}`
  );

  // Cenário 8: Regra de fim de semana no fuso local e na data histórica de recovery
  // Domingo 2026-11-29T10:30:00Z (07:30 BRT) -> Sábado 2026-11-28 também foi fim de semana
  const sundayBr = new Date('2026-11-29T10:30:00.000Z');
  const weekendMissedNo = evaluateMissedEditionCandidate(
    { timezone: 'America/Sao_Paulo', morningTime: '07:00', eveningTime: '20:00', weekendEdition: false },
    'EVENING',
    sundayBr,
    18
  );
  const weekendMissedYes = evaluateMissedEditionCandidate(
    { timezone: 'America/Sao_Paulo', morningTime: '07:00', eveningTime: '20:00', weekendEdition: true },
    'EVENING',
    sundayBr,
    18
  );
  // Sábado 2026-11-28T10:30Z -> ontem foi Sexta 2026-11-27 (dia útil!): mesmo quem tem weekendEdition=false PODE recuperar EVENING perdido da Sexta!
  const saturdayMorningBr = new Date('2026-11-28T10:30:00.000Z');
  const fridayMissedAllowed = evaluateMissedEditionCandidate(
    { timezone: 'America/Sao_Paulo', morningTime: '07:00', eveningTime: '20:00', weekendEdition: false },
    'EVENING',
    saturdayMorningBr,
    18
  );
  assert(
    weekendMissedNo.eligible === false &&
      weekendMissedNo.reason === 'WEEKEND_DISABLED_ON_MISSED_DATE' &&
      weekendMissedYes.eligible === true &&
      fridayMissedAllowed.eligible === true &&
      fridayMissedAllowed.missedLocalDate === '2026-11-27',
    '8. Weekend rule respeitada na data local e na data histórica perdida (domingo bloqueado; sexta recuperada no sábado)'
  );

  // Cenário 10: Recovery expirado (> maxAgeHours) e deduplicação de eventIds entregues recentemente
  const expiredRecovery = evaluateMissedEditionCandidate(
    { timezone: 'America/Sao_Paulo', morningTime: '07:00', eveningTime: '20:00', weekendEdition: true },
    'EVENING',
    new Date('2026-12-01T19:30:00.000Z'), // 16:30 BRT = 20.5h após 20:00 de ontem (> 18h)
    18
  );
  const u5ExistingMorningItems = await db.query(
    `SELECT bi.event_id FROM public.briefing_items bi
       JOIN public.briefings b ON b.id = bi.briefing_id
      WHERE b.user_id = $1 AND b.type = 'MORNING' AND b.local_date = '2026-11-30'`,
    [U5_LA]
  );
  const u5RecoveredItems = await db.query(
    `SELECT bi.event_id FROM public.briefing_items bi
       JOIN public.briefings b ON b.id = bi.briefing_id
      WHERE b.user_id = $1 AND b.type = 'EVENING' AND b.local_date = '2026-11-30'`,
    [U5_LA]
  );
  const overlapCount = u5RecoveredItems.rows.filter((r: any) =>
    u5ExistingMorningItems.rows.some((m: any) => m.event_id === r.event_id)
  ).length;
  assert(
    expiredRecovery.eligible === false &&
      expiredRecovery.reason === 'RECOVERY_WINDOW_EXPIRED' &&
      overlapCount < u5RecoveredItems.rows.length,
    '10. Janela expirada (> 18h) bloqueia recovery antigo e content dedup evita repetir apenas os mesmos eventIds',
    `overlap=${overlapCount}/${u5RecoveredItems.rows.length}`
  );

  // ============================================================================
  // CENÁRIO 11-12: FILA JUSTA, CURSOR PAGINADO, TIME BUDGET & CHECKPOINT
  // ============================================================================
  console.log('📋 Cenário 11-12: Fila justa determinística, paginação com cursor/checkpoint e corte por timeBudgetMs');

  // Limpa briefings para testar drenagem em lotes de 2 sobre todos os 6 usuários
  await db.query(`DELETE FROM public.briefings`);
  await db.query(`UPDATE internal.briefing_scheduler_state SET cursor_user_id = NULL, cursor_edition_type = NULL, cursor_local_date = NULL`);

  const batch1 = await briefingEngine.runGenerationCycle({
    type: 'MORNING',
    dryRun: false,
    sendEmail: false,
    respectScheduleWindow: false,
    maxUsers: 2,
    useCheckpoint: true,
    referenceDate: new Date('2026-12-01T10:30:00.000Z'),
    triggerSource: 'GITHUB_ACTIONS',
  });
  const batch2 = await briefingEngine.runGenerationCycle({
    type: 'MORNING',
    dryRun: false,
    sendEmail: false,
    respectScheduleWindow: false,
    maxUsers: 2,
    useCheckpoint: true,
    cursor: batch1.nextCursor,
    referenceDate: new Date('2026-12-01T10:30:00.000Z'),
    triggerSource: 'GITHUB_ACTIONS',
  });
  const batch3 = await briefingEngine.runGenerationCycle({
    type: 'MORNING',
    dryRun: false,
    sendEmail: false,
    respectScheduleWindow: false,
    maxUsers: 2,
    useCheckpoint: true,
    cursor: batch2.nextCursor,
    referenceDate: new Date('2026-12-01T10:30:00.000Z'),
    triggerSource: 'GITHUB_ACTIONS',
  });

  const morningDeliveredCount = (
    await db.query(`SELECT COUNT(DISTINCT user_id)::int AS c FROM public.briefings WHERE type = 'MORNING'`)
  ).rows[0].c;
  const stateAfterDrain = await briefingEngine.getSchedulerState();

  assert(
    batch1.processed === 2 &&
      batch1.hasMore === true &&
      Boolean(batch1.nextCursor) &&
      batch2.processed === 2 &&
      batch2.hasMore === true &&
      batch3.processed === 2 &&
      batch3.hasMore === false &&
      batch3.nextCursor === null &&
      morningDeliveredCount === 6 &&
      stateAfterDrain.cursorUserId === null,
    '11. Fila justa com maxUsers=2 + cursor drena todos os 6 usuários (2+2+2) sem starvation e limpa checkpoint ao concluir',
    `b1=${batch1.processed}/${batch1.hasMore} b2=${batch2.processed}/${batch2.hasMore} b3=${batch3.processed}/${batch3.hasMore} total=${morningDeliveredCount}`
  );

  // Teste de timeBudgetMs mínimo: deve processar 1 usuário e parar por budget persistindo cursor no checkpoint
  await db.query(`DELETE FROM public.briefings`);
  const budgetStopRes = await briefingEngine.runGenerationCycle({
    type: 'EVENING',
    dryRun: false,
    sendEmail: false,
    respectScheduleWindow: false,
    timeBudgetMs: 1, // < 1500ms -> dispara stoppedByTimeBudget após o primeiro item
    useCheckpoint: true,
    referenceDate: new Date('2026-12-01T23:30:00.000Z'),
    triggerSource: 'GITHUB_ACTIONS',
  });
  const stateAfterBudget = await briefingEngine.getSchedulerState();
  assert(
    budgetStopRes.processed === 1 &&
      budgetStopRes.stoppedByTimeBudget === true &&
      budgetStopRes.hasMore === true &&
      Boolean(budgetStopRes.nextCursor) &&
      stateAfterBudget.cursorUserId === budgetStopRes.nextCursor &&
      stateAfterBudget.lastAutoStatus === 'PARTIAL',
    '12. Corte por orçamento de tempo (timeBudgetMs) registra stoppedByTimeBudget=true, hasMore=true e salva checkpoint no DB',
    `processed=${budgetStopRes.processed} cursor=${stateAfterBudget.cursorUserId}`
  );

  // ============================================================================
  // CENÁRIO 13-14: LOCK CONTENTION, FAIL-CLOSED 503 & ISOLAMENTO DE FALHAS POR USUÁRIO
  // ============================================================================
  console.log('📋 Cenário 13-14: Lock distribuído 409/503 e isolamento de falhas por usuário');

  // Lock 409
  setBriefingEngineTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (async (sql: string, params: any[] = []) => {
      if (sql.includes('acquire_distributed_job_lock')) {
        return { rows: [{ result: { acquired: false, owner: 'worker-other' } }] };
      }
      return executeSql(sql, params);
    }) as any,
    getServerSupabase: () => sb as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });
  const resLock409 = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'MORNING', dryRun: false, referenceDate: '2026-12-01T10:30:00.000Z' },
    },
    resLock409
  );

  // Lock 503
  setBriefingEngineTestDeps({
    isPostgresConfigured: () => false,
    getServerSupabase: () => null as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });
  const resLock503 = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'MORNING', dryRun: false, referenceDate: '2026-12-01T10:30:00.000Z' },
    },
    resLock503
  );
  assert(
    resLock409.statusCode === 409 &&
      resLock409.json()?.error === 'BRIEFING_CYCLE_ALREADY_RUNNING' &&
      resLock503.statusCode === 503 &&
      resLock503.json()?.error === 'BRIEFING_LOCK_STORE_UNAVAILABLE',
    '13. Contenção retorna HTTP 409 e indisponibilidade de lock retorna HTTP 503 fail-closed'
  );

  // Per-user fault isolation
  await db.query(`DELETE FROM public.briefings`);
  const sbWithFault = {
    ...sb,
    from: (tbl: string) => {
      const base = sb.from(tbl);
      if (tbl === 'briefing_items') {
        const origInsert = base.insert.bind(base);
        base.insert = (payload: any) => {
          const rows = Array.isArray(payload) ? payload : [payload];
          const isFaultBriefing = rows.some((r: any) => r?.briefing_id === 'fault-throw-id');
          if (isFaultBriefing) {
            throw new Error('Falha simulada isolada de persistência');
          }
          return origInsert(payload);
        };
      }
      return base;
    },
  };
  let faultTriggered = false;
  setBriefingEngineTestDeps({
    getServerSupabase: () => {
      return {
        ...sbWithFault,
        from: (tbl: string) => {
          const chain = sbWithFault.from(tbl);
          if (tbl === 'briefings') {
            const origInsert = chain.insert.bind(chain);
            chain.insert = (payload: any) => {
              if (!faultTriggered && payload?.user_id === U1_BR) {
                faultTriggered = true;
                throw new Error('Erro simulado no usuário U1_BR');
              }
              return origInsert(payload);
            };
          }
          return chain;
        },
      } as any;
    },
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });

  const faultCycle = await briefingEngine.runGenerationCycle({
    type: 'MORNING',
    dryRun: false,
    sendEmail: false,
    respectScheduleWindow: false,
    referenceDate: new Date('2026-12-01T10:30:00.000Z'),
  });
  const activeLocksAfterFault = (
    await db.query(`SELECT COUNT(*)::int AS c FROM internal.distributed_job_locks WHERE expires_at > NOW()`)
  ).rows[0].c;
  assert(
    faultCycle.failed >= 1 &&
      faultCycle.ready >= 5 &&
      activeLocksAfterFault === 0,
    '14. Exceção em 1 conta isola falha (status FAILED) sem interromper os outros usuários e libera lock em finally',
    `failed=${faultCycle.failed} ready=${faultCycle.ready} locks=${activeLocksAfterFault}`
  );

  // Restaura deps padrão pós-fault test
  setBriefingEngineTestDeps({
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });

  // ============================================================================
  // CENÁRIO 15-16: SEPARAÇÃO IN-APP VS E-MAIL & RESEND RETRY VS PERMANENTE
  // ============================================================================
  console.log('📋 Cenário 15-16: Separação In-App vs E-mail e retry vs erro permanente no Resend');

  const u6InAppNotifs = (
    await db.query(`SELECT COUNT(*)::int AS c FROM public.notifications WHERE user_id = $1 AND type = 'BRIEFING_READY'`, [U6_INAPP])
  ).rows[0].c;
  assert(
    u6InAppNotifs >= 1 && emailsDispatchedMock === 0,
    '15. Usuário In-App Only recebe briefing READY e notificação BRIEFING_READY com 0 e-mails disparados'
  );

  // Cenário 16: Bloqueio fail-closed do retryPendingEmailDeliveries quando flag está OFF, depois libera com flag ON
  const blockedRetry = await briefingEngine.retryPendingEmailDeliveries({ limit: 5 });
  process.env.BRIEFING_EMAIL_DISPATCH_ENABLED = 'true';

  await db.query(`DELETE FROM public.briefings`);
  // 16a: Resend 500 -> FAILED com next_retry_at preenchido (attempt=1)
  resendForceMode = 'RETRYABLE_500';
  resendAttemptsSeen = 0;
  const r500 = await briefingEngine.generateForUser({
    userId: U1_BR,
    type: 'MORNING',
    dryRun: false,
    sendEmail: true,
    respectScheduleWindow: false,
    referenceDate: new Date('2026-12-01T10:30:00.000Z'),
    enforceEmailServerFlag: true,
  });
  const delivAfter500 = (
    await db.query(`SELECT status, attempt_count, next_retry_at FROM internal.briefing_email_deliveries WHERE briefing_id = $1`, [r500.briefingId])
  ).rows[0];

  // Força next_retry_at vencido e simula sucesso na próxima retentativa
  await db.query(`UPDATE internal.briefing_email_deliveries SET next_retry_at = NOW() - INTERVAL '1 minute' WHERE briefing_id = $1`, [r500.briefingId]);
  resendForceMode = 'NONE';
  const retryRunRes = await briefingEngine.retryPendingEmailDeliveries({ limit: 5 });
  const briefingAfterRetry = (
    await db.query(`SELECT status FROM public.briefings WHERE id = $1`, [r500.briefingId])
  ).rows[0];

  // 16b: Resend permanente 422 -> status FAILED e next_retry_at NULL (não entra em retry infinito)
  resendForceMode = 'PERMANENT_422';
  const r422 = await briefingEngine.generateForUser({
    userId: U2_MANAUS,
    type: 'MORNING',
    dryRun: false,
    sendEmail: true,
    respectScheduleWindow: false,
    referenceDate: new Date('2026-12-01T10:30:00.000Z'),
    enforceEmailServerFlag: true,
  });
  const delivAfter422 = (
    await db.query(`SELECT status, last_http_status, next_retry_at FROM internal.briefing_email_deliveries WHERE briefing_id = $1`, [r422.briefingId])
  ).rows[0];

  delete process.env.BRIEFING_EMAIL_DISPATCH_ENABLED;
  resendForceMode = 'NONE';

  assert(
    blockedRetry.blockedByEmailFlag === true &&
      delivAfter500?.status === 'FAILED' &&
      delivAfter500?.next_retry_at !== null &&
      retryRunRes.accepted === 1 &&
      briefingAfterRetry?.status === 'SENT' &&
      delivAfter422?.status === 'FAILED' &&
      delivAfter422?.last_http_status === 422 &&
      delivAfter422?.next_retry_at === null,
    '16. Retry Resend: bloqueado com flag OFF; agenda next_retry_at em 500 e promove para SENT no retry; encerra retry em erro permanente 422',
    `retryAccepted=${retryRunRes.accepted} afterRetryStatus=${briefingAfterRetry?.status} p422NextRetry=${delivAfter422?.next_retry_at}`
  );

  // ============================================================================
  // CENÁRIO 17-21: PAUSA EMERGENCIAL, FLAGS IMUTÁVEIS, RBAC, TELEMETRIA & RETRY FAILED
  // ============================================================================
  console.log('📋 Cenário 17-21: Pausa emergencial, RBAC 401/403, flags imutáveis, GET ops e retry FAILED');

  setBriefingsOpsTestDeps({
    verifySupabaseAdminSession: async (req: any) => {
      const token = String(req?.headers?.authorization || '').replace('Bearer ', '').trim();
      if (token === 'admin-jwt') return { authorized: true, statusCode: 200, userId: ADMIN_UID };
      if (token === 'user-jwt') return { authorized: false, statusCode: 403, userId: NORMAL_UID };
      return { authorized: false, statusCode: 401 };
    },
    enforceRateLimit: async () => true,
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
  });

  // 19. RBAC 401 / 403
  const resOps401 = createMockRes();
  await briefingsOpsHandler({ method: 'GET', url: '/api/admin/briefings-ops', headers: {} }, resOps401);
  const resOps403 = createMockRes();
  await briefingsOpsHandler(
    { method: 'POST', url: '/api/admin/briefings-ops', headers: { authorization: 'Bearer user-jwt' }, body: { action: 'pause' } },
    resOps403
  );
  const resGen403 = createMockRes();
  await generateBriefingsHandler(
    { method: 'POST', url: '/api/notifications/generate-briefings', headers: { authorization: 'Bearer user-jwt' }, body: { type: 'AUTO' } },
    resGen403
  );
  assert(
    resOps401.statusCode === 401 && resOps403.statusCode === 403 && resGen403.statusCode === 403,
    '19. RBAC estrito bloqueia anônimos (401) e usuários comuns (403) em GET/POST briefings-ops e generate-briefings'
  );

  // 18. Imutabilidade das flags do servidor pela UI
  const resMutateFlags = createMockRes();
  await briefingsOpsHandler(
    {
      method: 'POST',
      url: '/api/admin/briefings-ops',
      headers: { authorization: 'Bearer admin-jwt' },
      body: { action: 'set_server_flags', automationEnabled: true, emailDispatchEnabled: true },
    },
    resMutateFlags
  );
  assert(
    resMutateFlags.statusCode === 403 && resMutateFlags.json()?.error === 'SERVER_FLAG_IMMUTABLE_FROM_UI',
    '18. Tentativa de alterar flags críticas via navegador retorna HTTP 403 SERVER_FLAG_IMMUTABLE_FROM_UI'
  );

  // 17. Pausa emergencial (POST pause -> HTTP 423 -> dryRun continua -> POST resume libera)
  const resPause = createMockRes();
  await briefingsOpsHandler(
    {
      method: 'POST',
      url: '/api/admin/briefings-ops',
      headers: { authorization: 'Bearer admin-jwt' },
      body: { action: 'pause', reason: 'Incidente simulado V2.5.3' },
    },
    resPause
  );
  const res423 = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'AUTO', dryRun: false, referenceDate: '2026-12-01T10:30:00.000Z' },
    },
    res423
  );
  const resDryWhilePaused = createMockRes();
  await generateBriefingsHandler(
    {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer v253_cron_secret_test' },
      body: { type: 'AUTO', dryRun: true, referenceDate: '2026-12-01T10:30:00.000Z' },
    },
    resDryWhilePaused
  );

  // 20. GET /api/admin/briefings-ops snapshot completo com ZERO PII enquanto pausado
  // Insere 1 briefing FAILED + 1 GENERATING travado para testar warnings e cenário 21
  await db.query(
    `INSERT INTO public.briefings (user_id, type, local_date, title, status, period_start, period_end, scheduled_for, created_at, updated_at)
     VALUES
       ($1, 'EVENING', '2026-12-01', 'Briefing Falho', 'FAILED', NOW() - INTERVAL '4 hours', NOW() - INTERVAL '3 hours', NOW() - INTERVAL '3 hours', NOW() - INTERVAL '3 hours', NOW() - INTERVAL '3 hours'),
       ($2, 'EVENING', '2026-12-01', 'Briefing Travado', 'GENERATING', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '1 hour', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '2 hours', NOW() - INTERVAL '40 minutes')`,
    [U3_LISBON, U4_TOKYO]
  );

  const resOpsSnap = createMockRes();
  await briefingsOpsHandler(
    { method: 'GET', url: '/api/admin/briefings-ops', headers: { authorization: 'Bearer admin-jwt' } },
    resOpsSnap
  );
  const snapJson = resOpsSnap.json();
  const serializedSnap = JSON.stringify(snapJson || {});
  const snap = snapJson?.snapshot;

  assert(
    resPause.statusCode === 200 &&
      resPause.json()?.schedulerState?.paused === true &&
      res423.statusCode === 423 &&
      res423.json()?.error === 'BRIEFING_SCHEDULER_PAUSED' &&
      resDryWhilePaused.statusCode === 200 &&
      resDryWhilePaused.json()?.dryRun === true,
    '17a. Pausa emergencial bloqueia ciclo real com HTTP 423 BRIEFING_SCHEDULER_PAUSED e mantém dry-run liberado'
  );

  assert(
    resOpsSnap.statusCode === 200 &&
      snap?.environment?.schedulerStatus === 'PAUSED' &&
      snap?.environment?.automationEnabled === true &&
      snap?.environment?.emailDispatchEnabled === false &&
      Array.isArray(snap?.environment?.configWarnings) &&
      snap.environment.configWarnings.includes('SCHEDULER_PAUSED') &&
      snap.environment.configWarnings.includes('EMAIL_DISPATCH_DISABLED') &&
      snap?.schedulerState?.paused === true &&
      (snap?.briefingsSummary?.oldestOverdueAgeHours ?? 0) > 0 &&
      !serializedSnap.includes('u1-br@fatosbr.local') &&
      !serializedSnap.includes('re_test_v253_key') &&
      !serializedSnap.includes('v253_cron_secret_test'),
    '20. GET /api/admin/briefings-ops retorna estado V2.5.3, schedulerStatus, configWarnings e atrasos com ZERO PII/segredos',
    `status=${snap?.environment?.schedulerStatus} overdue=${snap?.briefingsSummary?.oldestOverdueAgeHours}`
  );

  // Resume + Reprocessamento de falhos (Cenário 17b & 21)
  const resResume = createMockRes();
  await briefingsOpsHandler(
    {
      method: 'POST',
      url: '/api/admin/briefings-ops',
      headers: { authorization: 'Bearer admin-jwt' },
      body: { action: 'resume' },
    },
    resResume
  );
  const resRetryFailed = createMockRes();
  await briefingsOpsHandler(
    {
      method: 'POST',
      url: '/api/admin/briefings-ops',
      headers: { authorization: 'Bearer admin-jwt' },
      body: { action: 'retry_failed_briefings', confirm: true, limit: 10 },
    },
    resRetryFailed
  );
  const retryFailedJson = resRetryFailed.json();

  assert(
    resResume.statusCode === 200 &&
      resResume.json()?.schedulerState?.paused === false &&
      resRetryFailed.statusCode === 200 &&
      retryFailedJson?.matchedCount === 2 &&
      retryFailedJson?.recovered === 2,
    '17b & 21. Resume libera agendador e retry_failed_briefings recupera briefings FAILED e GENERATING travado (in-app)',
    `matched=${retryFailedJson?.matchedCount} recovered=${retryFailedJson?.recovered}`
  );

  // ============================================================================
  // CENÁRIO 22-25: OUTBOX INTACTA, UI/ENV, IDEMPOTÊNCIA MIGRAÇÃO & ROLLBACK
  // ============================================================================
  console.log('📋 Cenário 22-25: Outbox intacta, contratos UI/env, idempotência V2.5.3 e rollback seguro');

  const outboxStatusRow = (
    await db.query(`SELECT status FROM internal.notification_outbox WHERE event_id = 'evt_legacy_175'`)
  ).rows[0];
  const preservedOldNotif = (
    await db.query(`SELECT COUNT(*)::int AS c FROM public.notifications WHERE event_id = 'evt_old_keep'`)
  ).rows[0].c;
  assert(
    outboxStatusRow?.status === 'PENDING' && preservedOldNotif === 1,
    '22. internal.notification_outbox legada e notificações antigas permaneceram 100% intocadas'
  );

  const panelSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/AdminBriefingOpsPanel.tsx'),
    'utf-8'
  );
  const envExampleSrc = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf-8');
  assert(
    panelSrc.includes('Estado do Agendador & Governança Automática') &&
      panelSrc.includes('Pausar Agendador') &&
      panelSrc.includes('Retomar Agendador') &&
      panelSrc.includes('Reprocessar Briefings Falhos') &&
      panelSrc.includes('Simular Geração (Dry-Run)') &&
      panelSrc.includes('Piloto Admin (1 conta)') &&
      panelSrc.includes('Notification Outbox — Central de Notificações') &&
      envExampleSrc.includes('BRIEFING_AUTOMATION_ENABLED') &&
      envExampleSrc.includes('BRIEFING_EMAIL_DISPATCH_ENABLED') &&
      formatBriefingBlockedReason('EMAIL_FLAG_DISABLED').includes('BRIEFING_EMAIL_DISPATCH_ENABLED'),
    '23. AdminBriefingOpsPanel, adminService e .env.example preservam labels V2.5.1/V2.5.2.1 e expõem controles V2.5.3'
  );

  // 24. Reexecução idempotente da migração V2.5.3 + checagem RLS / privilégios mínimos
  const v253Sql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/migrations/20261201000001_v2_5_3_scheduler_operations.sql'),
    'utf-8'
  );
  await db.exec(v253Sql);

  const rlsEnabledRes = await db.query(
    `SELECT c.relrowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'internal' AND c.relname = 'briefing_scheduler_state'`
  );
  const anonExecState = await db.query(
    `SELECT
       has_function_privilege('anon', 'public.set_briefing_scheduler_pause(boolean,text,text)', 'EXECUTE') AS anon_pause,
       has_function_privilege('authenticated', 'public.set_briefing_scheduler_pause(boolean,text,text)', 'EXECUTE') AS auth_pause,
       has_function_privilege('service_role', 'public.set_briefing_scheduler_pause(boolean,text,text)', 'EXECUTE') AS srv_pause,
       has_function_privilege('anon', 'public.get_briefing_ops_metrics()', 'EXECUTE') AS anon_metrics,
       has_function_privilege('service_role', 'public.get_briefing_ops_metrics()', 'EXECUTE') AS srv_metrics`
  );
  assert(
    rlsEnabledRes.rows[0]?.relrowsecurity === true &&
      anonExecState.rows[0]?.anon_pause === false &&
      anonExecState.rows[0]?.auth_pause === false &&
      anonExecState.rows[0]?.srv_pause === true &&
      anonExecState.rows[0]?.anon_metrics === false &&
      anonExecState.rows[0]?.srv_metrics === true,
    '24. Migração V2.5.3 é idempotente, ativa RLS em briefing_scheduler_state e restringe EXECUTE exclusivamente a service_role'
  );

  // 25. Rollback V2.5.3 preserva todos os briefings/itens/notificações/outbox e restaura get_briefing_ops_metrics() V2.5.2
  const briefingsBeforeRollback = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings`)).rows[0].c;
  const itemsBeforeRollback = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefing_items`)).rows[0].c;
  const rollbackSql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase/rollbacks/20261201000001_rollback_v2_5_3_scheduler_operations.sql'),
    'utf-8'
  );
  await db.exec(rollbackSql);

  const tblRemoved = await db.query(`SELECT to_regclass('internal.briefing_scheduler_state') AS t`);
  const postRollbackMetrics = (await db.query(`SELECT public.get_briefing_ops_metrics() AS m`)).rows[0].m;
  const briefingsAfterRollback = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings`)).rows[0].c;
  const itemsAfterRollback = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefing_items`)).rows[0].c;

  assert(
    tblRemoved.rows[0]?.t === null &&
      typeof postRollbackMetrics?.briefingsSummary?.total === 'number' &&
      briefingsAfterRollback === briefingsBeforeRollback &&
      itemsAfterRollback === itemsBeforeRollback,
    '25. Rollback V2.5.3 remove objetos novos, restaura get_briefing_ops_metrics() V2.5.2 e preserva integralmente briefings/itens',
    `before=${briefingsBeforeRollback} after=${briefingsAfterRollback}`
  );

  // Restaura deps e env
  setGenerateBriefingsTestDeps(null);
  setBriefingsOpsTestDeps(null);
  setBriefingEngineTestDeps(null);
  setDistributedLockTestDeps(null);
  setNotificationEngineTestDeps(null);
  setTestRateLimiterStore(null);

  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }

  console.log(`\n📊 Resumo V2.5.3: ${passed} passou / ${failed} falhou\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Erro fatal na suíte V2.5.3:', err);
  process.exit(1);
});
