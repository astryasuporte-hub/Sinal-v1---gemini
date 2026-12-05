-- ==============================================================================
-- FATOSBR V2.7 — FEED INTELLIGENCE, READING CONTINUITY & OBSERVABILITY
-- ==============================================================================
-- Garantias:
-- 1. 100% aditiva e idempotente. Preserva integralmente tabelas, UUIDs e RLS existentes.
-- 2. Cria persistência multiusuário isolada para continuidade de leitura (user_viewed_events)
--    e ocultação de eventos (user_hidden_events) com RLS estrita (auth.uid() = user_id).
-- 3. Adiciona índices compostos para keyset pagination, material updates e facets de exploração.
-- 4. Cria telemetria agregada sem PII em internal.feed_request_telemetry (acesso exclusivo service_role).
-- ==============================================================================

CREATE SCHEMA IF NOT EXISTS internal;

-- 1. Persistência de leitura por usuário (Reading Continuity - Missão 06)
CREATE TABLE IF NOT EXISTS public.user_viewed_events (
  user_id UUID NOT NULL,
  event_id UUID NOT NULL,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_event_updated_at TIMESTAMPTZ,
  view_count INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, event_id)
);

DO $$
BEGIN
  IF to_regclass('public.events') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_viewed_events'::regclass
      AND conname = 'fk_user_viewed_events_event'
  ) THEN
    ALTER TABLE public.user_viewed_events
      ADD CONSTRAINT fk_user_viewed_events_event
      FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_viewed_events_user_viewed_at
  ON public.user_viewed_events (user_id, viewed_at DESC);

ALTER TABLE public.user_viewed_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.user_viewed_events FROM PUBLIC';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE 'REVOKE ALL ON TABLE public.user_viewed_events FROM anon';
    END IF;
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_viewed_events TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_viewed_events TO service_role';
  END IF;
END $$;

DROP POLICY IF EXISTS "v2_7_user_viewed_events_select_own" ON public.user_viewed_events;
CREATE POLICY "v2_7_user_viewed_events_select_own" ON public.user_viewed_events
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_viewed_events_insert_own" ON public.user_viewed_events;
CREATE POLICY "v2_7_user_viewed_events_insert_own" ON public.user_viewed_events
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_viewed_events_update_own" ON public.user_viewed_events;
CREATE POLICY "v2_7_user_viewed_events_update_own" ON public.user_viewed_events
  FOR UPDATE TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_viewed_events_delete_own" ON public.user_viewed_events;
CREATE POLICY "v2_7_user_viewed_events_delete_own" ON public.user_viewed_events
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_viewed_events_service_role" ON public.user_viewed_events;
CREATE POLICY "v2_7_user_viewed_events_service_role" ON public.user_viewed_events
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 2. Persistência de eventos ocultados por usuário (Missão 06 / 08)
CREATE TABLE IF NOT EXISTS public.user_hidden_events (
  user_id UUID NOT NULL,
  event_id UUID NOT NULL,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, event_id)
);

DO $$
BEGIN
  IF to_regclass('public.events') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.user_hidden_events'::regclass
      AND conname = 'fk_user_hidden_events_event'
  ) THEN
    ALTER TABLE public.user_hidden_events
      ADD CONSTRAINT fk_user_hidden_events_event
      FOREIGN KEY (event_id) REFERENCES public.events(id) ON DELETE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_user_hidden_events_user_created
  ON public.user_hidden_events (user_id, created_at DESC);

ALTER TABLE public.user_hidden_events ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.user_hidden_events FROM PUBLIC';
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE 'REVOKE ALL ON TABLE public.user_hidden_events FROM anon';
    END IF;
    EXECUTE 'GRANT SELECT, INSERT, DELETE ON TABLE public.user_hidden_events TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.user_hidden_events TO service_role';
  END IF;
END $$;

DROP POLICY IF EXISTS "v2_7_user_hidden_events_select_own" ON public.user_hidden_events;
CREATE POLICY "v2_7_user_hidden_events_select_own" ON public.user_hidden_events
  FOR SELECT TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_hidden_events_insert_own" ON public.user_hidden_events;
CREATE POLICY "v2_7_user_hidden_events_insert_own" ON public.user_hidden_events
  FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_hidden_events_delete_own" ON public.user_hidden_events;
CREATE POLICY "v2_7_user_hidden_events_delete_own" ON public.user_hidden_events
  FOR DELETE TO authenticated USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "v2_7_user_hidden_events_service_role" ON public.user_hidden_events;
CREATE POLICY "v2_7_user_hidden_events_service_role" ON public.user_hidden_events
  FOR ALL TO service_role USING (true) WITH CHECK (true);

-- 3. Índices compostos para Feed Modes, Keyset Pagination & Discovery Facets (Missão 09)
DO $$
BEGIN
  IF to_regclass('public.events') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'events' AND column_name = 'editorial_state'
    ) THEN
      CREATE INDEX IF NOT EXISTS idx_events_editorial_published_id_desc
        ON public.events (editorial_state, published_at DESC, id DESC);
    END IF;

    IF EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'events' AND column_name = 'last_fact_change_at'
    ) THEN
      CREATE INDEX IF NOT EXISTS idx_events_last_fact_change_id_desc
        ON public.events (last_fact_change_at DESC, id DESC)
        WHERE last_fact_change_at IS NOT NULL;
    END IF;
  END IF;

  IF to_regclass('public.event_entities') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_event_entities_entity_event
      ON public.event_entities (entity_id, event_id);
  END IF;

  IF to_regclass('public.event_topics') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_event_topics_topic_event
      ON public.event_topics (topic_id, event_id);
  END IF;

  IF to_regclass('public.articles') IS NOT NULL THEN
    CREATE INDEX IF NOT EXISTS idx_articles_source_id_id
      ON public.articles (source_id, id);
  END IF;
END $$;

-- 4. Telemetria agregada sem PII para Observabilidade de Feeds (Missão 13)
CREATE TABLE IF NOT EXISTS internal.feed_request_telemetry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  feed_mode TEXT NOT NULL,
  auth_state TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  sql_queries_count INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER NOT NULL DEFAULT 200,
  result_count INTEGER NOT NULL DEFAULT 0,
  is_empty BOOLEAN NOT NULL DEFAULT FALSE,
  used_cursor BOOLEAN NOT NULL DEFAULT FALSE,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
  prefs_failed BOOLEAN NOT NULL DEFAULT FALSE,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_feed_request_telemetry_created_mode
  ON internal.feed_request_telemetry (created_at DESC, feed_mode);

ALTER TABLE internal.feed_request_telemetry ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  EXECUTE 'REVOKE ALL ON TABLE internal.feed_request_telemetry FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON TABLE internal.feed_request_telemetry FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON TABLE internal.feed_request_telemetry FROM authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT ALL ON TABLE internal.feed_request_telemetry TO service_role';
  END IF;
END $$;

DROP POLICY IF EXISTS "v2_7_feed_request_telemetry_service_role" ON internal.feed_request_telemetry;
CREATE POLICY "v2_7_feed_request_telemetry_service_role" ON internal.feed_request_telemetry
  FOR ALL TO service_role USING (true) WITH CHECK (true);
