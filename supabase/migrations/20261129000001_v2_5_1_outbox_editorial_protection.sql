-- ==============================================================================
-- FatosBR V2.5.1 — Hardening Editorial na Camada SQL do Notification Outbox
-- Versão: 20261129000001
--
-- Objetivo:
--   1. Impedir descarte cego por idade (`created_at <= cutoff`) diretamente no SQL
--      (`public.discard_obsolete_notification_outbox`), mesmo quando invocada
--      diretamente via RPC/SQL Editor com `p_ids IS NULL`.
--   2. Criar função determinística `public.is_outbox_item_editorial_protected(...)`
--      com leitura de fallback em `public.events` e política ESTRITA fail-closed:
--      - Metadados editoriais ausentes/ilegíveis -> PROTEGE (retorna TRUE).
--      - Itens <= max_age_hours -> PROTEGE (retorna TRUE).
--      - Alta relevância recente (<= 72h com score >= 85, EVENT_UPDATED ou
--        significantChangeReason) -> PROTEGE (retorna TRUE).
--      - Critério editorial crítico estendido (<= GREATEST(max_age_hours*2, 168)h
--        com score >= 95, STATUS_CONFIRMED, RELEVANCE_SURGE ou editorialProtected) -> PROTEGE.
--   3. Adicionar parâmetro explícito `p_ignore_editorial_protection BOOLEAN DEFAULT FALSE`
--      removendo sobrecarga antiga de 5 argumentos para evitar ambiguidade RPC.
--   4. Preservar 100% dos registros (nunca DELETE) e manter DCL restrito a service_role.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.is_outbox_item_editorial_protected(
  p_payload JSONB,
  p_event_type TEXT,
  p_event_id TEXT,
  p_created_at TIMESTAMPTZ,
  p_max_age_hours INTEGER DEFAULT 72,
  p_now TIMESTAMPTZ DEFAULT pg_catalog.clock_timestamp()
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_payload JSONB := p_payload;
  v_max_age_hours INTEGER := GREATEST(1, LEAST(COALESCE(p_max_age_hours, 72), 8760));
  v_now TIMESTAMPTZ := COALESCE(p_now, pg_catalog.clock_timestamp());
  v_ref_ts TIMESTAMPTZ := p_created_at;
  v_published_raw TEXT;
  v_rel_raw TEXT;
  v_relevance NUMERIC;
  v_reason TEXT;
  v_flag_raw TEXT;
  v_flag BOOLEAN := FALSE;
  v_age_hours DOUBLE PRECISION;
  v_ev_rel NUMERIC;
  v_ev_pub TIMESTAMPTZ;
  v_ev_created TIMESTAMPTZ;
  v_has_valid_payload BOOLEAN := FALSE;
BEGIN
  IF v_payload IS NOT NULL AND jsonb_typeof(v_payload) = 'object' THEN
    IF NULLIF(btrim(COALESCE(v_payload->>'title', '')), '') IS NOT NULL THEN
      v_has_valid_payload := TRUE;
    END IF;

    v_published_raw := NULLIF(btrim(COALESCE(v_payload->>'publishedAt', '')), '');
    IF v_published_raw IS NOT NULL THEN
      BEGIN
        v_ref_ts := v_published_raw::timestamptz;
      EXCEPTION WHEN OTHERS THEN
        v_ref_ts := p_created_at;
      END;
    END IF;

    v_rel_raw := NULLIF(btrim(COALESCE(v_payload->>'relevanceScore', '')), '');
    IF v_rel_raw IS NOT NULL THEN
      BEGIN
        v_relevance := v_rel_raw::numeric;
      EXCEPTION WHEN OTHERS THEN
        v_relevance := NULL;
      END;
    END IF;

    v_reason := NULLIF(btrim(COALESCE(v_payload->>'significantChangeReason', '')), '');
    v_flag_raw := lower(COALESCE(NULLIF(btrim(COALESCE(v_payload->>'editorialProtected', '')), ''), 'false'));
    v_flag := v_flag_raw IN ('true', 't', '1', 'yes');
  END IF;

  -- Fallback em public.events quando payload/relevância/data estiverem ausentes
  IF (NOT v_has_valid_payload OR v_relevance IS NULL)
     AND p_event_id IS NOT NULL
     AND btrim(p_event_id) <> ''
     AND pg_catalog.to_regclass('public.events') IS NOT NULL
  THEN
    BEGIN
      EXECUTE 'SELECT relevance_score::numeric, published_at, created_at FROM public.events WHERE id::text = $1 LIMIT 1'
        INTO v_ev_rel, v_ev_pub, v_ev_created
        USING btrim(p_event_id);

      IF v_ev_rel IS NOT NULL AND v_relevance IS NULL THEN
        v_relevance := v_ev_rel;
      END IF;
      IF v_published_raw IS NULL AND COALESCE(v_ev_pub, v_ev_created) IS NOT NULL THEN
        v_ref_ts := COALESCE(v_ev_pub, v_ev_created);
      END IF;
      IF NOT v_has_valid_payload AND (v_ev_rel IS NOT NULL OR COALESCE(v_ev_pub, v_ev_created) IS NOT NULL) THEN
        v_has_valid_payload := TRUE;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- Fail-closed: erro de leitura editorial protege contra descarte cego
      RETURN TRUE;
    END;
  END IF;

  -- Fail-closed: sem metadados mínimos de validação ou sem referência temporal, nunca descartar cegamente
  IF NOT v_has_valid_payload OR v_ref_ts IS NULL THEN
    RETURN TRUE;
  END IF;

  -- Fail-closed: se não há relevância nem sinal editorial explícito, não descartar por idade cega
  IF v_relevance IS NULL
     AND v_reason IS NULL
     AND COALESCE(p_event_type, '') <> 'EVENT_UPDATED'
     AND NOT v_flag
  THEN
    RETURN TRUE;
  END IF;

  v_age_hours := GREATEST(0.0, EXTRACT(EPOCH FROM (v_now - v_ref_ts)) / 3600.0);

  -- Item ainda dentro da janela configurada não é obsoleto
  IF v_age_hours <= v_max_age_hours THEN
    RETURN TRUE;
  END IF;

  -- Regra 1: Alta relevância / atualização editorial recente (<= 72h)
  IF v_age_hours <= 72.0 AND (
    (v_relevance IS NOT NULL AND v_relevance >= 85)
    OR COALESCE(p_event_type, '') = 'EVENT_UPDATED'
    OR v_reason IS NOT NULL
  ) THEN
    RETURN TRUE;
  END IF;

  -- Regra 2: Critério editorial crítico estendido (<= GREATEST(max_age_hours * 2, 168)h)
  IF v_age_hours <= GREATEST(v_max_age_hours * 2, 168)::double precision AND (
    (v_relevance IS NOT NULL AND v_relevance >= 95)
    OR v_reason IN ('STATUS_CONFIRMED', 'RELEVANCE_SURGE')
    OR v_flag
  ) THEN
    RETURN TRUE;
  END IF;

  RETURN FALSE;
END;
$$;

DROP FUNCTION IF EXISTS public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER);
DROP FUNCTION IF EXISTS public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER, BOOLEAN);

