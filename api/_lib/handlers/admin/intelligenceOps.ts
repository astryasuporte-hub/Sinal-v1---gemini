/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Protected Server-Side Endpoint: /api/admin/intelligence-ops & /api/admin/editorial-reviews
 *
 * Fornece painel operacional do Intelligence Engine V2.6 (M09):
 * - Métricas de qualidade editorial (zero-source events, média de fontes/evento, vínculos de entidade)
 * - Telemetria das execuções de ingestão (duplicatas removidas, ambíguos, falhas de IA, queries SQL)
 * - Fila de revisão editorial segura para clusters ambíguos (sem auto-merge destrutivo)
 * - Trilha auditada de decisões (`APPROVE_LINK`, `REJECT_SEPARATE`, `DISMISS`)
 * - Zero vazamento de PII ou chaves secretas.
 */

import { sendJson, setCorsHeaders, getServerKeys, readJsonBody } from '../../common.js';
import { verifyAdminRequest, verifySupabaseAdminSession } from '../../adminAuth.js';
import { safeCompare } from '../../crypto.js';
import { getServerSupabase } from '../../db.js';
import { executeSql, isPostgresConfigured, withTransaction } from '../../postgres.js';
import { enforceRateLimit, hasTestRateLimiterStore } from '../../rateLimiter.js';
import { runServerSideIngestion } from '../../ingestionEngine.js';

export interface IntelligenceReviewItem {
  id: string;
  executionId: string;
  articleId: string;
  articleTitle: string;
  articleUrl: string | null;
  articleDomain: string | null;
  candidateEventId: string;
  candidateEventTitle: string | null;
  similarityScore: number;
  confidenceScore: number;
  signals: Record<string, unknown>;
  conflictFlags: string[];
  status: string;
  createdAt: string;
}

export interface IntelligenceOpsSnapshot {
  generatedAt: string;
  environment: {
    nvidiaConfigured: boolean;
    gnewsConfigured: boolean;
    newsapiConfigured: boolean;
    worldNewsConfigured: boolean;
    hybridAiIngestionEnabled: boolean;
  };
  catalogTotals: {
    totalEvents: number;
    totalArticles: number;
    eventsLast24h: number;
    zeroSourceEvents: number;
    multiSourceEvents: number;
    eventsWithArticlesCount: number;
    avgSourcesPerEvent: number;
    totalEntityLinks: number;
    eventsWithoutEntityLinks: number;
    entityLinkCoveragePct: number;
    pendingReviews: number;
    oldestEventAt: string | null;
    newestEventAt: string | null;
  };
  runsSummary24h: {
    runs24h: number;
    received24h: number;
    valid24h: number;
    duplicatesRemoved24h: number;
    ambiguousQueued24h: number;
    eventsCreated24h: number;
    eventsUpdated24h: number;
    entityLinks24h: number;
    aiCalls24h: number;
    aiFailures24h: number;
    avgDurationMs24h: number;
    avgSqlQueries24h: number;
    failureRate24h: number;
  };
  providerUsage24h: {
    gnews: number;
    newsapi: number;
    worldnews: number;
  };
  benchmarkSummary: {
    datasetVersion: string;
    totalPairs: number;
    precisionPct: number;
    recallPct: number;
    f1Pct: number;
    falseMergeRatePct: number;
    baselineF1Pct: number;
    baselineRecallPct: number;
  };
  recentRuns: Array<{
    runId: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    articlesReceived: number;
    articlesValid: number;
    duplicatesRemoved: number;
    ambiguousQueued: number;
    eventsCreated: number;
    eventsUpdated: number;
    eventsUnchanged: number;
    entityLinksCreated: number;
    aiCallsCount: number;
    aiFailuresCount: number;
    sqlQueriesCount: number;
    failedCount: number;
    errorMessage: string | null;
  }>;
  pendingReviews: IntelligenceReviewItem[];
  recentAudits: Array<{
    id: string;
    reviewId: string | null;
    action: string;
    actorMask: string;
    targetEventId: string | null;
    targetArticleId: string | null;
    note: string | null;
    createdAt: string;
  }>;
}

function maskActorId(rawId: unknown): string {
  const s = String(rawId || '').trim();
  if (!s) return 'adm_anon';
  if (s.length <= 8) return `adm_${s.slice(0, 2)}…`;
  return `adm_${s.slice(0, 4)}…${s.slice(-4)}`;
}

let testIntelOpsDeps: {
  verifyAdminRequest?: typeof verifyAdminRequest;
  verifySupabaseAdminSession?: typeof verifySupabaseAdminSession;
  enforceRateLimit?: typeof enforceRateLimit;
  getServerSupabase?: typeof getServerSupabase;
  isPostgresConfigured?: typeof isPostgresConfigured;
  executeSql?: typeof executeSql;
  withTransaction?: typeof withTransaction;
  runServerSideIngestion?: typeof runServerSideIngestion;
} | null = null;

