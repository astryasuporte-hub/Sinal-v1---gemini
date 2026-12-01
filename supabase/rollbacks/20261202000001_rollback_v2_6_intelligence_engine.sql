-- ==============================================================================
-- ROLLBACK FATOSBR V2.6 — INTELLIGENCE ENGINE
-- ==============================================================================
-- Reverte apenas os objetos introduzidos pela migração 20261202000001.
-- Preserva dados legados de public.events, public.articles, briefings e outbox.
-- ==============================================================================

DROP FUNCTION IF EXISTS public.get_intelligence_ops_metrics();

DROP TABLE IF EXISTS internal.ingestion_intelligence_runs;
DROP TABLE IF EXISTS internal.editorial_audit_log;
DROP TABLE IF EXISTS internal.editorial_cluster_reviews;

DO $$
BEGIN
  IF pg_catalog.to_regclass('public.events') IS NOT NULL THEN
    DROP INDEX IF EXISTS public.idx_events_last_updated_status;
    ALTER TABLE public.events
      DROP COLUMN IF EXISTS last_fact_change_at,
      DROP COLUMN IF EXISTS enrichment_provider,
      DROP COLUMN IF EXISTS update_history,
      DROP COLUMN IF EXISTS relevance_breakdown,
      DROP COLUMN IF EXISTS source_diversity_count,
      DROP COLUMN IF EXISTS confidence_score,
      DROP COLUMN IF EXISTS what_changed,
      DROP COLUMN IF EXISTS what_happened,
      DROP COLUMN IF EXISTS editorial_state;
  END IF;

  IF pg_catalog.to_regclass('public.articles') IS NOT NULL THEN
    DROP INDEX IF EXISTS public.idx_articles_dedup_fingerprint;
    DROP INDEX IF EXISTS public.idx_articles_content_hash;
    ALTER TABLE public.articles
      DROP COLUMN IF EXISTS dedup_fingerprint,
      DROP COLUMN IF EXISTS content_hash;
  END IF;
END $$;
