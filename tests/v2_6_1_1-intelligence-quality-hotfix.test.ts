/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FATOSBR V2.6.1.1 — SUÍTE DE HOMOLOGAÇÃO QUALITY HOTFIX (40 CENÁRIOS)
 *
 * Cobre integralmente:
 * - Missão 01: Benchmark real verificável (SHA-256 algoritmo + hash dataset, NOT_EXECUTED/STALE/VERIFIED, erros explícitos)
 * - Missão 02: Entity Matching endurecido (siglas curtas em caixa alta, strip institucional, homônimos/colocações PT-BR, batch insert & backfill)
 * - Missão 03: Convergência PT-BR multi-fonte + conflito monetário sem false merge + cross-batch
 * - Missão 04: Resiliência HTTP 429 (Retry-After, backoff+jitter, cooldown temporário, cache dedup, fallback entre provedores, SSRF, sanitização)
 * - Performance: Redução comprovada de SQL roundtrips via sonda única de esquema e lotes multi-row
 * - Missão 05/06: Admin Intelligence Center 4 seções, RBAC 401/403, Dry-Run zero escrita em todas as tabelas, DCL e Rollback/Reaplicação V2.6.1.1
 */

import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  buildVerifiedBenchmarkArtifact,
  GoldenDatasetPair,
  loadVerifiedBenchmarkStatus,
  runSupervisedBenchmark,
  validateGoldenDatasetPairs,
} from '../api/_lib/intelligence/benchmark.js';
import {
  backfillEventEntities,
  compileEntityMatchersWithDiagnostics,
  linkEventEntities,
  loadActiveEntityCatalogWithDiagnostics,
  matchCompiledEntities,
} from '../api/_lib/entityMatcher.js';
import {
  evaluateArticleToEventMatch,
  ClusterableArticle,
} from '../api/_lib/intelligence/clustering.js';
import { extractFactualSignature } from '../api/_lib/intelligence/deduplication.js';
import {
  executeResilientProviderJsonFetch,
  getProviderCooldownSnapshot,
  parseRetryAfterMs,
  resetProviderResilienceState,
  sanitizeProviderErrorMessage,
} from '../api/_lib/intelligence/providerResilience.js';
import {
  fetchAllUpstreamArticles,
  runServerSideIngestion,
  setIngestionEngineTestDeps,
  UpstreamArticle,
} from '../api/_lib/ingestionEngine.js';
import intelligenceOpsHandler, {
  setIntelligenceOpsTestDeps,
} from '../api/_lib/handlers/admin/intelligenceOps.js';
import { setTestRateLimiterStore } from '../api/_lib/rateLimiter.js';

process.env.FATOSBR_TEST_MODE = 'true';
process.env.NODE_ENV = 'test';