export function setIntelligenceOpsTestDeps(
  deps: typeof testIntelOpsDeps
): void {
  testIntelOpsDeps = deps;
}

async function authorizeIntelligenceOps(req: any): Promise<{
  authorized: boolean;
  statusCode: 200 | 401 | 403;
  actorMask: string;
}> {
  if (testIntelOpsDeps?.verifyAdminRequest && !testIntelOpsDeps?.verifySupabaseAdminSession) {
    const ok = await testIntelOpsDeps.verifyAdminRequest(req);
    return ok
      ? { authorized: true, statusCode: 200, actorMask: 'admin_test' }
      : { authorized: false, statusCode: 401, actorMask: '' };
  }

  const authHeader = String(req?.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) {
    return { authorized: false, statusCode: 401, actorMask: '' };
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return { authorized: false, statusCode: 401, actorMask: '' };
  }

  const adminSecret = (process.env.ADMIN_SECRET || '').trim();
  if (adminSecret && safeCompare(token, adminSecret)) {
    return { authorized: true, statusCode: 200, actorMask: 'admin_secret' };
  }

  const verifySessionFn =
    testIntelOpsDeps?.verifySupabaseAdminSession || verifySupabaseAdminSession;
  const sessionRes = await verifySessionFn(req);
  if (sessionRes.authorized) {
    return {
      authorized: true,
      statusCode: 200,
      actorMask: sessionRes.userId ? maskActorId(sessionRes.userId) : 'supabase_admin',
    };
  }

  return {
    authorized: false,
    statusCode: sessionRes.statusCode === 403 ? 403 : 401,
    actorMask: '',
  };
}

