-- ==============================================================================
-- FATOSBR V2.6.1.1 — INTELLIGENCE QUALITY HOTFIX TELEMETRY (ADDITIVE)
-- ==============================================================================
-- Migração estritamente aditiva e idempotente sobre a V2.6.1.
-- Expande public.get_intelligence_ops_metrics() com:
-- 1. entityCatalog (totalEntities, activeEntities, aliasesLoaded)
-- 2. providerHealth24h (articlesReturned, requestsAttempted, rateLimited429Count, failuresCount, cacheHits)
-- 3. integrityFailures (zeroSourceEvents, eventsWithoutTopics, eventsWithoutEntities)
-- Mantém 100% dos campos V2.6.1 e DCL restrito exclusivamente a service_role.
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
  v_multi_source_events INTEGER := 0;
  v_events_with_articles INTEGER := 0;
  v_avg_sources_per_event NUMERIC := 0;
  v_total_entity_links INTEGER := 0;
  v_events_without_entities INTEGER := 0;
  v_events_without_topics INTEGER := 0;
  v_entity_coverage_pct NUMERIC := 0;
  v_events_last_24h INTEGER := 0;
  v_oldest_event_at TIMESTAMPTZ;
  v_newest_event_at TIMESTAMPTZ;
  v_pending_reviews INTEGER := 0;
  v_total_entities INTEGER := 0;
  v_active_entities INTEGER := 0;
  v_aliases_loaded INTEGER := 0;
  v_has_entity_is_active BOOLEAN := FALSE;
  v_runs_24h JSONB := '{}'::jsonb;
  v_provider_usage_24h JSONB := '{}'::jsonb;
  v_provider_health_24h JSONB := '{}'::jsonb;
  v_recent_runs JSONB := '[]'::jsonb;
  v_pending_review_items JSONB := '[]'::jsonb;
  v_recent_audits JSONB := '[]'::jsonb;
