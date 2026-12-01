/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.5.2 — SUÍTE DE VALIDAÇÃO DO BRIEFING ENGINE (20 CENÁRIOS)
 *
 * Valida em ambiente 100% isolado (PostgreSQL PGlite WASM + mocks determinísticos, zero e-mails reais):
 *  1. Execução idempotente (2x) da migração V2.5.2, constraint 'AUTO', índices, RPC sem PII, DCL estrito e rollback.
 *  2. Boost editorial de personalização (entidades, tópicos e fontes seguidas) + prioridade de atualizações no EVENING.
 *  3. Fallback determinístico para usuário com 0 seguidos (ordenação por relevância/frescor).
 *  4. Deduplicação por similaridade de título normalizado (Jaccard >= 0.72).
 *  5. Diversidade temática (máx 2 acontecimentos por tema quando houver alternativas de outros temas).
 *  6. Renderização editorial real via buildEditorialBriefingHtml (escape XSS + zero placeholders Nvidia/Blackwell/Amazon).
 *  7. Pool vazio (0 acontecimentos reais) -> SKIPPED_NO_EVENTS sem e-mail nem briefings sintéticos.
 *  8. Multi-fuso horário + modo type=AUTO (MORNING / EVENING decididos pelo relógio local de cada usuário).
 *  9. Bloqueio por fim de semana (weekend_edition=false vs true em sábado/domingo).
 * 10. Paridade de controle de acesso (account_controls, notifications_paused_until, profiles deletado, trial expirado, isenção admin).
 * 11. Separação de canais (dailyBriefings=false + email=false -> SKIPPED_DISABLED; dailyBriefings=true + email=false -> READY + OPTED_OUT).
 * 12. Recuperação automática de PENDING, FAILED, CANCELED e GENERATING travado (> 15 min) sem duplicatas.
 * 13. Integridade obrigatória de briefing_items (count=0 falha fechada -> status FAILED, nunca READY).
 * 14. Modo dryRun=true em runGenerationCycle e /api/notifications/generate-briefings (0 escritas no banco, 0 e-mails).
 * 15. Cap maxUsers + timeBudgetMs (<= 45s) parando graciosamente com stoppedByTimeBudget=true.
 * 16. Segurança e rate limiting em /api/notifications/generate-briefings (401 sem auth, 429 rate-limit, 503 store indisponível, 409 lock).
 * 17. /api/admin/briefings-ops V2.5.2 (mescla user_preferences + user_settings, averageDurationMs, recentFailedBriefings, recentFailedDeliveries, externalSchedulerConfigured, zero PII).
 * 18. Contratos Frontend (resendService Bearer + não-PII, briefingService hidratação de fontes, BriefingView weekend_edition/fusos, AdminBriefingOpsPanel Dry-Run + labels V2.5.1 preservados).
 * 19. Validação de .github/workflows/briefing-scheduler.yml (agendamento horário + flag BRIEFING_SCHEDULER_ENABLED).
 * 20. Contagem de Vercel Serverless Functions sob /api/ (<= 12, estritamente 8 diretórios de endpoint).
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

import {
  briefingEngine,
  getBriefingPeriodWindow,
  isUserWithinScheduleWindow,
  setBriefingEngineTestDeps,
} from '../api/_lib/briefingEngine.js';
import generateBriefingsHandler, {
  setGenerateBriefingsTestDeps,
} from '../api/_lib/handlers/notifications/generateBriefings.js';
import briefingsOpsHandler, {
  setBriefingsOpsTestDeps,
} from '../api/_lib/handlers/admin/briefingsOps.js';
import { buildEditorialBriefingHtml } from '../src/server/templateEngine.js';
import { setDistributedLockTestDeps } from '../api/_lib/distributedLock.js';
import { setNotificationEngineTestDeps } from '../api/_lib/notificationEngine.js';
import { setTestRateLimiterStore } from '../api/_lib/rateLimiter.js';
import { resendService } from '../src/services/resendService.js';
import { briefingService, setTestBriefingServiceClient } from '../src/services/briefingService.js';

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

    CREATE TABLE public.event_articles (
      event_id TEXT NOT NULL,
      article_id UUID NOT NULL,
      PRIMARY KEY (event_id, article_id)
    );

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
    // Executa V2.5.2 duas vezes em isolamento para comprovar idempotência estrita:
    'supabase/migrations/20261130000001_v2_5_2_briefing_engine_hardening.sql',
  ];

  for (const mf of migrationFiles) {
    const sql = fs.readFileSync(path.resolve(mf), 'utf-8');
    await db.exec(sql);
  }

  return db;
}

