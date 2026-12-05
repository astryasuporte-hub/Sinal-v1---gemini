/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.7 — SUÍTE DE HOMOLOGAÇÃO FEED INTELLIGENCE & PERSONAL EXPERIENCE
 *
 * Cobre integralmente:
 * - M01/M09: Migração idempotente, rollback limpo e reaplicação V2.7 + RLS real em PostgreSQL (PGlite)
 * - M02/M04/M05: Separação globalRelevanceScore vs personalRelevanceScore vs discoveryScore + anti-bolha + slot #4 + cold-start + explainability lastreada no banco
 * - M03/M04: Feed Modes canônicos (home, explore, following, trending), busca server-side `q`, filtros (`topic`, `entityId`, `sourceId`, `updatedOnly`), facets reais e catálogo sem contagens fictícias
 * - M06: Continuidade de leitura multiusuário (`user_viewed_events`, throttling 20s, `updatedSinceViewed`) e ocultação (`user_hidden_events`)
 * - M08: Segurança estrita (401 em token inválido, 401 em `mode=following` e escrita anônimos, `?userId=` spoofed ignorado, `Cache-Control: private, no-store`, `Vary: Authorization`)
 * - M09: Paginação determinística por cursor `v2` sem duplicados nem saltos + pool amplo (>80 eventos) + latência e SQL count
 * - M10: Consistência entre Feed e Briefing Engine (`selectEventsForUser` exclui ocultos e honra temas do onboarding)
 * - M13: Observabilidade de Feeds sem PII no Admin Intelligence Ops + integridade do Benchmark
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import eventsHandler, {
  decodeEventCursor,
  encodeRankedCursor,
  setEventsHandlerTestDeps,
} from '../api/_lib/handlers/proxy/events.js';
import intelligenceOpsHandler, {
  setIntelligenceOpsTestDeps,
} from '../api/_lib/handlers/admin/intelligenceOps.js';
import {
  computeReadingStateForEvent,
  matchEventToUserFollows,
  rankFeedEvents,
  UserPersonalizationProfile,
} from '../api/_lib/intelligence/relevanceAndPersonalization.js';
import {
  loadCanonicalUserPersonalizationViaSql,
  normalizeSlugToken,
} from '../api/_lib/intelligence/userPersonalization.js';
import {
  loadFeedObservabilitySummary,
  resetFeedObservabilityBuffer,
} from '../api/_lib/intelligence/feedObservability.js';
import { loadVerifiedBenchmarkStatus } from '../api/_lib/intelligence/benchmark.js';
import { briefingEngine, setBriefingEngineTestDeps } from '../api/_lib/briefingEngine.js';
import { setTestRateLimiterStore } from '../api/_lib/rateLimiter.js';

process.env.FATOSBR_TEST_MODE = 'true';
process.env.NODE_ENV = 'test';