CREATE OR REPLACE FUNCTION public.discard_obsolete_notification_outbox(
  p_max_age_hours INTEGER DEFAULT 72,
  p_dry_run BOOLEAN DEFAULT TRUE,
  p_reason TEXT DEFAULT 'OBSOLETE_BACKLOG_EXPIRED',
  p_ids UUID[] DEFAULT NULL,
  p_limit INTEGER DEFAULT 500,
  p_ignore_editorial_protection BOOLEAN DEFAULT FALSE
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
  v_ignore_protection BOOLEAN := COALESCE(p_ignore_editorial_protection, FALSE);
  v_matched_count INTEGER := 0;
  v_preserved_count INTEGER := 0;
  v_sample_ids JSONB := '[]'::jsonb;
  v_oldest TIMESTAMPTZ;
  v_newest TIMESTAMPTZ;
  v_discarded_count INTEGER := 0;
BEGIN
  IF NOT v_ignore_protection THEN
    SELECT COUNT(*)::int
      INTO v_preserved_count
      FROM internal.notification_outbox o
     WHERE o.status IN ('PENDING', 'FAILED')
       AND (
         (p_ids IS NOT NULL AND o.id = ANY(p_ids))
         OR (p_ids IS NULL AND o.created_at <= v_cutoff)
       )
       AND public.is_outbox_item_editorial_protected(
             o.payload, o.event_type, o.event_id, o.created_at, v_age_hours, v_now
           );
  END IF;

  IF COALESCE(p_dry_run, TRUE) THEN
    WITH candidates AS (
      SELECT o.id, o.created_at
        FROM internal.notification_outbox o
       WHERE o.status IN ('PENDING', 'FAILED')
         AND (
           (p_ids IS NOT NULL AND o.id = ANY(p_ids))
           OR (p_ids IS NULL AND o.created_at <= v_cutoff)
         )
         AND (
           v_ignore_protection
           OR NOT public.is_outbox_item_editorial_protected(
             o.payload, o.event_type, o.event_id, o.created_at, v_age_hours, v_now
           )
         )
       ORDER BY o.created_at ASC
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
      'preserved_by_editorial_count', v_preserved_count,
      'ignore_editorial_protection', v_ignore_protection,
      'oldest_created_at', v_oldest,
      'newest_created_at', v_newest,
      'sample_ids', v_sample_ids
    );
  END IF;

  WITH candidates AS (
    SELECT o.id
      FROM internal.notification_outbox o
     WHERE o.status IN ('PENDING', 'FAILED')
       AND (
         (p_ids IS NOT NULL AND o.id = ANY(p_ids))
         OR (p_ids IS NULL AND o.created_at <= v_cutoff)
       )
       AND (
         v_ignore_protection
         OR NOT public.is_outbox_item_editorial_protected(
           o.payload, o.event_type, o.event_id, o.created_at, v_age_hours, v_now
         )
       )
     ORDER BY o.created_at ASC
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
             'cutoffAt', v_cutoff,
             'ignoreEditorialProtection', v_ignore_protection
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
    'preserved_by_editorial_count', v_preserved_count,
    'ignore_editorial_protection', v_ignore_protection,
    'oldest_created_at', v_oldest,
    'newest_created_at', v_newest,
    'sample_ids', v_sample_ids
  );
END;
$$;

-- DCL estrito (menor privilégio: exclusivo para service_role)
REVOKE ALL ON FUNCTION public.is_outbox_item_editorial_protected(JSONB, TEXT, TEXT, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER, BOOLEAN) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.is_outbox_item_editorial_protected(JSONB, TEXT, TEXT, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ) FROM anon;
    REVOKE ALL ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER, BOOLEAN) FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.is_outbox_item_editorial_protected(JSONB, TEXT, TEXT, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ) FROM authenticated;
    REVOKE ALL ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER, BOOLEAN) FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.is_outbox_item_editorial_protected(JSONB, TEXT, TEXT, TIMESTAMPTZ, INTEGER, TIMESTAMPTZ) TO service_role;
    GRANT EXECUTE ON FUNCTION public.discard_obsolete_notification_outbox(INTEGER, BOOLEAN, TEXT, UUID[], INTEGER, BOOLEAN) TO service_role;
  END IF;
END $$;
