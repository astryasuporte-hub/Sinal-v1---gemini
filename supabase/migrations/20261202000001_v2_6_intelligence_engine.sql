-- ==============================================================================
-- FATOSBR V2.6 — INTELLIGENCE ENGINE (DEDUPLICATION, CLUSTERING, LIFECYCLE, OPS)
-- ==============================================================================
-- Migração estritamente aditiva, idempotente e segura para PostgreSQL / Supabase.
-- Preserva 100% dos dados, constraints legados, RLS e contratos da V2.5.3.
-- ==============================================================================

CREATE SCHEMA IF NOT EXISTS internal;

-- 1. Colunas aditivas e índices em public.articles para deduplicação persistente (M01)
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.articles') IS NOT NULL THEN
    ALTER TABLE public.articles
      ADD COLUMN IF NOT EXISTS content_hash TEXT,
      ADD COLUMN IF NOT EXISTS dedup_fingerprint TEXT;

    CREATE INDEX IF NOT EXISTS idx_articles_content_hash
      ON public.articles (content_hash)
      WHERE content_hash IS NOT NULL;

    CREATE INDEX IF NOT EXISTS idx_articles_dedup_fingerprint
      ON public.articles (dedup_fingerprint)
      WHERE dedup_fingerprint IS NOT NULL;
  END IF;
END $$;

-- 2. Colunas aditivas em public.events para Lifecycle V2, Contexto Estruturado e Explicabilidade (M02-M05)
DO $$
BEGIN
  IF pg_catalog.to_regclass('public.events') IS NOT NULL THEN
    ALTER TABLE public.events
      ADD COLUMN IF NOT EXISTS editorial_state TEXT DEFAULT 'DETECTED',
      ADD COLUMN IF NOT EXISTS what_happened TEXT,
      ADD COLUMN IF NOT EXISTS what_changed TEXT,
      ADD COLUMN IF NOT EXISTS confidence_score NUMERIC(5,4),
      ADD COLUMN IF NOT EXISTS source_diversity_count INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS relevance_breakdown JSONB DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS update_history JSONB DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS enrichment_provider TEXT,
      ADD COLUMN IF NOT EXISTS last_fact_change_at TIMESTAMPTZ;

    CREATE INDEX IF NOT EXISTS idx_events_last_updated_status
      ON public.events (last_updated_at DESC, status)
      WHERE last_updated_at IS NOT NULL;
  END IF;
END $$;

-- 3. Fila segura de revisão editorial para clusters ambíguos (M02 + M09)
-- Nunca realiza merge ou exclusão automática destrutiva em produção.
CREATE TABLE IF NOT EXISTS internal.editorial_cluster_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id TEXT NOT NULL,
  article_id TEXT NOT NULL,
  article_title TEXT NOT NULL,
  article_url TEXT,
  article_domain TEXT,
  candidate_event_id TEXT NOT NULL,
  candidate_event_title TEXT,
  similarity_score NUMERIC(5,4) NOT NULL DEFAULT 0,
  confidence_score NUMERIC(5,4) NOT NULL DEFAULT 0,
  signals JSONB NOT NULL DEFAULT '{}'::jsonb,
  conflict_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'APPROVED_LINK', 'REJECTED_SEPARATE', 'DISMISSED')),
  reviewed_by_mask TEXT,
  review_note TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (article_id, candidate_event_id)
);

CREATE INDEX IF NOT EXISTS idx_editorial_cluster_reviews_status_created
  ON internal.editorial_cluster_reviews (status, created_at DESC);

ALTER TABLE internal.editorial_cluster_reviews ENABLE ROW LEVEL SECURITY;

-- 4. Trilha de auditoria de decisões editoriais administrativas (sem PII)
CREATE TABLE IF NOT EXISTS internal.editorial_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id UUID,
  action TEXT NOT NULL,
  actor_mask TEXT NOT NULL,
  target_event_id TEXT,
  target_article_id TEXT,
  note TEXT,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_editorial_audit_log_created
  ON internal.editorial_audit_log (created_at DESC);

ALTER TABLE internal.editorial_audit_log ENABLE ROW LEVEL SECURITY;