let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string) {
  if (cond) {
    passed++;
    console.log(`  ✅ [PASS] ${label}`);
  } else {
    failed++;
    console.error(`  ❌ [FAIL] ${label}`);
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

function makeClusterable(
  id: string,
  title: string,
  description: string,
  domain: string,
  topicSlug = 'economia',
  entityIds: string[] = [],
  publishedAt = '2026-12-04T12:00:00.000Z'
): ClusterableArticle {
  return {
    id,
    title,
    description,
    url: `https://${domain}/news/${id}`,
    canonicalUrl: `https://${domain}/news/${id}`,
    sourceName: domain,
    domain,
    publishedAt,
    category: 'Economia',
    topicSlug,
    entityIds,
    contentHash: `hash-${id}`,
    dedupFingerprint: `fp-${id}`,
    factualSignature: extractFactualSignature(`${title} ${description}`),
    sourceAuthority: 85,
    isNewArticle: true,
  };
}

function toTarget(c: ClusterableArticle) {
  return {
    title: c.title,
    summary: c.description,
    topicSlugs: [c.topicSlug],
    entityIds: c.entityIds,
    publishedAt: c.publishedAt,
    factualSignature: c.factualSignature,
  };
}

async function setupPgDatabase(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS internal;
    DO $$ BEGIN CREATE ROLE anon; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE authenticated; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    DO $$ BEGIN CREATE ROLE service_role; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

    CREATE TABLE public.topics (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      is_active BOOLEAN DEFAULT TRUE,
      is_featured BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.news_sources (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      domain TEXT UNIQUE NOT NULL,
      country_code TEXT,
      language_code TEXT,
      authority_score INTEGER DEFAULT 80,
      is_active BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.articles (
      id UUID PRIMARY KEY,
      source_id UUID NOT NULL REFERENCES public.news_sources(id),
      canonical_url TEXT UNIQUE NOT NULL,
      url TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      author TEXT,
      image_url TEXT,
      language_code TEXT DEFAULT 'pt',
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE public.events (
      id UUID PRIMARY KEY,
      title TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      summary TEXT,
      why_it_matters TEXT,
      status TEXT DEFAULT 'DEVELOPING',
      relevance_score INTEGER DEFAULT 70,
      primary_article_id UUID,
      article_count INTEGER DEFAULT 1,
      first_seen_at TIMESTAMPTZ DEFAULT NOW(),
      last_updated_at TIMESTAMPTZ DEFAULT NOW(),
      published_at TIMESTAMPTZ DEFAULT NOW(),
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      key_points JSONB DEFAULT '[]'::jsonb,
      revision INTEGER DEFAULT 1,
      enrichment_status TEXT DEFAULT 'PENDING'
    );

    CREATE TABLE public.event_articles (
      event_id UUID NOT NULL REFERENCES public.events(id),
      article_id UUID NOT NULL REFERENCES public.articles(id),
      similarity_score FLOAT8 DEFAULT 0.8,
      is_primary BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (event_id, article_id)
    );

    CREATE TABLE public.event_topics (
      event_id UUID NOT NULL REFERENCES public.events(id),
      topic_id UUID NOT NULL REFERENCES public.topics(id),
      PRIMARY KEY (event_id, topic_id)
    );

    CREATE TABLE public.entities (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE,
      type TEXT,
      is_active BOOLEAN DEFAULT TRUE
    );

    CREATE TABLE public.event_entities (
      event_id UUID NOT NULL REFERENCES public.events(id),
      entity_id UUID NOT NULL REFERENCES public.entities(id),
      PRIMARY KEY (event_id, entity_id)
    );

    CREATE TABLE internal.notification_outbox (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id UUID NOT NULL,
      event_revision INTEGER DEFAULT 1,
      event_type TEXT NOT NULL,
      payload JSONB NOT NULL,
      status TEXT DEFAULT 'PENDING',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE OR REPLACE FUNCTION public.enqueue_notification_outbox(
      p_event_id UUID,
      p_event_revision INTEGER,
      p_event_type TEXT,
      p_payload JSONB
    ) RETURNS BOOLEAN
    LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO internal.notification_outbox (event_id, event_revision, event_type, payload)
      VALUES (p_event_id, p_event_revision, p_event_type, p_payload);
      RETURN TRUE;
    END;
    $$;
  `);

  const mAliases = fs.readFileSync(
    path.resolve('supabase/migrations/20261122000005_v2_4_1_entity_aliases_and_event_entities.sql'),
    'utf8'
  );
  const m26 = fs.readFileSync(
    path.resolve('supabase/migrations/20261202000001_v2_6_intelligence_engine.sql'),
    'utf8'
  );
  const m261 = fs.readFileSync(
    path.resolve('supabase/migrations/20261204000001_v2_6_1_intelligence_ops.sql'),
    'utf8'
  );
  const m2611 = fs.readFileSync(
    path.resolve('supabase/migrations/20261205000001_v2_6_1_1_intelligence_quality_hotfix.sql'),
    'utf8'
  );

  await db.exec(mAliases);
  await db.exec(m26);
  await db.exec(m261);
  await db.exec(m2611);
  return db;
}

async function runSuite() {
  console.log('\n======================================================================');
  console.log('🚀 FATOSBR V2.6.1.1 — HOMOLOGAÇÃO QUALITY HOTFIX (40 CENÁRIOS)');
  console.log('======================================================================');

  // ---------------------------------------------------------------------------
  // MISSÃO 01 — BENCHMARK REAL & VERIFICÁVEL (1-8)
  // ---------------------------------------------------------------------------
  console.log('\n--- MISSÃO 01: BENCHMARK VERIFICÁVEL & ANTI-HARDCODE (1-8) ---');

  // 1. Dataset vazio
  let emptyErr = '';
  try {
    validateGoldenDatasetPairs([]);
  } catch (e: any) {
    emptyErr = String(e?.message || '');
  }
  assert(emptyErr.includes('BENCHMARK_EMPTY_DATASET'), '01: validateGoldenDatasetPairs([]) lança BENCHMARK_EMPTY_DATASET');

  // 2. Rótulo inválido
  let badLabelErr = '';
  try {
    validateGoldenDatasetPairs([
      {
        id: 'BAD-1',
        category: 'x',
        label: 'INVALID_LABEL' as any,
        articleA: { title: 'A', topicSlug: 'economia', entityIds: [] },
        articleB: { title: 'B', topicSlug: 'economia', entityIds: [] },
      },
    ]);
  } catch (e: any) {
    badLabelErr = String(e?.message || '');
  }
  assert(badLabelErr.includes('BENCHMARK_INVALID_LABEL'), '02: validateGoldenDatasetPairs rejeita rótulo inválido explicitamente');

  // 3. ID duplicado
  let dupIdErr = '';
  try {
    const samplePair: GoldenDatasetPair = {
      id: 'DUP-1',
      category: 'x',
      label: 'SAME_EVENT',
      articleA: { title: 'Titulo valido um', topicSlug: 'economia', entityIds: [] },
      articleB: { title: 'Titulo valido dois', topicSlug: 'economia', entityIds: [] },
    };
    validateGoldenDatasetPairs([samplePair, samplePair]);
  } catch (e: any) {
    dupIdErr = String(e?.message || '');
  }
  assert(dupIdErr.includes('BENCHMARK_DUPLICATE_ID'), '03: validateGoldenDatasetPairs rejeita identificadores duplicados');

  // 4. Métricas reais no golden dataset
  const dsRaw = JSON.parse(
    fs.readFileSync(path.resolve('tests/fixtures/intelligence-v2_6_1-golden-dataset.json'), 'utf8')
  );
  const benchReport = runSupervisedBenchmark(dsRaw.pairs);
  assert(
    benchReport.totalPairs === 50 &&
      benchReport.confusionMatrix.tp === 22 &&
      benchReport.confusionMatrix.fp === 0 &&
      benchReport.confusionMatrix.fn === 0 &&
      benchReport.confusionMatrix.tn === 28 &&
      benchReport.f1Pct === 100 &&
      benchReport.falseMergeRatePct === 0 &&
      benchReport.baselineF1Pct > 0 &&
      benchReport.baselineF1Pct < 50,
    `04: Benchmark real 50 pares atinge TP=22 FP=0 FN=0 TN=28 F1=100% FalseMerge=0% (Baseline dinâmico F1=${benchReport.baselineF1Pct}%)`
  );

  // 5. SHA-256 datasetHash e algorithmSha determinísticos
  const art1 = buildVerifiedBenchmarkArtifact({ executedAt: '2026-12-04T12:00:00.000Z' });
  const art2 = buildVerifiedBenchmarkArtifact({ executedAt: '2026-12-04T12:00:00.000Z' });
  assert(
    /^[a-f0-9]{64}$/.test(art1.datasetHash) &&
      /^[a-f0-9]{64}$/.test(art1.algorithmSha) &&
      art1.datasetHash === art2.datasetHash &&
      art1.algorithmSha === art2.algorithmSha,
    '05: buildVerifiedBenchmarkArtifact gera hashes SHA-256 determinísticos de dataset e algoritmo'
  );

  // 6. Status VERIFIED no artefato salvo
  const realStatus = loadVerifiedBenchmarkStatus();
  assert(
    realStatus.status === 'VERIFIED' &&
      realStatus.executed === true &&
      realStatus.isStale === false &&
      realStatus.integrityChecked.datasetHashMatched === true &&
      realStatus.integrityChecked.algorithmShaMatched === true,
    '06: loadVerifiedBenchmarkStatus confirma estado VERIFIED no artefato real do repositório'
  );

  // 7. Estado NOT_EXECUTED se artefato inexistente
  const missingStatus = loadVerifiedBenchmarkStatus({
    artifactPath: path.resolve('tests/fixtures/does-not-exist-artifact.json'),
  });
  assert(
    missingStatus.status === 'NOT_EXECUTED' &&
      missingStatus.executed === false &&
      missingStatus.artifact === null,
    '07: loadVerifiedBenchmarkStatus retorna NOT_EXECUTED quando artefato está ausente'
  );

  // 8. Estado STALE se algoritmo ou dataset mudarem
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'fatosbr-bench-'));
  const staleArtifactPath = path.join(tmpDir, 'stale-artifact.json');
  fs.writeFileSync(
    staleArtifactPath,
    JSON.stringify({
      ...art1,
      algorithmSha: '0'.repeat(64),
      datasetHash: '1'.repeat(64),
    }),
    'utf8'
  );
  const staleStatus = loadVerifiedBenchmarkStatus({ artifactPath: staleArtifactPath });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  assert(
    staleStatus.status === 'STALE' &&
      staleStatus.isStale === true &&
      staleStatus.staleReasons.includes('ALGORITHM_SHA_MISMATCH') &&
      staleStatus.staleReasons.includes('DATASET_HASH_MISMATCH'),
    '08: loadVerifiedBenchmarkStatus detecta STALE com ALGORITHM_SHA_MISMATCH e DATASET_HASH_MISMATCH'
  );

  // ---------------------------------------------------------------------------
  // MISSÃO 02 — ENTITY MATCHING ENDURECIDO (9-16)
  // ---------------------------------------------------------------------------
  console.log('\n--- MISSÃO 02: ENTITY MATCHING & CATÁLOGO REAL (9-16) ---');
  const db = await setupPgDatabase();
  const dbQuery = (text: string, params?: any[]) => db.query<any>(text, params);

  const ids = {
    bc: '11111111-1111-4111-8111-111111111101',
    petro: '11111111-1111-4111-8111-111111111102',
    meta: '11111111-1111-4111-8111-111111111103',
    vale: '11111111-1111-4111-8111-111111111104',
    azul: '11111111-1111-4111-8111-111111111105',
    vivo: '11111111-1111-4111-8111-111111111106',
    gol: '11111111-1111-4111-8111-111111111107',
    casa: '11111111-1111-4111-8111-111111111108',
    inativa: '11111111-1111-4111-8111-111111111109',
  };

  await db.query(
    `INSERT INTO public.entities (id, name, slug, type, is_active) VALUES
      ($1, 'Banco Central do Brasil', 'banco-central', 'INSTITUTION', TRUE),
      ($2, 'Petróleo Brasileiro S.A. - Petrobras', 'petrobras', 'COMPANY', TRUE),
      ($3, 'Meta Platforms Inc.', 'meta', 'COMPANY', TRUE),
      ($4, 'Vale S.A.', 'vale', 'COMPANY', TRUE),
      ($5, 'Azul S.A.', 'azul', 'COMPANY', TRUE),
      ($6, 'Vivo', 'vivo', 'COMPANY', TRUE),
      ($7, 'Gol', 'gol', 'COMPANY', TRUE),
      ($8, 'Casa', 'casa', 'COMPANY', TRUE),
      ($9, 'Empresa Desativada S.A.', 'desativada', 'COMPANY', FALSE)`,
    Object.values(ids)
  );
  await db.query(
    `INSERT INTO public.entity_aliases (entity_id, alias, normalized_alias) VALUES
      ($1, 'bc', 'bc'),
      ($1, 'copom', 'copom'),
      ($2, 'petr4', 'petr4')`,
    [ids.bc, ids.petro]
  );

  // 9. Catálogo carrega só ativas + aliases + distribuição
  const catRes = await loadActiveEntityCatalogWithDiagnostics(dbQuery);
  assert(
    catRes.diagnostics.catalogTotalEntities === 9 &&
      catRes.diagnostics.activeEntities === 8 &&
      catRes.diagnostics.inactiveEntities === 1 &&
      catRes.diagnostics.aliasesTablePresent === true &&
      catRes.diagnostics.aliasesLoaded === 3 &&
      !catRes.catalog.some((e) => e.id === ids.inativa),
    `09: Catálogo carrega 8 entidades ativas (exclui 1 inativa) e 3 aliases com diagnóstico completo`
  );

  // 10. Siglas curtas em minúsculas no banco ('bc') são recuperadas com match estrito em CAIXA ALTA ('BC')
  const { matchers, discardedTerms } = compileEntityMatchersWithDiagnostics(catRes.catalog);
  const hitBcUpper = matchCompiledEntities('BC decide manter taxa Selic na reunião de hoje', matchers);
  const missBcLower = matchCompiledEntities('Texto aleatório com bc em minúscula sem sigla', matchers);
  const missInativa = matchCompiledEntities('Empresa Desativada S.A. divulga nota', matchers);
  assert(
    hitBcUpper.includes(ids.bc) &&
      !missBcLower.includes(ids.bc) &&
      !missInativa.includes(ids.inativa),
    '10: Alias curto "bc" casa estritamente em caixa alta "BC", bloqueia "bc" minúsculo e ignora entidades inativas'
  );

  // 11. Derivação institucional / hífen: Banco Central & Petrobras
  const hitInst = matchCompiledEntities('Banco Central eleva juros após reunião e Petrobras investe no pré-sal', matchers);
  assert(
    hitInst.includes(ids.bc) && hitInst.includes(ids.petro),
    '11: Derivação institucional "Banco Central" e split hífen "Petrobras" elevam recall sem poluir catálogo'
  );

  // 12. Bloqueio de homônimos em colocações comuns PT-BR
  const falsePosTest = matchCompiledEntities(
    'Governo ajusta meta fiscal e meta de inflação; trabalhador recebe vale-transporte e escreve com caneta azul ao vivo na Casa Civil após golaço e goleiro defender gol',
    matchers
  );
  assert(
    !falsePosTest.includes(ids.meta) &&
      !falsePosTest.includes(ids.vale) &&
      !falsePosTest.includes(ids.azul) &&
      !falsePosTest.includes(ids.vivo) &&
      !falsePosTest.includes(ids.casa) &&
      !falsePosTest.includes(ids.gol),
    `12: Proteção PT-BR bloqueou falsos positivos em Meta/Vale/Azul/Vivo/Casa/Gol (discardedTerms=${discardedTerms.length})`
  );

  // 13. Homônimos legítimos em contexto corporativo ainda casam
  const trueCorpHits = matchCompiledEntities(
    'Meta anuncia investimento em data center e ações da Vale sobem na bolsa',
    matchers
  );
  assert(
    trueCorpHits.includes(ids.meta) && trueCorpHits.includes(ids.vale),
    '13: Contexto corporativo legítimo vincula Meta e Vale com precisão'
  );

  // 14. linkEventEntities batch em 1 query SQL + idempotência
  const srcIdTest = '22222222-2222-4222-8222-222222222201';
  const topicIdTest = '33333333-3333-4333-8333-333333333301';
  const artIdTest = '44444444-4444-4444-8444-444444444401';
  const evIdTest = '55555555-5555-4555-8555-555555555501';

  await db.query(
    `INSERT INTO public.topics (id, name, slug) VALUES ($1, 'Economia', 'economia') ON CONFLICT DO NOTHING`,
    [topicIdTest]
  );
  await db.query(
    `INSERT INTO public.news_sources (id, name, slug, domain) VALUES ($1, 'G1', 'g1', 'g1.globo.com') ON CONFLICT DO NOTHING`,
    [srcIdTest]
  );
  await db.query(
    `INSERT INTO public.articles (id, source_id, canonical_url, url, title, description)
     VALUES ($1, $2, 'https://g1.globo.com/bc-petro', 'https://g1.globo.com/bc-petro',
             'Copom e Petrobras analisam cenários', 'Decisão do Banco Central impacta estatal')`,
    [artIdTest, srcIdTest]
  );
  await db.query(
    `INSERT INTO public.events (id, title, slug, summary, primary_article_id)
     VALUES ($1, 'Evento macroeconomico teste', 'evento-macro-teste', 'Resumo neutro', $2)`,
    [evIdTest, artIdTest]
  );
  await db.query(
    `INSERT INTO public.event_articles (event_id, article_id, is_primary) VALUES ($1, $2, TRUE)`,
    [evIdTest, artIdTest]
  );
  await db.query(
    `INSERT INTO public.event_topics (event_id, topic_id) VALUES ($1, $2)`,
    [evIdTest, topicIdTest]
  );

  let linkQueryCalls = 0;
  const countedLinkQuery = async (sql: string, p?: any[]) => {
    linkQueryCalls++;
    return dbQuery(sql, p);
  };
  const insertedBatch = await linkEventEntities(countedLinkQuery, evIdTest, [ids.bc, ids.petro, ids.bc]);
  const insertedDup = await linkEventEntities(countedLinkQuery, evIdTest, [ids.bc, ids.petro]);
  assert(
    insertedBatch === 2 && linkQueryCalls === 2 && insertedDup === 0,
    '14: linkEventEntities executa 1 query em lote por chamada e mantém idempotência total'
  );

  // 15. Backfill dry-run usando texto de event_articles sem gravar
  const evIdBackfill = '55555555-5555-4555-8555-555555555502';
  const artIdBackfill = '44444444-4444-4444-8444-444444444402';
  await db.query(
    `INSERT INTO public.articles (id, source_id, canonical_url, url, title, description)
     VALUES ($1, $2, 'https://g1.globo.com/vale-meta', 'https://g1.globo.com/vale-meta',
             'Ações da Vale avançam após relatório', 'Mercado acompanha resultados da Vale e da Meta')`,
    [artIdBackfill, srcIdTest]
  );
  await db.query(
    `INSERT INTO public.events (id, title, slug, summary, primary_article_id)
     VALUES ($1, 'Relatório trimestral movimenta bolsa hoje', 'relatorio-bolsa-hoje', 'Destaques corporativos', $2)`,
    [evIdBackfill, artIdBackfill]
  );
  await db.query(
    `INSERT INTO public.event_articles (event_id, article_id, is_primary) VALUES ($1, $2, TRUE)`,
    [evIdBackfill, artIdBackfill]
  );

  const bfDry = await backfillEventEntities({ queryFn: dbQuery, dryRun: true, onlyMissing: true });
  const bfDryCount = await db.query<{ c: number }>(
    `SELECT COUNT(*)::int AS c FROM public.event_entities WHERE event_id = $1`,
    [evIdBackfill]
  );
  assert(
    bfDry.dryRun === true &&
      bfDry.linksPlanned >= 2 &&
      bfDry.linksInserted === 0 &&
      Number(bfDryCount.rows[0]?.c) === 0,
    '15: backfillEventEntities dry-run planeja vínculos via artigos associados sem escrever no banco'
  );

  // 16. Backfill real grava e na segunda rodada encontra 0 pendentes
  const bfApply = await backfillEventEntities({ queryFn: dbQuery, dryRun: false, onlyMissing: true });
  const bfApply2 = await backfillEventEntities({ queryFn: dbQuery, dryRun: false, onlyMissing: true });
  assert(
    bfApply.linksInserted >= 2 &&
      bfApply2.scanned === 0 &&
      bfApply.errors.length === 0,
    '16: backfillEventEntities real persiste vínculos sem duplicar e zera pendentes na reexecução'
  );

  // ---------------------------------------------------------------------------
  // MISSÃO 03 — CONVERGÊNCIA PT-BR & BLOQUEIO DE FALSE MERGE (17-24)
  // ---------------------------------------------------------------------------
  console.log('\n--- MISSÃO 03: CONVERGÊNCIA PT-BR & CONFLITO FACTUAL (17-24) ---');

  // 17. BYD Camaçari parafraseado
  const bydA = makeClusterable(
    'byd-a',
    'BYD inicia expansão de fábrica de veículos elétricos em Camaçari',
    'Montadora anuncia ampliação da unidade industrial na Bahia.',
    'g1.globo.com',
    'empresas'
  );
  const bydB = makeClusterable(
    'byd-b',
    'Montadora chinesa BYD amplia complexo industrial na Bahia com aporte bilionário',
    'Planta em Camaçari receberá novos investimentos em produção de carros elétricos.',
    'valor.globo.com',
    'empresas'
  );
  const evalByd = evaluateArticleToEventMatch(bydB, toTarget(bydA));
  assert(
    evalByd.decision === 'MATCH',
    `17: Manchetes parafraseadas BYD/Camaçari convergem (${evalByd.decision}, sim=${evalByd.similarityScore.toFixed(2)}, conf=${evalByd.confidenceScore.toFixed(2)})`
  );

  // 18. Copom / Banco Central Selic parafraseado
  const selicA = makeClusterable(
    'selic-a',
    'Copom eleva Selic em 0,5 ponto percentual para 11,75% ao ano',
    'Comitê de Política Monetária confirma aumento dos juros básicos.',
    'valor.globo.com',
    'economia',
    [ids.bc]
  );
  const selicB = makeClusterable(
    'selic-b',
    'Banco Central sobe taxa básica de juros para 11,75% em decisão unânime',
    'Autoridade monetária citou pressões inflacionárias.',
    'folha.uol.com.br',
    'economia',
    [ids.bc]
  );
  const evalSelic = evaluateArticleToEventMatch(selicB, toTarget(selicA));
  assert(
    evalSelic.decision === 'MATCH',
    `18: Copom/Banco Central Selic converge entre fontes distintas (${evalSelic.decision}, conf=${evalSelic.confidenceScore.toFixed(2)})`
  );

  // 19. Petrobras dividendos parafraseado
  const petroA = makeClusterable(
    'petro-a',
    'Conselho da Petrobras aprova pagamento de R$ 13 bilhões em dividendos',
    'Distribuição aos acionistas da estatal foi aprovada hoje.',
    'infomoney.com.br',
    'empresas',
    [ids.petro]
  );
  const petroB = makeClusterable(
    'petro-b',
    'Petrobras confirma distribuição de R$ 13 bi em dividendos após aval do conselho',
    'Acionistas da petrolífera receberão proventos anunciados pela companhia.',
    'estadao.com.br',
    'empresas',
    [ids.petro]
  );
  const evalPetro = evaluateArticleToEventMatch(petroB, toTarget(petroA));
  assert(
    evalPetro.decision === 'MATCH',
    `19: Petrobras dividendos R$ 13 bi vs R$ 13 bilhões converge (${evalPetro.decision}, conf=${evalPetro.confidenceScore.toFixed(2)})`
  );

  // 20. Concurso Nacional Unificado evolução (GD-21)
  const cnuA = makeClusterable(
    'cnu-a',
    'Governo adia Concurso Nacional Unificado após enchentes no RS',
    'Ministério da Gestão suspendeu provas por calamidade no Rio Grande do Sul.',
    'g1.globo.com',
    'politica'
  );
  const cnuB = makeClusterable(
    'cnu-b',
    'Nova data do Concurso Nacional Unificado é definida pelo Ministério da Gestão para agosto',
    'Governo oficializou novo calendário das provas após adiamento pelas enchentes.',
    'uol.com.br',
    'politica',
    [],
    '2026-12-04T15:00:00.000Z'
  );
  const evalCnu = evaluateArticleToEventMatch(cnuB, toTarget(cnuA));
  assert(
    evalCnu.decision === 'MATCH',
    `20: Evolução de acontecimento (CNU adiado -> nova data) converge (${evalCnu.decision}, conf=${evalCnu.confidenceScore.toFixed(2)})`
  );

  // 21. Guarda de conflito monetário divergente (R$ 2 bi vs R$ 500 mi sem correção)
  const monA = makeClusterable(
    'mon-a',
    'Montadora anuncia aporte de R$ 2 bilhões em nova fábrica automotiva em Goiana',
    'Investimento será aplicado ao longo de quatro anos em Pernambuco.',
    'g1.globo.com',
    'empresas'
  );
  const monB = makeClusterable(
    'mon-b',
    'Montadora anuncia aporte de R$ 500 milhões em nova fábrica automotiva em Goiana',
    'Recursos anunciados nesta semana ampliam linhas de produção.',
    'uol.com.br',
    'empresas'
  );
  const evalMon = evaluateArticleToEventMatch(monB, toTarget(monA));
  assert(
    evalMon.conflictFlags.some((f) => f.startsWith('CONFLICTING_MONETARY_SCALE')) &&
      evalMon.decision !== 'MATCH',
    `21: Escala monetária divergente (R$ 2 bi vs R$ 500 mi) dispara CONFLICTING_MONETARY_SCALE e bloqueia auto-merge (${evalMon.decision})`
  );

  // 22. Mesma escala monetária normalizada ("R$ 2 bi" vs "R$ 2 bilhões")
  const monC = makeClusterable(
    'mon-c',
    'Montadora anuncia aporte de R$ 2 bi em nova fábrica automotiva em Goiana',
    'Investimento em Pernambuco visa ampliar produção local.',
    'valor.globo.com',
    'empresas'
  );
  const evalMonSame = evaluateArticleToEventMatch(monC, toTarget(monA));
  assert(
    !evalMonSame.conflictFlags.some((f) => f.startsWith('CONFLICTING_MONETARY_SCALE')) &&
      evalMonSame.decision === 'MATCH',
    `22: "R$ 2 bi" e "R$ 2 bilhões" são reconhecidos como valor monetário compatível (${evalMonSame.decision}, conf=${evalMonSame.confidenceScore.toFixed(2)})`
  );

  // 23. Mesmo país/tópico mas fatos diferentes permanecem separados
  const diffA = makeClusterable(
    'diff-a',
    'Inflação no Brasil acelera em abril pressionada por alimentos',
    'IPCA subiu segundo dados do IBGE divulgados hoje.',
    'g1.globo.com',
    'economia'
  );
  const diffB = makeClusterable(
    'diff-b',
    'Desemprego no Brasil recua no trimestre com alta no setor de serviços',
    'PNAD Contínua mostrou queda na taxa de desocupação.',
    'folha.uol.com.br',
    'economia'
  );
  const evalDiff = evaluateArticleToEventMatch(diffB, toTarget(diffA));
  assert(
    evalDiff.decision === 'SEPARATE',
    `23: Mesmo tema/país com fatos distintos permanece SEPARATE (${evalDiff.decision})`
  );

  // 24. Cross-batch convergence real em PostgreSQL (Lote 1 G1 -> Lote 2 Folha)
  let mockBatchQueue: UpstreamArticle[][] = [
    [
      {
        title: 'Banco Central mantém Selic em 11,25% após decisão do Copom',
        url: 'https://g1.globo.com/economia/selic-copom-decisao?utm_source=rss',
        canonicalUrl: 'https://g1.globo.com/economia/selic-copom-decisao',
        description: 'Autoridade monetária justificou decisão pelo cenário fiscal e inflacionário.',
        sourceName: 'G1',
        domain: 'g1.globo.com',
        publishedAt: new Date().toISOString(),
        category: 'Economia',
        topicSlug: 'economia',
      },
    ],
    [
      {
        title: 'Copom decide manter taxa básica Selic em 11,25% ao ano em votação unânime',
        url: 'https://folha.uol.com.br/mercado/copom-mantem-selic-1125',
        canonicalUrl: 'https://folha.uol.com.br/mercado/copom-mantem-selic-1125',
        description: 'Decisão do Banco Central considerou riscos de inflação e cenário externo.',
        sourceName: 'Folha de S.Paulo',
        domain: 'folha.uol.com.br',
        publishedAt: new Date().toISOString(),
        category: 'Economia',
        topicSlug: 'economia',
      },
    ],
  ];

  setIngestionEngineTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    withTransaction: async (fn) => {
      await db.exec('BEGIN');
      try {
        const res = await fn({ query: (t, p) => db.query<any>(t, p) } as any);
        await db.exec('COMMIT');
        return res;
      } catch (e) {
        await db.exec('ROLLBACK');
        throw e;
      }
    },
    fetchUpstreamFn: async () => ({
      articles: mockBatchQueue.shift() || [],
      providers: {
        gnews: { configured: true, count: 1, requestsAttempted: 1, requestsSucceeded: 1, retriesExecuted: 0, rateLimited429Count: 0, cacheHits: 0, failuresCount: 0, lastHttpStatus: 200, httpStatuses: [200], state: 'HEALTHY', cooldownUntil: null, nextAllowedAttemptAt: null, retryAfterSeconds: null, durationMs: 5 },
      } as any,
    }),
  });

  const cb1 = await runServerSideIngestion({ enableAiEnrichment: false });
  const cb2 = await runServerSideIngestion({ enableAiEnrichment: false });
  const convergedEv = await db.query<{ article_count: number; sdc: number }>(
    `SELECT article_count, COALESCE(source_diversity_count, 1) AS sdc
       FROM public.events
      WHERE title ILIKE '%Selic%'
      ORDER BY created_at DESC LIMIT 1`
  );
  assert(
    cb1.success &&
      cb1.eventsCreated === 1 &&
      cb2.success &&
      cb2.eventsCreated === 0 &&
      Number(convergedEv.rows[0]?.article_count) === 2 &&
      Number(convergedEv.rows[0]?.sdc) === 2,
    '24: Convergência cross-batch (Lote 1 G1 + Lote 2 Folha) consolida 2 fontes no mesmo evento sem duplicar'
  );

  // ---------------------------------------------------------------------------
  // MISSÃO 04 — RESILIÊNCIA HTTP 429 & PROVEDORES (25-32)
  // ---------------------------------------------------------------------------
  console.log('\n--- MISSÃO 04: RESILIÊNCIA 429, RETRY-AFTER, COOLDOWN & FALLBACK (25-32) ---');
  resetProviderResilienceState();

  // 25. parseRetryAfterMs
  const raSec = parseRetryAfterMs('45', 1_000_000);
  const raDate = parseRetryAfterMs(new Date(1_060_000).toUTCString(), 1_000_000);
  const raCap = parseRetryAfterMs('3600', 1_000_000);
  assert(
    raSec === 45_000 && raDate === 60_000 && raCap === 900_000,
    '25: parseRetryAfterMs converte segundos, HTTP-date e aplica teto seguro de 900s'
  );

  // 26. Retry em 429 transitório (Retry-After: 1 -> 200)
  let seqAttempt = 0;
  let sleeps: number[] = [];
  const retryOutcome = await executeResilientProviderJsonFetch({
    provider: 'gnews',
    url: 'https://gnews.io/api/v4/search?q=economia&apikey=SECRET_GNEWS_KEY',
    maxRetries: 2,
    maxInlineRetryWaitMs: 2500,
    cacheTtlMs: 0,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    fetchFn: async () => {
      seqAttempt++;
      if (seqAttempt === 1) {
        return new Response(JSON.stringify({ message: 'rate limit' }), {
          status: 429,
          headers: { 'Retry-After': '1' },
        });
      }
      return new Response(JSON.stringify({ articles: [{ title: 'Ok', url: 'https://g1.globo.com/ok' }] }), {
        status: 200,
      });
    },
  });
  assert(
    retryOutcome.ok === true &&
      retryOutcome.attempts === 2 &&
      retryOutcome.retriesExecuted === 1 &&
      retryOutcome.rateLimited429Count === 1 &&
      sleeps[0] === 1000,
    '26: HTTP 429 com Retry-After curto (1s) executa backoff e recupera com HTTP 200'
  );

  // 27. Retry-After longo (90s) ativa cooldown imediato
  resetProviderResilienceState();
  let fakeNow = 10_000_000;
  const cdOutcome = await executeResilientProviderJsonFetch({
    provider: 'gnews',
    url: 'https://gnews.io/api/v4/search?q=brasil&apikey=SECRET',
    nowFn: () => fakeNow,
    sleepFn: async () => {},
    fetchFn: async () =>
      new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '90' } }),
  });
  const snapCd = getProviderCooldownSnapshot(fakeNow);
  assert(
    cdOutcome.ok === false &&
      cdOutcome.httpStatus === 429 &&
      cdOutcome.retryAfterSeconds === 90 &&
      snapCd.gnews.inCooldown === true &&
      snapCd.gnews.remainingSeconds === 90,
    '27: Retry-After longo (90s) entra em COOLDOWN imediato sem desperdiçar retries'
  );

  // 28. Cooldown impede chamada HTTP externa e expira após TTL
  let hitsDuringCooldown = 0;
  const blockedCd = await executeResilientProviderJsonFetch({
    provider: 'gnews',
    url: 'https://gnews.io/api/v4/search?q=tec&apikey=SECRET',
    nowFn: () => fakeNow + 30_000,
    fetchFn: async () => {
      hitsDuringCooldown++;
      return new Response('{}', { status: 200 });
    },
  });
  const afterCd = await executeResilientProviderJsonFetch({
    provider: 'gnews',
    url: 'https://gnews.io/api/v4/search?q=tec&apikey=SECRET',
    nowFn: () => fakeNow + 95_000,
    cacheTtlMs: 0,
    fetchFn: async () => {
      hitsDuringCooldown++;
      return new Response(JSON.stringify({ articles: [] }), { status: 200 });
    },
  });
  assert(
    blockedCd.skippedByCooldown === true &&
      afterCd.ok === true &&
      hitsDuringCooldown === 1,
    '28: Cooldown ativo pula fetch (0 chamadas) e libera automaticamente após expiração'
  );

  // 29. Cache de deduplicação de curto prazo
  resetProviderResilienceState();
  let cacheFetchCalls = 0;
  const c1 = await executeResilientProviderJsonFetch({
    provider: 'newsapi',
    url: 'https://newsapi.org/v2/everything?q=brasil&apiKey=K',
    cacheKey: 'newsapi:brasil',
    cacheTtlMs: 60_000,
    nowFn: () => 20_000_000,
    fetchFn: async () => {
      cacheFetchCalls++;
      return new Response(JSON.stringify({ articles: [] }), { status: 200 });
    },
  });
  const c2 = await executeResilientProviderJsonFetch({
    provider: 'newsapi',
    url: 'https://newsapi.org/v2/everything?q=brasil&apiKey=K',
    cacheKey: 'newsapi:brasil',
    cacheTtlMs: 60_000,
    nowFn: () => 20_010_000,
    fetchFn: async () => {
      cacheFetchCalls++;
      return new Response(JSON.stringify({ articles: [] }), { status: 200 });
    },
  });
  assert(
    c1.fromCache === false && c2.fromCache === true && cacheFetchCalls === 1,
    '29: Cache TTL deduplica chamadas idênticas sem consumir cota externa'
  );

  // 30. Fallback gracioso entre provedores (GNews 429 -> NewsAPI 200)
  resetProviderResilienceState();
  const prevGnews = process.env.GNEWS_API_KEY;
  const prevNewsApi = process.env.NEWSAPI_API_KEY;
  const prevWorld = process.env.WORLD_NEWS_API_KEY;
  process.env.GNEWS_API_KEY = 'test-gnews-secret-key';
  process.env.NEWSAPI_API_KEY = 'test-newsapi-secret-key';
  process.env.WORLD_NEWS_API_KEY = '';

  const fallbackRes = await fetchAllUpstreamArticles(['brasil', 'economia'], {
    maxRetries: 1,
    cacheTtlMs: 0,
    sleepFn: async () => {},
    fetchFn: async (input) => {
      const u = String(input);
      if (u.includes('gnews.io')) {
        return new Response('Rate limited', { status: 429, headers: { 'Retry-After': '120' } });
      }
      return new Response(
        JSON.stringify({
          articles: [
            {
              title: `Fallback NewsAPI noticia ${u.includes('economia') ? 'economia' : 'brasil'}`,
              url: `https://valor.globo.com/fallback/${u.includes('economia') ? 'eco' : 'br'}`,
              description: 'Conteudo real recuperado via NewsAPI.',
              source: { name: 'Valor' },
              publishedAt: '2026-12-04T12:00:00.000Z',
            },
          ],
        }),
        { status: 200 }
      );
    },
  });
  process.env.GNEWS_API_KEY = prevGnews;
  process.env.NEWSAPI_API_KEY = prevNewsApi;
  process.env.WORLD_NEWS_API_KEY = prevWorld;

  assert(
    fallbackRes.providers.gnews.state === 'COOLDOWN' &&
      fallbackRes.providers.gnews.rateLimited429Count === 1 &&
      fallbackRes.providers.newsapi.state === 'HEALTHY' &&
      fallbackRes.providers.newsapi.count === 2 &&
      fallbackRes.articles.length === 2,
    '30: HTTP 429 em GNews aciona COOLDOWN isolado e fallback automático mantém coleta em NewsAPI'
  );

  // 31. Sanitização de chaves/segredos e não-retry em HTTP 401
  resetProviderResilienceState();
  let authAttempts = 0;
  const err401 = await executeResilientProviderJsonFetch({
    provider: 'newsapi',
    url: 'https://newsapi.org/v2/everything?q=a&apiKey=SUPER_SECRET_KEY_123',
    maxRetries: 2,
    fetchFn: async () => {
      authAttempts++;
      return new Response('Unauthorized', { status: 401 });
    },
  });
  const masked = sanitizeProviderErrorMessage(
    'Request failed for https://gnews.io/api/v4/search?q=x&apikey=SECRET_TOKEN_XYZ'
  );
  assert(
    err401.attempts === 1 &&
      err401.httpStatus === 401 &&
      !masked.includes('SECRET_TOKEN_XYZ') &&
      masked.includes('[REDACTED]'),
    '31: Erro HTTP 401 não desperdiça retries e sanitização remove segredos de logs/erros'
  );

  // 32. Proteção SSRF
  const ssrfOutcome = await executeResilientProviderJsonFetch({
    provider: 'gnews',
    url: 'https://169.254.169.254/latest/meta-data/',
  });
  assert(
    ssrfOutcome.ok === false && String(ssrfOutcome.error || '').includes('SSRF_BLOCKED_DOMAIN'),
    '32: executeResilientProviderJsonFetch bloqueia domínio não permitido via isAllowedDomain (SSRF)'
  );

  // ---------------------------------------------------------------------------
  // PERFORMANCE & SQL OPTIMIZATION + DIAGNOSTICS (33-34)
  // ---------------------------------------------------------------------------
  console.log('\n--- PERFORMANCE SQL & DIAGNÓSTICO DE ENTIDADES (33-34) ---');

  // 33. Medição real de redução SQL em lote de 8 artigos distintos
  const distinctTopics8 = [
    { t: 'Telescopio espacial identifica exoplaneta com atmosfera de metano', d: 'Observatorio europeu confirma achado inedito em galaxia distante.', cat: 'Ciência', slug: 'ciencia' },
    { t: 'Exportacao de soja bate recorde historico no porto de Paranagua', d: 'Safra de graos impulsiona embarques agricolas para a Asia.', cat: 'Economia', slug: 'economia' },
    { t: 'Senado aprova marco regulatorio para ferrovias regionais no Sul', d: 'Texto segue para sancao presidencial apos acordo entre bancadas.', cat: 'Política', slug: 'politica' },
    { t: 'Selecao feminina de volei vence etapa da Liga das Nacoes em Roma', d: 'Equipe brasileira supera Italia por tres sets a um no torneio.', cat: 'Esportes', slug: 'esportes' },
    { t: 'Instituto Butantan inicia ensaio clinico de imunizante contra dengue', d: 'Estudo acompanha dez mil voluntarios em cinco capitais do pais.', cat: 'Ciência', slug: 'ciencia' },
    { t: 'Mercado de semicondutores registra escassez de memorias graficas', d: 'Fabricantes asiaticas ajustam linhas de montagem diante da demanda.', cat: 'Tecnologia', slug: 'tecnologia' },
    { t: 'Festival de cinema de Gramado anuncia filmes selecionados para mostra', d: 'Curadoria divulga producoes independentes que disputam trofeus.', cat: 'Entretenimento', slug: 'entretenimento' },
    { t: 'Usina solar no sertao nordestino entra em operacao comercial plena', d: 'Complexo fotovoltaico fornece energia limpa para quatrocentos mil lares.', cat: 'Economia', slug: 'economia' },
  ];
  const batch8Articles: UpstreamArticle[] = distinctTopics8.map((item, idx) => ({
    title: item.t,
    url: `https://g1.globo.com/sql-perf/item-${idx + 1}`,
    canonicalUrl: `https://g1.globo.com/sql-perf/item-${idx + 1}`,
    description: item.d,
    sourceName: `Fonte ${idx + 1}`,
    domain: `fonte${idx + 1}.com.br`,
    publishedAt: new Date().toISOString(),
    category: item.cat,
    topicSlug: item.slug,
  }));

  setIngestionEngineTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    withTransaction: async (fn) => {
      await db.exec('BEGIN');
      try {
        const res = await fn({ query: (t, p) => db.query<any>(t, p) } as any);
        await db.exec('COMMIT');
        return res;
      } catch (e) {
        await db.exec('ROLLBACK');
        throw e;
      }
    },
    fetchUpstreamFn: async () => ({
      articles: batch8Articles,
      providers: {
        gnews: { configured: true, count: 8, requestsAttempted: 1, requestsSucceeded: 1, retriesExecuted: 0, rateLimited429Count: 0, cacheHits: 0, failuresCount: 0, lastHttpStatus: 200, httpStatuses: [200], state: 'HEALTHY', cooldownUntil: null, nextAllowedAttemptAt: null, retryAfterSeconds: null, durationMs: 4 },
      } as any,
    }),
  });

  const perfRes = await runServerSideIngestion({ enableAiEnrichment: false });
  assert(
    perfRes.success &&
      perfRes.articlesPersisted === 8 &&
      perfRes.eventsCreated >= 6 &&
      Number(perfRes.sqlQueriesCount || 999) <= 55,
    `33: Lote de 8 artigos distintos executado em ${perfRes.sqlQueriesCount} queries SQL (sonda única + batches, sem SAVEPOINT por artigo/evento)`
  );

  // 34. Diagnóstico e erro explícito em entityLinkErrors sem quebrar ingestão
  const errBatch: UpstreamArticle[] = [
    {
      title: 'Petrobras amplia investimentos em refino no Nordeste',
      url: 'https://g1.globo.com/entity-err/item-1',
      canonicalUrl: 'https://g1.globo.com/entity-err/item-1',
      description: 'Novo plano estratégico da Petrobras prevê metas até 2030.',
      sourceName: 'G1',
      domain: 'g1.globo.com',
      publishedAt: new Date().toISOString(),
      category: 'Empresas',
      topicSlug: 'empresas',
    },
  ];
  setIngestionEngineTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    withTransaction: async (fn) => {
      await db.exec('BEGIN');
      try {
        const res = await fn({
          query: async (t: string, p?: any[]) => {
            if (/INSERT INTO public\.event_entities/i.test(t)) {
              throw new Error('SIMULATED_EVENT_ENTITIES_WRITE_FAULT');
            }
            return db.query<any>(t, p);
          },
        } as any);
        await db.exec('COMMIT');
        return res;
      } catch (e) {
        await db.exec('ROLLBACK');
        throw e;
      }
    },
    fetchUpstreamFn: async () => ({
      articles: errBatch,
      providers: {},
    }),
  });
  const entErrRes = await runServerSideIngestion({ enableAiEnrichment: false });
  assert(
    entErrRes.success === true &&
      Boolean(entErrRes.entityDiagnostics) &&
      Array.isArray(entErrRes.entityLinkErrors) &&
      entErrRes.entityLinkErrors.some((e) => e.includes('SIMULATED_EVENT_ENTITIES_WRITE_FAULT')),
    '34: Falha controlada em event_entities é capturada em entityLinkErrors sem engolir erro nem abortar ingestão'
  );

  // ---------------------------------------------------------------------------
  // MISSÃO 05/06 — ADMIN INTELLIGENCE CENTER, DRY-RUN ZERO ESCRITA & DCL (35-40)
  // ---------------------------------------------------------------------------
  console.log('\n--- ADMIN OPS, DRY-RUN ZERO ESCRITA & MIGRAÇÃO V2.6.1.1 (35-40) ---');
  process.env.ADMIN_SECRET = 'test-admin-secret-v2611';
  resetProviderResilienceState();
  setTestRateLimiterStore({
    checkAndIncrement: async (_key, maxRequests) => ({
      allowed: true,
      current: 1,
      limit: maxRequests,
      retry_after: 0,
      remaining: Math.max(0, maxRequests - 1),
    }),
  });

  setIntelligenceOpsTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    withTransaction: async (fn) => {
      await db.exec('BEGIN');
      try {
        const r = await fn({ query: (t, p) => db.query<any>(t, p) } as any);
        await db.exec('COMMIT');
        return r;
      } catch (e) {
        await db.exec('ROLLBACK');
        throw e;
      }
    },
    verifySupabaseAdminSession: async (req) => {
      const h = String(req?.headers?.authorization || '');
      if (h === 'Bearer non-admin-user-token') {
        return { authorized: false, statusCode: 403 };
      }
      return { authorized: false, statusCode: 401 };
    },
  });

  // 35. RBAC estrito (401 sem auth, 403 usuário comum, 200 admin)
  const res401 = createMockRes();
  await intelligenceOpsHandler(createMockReq({ method: 'GET' }), res401);
  const res403 = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({ method: 'GET', headers: { authorization: 'Bearer non-admin-user-token' } }),
    res403
  );
  const res200 = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({ method: 'GET', headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` } }),
    res200
  );
  assert(
    res401.statusCode === 401 && res403.statusCode === 403 && res200.statusCode === 200,
    '35: RBAC de /api/admin/intelligence-ops rejeita anônimo (401) e não-admin (403), liberando admin (200)'
  );

  // 36. Benchmark NOT_EXECUTED -> benchmarkSummary === null + alerta explícito
  setIntelligenceOpsTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    loadBenchmarkStatus: () => ({
      status: 'NOT_EXECUTED',
      executed: false,
      isStale: false,
      staleReasons: ['ARTIFACT_MISSING'],
      integrityChecked: { datasetHashMatched: null, algorithmShaMatched: null },
      message: 'Benchmark não executado ou não disponível.',
      artifact: null,
    }),
  });
  const resNotExec = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({ method: 'GET', headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` } }),
    resNotExec
  );
  const snapNotExec = resNotExec.json()?.snapshot;
  assert(
    resNotExec.statusCode === 200 &&
      snapNotExec?.benchmarkStatus?.status === 'NOT_EXECUTED' &&
      snapNotExec?.benchmarkSummary === null &&
      snapNotExec?.diagnostics?.alerts?.some((a: any) => a.code === 'BENCHMARK_NOT_EXECUTED'),
    '36: Sem artefato de benchmark retorna NOT_EXECUTED, benchmarkSummary=null e alerta explícito (zero hardcode)'
  );

  // 37. Benchmark STALE -> alerta explícito
  setIntelligenceOpsTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    loadBenchmarkStatus: () => ({
      status: 'STALE',
      executed: true,
      isStale: true,
      staleReasons: ['ALGORITHM_SHA_MISMATCH'],
      integrityChecked: { datasetHashMatched: true, algorithmShaMatched: false },
      message: 'Benchmark desatualizado.',
      artifact: art1,
    }),
  });
  const resStale = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({ method: 'GET', headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` } }),
    resStale
  );
  const snapStale = resStale.json()?.snapshot;
  assert(
    snapStale?.benchmarkStatus?.status === 'STALE' &&
      snapStale?.benchmarkStatus?.isStale === true &&
      snapStale?.diagnostics?.alerts?.some((a: any) => a.code === 'BENCHMARK_STALE'),
    '37: Benchmark desatualizado expõe status STALE, staleReasons e alerta acionável'
  );

  // 38. Snapshot completo com 4 seções + COOLDOWN visível em providerHealth
  setIntelligenceOpsTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    getProviderCooldownSnapshot: () => ({
      gnews: {
        inCooldown: true,
        cooldownUntil: '2026-12-04T20:30:00.000Z',
        remainingSeconds: 110,
        lastHttpStatus: 429,
        reason: 'HTTP 429 (Retry-After 110s)',
      },
      newsapi: { inCooldown: false, cooldownUntil: null, remainingSeconds: 0, lastHttpStatus: null, reason: null },
      worldnews: { inCooldown: false, cooldownUntil: null, remainingSeconds: 0, lastHttpStatus: null, reason: null },
    }),
  });
  process.env.GNEWS_API_KEY = 'dummy-configured-secret';
  const resFullSnap = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({ method: 'GET', headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` } }),
    resFullSnap
  );
  const snapFull = resFullSnap.json()?.snapshot;
  const fullSnapRaw = resFullSnap.text();
  process.env.GNEWS_API_KEY = prevGnews;
  assert(
    resFullSnap.statusCode === 200 &&
      snapFull?.benchmarkStatus?.status === 'VERIFIED' &&
      snapFull?.benchmarkSummary?.f1Pct === 100 &&
      snapFull?.providerHealth?.gnews?.state === 'COOLDOWN' &&
      snapFull?.providerHealth?.gnews?.nextAllowedAttemptAt === '2026-12-04T20:30:00.000Z' &&
      snapFull?.diagnostics?.entityCatalog?.activeEntities === 8 &&
      snapFull?.diagnostics?.alerts?.some((a: any) => a.code === 'PROVIDER_COOLDOWN_GNEWS') &&
      !fullSnapRaw.includes('dummy-configured-secret'),
    '38: Snapshot 4 seções retorna VERIFIED real, providerHealth COOLDOWN, diagnostics e zero vazamento de segredos'
  );

  // 39. Dry-Run Zero Escrita Real (comparação integral de 10 tabelas antes vs depois)
  setIngestionEngineTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    withTransaction: async () => {
      throw new Error('DRY_RUN_MUST_NOT_OPEN_WRITE_TRANSACTION');
    },
    fetchUpstreamFn: async () => ({
      articles: [
        {
          title: 'Simulacao Dry-Run Petrobras e Banco Central anunciam parceria',
          url: 'https://g1.globo.com/dryrun-check-1',
          canonicalUrl: 'https://g1.globo.com/dryrun-check-1',
          description: 'Teste estrito de zero escrita no banco durante dry-run.',
          sourceName: 'G1',
          domain: 'g1.globo.com',
          publishedAt: new Date().toISOString(),
          category: 'Economia',
          topicSlug: 'economia',
        },
      ],
      providers: {},
    }),
  });
  setIntelligenceOpsTestDeps({
    isPostgresConfigured: () => true,
    executeSql: (sql, p) => db.query<any>(sql, p),
    runServerSideIngestion: (o) => runServerSideIngestion(o),
  });

  const snapshotQuery = `SELECT
    (SELECT COUNT(*)::int FROM public.events) AS ev,
    (SELECT COUNT(*)::int FROM public.articles) AS art,
    (SELECT COUNT(*)::int FROM public.news_sources) AS ns,
    (SELECT COUNT(*)::int FROM public.topics) AS top,
    (SELECT COUNT(*)::int FROM public.event_articles) AS ea,
    (SELECT COUNT(*)::int FROM public.event_topics) AS et,
    (SELECT COUNT(*)::int FROM public.event_entities) AS ee,
    (SELECT COUNT(*)::int FROM internal.editorial_cluster_reviews) AS rev,
    (SELECT COUNT(*)::int FROM internal.ingestion_intelligence_runs) AS runs,
    (SELECT COUNT(*)::int FROM internal.notification_outbox) AS outbox`;

  const countsBefore = await db.query<any>(snapshotQuery);
  const resDry = createMockRes();
  await intelligenceOpsHandler(
    createMockReq({
      method: 'POST',
      headers: { authorization: `Bearer ${process.env.ADMIN_SECRET}` },
      body: { action: 'run_dry_run_simulation', keywords: ['economia'] },
    }),
    resDry
  );
  const countsAfter = await db.query<any>(snapshotQuery);
  const dryJson = resDry.json();

  assert(
    resDry.statusCode === 200 &&
      dryJson?.dryRun === true &&
      dryJson?.ingestion?.dryRunPreview?.wouldCreateEvents === 1 &&
      Array.isArray(dryJson?.ingestion?.dryRunPreview?.decisions) &&
      dryJson.ingestion.dryRunPreview.decisions.length === 1 &&
      typeof dryJson.ingestion.dryRunPreview.wouldKeepUnchanged === 'number' &&
      dryJson?.ingestion?.aiCallsCount === 0 &&
      JSON.stringify(countsBefore.rows[0]) === JSON.stringify(countsAfter.rows[0]),
    '39: Dry-Run gera decisions/clusters completos com ZERO escritas em 10 tabelas e zero chamadas de IA'
  );

  // 40. DCL estrito + Rollback não-destrutivo V2.6.1.1 + Reaplicação idempotente + Contagem Vercel Functions
  const rpcOut = await db.query<{ metrics: any }>(`SELECT public.get_intelligence_ops_metrics() AS metrics`);
  const rpcMetrics = rpcOut.rows[0]?.metrics;
  const acl = await db.query<{ anon_exec: boolean; auth_exec: boolean; svc_exec: boolean }>(
    `SELECT
       has_function_privilege('anon', 'public.get_intelligence_ops_metrics()', 'EXECUTE') AS anon_exec,
       has_function_privilege('authenticated', 'public.get_intelligence_ops_metrics()', 'EXECUTE') AS auth_exec,
       has_function_privilege('service_role', 'public.get_intelligence_ops_metrics()', 'EXECUTE') AS svc_exec`
  );
  const rbSql = fs.readFileSync(
    path.resolve('supabase/rollbacks/20261205000001_rollback_v2_6_1_1_intelligence_quality_hotfix.sql'),
    'utf8'
  );
  const reSql = fs.readFileSync(
    path.resolve('supabase/migrations/20261205000001_v2_6_1_1_intelligence_quality_hotfix.sql'),
    'utf8'
  );
  await db.exec(rbSql);
  const countsPostRollback = await db.query<any>(snapshotQuery);
  await db.exec(reSql);
  await db.exec(reSql); // Idempotência dupla

  // Contar funções Serverless na pasta api/ (ignorando _lib)
  const countApiFunctions = (dir: string): number => {
    let n = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('_')) continue;
      const fp = path.join(dir, ent.name);
      if (ent.isDirectory()) n += countApiFunctions(fp);
      else if (ent.isFile() && (ent.name.endsWith('.ts') || ent.name.endsWith('.js'))) n++;
    }
    return n;
  };
  const apiFnCount = countApiFunctions(path.resolve('api'));

  assert(
    Boolean(rpcMetrics?.entityCatalog) &&
      Boolean(rpcMetrics?.providerHealth24h) &&
      Boolean(rpcMetrics?.integrityFailures) &&
      !acl.rows[0]?.anon_exec &&
      !acl.rows[0]?.auth_exec &&
      Boolean(acl.rows[0]?.svc_exec) &&
      JSON.stringify(countsBefore.rows[0]) === JSON.stringify(countsPostRollback.rows[0]) &&
      apiFnCount === 8,
    `40: RPC V2.6.1.1 + DCL estrito (service_role only) + Rollback não destrutivo + Idempotência + Vercel Functions=${apiFnCount} (<=12)`
  );

  setIngestionEngineTestDeps(null);
  setIntelligenceOpsTestDeps(null);
  setTestRateLimiterStore(null);
  resetProviderResilienceState();

  console.log('\n======================================================================');
  console.log(`📊 RESULTADO HOMOLOGAÇÃO V2.6.1.1 (40 CENÁRIOS): ${passed} passaram, ${failed} falharam.`);
  console.log('======================================================================');

  if (failed > 0) process.exit(1);
}

runSuite().catch((err) => {
  console.error('Erro fatal na suíte V2.6.1.1:', err);
  process.exit(1);
});
