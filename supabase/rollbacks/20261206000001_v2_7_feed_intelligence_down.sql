-- ==============================================================================
-- ROLLBACK FATOSBR V2.7 — FEED INTELLIGENCE, READING CONTINUITY & OBSERVABILITY
-- ==============================================================================

DROP POLICY IF EXISTS "v2_7_feed_request_telemetry_service_role" ON internal.feed_request_telemetry;
DROP TABLE IF EXISTS internal.feed_request_telemetry;

DROP INDEX IF EXISTS idx_articles_source_id_id;
DROP INDEX IF EXISTS idx_event_topics_topic_event;
DROP INDEX IF EXISTS idx_event_entities_entity_event;
DROP INDEX IF EXISTS idx_events_last_fact_change_id_desc;
DROP INDEX IF EXISTS idx_events_editorial_published_id_desc;

DROP POLICY IF EXISTS "v2_7_user_hidden_events_service_role" ON public.user_hidden_events;
DROP POLICY IF EXISTS "v2_7_user_hidden_events_delete_own" ON public.user_hidden_events;
DROP POLICY IF EXISTS "v2_7_user_hidden_events_insert_own" ON public.user_hidden_events;
DROP POLICY IF EXISTS "v2_7_user_hidden_events_select_own" ON public.user_hidden_events;
DROP TABLE IF EXISTS public.user_hidden_events;

DROP POLICY IF EXISTS "v2_7_user_viewed_events_service_role" ON public.user_viewed_events;
DROP POLICY IF EXISTS "v2_7_user_viewed_events_delete_own" ON public.user_viewed_events;
DROP POLICY IF EXISTS "v2_7_user_viewed_events_update_own" ON public.user_viewed_events;
DROP POLICY IF EXISTS "v2_7_user_viewed_events_insert_own" ON public.user_viewed_events;
DROP POLICY IF EXISTS "v2_7_user_viewed_events_select_own" ON public.user_viewed_events;
DROP TABLE IF EXISTS public.user_viewed_events;