-- 5. Telemetria de execuções do Intelligence Engine (M09 + M10)
CREATE TABLE IF NOT EXISTS internal.ingestion_intelligence_runs (
  run_id TEXT PRIMARY KEY,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  duration_ms INTEGER NOT NULL DEFAULT 0,
  articles_received INTEGER NOT NULL DEFAULT 0,
  articles_valid INTEGER NOT NULL DEFAULT 0,
  duplicates_removed INTEGER NOT NULL DEFAULT 0,
  ambiguous_queued INTEGER NOT NULL DEFAULT 0,
  events_created INTEGER NOT NULL DEFAULT 0,
  events_updated INTEGER NOT NULL DEFAULT 0,
  events_unchanged INTEGER NOT NULL DEFAULT 0,
  entity_links_created INTEGER NOT NULL DEFAULT 0,
  ai_calls_count INTEGER NOT NULL DEFAULT 0,
  ai_failures_count INTEGER NOT NULL DEFAULT 0,
  sql_queries_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  provider_stats JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_ingestion_intelligence_runs_started
  ON internal.ingestion_intelligence_runs (started_at DESC);

ALTER TABLE internal.ingestion_intelligence_runs ENABLE ROW LEVEL SECURITY;

-- Policies restritas a service_role nas tabelas internas
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    DROP POLICY IF EXISTS "editorial_cluster_reviews_service_role" ON internal.editorial_cluster_reviews;
    CREATE POLICY "editorial_cluster_reviews_service_role" ON internal.editorial_cluster_reviews
      FOR ALL TO service_role USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS "editorial_audit_log_service_role" ON internal.editorial_audit_log;
    CREATE POLICY "editorial_audit_log_service_role" ON internal.editorial_audit_log
      FOR ALL TO service_role USING (true) WITH CHECK (true);

    DROP POLICY IF EXISTS "ingestion_intelligence_runs_service_role" ON internal.ingestion_intelligence_runs;
    CREATE POLICY "ingestion_intelligence_runs_service_role" ON internal.ingestion_intelligence_runs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
  END IF;
END $$;

-- 6. RPC consolidada de métricas operacionais de inteligência editorial (SECURITY INVOKER, sem PII)
CREATE OR REPLACE FUNCTION public.get_intelligence_ops_metrics()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_total_events INTEGER := 0;
  v_total_articles INTEGER := 0;
  v_zero_source_events INTEGER := 0;
  v_avg_sources_per_event NUMERIC := 0;
  v_total_entity_links INTEGER := 0;
  v_events_last_24h INTEGER := 0;
  v_pending_reviews INTEGER := 0;
  v_runs_24h JSONB := '{}'::jsonb;
  v_recent_runs JSONB := '[]'::jsonb;
  v_pending_review_items JSONB := '[]'::jsonb;
  v_recent_audits JSONB := '[]'::jsonb;
BEGIN
  IF pg_catalog.to_regclass('public.events') IS NOT NULL THEN
    SELECT
      COUNT(*)::int,
      COUNT(*) FILTER (WHERE COALESCE(published_at, created_at) >= v_now - INTERVAL '24 hours')::int
    INTO v_total_events, v_events_last_24h
    FROM public.events;
  END IF;

  IF pg_catalog.to_regclass('public.articles') IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_total_articles FROM public.articles;
  END IF;

  IF pg_catalog.to_regclass('public.events') IS NOT NULL
     AND pg_catalog.to_regclass('public.event_articles') IS NOT NULL THEN
    SELECT
      COUNT(*) FILTER (WHERE src_cnt = 0)::int,
      COALESCE(ROUND(AVG(src_cnt)::numeric, 2), 0)
    INTO v_zero_source_events, v_avg_sources_per_event
    FROM (
      SELECT e.id, COUNT(ea.article_id)::int AS src_cnt
      FROM public.events e
      LEFT JOIN public.event_articles ea ON ea.event_id = e.id
      GROUP BY e.id
    ) sub;
  END IF;

  IF pg_catalog.to_regclass('public.event_entities') IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_total_entity_links FROM public.event_entities;
  END IF;

  IF pg_catalog.to_regclass('internal.editorial_cluster_reviews') IS NOT NULL THEN
    SELECT COUNT(*)::int
      INTO v_pending_reviews
      FROM internal.editorial_cluster_reviews
     WHERE status = 'PENDING';

    SELECT COALESCE(jsonb_agg(rv), '[]'::jsonb)
      INTO v_pending_review_items
      FROM (
        SELECT
          id::text AS "id",
          execution_id AS "executionId",
          article_id AS "articleId",
          article_title AS "articleTitle",
          article_url AS "articleUrl",
          article_domain AS "articleDomain",
          candidate_event_id AS "candidateEventId",
          candidate_event_title AS "candidateEventTitle",
          similarity_score::float8 AS "similarityScore",
          confidence_score::float8 AS "confidenceScore",
          signals,
          conflict_flags AS "conflictFlags",
          status,
          created_at AS "createdAt"
        FROM internal.editorial_cluster_reviews
        WHERE status = 'PENDING'
        ORDER BY created_at DESC
        LIMIT 25
      ) rv;
  END IF;

  IF pg_catalog.to_regclass('internal.ingestion_intelligence_runs') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'runs24h', COUNT(*) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours')::int,
      'received24h', COALESCE(SUM(articles_received) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'valid24h', COALESCE(SUM(articles_valid) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'duplicatesRemoved24h', COALESCE(SUM(duplicates_removed) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'ambiguousQueued24h', COALESCE(SUM(ambiguous_queued) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'eventsCreated24h', COALESCE(SUM(events_created) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'eventsUpdated24h', COALESCE(SUM(events_updated) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'entityLinks24h', COALESCE(SUM(entity_links_created) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'aiCalls24h', COALESCE(SUM(ai_calls_count) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'aiFailures24h', COALESCE(SUM(ai_failures_count) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'avgDurationMs24h', COALESCE(ROUND(AVG(duration_ms) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours')::numeric, 1), 0),
      'failureRate24h', CASE
        WHEN COUNT(*) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours') = 0 THEN 0
        ELSE ROUND(
          (COUNT(*) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours' AND (failed_count > 0 OR error_message IS NOT NULL))::numeric
           / COUNT(*) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours')::numeric) * 100, 2
        )
      END
    )
    INTO v_runs_24h
    FROM internal.ingestion_intelligence_runs;

    SELECT COALESCE(jsonb_agg(r), '[]'::jsonb)
      INTO v_recent_runs
      FROM (
        SELECT
          run_id AS "runId",
          started_at AS "startedAt",
          finished_at AS "finishedAt",
          duration_ms AS "durationMs",
          articles_received AS "articlesReceived",
          articles_valid AS "articlesValid",
          duplicates_removed AS "duplicatesRemoved",
          ambiguous_queued AS "ambiguousQueued",
          events_created AS "eventsCreated",
          events_updated AS "eventsUpdated",
          events_unchanged AS "eventsUnchanged",
          entity_links_created AS "entityLinksCreated",
          ai_calls_count AS "aiCallsCount",
          ai_failures_count AS "aiFailuresCount",
          sql_queries_count AS "sqlQueriesCount",
          failed_count AS "failedCount",
          provider_stats AS "providerStats",
          error_message AS "errorMessage"
        FROM internal.ingestion_intelligence_runs
        ORDER BY started_at DESC
        LIMIT 20
      ) r;
  END IF;

  IF pg_catalog.to_regclass('internal.editorial_audit_log') IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(a), '[]'::jsonb)
      INTO v_recent_audits
      FROM (
        SELECT
          id::text AS "id",
          review_id::text AS "reviewId",
          action,
          actor_mask AS "actorMask",
          target_event_id AS "targetEventId",
          target_article_id AS "targetArticleId",
          note,
          created_at AS "createdAt"
        FROM internal.editorial_audit_log
        ORDER BY created_at DESC
        LIMIT 20
      ) a;
  END IF;

  RETURN jsonb_build_object(
    'catalogTotals', jsonb_build_object(
      'totalEvents', v_total_events,
      'totalArticles', v_total_articles,
      'eventsLast24h', v_events_last_24h,
      'zeroSourceEvents', v_zero_source_events,
      'avgSourcesPerEvent', v_avg_sources_per_event,
      'totalEntityLinks', v_total_entity_links,
      'pendingReviews', v_pending_reviews
    ),
    'runsSummary24h', v_runs_24h,
    'recentRuns', v_recent_runs,
    'pendingReviews', v_pending_review_items,
    'recentAudits', v_recent_audits
  );
END;
$$;

-- 7. DCL Estrito (Menor Privilégio — exclusivo para service_role)
REVOKE ALL ON FUNCTION public.get_intelligence_ops_metrics() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.get_intelligence_ops_metrics() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.get_intelligence_ops_metrics() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA internal TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE internal.editorial_cluster_reviews TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE internal.editorial_audit_log TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE internal.ingestion_intelligence_runs TO service_role;
    GRANT EXECUTE ON FUNCTION public.get_intelligence_ops_metrics() TO service_role;
  END IF;
END $$;
