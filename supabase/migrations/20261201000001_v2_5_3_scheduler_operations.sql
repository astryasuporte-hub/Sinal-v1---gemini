-- ==============================================================================
-- FATOSBR V2.5.3 — SCHEDULER OPERATIONS, CHECKPOINTING, PAUSE & OBSERVABILITY
-- ==============================================================================
-- Objetivos estritamente aditivos, idempotentes e seguros:
-- 1. Persistir estado operacional do agendador em `internal.briefing_scheduler_state`
--    (pausa emergencial auditável, cursor/checkpoint de fila justa, saúde do último ciclo).
-- 2. Estender `internal.briefing_job_runs` com telemetria operacional de lotes
--    (dry_run, stopped_by_budget, has_more, next_cursor, skipped_disabled, missed_recovered,
--     trigger_source, pause_blocked).
-- 3. Criar índice composto em `public.briefings (type, local_date DESC, status)` para
--    consultas rápidas de recuperação de edições perdidas e cálculo de atraso máximo.
-- 4. Prover RPCs `SECURITY INVOKER` + `SET search_path = pg_catalog, pg_temp` restritas a `service_role`.
-- 5. Evoluir `public.get_briefing_ops_metrics()` mantendo 100% de retrocompatibilidade V2.5.2.
-- ==============================================================================

CREATE SCHEMA IF NOT EXISTS internal;

