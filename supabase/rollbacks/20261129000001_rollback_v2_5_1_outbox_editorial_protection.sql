-- ==============================================================================
-- Rollback da migração 20261129000001_v2_5_1_outbox_editorial_protection.sql
--
-- Não destrutivo: preserva 100% dos registros em `internal.notification_outbox` e
-- `internal.outbox_job_runs`, restaurando a assinatura de 5 argumentos de
-- `public.discard_obsolete_notification_outbox` da V2.5.1 (20261128000001).
-- ==============================================================================

DROP FUNCTION IF EXISTS public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER, BOOLEAN);
DROP FUNCTION IF EXISTS public.is_outbox_item_editorial_protected(JSONB, TEXT, TEXT, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION public.discard_obsolete_notification_outbox(
  p_max_age_hours INTEGER DEFAULT 72,
  p_dry_run BOOLEAN DEFAULT TRUE,
  p_reason TEXT DEFAULT 'OBSOLETE_BACKLOG_EXPIRED',
  p_ids UUID[] DEFAULT NULL,
  p_limit INTEGER DEFAULT 500
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_age_hours INTEGER := GREATEST(1, LEAST(COALESCE(p_max_age_hours, 72), 8760));
  v_cutoff TIMESTAMPTZ := v_now - (v_age_hours || ' hours')::interval;
  v_limit INTEGER := GREATEST(1, LEAST(COALESCE(p_limit, 500), 2000));
  v_reason TEXT := left(COALESCE(NULLIF(btrim(p_reason), ''), 'OBSOLETE_BACKLOG_EXPIRED'), 250);
  v_matched_count INTEGER := 0;
  v_sample_ids JSONB := '[]'::jsonb;
  v_oldest TIMESTAMPTZ;
  v_newest TIMESTAMPTZ;
  v_discarded_count INTEGER := 0;
BEGIN
  IF COALESCE(p_dry_run, TRUE) THEN
    WITH candidates AS (
      SELECT id, created_at
        FROM internal.notification_outbox
       WHERE status IN ('PENDING', 'FAILED')
         AND (
           (p_ids IS NOT NULL AND id = ANY(p_ids))
           OR (p_ids IS NULL AND created_at <= v_cutoff)
         )
       ORDER BY created_at ASC
       LIMIT v_limit
    )
    SELECT
      COUNT(*)::int,
      COALESCE(jsonb_agg(id), '[]'::jsonb),
      MIN(created_at),
      MAX(created_at)
      INTO v_matched_count, v_sample_ids, v_oldest, v_newest
      FROM candidates;

    RETURN jsonb_build_object(
      'dry_run', true,
      'max_age_hours', v_age_hours,
      'cutoff_at', v_cutoff,
      'matched_count', v_matched_count,
      'discarded_count', 0,
      'oldest_created_at', v_oldest,
      'newest_created_at', v_newest,
      'sample_ids', v_sample_ids
    );
  END IF;

  WITH candidates AS (
    SELECT id
      FROM internal.notification_outbox
     WHERE status IN ('PENDING', 'FAILED')
       AND (
         (p_ids IS NOT NULL AND id = ANY(p_ids))
         OR (p_ids IS NULL AND created_at <= v_cutoff)
       )
     ORDER BY created_at ASC
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  ),
  updated AS (
    UPDATE internal.notification_outbox o
       SET status = 'DISCARDED',
           discarded_at = v_now,
           discard_reason = v_reason,
           processed_at = v_now,
           locked_until = NULL,
           execution_meta = COALESCE(o.execution_meta, '{}'::jsonb) || jsonb_build_object(
             'archivedVia', 'discard_obsolete_notification_outbox',
             'maxAgeHours', v_age_hours,
             'cutoffAt', v_cutoff
           ),
           updated_at = v_now
      FROM candidates
     WHERE o.id = candidates.id
    RETURNING o.id, o.created_at
  )
  SELECT
    COUNT(*)::int,
    COALESCE(jsonb_agg(id), '[]'::jsonb),
    MIN(created_at),
    MAX(created_at)
    INTO v_discarded_count, v_sample_ids, v_oldest, v_newest
    FROM updated;

  RETURN jsonb_build_object(
    'dry_run', false,
    'max_age_hours', v_age_hours,
    'cutoff_at', v_cutoff,
    'matched_count', v_discarded_count,
    'discarded_count', v_discarded_count,
    'oldest_created_at', v_oldest,
    'newest_created_at', v_newest,
    'sample_ids', v_sample_ids
  );
END;
$$;

REVOKE ALL ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER) TO service_role;
  END IF;
END $$;
