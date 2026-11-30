-- =============================================================================
-- FATOSBR V2.5.2.1 — VERIFICAÇÃO PÓS-PILOTO CONTROLADO (APENAS CONTA ADMIN)
-- =============================================================================
-- Execute no SQL Editor do Supabase (projeto zopbitgtexefmqfvwgzj) após rodar o
-- Piloto Controlado para uma única conta administrativa com sendEmail = false.
-- Substitua :'ADMIN_USER_ID' pelo UUID da conta admin autorizada.
-- =============================================================================

-- 1. Verificar o(s) briefing(s) criado(s) em public.briefings
SELECT
  id,
  user_id,
  type,
  local_date,
  status,
  period_start,
  period_end,
  scheduled_for,
  sent_at,
  created_at,
  updated_at
FROM public.briefings
ORDER BY created_at DESC
LIMIT 10;

-- Confirmar que APENAS a conta admin recebeu briefing no piloto e status = READY (sendEmail = false)
SELECT
  user_id,
  type,
  local_date,
  status,
  sent_at,
  COUNT(*) AS total
FROM public.briefings
WHERE created_at >= NOW() - INTERVAL '2 hours'
GROUP BY user_id, type, local_date, status, sent_at
ORDER BY user_id;

-- 2. Verificar os itens ordenados e seções válidas em public.briefing_items
SELECT
  bi.briefing_id,
  b.user_id,
  b.type,
  b.local_date,
  b.status AS briefing_status,
  bi.position,
  bi.section,
  bi.event_id,
  e.title AS event_title,
  e.relevance_score,
  e.published_at,
  e.updated_at
FROM public.briefing_items bi
JOIN public.briefings b ON b.id = bi.briefing_id
LEFT JOIN public.events e ON e.id::text = bi.event_id::text
ORDER BY b.created_at DESC, bi.position ASC
LIMIT 30;

-- Validar invariante: nenhum briefing READY/SENT pode ter 0 itens
SELECT
  b.id,
  b.user_id,
  b.type,
  b.local_date,
  b.status,
  COUNT(bi.id) AS items_count
FROM public.briefings b
LEFT JOIN public.briefing_items bi ON bi.briefing_id = b.id
WHERE b.status IN ('READY', 'SENT')
GROUP BY b.id, b.user_id, b.type, b.local_date, b.status
HAVING COUNT(bi.id) = 0;

-- 3. Verificar histórico de execução em internal.briefing_job_runs
-- Confirmar que Dry-Runs NÃO gravaram linhas e que apenas o piloto SINGLE_USER foi registrado com send_email = false
SELECT
  run_id,
  mode,
  edition_type,
  local_date,
  eligible_users,
  ready_count,
  sent_count,
  skipped_duplicates,
  skipped_no_events,
  failed_count,
  locked,
  send_email,
  respect_schedule,
  error_message,
  duration_ms,
  started_at,
  finished_at
FROM internal.briefing_job_runs
ORDER BY started_at DESC
LIMIT 20;

-- 4. Confirmar isolamento: zero notificações para outras contas e outbox legada intocada
SELECT
  type,
  user_id,
  COUNT(*) AS total_recent_notifications
FROM public.notifications
WHERE created_at >= NOW() - INTERVAL '2 hours'
GROUP BY type, user_id
ORDER BY type, user_id;

SELECT
  status,
  COUNT(*) AS outbox_count
FROM internal.notification_outbox
GROUP BY status
ORDER BY status;
