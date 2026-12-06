/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.7.1 — SUÍTE DE ESTABILIDADE FINAL DO CATÁLOGO, BUSCA E FEEDS
 *
 * Valida integralmente contra o schema estrito de produção (public.topics SEM category/brand_color):
 * 1. Guardrails estáticos de contrato (zero queries a category/brand_color em topics, auth-scoped cacheKey, Vercel <= 12)
 * 2. /api/proxy/catalog com schema real de produção (10 tópicos ativos + inativos filtrados, ETag 304, fallback SB, partial topics, 503, vazio legítimo)
 * 3. Busca server-side `q` (título, resumo, entidade, tema e fonte) e filtros (`topic` por UUID/slug/nome, `entityId`, `sourceId`, `updatedOnly`) em PG e fallback SB
 * 4. Feeds Home, Explorar e Seguindo (401 anônimo/inválido, cold-start, janela com eventos ocultos em sort=recent, isolamento multiusuário)
 * 5. Continuidade de leitura (`mark_viewed`, throttling, `updatedSinceViewed`, `toggle_hide`, `unhide`)
 * 6. Resiliência de telemetria sem PII + medição real de p50 / p95 / SQL count
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import eventsHandler, { setEventsHandlerTestDeps } from '../api/_lib/handlers/proxy/events.js';
import {
  loadFeedObservabilitySummary,
  resetFeedObservabilityBuffer,
} from '../api/_lib/intelligence/feedObservability.js';
import { setTestRateLimiterStore } from '../api/_lib/rateLimiter.js';
import { briefingEngine, setBriefingEngineTestDeps } from '../api/_lib/briefingEngine.js';
import { userService, setTestUserServiceClient } from '../src/services/userService.js';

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

function makeUuid(prefix: string, n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `${prefix}-0000-4000-8000-${hex}`;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function createStrictProductionDb() {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE SCHEMA IF NOT EXISTS internal;

    -- Schema ESTRITO igual ao Supabase de produção:
    -- public.topics POSSUI icon, image_url, is_active, is_featured e NÃO POSSUI category nem brand_color!
    CREATE TABLE public.topics (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      description TEXT,
      icon TEXT,
      image_url TEXT,
      is_active BOOLEAN DEFAULT true,
      is_featured BOOLEAN DEFAULT false,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      search_vector TEXT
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
      slug TEXT UNIQUE,
      summary TEXT,
      why_it_matters TEXT,
      status TEXT DEFAULT 'CONFIRMED',
      editorial_state TEXT DEFAULT 'CONFIRMED',
      what_happened TEXT,
      what_changed TEXT,
      confidence_score NUMERIC DEFAULT 0.9,
      source_diversity_count INTEGER DEFAULT 1,
      relevance_score INTEGER DEFAULT 70,
      relevance_breakdown JSONB DEFAULT '{}'::jsonb,
      update_history JSONB DEFAULT '[]'::jsonb,
      enrichment_provider TEXT,
      article_count INTEGER DEFAULT 1,
      published_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      last_updated_at TIMESTAMPTZ DEFAULT NOW(),
      last_fact_change_at TIMESTAMPTZ
    );

    CREATE TABLE public.articles (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source_id UUID REFERENCES public.news_sources(id),
      title TEXT NOT NULL,
      url TEXT NOT NULL,
      canonical_url TEXT,
      description TEXT,
      published_at TIMESTAMPTZ DEFAULT NOW(),
      image_url TEXT
    );

    CREATE TABLE public.event_articles (
      event_id UUID NOT NULL,
      article_id UUID NOT NULL,
      is_primary BOOLEAN DEFAULT false
    );

    CREATE TABLE public.event_topics (
      event_id UUID NOT NULL,
      topic_id UUID NOT NULL
    );

    CREATE TABLE public.event_entities (
      event_id UUID NOT NULL,
      entity_id UUID NOT NULL
    );

    CREATE TABLE public.profiles (
      id UUID PRIMARY KEY,
      user_id UUID,
      email TEXT,
      full_name TEXT,
      onboarding_status TEXT DEFAULT 'COMPLETED',
      onboarding_step INTEGER DEFAULT 4,
      onboarding_data JSONB DEFAULT '{}'::jsonb
    );

    CREATE TABLE public.user_preferences (
      id UUID PRIMARY KEY,
      selected_themes JSONB DEFAULT '[]'::jsonb
    );

    CREATE TABLE public.user_entity_follows (
      user_id UUID NOT NULL,
      entity_id UUID NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, entity_id)
    );

    CREATE TABLE public.user_topic_follows (
      user_id UUID NOT NULL,
      topic_id UUID NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, topic_id)
    );

    CREATE TABLE public.user_source_follows (
      user_id UUID NOT NULL,
      source_id UUID NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, source_id)
    );

    CREATE TABLE public.user_saved_events (
      user_id UUID NOT NULL,
      event_id UUID NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, event_id)
    );

    CREATE TABLE public.user_viewed_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      event_id UUID NOT NULL,
      viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_event_updated_at TIMESTAMPTZ,
      view_count INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (user_id, event_id)
    );

    CREATE TABLE public.user_hidden_events (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      event_id UUID NOT NULL,
      reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, event_id)
    );

    CREATE TABLE internal.feed_request_telemetry (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      feed_mode TEXT NOT NULL,
      auth_state TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      sql_queries_count INTEGER NOT NULL DEFAULT 0,
      http_status INTEGER NOT NULL DEFAULT 200,
      result_count INTEGER NOT NULL DEFAULT 0,
      is_empty BOOLEAN NOT NULL DEFAULT false,
      used_cursor BOOLEAN NOT NULL DEFAULT false,
      cache_hit BOOLEAN NOT NULL DEFAULT false,
      fallback_used BOOLEAN NOT NULL DEFAULT false,
      prefs_failed BOOLEAN NOT NULL DEFAULT false,
      error_code TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  return db;
}

