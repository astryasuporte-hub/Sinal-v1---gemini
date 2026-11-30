-- ==============================================================================
-- ROLLBACK — FATOSBR V2.5.2 BRIEFING ENGINE HARDENING
-- ==============================================================================
-- Reverte apenas os índices adicionais da V2.5.2 e restaura exatamente a função
-- public.get_briefing_ops_metrics() do baseline V2.5.1, sem apagar dados.
-- ==============================================================================

DROP INDEX IF EXISTS public.idx_briefing_items_briefing_position;
DROP INDEX IF EXISTS public.idx_briefings_status_updated;
DROP INDEX IF EXISTS internal.idx_briefing_job_runs_started_at;

DO $$
BEGIN
  IF pg_catalog.to_regclass('internal.briefing_job_runs') IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM internal.briefing_job_runs WHERE edition_type = 'AUTO') THEN
    ALTER TABLE internal.briefing_job_runs
      DROP CONSTRAINT IF EXISTS briefing_job_runs_edition_type_check;
    ALTER TABLE internal.briefing_job_runs
      ADD CONSTRAINT briefing_job_runs_edition_type_check
      CHECK (edition_type IN ('MORNING', 'EVENING'));
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_briefing_ops_metrics()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_briefings_stats JSONB := '{}'::jsonb;
  v_notifications_stats JSONB := '{}'::jsonb;
  v_schedules_stats JSONB := '{}'::jsonb;
  v_resend_stats JSONB := '{}'::jsonb;
  v_outbox_stats JSONB := '{}'::jsonb;
  v_active_locks JSONB := '[]'::jsonb;
  v_recent_runs JSONB := '[]'::jsonb;
BEGIN
  IF pg_catalog.to_regclass('public.briefings') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'total', COUNT(*)::int,
      'pending', COUNT(*) FILTER (WHERE UPPER(status) = 'PENDING')::int,
      'generating', COUNT(*) FILTER (WHERE UPPER(status) = 'GENERATING')::int,
      'ready', COUNT(*) FILTER (WHERE UPPER(status) = 'READY')::int,
      'sent', COUNT(*) FILTER (WHERE UPPER(status) = 'SENT')::int,
      'failed', COUNT(*) FILTER (WHERE UPPER(status) = 'FAILED')::int,
      'canceled', COUNT(*) FILTER (WHERE UPPER(status) = 'CANCELED')::int,
      'morning', COUNT(*) FILTER (WHERE UPPER(type) = 'MORNING')::int,
      'evening', COUNT(*) FILTER (WHERE UPPER(type) = 'EVENING')::int,
      'last24hTotal', COUNT(*) FILTER (WHERE COALESCE(created_at, scheduled_for) >= v_now - INTERVAL '24 hours')::int,
      'last24hFailed', COUNT(*) FILTER (WHERE UPPER(status) = 'FAILED' AND COALESCE(created_at, scheduled_for) >= v_now - INTERVAL '24 hours')::int
    )
    INTO v_briefings_stats
    FROM public.briefings;
  END IF;

  IF pg_catalog.to_regclass('public.notifications') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'totalProcessed', COUNT(*)::int,
      'unreadTotal', COUNT(*) FILTER (WHERE read = FALSE)::int,
      'briefingReadyCount', COUNT(*) FILTER (WHERE type = 'BRIEFING_READY')::int,
      'highRelevanceCount', COUNT(*) FILTER (WHERE type = 'NEWS_HIGH_RELEVANCE')::int
    )
    INTO v_notifications_stats
    FROM public.notifications;
  END IF;

  IF pg_catalog.to_regclass('public.user_preferences') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'eligibleMorningUsers', COUNT(*) FILTER (WHERE email_morning_briefing IS DISTINCT FROM FALSE)::int,
      'eligibleEveningUsers', COUNT(*) FILTER (WHERE email_evening_briefing IS DISTINCT FROM FALSE)::int,
      'weekendSubscribers', COUNT(*) FILTER (WHERE weekend_edition IS TRUE)::int,
      'recipientsWithEmailCount', COUNT(*) FILTER (WHERE briefing_email IS NOT NULL AND position('@' in briefing_email) > 1)::int
    )
    INTO v_schedules_stats
    FROM public.user_preferences;
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'lockKey', lock_key,
    'expiresAt', expires_at,
    'heartbeatAt', heartbeat_at
  ) ORDER BY acquired_at DESC), '[]'::jsonb)
  INTO v_active_locks
  FROM internal.distributed_job_locks
  WHERE expires_at > v_now;

  SELECT COALESCE(jsonb_agg(r), '[]'::jsonb)
  INTO v_recent_runs
  FROM (
    SELECT
      run_id AS "runId",
      mode,
      edition_type AS "type",
      local_date::text AS "localDate",
      started_at AS "startedAt",
      finished_at AS "finishedAt",
      duration_ms AS "durationMs",
      eligible_users AS "eligibleUsers",
      ready_count AS "ready",
      sent_count AS "sent",
      skipped_duplicates AS "skippedDuplicates",
      skipped_no_events AS "skippedNoEvents",
      failed_count AS "failed",
      locked,
      send_email AS "sendEmail",
      respect_schedule AS "respectScheduleWindow",
      error_message AS "error"
    FROM internal.briefing_job_runs
    ORDER BY started_at DESC
    LIMIT 30
  ) r;

  IF pg_catalog.to_regclass('internal.briefing_email_deliveries') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'totalDeliveries', COUNT(*)::int,
      'accepted', COUNT(*) FILTER (WHERE status = 'ACCEPTED')::int,
      'delivered', COUNT(*) FILTER (WHERE status = 'DELIVERED')::int,
      'failed', COUNT(*) FILTER (WHERE status = 'FAILED')::int,
      'bounced', COUNT(*) FILTER (WHERE status IN ('BOUNCED', 'COMPLAINED'))::int,
      'retrying', COUNT(*) FILTER (WHERE status = 'FAILED' AND next_retry_at IS NOT NULL AND attempt_count < max_attempts)::int
    )
    INTO v_resend_stats
    FROM internal.briefing_email_deliveries;
  END IF;

  IF pg_catalog.to_regclass('internal.notification_outbox') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'pending', COUNT(*) FILTER (WHERE status = 'PENDING')::int,
      'processing', COUNT(*) FILTER (WHERE status = 'PROCESSING')::int,
      'failed', COUNT(*) FILTER (WHERE status = 'FAILED')::int,
      'deadLetter', COUNT(*) FILTER (WHERE status = 'DEAD_LETTER')::int,
      'completed', COUNT(*) FILTER (WHERE status = 'COMPLETED')::int,
      'discarded', COUNT(*) FILTER (WHERE status = 'DISCARDED')::int
    )
    INTO v_outbox_stats
    FROM internal.notification_outbox;
  END IF;

  RETURN jsonb_build_object(
    'briefingsSummary', v_briefings_stats,
    'notificationsSummary', v_notifications_stats,
    'schedulesSummary', v_schedules_stats,
    'resendSummary', v_resend_stats,
    'outboxSummary', v_outbox_stats,
    'activeLocks', v_active_locks,
    'recentRunLogs', v_recent_runs
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_briefing_ops_metrics() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.get_briefing_ops_metrics() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.get_briefing_ops_metrics() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.get_briefing_ops_metrics() TO service_role;
  END IF;
END $$;