BEGIN
  IF pg_catalog.to_regclass('public.events') IS NOT NULL THEN
    SELECT
      COUNT(*)::int,
      COUNT(*) FILTER (WHERE COALESCE(published_at, created_at) >= v_now - INTERVAL '24 hours')::int,
      MIN(COALESCE(published_at, created_at)),
      MAX(COALESCE(published_at, created_at))
    INTO v_total_events, v_events_last_24h, v_oldest_event_at, v_newest_event_at
    FROM public.events;
  END IF;

  IF pg_catalog.to_regclass('public.articles') IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_total_articles FROM public.articles;
  END IF;

  IF pg_catalog.to_regclass('public.events') IS NOT NULL
     AND pg_catalog.to_regclass('public.event_articles') IS NOT NULL THEN
    SELECT
      COUNT(*) FILTER (WHERE src_cnt = 0)::int,
      COUNT(*) FILTER (WHERE src_cnt >= 2)::int,
      COUNT(*) FILTER (WHERE src_cnt >= 1)::int,
      COALESCE(ROUND(AVG(src_cnt)::numeric, 2), 0)
    INTO v_zero_source_events, v_multi_source_events, v_events_with_articles, v_avg_sources_per_event
    FROM (
      SELECT e.id, COUNT(ea.article_id)::int AS src_cnt
      FROM public.events e
      LEFT JOIN public.event_articles ea ON ea.event_id = e.id
      GROUP BY e.id
    ) sub;
  END IF;

  IF pg_catalog.to_regclass('public.events') IS NOT NULL
     AND pg_catalog.to_regclass('public.event_topics') IS NOT NULL AND v_total_events > 0 THEN
    SELECT COUNT(*)::int
      INTO v_events_without_topics
      FROM public.events e
     WHERE NOT EXISTS (
       SELECT 1 FROM public.event_topics et WHERE et.event_id::text = e.id::text
     );
  END IF;

  IF pg_catalog.to_regclass('public.event_entities') IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_total_entity_links FROM public.event_entities;

    IF pg_catalog.to_regclass('public.events') IS NOT NULL AND v_total_events > 0 THEN
      SELECT COUNT(*)::int
        INTO v_events_without_entities
        FROM public.events e
       WHERE NOT EXISTS (
         SELECT 1 FROM public.event_entities ee WHERE ee.event_id = e.id
       );

      v_entity_coverage_pct := ROUND(
        ((GREATEST(0, v_total_events - v_events_without_entities))::numeric / v_total_events::numeric) * 100,
        1
      );
    END IF;
  END IF;

  IF pg_catalog.to_regclass('public.entities') IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_total_entities FROM public.entities;

    SELECT EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'entities'
        AND column_name = 'is_active'
    ) INTO v_has_entity_is_active;

    IF v_has_entity_is_active THEN
      EXECUTE 'SELECT COUNT(*)::int FROM public.entities WHERE COALESCE(is_active, TRUE) = TRUE'
        INTO v_active_entities;
    ELSE
      v_active_entities := v_total_entities;
    END IF;
  END IF;

  IF pg_catalog.to_regclass('public.entity_aliases') IS NOT NULL THEN
    SELECT COUNT(*)::int INTO v_aliases_loaded FROM public.entity_aliases;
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
      'avgSqlQueries24h', COALESCE(ROUND(AVG(sql_queries_count) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours')::numeric, 1), 0),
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

    SELECT jsonb_build_object(
      'gnews', COALESCE(SUM(COALESCE((provider_stats->'gnews'->>'count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'newsapi', COALESCE(SUM(COALESCE((provider_stats->'newsapi'->>'count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      'worldnews', COALESCE(SUM(COALESCE((provider_stats->'worldnews'->>'count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int
    )
    INTO v_provider_usage_24h
    FROM internal.ingestion_intelligence_runs;

    SELECT jsonb_build_object(
      'gnews', jsonb_build_object(
        'articlesReturned', COALESCE(SUM(COALESCE((provider_stats->'gnews'->>'count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'requestsAttempted', COALESCE(SUM(COALESCE((provider_stats->'gnews'->>'requestsAttempted')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'rateLimited429Count', COALESCE(SUM(COALESCE((provider_stats->'gnews'->>'rateLimited429Count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'failuresCount', COALESCE(SUM(COALESCE((provider_stats->'gnews'->>'failuresCount')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'cacheHits', COALESCE(SUM(COALESCE((provider_stats->'gnews'->>'cacheHits')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int
      ),
      'newsapi', jsonb_build_object(
        'articlesReturned', COALESCE(SUM(COALESCE((provider_stats->'newsapi'->>'count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'requestsAttempted', COALESCE(SUM(COALESCE((provider_stats->'newsapi'->>'requestsAttempted')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'rateLimited429Count', COALESCE(SUM(COALESCE((provider_stats->'newsapi'->>'rateLimited429Count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'failuresCount', COALESCE(SUM(COALESCE((provider_stats->'newsapi'->>'failuresCount')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'cacheHits', COALESCE(SUM(COALESCE((provider_stats->'newsapi'->>'cacheHits')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int
      ),
      'worldnews', jsonb_build_object(
        'articlesReturned', COALESCE(SUM(COALESCE((provider_stats->'worldnews'->>'count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'requestsAttempted', COALESCE(SUM(COALESCE((provider_stats->'worldnews'->>'requestsAttempted')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'rateLimited429Count', COALESCE(SUM(COALESCE((provider_stats->'worldnews'->>'rateLimited429Count')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'failuresCount', COALESCE(SUM(COALESCE((provider_stats->'worldnews'->>'failuresCount')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
        'cacheHits', COALESCE(SUM(COALESCE((provider_stats->'worldnews'->>'cacheHits')::int, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int
      )
    )
    INTO v_provider_health_24h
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
      'multiSourceEvents', v_multi_source_events,
      'eventsWithArticlesCount', v_events_with_articles,
      'avgSourcesPerEvent', v_avg_sources_per_event,
      'totalEntityLinks', v_total_entity_links,
      'eventsWithoutEntityLinks', v_events_without_entities,
      'entityLinkCoveragePct', v_entity_coverage_pct,
      'pendingReviews', v_pending_reviews,
      'oldestEventAt', v_oldest_event_at,
      'newestEventAt', v_newest_event_at
    ),
    'entityCatalog', jsonb_build_object(
      'totalEntities', v_total_entities,
      'activeEntities', v_active_entities,
      'aliasesLoaded', v_aliases_loaded
    ),
    'integrityFailures', jsonb_build_object(
      'zeroSourceEvents', v_zero_source_events,
      'eventsWithoutTopics', v_events_without_topics,
      'eventsWithoutEntities', v_events_without_entities
    ),
    'runsSummary24h', v_runs_24h,
    'providerUsage24h', v_provider_usage_24h,
    'providerHealth24h', v_provider_health_24h,
    'recentRuns', v_recent_runs,
    'pendingReviews', v_pending_review_items,
    'recentAudits', v_recent_audits
  );
END;
$$;

-- DCL Estrito (Menor Privilégio — exclusivo para service_role)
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
