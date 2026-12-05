/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.7 — Missão 13: Observabilidade de Feeds (PII-free)
 *
 * Registra métricas agregadas de latência, taxa de erro, respostas vazias,
 * paginação por cursor, fallback, cache e falhas de preferências por modo de feed.
 * Zero dados pessoais (PII), zero emails, zero IPs, zero tokens.
 */

import { executeSql } from '../postgres.js';

export type FeedObservabilityMode =
  | 'home'
  | 'explore'
  | 'following'
  | 'trending'
  | 'catalog'
  | 'reading_state';

export type FeedAuthState = 'authenticated' | 'anonymous' | 'invalid_token';

export interface FeedRequestTelemetryRecord {
  feedMode: FeedObservabilityMode;
  authState: FeedAuthState;
  durationMs: number;
  sqlQueriesCount: number;
  httpStatus: number;
  resultCount: number;
  isEmpty: boolean;
  usedCursor: boolean;
  cacheHit: boolean;
  fallbackUsed: boolean;
  prefsFailed: boolean;
  errorCode: string | null;
  createdAt: string;
}

export interface FeedModeMetricsDto {
  mode: FeedObservabilityMode;
  requests24h: number;
  avgDurationMs: number;
  p95DurationMs: number;
  avgSqlQueries: number;
  errorCount: number;
  errorRatePct: number;
  emptyCount: number;
  emptyRatePct: number;
  cursorRequests: number;
  cacheHits: number;
  fallbackCount: number;
  prefsFailures: number;
}

export interface FeedObservabilitySnapshotDto {
  windowHours: number;
  source: 'postgresql_telemetry' | 'in_memory_ring_buffer' | 'hybrid';
  totalRequests24h: number;
  overallAvgDurationMs: number;
  overallP95DurationMs: number;
  overallErrorRatePct: number;
  overallEmptyRatePct: number;
  cursorPaginationUsagePct: number;
  cacheHitRatePct: number;
  fallbackCount24h: number;
  prefsFailureCount24h: number;
  byMode: FeedModeMetricsDto[];
  alerts: Array<{
    severity: 'CRITICAL' | 'WARN' | 'INFO';
    code: string;
    message: string;
  }>;
}

const MAX_RING_SIZE = 500;
const telemetryRingBuffer: FeedRequestTelemetryRecord[] = [];

export function resetFeedObservabilityBuffer(): void {
  telemetryRingBuffer.length = 0;
}

export function getFeedObservabilityRingSnapshot(): FeedRequestTelemetryRecord[] {
  return [...telemetryRingBuffer];
}

function sanitizeErrorCode(code: string | null | undefined): string | null {
  if (!code) return null;
  const cleaned = String(code)
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 48);
  return cleaned || null;
}

export async function recordFeedObservabilityEvent(
  event: Omit<FeedRequestTelemetryRecord, 'createdAt'>,
  options?: { sqlExec?: typeof executeSql; pgConfigured?: boolean }
): Promise<void> {
  const sanitized: FeedRequestTelemetryRecord = {
    feedMode: event.feedMode,
    authState: event.authState,
    durationMs: Math.max(0, Math.min(120000, Math.round(Number(event.durationMs || 0)))),
    sqlQueriesCount: Math.max(0, Math.min(200, Math.round(Number(event.sqlQueriesCount || 0)))),
    httpStatus: Math.max(100, Math.min(599, Math.round(Number(event.httpStatus || 200)))),
    resultCount: Math.max(0, Math.round(Number(event.resultCount || 0))),
    isEmpty: Boolean(event.isEmpty),
    usedCursor: Boolean(event.usedCursor),
    cacheHit: Boolean(event.cacheHit),
    fallbackUsed: Boolean(event.fallbackUsed),
    prefsFailed: Boolean(event.prefsFailed),
    errorCode: sanitizeErrorCode(event.errorCode),
    createdAt: new Date().toISOString(),
  };

  telemetryRingBuffer.push(sanitized);
  if (telemetryRingBuffer.length > MAX_RING_SIZE) {
    telemetryRingBuffer.splice(0, telemetryRingBuffer.length - MAX_RING_SIZE);
  }

  if (options?.pgConfigured && options?.sqlExec) {
    try {
      await options.sqlExec(
        `INSERT INTO internal.feed_request_telemetry (
           feed_mode, auth_state, duration_ms, sql_queries_count, http_status,
           result_count, is_empty, used_cursor, cache_hit, fallback_used,
           prefs_failed, error_code, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, NOW())`,
        [
          sanitized.feedMode,
          sanitized.authState,
          sanitized.durationMs,
          sanitized.sqlQueriesCount,
          sanitized.httpStatus,
          sanitized.resultCount,
          sanitized.isEmpty,
          sanitized.usedCursor,
          sanitized.cacheHit,
          sanitized.fallbackUsed,
          sanitized.prefsFailed,
          sanitized.errorCode,
        ]
      );
    } catch {
      // Telemetria nunca pode quebrar resposta do feed
    }
  }
}

function computePercentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function buildMetricsFromRecords(
  records: FeedRequestTelemetryRecord[],
  source: FeedObservabilitySnapshotDto['source']
): FeedObservabilitySnapshotDto {
  const modes: FeedObservabilityMode[] = ['home', 'explore', 'following', 'trending', 'catalog', 'reading_state'];
  const allDurations = records.map((r) => r.durationMs).sort((a, b) => a - b);
  const totalRequests24h = records.length;
  const totalErrors = records.filter((r) => r.httpStatus >= 500 || Boolean(r.errorCode)).length;
  const totalEmpty = records.filter((r) => r.isEmpty && r.feedMode !== 'reading_state').length;
  const feedReadTotal = records.filter((r) => r.feedMode !== 'reading_state').length;
  const totalCursor = records.filter((r) => r.usedCursor).length;
  const totalCacheHits = records.filter((r) => r.cacheHit).length;
  const fallbackCount24h = records.filter((r) => r.fallbackUsed).length;
  const prefsFailureCount24h = records.filter((r) => r.prefsFailed).length;

  const byMode: FeedModeMetricsDto[] = modes.map((mode) => {
    const subset = records.filter((r) => r.feedMode === mode);
    const durs = subset.map((r) => r.durationMs).sort((a, b) => a - b);
    const reqs = subset.length;
    const errs = subset.filter((r) => r.httpStatus >= 500 || Boolean(r.errorCode)).length;
    const empties = subset.filter((r) => r.isEmpty).length;
    const sumDur = subset.reduce((acc, r) => acc + r.durationMs, 0);
    const sumSql = subset.reduce((acc, r) => acc + r.sqlQueriesCount, 0);
    return {
      mode,
      requests24h: reqs,
      avgDurationMs: reqs > 0 ? Math.round(sumDur / reqs) : 0,
      p95DurationMs: computePercentile(durs, 95),
      avgSqlQueries: reqs > 0 ? Number((sumSql / reqs).toFixed(1)) : 0,
      errorCount: errs,
      errorRatePct: reqs > 0 ? Number(((errs / reqs) * 100).toFixed(1)) : 0,
      emptyCount: empties,
      emptyRatePct: reqs > 0 ? Number(((empties / reqs) * 100).toFixed(1)) : 0,
      cursorRequests: subset.filter((r) => r.usedCursor).length,
      cacheHits: subset.filter((r) => r.cacheHit).length,
      fallbackCount: subset.filter((r) => r.fallbackUsed).length,
      prefsFailures: subset.filter((r) => r.prefsFailed).length,
    };
  });

  const overallAvgDurationMs =
    totalRequests24h > 0
      ? Math.round(records.reduce((acc, r) => acc + r.durationMs, 0) / totalRequests24h)
      : 0;
  const overallP95DurationMs = computePercentile(allDurations, 95);
  const overallErrorRatePct =
    totalRequests24h > 0 ? Number(((totalErrors / totalRequests24h) * 100).toFixed(1)) : 0;
  const overallEmptyRatePct =
    feedReadTotal > 0 ? Number(((totalEmpty / feedReadTotal) * 100).toFixed(1)) : 0;

  const alerts: FeedObservabilitySnapshotDto['alerts'] = [];
  if (overallErrorRatePct >= 10 && totalRequests24h >= 5) {
    alerts.push({
      severity: 'CRITICAL',
      code: 'FEED_HIGH_ERROR_RATE',
      message: `Taxa de erro nos feeds atingiu ${overallErrorRatePct}% nas últimas 24h.`,
    });
  }
  if (overallP95DurationMs > 1200 && totalRequests24h >= 5) {
    alerts.push({
      severity: 'WARN',
      code: 'FEED_HIGH_P95_LATENCY',
      message: `Latência p95 dos feeds em ${overallP95DurationMs}ms (acima do alvo de 1200ms).`,
    });
  }
  if (prefsFailureCount24h > 0) {
    alerts.push({
      severity: 'WARN',
      code: 'FEED_PREFS_DEGRADATION',
      message: `${prefsFailureCount24h} requisição(ões) com degradação parcial ao carregar preferências do usuário.`,
    });
  }

  return {
    windowHours: 24,
    source,
    totalRequests24h,
    overallAvgDurationMs,
    overallP95DurationMs,
    overallErrorRatePct,
    overallEmptyRatePct,
    cursorPaginationUsagePct:
      totalRequests24h > 0 ? Number(((totalCursor / totalRequests24h) * 100).toFixed(1)) : 0,
    cacheHitRatePct:
      totalRequests24h > 0 ? Number(((totalCacheHits / totalRequests24h) * 100).toFixed(1)) : 0,
    fallbackCount24h,
    prefsFailureCount24h,
    byMode,
    alerts,
  };
}