async function main() {
  console.log('\n🧪 FATOSBR V2.7.1 — SUÍTE DE ESTABILIDADE CATÁLOGO, BUSCA & FEEDS\n');
  setTestRateLimiterStore({
    checkAndIncrement: async () => ({ allowed: true, remaining: 99, resetMs: 60_000 }),
  });
  resetFeedObservabilityBuffer();

  // ---------------------------------------------------------------------------
  // BLOCO 1: Guardrails estáticos de contrato e schema
  // ---------------------------------------------------------------------------
  console.log('1️⃣ Guardrails estáticos de contrato (schema topics, cacheKey, UI sem hardcode)...');
  {
    const eventsCode = fs.readFileSync(path.resolve('api/_lib/handlers/proxy/events.ts'), 'utf8');
    const eventSvcCode = fs.readFileSync(path.resolve('src/services/eventService.ts'), 'utf8');
    const adminSvcCode = fs.readFileSync(path.resolve('src/services/adminService.ts'), 'utf8');
    const dbTypesCode = fs.readFileSync(path.resolve('src/types/database.ts'), 'utf8');
    const exploreCode = fs.readFileSync(path.resolve('src/components/ExploreView.tsx'), 'utf8');
    const appCode = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');

    assert(
      !eventsCode.includes('SELECT id, name, slug, category, description') &&
        !eventsCode.includes('row.brand_color') &&
        !eventsCode.includes('t.category') &&
        !eventsCode.includes('t_f.category'),
      'events.ts não consulta category ou brand_color em public.topics'
    );
    assert(
      !eventSvcCode.includes("TOPIC_COLUMNS = 'id, name, slug, description, category, brand_color'") &&
        !eventSvcCode.includes('t.brand_color') &&
        !eventSvcCode.includes('category: t.category'),
      'eventService.ts usa colunas reais de public.topics (sem category/brand_color)'
    );
    assert(
      eventSvcCode.includes('authFingerprint') &&
        eventSvcCode.includes('events:page:${authFingerprint}:'),
      'eventService.ts segmenta dedupInFlight por fingerprint de autenticação'
    );
    assert(
      !adminSvcCode.includes("from('topics').upsert({\n            id: t.id,\n            name: t.name,\n            slug: t.slug,\n            description: t.description,\n            category:"),
      'adminService.ts não envia category/brand_color inexistentes para topics'
    );
    assert(
      !/topics:\s*\{\s*Row:\s*\{[^}]*\b(category|brand_color)\b/s.test(dbTypesCode),
      'database.ts alinha schema de public.topics sem category/brand_color'
    );
    assert(
      !exploreCode.includes('Economia & Macro') && !exploreCode.includes('Regulação & Política'),
      'ExploreView.tsx deriva pills de categoria dinamicamente do catálogo real'
    );
    assert(
      !appCode.includes('eventService.getTopics().then((remoteTopics)') &&
        appCode.includes('followedIdsRef') &&
        appCode.includes('savedEventIdsRef'),
      'App.tsx elimina sobrescrita cega de topics/follows e estabiliza deps do loadCanonicalFeed'
    );

    const apiFiles: string[] = [];
    const walkApi = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '_lib') walkApi(full);
        } else if (entry.name.endsWith('.ts')) {
          apiFiles.push(full);
        }
      }
    };
    walkApi(path.resolve('api'));
    assert(apiFiles.length <= 12, `Limite Vercel <= 12 mantido (${apiFiles.length}/12)`);
  }

  // ---------------------------------------------------------------------------
  // BLOCO 2: PostgreSQL estrito (10 tópicos ativos + 2 inativos, entidades, fontes, 90 eventos)
  // ---------------------------------------------------------------------------
  console.log('\n2️⃣ Catálogo & Feeds em PostgreSQL estrito (sem category/brand_color em topics)...');
  const db = await createStrictProductionDb();

  const userA = makeUuid('aaaaaaaa', 1);
  const userB = makeUuid('bbbbbbbb', 2);

  const topicIds = Array.from({ length: 10 }, (_, i) => makeUuid('11111111', i + 1));
  const inactiveTopicIds = [makeUuid('11111111', 98), makeUuid('11111111', 99)];

  const topicDefs = [
    ['Economia', 'economia', 'Política monetária, câmbio e indicadores fiscais', 'trending-up', true],
    ['Política', 'politica', 'Congresso, STF e decisões do Executivo', 'landmark', true],
    ['Negócios', 'negocios', 'Empresas, fusões e resultados corporativos', 'briefcase', true],
    ['Tecnologia', 'tecnologia', 'IA, semicondutores e infraestrutura digital', 'cpu', true],
    ['Energia', 'energia', 'Petróleo, matriz elétrica e transição energética', 'zap', true],
    ['Mundo', 'mundo', 'Geopolítica e comércio internacional', 'globe', true],
    ['Ciência', 'ciencia', 'Pesquisa, espaço e inovação científica', 'atom', false],
    ['Saúde', 'saude', 'Regulação sanitária e biotecnologia', 'heart-pulse', false],
    ['Meio Ambiente', 'meio-ambiente', 'Clima, desmatamento e ESG', 'leaf', false],
    ['Cultura', 'cultura', 'Produção cultural e audiovisual', 'book-open', false],
  ] as const;

  const entPetrobras = makeUuid('22222222', 1);
  const entBc = makeUuid('22222222', 2);
  const entNvidia = makeUuid('22222222', 3);
  const entInactive = makeUuid('22222222', 99);

  const srcValor = makeUuid('33333333', 1);
  const srcEstadao = makeUuid('33333333', 2);
  const srcReuters = makeUuid('33333333', 3);
  const srcInactive = makeUuid('33333333', 99);

  const evPetrobras = makeUuid('44444444', 1);
  const evValorSource = makeUuid('44444444', 2);
  const evUpdated = makeUuid('44444444', 3);
  const evHiddenA = makeUuid('44444444', 4);
  const evOldFollowed = makeUuid('44444444', 85);

  try {
    for (let i = 0; i < topicDefs.length; i++) {
      const [name, slug, description, icon, featured] = topicDefs[i];
      await db.query(
        `INSERT INTO public.topics (id, name, slug, description, icon, image_url, is_active, is_featured)
         VALUES ($1, $2, $3, $4, $5, $6, true, $7)`,
        [topicIds[i], name, slug, description, icon, `https://cdn.example/topics/${slug}.png`, featured]
      );
    }
    await db.query(
      `INSERT INTO public.topics (id, name, slug, description, is_active, is_featured)
       VALUES
         ($1, 'Tópico Inativo 1', 'inativo-1', 'Não deve aparecer', false, false),
         ($2, 'Tópico Inativo 2', 'inativo-2', 'Também inativo', false, false)`,
      [inactiveTopicIds[0], inactiveTopicIds[1]]
    );

    await db.query(
      `INSERT INTO public.entities (id, type, name, slug, description, image_url, website_url, is_active)
       VALUES
         ($1, 'company', 'Petrobras', 'petrobras', 'Energia estatal brasileira', 'https://cdn.example/petro.png', 'https://petrobras.com.br', true),
         ($2, 'organization', 'Banco Central', 'banco-central', 'Autoridade monetária', 'https://cdn.example/bc.png', 'https://bcb.gov.br', true),
         ($3, 'company', 'Nvidia', 'nvidia', 'Chips de IA', 'https://cdn.example/nv.png', 'https://nvidia.com', true),
         ($4, 'company', 'Entidade Desativada', 'desativada', 'Inativa', null, null, false)`,
      [entPetrobras, entBc, entNvidia, entInactive]
    );

    await db.query(
      `INSERT INTO public.news_sources (id, name, slug, domain, logo_url, authority_score, is_active)
       VALUES
         ($1, 'Valor Econômico', 'valor-economico', 'valor.globo.com', 'https://cdn.example/valor.png', 96, true),
         ($2, 'Estadão', 'estadao', 'estadao.com.br', 'https://cdn.example/estadao.png', 94, true),
         ($3, 'Reuters Brasil', 'reuters-brasil', 'reuters.com', 'https://cdn.example/reuters.png', 97, true),
         ($4, 'Fonte Arquivada', 'fonte-arquivada', 'arquivada.invalid', null, 10, false)`,
      [srcValor, srcEstadao, srcReuters, srcInactive]
    );

    await db.query(
      `INSERT INTO public.profiles (id, user_id, email, full_name, onboarding_status)
       VALUES ($1, $1, 'usera@fatosbr.test', 'Leitor Alpha', 'COMPLETED'),
              ($2, $2, 'userb@fatosbr.test', 'Leitor Beta', 'COMPLETED')`,
      [userA, userB]
    );

    // 90 acontecimentos: títulos escolhidos para testar busca por entidade/fonte/tema sem estar no título
    const now = Date.now();
    for (let i = 1; i <= 90; i++) {
      const evId = makeUuid('44444444', i);
      const publishedAt = new Date(now - i * 3600_000).toISOString();
      let title = `Boletim setorial número ${i} em análise nacional`;
      let summary = `Resumo editorial detalhado da ocorrência ${i} sem nomes específicos.`;
      let whatChanged: string | null = null;
      let lastFactChangeAt: string | null = null;
      let relScore = 60 + (i % 35);

      if (evId === evPetrobras) {
        title = 'Plano de investimentos offshore recebe aval técnico';
        summary = 'Diretoria executiva aprova cronograma plurianual de exploração.';
        relScore = 93;
      } else if (evId === evValorSource) {
        title = 'Relatório trimestral aponta retomada industrial no Sudeste';
        summary = 'Levantamento setorial indica crescimento de encomendas.';
        relScore = 88;
      } else if (evId === evUpdated) {
        title = 'Revisão da taxa básica entra na pauta do Copom';
        summary = 'Comitê avalia projeções de inflação e atividade.';
        whatChanged = 'Ata atualizada incluiu novo cenário fiscal para 2027.';
        lastFactChangeAt = new Date(now - 5 * 60_000).toISOString();
        relScore = 95;
      } else if (evId === evHiddenA) {
        title = 'Movimentação portuária registra recorde sazonal';
        summary = 'Exportações agrícolas impulsionam embarques.';
        relScore = 89;
      } else if (evId === evOldFollowed) {
        title = 'Nova arquitetura de chips acelera centros de dados';
        summary = 'Demanda corporativa amplia capacidade computacional.';
        relScore = 84;
      }

      await db.query(
        `INSERT INTO public.events (id, title, slug, summary, why_it_matters, what_changed, relevance_score, article_count, published_at, updated_at, last_updated_at, last_fact_change_at)
         VALUES ($1, $2, $3, $4, 'Impacto relevante para acompanhamento editorial.', $5, $6, 2, $7, $7, $7, $8)`,
        [evId, title, `evento-${i}`, summary, whatChanged, relScore, publishedAt, lastFactChangeAt]
      );

      // Vincular tópicos
      const topIdx = i === 1 ? 4 : i === 3 ? 0 : i === 85 ? 3 : i % 10;
      await db.query(`INSERT INTO public.event_topics (event_id, topic_id) VALUES ($1, $2)`, [evId, topicIds[topIdx]]);

      // Vincular artigos e fontes
      const artId = makeUuid('55555555', i);
      const srcId = evId === evValorSource ? srcValor : i % 2 === 0 ? srcEstadao : srcReuters;
      await db.query(
        `INSERT INTO public.articles (id, source_id, title, url, canonical_url, description, published_at)
         VALUES ($1, $2, $3, $4, $4, 'Cobertura verificada', $5)`,
        [artId, srcId, `Matéria ${i}`, `https://exemplo.com/m/${i}`, publishedAt]
      );
      await db.query(
        `INSERT INTO public.event_articles (event_id, article_id, is_primary) VALUES ($1, $2, true)`,
        [evId, artId]
      );

      // Vincular entidades
      if (evId === evPetrobras) {
        await db.query(`INSERT INTO public.event_entities (event_id, entity_id) VALUES ($1, $2)`, [evId, entPetrobras]);
      } else if (evId === evUpdated) {
        await db.query(`INSERT INTO public.event_entities (event_id, entity_id) VALUES ($1, $2)`, [evId, entBc]);
      } else if (evId === evOldFollowed || i % 15 === 0) {
        await db.query(`INSERT INTO public.event_entities (event_id, entity_id) VALUES ($1, $2)`, [evId, entNvidia]);
      }
    }

    // Follows & estado de User A (follows: Petrobras, Economia, Nvidia) + oculta evHiddenA
    await db.query(
      `INSERT INTO public.user_entity_follows (user_id, entity_id) VALUES ($1, $2), ($1, $3)`,
      [userA, entPetrobras, entNvidia]
    );
    await db.query(
      `INSERT INTO public.user_topic_follows (user_id, topic_id) VALUES ($1, $2)`,
      [userA, topicIds[0]]
    );
    await db.query(
      `INSERT INTO public.user_hidden_events (user_id, event_id) VALUES ($1, $2)`,
      [userA, evHiddenA]
    );
    // User A leu evUpdated há 2 horas (antes de last_fact_change_at de 5 min atrás)
    await db.query(
      `INSERT INTO public.user_viewed_events (user_id, event_id, viewed_at, last_event_updated_at)
       VALUES ($1, $2, $3, $3)`,
      [userA, evUpdated, new Date(now - 2 * 3600_000).toISOString()]
    );
    // User B tem apenas visualizações, zero follows
    await db.query(
      `INSERT INTO public.user_viewed_events (user_id, event_id, viewed_at)
       VALUES ($1, $2, NOW())`,
      [userB, evPetrobras]
    );

    let pgQueryCounter = 0;
    let simulateTelemetryFailure = false;

    const sqlExec: any = async (text: string, params: any[] = []) => {
      pgQueryCounter++;
      if (simulateTelemetryFailure && text.includes('feed_request_telemetry')) {
        throw new Error('TELEMETRY_WRITE_DOWN');
      }
      return db.query(text, params);
    };

    const makeEventsDeps = () => ({
      isPostgresConfigured: () => true,
      executeSql: sqlExec,
      getServerSupabase: () => ({} as any),
      resolveUserIdFromToken: async (token: string) => {
        if (token === 'token-user-a') return userA;
        if (token === 'token-user-b') return userB;
        return null;
      },
    });

    setEventsHandlerTestDeps(makeEventsDeps());

    // 2.1 Catálogo com 10 tópicos ativos
    const catRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/catalog' }), catRes);
    const catBody = catRes.json();

    assert(catRes.statusCode === 200, 'GET /api/proxy/catalog retorna HTTP 200');
    assert(catBody?.partial === false && catBody?.success === true, 'Catálogo sem degradação parcial');
    assert(
      Array.isArray(catBody?.topics) && catBody.topics.length === 10,
      'Catálogo retorna exatamente 10 tópicos ativos e exclui os 2 inativos',
      `len=${catBody?.topics?.length}`
    );
    const econTopic = catBody.topics.find((t: any) => t.slug === 'economia');
    assert(
      Boolean(econTopic?.id) &&
        econTopic?.icon === 'trending-up' &&
        econTopic?.imageUrl === 'https://cdn.example/topics/economia.png' &&
        econTopic?.isFeatured === true &&
        typeof econTopic?.recentEventsCount === 'number' &&
        econTopic.recentEventsCount > 0,
      'Tópico mapeia icon, imageUrl, isFeatured e recentEventsCount real do banco',
      JSON.stringify(econTopic)
    );
    assert(
      !catBody.topics.some((t: any) => t.slug === 'inativo-1' || t.slug === 'inativo-2'),
      'Tópicos com is_active=false não vazam no catálogo'
    );
    assert(
      catBody.entities.length === 3 && catBody.sources.length === 3,
      'Entidades e fontes ativas retornam corretamente sem registros inativos'
    );

    const catEtag = catRes.getHeader('etag');
    const cat304 = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/catalog', headers: { 'if-none-match': catEtag || '' } }), cat304);
    assert(cat304.statusCode === 304, 'GET /api/proxy/catalog suporta ETag 304 Not Modified');

    // ---------------------------------------------------------------------------
    // BLOCO 3: Busca Global `q` e Filtros (`topic`, `entityId`, `sourceId`, `updatedOnly`)
    // ---------------------------------------------------------------------------
    console.log('\n3️⃣ Busca global (q) e filtros canônicos em PG...');

    // Busca por nome de entidade ligada (Petrobras não aparece no título/resumo de evPetrobras)
    const qEntRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&q=Petrobras' }), qEntRes);
    const qEntBody = qEntRes.json();
    assert(
      qEntRes.statusCode === 200 && qEntBody?.events?.some((e: any) => e.id === evPetrobras),
      'Busca q=Petrobras encontra acontecimento ligado à entidade Petrobras mesmo ausente do título'
    );

    // Busca por nome de fonte (Valor Econômico não aparece no título/resumo de evValorSource)
    const qSrcRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&q=Valor' }), qSrcRes);
    const qSrcBody = qSrcRes.json();
    assert(
      qSrcRes.statusCode === 200 && qSrcBody?.events?.some((e: any) => e.id === evValorSource),
      'Busca q=Valor encontra acontecimento cuja fonte é Valor Econômico'
    );

    // Busca por nome de tema (Energia não aparece no título/resumo de evPetrobras)
    const qTopicRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&q=Energia' }), qTopicRes);
    const qTopicBody = qTopicRes.json();
    assert(
      qTopicRes.statusCode === 200 && qTopicBody?.events?.some((e: any) => e.id === evPetrobras),
      'Busca q=Energia encontra acontecimento vinculado ao tema Energia'
    );

    // Filtro por tópico por SLUG, UUID e NOME
    const topSlugRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&topic=energia' }), topSlugRes);
    const topUuidRes = createMockRes();
    await eventsHandler(createMockReq({ url: `/api/proxy/events?mode=explore&topic=${topicIds[4]}` }), topUuidRes);
    const topNameRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&topic=Energia' }), topNameRes);

    const slugIds = new Set((topSlugRes.json()?.events || []).map((e: any) => e.id));
    const uuidIds = new Set((topUuidRes.json()?.events || []).map((e: any) => e.id));
    const nameIds = new Set((topNameRes.json()?.events || []).map((e: any) => e.id));
    assert(
      slugIds.has(evPetrobras) && uuidIds.has(evPetrobras) && nameIds.has(evPetrobras) && slugIds.size === uuidIds.size,
      'Filtro topic funciona de forma idêntica por slug, UUID e nome',
      `slug=${slugIds.size} uuid=${uuidIds.size} name=${nameIds.size}`
    );

    // Filtros combinados (topic + entityId + updatedOnly)
    const combRes = createMockRes();
    await eventsHandler(
      createMockReq({ url: `/api/proxy/events?mode=explore&topic=economia&entityId=${entBc}&updatedOnly=true` }),
      combRes
    );
    const combBody = combRes.json();
    assert(
      combRes.statusCode === 200 && combBody?.count === 1 && combBody?.events?.[0]?.id === evUpdated,
      'Combinação topic + entityId + updatedOnly retorna interseção exata'
    );

    // Busca sem resultado retorna lista vazia limpa (HTTP 200)
    const emptyQRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&q=termoinexistentexyz999' }), emptyQRes);
    const emptyQBody = emptyQRes.json();
    assert(
      emptyQRes.statusCode === 200 && emptyQBody?.count === 0 && Array.isArray(emptyQBody?.events),
      'Busca sem resultados retorna HTTP 200 count=0 sem erro'
    );

    // ---------------------------------------------------------------------------
    // BLOCO 4: Feeds Home, Seguindo, Segurança, Cache & Paginação com Ocultos
    // ---------------------------------------------------------------------------
    console.log('\n4️⃣ Feeds autenticados, isolamento, janela com ocultos e continuidade...');

    // Spoofed userId quando anônimo
    const spoofRes = createMockRes();
    await eventsHandler(createMockReq({ url: `/api/proxy/events?mode=home&userId=${userA}` }), spoofRes);
    const spoofBody = spoofRes.json();
    assert(
      spoofRes.statusCode === 200 &&
        spoofBody?.personalized === false &&
        spoofBody?.events?.some((e: any) => e.id === evHiddenA),
      'Anônimo com ?userId= spoofado não herda ocultação nem personalização de User A'
    );

    // Token inválido e Seguindo anônimo -> 401
    const badTokRes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=home', headers: { authorization: 'Bearer invalid-tok' } }),
      badTokRes
    );
    assert(badTokRes.statusCode === 401, 'Token inválido retorna HTTP 401 explícito');

    const anonFolRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=following' }), anonFolRes);
    assert(anonFolRes.statusCode === 401, 'mode=following sem autenticação retorna HTTP 401 explícito');

    // Home User A vs User B (isolamento + cache headers + updatedSinceViewed)
    const homeARes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=home&limit=10', headers: { authorization: 'Bearer token-user-a' } }),
      homeARes
    );
    const homeABody = homeARes.json();
    assert(
      homeARes.statusCode === 200 &&
        homeARes.getHeader('cache-control') === 'private, no-store' &&
        String(homeARes.getHeader('vary') || '').includes('Authorization') &&
        !homeABody.events.some((e: any) => e.id === evHiddenA),
      'Home User A aplica Cache-Control: private, no-store, Vary: Authorization e oculta evHiddenA'
    );

    const updatedInHomeA = homeABody.events.find((e: any) => e.id === evUpdated);
    assert(
      Boolean(updatedInHomeA?.readingState?.updatedSinceViewed),
      'Home User A detecta updatedSinceViewed=true após atualização posterior à leitura'
    );

    // sort=recent autenticado com ocultação dos 3 primeiros eventos: página de limit=5 continua completa!
    await db.query(
      `INSERT INTO public.user_hidden_events (user_id, event_id)
       VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`,
      [userA, makeUuid('44444444', 1), makeUuid('44444444', 2)]
    );
    const recentARes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=home&sort=recent&limit=5', headers: { authorization: 'Bearer token-user-a' } }),
      recentARes
    );
    const recentABody = recentARes.json();
    assert(
      recentARes.statusCode === 200 &&
        recentABody?.events?.length === 5 &&
        recentABody?.hasMore === true &&
        !recentABody.events.some((e: any) => e.id === evHiddenA),
      'sort=recent autenticado preenche página completa (5 itens) mesmo com eventos ocultos no topo',
      `len=${recentABody?.events?.length} hasMore=${recentABody?.hasMore}`
    );

    // Desfaz ocultações extras e testa POST toggle_hide / unhide / mark_viewed
    const toggleHideRes = createMockRes();
    await eventsHandler(
      createMockReq({
        method: 'POST',
        url: '/api/proxy/events',
        headers: { authorization: 'Bearer token-user-b' },
        body: { action: 'toggle_hide', eventId: evPetrobras, hidden: true },
      }),
      toggleHideRes
    );
    assert(toggleHideRes.statusCode === 200 && toggleHideRes.json()?.hidden === true, 'POST toggle_hide persiste para User B');

    const unhideRes = createMockRes();
    await eventsHandler(
      createMockReq({
        method: 'POST',
        url: '/api/proxy/events',
        headers: { authorization: 'Bearer token-user-b' },
        body: { action: 'unhide_event', eventId: evPetrobras },
      }),
      unhideRes
    );
    assert(unhideRes.statusCode === 200 && unhideRes.json()?.hidden === false, 'POST unhide_event restaura visibilidade para User B');

    const markView1 = createMockRes();
    await eventsHandler(
      createMockReq({
        method: 'POST',
        url: '/api/proxy/events',
        headers: { authorization: 'Bearer token-user-b' },
        body: { action: 'mark_viewed', eventId: evValorSource },
      }),
      markView1
    );
    const markView2 = createMockRes();
    await eventsHandler(
      createMockReq({
        method: 'POST',
        url: '/api/proxy/events',
        headers: { authorization: 'Bearer token-user-b' },
        body: { action: 'mark_viewed', eventId: evValorSource },
      }),
      markView2
    );
    assert(
      markView1.statusCode === 200 && markView1.json()?.throttled === false,
      'POST mark_viewed persiste leitura inicial para User B'
    );
    assert(
      markView2.statusCode === 200 && markView2.json()?.throttled === true,
      'POST mark_viewed aplica throttling de 20s em leituras repetidas'
    );

    // Seguindo: User B (sem follows) = 0, User A = somente seguidos
    const folBRes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=following', headers: { authorization: 'Bearer token-user-b' } }),
      folBRes
    );
    assert(
      folBRes.statusCode === 200 && folBRes.json()?.count === 0,
      'Seguindo User B (sem follows persistidos) retorna 0 eventos'
    );

    const folARes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=following&limit=20', headers: { authorization: 'Bearer token-user-a' } }),
      folARes
    );
    const folABody = folARes.json();
    assert(
      folARes.statusCode === 200 &&
        folABody?.count > 0 &&
        folABody.events.some((e: any) => e.id === evUpdated) &&
        folABody.events.some((e: any) => e.id === evOldFollowed),
      'Seguindo User A retorna acontecimentos dos temas e entidades seguidos'
    );

    // Paginação por cursor (Explorar e Home): página 1 -> página 2 sem duplicatas + cursor inválido resiliente
    const p1Res = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&sort=recent&limit=6' }), p1Res);
    const p1Body = p1Res.json();
    const p2Res = createMockRes();
    await eventsHandler(
      createMockReq({
        url: `/api/proxy/events?mode=explore&sort=recent&limit=6&cursor=${encodeURIComponent(p1Body?.nextCursor || '')}`,
      }),
      p2Res
    );
    const p2Body = p2Res.json();
    const p1Ids = new Set((p1Body?.events || []).map((e: any) => e.id));
    const p2Ids = (p2Body?.events || []).map((e: any) => e.id);
    const hasOverlap = p2Ids.some((id: string) => p1Ids.has(id));
    assert(
      Boolean(p1Body?.nextCursor) && p2Res.statusCode === 200 && p2Ids.length === 6 && !hasOverlap,
      'Paginação por cursor entrega página 2 sem duplicatas nem buracos'
    );

    const invalidCurRes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=explore&sort=recent&limit=5&cursor=not-a-valid-cursor-$$$' }),
      invalidCurRes
    );
    assert(
      invalidCurRes.statusCode === 200 && invalidCurRes.json()?.events?.length === 5,
      'Cursor inválido faz fallback seguro para primeira página (HTTP 200)'
    );

    const changedFilterRes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=explore&topic=energia&limit=5' }),
      changedFilterRes
    );
    assert(
      changedFilterRes.statusCode === 200 &&
        changedFilterRes.json()?.events?.every((e: any) =>
          (e.topics || []).some((t: any) => t.slug === 'energia')
        ),
      'Troca de filtro reinicia seleção coerente sem reaproveitar estado anterior'
    );

    // Cold-start vs usuário com sinais (User B sem follows vs User A com follows)
    const homeBRes = createMockRes();
    await eventsHandler(
      createMockReq({ url: '/api/proxy/events?mode=home&limit=10', headers: { authorization: 'Bearer token-user-b' } }),
      homeBRes
    );
    const homeBBody = homeBRes.json();
    assert(
      homeBRes.statusCode === 200 &&
        homeBBody?.coldStart === true &&
        homeBBody?.events?.some((e: any) => e.id === evHiddenA),
      'Cold-start de User B funciona sem mistura de ocultação/sinais de User A'
    );

    // Compatibilidade userService: follow/unfollow persistidos, onboarding COMPLETED e sessão expirada
    const mockFollowRows = {
      user_entity_follows: [{ user_id: userA, entity_id: entPetrobras }],
      user_topic_follows: [{ user_id: userA, topic_id: topicIds[0] }],
      user_source_follows: [] as Array<{ user_id: string; source_id: string }>,
    };
    const makeUserClient = (opts?: { expired?: boolean }) => ({
      auth: {
        getSession: async () =>
          opts?.expired
            ? { data: { session: null }, error: { message: 'JWT expired' } }
            : { data: { session: { access_token: 'tok-a', expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: userA } } }, error: null },
        refreshSession: async () => ({ data: { session: null }, error: { message: 'refresh_token invalid' } }),
      },
      from: (table: string) => {
        const filters: Record<string, any> = {};
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: any) => {
            filters[col] = val;
            return chain;
          },
          maybeSingle: async () => {
            if (table === 'profiles') {
              return {
                data: {
                  id: userA,
                  user_id: userA,
                  onboarding_status: 'COMPLETED',
                  onboarding_step: 7,
                  onboarding_completed_at: '2026-12-01T00:00:00Z',
                  onboarding_data: { themes: ['Economia'] },
                },
                error: null,
              };
            }
            return { data: null, error: null };
          },
          upsert: async (payload: any) => {
            if (table === 'user_entity_follows' || table === 'user_topic_follows' || table === 'user_source_follows') {
              const list = mockFollowRows[table] as any[];
              const keyCol = table === 'user_entity_follows' ? 'entity_id' : table === 'user_topic_follows' ? 'topic_id' : 'source_id';
              if (!list.some((r) => r.user_id === payload.user_id && r[keyCol] === payload[keyCol])) {
                list.push(payload);
              }
            }
            return { error: null };
          },
          delete: () => {
            const delFilters: Record<string, any> = {};
            const delChain: any = {
              eq: (col: string, val: any) => {
                delFilters[col] = val;
                return delChain;
              },
              then: (resolve: any) => {
                if (table === 'user_entity_follows' || table === 'user_topic_follows' || table === 'user_source_follows') {
                  const keyCol = table === 'user_entity_follows' ? 'entity_id' : table === 'user_topic_follows' ? 'topic_id' : 'source_id';
                  mockFollowRows[table] = (mockFollowRows[table] as any[]).filter(
                    (r) => !(r.user_id === delFilters.user_id && r[keyCol] === delFilters[keyCol])
                  );
                }
                return resolve({ error: null });
              },
            };
            return delChain;
          },
          then: (resolve: any) => {
            if (table === 'user_entity_follows' || table === 'user_topic_follows' || table === 'user_source_follows') {
              const rows = (mockFollowRows[table] as any[]).filter((r) => !filters.user_id || r.user_id === filters.user_id);
              return resolve({ data: rows, error: null });
            }
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      },
    });

    setTestUserServiceClient({ client: makeUserClient(), configured: true });
    const followedAfterFollow = await userService.toggleFollowSource(userA, srcValor, false);
    const sourceFollowList = await userService.getFollowedSourceIds(userA);
    const followedAfterUnfollow = await userService.toggleFollowSource(userA, srcValor, true);
    const onboardingState = await userService.getOnboardingState(userA);
    assert(
      followedAfterFollow === true &&
        sourceFollowList.includes(srcValor) &&
        followedAfterUnfollow === false &&
        onboardingState.status === 'COMPLETED',
      'userService persiste follow/unfollow de fonte e mantém onboarding COMPLETED'
    );

    const expiredClient = makeUserClient({ expired: true });
    const expiredSessionCheck = await userService.ensureAuthenticatedSession(expiredClient, userA);
    assert(
      expiredSessionCheck.ok === false && expiredSessionCheck.sessionExpired === true,
      'userService.ensureAuthenticatedSession detecta sessão expirada explicitamente'
    );
    setTestUserServiceClient(null);

    // Compatibilidade Briefing Engine: respeita user_hidden_events sem regressão
    const sbBriefingClient = {
      from: (table: string) => {
        const filters: Record<string, any> = {};
        const chain: any = {
          select: () => chain,
          eq: (col: string, val: any) => {
            filters[col] = val;
            return chain;
          },
          gte: () => chain,
          order: () => chain,
          limit: () => chain,
          in: () => chain,
          then: (resolve: any) => {
            if (table === 'user_hidden_events') {
              return resolve({ data: [{ event_id: evHiddenA }], error: null });
            }
            if (table === 'events') {
              return resolve({
                data: [
                  {
                    id: evHiddenA,
                    title: 'Movimentação portuária registra recorde sazonal',
                    summary: 'Ocultado pelo usuário',
                    relevance_score: 99,
                    published_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    status: 'CONFIRMED',
                  },
                  {
                    id: evPetrobras,
                    title: 'Plano de investimentos offshore recebe aval técnico',
                    summary: 'Acontecimento ativo',
                    relevance_score: 90,
                    published_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                    status: 'CONFIRMED',
                  },
                ],
                error: null,
              });
            }
            return resolve({ data: [], error: null });
          },
        };
        return chain;
      },
    };
    setBriefingEngineTestDeps({ getServerSupabase: () => sbBriefingClient as any });
    const briefingSelected = await briefingEngine.selectEventsForUser(userA, { limit: 6 });
    setBriefingEngineTestDeps(null);
    assert(
      briefingSelected.some((e) => e.id === evPetrobras) &&
        !briefingSelected.some((e) => e.id === evHiddenA),
      'briefingEngine.selectEventsForUser mantém compatibilidade e exclui eventos ocultados em user_hidden_events'
    );

    // Isolamento real RLS em PostgreSQL (role authenticated + request.jwt.claim.sub)
    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          CREATE ROLE authenticated NOLOGIN;
        END IF;
      END $$;
      GRANT USAGE ON SCHEMA public TO authenticated;
      GRANT SELECT, INSERT, DELETE ON public.user_viewed_events, public.user_hidden_events, public.user_entity_follows TO authenticated;
      ALTER TABLE public.user_viewed_events ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.user_hidden_events ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.user_entity_follows ENABLE ROW LEVEL SECURITY;
      DROP POLICY IF EXISTS rls_v271_viewed ON public.user_viewed_events;
      CREATE POLICY rls_v271_viewed ON public.user_viewed_events FOR ALL TO authenticated
        USING (user_id::text = current_setting('request.jwt.claim.sub', true))
        WITH CHECK (user_id::text = current_setting('request.jwt.claim.sub', true));
      DROP POLICY IF EXISTS rls_v271_hidden ON public.user_hidden_events;
      CREATE POLICY rls_v271_hidden ON public.user_hidden_events FOR ALL TO authenticated
        USING (user_id::text = current_setting('request.jwt.claim.sub', true))
        WITH CHECK (user_id::text = current_setting('request.jwt.claim.sub', true));
      DROP POLICY IF EXISTS rls_v271_follows ON public.user_entity_follows;
      CREATE POLICY rls_v271_follows ON public.user_entity_follows FOR ALL TO authenticated
        USING (user_id::text = current_setting('request.jwt.claim.sub', true))
        WITH CHECK (user_id::text = current_setting('request.jwt.claim.sub', true));
    `);
    await db.exec('BEGIN');
    await db.exec('SET LOCAL ROLE authenticated');
    await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userB]);
    const rlsViewedLeak = await db.query(`SELECT event_id FROM public.user_viewed_events WHERE user_id = $1`, [userA]);
    const rlsHiddenLeak = await db.query(`SELECT event_id FROM public.user_hidden_events WHERE user_id = $1`, [userA]);
    const rlsFollowLeak = await db.query(`SELECT entity_id FROM public.user_entity_follows WHERE user_id = $1`, [userA]);
    let rlsInsertBlocked = false;
    try {
      await db.query(`INSERT INTO public.user_hidden_events (user_id, event_id) VALUES ($1, $2)`, [userA, evValorSource]);
    } catch {
      rlsInsertBlocked = true;
    }
    await db.exec('ROLLBACK');
    assert(
      rlsViewedLeak.rows.length === 0 &&
        rlsHiddenLeak.rows.length === 0 &&
        rlsFollowLeak.rows.length === 0 &&
        rlsInsertBlocked,
      'RLS multiusuário impede User B de ler ou gravar leituras, ocultações e follows de User A'
    );

    // ---------------------------------------------------------------------------
    // BLOCO 5: Telemetria Resiliente + Medição de Latência (p50/p95) & SQL Count
    // ---------------------------------------------------------------------------
    console.log('\n5️⃣ Resiliência de telemetria e medição real p50 / p95 / SQL count...');

    simulateTelemetryFailure = true;
    const silentTelRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&limit=10' }), silentTelRes);
    assert(
      silentTelRes.statusCode === 200 && silentTelRes.json()?.count === 10,
      'Falha na gravação de telemetria NÃO quebra entrega do feed (HTTP 200 preservado)'
    );
    simulateTelemetryFailure = false;

    const latencies: number[] = [];
    const sqlCounts: number[] = [];
    const urls = [
      '/api/proxy/catalog',
      '/api/proxy/events?mode=home&limit=20',
      '/api/proxy/events?mode=explore&limit=12&includeExploreFacets=true',
      '/api/proxy/events?mode=explore&q=Petrobras',
      '/api/proxy/events?mode=following&limit=20',
    ];
    for (let round = 0; round < 4; round++) {
      for (const u of urls) {
        const beforeSql = pgQueryCounter;
        const t0 = performance.now();
        const r = createMockRes();
        await eventsHandler(
          createMockReq({
            url: u,
            headers: u.includes('following') || u.includes('home') ? { authorization: 'Bearer token-user-a' } : {},
          }),
          r
        );
        const dt = performance.now() - t0;
        latencies.push(dt);
        sqlCounts.push(pgQueryCounter - beforeSql);
        if (r.statusCode !== 200) {
          assert(false, `Benchmark request ${u} retornou HTTP ${r.statusCode}`);
        }
      }
    }
    const p50 = Number(percentile(latencies, 50).toFixed(2));
    const p95 = Number(percentile(latencies, 95).toFixed(2));
    const maxSql = Math.max(...sqlCounts);
    console.log(`     📈 Métricas locais medidas (20 reqs / 90 eventos): p50=${p50}ms, p95=${p95}ms, maxSql=${maxSql}`);
    assert(p95 < 1000, `Latência p95 dentro do alvo operacional (${p95}ms < 1000ms)`);
    assert(maxSql <= 12, `Quantidade de queries SQL por requisição controlada (maxSql=${maxSql} <= 12)`);

    const obsSummary = await loadFeedObservabilitySummary({ sqlExec, pgConfigured: true });
    const serializedObs = JSON.stringify(obsSummary);
    assert(
      !serializedObs.includes(userA) &&
        !serializedObs.includes('token-user-a') &&
        !serializedObs.includes('usera@fatosbr.test'),
      'Telemetria em internal.feed_request_telemetry é 100% livre de PII'
    );

    // ---------------------------------------------------------------------------
    // BLOCO 6: Fallback Supabase, Degradação Parcial de Tópicos, Vazio Legítimo & 503
    // ---------------------------------------------------------------------------
    console.log('\n6️⃣ Fallback Supabase (topics, busca e filtros), parcial, vazio e 503...');

    const brokenPgPool = async () => {
      throw new Error('SIMULATED_PG_OUTAGE');
    };

    const sbRows: Record<string, any[]> = {
      topics: [
        { id: topicIds[0], name: 'Economia', slug: 'economia', description: 'Macro', icon: 'trending-up', image_url: null, is_active: true, is_featured: true },
        { id: topicIds[4], name: 'Energia', slug: 'energia', description: 'Setor elétrico', icon: 'zap', image_url: null, is_active: true, is_featured: false },
      ],
      entities: [
        { id: entPetrobras, type: 'company', name: 'Petrobras', slug: 'petrobras', description: 'Energia', image_url: null, website_url: null, country_code: 'BR', is_verified: true, is_active: true },
      ],
      news_sources: [
        { id: srcValor, name: 'Valor Econômico', slug: 'valor-economico', domain: 'valor.globo.com', logo_url: null, country_code: 'BR', language_code: 'pt', authority_score: 96, is_active: true },
      ],
      events: [
        {
          id: evPetrobras,
          title: 'Plano offshore aprovado',
          slug: 'plano-offshore',
          summary: 'Aprovação técnica anual.',
          why_it_matters: 'Relevância energética.',
          status: 'CONFIRMED',
          what_changed: 'Meta revista para 2027.',
          last_fact_change_at: new Date().toISOString(),
          published_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          relevance_score: 92,
          article_count: 1,
        },
        {
          id: evValorSource,
          title: 'Indústria acelera encomendas',
          slug: 'industria-acelera',
          summary: 'Alta no trimestre.',
          why_it_matters: 'Atividade industrial.',
          status: 'CONFIRMED',
          what_changed: null,
          last_fact_change_at: null,
          published_at: new Date(Date.now() - 3600_000).toISOString(),
          updated_at: new Date(Date.now() - 3600_000).toISOString(),
          relevance_score: 85,
          article_count: 1,
        },
      ],
      event_topics: [
        { event_id: evPetrobras, topic_id: topicIds[4] },
        { event_id: evValorSource, topic_id: topicIds[0] },
      ],
      event_entities: [{ event_id: evPetrobras, entity_id: entPetrobras }],
      event_articles: [
        { event_id: evPetrobras, article_id: 'art-sb-1', is_primary: true },
        { event_id: evValorSource, article_id: 'art-sb-2', is_primary: true },
      ],
      articles: [
        { id: 'art-sb-1', source_id: srcValor, title: 'Matéria 1', url: 'https://valor.globo.com/1', canonical_url: 'https://valor.globo.com/1', description: 'D1', published_at: new Date().toISOString(), image_url: null },
        { id: 'art-sb-2', source_id: srcValor, title: 'Matéria 2', url: 'https://valor.globo.com/2', canonical_url: 'https://valor.globo.com/2', description: 'D2', published_at: new Date().toISOString(), image_url: null },
      ],
    };

    const makeMockSb = (opts?: { failTables?: string[]; emptyAll?: boolean }) => ({
      from: (table: string) => {
        let filterInCol: string | null = null;
        let filterInVals: Set<string> | null = null;
        const chain: any = {
          select: () => chain,
          or: () => chain,
          eq: () => chain,
          lt: () => chain,
          limit: () => chain,
          range: () => chain,
          order: () => chain,
          in: (col: string, vals: any[]) => {
            filterInCol = col;
            filterInVals = new Set(vals.map(String));
            return chain;
          },
          then: (resolve: any) => {
            if (opts?.failTables?.includes(table)) {
              return resolve({ data: null, error: { code: 'PGRST500', message: 'INTERNAL_SECRET_HOST postgres://x:y@db:5432' } });
            }
            if (opts?.emptyAll) {
              return resolve({ data: [], error: null });
            }
            let rows = sbRows[table] || [];
            if (filterInCol && filterInVals) {
              rows = rows.filter((r) => filterInVals!.has(String(r[filterInCol!])));
            }
            return resolve({ data: rows, error: null });
          },
        };
        return chain;
      },
    });

    // Fallback SB completo
    setEventsHandlerTestDeps({
      isPostgresConfigured: () => true,
      executeSql: brokenPgPool as any,
      getServerSupabase: () => makeMockSb() as any,
      resolveUserIdFromToken: async () => null,
    });

    const sbCatRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/catalog' }), sbCatRes);
    const sbCatBody = sbCatRes.json();
    assert(
      sbCatRes.statusCode === 200 && sbCatBody?.topics?.length === 2 && sbCatBody?.entities?.length === 1,
      'Fallback Supabase do catálogo retorna tópicos, entidades e fontes com schema real'
    );

    const sbSearchRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/events?mode=explore&q=Petrobras&updatedOnly=true' }), sbSearchRes);
    const sbSearchBody = sbSearchRes.json();
    assert(
      sbSearchRes.statusCode === 200 && sbSearchBody?.count === 1 && sbSearchBody?.events?.[0]?.id === evPetrobras,
      'Fallback Supabase de eventos suporta busca por entidade e updatedOnly=true'
    );

    // Partial quando só topics falha
    setEventsHandlerTestDeps({
      isPostgresConfigured: () => false,
      executeSql: brokenPgPool as any,
      getServerSupabase: () => makeMockSb({ failTables: ['topics'] }) as any,
    });
    const partTopRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/catalog' }), partTopRes);
    const partTopBody = partTopRes.json();
    assert(
      partTopRes.statusCode === 200 &&
        partTopBody?.partial === true &&
        Array.isArray(partTopBody?.degraded) &&
        partTopBody.degraded.includes('topics') &&
        partTopBody?.entities?.length === 1,
      'Falha isolada de topics sinaliza degraded=[topics] preservando entidades e fontes'
    );

    // Banco legitimamente vazio -> 200 []
    setEventsHandlerTestDeps({
      isPostgresConfigured: () => false,
      executeSql: brokenPgPool as any,
      getServerSupabase: () => makeMockSb({ emptyAll: true }) as any,
    });
    const emptyDbRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/catalog' }), emptyDbRes);
    const emptyDbBody = emptyDbRes.json();
    assert(
      emptyDbRes.statusCode === 200 &&
        emptyDbBody?.partial === false &&
        emptyDbBody?.topics?.length === 0 &&
        emptyDbBody?.entities?.length === 0,
      'Base legitimamente vazia retorna HTTP 200 partial=false com topics=[]'
    );

    // Falha total -> 503 sem vazar segredos
    setEventsHandlerTestDeps({
      isPostgresConfigured: () => false,
      executeSql: brokenPgPool as any,
      getServerSupabase: () => makeMockSb({ failTables: ['topics', 'entities', 'news_sources'] }) as any,
    });
    const failAllRes = createMockRes();
    await eventsHandler(createMockReq({ url: '/api/proxy/catalog' }), failAllRes);
    assert(
      failAllRes.statusCode === 503 &&
        failAllRes.json()?.code === 'CATALOG_UNAVAILABLE' &&
        !failAllRes.text().includes('postgres://'),
      'Falha total do catálogo retorna HTTP 503 CATALOG_UNAVAILABLE sem vazar segredos'
    );
  } finally {
    setEventsHandlerTestDeps(null);
    await db.close();
  }

  console.log(`\n📊 RESULTADO V2.7.1: ${passed} PASS / ${failed} FAIL\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('❌ Erro fatal na suíte V2.7.1:', err);
  process.exit(1);
});
