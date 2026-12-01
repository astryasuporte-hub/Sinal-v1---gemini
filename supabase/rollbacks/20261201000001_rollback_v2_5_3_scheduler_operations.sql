-- ==============================================================================
-- ROLLBACK — FATOSBR V2.5.3 SCHEDULER OPERATIONS & OBSERVABILITY
-- ==============================================================================
-- Reverte exclusivamente os artefatos aditivos da V2.5.3 e restaura a função
-- public.get_briefing_ops_metrics() do baseline V2.5.2, sem apagar dados de
-- briefings, briefing_items, notifications, briefing_job_runs ou outbox.
-- ==============================================================================

DROP FUNCTION IF EXISTS public.get_briefing_scheduler_state();
DROP FUNCTION IF EXISTS public.set_briefing_scheduler_pause(BOOLEAN, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.update_briefing_scheduler_checkpoint(TEXT, TEXT, DATE, BOOLEAN, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.record_briefing_job_run_v2(TEXT, TEXT, TEXT, DATE, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, INTEGER, INTEGER, TEXT, BOOLEAN);

DROP INDEX IF EXISTS public.idx_briefings_type_local_date_status;

DO $$
BEGIN
  IF pg_catalog.to_regclass('internal.briefing_job_runs') IS NOT NULL THEN
    ALTER TABLE internal.briefing_job_runs
      DROP COLUMN IF EXISTS dry_run,
      DROP COLUMN IF EXISTS stopped_by_budget,
      DROP COLUMN IF EXISTS has_more,
      DROP COLUMN IF EXISTS next_cursor,
      DROP COLUMN IF EXISTS skipped_disabled,
      DROP COLUMN IF EXISTS missed_recovered,
      DROP COLUMN IF EXISTS trigger_source,
      DROP COLUMN IF EXISTS pause_blocked;
  END IF;
END $$;

DROP TABLE IF EXISTS internal.briefing_scheduler_state;

-- Restaura public.get_briefing_ops_metrics() exatamente no contrato V2.5.2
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
  v_avg_duration_ms NUMERIC := 0;
  v_last_run_at TIMESTAMPTZ := NULL;
  v_failed_briefings JSONB := '[]'::jsonb;
  v_failed_deliveries JSONB := '[]'::jsonb;
  v_inapp_morning INTEGER := 0;
  v_inapp_evening INTEGER := 0;
  v_email_morning INTEGER := 0;
  v_email_evening INTEGER := 0;
  v_weekend_subs INTEGER := 0;
  v_email_recipients INTEGER := 0;
  v_has_user_settings BOOLEAN := pg_catalog.to_regclass('public.user_settings') IS NOT NULL;
  v_has_user_prefs BOOLEAN := pg_catalog.to_regclass('public.user_preferences') IS NOT NULL;
BEGIN
  IF pg_catalog.to_regclass('internal.briefing_job_runs') IS NOT NULL THEN
    SELECT COALESCE(ROUND(AVG(duration_ms)::numeric, 2), 0), MAX(started_at)
      INTO v_avg_duration_ms, v_last_run_at
      FROM (
        SELECT duration_ms, started_at
          FROM internal.briefing_job_runs
         WHERE locked IS NOT TRUE
         ORDER BY started_at DESC
         LIMIT 30
      ) latest_runs;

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
  END IF;

  IF pg_catalog.to_regclass('public.briefings') IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(fb), '[]'::jsonb)
      INTO v_failed_briefings
      FROM (
        SELECT
          id,
          type,
          status,
          local_date::text AS "localDate",
          updated_at AS "updatedAt"
        FROM public.briefings
        WHERE UPPER(status) = 'FAILED'
           OR (UPPER(status) = 'GENERATING' AND updated_at < v_now - INTERVAL '15 minutes')
        ORDER BY updated_at DESC
        LIMIT 10
      ) fb;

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
      'last24hFailed', COUNT(*) FILTER (WHERE UPPER(status) = 'FAILED' AND COALESCE(created_at, scheduled_for) >= v_now - INTERVAL '24 hours')::int,
      'averageDurationMs', COALESCE(v_avg_duration_ms, 0),
      'lastRunAt', v_last_run_at,
      'recentFailedBriefings', v_failed_briefings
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

  IF v_has_user_prefs AND v_has_user_settings THEN
    SELECT
      COUNT(*) FILTER (WHERE COALESCE(us.email_morning_briefing, up.email_morning_briefing) IS DISTINCT FROM FALSE)::int,
      COUNT(*) FILTER (WHERE COALESCE(us.email_evening_briefing, up.email_evening_briefing) IS DISTINCT FROM FALSE)::int,
      COUNT(*) FILTER (WHERE COALESCE(us.weekend_edition, up.weekend_edition) IS TRUE)::int,
      COUNT(*) FILTER (WHERE COALESCE(NULLIF(btrim(us.briefing_email), ''), NULLIF(btrim(up.briefing_email), '')) IS NOT NULL
                         AND position('@' in COALESCE(NULLIF(btrim(us.briefing_email), ''), NULLIF(btrim(up.briefing_email), ''))) > 1)::int,
      COUNT(*) FILTER (WHERE COALESCE((us.notification_settings->>'dailyBriefings')::boolean, TRUE) IS TRUE
                          OR COALESCE(us.email_morning_briefing, up.email_morning_briefing) IS DISTINCT FROM FALSE)::int,
      COUNT(*) FILTER (WHERE COALESCE((us.notification_settings->>'dailyBriefings')::boolean, TRUE) IS TRUE
                          OR COALESCE(us.email_evening_briefing, up.email_evening_briefing) IS DISTINCT FROM FALSE)::int
    INTO v_email_morning, v_email_evening, v_weekend_subs, v_email_recipients, v_inapp_morning, v_inapp_evening
    FROM public.user_preferences up
    FULL OUTER JOIN public.user_settings us ON us.user_id = up.id;
  ELSIF v_has_user_prefs THEN
    SELECT
      COUNT(*) FILTER (WHERE email_morning_briefing IS DISTINCT FROM FALSE)::int,
      COUNT(*) FILTER (WHERE email_evening_briefing IS DISTINCT FROM FALSE)::int,
      COUNT(*) FILTER (WHERE weekend_edition IS TRUE)::int,
      COUNT(*) FILTER (WHERE briefing_email IS NOT NULL AND position('@' in briefing_email) > 1)::int,
      COUNT(*) FILTER (WHERE email_morning_briefing IS DISTINCT FROM FALSE)::int,
      COUNT(*) FILTER (WHERE email_evening_briefing IS DISTINCT FROM FALSE)::int
    INTO v_email_morning, v_email_evening, v_weekend_subs, v_email_recipients, v_inapp_morning, v_inapp_evening
    FROM public.user_preferences;
  END IF;

  v_schedules_stats := jsonb_build_object(
    'eligibleMorningUsers', COALESCE(v_email_morning, 0),
    'eligibleEveningUsers', COALESCE(v_email_evening, 0),
    'inAppMorningUsers', COALESCE(v_inapp_morning, 0),
    'inAppEveningUsers', COALESCE(v_inapp_evening, 0),
    'weekendSubscribers', COALESCE(v_weekend_subs, 0),
    'recipientsWithEmailCount', COALESCE(v_email_recipients, 0)
  );

  IF pg_catalog.to_regclass('internal.distributed_job_locks') IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'lockKey', lock_key,
      'expiresAt', expires_at,
      'heartbeatAt', heartbeat_at
    ) ORDER BY acquired_at DESC), '[]'::jsonb)
    INTO v_active_locks
    FROM internal.distributed_job_locks
    WHERE expires_at > v_now;
  END IF;

  IF pg_catalog.to_regclass('internal.briefing_email_deliveries') IS NOT NULL THEN
    SELECT COALESCE(jsonb_agg(fd), '[]'::jsonb)
      INTO v_failed_deliveries
      FROM (
        SELECT
          briefing_id AS "briefingId",
          edition_type AS "editionType",
          status,
          attempt_count AS "attemptCount",
          last_http_status AS "lastHttpStatus",
          left(COALESCE(last_error, ''), 180) AS "lastError",
          next_retry_at AS "nextRetryAt",
          updated_at AS "updatedAt"
        FROM internal.briefing_email_deliveries
        WHERE status IN ('FAILED', 'BOUNCED', 'COMPLAINED')
        ORDER BY updated_at DESC
        LIMIT 10
      ) fd;

    SELECT jsonb_build_object(
      'totalDeliveries', COUNT(*)::int,
      'accepted', COUNT(*) FILTER (WHERE status = 'ACCEPTED')::int,
      'delivered', COUNT(*) FILTER (WHERE status = 'DELIVERED')::int,
      'failed', COUNT(*) FILTER (WHERE status = 'FAILED')::int,
      'bounced', COUNT(*) FILTER (WHERE status IN ('BOUNCED', 'COMPLAINED'))::int,
      'retrying', COUNT(*) FILTER (WHERE status = 'FAILED' AND next_retry_at IS NOT NULL AND attempt_count < max_attempts)::int,
      'recentFailedDeliveries', v_failed_deliveries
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