export async function loadFeedObservabilitySummary(options?: {
  sqlExec?: typeof executeSql;
  pgConfigured?: boolean;
}): Promise<FeedObservabilitySnapshotDto> {
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  const memRecords = telemetryRingBuffer.filter((r) => Date.parse(r.createdAt) >= cutoffMs);

  if (options?.pgConfigured && options?.sqlExec) {
    try {
      const dbRes = await options.sqlExec(
        `SELECT feed_mode, auth_state, duration_ms, sql_queries_count, http_status,
                result_count, is_empty, used_cursor, cache_hit, fallback_used,
                prefs_failed, error_code, created_at
           FROM internal.feed_request_telemetry
          WHERE created_at >= NOW() - INTERVAL '24 hours'
          ORDER BY created_at DESC
          LIMIT 2000`
      );
      if (Array.isArray(dbRes.rows) && dbRes.rows.length > 0) {
        const dbRecords: FeedRequestTelemetryRecord[] = dbRes.rows.map((r: any) => ({
          feedMode: String(r.feed_mode || 'home') as FeedObservabilityMode,
          authState: String(r.auth_state || 'anonymous') as FeedAuthState,
          durationMs: Number(r.duration_ms || 0),
          sqlQueriesCount: Number(r.sql_queries_count || 0),
          httpStatus: Number(r.http_status || 200),
          resultCount: Number(r.result_count || 0),
          isEmpty: Boolean(r.is_empty),
          usedCursor: Boolean(r.used_cursor),
          cacheHit: Boolean(r.cache_hit),
          fallbackUsed: Boolean(r.fallback_used),
          prefsFailed: Boolean(r.prefs_failed),
          errorCode: r.error_code ? String(r.error_code) : null,
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
        }));
        return buildMetricsFromRecords(dbRecords, 'postgresql_telemetry');
      }
    } catch {
      // Fallback silencioso para o ring buffer em memória
    }
  }

  return buildMetricsFromRecords(memRecords, 'in_memory_ring_buffer');
}