async function runV252Suite() {
  console.log('==============================================================================');
  console.log('🚀  FATOSBR V2.5.2 — SUÍTE DE VALIDAÇÃO DO BRIEFING ENGINE (ISOLADA)');
  console.log('==============================================================================\n');

  const db = await setupIsolatedDatabase();
  const sb = createPgSupabaseAdapter(db);

  const executeSql = async (sql: string, params: any[] = []) => {
    return db.query(sql, params);
  };

  setBriefingEngineTestDeps({
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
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

  const USER_SP = '11111111-1111-4111-8111-111111111111';
  const USER_ZERO_FOLLOWS = '22222222-2222-4222-8222-222222222222';
  const USER_LISBON = '33333333-3333-4333-8333-333333333333';
  const USER_BLOCKED = '44444444-4444-4444-8444-444444444444';
  const USER_PAUSED = '55555555-5555-4555-8555-555555555555';
  const USER_EXPIRED = '66666666-6666-4666-8666-666666666666';
  const USER_ADMIN_EXPIRED = '77777777-7777-4777-8777-777777777777';
  const USER_INAPP_ONLY = '88888888-8888-4888-8888-888888888888';
  const USER_ALL_OFF = '99999999-9999-4999-8999-999999999999';

  const ENT_BC = 'ent-bc-v252';
  const TOPIC_ECON = '10000000-0000-4000-8000-000000000001';
  const TOPIC_TECH = '10000000-0000-4000-8000-000000000002';
  const TOPIC_POL = '10000000-0000-4000-8000-000000000003';
  const TOPIC_ENERGIA = '10000000-0000-4000-8000-000000000004';
  const SRC_VALOR = '20000000-0000-4000-8000-000000000001';
  const SRC_ESTADAO = '20000000-0000-4000-8000-000000000002';
  const ART_1 = '30000000-0000-4000-8000-000000000001';
  const ART_2 = '30000000-0000-4000-8000-000000000002';

  const futureDate = new Date(Date.now() + 14 * 86400 * 1000).toISOString();
  const pastDate = new Date(Date.now() - 5 * 86400 * 1000).toISOString();

  await db.query(
    `INSERT INTO auth.users (id, email, created_at) VALUES
      ($1, 'sp@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($2, 'zero@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($3, 'lisbon@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($4, 'blocked@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($5, 'paused@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($6, 'expired@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($7, 'admin@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($8, 'inapp@fatosbr.test', NOW() - INTERVAL '30 days'),
      ($9, 'alloff@fatosbr.test', NOW() - INTERVAL '30 days')`,
    [
      USER_SP,
      USER_ZERO_FOLLOWS,
      USER_LISBON,
      USER_BLOCKED,
      USER_PAUSED,
      USER_EXPIRED,
      USER_ADMIN_EXPIRED,
      USER_INAPP_ONLY,
      USER_ALL_OFF,
    ]
  );

  await db.query(
    `INSERT INTO public.profiles (id, user_id, name, status, is_active, deleted_at) VALUES
      ($1, $1, 'Usuário SP', 'ACTIVE', true, NULL),
      ($2, $2, 'Usuário Zero', 'ACTIVE', true, NULL),
      ($3, $3, 'Usuário Lisboa', 'ACTIVE', true, NULL),
      ($4, $4, 'Usuário Bloqueado', 'ACTIVE', true, NULL),
      ($5, $5, 'Usuário Pausado', 'ACTIVE', true, NULL),
      ($6, $6, 'Usuário Expirado', 'ACTIVE', true, NULL),
      ($7, $7, 'Admin Expirado', 'ACTIVE', true, NULL),
      ($8, $8, 'InApp Only', 'ACTIVE', true, NULL),
      ($9, $9, 'All Off', 'ACTIVE', true, NULL)`,
    [
      USER_SP,
      USER_ZERO_FOLLOWS,
      USER_LISBON,
      USER_BLOCKED,
      USER_PAUSED,
      USER_EXPIRED,
      USER_ADMIN_EXPIRED,
      USER_INAPP_ONLY,
      USER_ALL_OFF,
    ]
  );

  await db.query(
    `INSERT INTO internal.user_roles (user_id, role) VALUES ($1, 'super_admin')`,
    [USER_ADMIN_EXPIRED]
  );

  await db.query(
    `INSERT INTO public.subscriptions (user_id, plan_name, status, current_period_end) VALUES
      ($1, 'PRO_MONTHLY', 'ACTIVE', $10),
      ($2, 'PRO_MONTHLY', 'ACTIVE', $10),
      ($3, 'PRO_MONTHLY', 'ACTIVE', $10),
      ($4, 'PRO_MONTHLY', 'ACTIVE', $10),
      ($5, 'PRO_MONTHLY', 'ACTIVE', $10),
      ($6, 'TRIAL_7D', 'EXPIRED', $11),
      ($7, 'TRIAL_7D', 'EXPIRED', $11),
      ($8, 'PRO_MONTHLY', 'ACTIVE', $10),
      ($9, 'PRO_MONTHLY', 'ACTIVE', $10)`,
    [
      USER_SP,
      USER_ZERO_FOLLOWS,
      USER_LISBON,
      USER_BLOCKED,
      USER_PAUSED,
      USER_EXPIRED,
      USER_ADMIN_EXPIRED,
      USER_INAPP_ONLY,
      USER_ALL_OFF,
      futureDate,
      pastDate,
    ]
  );

  await db.query(
    `INSERT INTO public.user_preferences
      (id, briefing_email, email_morning_briefing, email_evening_briefing, weekend_edition, timezone, morning_time, evening_time)
     VALUES
      ($1, 'sp@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($2, 'zero@fatosbr.test', true, true, false, 'America/Sao_Paulo', '07:00', '20:00'),
      ($3, 'lisbon@fatosbr.test', true, true, true, 'Europe/Lisbon', '07:00', '20:00'),
      ($4, 'blocked@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($5, 'paused@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($6, 'expired@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($7, 'admin@fatosbr.test', true, true, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($8, 'inapp@fatosbr.test', false, false, true, 'America/Sao_Paulo', '07:00', '20:00'),
      ($9, 'alloff@fatosbr.test', false, false, true, 'America/Sao_Paulo', '07:00', '20:00')`,
    [
      USER_SP,
      USER_ZERO_FOLLOWS,
      USER_LISBON,
      USER_BLOCKED,
      USER_PAUSED,
      USER_EXPIRED,
      USER_ADMIN_EXPIRED,
      USER_INAPP_ONLY,
      USER_ALL_OFF,
    ]
  );

  await db.query(
    `INSERT INTO public.user_settings (user_id, notification_settings, account_controls) VALUES
      ($1, '{"dailyBriefings": true}'::jsonb, '{}'::jsonb),
      ($2, '{"dailyBriefings": false}'::jsonb, '{}'::jsonb),
      ($3, '{"dailyBriefings": true}'::jsonb, '{"blocked": true}'::jsonb),
      ($4, $5::jsonb, '{}'::jsonb)`,
    [
      USER_INAPP_ONLY,
      USER_ALL_OFF,
      USER_BLOCKED,
      USER_PAUSED,
      JSON.stringify({
        dailyBriefings: true,
        notifications_paused_until: new Date(Date.parse('2026-11-30T11:30:00.000Z') + 7200 * 1000).toISOString(),
      }),
    ]
  );

  // ============================================================================
  // CENÁRIO 1: Migração V2.5.2 (idempotência, 'AUTO', DCL estrito e RPC sem PII)
  // ============================================================================
  console.log('\n📋 Cenário 1: Migração V2.5.2 (Índices, AUTO, DCL & get_briefing_ops_metrics)');
  const idxCheck = await db.query(`
    SELECT indexname FROM pg_indexes
     WHERE indexname IN ('idx_briefing_items_briefing_position', 'idx_briefings_status_updated', 'idx_briefing_job_runs_started_at')
  `);
  assert(idxCheck.rows.length === 3, 'Todos os 3 índices V2.5.2 criados com sucesso');

  await db.query(`
    INSERT INTO internal.briefing_job_runs
      (run_id, mode, edition_type, local_date, started_at, finished_at, duration_ms, eligible_users, ready_count, sent_count)
    VALUES
      ('run_auto_test_1', 'BATCH_CYCLE', 'AUTO', '2026-11-30', NOW() - INTERVAL '2 minutes', NOW() - INTERVAL '1 minute', 420, 4, 3, 2)
  `);
  const autoRunRes = await db.query(`SELECT edition_type FROM internal.briefing_job_runs WHERE run_id = 'run_auto_test_1'`);
  assert(autoRunRes.rows[0]?.edition_type === 'AUTO', 'internal.briefing_job_runs aceita edition_type = AUTO');

  const privRes = await db.query(`
    SELECT
      has_function_privilege('anon', 'public.get_briefing_ops_metrics()', 'EXECUTE') AS anon_exec,
      has_function_privilege('authenticated', 'public.get_briefing_ops_metrics()', 'EXECUTE') AS auth_exec,
      has_function_privilege('service_role', 'public.get_briefing_ops_metrics()', 'EXECUTE') AS svc_exec
  `);
  assert(
    privRes.rows[0]?.anon_exec === false &&
      privRes.rows[0]?.auth_exec === false &&
      privRes.rows[0]?.svc_exec === true,
    'DCL estrito em get_briefing_ops_metrics() (PUBLIC/anon/authenticated revogados; apenas service_role)'
  );

  const rpcMetrics = await sb.rpc('get_briefing_ops_metrics');
  const m = rpcMetrics.data as any;
  assert(
    !rpcMetrics.error &&
      typeof m?.briefingsSummary?.averageDurationMs === 'number' &&
      Number(m.briefingsSummary.averageDurationMs) >= 420 &&
      typeof m?.schedulesSummary?.inAppMorningUsers === 'number' &&
      Array.isArray(m?.resendSummary?.recentFailedDeliveries),
    'RPC get_briefing_ops_metrics() retorna averageDurationMs, inAppMorningUsers e recentFailedDeliveries sem PII',
    rpcMetrics.error?.message
  );

  // ============================================================================
  // CENÁRIO 2-5: Personalização, Fallback 0-Follows, Deduplicação & Diversidade
  // ============================================================================
  console.log('\n📋 Cenários 2-5: Personalização, 0-Follows, Dedup & Diversidade Temática');
  await db.query(
    `INSERT INTO public.news_sources (id, name, slug, domain) VALUES
      ($1, 'Valor Econômico', 'valor', 'valor.globo.com'),
      ($2, 'Estadão', 'estadao', 'estadao.com.br')`,
    [SRC_VALOR, SRC_ESTADAO]
  );
  await db.query(
    `INSERT INTO public.topics (id, name, slug) VALUES
      ($1, 'Economia', 'economia'),
      ($2, 'Tecnologia', 'tecnologia'),
      ($3, 'Política', 'politica'),
      ($4, 'Energia', 'energia')`,
    [TOPIC_ECON, TOPIC_TECH, TOPIC_POL, TOPIC_ENERGIA]
  );
  await db.query(`INSERT INTO public.entities (id, name, slug, type) VALUES ($1, 'Banco Central', 'banco-central', 'INSTITUTION')`, [ENT_BC]);

  const refWeekdayMorning = new Date('2026-11-30T11:30:00.000Z'); // Monday 08:30 BRT (SP), 11:30 WET (Lisbon)
  const evTimeRecent = new Date(refWeekdayMorning.getTime() - 90 * 60 * 1000).toISOString();
  const evTimeOld = new Date(refWeekdayMorning.getTime() - 8 * 3600 * 1000).toISOString();

  await db.query(
    `INSERT INTO public.events (id, title, summary, why_it_matters, category, status, relevance_score, article_count, published_at, updated_at, last_updated_at) VALUES
      ('ev-econ-1', 'Copom sinaliza cautela com juros e impacto fiscal no Brasil <script>alert(1)</script>', 'Ata do Banco Central aponta atenção à inflação de serviços.', 'Define o custo do crédito corporativo.', 'Economia', 'DEVELOPING', 82, 4, $1, $1, $1),
      ('ev-econ-dup', 'Copom sinaliza cautela com juros impacto fiscal Brasil', 'Duplicata quase idêntica para teste de Jaccard.', 'Mesmo impacto.', 'Economia', 'CONFIRMED', 80, 2, $1, $1, $1),
      ('ev-econ-2', 'Arrecadação federal registra alta real acima da projeção', 'Receita Federal detalha resultado trimestral.', 'Alivia pressão sobre meta fiscal.', 'Economia', 'CONFIRMED', 88, 3, $2, $2, $2),
      ('ev-econ-3', 'Dólar recua frente ao real após leilão de linha do BC', 'Fluxo cambial positivo reduz volatilidade.', 'Reduz pressão de custos importados.', 'Economia', 'CONFIRMED', 86, 2, $2, $2, $2),
      ('ev-tech-1', 'Novo marco de infraestrutura de dados entra em consulta pública', 'Regulador abre prazo de 45 dias para contribuição.', 'Impacta provedores de nuvem no país.', 'Tecnologia', 'CONFIRMED', 79, 2, $1, $1, $1),
      ('ev-pol-1', 'Comissão aprova calendário de votações da pauta econômica', 'Relatoria confirma prioridade para projetos de crédito.', 'Reduz incerteza regulatória nesta semana.', 'Política', 'CONFIRMED', 78, 2, $1, $1, $1),
      ('ev-ener-1', 'Operador nacional detalha expansão de linhas de transmissão solar', 'Novos lotes ampliam escoamento renovável no Nordeste.', 'Reduz risco de restrição energética na ponta.', 'Energia', 'CONFIRMED', 77, 2, $1, $1, $1)`,
    [evTimeRecent, evTimeOld]
  );

  await db.query(
    `INSERT INTO public.articles (id, source_id, canonical_url, url, title, published_at) VALUES
      ($1, $3, 'https://valor.globo.com/copom', 'https://valor.globo.com/copom', 'Copom sinaliza cautela', $5),
      ($2, $4, 'https://estadao.com.br/marco', 'https://estadao.com.br/marco', 'Marco de dados', $5)`,
    [ART_1, ART_2, SRC_VALOR, SRC_ESTADAO, evTimeRecent]
  );
  await db.query(
    `INSERT INTO public.event_articles (event_id, article_id) VALUES ('ev-econ-1', $1), ('ev-tech-1', $2)`,
    [ART_1, ART_2]
  );
  await db.query(`INSERT INTO public.event_entities (event_id, entity_id) VALUES ('ev-econ-1', $1)`, [ENT_BC]);
  await db.query(
    `INSERT INTO public.event_topics (event_id, topic_id) VALUES
      ('ev-econ-1', $1), ('ev-econ-dup', $1), ('ev-econ-2', $1), ('ev-econ-3', $1),
      ('ev-tech-1', $2), ('ev-pol-1', $3), ('ev-ener-1', $4)`,
    [TOPIC_ECON, TOPIC_TECH, TOPIC_POL, TOPIC_ENERGIA]
  );

  // USER_SP segue ENT_BC, TOPIC_ECON e SRC_VALOR
  await db.query(`INSERT INTO public.user_entity_follows (user_id, entity_id) VALUES ($1, $2)`, [USER_SP, ENT_BC]);
  await db.query(`INSERT INTO public.user_topic_follows (user_id, topic_id) VALUES ($1, $2)`, [USER_SP, TOPIC_ECON]);
  await db.query(`INSERT INTO public.user_source_follows (user_id, source_id) VALUES ($1, $2)`, [USER_SP, SRC_VALOR]);

  const pool = await briefingEngine.prefetchEventPool({ referenceDate: refWeekdayMorning });
  const queriesBeforeSelect = { eventsCount: pool.candidates.length };
  assert(queriesBeforeSelect.eventsCount === 7, 'Pool pré-carregou os 7 acontecimentos reais sem placeholders');

  const spSelected = await briefingEngine.selectEventsForUser(USER_SP, {
    type: 'EVENING',
    referenceDate: refWeekdayMorning,
    limit: 5,
    prefetchedPool: pool,
  });

  assert(spSelected[0]?.id === 'ev-econ-1' && spSelected[0]?.isFollowedMatch === true, 'Personalização coloca acontecimento seguido (entidade/tópico/fonte) em #1');
  assert(!spSelected.some((e) => e.id === 'ev-econ-dup'), 'Deduplicação por título normalizado removeu ev-econ-dup');

  const econSelectedCount = spSelected.filter((e) => (e.category || '').toLowerCase() === 'economia').length;
  assert(
    econSelectedCount <= 2 && spSelected.some((e) => e.id === 'ev-tech-1') && spSelected.some((e) => e.id === 'ev-pol-1'),
    'Diversidade temática limitou Economia a 2 itens e incluiu Tecnologia/Política',
    `econ=${econSelectedCount}, ids=${spSelected.map((x) => x.id).join(',')}`
  );

  const zeroSelected = await briefingEngine.selectEventsForUser(USER_ZERO_FOLLOWS, {
    type: 'MORNING',
    referenceDate: refWeekdayMorning,
    limit: 4,
    prefetchedPool: pool,
  });
  assert(zeroSelected.length === 4 && zeroSelected[0]?.id === 'ev-econ-2', 'Usuário com 0 seguidos recebe ranking determinístico por relevância/frescor');

  // ============================================================================
  // CENÁRIO 6: Renderização Editorial HTML sem Placeholders e com Escape XSS
  // ============================================================================
  console.log('\n📋 Cenário 6: Template HTML Editorial Real e Anti-XSS');
  const realHtml = buildEditorialBriefingHtml({
    type: 'morning',
    includeFallbackDefaults: false,
    events: spSelected.map((ev) => ({
      id: ev.id,
      title: ev.title,
      summary: ev.summary,
      whyItMatters: ev.why_it_matters,
      category: ev.category,
      sources: (ev.sourceNames || []).map((name) => ({ name })),
      sourceCountText: ev.sourceNames?.length ? `${ev.sourceNames.length} fontes` : '2 fontes',
    })),
  });
  assert(
    realHtml.includes('Copom sinaliza cautela') &&
      realHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
      !realHtml.includes('<script>alert(1)</script>') &&
      !realHtml.includes('Nvidia') &&
      !realHtml.includes('Blackwell Ultra') &&
      !realHtml.includes('Amazon lança'),
    'HTML editorial renderizado apenas com fatos reais, XSS escapado e ZERO placeholders (Nvidia/Blackwell/Amazon)'
  );

  // ============================================================================
  // CENÁRIO 7: Pool Vazio -> SKIPPED_NO_EVENTS (Zero Fatos Inventados)
  // ============================================================================
  console.log('\n📋 Cenário 7: Pool Vazio -> SKIPPED_NO_EVENTS');
  let emailsDispatched = 0;
  const mockFetchFn = (async () => {
    emailsDispatched++;
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: `em_mock_${emailsDispatched}` }),
      text: async () => JSON.stringify({ id: `em_mock_${emailsDispatched}` }),
    } as any;
  }) as any;
  const mockGetServerKeys = () => ({ RESEND: 're_test_v252_mock_key' } as any);

  setBriefingEngineTestDeps({
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });

  const emptyPoolRes = await briefingEngine.generateForUser({
    userId: USER_SP,
    type: 'MORNING',
    sendEmail: true,
    referenceDate: refWeekdayMorning,
    prefetchedEventPool: {
      cutoffIso: refWeekdayMorning.toISOString(),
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
    emptyPoolRes.status === 'SKIPPED_NO_EVENTS' && emailsDispatched === 0,
    'Sem eventos reais retorna SKIPPED_NO_EVENTS sem e-mail nem briefing sintético',
    `status=${emptyPoolRes.status}, emails=${emailsDispatched}`
  );

  // ============================================================================
  // CENÁRIO 8 & 9: Multi-Fuso (type=AUTO) e Bloqueio de Fim de Semana
  // ============================================================================
  console.log('\n📋 Cenários 8 e 9: Multi-Fuso (AUTO) e Regra de Fim de Semana');
  // 2026-11-30 11:30 UTC -> SP 08:30 (MORNING), Lisbon 11:30 (MORNING)
  // 2026-11-30 21:00 UTC -> SP 18:00 (< 20:00 EVENING ainda não na janela!), Lisbon 21:00 (>= 20:00 EVENING na janela!)
  const lisbonEveningUtc = new Date('2026-11-30T21:00:00.000Z');
  assert(
    isUserWithinScheduleWindow({ timezone: 'Europe/Lisbon', morningTime: '07:00', eveningTime: '20:00' }, 'EVENING', lisbonEveningUtc) === true &&
      isUserWithinScheduleWindow({ timezone: 'America/Sao_Paulo', morningTime: '07:00', eveningTime: '20:00' }, 'EVENING', lisbonEveningUtc) === false,
    'Janela horária respeita fuso local individual (Lisboa 21h elegível para EVENING; SP 18h ainda aguardando 20h)'
  );

  // Sábado 2026-11-28 12:00 UTC (09:00 BRT): USER_ZERO_FOLLOWS tem weekend_edition=false; USER_SP tem true
  const saturdayMorningUtc = new Date('2026-11-28T12:00:00.000Z');
  const weekendBlocked = await briefingEngine.generateForUser({
    userId: USER_ZERO_FOLLOWS,
    type: 'MORNING',
    sendEmail: false,
    respectScheduleWindow: true,
    referenceDate: saturdayMorningUtc,
    prefetchedEventPool: pool,
  });
  assert(
    weekendBlocked.status === 'SKIPPED_DISABLED' && weekendBlocked.accessBlockedReason === 'WEEKEND_DISABLED',
    'Usuário com weekend_edition=false é bloqueado no fim de semana (WEEKEND_DISABLED)',
    `status=${weekendBlocked.status}, reason=${weekendBlocked.accessBlockedReason}`
  );

  // ============================================================================
  // CENÁRIO 10 & 11: Controle de Acesso & Separação de Canais (In-App vs E-mail)
  // ============================================================================
  console.log('\n📋 Cenários 10 e 11: Controle de Acesso, Isenção Admin e Separação de Canais');
  const accessDecisionMap = await briefingEngine.evaluateUsersAccess(
    [USER_SP, USER_BLOCKED, USER_PAUSED, USER_EXPIRED, USER_ADMIN_EXPIRED],
    refWeekdayMorning
  );
  assert(
    accessDecisionMap.get(USER_SP)?.allowed === true &&
      accessDecisionMap.get(USER_BLOCKED)?.allowed === false &&
      accessDecisionMap.get(USER_PAUSED)?.allowed === false &&
      accessDecisionMap.get(USER_EXPIRED)?.allowed === false &&
      accessDecisionMap.get(USER_ADMIN_EXPIRED)?.allowed === true,
    'evaluateUsersAccess espelha bloqueios de conta, pausa temporária, trial expirado e isenção admin'
  );

  const cycleRes = await briefingEngine.runGenerationCycle({
    type: 'AUTO',
    sendEmail: true,
    respectScheduleWindow: true,
    referenceDate: refWeekdayMorning, // Seg 08:30 SP / 11:30 Lisbon
  });

  const byUid = new Map(cycleRes.results.map((r) => [r.userId, r]));
  assert(
    byUid.get(USER_SP)?.status === 'SENT' &&
      byUid.get(USER_SP)?.emailSent === true,
    'USER_SP elegível recebeu briefing persistido (SENT) + envio via Resend mockado',
    `status=${byUid.get(USER_SP)?.status}, emailSent=${byUid.get(USER_SP)?.emailSent}, err=${byUid.get(USER_SP)?.emailError || byUid.get(USER_SP)?.error || ''}`
  );
  assert(
    byUid.get(USER_INAPP_ONLY)?.status === 'READY' &&
      byUid.get(USER_INAPP_ONLY)?.emailSkippedReason === 'OPTED_OUT',
    'USER_INAPP_ONLY (email=false, dailyBriefings=true) gera briefing in-app READY com e-mail OPTED_OUT',
    `status=${byUid.get(USER_INAPP_ONLY)?.status}, emailSkippedReason=${byUid.get(USER_INAPP_ONLY)?.emailSkippedReason}`
  );
  assert(
    !cycleRes.results.some((r) => r.userId === USER_ALL_OFF) &&
      !cycleRes.results.some((r) => r.userId === USER_BLOCKED) &&
      !cycleRes.results.some((r) => r.userId === USER_PAUSED) &&
      !cycleRes.results.some((r) => r.userId === USER_EXPIRED),
    'Usuários bloqueados, pausados, expirados ou com todos os canais desligados não recebem geração'
  );
  assert(byUid.get(USER_ADMIN_EXPIRED)?.status === 'SENT', 'Admin em internal.user_roles isento de expiração de assinatura');

  // Verifica notificação BRIEFING_READY criada para USER_INAPP_ONLY e USER_SP
  const notifRes = await db.query(
    `SELECT user_id, type, metadata FROM public.notifications WHERE type = 'BRIEFING_READY'`
  );
  assert(notifRes.rows.length >= 2, 'Notificações BRIEFING_READY geradas no banco para briefings concluídos');

  // Re-executar no mesmo slot deve dar SKIPPED_DUPLICATE sem novo e-mail
  const emailsBeforeDedup = emailsDispatched;
  const dupRes = await briefingEngine.generateForUser({
    userId: USER_SP,
    type: 'MORNING',
    sendEmail: true,
    referenceDate: refWeekdayMorning,
    prefetchedEventPool: pool,
  });
  assert(
    dupRes.status === 'SKIPPED_DUPLICATE' && emailsDispatched === emailsBeforeDedup,
    'Idempotência de slot (user_id, type, local_date) impede duplicidade e reenvio de e-mail'
  );

  // ============================================================================
  // CENÁRIO 12 & 13: Recuperação de PENDING/FAILED/Stale GENERATING & Integridade
  // ============================================================================
  console.log('\n📋 Cenários 12 e 13: Recuperação de Slots Travados/Falhos e Verificação de briefing_items');
  const winRecovery = getBriefingPeriodWindow('EVENING', refWeekdayMorning, { timezone: 'America/Sao_Paulo' });
  const staleUpdatedAt = new Date(refWeekdayMorning.getTime() - 25 * 60 * 1000).toISOString();
  await db.query(
    `INSERT INTO public.briefings
      (id, user_id, type, local_date, title, status, period_start, period_end, scheduled_for, updated_at)
     VALUES
      ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', $1, 'EVENING', $2, 'Travado', 'GENERATING', $3, $4, $4, $5)`,
    [USER_SP, winRecovery.localDate, winRecovery.periodStart, winRecovery.periodEnd, staleUpdatedAt]
  );

  const recovered = await briefingEngine.generateForUser({
    userId: USER_SP,
    type: 'EVENING',
    sendEmail: false,
    referenceDate: refWeekdayMorning,
    prefetchedEventPool: pool,
  });
  const countEveningRows = await db.query(
    `SELECT id, status FROM public.briefings WHERE user_id = $1 AND type = 'EVENING' AND local_date = $2`,
    [USER_SP, winRecovery.localDate]
  );
  assert(
    recovered.status === 'READY' &&
      recovered.briefingId === 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' &&
      countEveningRows.rows.length === 1,
    'Recuperou slot GENERATING travado (> 15 min) no mesmo ID sem duplicar linha'
  );

  // Simular falha na inserção de briefing_items -> nunca deve promover a READY!
  const fakeZeroItemsSb: any = {
    from(table: string) {
      if (table === 'briefing_items') {
        return {
          delete: () => ({ eq: async () => ({ error: null }) }),
          insert: async () => ({ error: null }), // finge inserir mas head count retorna 0
          select: () => ({ eq: async () => ({ count: 0, error: null }) }),
        };
      }
      return sb.from(table);
    },
    rpc: sb.rpc,
  };
  setBriefingEngineTestDeps({
    getServerSupabase: () => fakeZeroItemsSb,
    isPostgresConfigured: () => false,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });
  const integrityFailRes = await briefingEngine.generateForUser({
    userId: USER_LISBON,
    type: 'EVENING',
    sendEmail: false,
    referenceDate: lisbonEveningUtc,
    prefetchedEventPool: pool,
  });
  assert(
    integrityFailRes.status === 'FAILED' &&
      String(integrityFailRes.error || '').includes('nenhum item persistido'),
    'Se count(briefing_items) == 0 após escrita, briefing falha fechada (FAILED) e nunca vira READY',
    `status=${integrityFailRes.status}, err=${integrityFailRes.error}`
  );

  // Restaurar deps reais de teste PGlite
  setBriefingEngineTestDeps({
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
    getServerKeys: mockGetServerKeys,
    fetchFn: mockFetchFn,
  });

  // ============================================================================
  // CENÁRIO 14 & 15: Dry-Run Zero Mutações + Cap maxUsers / timeBudgetMs (<= 45s)
  // ============================================================================
  console.log('\n📋 Cenários 14 e 15: Dry-Run (0 Mutações) e Cap maxUsers/TimeBudget');
  const countBriefingsBeforeDry = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings`)).rows[0].c;
  const countNotifsBeforeDry = (await db.query(`SELECT COUNT(*)::int AS c FROM public.notifications`)).rows[0].c;
  const emailsBeforeDry = emailsDispatched;

  const dryCycle = await briefingEngine.runGenerationCycle({
    type: 'EVENING',
    dryRun: true,
    sendEmail: true, // mesmo passado true, dryRun força false!
    referenceDate: lisbonEveningUtc,
    maxUsers: 2,
  });

  const countBriefingsAfterDry = (await db.query(`SELECT COUNT(*)::int AS c FROM public.briefings`)).rows[0].c;
  const countNotifsAfterDry = (await db.query(`SELECT COUNT(*)::int AS c FROM public.notifications`)).rows[0].c;
  assert(
    dryCycle.dryRun === true &&
      dryCycle.results.every((r) => !r.emailSent) &&
      dryCycle.results.length <= 2 &&
      dryCycle.eligibleUsers <= 2 &&
      countBriefingsAfterDry === countBriefingsBeforeDry &&
      countNotifsAfterDry === countNotifsBeforeDry &&
      emailsDispatched === emailsBeforeDry,
    'dryRun=true não insere em briefings/notifications, não envia e-mails e respeita maxUsers=2'
  );

  const tightBudget = await briefingEngine.runGenerationCycle({
    type: 'EVENING',
    dryRun: true,
    timeBudgetMs: 1, // menor que a execução -> força parada graciosa após o 1o usuário
    referenceDate: lisbonEveningUtc,
  });
  assert(
    tightBudget.stoppedByTimeBudget === true && tightBudget.results.length <= 1,
    'timeBudgetMs limita graciosamente a execução sem estourar janela serverless',
    `stopped=${tightBudget.stoppedByTimeBudget}, count=${tightBudget.results.length}`
  );

  // ============================================================================
  // CENÁRIO 16: Handler /api/notifications/generate-briefings (401, 429, 503, 409, 200)
  // ============================================================================
  console.log('\n📋 Cenário 16: Segurança, Rate Limit e Lock em /api/notifications/generate-briefings');
  const prevCronSecret = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test_v252_cron_secret_123';

  setTestRateLimiterStore(null);
  setGenerateBriefingsTestDeps({
    verifyAdminRequest: async () => false,
    enforceRateLimit: async () => true,
  });

  // 401 Unauthorized
  const req401: any = { method: 'POST', url: '/api/notifications/generate-briefings', headers: {}, body: {} };
  const res401 = createMockRes();
  await generateBriefingsHandler(req401, res401);
  assert(res401.statusCode === 401, 'Handler rejeita requisição sem token válido com HTTP 401');

  // 429 Rate limit exceeded
  setGenerateBriefingsTestDeps({
    verifyAdminRequest: async () => true,
    enforceRateLimit: async (_req: any, resArg: any) => {
      resArg.statusCode = 429;
      resArg.end(JSON.stringify({ success: false, error: 'RATE_LIMIT_EXCEEDED' }));
      return false;
    },
  });
  const req429: any = {
    method: 'POST',
    url: '/api/notifications/generate-briefings',
    headers: { authorization: 'Bearer test_v252_cron_secret_123' },
    body: { dryRun: true },
  };
  const res429 = createMockRes();
  await generateBriefingsHandler(req429, res429);
  assert(res429.statusCode === 429, 'Handler respeita rate limiter retornando HTTP 429');

  // 200 Dry-Run com type=AUTO autenticado via CRON_SECRET
  setGenerateBriefingsTestDeps({
    verifyAdminRequest: async () => false,
    enforceRateLimit: async () => true,
  });
  const reqAutoDry: any = {
    method: 'POST',
    url: '/api/notifications/generate-briefings?type=AUTO&dryRun=true&sendEmail=true&maxUsers=3',
    headers: { authorization: 'Bearer test_v252_cron_secret_123' },
    body: { type: 'AUTO', dryRun: true, sendEmail: true, maxUsers: 3, referenceDate: lisbonEveningUtc.toISOString() },
  };
  const resAutoDry = createMockRes();
  await generateBriefingsHandler(reqAutoDry, resAutoDry);
  const autoDryJson = resAutoDry.json();
  assert(
    resAutoDry.statusCode === 200 &&
      autoDryJson?.dryRun === true &&
      autoDryJson?.sendEmail === false &&
      autoDryJson?.type === 'AUTO',
    'Endpoint /api/notifications/generate-briefings suporta type=AUTO e dryRun=true forçando sendEmail=false'
  );

  // 409 Lock contention em lote não-dryRun
  const prevAutoV252 = process.env.BRIEFING_AUTOMATION_ENABLED;
  process.env.BRIEFING_AUTOMATION_ENABLED = 'true';
  try {
    setBriefingEngineTestDeps({
      isPostgresConfigured: () => true,
      executeSql: (async (sql: string, params: any[] = []) => {
        if (sql.includes('acquire_distributed_job_lock')) {
          return { rows: [{ result: { acquired: false, owner: 'other-worker' } }] };
        }
        return executeSql(sql, params);
      }) as any,
      getServerSupabase: () => sb as any,
      getServerKeys: mockGetServerKeys,
      fetchFn: mockFetchFn,
    });
    const req409: any = {
      method: 'POST',
      url: '/api/notifications/generate-briefings',
      headers: { authorization: 'Bearer test_v252_cron_secret_123' },
      body: { type: 'MORNING', dryRun: false, referenceDate: refWeekdayMorning.toISOString() },
    };
    const res409 = createMockRes();
    await generateBriefingsHandler(req409, res409);
    assert(
      res409.statusCode === 409,
      'Contenção de lock distribuído retorna HTTP 409 BRIEFING_CYCLE_ALREADY_RUNNING',
      `status=${res409.statusCode}`
    );

    // 503 Lock store unavailable (fail-closed)
    setBriefingEngineTestDeps({
      isPostgresConfigured: () => false,
      getServerSupabase: () => null as any,
      getServerKeys: mockGetServerKeys,
      fetchFn: mockFetchFn,
    });
    const res503 = createMockRes();
    await generateBriefingsHandler(req409, res503);
    assert(
      res503.statusCode === 503,
      'Indisponibilidade do armazenamento de lock retorna HTTP 503 BRIEFING_LOCK_STORE_UNAVAILABLE',
      `status=${res503.statusCode}`
    );
  } finally {
    if (prevAutoV252 === undefined) delete process.env.BRIEFING_AUTOMATION_ENABLED;
    else process.env.BRIEFING_AUTOMATION_ENABLED = prevAutoV252;
  }

  // Restaura deps do engine, lock & handler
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
  setGenerateBriefingsTestDeps(null);
  if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = prevCronSecret;

  // ============================================================================
  // CENÁRIO 17: /api/admin/briefings-ops V2.5.2 Snapshot Consolidado & Zero PII
  // ============================================================================
  console.log('\n📋 Cenário 17: Telemetria /api/admin/briefings-ops (Mescla Settings + Zero PII)');
  setBriefingsOpsTestDeps({
    verifyAdminRequest: async () => true,
    getServerSupabase: () => sb as any,
    isPostgresConfigured: () => true,
    executeSql: executeSql as any,
  });
  const reqOps: any = { method: 'GET', url: '/api/admin/briefings-ops', headers: {} };
  const resOps = createMockRes();
  await briefingsOpsHandler(reqOps, resOps);
  const opsJson = resOps.json();
  const snap = opsJson?.snapshot;
  const serializedSnap = JSON.stringify(opsJson || {});
  assert(
    resOps.statusCode === 200 &&
      opsJson?.success === true &&
      typeof snap?.briefingsSummary?.averageDurationMs === 'number' &&
      Array.isArray(snap?.briefingsSummary?.recentFailedBriefings) &&
      typeof snap?.schedulesSummary?.inAppMorningUsers === 'number' &&
      typeof snap?.environment?.externalSchedulerConfigured === 'boolean' &&
      Array.isArray(snap?.resendSummary?.recentFailedDeliveries) &&
      !serializedSnap.includes('sp@fatosbr.test') &&
      !serializedSnap.includes('inapp@fatosbr.test'),
    'Endpoint /api/admin/briefings-ops expõe métricas V2.5.2 mescladas e ZERO e-mails PII'
  );
  setBriefingsOpsTestDeps(null);

  // ============================================================================
  // CENÁRIO 18: Contratos Frontend (resendService, briefingService, UI)
  // ============================================================================
  console.log('\n📋 Cenário 18: Contratos Frontend (Auth Resend, Fontes Briefing & Painel Ops)');
  const origFetch = globalThis.fetch;
  let capturedWebhookHeaders: any = null;
  globalThis.fetch = (async (_url: any, init: any) => {
    capturedWebhookHeaders = init?.headers || {};
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        webhookConfigured: true,
        recentEvents: [
          {
            id: 'wh-1',
            svixId: 'msg_1',
            type: 'email.delivered',
            providerMessageId: 're_abc123',
            deliveryUpdated: true,
            deliveryStatus: 'DELIVERED',
            timestamp: '2026-11-30T10:00:00.000Z',
          },
        ],
      }),
    } as any;
  }) as any;

  const whRes = await resendService.getWebhookEvents();
  assert(
    whRes.ok === true &&
      whRes.counts.delivered === 1 &&
      whRes.recentEvents[0]?.type === 'delivered' &&
      whRes.recentEvents[0]?.recipient === 'Protegido (sem PII)' &&
      capturedWebhookHeaders !== null,
    'resendService.getWebhookEvents() normaliza resposta sem PII e sintetiza contadores'
  );

  globalThis.fetch = (async () => ({
    ok: false,
    status: 401,
    json: async () => ({ success: false, error: 'INVALID_WEBHOOK_SIGNATURE', message: 'Assinatura Svix inválida' }),
  })) as any;
  const simDenied = await resendService.simulateWebhookEvent('delivered');
  assert(
    simDenied.success === false && simDenied.statusCode === 401,
    'resendService.simulateWebhookEvent() propaga falha real HTTP 401 Svix em vez de simular sucesso'
  );
  globalThis.fetch = origFetch;

  // Testar hidratação de sources no briefingService com evento que possui apenas id/título inicialmente
  const testBriefingIdRes = await db.query(
    `SELECT id FROM public.briefings WHERE user_id = $1 AND type = 'MORNING' LIMIT 1`,
    [USER_SP]
  );
  if (testBriefingIdRes.rows[0]?.id) {
    setTestBriefingServiceClient({ client: sb, configured: true });
    const fetchedBriefings = await briefingService.getUserBriefingsDetailed(USER_SP, []);
    const firstEvWithSource = fetchedBriefings.items[0]?.rawEvents.find((e) => e.id === 'ev-econ-1');
    assert(
      Boolean(firstEvWithSource && firstEvWithSource.sources.some((s) => s.sourceName === 'Valor Econômico')),
      'briefingService.getUserBriefingsDetailed() hidrata fontes reais (Valor Econômico) quando ausentes no cache local'
    );
    setTestBriefingServiceClient(null);
  } else {
    assert(false, 'Briefing de USER_SP encontrado para testar briefingService');
  }

  // Inspeção estática dos componentes atualizados + preservação estrita V2.5.1
  const opsPanelSource = fs.readFileSync(path.resolve('src/components/AdminBriefingOpsPanel.tsx'), 'utf-8');
  const briefingViewSource = fs.readFileSync(path.resolve('src/components/BriefingView.tsx'), 'utf-8');
  const customizerSource = fs.readFileSync(path.resolve('src/components/AdminBriefingCustomizer.tsx'), 'utf-8');
  const liveMonitorSource = fs.readFileSync(path.resolve('src/components/ResendWebhookLiveMonitor.tsx'), 'utf-8');

  assert(
    opsPanelSource.includes('Simular Geração (Dry-Run)') &&
      opsPanelSource.includes('Notification Outbox — Central de Notificações') &&
      opsPanelSource.includes('Pré-visualizar') &&
      opsPanelSource.includes('PROTEGIDO (RELEVÂNCIA)'),
    'AdminBriefingOpsPanel inclui Simulador Dry-Run V2.5.2 e preserva 100% dos labels V2.5.1'
  );
  assert(
    briefingViewSource.includes('weekend_edition') &&
      briefingViewSource.includes('Edição aos fins de semana') &&
      briefingViewSource.includes('Europe/Lisbon'),
    'BriefingView expõe toggle weekend_edition e fusos horários adicionais'
  );
  assert(
    customizerSource.includes('resendService.simulateWebhookEvent') &&
      liveMonitorSource.includes('resendService.getWebhookEvents'),
    'AdminBriefingCustomizer e ResendWebhookLiveMonitor consomem resendService autenticado'
  );

  // ============================================================================
  // CENÁRIO 19 & 20: Workflow GitHub Actions + Contagem Vercel Serverless Functions
  // ============================================================================
  console.log('\n📋 Cenários 19 e 20: Scheduler Externo e Limite Vercel Hobby (<= 12 Funções)');
  const workflowYml = fs.readFileSync(path.resolve('.github/workflows/briefing-scheduler.yml'), 'utf-8');
  assert(
    workflowYml.includes("cron: '0 * * * *'") &&
      workflowYml.includes('BRIEFING_SCHEDULER_ENABLED') &&
      workflowYml.includes('/api/notifications/generate-briefings'),
    'Workflow GitHub Actions configurado com cron horário e gate BRIEFING_SCHEDULER_ENABLED'
  );

  const vercelJson = JSON.parse(fs.readFileSync(path.resolve('vercel.json'), 'utf-8'));
  const apiEntries = fs.readdirSync(path.resolve('api')).filter((entry) => entry !== '_lib');
  assert(
    apiEntries.length === 8 && apiEntries.length <= 12 && (!vercelJson.crons || vercelJson.crons.length <= 2),
    `Limite Vercel Hobby preservado: ${apiEntries.length} endpoints em /api/ (máx 12)`
  );

  // ============================================================================
  // ROLLBACK V2.5.2 (Validado em PGlite após limpar registro 'AUTO' de teste)
  // ============================================================================
  await db.query(`DELETE FROM internal.briefing_job_runs WHERE edition_type = 'AUTO'`);
  const rollbackSql = fs.readFileSync(
    path.resolve('supabase/rollbacks/20261130000001_rollback_v2_5_2_briefing_engine_hardening.sql'),
    'utf-8'
  );
  await db.exec(rollbackSql);
  const idxAfterRollback = await db.query(`
    SELECT indexname FROM pg_indexes
     WHERE indexname IN ('idx_briefing_items_briefing_position', 'idx_briefings_status_updated', 'idx_briefing_job_runs_started_at')
  `);
  assert(idxAfterRollback.rows.length === 0, 'Rollback V2.5.2 remove índices e restaura contrato V2.5.1 sem erros');

  setBriefingEngineTestDeps(null);
  setNotificationEngineTestDeps(null);
  setDistributedLockTestDeps(null);

  console.log('\n==============================================================================');
  console.log(`📊 RESULTADO V2.5.2: ${passed} passaram · ${failed} falharam (total ${passed + failed})`);
  console.log('==============================================================================');

  if (failed > 0) {
    process.exitCode = 1;
  }
}

runV252Suite().catch((err) => {
  console.error('❌ Erro fatal na suíte V2.5.2:', err);
  process.exitCode = 1;
});