let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string, detail?: string) {
  if (cond) {
    passed++;
    console.log(`  ✅ [PASS] ${label}`);
  } else {
    failed++;
    console.error(`  ❌ [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function createMockReq(opts: {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: any;
}) {
  return {
    method: opts.method || 'GET',
    url: opts.url || '/',
    headers: { 'x-forwarded-for': '127.0.0.1', ...(opts.headers || {}) },
    body: opts.body,
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function createMockRes() {
  const headers: Record<string, string> = {};
  let rawBody = '';
  return {
    statusCode: 200,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    getHeader(k: string) {
      return headers[k.toLowerCase()];
    },
    end(chunk?: string) {
      if (chunk) rawBody += chunk;
    },
    json() {
      return rawBody ? JSON.parse(rawBody) : null;
    },
    text() {
      return rawBody;
    },
  };
}

function makeUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

async function createPgliteFixture() {
  const db = new PGlite();

  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS internal;

    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID AS $$
      SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$ LANGUAGE sql STABLE;

    CREATE TABLE public.topics (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT,
      category TEXT,
      brand_color TEXT
    );

    CREATE TABLE public.entities (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      type TEXT NOT NULL DEFAULT 'company',
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT,
      image_url TEXT,
      website_url TEXT,
      country_code TEXT DEFAULT 'BR',
      is_verified BOOLEAN DEFAULT true,
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.news_sources (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      domain TEXT UNIQUE NOT NULL,
      logo_url TEXT,
      country_code TEXT DEFAULT 'BR',
      language_code TEXT DEFAULT 'pt',
      authority_score INTEGER DEFAULT 85,
      is_active BOOLEAN DEFAULT true,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      summary TEXT NOT NULL,
      why_it_matters TEXT,
      what_happened TEXT,
      what_changed TEXT,
      status TEXT NOT NULL DEFAULT 'DEVELOPING',
      editorial_state TEXT NOT NULL DEFAULT 'DEVELOPING',
      relevance_score INTEGER NOT NULL DEFAULT 80,
      confidence_score NUMERIC(5,4) DEFAULT 0.85,
      sources_confirmed_count INTEGER DEFAULT 2,
      source_diversity_count INTEGER NOT NULL DEFAULT 1,
      article_count INTEGER DEFAULT 2,
      relevance_breakdown JSONB DEFAULT '{}'::jsonb,
      update_history JSONB DEFAULT '[]'::jsonb,
      enrichment_provider TEXT,
      last_fact_change_at TIMESTAMPTZ,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      image_url TEXT
    );

    CREATE TABLE public.articles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source_id UUID NOT NULL REFERENCES public.news_sources(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      canonical_url TEXT,
      description TEXT,
      image_url TEXT,
      published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE public.event_articles (
      event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
      article_id UUID NOT NULL REFERENCES public.articles(id) ON DELETE CASCADE,
      similarity_score NUMERIC DEFAULT 1,
      is_primary BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (event_id, article_id)
    );

    CREATE TABLE public.event_entities (
      event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
      entity_id UUID NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
      PRIMARY KEY (event_id, entity_id)
    );

    CREATE TABLE public.event_topics (
      event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
      topic_id UUID NOT NULL REFERENCES public.topics(id) ON DELETE CASCADE,
      PRIMARY KEY (event_id, topic_id)
    );

    CREATE TABLE public.event_sources (
      event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
      source_id UUID NOT NULL REFERENCES public.news_sources(id) ON DELETE CASCADE,
      source_name TEXT,
      domain TEXT,
      logo_url TEXT,
      headline TEXT,
      url TEXT,
      published_at TIMESTAMPTZ,
      PRIMARY KEY (event_id, source_id)
    );

    CREATE TABLE public.user_entity_follows (
      user_id UUID NOT NULL,
      entity_id UUID NOT NULL REFERENCES public.entities(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, entity_id)
    );

    CREATE TABLE public.user_topic_follows (
      user_id UUID NOT NULL,
      topic_id UUID NOT NULL REFERENCES public.topics(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, topic_id)
    );

    CREATE TABLE public.user_source_follows (
      user_id UUID NOT NULL,
      source_id UUID NOT NULL REFERENCES public.news_sources(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, source_id)
    );

    CREATE TABLE public.user_saved_events (
      user_id UUID NOT NULL,
      event_id UUID NOT NULL REFERENCES public.events(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, event_id)
    );

    CREATE TABLE public.user_preferences (
      id UUID PRIMARY KEY,
      selected_themes JSONB DEFAULT '[]'::jsonb
    );

    CREATE TABLE public.profiles (
      id UUID PRIMARY KEY,
      user_id UUID NOT NULL,
      onboarding_status TEXT DEFAULT 'COMPLETED',
      onboarding_data JSONB DEFAULT '{}'::jsonb
    );

    CREATE TABLE public.ai_ingestion_runs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      status TEXT,
      articles_received INTEGER DEFAULT 0,
      articles_valid INTEGER DEFAULT 0,
      duplicates_removed INTEGER DEFAULT 0,
      ambiguous_queued INTEGER DEFAULT 0,
      events_created INTEGER DEFAULT 0,
      events_updated INTEGER DEFAULT 0,
      entity_links_created INTEGER DEFAULT 0,
      ai_calls_count INTEGER DEFAULT 0,
      ai_failures_count INTEGER DEFAULT 0,
      duration_ms INTEGER DEFAULT 0,
      sql_queries_count INTEGER DEFAULT 0,
      provider_usage JSONB DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.ai_clustering_reviews (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      execution_id UUID,
      article_id UUID,
      candidate_event_id UUID,
      similarity_score NUMERIC,
      confidence_score NUMERIC,
      signals JSONB DEFAULT '{}'::jsonb,
      conflict_flags JSONB DEFAULT '[]'::jsonb,
      status TEXT DEFAULT 'PENDING',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  return db;
}

async function runTests() {
  console.log('\n🧪 FATOSBR V2.7 — INICIANDO SUÍTE DE HOMOLOGAÇÃO FEED INTELLIGENCE\n');

  const db = await createPgliteFixture();
  const sqlExec = async (text: string, params: any[] = []) => {
    const res = await db.query(text, params);
    return { rows: res.rows as any[], rowCount: res.affectedRows ?? res.rows.length };
  };

  // =========================================================================
  // BLOCO 1: MIGRAÇÃO IDEMPOTENTE, ROLLBACK, REAPLICAÇÃO & RLS POSTGRESQL
  // =========================================================================
  console.log('1️⃣ Bloco 1: Migração, Rollback, Reaplicação e RLS real em PostgreSQL...');
  const migrationSql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/migrations/20261206000001_v2_7_feed_intelligence.sql'),
    'utf8'
  );
  const rollbackSql = fs.readFileSync(
    path.join(process.cwd(), 'supabase/rollbacks/20261206000001_v2_7_feed_intelligence_down.sql'),
    'utf8'
  );

  await db.exec(migrationSql);
  await db.exec(migrationSql); // Idempotência
  let tablesCheck = await db.query(
    `SELECT to_regclass('public.user_viewed_events')::text AS viewed,
            to_regclass('public.user_hidden_events')::text AS hidden,
            to_regclass('internal.feed_request_telemetry')::text AS telemetry`
  );
  assert(
    Boolean((tablesCheck.rows[0] as any).viewed) &&
      Boolean((tablesCheck.rows[0] as any).hidden) &&
      Boolean((tablesCheck.rows[0] as any).telemetry),
    'Migração V2.7 aplicada idempotentemente (tabelas criadas)'
  );

  await db.exec(rollbackSql);
  tablesCheck = await db.query(
    `SELECT to_regclass('public.user_viewed_events')::text AS viewed,
            to_regclass('public.user_hidden_events')::text AS hidden,
            to_regclass('internal.feed_request_telemetry')::text AS telemetry`
  );
  assert(
    !(tablesCheck.rows[0] as any).viewed &&
      !(tablesCheck.rows[0] as any).hidden &&
      !(tablesCheck.rows[0] as any).telemetry,
    'Rollback V2.7 remove tabelas e índices da V2.7 sem afetar base existente'
  );

  await db.exec(migrationSql);
  tablesCheck = await db.query(
    `SELECT to_regclass('public.user_viewed_events')::text AS viewed,
            to_regclass('public.user_hidden_events')::text AS hidden,
            to_regclass('internal.feed_request_telemetry')::text AS telemetry`
  );
  assert(
    Boolean((tablesCheck.rows[0] as any).viewed) &&
      Boolean((tablesCheck.rows[0] as any).hidden) &&
      Boolean((tablesCheck.rows[0] as any).telemetry),
    'Reaplicação pós-rollback V2.7 bem-sucedida'
  );

  // Semear dados base para testes
  const USER_A = makeUuid(101);
  const USER_B = makeUuid(102);
  const TOPIC_TECH = makeUuid(201);
  const TOPIC_ECON = makeUuid(202);
  const TOPIC_POL = makeUuid(203);
  const TOPIC_ENERGY = makeUuid(204);
  const ENT_NVIDIA = makeUuid(301);
  const ENT_PETRO = makeUuid(302);
  const ENT_BC = makeUuid(303);
  const ENT_UNUSED = makeUuid(304);
  const SRC_VALOR = makeUuid(401);
  const SRC_ESTADAO = makeUuid(402);
  const SRC_REUTERS = makeUuid(403);

  await db.query(
    `INSERT INTO public.topics (id, name, slug, category, brand_color) VALUES
      ($1, 'Tecnologia & IA', 'tecnologia', 'Tech', '#3b82f6'),
      ($2, 'Economia & Macro', 'economia', 'Economia', '#10b981'),
      ($3, 'Política & Regulação', 'politica', 'Política', '#f59e0b'),
      ($4, 'Energia', 'energia', 'Energia', '#8b5cf6')`,
    [TOPIC_TECH, TOPIC_ECON, TOPIC_POL, TOPIC_ENERGY]
  );

  await db.query(
    `INSERT INTO public.entities (id, type, name, slug, description) VALUES
      ($1, 'company', 'Nvidia', 'nvidia', 'Fabricante de semicondutores e IA'),
      ($2, 'company', 'Petrobras', 'petrobras', 'Energia e petróleo'),
      ($3, 'organization', 'Banco Central', 'banco-central', 'Autoridade monetária'),
      ($4, 'company', 'Empresa Sem Eventos', 'empresa-sem-eventos', 'Entidade sem eventos recentes')`,
    [ENT_NVIDIA, ENT_PETRO, ENT_BC, ENT_UNUSED]
  );

  await db.query(
    `INSERT INTO public.news_sources (id, name, slug, domain, authority_score) VALUES
      ($1, 'Valor Econômico', 'valor', 'valor.globo.com', 94),
      ($2, 'Estadão', 'estadao', 'estadao.com.br', 91),
      ($3, 'Reuters', 'reuters', 'reuters.com', 96)`,
    [SRC_VALOR, SRC_ESTADAO, SRC_REUTERS]
  );

  const EV_1 = makeUuid(501);
  const EV_2 = makeUuid(502);
  const EV_3 = makeUuid(503);
  const EV_4 = makeUuid(504);
  const EV_5 = makeUuid(505);

  const now = Date.now();
  await db.query(
    `INSERT INTO public.events (id, title, slug, summary, why_it_matters, what_changed, status, editorial_state, relevance_score, sources_confirmed_count, article_count, last_fact_change_at, published_at, updated_at) VALUES
      ($1, 'Banco Central ajusta taxa Selic após ata do Copom', 'selic-copom', 'Copom define ritmo de juros no país', 'Impacta crédito e câmbio', NULL, 'CONFIRMED', 'CONFIRMED', 92, 3, 3, NULL, $6, $6),
      ($2, 'Nvidia apresenta nova arquitetura de chips para data centers', 'nvidia-chips', 'Nova geração promete menor consumo energético', 'Acelera infraestrutura de IA', 'Nova tabela de especificações publicada', 'UPDATED', 'UPDATED', 86, 2, 2, $7, $8, $7),
      ($3, 'Petrobras anuncia plano de investimentos em refino e transição', 'petrobras-plano', 'Investimentos focam gás natural e biocombustíveis', 'Altera capex plurianual', NULL, 'DEVELOPING', 'DEVELOPING', 84, 2, 2, NULL, $9, $9),
      ($4, 'Marco regulatório de energia limpa avança no Congresso', 'marco-energia-limpa', 'Comissão aprova texto-base para hidrogênio verde', 'Define incentivos setoriais', NULL, 'DEVELOPING', 'DEVELOPING', 88, 2, 2, NULL, $10, $10),
      ($5, 'Reforma tributária entra em fase de regulamentação complementar', 'reforma-tributaria', 'Grupo técnico detalha alíquota de referência', 'Define regras de transição para serviços', NULL, 'CONFIRMED', 'CONFIRMED', 95, 3, 3, NULL, $11, $11)`,
    [
      EV_1,
      EV_2,
      EV_3,
      EV_4,
      EV_5,
      new Date(now - 60 * 60_000).toISOString(),
      new Date(now - 10 * 60_000).toISOString(),
      new Date(now - 3 * 3600_000).toISOString(),
      new Date(now - 2 * 3600_000).toISOString(),
      new Date(now - 4 * 3600_000).toISOString(),
      new Date(now - 5 * 3600_000).toISOString(),
    ]
  );

  await db.query(
    `INSERT INTO public.event_topics (event_id, topic_id) VALUES
      ($1, $6), ($2, $7), ($3, $8), ($4, $8), ($5, $9)`,
    [EV_1, EV_2, EV_3, EV_4, EV_5, TOPIC_ECON, TOPIC_TECH, TOPIC_ENERGY, TOPIC_POL]
  );
  await db.query(
    `INSERT INTO public.event_entities (event_id, entity_id) VALUES
      ($1, $4), ($2, $5), ($3, $6)`,
    [EV_1, EV_2, EV_3, ENT_BC, ENT_NVIDIA, ENT_PETRO]
  );

  // Articles & links for sources
  const ART_1 = makeUuid(601);
  const ART_2 = makeUuid(602);
  const ART_3 = makeUuid(603);
  const ART_4 = makeUuid(604);
  const ART_5 = makeUuid(605);
  await db.query(
    `INSERT INTO public.articles (id, source_id, title, url, published_at) VALUES
      ($1, $6, 'Copom decide taxa', 'https://valor.globo.com/copom', NOW()),
      ($2, $7, 'Nvidia lança arquitetura', 'https://reuters.com/nvidia', NOW()),
      ($3, $8, 'Petrobras detalha plano', 'https://estadao.com.br/petro', NOW()),
      ($4, $6, 'Energia limpa avança', 'https://valor.globo.com/energia', NOW()),
      ($5, $8, 'Reforma avança', 'https://estadao.com.br/reforma', NOW())`,
    [ART_1, ART_2, ART_3, ART_4, ART_5, SRC_VALOR, SRC_REUTERS, SRC_ESTADAO]
  );
  await db.query(
    `INSERT INTO public.event_articles (event_id, article_id) VALUES
      ($1, $6), ($2, $7), ($3, $8), ($4, $9), ($5, $10)`,
    [EV_1, EV_2, EV_3, EV_4, EV_5, ART_1, ART_2, ART_3, ART_4, ART_5]
  );

  // Verificar RLS real no PGlite para user_viewed_events, user_hidden_events e internal.feed_request_telemetry
  await db.query(
    `INSERT INTO public.user_viewed_events (user_id, event_id, viewed_at) VALUES ($1, $2, NOW() - INTERVAL '2 hours')`,
    [USER_A, EV_2]
  );
  await db.query(
    `INSERT INTO public.user_hidden_events (user_id, event_id, reason) VALUES ($1, $2, 'user_hidden')`,
    [USER_A, EV_3]
  );

  // Testar isolamento User B vs User A via SET LOCAL ROLE authenticated
  await db.exec('BEGIN');
  await db.exec(`SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${USER_B}', true);`);
  const userBViewsUserA = await db.query(`SELECT * FROM public.user_viewed_events`);
  const userBHiddensUserA = await db.query(`SELECT * FROM public.user_hidden_events`);
  let userBInsertFailed = false;
  try {
    await db.query(`INSERT INTO public.user_viewed_events (user_id, event_id) VALUES ($1, $2)`, [
      USER_A,
      EV_1,
    ]);
  } catch {
    userBInsertFailed = true;
  }
  await db.exec('ROLLBACK');

  assert(userBViewsUserA.rows.length === 0, 'RLS: User B não consegue ler user_viewed_events de User A');
  assert(userBHiddensUserA.rows.length === 0, 'RLS: User B não consegue ler user_hidden_events de User A');
  assert(userBInsertFailed, 'RLS: User B bloqueado de inserir leitura com user_id de User A');

  // Testar anon e authenticated bloqueados em internal.feed_request_telemetry
  await db.exec('BEGIN');
  await db.exec(`SET LOCAL ROLE anon`);
  let anonBlockedViewed = false;
  try {
    await db.query(`SELECT * FROM public.user_viewed_events`);
  } catch {
    anonBlockedViewed = true;
  }
  await db.exec('ROLLBACK');
  assert(anonBlockedViewed, 'DCL: role anon bloqueada de consultar user_viewed_events');

  await db.exec('BEGIN');
  await db.exec(`SET LOCAL ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${USER_A}', true);`);
  let authBlockedTelemetry = false;
  try {
    await db.query(`SELECT * FROM internal.feed_request_telemetry`);
  } catch {
    authBlockedTelemetry = true;
  }
  await db.exec('ROLLBACK');
  assert(authBlockedTelemetry, 'DCL: role authenticated bloqueada de ler internal.feed_request_telemetry');

  // =========================================================================
  // BLOCO 2: RELEVÂNCIA VS PERSONALIZAÇÃO, ANTI-BOLHA, COLD-START & CONTINUIDADE
  // =========================================================================
  console.log('\n2️⃣ Bloco 2: Motor de Relevância, Personalização, Anti-Bolha, Cold-Start & Explainability...');
  await db.query(`INSERT INTO public.user_entity_follows (user_id, entity_id) VALUES ($1, $2)`, [
    USER_A,
    ENT_NVIDIA,
  ]);
  await db.query(`INSERT INTO public.user_topic_follows (user_id, topic_id) VALUES ($1, $2)`, [
    USER_A,
    TOPIC_TECH,
  ]);
  await db.query(`INSERT INTO public.user_source_follows (user_id, source_id) VALUES ($1, $2)`, [
    USER_A,
    SRC_REUTERS,
  ]);
  await db.query(`INSERT INTO public.user_preferences (id, selected_themes) VALUES ($1, $2::jsonb)`, [
    USER_A,
    JSON.stringify(['tecnologia', 'energia']),
  ]);
  await db.query(
    `INSERT INTO public.profiles (id, user_id, onboarding_status, onboarding_data) VALUES ($1, $1, 'COMPLETED', $2::jsonb)`,
    [USER_A, JSON.stringify({ themes: ['tecnologia', 'energia'] })]
  );

  const loadedA = await loadCanonicalUserPersonalizationViaSql(USER_A, sqlExec);
  assert(loadedA.profile.followedEntityIds.has(ENT_NVIDIA), 'Personalização canônica carrega followedEntityIds');
  assert(loadedA.profile.followedTopicIds?.has(TOPIC_TECH) === true, 'Personalização canônica carrega followedTopicIds');
  assert(loadedA.profile.followedSourceIds.has(SRC_REUTERS), 'Personalização canônica carrega followedSourceIds');
  assert(loadedA.profile.hiddenEventIds.has(EV_3), 'Personalização canônica carrega hiddenEventIds');
  assert(loadedA.profile.viewedEventIds.has(EV_2), 'Personalização canônica carrega viewedEventIds');

  // Nunca inferir seguido por visualização
  const loadedB = await loadCanonicalUserPersonalizationViaSql(USER_B, sqlExec);
  assert(
    loadedB.profile.followedEntityIds.size === 0 &&
      loadedB.profile.followedTopicIds?.size === 0 &&
      loadedB.profile.followedSourceIds.size === 0,
    'Cold-start User B sem follows artificiais (nunca inferidos de cliques/views)'
  );

  // Rankeamento com 6 eventos: testar slot #4 discovery, separação de scores e explainability
  const sampleEvents = [
    {
      id: 'e1',
      title: 'Nvidia expande linha de chips H200',
      category: 'Tecnologia & IA',
      topicIds: [TOPIC_TECH],
      topicSlugs: ['tecnologia'],
      topics: [{ id: TOPIC_TECH, name: 'Tecnologia & IA', slug: 'tecnologia' }],
      relevanceScore: 88,
      publishedAt: new Date(now - 3600_000).toISOString(),
      entities: [{ id: ENT_NVIDIA, name: 'Nvidia' }],
      sources: [{ id: SRC_REUTERS, domain: 'reuters.com', sourceName: 'Reuters' }],
    },
    {
      id: 'e2',
      title: 'Novo compilador acelera clusters de IA',
      category: 'Tecnologia & IA',
      topicIds: [TOPIC_TECH],
      topicSlugs: ['tecnologia'],
      topics: [{ id: TOPIC_TECH, name: 'Tecnologia & IA', slug: 'tecnologia' }],
      relevanceScore: 86,
      publishedAt: new Date(now - 2 * 3600_000).toISOString(),
      entities: [{ id: ENT_NVIDIA, name: 'Nvidia' }],
      sources: [{ id: SRC_REUTERS, domain: 'reuters.com', sourceName: 'Reuters' }],
    },
    {
      id: 'e3',
      title: 'Data centers ampliam demanda elétrica para IA',
      category: 'Tecnologia & IA',
      topicIds: [TOPIC_TECH],
      topicSlugs: ['tecnologia'],
      topics: [{ id: TOPIC_TECH, name: 'Tecnologia & IA', slug: 'tecnologia' }],
      relevanceScore: 93,
      publishedAt: new Date(now - 2 * 3600_000).toISOString(),
      entities: [],
      sources: [{ id: SRC_ESTADAO, domain: 'estadao.com.br', sourceName: 'Estadão' }],
    },
    {
      id: 'e4',
      title: 'Conselho aprova nova diretriz de eficiência',
      category: 'Tecnologia & IA',
      topicIds: [TOPIC_TECH],
      topicSlugs: ['tecnologia'],
      topics: [{ id: TOPIC_TECH, name: 'Tecnologia & IA', slug: 'tecnologia' }],
      relevanceScore: 92,
      publishedAt: new Date(now - 3 * 3600_000).toISOString(),
      entities: [],
      sources: [{ id: SRC_VALOR, domain: 'valor.globo.com', sourceName: 'Valor Econômico' }],
    },
    {
      id: 'e5-discovery',
      title: 'Reforma tributária entra em fase final no Senado',
      category: 'Política & Regulação',
      topicIds: [TOPIC_POL],
      topicSlugs: ['politica'],
      topics: [{ id: TOPIC_POL, name: 'Política & Regulação', slug: 'politica' }],
      relevanceScore: 82,
      sourcesConfirmedCount: 2,
      publishedAt: new Date(now - 30 * 60_000).toISOString(),
      entities: [],
      sources: [{ id: SRC_VALOR, domain: 'valor.globo.com', sourceName: 'Valor Econômico' }],
    },
  ];

  const rankedPersonal = rankFeedEvents(sampleEvents, loadedA.profile, { sortMode: 'personalized', nowMs: now });
  const slot4 = rankedPersonal[3];
  assert(
    rankedPersonal[0].personalRelevanceScore > rankedPersonal[0].globalRelevanceScore ||
      rankedPersonal[0].personalBoost > 0,
    'Score pessoal separado do score editorial global'
  );
  assert(
    Boolean(slot4?.isDiscoverySlot && slot4?.event.id === 'e5-discovery'),
    'Anti-bolha: slot #4 reservado para descoberta fora da bolha com alta relevância global'
  );
  assert(
    rankedPersonal[0].explainability.reasons.every((r) =>
      ['entity_follow', 'topic_follow', 'source_follow', 'user_interest_topic', 'updated_since_viewed'].includes(r.code)
    ),
    'Explainability estritamente lastreada em relações verificadas (sem invenções)'
  );

  // Cold-start para User B
  const rankedColdStart = rankFeedEvents(sampleEvents, loadedB.profile, { sortMode: 'personalized', nowMs: now });
  assert(rankedColdStart[0].explainability.coldStart === true, 'Cold-start marcado explicitamente quando usuário não tem sinais');
  assert(rankedColdStart[0].event.id === 'e3', 'Cold-start prioriza relevância editorial global objetiva');

  // Continuidade de leitura: updatedSinceViewed
  const readingStateUpdated = computeReadingStateForEvent(
    {
      id: EV_2,
      title: 'Nvidia chips',
      category: 'Tech',
      relevanceScore: 86,
      publishedAt: new Date(now - 3 * 3600_000).toISOString(),
      updatedAt: new Date(now - 10 * 60_000).toISOString(),
      lastFactChangeAt: new Date(now - 10 * 60_000).toISOString(),
      whatChanged: 'Novas especificações adicionadas',
    },
    loadedA.profile
  );
  assert(readingStateUpdated.updatedSinceViewed === true, 'Continuidade detecta updatedSinceViewed quando lastFactChangeAt > viewedAt');

  // =========================================================================
  // BLOCO 3: ENDPOINTS HANDLERS (/api/proxy/events & /api/proxy/catalog) + SEGURANÇA
  // =========================================================================
  console.log('\n3️⃣ Bloco 3: Proxy Handlers, Feed Modes, Segurança 401/Headers e Catálogo real...');
  setTestRateLimiterStore({
    async checkAndIncrement() {
      return { allowed: true, current: 1, limit: 100, retry_after: 0, remaining: 99 };
    },
  });
  resetFeedObservabilityBuffer();

  setEventsHandlerTestDeps({
    isPostgresConfigured: () => true,
    executeSql: sqlExec as any,
    resolveUserIdFromToken: async (tok) => {
      if (tok === 'tok-user-a') return USER_A;
      if (tok === 'tok-user-b') return USER_B;
      return null;
    },
  });

  // 3.1 Token inválido -> 401
  const invalidTokReq = createMockReq({
    method: 'GET',
    url: '/api/proxy/events?mode=home',
    headers: { authorization: 'Bearer invalid-jwt' },
  });
  const invalidTokRes = createMockRes();
  await eventsHandler(invalidTokReq, invalidTokRes);
  assert(invalidTokRes.statusCode === 401, 'Segurança: token Bearer inválido retorna HTTP 401');

  // 3.2 mode=following anônimo -> 401
  const anonFollowReq = createMockReq({ method: 'GET', url: '/api/proxy/events?mode=following' });
  const anonFollowRes = createMockRes();
  await eventsHandler(anonFollowReq, anonFollowRes);
  assert(anonFollowRes.statusCode === 401, 'Segurança: mode=following sem sessão retorna HTTP 401');

  // 3.3 POST /api/proxy/events anônimo -> 401
  const anonPostReq = createMockReq({
    method: 'POST',
    url: '/api/proxy/events',
    body: { action: 'mark_viewed', eventId: EV_1 },
  });
  const anonPostRes = createMockRes();
  await eventsHandler(anonPostReq, anonPostRes);
  assert(anonPostRes.statusCode === 401, 'Segurança: escrita em continuidade/ocultação sem sessão retorna HTTP 401');

  // 3.4 ?userId=victim spoofed ignorado
  const spoofReq = createMockReq({
    method: 'GET',
    url: `/api/proxy/events?mode=home&userId=${USER_A}`,
  });
  const spoofRes = createMockRes();
  await eventsHandler(spoofReq, spoofRes);
  const spoofJson = spoofRes.json();
  assert(
    spoofRes.statusCode === 200 && spoofJson.personalized === false && spoofJson.events.some((e: any) => e.id === EV_3),
    'Segurança: ?userId=victim ignorado quando anônimo (não vaza hidden/follows de User A)'
  );

  // 3.5 mode=home autenticado User A: EV_3 oculto não aparece, EV_2 tem updatedSinceViewed, headers privados
  const homeAReq = createMockReq({
    method: 'GET',
    url: `/api/proxy/events?mode=home&sort=personalized&userId=${USER_B}`,
    headers: { authorization: 'Bearer tok-user-a' },
  });
  const homeARes = createMockRes();
  await eventsHandler(homeAReq, homeARes);
  const homeAJson = homeARes.json();
  assert(homeARes.statusCode === 200, 'Home autenticado User A retorna HTTP 200');
  assert(
    String(homeARes.getHeader('cache-control') || '').includes('private') &&
      String(homeARes.getHeader('cache-control') || '').includes('no-store') &&
      String(homeARes.getHeader('vary') || '').toLowerCase().includes('authorization'),
    'Headers privados: Cache-Control: private, no-store e Vary: Authorization em feed autenticado'
  );
  assert(
    !homeAJson.events.some((e: any) => e.id === EV_3),
    'Ocultação: EV_3 ocultado por User A é excluído do feed de User A'
  );
  const ev2HomeA = homeAJson.events.find((e: any) => e.id === EV_2);
  assert(
    Boolean(ev2HomeA?.updatedSinceViewed && ev2HomeA?.readingState?.updatedSinceViewed),
    'Home autenticado expõe readingState.updatedSinceViewed para evento atualizado após leitura'
  );

  // 3.6 mode=following para User B (sem follows, mesmo tendo views) => retorna vazio, nunca inferido
  await db.query(`INSERT INTO public.user_viewed_events (user_id, event_id, viewed_at) VALUES ($1, $2, NOW())`, [
    USER_B,
    EV_1,
  ]);
  const followBReq = createMockReq({
    method: 'GET',
    url: '/api/proxy/events?mode=following',
    headers: { authorization: 'Bearer tok-user-b' },
  });
  const followBRes = createMockRes();
  await eventsHandler(followBReq, followBRes);
  assert(
    followBRes.statusCode === 200 && followBRes.json().events.length === 0,
    'Seguindo estrito: User B com visualizações mas sem follows recebe 0 eventos'
  );

  // mode=following para User A -> retorna apenas EV_2 (Nvidia + Tech + Reuters) e NÃO EV_1/EV_4/EV_5
  const followAReq = createMockReq({
    method: 'GET',
    url: '/api/proxy/events?mode=following',
    headers: { authorization: 'Bearer tok-user-a' },
  });
  const followARes = createMockRes();
  await eventsHandler(followAReq, followARes);
  const followAJson = followARes.json();
  assert(
    followAJson.events.length === 1 && followAJson.events[0].id === EV_2,
    'Seguindo estrito: User A recebe exatamente os acontecimentos ligados a follows persistidos'
  );

  // 3.7 mode=explore + includeExploreFacets + filtros q, topic, entityId, sourceId, updatedOnly
  const exploreReq = createMockReq({
    method: 'GET',
    url: '/api/proxy/events?mode=explore&includeExploreFacets=true',
  });
  const exploreRes = createMockRes();
  await eventsHandler(exploreReq, exploreRes);
  const exploreJson = exploreRes.json();
  assert(
    exploreRes.statusCode === 200 &&
      exploreJson.exploreFacets &&
      Array.isArray(exploreJson.exploreFacets.topics) &&
      exploreJson.exploreFacets.updatedEventsCount >= 1,
    'Explorar retorna facets reais (topics, trendingEntities, updatedEventsCount)'
  );

  const exploreSearchRes = createMockRes();
  await eventsHandler(
    createMockReq({ method: 'GET', url: '/api/proxy/events?mode=explore&q=hidrog' }),
    exploreSearchRes
  );
  assert(
    exploreSearchRes.json().events.length === 1 && exploreSearchRes.json().events[0].id === EV_4,
    'Busca server-side `q=hidrog` encontra apenas EV_4 no banco'
  );

  const exploreEntityRes = createMockRes();
  await eventsHandler(
    createMockReq({ method: 'GET', url: `/api/proxy/events?mode=explore&entityId=${ENT_BC}` }),
    exploreEntityRes
  );
  assert(
    exploreEntityRes.json().events.length === 1 && exploreEntityRes.json().events[0].id === EV_1,
    'Filtro server-side `entityId` retorna apenas EV_1 vinculado ao Banco Central'
  );

  const exploreUpdatedRes = createMockRes();
  await eventsHandler(
    createMockReq({ method: 'GET', url: '/api/proxy/events?mode=explore&updatedOnly=true' }),
    exploreUpdatedRes
  );
  assert(
    exploreUpdatedRes.json().events.some((e: any) => e.id === EV_2) &&
      !exploreUpdatedRes.json().events.some((e: any) => e.id === EV_1),
    'Filtro `updatedOnly=true` retorna apenas eventos com atualização material'
  );

  // 3.8 Catalogo real (/api/proxy/catalog)
  const catReq = createMockReq({ method: 'GET', url: '/api/proxy/catalog' });
  const catRes = createMockRes();
  await eventsHandler(catReq, catRes);
  const catJson = catRes.json();
  const unusedEntity = (catJson.entities || []).find((e: any) => e.id === ENT_UNUSED);
  const nvidiaEntity = (catJson.entities || []).find((e: any) => e.id === ENT_NVIDIA);
  assert(
    Array.isArray(catJson.topics) && catJson.topics.length === 4,
    'Catálogo inclui array real de topics'
  );
  assert(
    unusedEntity?.recentEventsCount === 0 && (nvidiaEntity?.recentEventsCount || 0) >= 1,
    'Catálogo computa recentEventsCount real (0 para entidade sem eventos, >0 para Nvidia)'
  );

  // 3.9 POST mark_viewed + throttling 20s + toggle_hide
  const mark1Res = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'POST',
      url: '/api/proxy/events',
      headers: { authorization: 'Bearer tok-user-a' },
      body: { action: 'mark_viewed', eventId: EV_1 },
    }),
    mark1Res
  );
  const mark2Res = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'POST',
      url: '/api/proxy/events',
      headers: { authorization: 'Bearer tok-user-a' },
      body: { action: 'mark_viewed', eventId: EV_1 },
    }),
    mark2Res
  );
  assert(
    mark1Res.statusCode === 200 &&
      mark1Res.json().throttled === false &&
      mark2Res.statusCode === 200 &&
      mark2Res.json().throttled === true,
    'POST mark_viewed persiste leitura e aplica throttling de 20s em chamadas repetidas'
  );

  const toggleHideRes = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'POST',
      url: '/api/proxy/events',
      headers: { authorization: 'Bearer tok-user-b' },
      body: { action: 'hide_event', eventId: EV_4 },
    }),
    toggleHideRes
  );
  const homeBRes = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'GET',
      url: '/api/proxy/events?mode=home',
      headers: { authorization: 'Bearer tok-user-b' },
    }),
    homeBRes
  );
  assert(
    toggleHideRes.statusCode === 200 &&
      !homeBRes.json().events.some((e: any) => e.id === EV_4) &&
      homeAJson.events.some((e: any) => e.id === EV_4),
    'Ocultação isolada: EV_4 oculto para User B permanece visível para User A'
  );

  // =========================================================================
  // BLOCO 4: PAGINAÇÃO DETERMINÍSTICA POR CURSOR + POOL AMPLO (>80 EVENTOS) + LATÊNCIA
  // =========================================================================
  console.log('\n4️⃣ Bloco 4: Paginação Determinística por Cursor V2, Pool Amplo (>80) e Latência...');
  const batchIds: string[] = [];
  for (let i = 0; i < 82; i++) {
    const eid = makeUuid(1000 + i);
    batchIds.push(eid);
    const pub = new Date(now - (10 + i) * 3600_000).toISOString();
    await db.query(
      `INSERT INTO public.events (id, title, slug, summary, status, editorial_state, relevance_score, published_at, updated_at)
       VALUES ($1, $2, $3, $4, 'DEVELOPING', 'DEVELOPING', $5, $6, $6)`,
      [eid, `Evento lote ${i}`, `evento-lote-${i}`, `Resumo lote ${i}`, 70 + (i % 15), pub]
    );
  }
  // Vincular evento mais antigo (#81) à entidade seguida por User A (ENT_NVIDIA)
  const deepFollowedId = batchIds[80];
  await db.query(`INSERT INTO public.event_entities (event_id, entity_id) VALUES ($1, $2)`, [
    deepFollowedId,
    ENT_NVIDIA,
  ]);
  await db.query(`INSERT INTO public.event_topics (event_id, topic_id) VALUES ($1, $2)`, [
    deepFollowedId,
    TOPIC_TECH,
  ]);

  const p1Start = Date.now();
  const p1Res = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'GET',
      url: '/api/proxy/events?mode=home&sort=personalized&limit=6',
      headers: { authorization: 'Bearer tok-user-a' },
    }),
    p1Res
  );
  const p1Dur = Date.now() - p1Start;
  const p1Json = p1Res.json();
  const decodedP1Cursor = decodeEventCursor(p1Json.nextCursor);

  const p2Res = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'GET',
      url: `/api/proxy/events?mode=home&sort=personalized&limit=6&cursor=${encodeURIComponent(p1Json.nextCursor)}`,
      headers: { authorization: 'Bearer tok-user-a' },
    }),
    p2Res
  );
  const p2Json = p2Res.json();

  const p3Res = createMockRes();
  await eventsHandler(
    createMockReq({
      method: 'GET',
      url: `/api/proxy/events?mode=home&sort=personalized&limit=6&cursor=${encodeURIComponent(p2Json.nextCursor)}`,
      headers: { authorization: 'Bearer tok-user-a' },
    }),
    p3Res
  );
  const p3Json = p3Res.json();

  const allPagedIds = [
    ...p1Json.events.map((e: any) => e.id),
    ...p2Json.events.map((e: any) => e.id),
    ...p3Json.events.map((e: any) => e.id),
  ];
  const uniquePagedIds = new Set(allPagedIds);
  assert(
    decodedP1Cursor?.version === 2 &&
      p1Json.events.length === 6 &&
      p2Json.events.length === 6 &&
      p3Json.events.length === 6 &&
      uniquePagedIds.size === 18,
    'Cursor V2 paginado em 3 páginas consecutivas com zero duplicações (18 itens únicos)'
  );
  assert(
    p1Json.events.some((e: any) => e.id === deepFollowedId),
    'Pool amplo (>80 eventos): evento antigo vinculado a entidade seguida emerge na Página 1 personalizada'
  );
  assert(p1Dur < 1000, `Latência de feed em PGlite aceitável (${p1Dur}ms < 1000ms)`);

  // 4.2 Regressão do fallback legacy (42703 em v27/v26 deve usar 9 parâmetros sem mismatch de bind)
  let legacyQueryParamCount = -1;
  setEventsHandlerTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (async (text: string, params: any[] = []) => {
      if (text.includes('e.what_changed') && text.includes('e.editorial_state')) {
        const err: any = new Error('column e.editorial_state does not exist');
        err.code = '42703';
        throw err;
      }
      if (text.includes('AS editorial_state')) {
        legacyQueryParamCount = params.length;
      }
      return sqlExec(text, params);
    }) as any,
    resolveUserIdFromToken: async () => null,
  });
  const legacyFallbackRes = createMockRes();
  await eventsHandler(createMockReq({ method: 'GET', url: '/api/proxy/events?mode=explore&limit=3' }), legacyFallbackRes);
  assert(
    legacyFallbackRes.statusCode === 200 &&
      legacyQueryParamCount === 9 &&
      Array.isArray(legacyFallbackRes.json()?.events) &&
      legacyFallbackRes.json().events.length === 3,
    'Fallback SQL legacy/minimal recebe exatamente 9 parâmetros ($1..$9) sem erro de bind'
  );
  setEventsHandlerTestDeps({
    isPostgresConfigured: () => true,
    executeSql: sqlExec as any,
    resolveUserIdFromToken: async (tok) => {
      if (tok === 'tok-user-a') return USER_A;
      if (tok === 'tok-user-b') return USER_B;
      return null;
    },
  });

  // =========================================================================
  // BLOCO 5: CONSISTÊNCIA COM BRIEFING ENGINE + ADMIN OBSERVABILITY SEM PII + BENCHMARK
  // =========================================================================
  console.log('\n5️⃣ Bloco 5: Briefing Engine Consistency, Feed Observability sem PII e Benchmark...');

  const mockSupabaseForBriefing = {
    from(table: string) {
      const state: any = { filters: [] as Array<[string, any]>, inFilter: null as any, limitNum: 100 };
      const chain: any = {
        select() {
          return chain;
        },
        eq(col: string, val: any) {
          state.filters.push([col, val]);
          return chain;
        },
        in(col: string, vals: any[]) {
          state.inFilter = [col, vals];
          return chain;
        },
        gte() {
          return chain;
        },
        neq() {
          return chain;
        },
        order() {
          return chain;
        },
        limit(n: number) {
          state.limitNum = n;
          return chain;
        },
        then(resolve: any) {
          (async () => {
            const whereClauses: string[] = [];
            const params: any[] = [];
            for (const [col, val] of state.filters) {
              params.push(val);
              whereClauses.push(`${col}::text = $${params.length}`);
            }
            if (state.inFilter) {
              params.push(state.inFilter[1]);
              whereClauses.push(`${state.inFilter[0]}::text = ANY($${params.length}::text[])`);
            }
            const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
            const res = await db.query(`SELECT * FROM public.${table} ${whereSql} LIMIT ${state.limitNum}`, params);
            resolve({ data: res.rows, error: null });
          })().catch((err) => resolve({ data: [], error: err }));
        },
      };
      return chain;
    },
  };

  setBriefingEngineTestDeps({
    getServerSupabase: () => mockSupabaseForBriefing as any,
    isPostgresConfigured: () => true,
    executeSql: sqlExec as any,
  });

  const briefingSelectionA = await briefingEngine.selectEventsForUser(USER_A, {
    type: 'MORNING',
    limit: 10,
  });
  assert(
    !briefingSelectionA.some((e: any) => e.id === EV_3),
    'Briefing Engine exclui eventos presentes em user_hidden_events (EV_3 excluído para User A)'
  );
  assert(
    briefingSelectionA.some((e: any) => e.id === EV_2),
    'Briefing Engine prioriza eventos alinhados com follows/temas do usuário (EV_2 incluído)'
  );

  // Admin Intelligence Ops + Feed Observability PII-free
  setIntelligenceOpsTestDeps({
    verifyAdminRequest: async () => ({ authorized: true, authType: 'admin_session', email: 'admin@test.local' }),
    isPostgresConfigured: () => true,
    executeSql: sqlExec as any,
  });
  const opsRes = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({ method: 'GET', url: '/api/admin/intelligence-ops' }),
    opsRes
  );
  const opsJson = opsRes.json();
  const feedObs = opsJson?.snapshot?.feedObservability;
  const serializedObs = JSON.stringify(feedObs || {});
  assert(
    opsRes.statusCode === 200 &&
      feedObs &&
      feedObs.totalRequests24h >= 5 &&
      Array.isArray(feedObs.byMode) &&
      feedObs.byMode.some((m: any) => m.mode === 'home' && m.requests24h > 0),
    'Admin Intelligence Ops retorna telemetria agregada de Feed Observability V2.7'
  );
  assert(
    !serializedObs.includes(USER_A) &&
      !serializedObs.includes(USER_B) &&
      !serializedObs.includes('tok-user-') &&
      !serializedObs.includes('@'),
    'Observabilidade V2.7 100% livre de PII (sem userId, tokens ou e-mails)'
  );

  // Benchmark integrity check
  const benchStatus = loadVerifiedBenchmarkStatus();
  assert(
    benchStatus.status === 'VERIFIED' && !benchStatus.isStale,
    `Integridade do Benchmark V2.6.1.1 preservada (${benchStatus.status})`
  );

  // =========================================================================
  // BLOCO 6: VERIFICAÇÃO DE CONTRATOS FRONTEND & VERCEL LIMIT
  // =========================================================================
  console.log('\n6️⃣ Bloco 6: Guardrails Arquiteturais (Vercel Functions <= 12 & Zero Fake UI)...');
  const apiFiles: string[] = [];
  const walkApi = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '_lib') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walkApi(full);
      else if (entry.name.endsWith('.ts') || entry.name.endsWith('.js')) apiFiles.push(full);
    }
  };
  walkApi(path.join(process.cwd(), 'api'));
  assert(apiFiles.length <= 12, `Limite Vercel Serverless Functions respeitado (${apiFiles.length}/12 rotas em api/)`);

  const exploreSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/ExploreView.tsx'), 'utf8');
  const followingSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/FollowingView.tsx'), 'utf8');
  const entityModalSrc = fs.readFileSync(path.join(process.cwd(), 'src/components/EntityDetailModal.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/App.tsx'), 'utf8');

  assert(
    !exploreSrc.includes('EXPLORE_TRENDING_ITEMS') &&
      !exploreSrc.includes('+ 6K interesses') &&
      exploreSrc.includes("mode: 'explore'"),
    'ExploreView usa descoberta real server-side sem dados estáticos ou contagens fictícias'
  );
  assert(
    !followingSrc.includes('|| 12') && !followingSrc.includes('|| 15') && !followingSrc.includes('|| 50'),
    'FollowingView sem contagens falsas fallback (12/15/50)'
  );
  assert(
    !entityModalSrc.includes('allEvents.slice(0, 3)') && !entityModalSrc.includes('1998'),
    'EntityDetailModal sem fallback falso de eventos ou metadados fabricados'
  );
  assert(
    !appSrc.includes('HIGHLIGHTED_ENTITIES') &&
      !appSrc.includes('TRENDING_SUBJECTS') &&
      appSrc.includes('recordEventViewed') &&
      appSrc.includes('toggleHideEvent'),
    'App.tsx usa sidebar real, registra leitura e persistência de ocultação sem mocks'
  );

  // Limpeza de hooks de teste
  setEventsHandlerTestDeps(null);
  setIntelligenceOpsTestDeps(null);
  setBriefingEngineTestDeps(null);
  await db.close();

  console.log(`\n📊 RESULTADO V2.7: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error('❌ Erro fatal na suíte V2.7:', err);
  process.exit(1);
});
