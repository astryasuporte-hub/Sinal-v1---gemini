-- ==============================================================================
-- ROLLBACK FATOSBR V2.6.1 — INTELLIGENCE OPS TELEMETRY
-- Restaura exatamente a assinatura V2.6 (20261202000001) de get_intelligence_ops_metrics()
-- preservando todos os dados, eventos, artigos e políticas DCL/RLS.
-- ==============================================================================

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
    GRANT EXECUTE ON FUNCTION public.get_intelligence_ops_metrics() TO service_role;
  END IF;
END $$;