-- 1. Tabela de estado e checkpoint do agendador (singleton 'default')
CREATE TABLE IF NOT EXISTS internal.briefing_scheduler_state (
  state_key TEXT PRIMARY KEY DEFAULT 'default',
  paused BOOLEAN NOT NULL DEFAULT FALSE,
  pause_reason TEXT,
  paused_at TIMESTAMPTZ,
  paused_by TEXT,
  cursor_user_id TEXT,
  cursor_edition_type TEXT,
  cursor_local_date DATE,
  cursor_updated_at TIMESTAMPTZ,
  last_auto_run_id TEXT,
  last_auto_run_at TIMESTAMPTZ,
  last_auto_status TEXT CHECK (last_auto_status IS NULL OR last_auto_status IN ('OK', 'PARTIAL', 'FAILED', 'PAUSED', 'LOCKED', 'DRY_RUN')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO internal.briefing_scheduler_state (state_key)
VALUES ('default')
ON CONFLICT (state_key) DO NOTHING;

ALTER TABLE internal.briefing_scheduler_state ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    DROP POLICY IF EXISTS "briefing_scheduler_state_service_role" ON internal.briefing_scheduler_state;
    CREATE POLICY "briefing_scheduler_state_service_role" ON internal.briefing_scheduler_state
      FOR ALL TO service_role
      USING (true)
      WITH CHECK (true);
  END IF;
END $$;

-- 2. Colunas aditivas em internal.briefing_job_runs e índice em public.briefings
DO $$
BEGIN
  IF pg_catalog.to_regclass('internal.briefing_job_runs') IS NOT NULL THEN
    ALTER TABLE internal.briefing_job_runs
      ADD COLUMN IF NOT EXISTS dry_run BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS stopped_by_budget BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS has_more BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS next_cursor TEXT,
      ADD COLUMN IF NOT EXISTS skipped_disabled INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS missed_recovered INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS trigger_source TEXT,
      ADD COLUMN IF NOT EXISTS pause_blocked BOOLEAN NOT NULL DEFAULT FALSE;
  END IF;

  IF pg_catalog.to_regclass('public.briefings') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_briefings_type_local_date_status
      ON public.briefings (type, local_date DESC, status);
  END IF;
END $$;

-- 3. RPC: Ler estado atual do agendador
CREATE OR REPLACE FUNCTION public.get_briefing_scheduler_state()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_row internal.briefing_scheduler_state%ROWTYPE;
BEGIN
  INSERT INTO internal.briefing_scheduler_state (state_key)
  VALUES ('default')
  ON CONFLICT (state_key) DO NOTHING;

  SELECT *
    INTO v_row
    FROM internal.briefing_scheduler_state
   WHERE state_key = 'default';

  RETURN jsonb_build_object(
    'paused', COALESCE(v_row.paused, FALSE),
    'pauseReason', v_row.pause_reason,
    'pausedAt', v_row.paused_at,
    'pausedBy', v_row.paused_by,
    'cursorUserId', v_row.cursor_user_id,
    'cursorEditionType', v_row.cursor_edition_type,
    'cursorLocalDate', v_row.cursor_local_date::text,
    'cursorUpdatedAt', v_row.cursor_updated_at,
    'lastAutoRunId', v_row.last_auto_run_id,
    'lastAutoRunAt', v_row.last_auto_run_at,
    'lastAutoStatus', v_row.last_auto_status,
    'consecutiveFailures', COALESCE(v_row.consecutive_failures, 0),
    'updatedAt', v_row.updated_at
  );
END;
$$;

-- 4. RPC: Pausar ou retomar agendador emergencialmente (auditável, sem PII)
CREATE OR REPLACE FUNCTION public.set_briefing_scheduler_pause(
  p_paused BOOLEAN,
  p_reason TEXT DEFAULT NULL,
  p_actor TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_clean_reason TEXT := NULLIF(left(btrim(COALESCE(p_reason, '')), 240), '');
  v_clean_actor TEXT := NULLIF(left(btrim(COALESCE(p_actor, '')), 80), '');
  v_row internal.briefing_scheduler_state%ROWTYPE;
BEGIN
  INSERT INTO internal.briefing_scheduler_state (state_key)
  VALUES ('default')
  ON CONFLICT (state_key) DO NOTHING;

  UPDATE internal.briefing_scheduler_state
     SET paused = COALESCE(p_paused, FALSE),
         pause_reason = CASE WHEN COALESCE(p_paused, FALSE) THEN COALESCE(v_clean_reason, 'Pausa operacional administrativa') ELSE NULL END,
         paused_at = CASE WHEN COALESCE(p_paused, FALSE) THEN v_now ELSE NULL END,
         paused_by = CASE WHEN COALESCE(p_paused, FALSE) THEN v_clean_actor ELSE NULL END,
         last_auto_status = CASE WHEN COALESCE(p_paused, FALSE) THEN 'PAUSED' ELSE CASE WHEN last_auto_status = 'PAUSED' THEN NULL ELSE last_auto_status END END,
         updated_at = v_now
   WHERE state_key = 'default'
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'paused', v_row.paused,
    'pauseReason', v_row.pause_reason,
    'pausedAt', v_row.paused_at,
    'pausedBy', v_row.paused_by,
    'updatedAt', v_row.updated_at
  );
END;
$$;

-- 5. RPC: Atualizar checkpoint / cursor de fila justa e telemetria de última execução automática
CREATE OR REPLACE FUNCTION public.update_briefing_scheduler_checkpoint(
  p_cursor_user_id TEXT DEFAULT NULL,
  p_cursor_edition_type TEXT DEFAULT NULL,
  p_cursor_local_date DATE DEFAULT NULL,
  p_clear_cursor BOOLEAN DEFAULT FALSE,
  p_last_auto_run_id TEXT DEFAULT NULL,
  p_last_auto_status TEXT DEFAULT NULL,
  p_consecutive_failures INTEGER DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_row internal.briefing_scheduler_state%ROWTYPE;
BEGIN
  INSERT INTO internal.briefing_scheduler_state (state_key)
  VALUES ('default')
  ON CONFLICT (state_key) DO NOTHING;

  UPDATE internal.briefing_scheduler_state
     SET cursor_user_id = CASE
           WHEN COALESCE(p_clear_cursor, FALSE) THEN NULL
           WHEN p_cursor_user_id IS NOT NULL THEN NULLIF(btrim(p_cursor_user_id), '')
           ELSE cursor_user_id
         END,
         cursor_edition_type = CASE
           WHEN COALESCE(p_clear_cursor, FALSE) THEN NULL
           WHEN p_cursor_edition_type IS NOT NULL THEN p_cursor_edition_type
           ELSE cursor_edition_type
         END,
         cursor_local_date = CASE
           WHEN COALESCE(p_clear_cursor, FALSE) THEN NULL
           WHEN p_cursor_local_date IS NOT NULL THEN p_cursor_local_date
           ELSE cursor_local_date
         END,
         cursor_updated_at = CASE
           WHEN COALESCE(p_clear_cursor, FALSE) THEN NULL
           WHEN p_cursor_user_id IS NOT NULL THEN v_now
           ELSE cursor_updated_at
         END,
         last_auto_run_id = COALESCE(NULLIF(btrim(COALESCE(p_last_auto_run_id, '')), ''), last_auto_run_id),
         last_auto_run_at = CASE
           WHEN p_last_auto_run_id IS NOT NULL OR p_last_auto_status IS NOT NULL THEN v_now
           ELSE last_auto_run_at
         END,
         last_auto_status = COALESCE(p_last_auto_status, last_auto_status),
         consecutive_failures = COALESCE(p_consecutive_failures, consecutive_failures),
         updated_at = v_now
   WHERE state_key = 'default'
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'cursorUserId', v_row.cursor_user_id,
    'cursorEditionType', v_row.cursor_edition_type,
    'cursorLocalDate', v_row.cursor_local_date::text,
    'lastAutoRunId', v_row.last_auto_run_id,
    'lastAutoRunAt', v_row.last_auto_run_at,
    'lastAutoStatus', v_row.last_auto_status,
    'consecutiveFailures', v_row.consecutive_failures
  );
END;
$$;

-- 6. RPC: Registrar execução enriquecida V2.5.3 (preserva public.record_briefing_job_run existente intacto)
CREATE OR REPLACE FUNCTION public.record_briefing_job_run_v2(
  p_run_id TEXT,
  p_mode TEXT,
  p_edition_type TEXT,
  p_local_date DATE,
  p_started_at TIMESTAMPTZ,
  p_finished_at TIMESTAMPTZ,
  p_duration_ms INTEGER,
  p_eligible_users INTEGER,
  p_ready_count INTEGER,
  p_sent_count INTEGER,
  p_skipped_duplicates INTEGER,
  p_skipped_no_events INTEGER,
  p_failed_count INTEGER,
  p_locked BOOLEAN,
  p_send_email BOOLEAN,
  p_respect_schedule BOOLEAN,
  p_error_message TEXT DEFAULT NULL,
  p_dry_run BOOLEAN DEFAULT FALSE,
  p_stopped_by_budget BOOLEAN DEFAULT FALSE,
  p_has_more BOOLEAN DEFAULT FALSE,
  p_next_cursor TEXT DEFAULT NULL,
  p_skipped_disabled INTEGER DEFAULT 0,
  p_missed_recovered INTEGER DEFAULT 0,
  p_trigger_source TEXT DEFAULT NULL,
  p_pause_blocked BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO internal.briefing_job_runs (
    run_id, mode, edition_type, local_date, started_at, finished_at, duration_ms,
    eligible_users, ready_count, sent_count, skipped_duplicates, skipped_no_events,
    failed_count, locked, send_email, respect_schedule, error_message,
    dry_run, stopped_by_budget, has_more, next_cursor, skipped_disabled,
    missed_recovered, trigger_source, pause_blocked
  )
  VALUES (
    p_run_id, p_mode, p_edition_type, p_local_date, p_started_at, p_finished_at, COALESCE(p_duration_ms, 0),
    COALESCE(p_eligible_users, 0), COALESCE(p_ready_count, 0), COALESCE(p_sent_count, 0),
    COALESCE(p_skipped_duplicates, 0), COALESCE(p_skipped_no_events, 0), COALESCE(p_failed_count, 0),
    COALESCE(p_locked, FALSE), COALESCE(p_send_email, FALSE), COALESCE(p_respect_schedule, FALSE),
    p_error_message,
    COALESCE(p_dry_run, FALSE), COALESCE(p_stopped_by_budget, FALSE), COALESCE(p_has_more, FALSE),
    p_next_cursor, COALESCE(p_skipped_disabled, 0), COALESCE(p_missed_recovered, 0),
    p_trigger_source, COALESCE(p_pause_blocked, FALSE)
  )
  ON CONFLICT (run_id) DO NOTHING;

  RETURN jsonb_build_object('recorded', true, 'run_id', p_run_id);
END;
$$;

-- 7. Evolução retrocompatível de public.get_briefing_ops_metrics()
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
  v_scheduler_state JSONB := '{}'::jsonb;
  v_avg_duration_ms NUMERIC := 0;
  v_last_run_at TIMESTAMPTZ := NULL;
  v_interrupted_24h INTEGER := 0;
  v_skipped_disabled_24h INTEGER := 0;
  v_missed_recovered_24h INTEGER := 0;
  v_oldest_overdue_hours NUMERIC := 0;
  v_retryable_deliveries INTEGER := 0;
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
  IF pg_catalog.to_regclass('internal.briefing_scheduler_state') IS NOT NULL THEN
    SELECT jsonb_build_object(
      'paused', COALESCE(paused, FALSE),
      'pauseReason', pause_reason,
      'pausedAt', paused_at,
      'pausedBy', paused_by,
      'hasPendingCursor', cursor_user_id IS NOT NULL,
      'cursorUserId', cursor_user_id,
      'cursorEditionType', cursor_edition_type,
      'cursorLocalDate', cursor_local_date::text,
      'cursorUpdatedAt', cursor_updated_at,
      'lastAutoRunId', last_auto_run_id,
      'lastAutoRunAt', last_auto_run_at,
      'lastAutoStatus', last_auto_status,
      'consecutiveFailures', COALESCE(consecutive_failures, 0),
      'updatedAt', updated_at
    )
    INTO v_scheduler_state
    FROM internal.briefing_scheduler_state
    WHERE state_key = 'default';
  END IF;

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

    SELECT
      COUNT(*) FILTER (WHERE COALESCE(stopped_by_budget, FALSE) IS TRUE AND started_at >= v_now - INTERVAL '24 hours')::int,
      COALESCE(SUM(COALESCE(skipped_disabled, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int,
      COALESCE(SUM(COALESCE(missed_recovered, 0)) FILTER (WHERE started_at >= v_now - INTERVAL '24 hours'), 0)::int
      INTO v_interrupted_24h, v_skipped_disabled_24h, v_missed_recovered_24h
      FROM internal.briefing_job_runs;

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
          COALESCE(skipped_disabled, 0) AS "skippedDisabled",
          COALESCE(missed_recovered, 0) AS "missedRecovered",
          failed_count AS "failed",
          locked,
          send_email AS "sendEmail",
          respect_schedule AS "respectScheduleWindow",
          COALESCE(dry_run, FALSE) AS "dryRun",
          COALESCE(stopped_by_budget, FALSE) AS "stoppedByTimeBudget",
          COALESCE(has_more, FALSE) AS "hasMore",
          trigger_source AS "triggerSource",
          COALESCE(pause_blocked, FALSE) AS "pauseBlocked",
          error_message AS "error"
        FROM internal.briefing_job_runs
        ORDER BY started_at DESC
        LIMIT 30
      ) r;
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

    SELECT
      COUNT(*) FILTER (WHERE status = 'FAILED' AND next_retry_at IS NOT NULL AND attempt_count < max_attempts)::int
      INTO v_retryable_deliveries
      FROM internal.briefing_email_deliveries;

    SELECT jsonb_build_object(
      'totalDeliveries', COUNT(*)::int,
      'accepted', COUNT(*) FILTER (WHERE status = 'ACCEPTED')::int,
      'delivered', COUNT(*) FILTER (WHERE status = 'DELIVERED')::int,
      'failed', COUNT(*) FILTER (WHERE status = 'FAILED')::int,
      'bounced', COUNT(*) FILTER (WHERE status IN ('BOUNCED', 'COMPLAINED'))::int,
      'retrying', COALESCE(v_retryable_deliveries, 0),
      'recentFailedDeliveries', v_failed_deliveries
    )
    INTO v_resend_stats
    FROM internal.briefing_email_deliveries;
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

    SELECT COALESCE(
      ROUND(MAX(EXTRACT(EPOCH FROM (v_now - COALESCE(scheduled_for, created_at, updated_at))) / 3600.0)::numeric, 1),
      0
    )
    INTO v_oldest_overdue_hours
    FROM public.briefings
    WHERE COALESCE(created_at, scheduled_for) >= v_now - INTERVAL '7 days'
      AND (
        UPPER(status) IN ('PENDING', 'FAILED')
        OR (UPPER(status) = 'GENERATING' AND updated_at < v_now - INTERVAL '15 minutes')
      )
      AND COALESCE(scheduled_for, created_at, updated_at) < v_now;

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
      'interruptedRuns24h', COALESCE(v_interrupted_24h, 0),
      'skippedDisabled24h', COALESCE(v_skipped_disabled_24h, 0),
      'missedRecovered24h', COALESCE(v_missed_recovered_24h, 0),
      'oldestOverdueAgeHours', GREATEST(COALESCE(v_oldest_overdue_hours, 0), 0),
      'retryableDeliveriesCount', COALESCE(v_retryable_deliveries, 0),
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
    'schedulerState', v_scheduler_state,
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

-- 8. DCL Estrito (Menor Privilégio — exclusivo para service_role)
REVOKE ALL ON FUNCTION public.get_briefing_scheduler_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.set_briefing_scheduler_pause(BOOLEAN, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_briefing_scheduler_checkpoint(TEXT, TEXT, DATE, BOOLEAN, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.record_briefing_job_run_v2(TEXT, TEXT, TEXT, DATE, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, INTEGER, INTEGER, TEXT, BOOLEAN) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_briefing_ops_metrics() FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.get_briefing_scheduler_state() FROM anon;
    REVOKE ALL ON FUNCTION public.set_briefing_scheduler_pause(BOOLEAN, TEXT, TEXT) FROM anon;
    REVOKE ALL ON FUNCTION public.update_briefing_scheduler_checkpoint(TEXT, TEXT, DATE, BOOLEAN, TEXT, TEXT, INTEGER) FROM anon;
    REVOKE ALL ON FUNCTION public.record_briefing_job_run_v2(TEXT, TEXT, TEXT, DATE, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, INTEGER, INTEGER, TEXT, BOOLEAN) FROM anon;
    REVOKE ALL ON FUNCTION public.get_briefing_ops_metrics() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.get_briefing_scheduler_state() FROM authenticated;
    REVOKE ALL ON FUNCTION public.set_briefing_scheduler_pause(BOOLEAN, TEXT, TEXT) FROM authenticated;
    REVOKE ALL ON FUNCTION public.update_briefing_scheduler_checkpoint(TEXT, TEXT, DATE, BOOLEAN, TEXT, TEXT, INTEGER) FROM authenticated;
    REVOKE ALL ON FUNCTION public.record_briefing_job_run_v2(TEXT, TEXT, TEXT, DATE, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, INTEGER, INTEGER, TEXT, BOOLEAN) FROM authenticated;
    REVOKE ALL ON FUNCTION public.get_briefing_ops_metrics() FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT USAGE ON SCHEMA internal TO service_role;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE internal.briefing_scheduler_state TO service_role;
    GRANT EXECUTE ON FUNCTION public.get_briefing_scheduler_state() TO service_role;
    GRANT EXECUTE ON FUNCTION public.set_briefing_scheduler_pause(BOOLEAN, TEXT, TEXT) TO service_role;
    GRANT EXECUTE ON FUNCTION public.update_briefing_scheduler_checkpoint(TEXT, TEXT, DATE, BOOLEAN, TEXT, TEXT, INTEGER) TO service_role;
    GRANT EXECUTE ON FUNCTION public.record_briefing_job_run_v2(TEXT, TEXT, TEXT, DATE, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, INTEGER, INTEGER, TEXT, BOOLEAN) TO service_role;
    GRANT EXECUTE ON FUNCTION public.get_briefing_ops_metrics() TO service_role;
  END IF;
END $$;