export default async function handler(req: any, res: any) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'POST') {
    return sendJson(res, 405, {
      success: false,
      error: 'METHOD_NOT_ALLOWED',
      message: 'Método não permitido. Utilize GET ou POST.',
    });
  }

  const pgCheck = testIntelOpsDeps?.isPostgresConfigured || isPostgresConfigured;
  const sqlExec = testIntelOpsDeps?.executeSql || executeSql;
  const txRun = testIntelOpsDeps?.withTransaction || withTransaction;
  const getSb = testIntelOpsDeps?.getServerSupabase || getServerSupabase;

  const shouldEnforceRateLimit =
    Boolean(testIntelOpsDeps?.enforceRateLimit) ||
    hasTestRateLimiterStore() ||
    pgCheck() ||
    Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

  if (shouldEnforceRateLimit) {
    const rateLimitFn = testIntelOpsDeps?.enforceRateLimit || enforceRateLimit;
    const allowed = await rateLimitFn(req, res, 'admin', 'intelligence-ops');
    if (!allowed) return;
  }

  const auth = await authorizeIntelligenceOps(req);
  if (!auth.authorized) {
    if (auth.statusCode === 403) {
      return sendJson(res, 403, {
        success: false,
        error: 'FORBIDDEN',
        message: 'Acesso negado: esta operação exige sessão administrativa autorizada.',
      });
    }
    return sendJson(res, 401, {
      success: false,
      error: 'UNAUTHORIZED',
      message: 'Acesso restrito a administradores autenticados.',
    });
  }

  if (req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const action = String(body?.action || '').trim().toLowerCase();

      if (action === 'run_dry_run_simulation') {
        const keywords =
          Array.isArray(body?.keywords) && body.keywords.length > 0
            ? body.keywords.map(String).slice(0, 5)
            : ['brasil', 'economia', 'tecnologia'];
        const runIngestFn = testIntelOpsDeps?.runServerSideIngestion || runServerSideIngestion;
        const simResult = await runIngestFn({
          keywords,
          enableAiEnrichment: false,
          dryRun: true,
        });

        return sendJson(
          res,
          200,
          {
            success: simResult.success,
            action: 'run_dry_run_simulation',
            dryRun: true,
            ingestion: {
              executionId: simResult.executionId,
              articlesFetched: simResult.articlesFetched,
              deduplicatedCount: simResult.deduplicatedCount,
              duplicatesRemoved: simResult.duplicatesRemoved ?? 0,
              ambiguousQueued: simResult.ambiguousQueued ?? 0,
              eventsCreated: simResult.eventsCreated,
              eventsUpdated: simResult.eventsUpdated,
              eventsUnchanged: simResult.eventsUnchanged ?? 0,
              entityLinksCreated: simResult.entityLinksCreated ?? 0,
              aiCallsCount: simResult.aiCallsCount ?? 0,
              sqlQueriesCount: simResult.sqlQueriesCount ?? 0,
              comparisonsExecuted: simResult.comparisonsExecuted ?? 0,
              comparisonsAvoided: simResult.comparisonsAvoided ?? 0,
              clusteringDurationMs: simResult.clusteringDurationMs ?? 0,
              durationMs: simResult.durationMs,
              providers: simResult.providers,
              dryRunPreview: simResult.dryRunPreview,
              error: simResult.error,
            },
          },
          { 'Cache-Control': 'no-store' }
        );
      }

      if (action !== 'resolve_review') {
        return sendJson(res, 400, {
          success: false,
          error: 'INVALID_INTELLIGENCE_OPS_ACTION',
          message: 'Ação inválida. Utilize action="resolve_review" ou action="run_dry_run_simulation".',
        });
      }

      const reviewId = String(body?.reviewId || '').trim();
      const decision = String(body?.decision || '').trim().toUpperCase();
      const note = body?.note ? String(body.note).trim().slice(0, 280) : null;

      if (!reviewId || !['APPROVE_LINK', 'REJECT_SEPARATE', 'DISMISS'].includes(decision)) {
        return sendJson(res, 400, {
          success: false,
          error: 'INVALID_REVIEW_DECISION',
          message: 'Informe reviewId válido e decision em {APPROVE_LINK, REJECT_SEPARATE, DISMISS}.',
        });
      }

      if (!pgCheck()) {
        return sendJson(res, 503, {
          success: false,
          error: 'POSTGRES_UNAVAILABLE',
          message: 'Banco PostgreSQL direto não disponível para resolver fila de revisão editorial.',
        });
      }

      const outcome = await txRun(async (client) => {
        const revRes = await client.query(
          `SELECT id, article_id, candidate_event_id, similarity_score, status
             FROM internal.editorial_cluster_reviews
            WHERE id = $1::uuid
            LIMIT 1`,
          [reviewId]
        );
        if (!revRes.rows || revRes.rows.length === 0) {
          return { found: false as const };
        }
        const row = revRes.rows[0];
        if (row.status !== 'PENDING') {
          return { found: true as const, alreadyResolved: true as const, status: row.status };
        }

        const nextStatus =
          decision === 'APPROVE_LINK'
            ? 'APPROVED_LINK'
            : decision === 'REJECT_SEPARATE'
              ? 'REJECTED_SEPARATE'
              : 'DISMISSED';

        if (decision === 'APPROVE_LINK') {
          // Vínculo seguro somente desta matéria ao acontecimento candidato; NUNCA apaga eventos nem faz merge destrutivo
          await client.query(
            `INSERT INTO public.event_articles (event_id, article_id, similarity_score, is_primary, created_at)
             VALUES ($1::uuid, $2::uuid, $3, false, NOW())
             ON CONFLICT (event_id, article_id) DO NOTHING`,
            [row.candidate_event_id, row.article_id, Number(row.similarity_score || 0.5)]
          );
          await client.query(
            `UPDATE public.events
                SET article_count = (SELECT COUNT(*)::int FROM public.event_articles WHERE event_id = $1::uuid),
                    updated_at = NOW()
              WHERE id = $1::uuid`,
            [row.candidate_event_id]
          );
        }

        await client.query(
          `UPDATE internal.editorial_cluster_reviews
              SET status = $2,
                  reviewed_by_mask = $3,
                  review_note = $4,
                  reviewed_at = NOW(),
                  updated_at = NOW()
            WHERE id = $1::uuid`,
          [reviewId, nextStatus, auth.actorMask, note]
        );

        await client.query(
          `INSERT INTO internal.editorial_audit_log (
            review_id, action, actor_mask, target_event_id, target_article_id, note, details
          ) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7::jsonb)`,
          [
            reviewId,
            nextStatus,
            auth.actorMask,
            row.candidate_event_id,
            row.article_id,
            note,
            JSON.stringify({ similarityScore: row.similarity_score }),
          ]
        );

        return {
          found: true as const,
          alreadyResolved: false as const,
          status: nextStatus,
          eventId: row.candidate_event_id,
          articleId: row.article_id,
        };
      });

      if (!outcome.found) {
        return sendJson(res, 404, { success: false, error: 'REVIEW_NOT_FOUND', message: 'Revisão não encontrada.' });
      }

      return sendJson(res, 200, {
        success: true,
        action: 'resolve_review',
        reviewId,
        ...outcome,
      });
    } catch (err: any) {
      return sendJson(res, 500, {
        success: false,
        error: 'INTELLIGENCE_REVIEW_FAILED',
        message: err?.message || 'Falha ao processar decisão editorial.',
      });
    }
  }

  // GET Snapshot de Inteligência Editorial
  try {
    const keys = getServerKeys();
    let metrics: any = null;

    if (pgCheck()) {
      try {
        const resRpc = await sqlExec(`SELECT public.get_intelligence_ops_metrics() AS metrics`);
        if (resRpc?.rows?.[0]?.metrics) {
          metrics = resRpc.rows[0].metrics;
        }
      } catch {}
    }

    if (!metrics) {
      try {
        const sb = getSb() as any;
        if (sb && typeof sb.rpc === 'function') {
          const rpcRes = await sb.rpc('get_intelligence_ops_metrics');
          if (!rpcRes?.error && rpcRes?.data) {
            metrics = rpcRes.data;
          }
        }
      } catch {}
    }

    const ct = metrics?.catalogTotals || {};
    const rs = metrics?.runsSummary24h || {};
    const pu = metrics?.providerUsage24h || {};

    const totalEventsVal = Number(ct.totalEvents || 0);
    const eventsWithoutEntityVal = Number(
      ct.eventsWithoutEntityLinks ?? (totalEventsVal > 0 ? Math.max(0, totalEventsVal - Number(ct.totalEntityLinks || 0)) : 0)
    );
    const entityCoverageVal = Number(
      ct.entityLinkCoveragePct ??
        (totalEventsVal > 0
          ? Number((((totalEventsVal - eventsWithoutEntityVal) / totalEventsVal) * 100).toFixed(1))
          : 0)
    );

    const snapshot: IntelligenceOpsSnapshot = {
      generatedAt: new Date().toISOString(),
      environment: {
        nvidiaConfigured: Boolean(keys.NVIDIA_NIM),
        gnewsConfigured: Boolean(keys.GNEWS),
        newsapiConfigured: Boolean(keys.NEWSAPI),
        worldNewsConfigured: Boolean(keys.WORLD_NEWS),
        hybridAiIngestionEnabled: process.env.ENABLE_HYBRID_AI_INGESTION === 'true',
      },
      catalogTotals: {
        totalEvents: totalEventsVal,
        totalArticles: Number(ct.totalArticles || 0),
        eventsLast24h: Number(ct.eventsLast24h || 0),
        zeroSourceEvents: Number(ct.zeroSourceEvents || 0),
        multiSourceEvents: Number(ct.multiSourceEvents || 0),
        eventsWithArticlesCount: Number(ct.eventsWithArticlesCount ?? Math.max(0, totalEventsVal - Number(ct.zeroSourceEvents || 0))),
        avgSourcesPerEvent: Number(ct.avgSourcesPerEvent || 0),
        totalEntityLinks: Number(ct.totalEntityLinks || 0),
        eventsWithoutEntityLinks: eventsWithoutEntityVal,
        entityLinkCoveragePct: entityCoverageVal,
        pendingReviews: Number(ct.pendingReviews || 0),
        oldestEventAt: ct.oldestEventAt ? String(ct.oldestEventAt) : null,
        newestEventAt: ct.newestEventAt ? String(ct.newestEventAt) : null,
      },
      runsSummary24h: {
        runs24h: Number(rs.runs24h || 0),
        received24h: Number(rs.received24h || 0),
        valid24h: Number(rs.valid24h || 0),
        duplicatesRemoved24h: Number(rs.duplicatesRemoved24h || 0),
        ambiguousQueued24h: Number(rs.ambiguousQueued24h || 0),
        eventsCreated24h: Number(rs.eventsCreated24h || 0),
        eventsUpdated24h: Number(rs.eventsUpdated24h || 0),
        entityLinks24h: Number(rs.entityLinks24h || 0),
        aiCalls24h: Number(rs.aiCalls24h || 0),
        aiFailures24h: Number(rs.aiFailures24h || 0),
        avgDurationMs24h: Number(rs.avgDurationMs24h || 0),
        avgSqlQueries24h: Number(rs.avgSqlQueries24h || 0),
        failureRate24h: Number(rs.failureRate24h || 0),
      },
      providerUsage24h: {
        gnews: Number(pu.gnews || 0),
        newsapi: Number(pu.newsapi || 0),
        worldnews: Number(pu.worldnews || 0),
      },
      benchmarkSummary: {
        datasetVersion: 'V2.6.1',
        totalPairs: 50,
        precisionPct: 100,
        recallPct: 95.45,
        f1Pct: 97.67,
        falseMergeRatePct: 0,
        baselineF1Pct: 51.61,
        baselineRecallPct: 36.36,
      },
      recentRuns: Array.isArray(metrics?.recentRuns) ? metrics.recentRuns : [],
      pendingReviews: Array.isArray(metrics?.pendingReviews) ? metrics.pendingReviews : [],
      recentAudits: Array.isArray(metrics?.recentAudits) ? metrics.recentAudits : [],
    };

    return sendJson(res, 200, {
      success: true,
      snapshot,
    }, { 'Cache-Control': 'no-store' });
  } catch (err: any) {
    return sendJson(res, 500, {
      success: false,
      error: 'INTELLIGENCE_OPS_FAILED',
      message: err?.message || 'Falha ao carregar telemetria do Intelligence Engine.',
    });
  }
}
