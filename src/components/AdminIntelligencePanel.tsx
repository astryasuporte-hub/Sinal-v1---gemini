/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6.1.1 — Admin Intelligence Center UI
 * Painel operacional em 4 seções claras:
 * 1. Qualidade Editorial (eventos, convergência multi-fonte, cobertura de entidades, duplicatas)
 * 2. Benchmark Verificável (VERIFIED / STALE / NOT_EXECUTED, matriz de confusão e hashes SHA-256)
 * 3. Provedores de Notícias & Resiliência (status HEALTHY / COOLDOWN / DEGRADED, 429 e fallback)
 * 4. Diagnóstico & Alertas Acionáveis + Fila Segura de Revisão + Dry-Run 100% Zero Escrita
 */

import React, { useEffect, useState, useCallback } from 'react';
import {
  Sparkles,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Layers,
  GitMerge,
  ShieldCheck,
  Clock,
  XCircle,
  ExternalLink,
  Play,
  Database,
  Award,
  Activity,
  Radio,
} from 'lucide-react';
import {
  adminService,
  IntelligenceOpsSnapshotDto,
  IntelligenceReviewItemDto,
  IntelligenceDryRunResultDto,
  ProviderHealthItemDto,
} from '../services/adminService';

function formatShortDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function getProviderBadgeStyle(state: ProviderHealthItemDto['state']): string {
  if (state === 'HEALTHY') return 'bg-emerald-950/50 border-emerald-700/60 text-emerald-300';
  if (state === 'COOLDOWN') return 'bg-amber-950/50 border-amber-700/60 text-amber-300';
  if (state === 'DEGRADED') return 'bg-red-950/50 border-red-700/60 text-red-300';
  return 'bg-zinc-900 border-zinc-800 text-zinc-500';
}

export const AdminIntelligencePanel: React.FC = () => {
  const [snapshot, setSnapshot] = useState<IntelligenceOpsSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [runningDryRun, setRunningDryRun] = useState(false);
  const [dryRunResult, setDryRunResult] = useState<IntelligenceDryRunResultDto | null>(null);
  const [actionBanner, setActionBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await adminService.getIntelligenceOperationsSnapshot();
    if (res.success && res.snapshot) {
      setSnapshot(res.snapshot);
    } else {
      setError(res.error || 'Não foi possível carregar os dados do Intelligence Engine.');
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    loadSnapshot();
  }, [loadSnapshot]);

  const handleDecision = async (
    item: IntelligenceReviewItemDto,
    decision: 'APPROVE_LINK' | 'REJECT_SEPARATE' | 'DISMISS'
  ) => {
    setResolvingId(item.id);
    setActionBanner(null);
    const res = await adminService.resolveEditorialReview({
      reviewId: item.id,
      decision,
      note: `Decisão administrativa via Intelligence Center (${decision})`,
    });
    setResolvingId(null);

    if (res.success) {
      setActionBanner({
        type: 'ok',
        text:
          decision === 'APPROVE_LINK'
            ? `Matéria vinculada com segurança ao acontecimento candidato (${res.status}).`
            : `Caso marcado como ${res.status} e registrado na trilha de auditoria.`,
      });
      await loadSnapshot();
    } else {
      setActionBanner({
        type: 'err',
        text: res.error || 'Falha ao registrar decisão editorial.',
      });
    }
  };

  const handleRunDryRun = async () => {
    setRunningDryRun(true);
    setActionBanner(null);
    const res = await adminService.runIntelligenceDryRun();
    setRunningDryRun(false);

    if (res.success && res.ingestion) {
      setDryRunResult(res.ingestion);
      setActionBanner({
        type: 'ok',
        text: `Simulação Dry-Run executada com segurança (zero escrita no banco e zero chamadas pagas de IA): ${res.ingestion.articlesFetched} matérias analisadas em ${res.ingestion.durationMs}ms.`,
      });
    } else {
      setActionBanner({
        type: 'err',
        text: res.error || 'Falha ao executar simulação Dry-Run.',
      });
    }
  };

  const multiSourcePct =
    snapshot && snapshot.catalogTotals.totalEvents > 0
      ? (
          ((snapshot.catalogTotals.multiSourceEvents || 0) / snapshot.catalogTotals.totalEvents) *
          100
        ).toFixed(1)
      : '0.0';

  const dryRunDecisions = dryRunResult?.dryRunPreview?.decisions || [];
  const dryRunClusters = dryRunResult?.dryRunPreview?.clusters || [];
  const dryRunUnchanged =
    dryRunResult?.dryRunPreview?.wouldKeepUnchanged ??
    dryRunResult?.dryRunPreview?.wouldLeaveUnchanged ??
    dryRunResult?.eventsUnchanged ??
    0;

  const benchStatus = snapshot?.benchmarkStatus;
  const bench = snapshot?.benchmarkSummary;

  return (
    <div className="space-y-6">
      <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-white font-semibold text-base">
            <Sparkles className="w-5 h-5 text-emerald-400" />
            <span>Intelligence Engine V2.6.1.1 — Qualidade, Convergência & Resiliência</span>
          </div>
          <p className="text-xs text-zinc-400">
            Qualidade editorial, benchmark verificável por hash SHA-256, saúde de provedores (HTTP 429/cooldown) e simulação Dry-Run sem escrita.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleRunDryRun}
            disabled={runningDryRun}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-xs font-medium text-emerald-200 transition cursor-pointer disabled:opacity-50"
          >
            <Play className={`w-3.5 h-3.5 ${runningDryRun ? 'animate-pulse' : ''}`} />
            <span>{runningDryRun ? 'Simulando...' : 'Simular Ingestão (Dry-Run)'}</span>
          </button>
          <button
            type="button"
            onClick={loadSnapshot}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-xs font-medium text-white transition cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Atualizar Telemetria</span>
          </button>
        </div>
      </div>

      {actionBanner && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center gap-2 ${
            actionBanner.type === 'ok'
              ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-200'
              : 'bg-red-950/40 border-red-800/60 text-red-200'
          }`}
        >
          {actionBanner.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 shrink-0" />
          ) : (
            <AlertTriangle className="w-4 h-4 shrink-0" />
          )}
          <span>{actionBanner.text}</span>
        </div>
      )}

      {error && (
        <div className="p-4 rounded-xl bg-red-950/30 border border-red-800/50 text-xs text-red-300">
          {error}
        </div>
      )}

      {dryRunResult && (
        <div className="p-5 rounded-2xl bg-[#0e1320] border border-emerald-700/40 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
              <ShieldCheck className="w-4 h-4" />
              <span>Prévia da Simulação Dry-Run ({dryRunResult.executionId})</span>
            </div>
            <span className="text-[11px] font-mono text-zinc-400">
              Zero escrita · IA={dryRunResult.aiCallsCount ?? 0} · {dryRunResult.sqlQueriesCount} SELECTs ·{' '}
              {dryRunResult.comparisonsExecuted ?? 0} comparações ({dryRunResult.comparisonsAvoided ?? 0} evitadas)
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800">
              <div className="text-[10px] font-mono text-zinc-400">COLETADAS / DEDUP</div>
              <div className="text-sm font-bold text-white tabular-nums">
                {dryRunResult.articlesFetched} / {dryRunResult.deduplicatedCount}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800">
              <div className="text-[10px] font-mono text-zinc-400">CRIARIA EVENTOS</div>
              <div className="text-sm font-bold text-emerald-300 tabular-nums">
                {dryRunResult.dryRunPreview?.wouldCreateEvents ?? dryRunResult.eventsCreated}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800">
              <div className="text-[10px] font-mono text-zinc-400">ATUALIZARIA / INALT.</div>
              <div className="text-sm font-bold text-sky-300 tabular-nums">
                {dryRunResult.dryRunPreview?.wouldUpdateEvents ?? dryRunResult.eventsUpdated} / {dryRunUnchanged}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800">
              <div className="text-[10px] font-mono text-zinc-400">VÍNCULOS ENTIDADES</div>
              <div className="text-sm font-bold text-white tabular-nums">
                {dryRunResult.dryRunPreview?.wouldLinkEntities ?? dryRunResult.entityLinksCreated}
              </div>
            </div>
            <div className="p-2.5 rounded-xl bg-zinc-950/70 border border-zinc-800">
              <div className="text-[10px] font-mono text-zinc-400">FILA AMBÍGUA</div>
              <div className="text-sm font-bold text-amber-300 tabular-nums">
                {dryRunResult.dryRunPreview?.wouldQueueAmbiguous ?? dryRunResult.ambiguousQueued}
              </div>
            </div>
          </div>

          {dryRunDecisions.length > 0 ? (
            <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
              {dryRunDecisions.slice(0, 8).map((d) => (
                <div
                  key={d.clusterKey}
                  className="text-xs p-2 rounded-lg bg-zinc-950/70 border border-zinc-800/80 flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="text-zinc-200 truncate max-w-md">{d.title}</span>
                  <span className="text-[11px] font-mono text-zinc-400">
                    {d.action} · {d.editorialState} · {d.articlesCount} art(s) · conf{' '}
                    {(d.confidenceScore * 100).toFixed(0)}%
                  </span>
                </div>
              ))}
            </div>
          ) : dryRunClusters.length > 0 ? (
            <div className="max-h-44 overflow-y-auto space-y-1.5 pr-1">
              {dryRunClusters.slice(0, 8).map((c, idx) => (
                <div
                  key={`${c.title}-${idx}`}
                  className="text-xs p-2 rounded-lg bg-zinc-950/70 border border-zinc-800/80 flex flex-wrap items-center justify-between gap-2"
                >
                  <span className="text-zinc-200 truncate max-w-md">{c.title}</span>
                  <span className="text-[11px] font-mono text-zinc-400">
                    {c.action} · {c.editorialState} · {c.articleCount} art(s) · conf{' '}
                    {(c.confidenceScore * 100).toFixed(0)}%
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      )}

      {snapshot && (
        <>
          {/* SEÇÃO 1 — QUALIDADE EDITORIAL */}
          <div className="space-y-3">
            <div className="p-3.5 rounded-xl bg-[#0e1320] border border-[#182136] flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2 text-zinc-300">
                <Database className="w-4 h-4 text-sky-400 shrink-0" />
                <span>
                  <strong className="text-white">1. Qualidade Editorial · Escopo Histórico:</strong>{' '}
                  {snapshot.catalogTotals.totalEvents} eventos e {snapshot.catalogTotals.totalArticles} matérias ·{' '}
                  <strong className="text-emerald-300">Telemetria V2.6+ (24h):</strong>{' '}
                  {snapshot.runsSummary24h.runs24h} execuções canônicas
                </span>
              </div>
              <span className="text-[11px] font-mono text-zinc-500">
                Atualizado: {formatShortDateTime(snapshot.generatedAt)}
              </span>
            </div>

            <div className="grid grid-cols-2 lg:grid-cols-5 gap-3.5">
              <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
                <div className="text-[11px] font-mono uppercase text-zinc-400">Eventos (24h / Histórico)</div>
                <div className="text-xl font-bold text-white tabular-nums">
                  {snapshot.catalogTotals.eventsLast24h} / {snapshot.catalogTotals.totalEvents}
                </div>
                <div className="text-[11px] text-zinc-500">
                  {snapshot.catalogTotals.totalArticles} matérias persistidas
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
                <div className="text-[11px] font-mono uppercase text-zinc-400">Convergência Multi-Fonte</div>
                <div className="text-xl font-bold text-white tabular-nums">
                  {snapshot.catalogTotals.avgSourcesPerEvent}{' '}
                  <span className="text-xs font-normal text-zinc-400">média</span>
                </div>
                <div className="text-[11px] text-zinc-500">
                  {snapshot.catalogTotals.multiSourceEvents ?? 0} multi-fonte ({multiSourcePct}%) · 0-fonte:{' '}
                  {snapshot.catalogTotals.zeroSourceEvents}
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
                <div className="text-[11px] font-mono uppercase text-zinc-400">Cobertura de Entidades</div>
                <div className="text-xl font-bold text-sky-300 tabular-nums">
                  {snapshot.catalogTotals.entityLinkCoveragePct ?? 0}%
                </div>
                <div className="text-[11px] text-zinc-500">
                  {snapshot.catalogTotals.totalEntityLinks} vínculos ·{' '}
                  {snapshot.catalogTotals.eventsWithoutEntityLinks ?? 0} sem entidade
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
                <div className="text-[11px] font-mono uppercase text-zinc-400">Duplicatas Barradas (24h)</div>
                <div className="text-xl font-bold text-emerald-400 tabular-nums">
                  {snapshot.runsSummary24h.duplicatesRemoved24h}
                </div>
                <div className="text-[11px] text-zinc-500">
                  {snapshot.runsSummary24h.runs24h} exec. · {snapshot.runsSummary24h.avgSqlQueries24h ?? 0} SQL ·{' '}
                  {snapshot.runsSummary24h.avgDurationMs24h}ms
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
                <div className="text-[11px] font-mono uppercase text-zinc-400">Fila Ambígua & IA (24h)</div>
                <div className="text-xl font-bold text-amber-300 tabular-nums">
                  {snapshot.catalogTotals.pendingReviews}
                </div>
                <div className="text-[11px] text-zinc-500">
                  IA 24h: {snapshot.runsSummary24h.aiCalls24h} calls ({snapshot.runsSummary24h.aiFailures24h} fallbacks)
                </div>
              </div>
            </div>
          </div>

          {/* SEÇÃO 2 — BENCHMARK VERIFICÁVEL (SEM NÚMEROS HARDCODED) */}
          <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Award className="w-4 h-4 text-emerald-400" />
                <span>2. Benchmark Supervisionado Verificável</span>
              </div>
              <span
                className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono ${
                  benchStatus?.status === 'VERIFIED'
                    ? 'bg-emerald-950/50 border-emerald-700/60 text-emerald-300'
                    : benchStatus?.status === 'STALE'
                      ? 'bg-amber-950/50 border-amber-700/60 text-amber-300'
                      : 'bg-zinc-900 border-zinc-700 text-zinc-300'
                }`}
              >
                {benchStatus?.status || (bench ? 'VERIFIED' : 'NOT_EXECUTED')}
              </span>
            </div>

            {!bench ? (
              <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800/80 text-xs text-zinc-300 space-y-1">
                <div>{benchStatus?.message || 'Benchmark não executado ou não disponível.'}</div>
                <div className="text-[11px] font-mono text-zinc-500">
                  Execute: npx tsx scripts/run-intelligence-benchmark.ts
                </div>
              </div>
            ) : (
              <>
                {benchStatus?.isStale && (
                  <div className="p-3 rounded-xl bg-amber-950/40 border border-amber-800/60 text-xs text-amber-200 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>
                      Benchmark desatualizado ({benchStatus.staleReasons.join(', ')}). Reexecute{' '}
                      <code className="font-mono">npx tsx scripts/run-intelligence-benchmark.ts</code>.
                    </span>
                  </div>
                )}

                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-xs">
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">F1 SCORE</div>
                    <div className="text-base font-bold text-emerald-300 tabular-nums">{bench.f1Pct}%</div>
                    <div className="text-[10px] text-zinc-500">Baseline: {bench.baselineF1Pct}%</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">PRECISION</div>
                    <div className="text-base font-bold text-white tabular-nums">{bench.precisionPct}%</div>
                    <div className="text-[10px] text-zinc-500">False Merge: {bench.falseMergeRatePct}%</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">RECALL</div>
                    <div className="text-base font-bold text-sky-300 tabular-nums">{bench.recallPct}%</div>
                    <div className="text-[10px] text-zinc-500">Baseline: {bench.baselineRecallPct}%</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">MATRIZ (TP / FP)</div>
                    <div className="text-base font-bold text-white tabular-nums">
                      {bench.confusionMatrix?.tp ?? 0} / {bench.confusionMatrix?.fp ?? 0}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      FN: {bench.confusionMatrix?.fn ?? 0} · TN: {bench.confusionMatrix?.tn ?? 0}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">DATASET</div>
                    <div className="text-base font-bold text-white tabular-nums">
                      {bench.datasetVersion} ({bench.totalPairs})
                    </div>
                    <div className="text-[10px] text-zinc-500">Erros: {bench.errorsCount ?? 0}</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">INTEGRIDADE SHA</div>
                    <div className="text-[11px] font-mono text-zinc-200 truncate">
                      alg:{(bench.algorithmSha || '').slice(0, 10) || '—'}
                    </div>
                    <div className="text-[10px] font-mono text-zinc-500 truncate">
                      ds:{(bench.datasetHash || '').slice(0, 10) || '—'}
                    </div>
                  </div>
                </div>

                <div className="text-[11px] font-mono text-zinc-500 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Versão motor: {bench.algorithmVersion || 'V2.6.1.1'} · Executado em:{' '}
                    {formatShortDateTime(bench.executedAt)}
                  </span>
                  <span>
                    Dup. residual: {bench.residualDuplicatesRatePct ?? 0}% · Ambíguos: {bench.ambiguousRatePct ?? 0}%
                  </span>
                </div>
              </>
            )}
          </div>

          {/* SEÇÃO 3 — PROVEDORES & RESILIÊNCIA (429 / COOLDOWN / FALLBACK) */}
          <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Radio className="w-4 h-4 text-sky-400" />
                <span>3. Provedores de Notícias & Resiliência (HTTP 429 / Cooldown)</span>
              </div>
              <span className="text-[11px] font-mono text-zinc-400">
                NVIDIA NIM: {snapshot.environment.nvidiaConfigured ? 'Configurada' : 'Inativa (Fallback Determinístico)'}{' '}
                · Falha 24h: {snapshot.runsSummary24h.failureRate24h}%
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {(['gnews', 'newsapi', 'worldnews'] as const).map((pid) => {
                const ph = snapshot.providerHealth?.[pid];
                const label = pid === 'gnews' ? 'GNews' : pid === 'newsapi' ? 'NewsAPI' : 'WorldNews';
                const state = ph?.state || 'UNCONFIGURED';
                return (
                  <div key={pid} className="p-3.5 rounded-xl bg-zinc-950/70 border border-zinc-800 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white">{label}</span>
                      <span
                        className={`px-2 py-0.5 rounded-md border text-[10px] font-mono ${getProviderBadgeStyle(state)}`}
                      >
                        {state}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-[11px] font-mono text-zinc-400">
                      <div>
                        <div className="text-[10px] text-zinc-500">MATÉRIAS</div>
                        <div className="text-zinc-200">{ph?.articles24h ?? snapshot.providerUsage24h?.[pid] ?? 0}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-zinc-500">HTTP 429</div>
                        <div className={ph && ph.rateLimited429_24h > 0 ? 'text-amber-300' : 'text-zinc-200'}>
                          {ph?.rateLimited429_24h ?? 0}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-zinc-500">FALHAS / CACHE</div>
                        <div className="text-zinc-200">
                          {ph?.failures24h ?? 0} / {ph?.cacheHits24h ?? 0}
                        </div>
                      </div>
                    </div>
                    {ph?.state === 'COOLDOWN' && ph.nextAllowedAttemptAt && (
                      <div className="text-[11px] font-mono text-amber-300 bg-amber-950/30 border border-amber-800/40 rounded-lg px-2 py-1">
                        Cooldown até {formatShortDateTime(ph.nextAllowedAttemptAt)} ({ph.remainingCooldownSeconds}s)
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* SEÇÃO 4 — DIAGNÓSTICO & ALERTAS ACIONÁVEIS */}
          <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Activity className="w-4 h-4 text-emerald-400" />
                <span>4. Diagnóstico Operacional & Integridade</span>
              </div>
              {snapshot.diagnostics && (
                <span className="text-[11px] font-mono text-zinc-400">
                  Entidades ativas: {snapshot.diagnostics.entityCatalog.activeEntities}/
                  {snapshot.diagnostics.entityCatalog.totalEntities} · Aliases:{' '}
                  {snapshot.diagnostics.entityCatalog.aliasesLoaded} · Sem tópico:{' '}
                  {snapshot.diagnostics.integrity.eventsWithoutTopics}
                </span>
              )}
            </div>

            {!snapshot.diagnostics || snapshot.diagnostics.alerts.length === 0 ? (
              <div className="p-3.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 text-xs text-emerald-300 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>Sem alertas críticos ou anomalias operacionais pendentes no momento.</span>
              </div>
            ) : (
              <div className="space-y-2">
                {snapshot.diagnostics.alerts.map((al) => (
                  <div
                    key={al.code}
                    className={`p-3 rounded-xl border text-xs space-y-0.5 ${
                      al.severity === 'CRITICAL'
                        ? 'bg-red-950/30 border-red-800/60 text-red-200'
                        : al.severity === 'WARN'
                          ? 'bg-amber-950/30 border-amber-800/50 text-amber-200'
                          : 'bg-sky-950/30 border-sky-800/50 text-sky-200'
                    }`}
                  >
                    <div className="font-semibold">
                      [{al.severity}] {al.message}
                    </div>
                    <div className="text-[11px] opacity-80">Ação sugerida: {al.recommendation}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* SEÇÃO 5 — OBSERVABILIDADE DE FEEDS V2.7 (PII-FREE) */}
          <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <Activity className="w-4 h-4 text-sky-400" />
                <span>5. Observabilidade de Feeds V2.7 (Latência, Erros & Cursor)</span>
              </div>
              <span className="text-[11px] font-mono text-zinc-400">
                Janela: {snapshot.feedObservability?.windowHours ?? 24}h · Fonte:{' '}
                {snapshot.feedObservability?.source ?? 'in_memory_ring_buffer'} · Sem PII
              </span>
            </div>

            {!snapshot.feedObservability ? (
              <div className="p-3.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 text-xs text-zinc-400">
                Telemetria de feeds indisponível neste ambiente.
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-xs">
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">REQUISIÇÕES (24H)</div>
                    <div className="text-base font-bold text-white tabular-nums">
                      {snapshot.feedObservability.totalRequests24h}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      Cache: {snapshot.feedObservability.cacheHitRatePct}%
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">LATÊNCIA MÉDIA / P95</div>
                    <div className="text-base font-bold text-sky-300 tabular-nums">
                      {snapshot.feedObservability.overallAvgDurationMs}ms / {snapshot.feedObservability.overallP95DurationMs}ms
                    </div>
                    <div className="text-[10px] text-zinc-500">Alvo p95 &lt; 1200ms</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">TAXA DE ERRO</div>
                    <div
                      className={`text-base font-bold tabular-nums ${
                        snapshot.feedObservability.overallErrorRatePct >= 5 ? 'text-red-300' : 'text-emerald-300'
                      }`}
                    >
                      {snapshot.feedObservability.overallErrorRatePct}%
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      Fallbacks: {snapshot.feedObservability.fallbackCount24h}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">RESPOSTAS VAZIAS</div>
                    <div className="text-base font-bold text-white tabular-nums">
                      {snapshot.feedObservability.overallEmptyRatePct}%
                    </div>
                    <div className="text-[10px] text-zinc-500">Leitura de feeds</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">USO DE CURSOR</div>
                    <div className="text-base font-bold text-white tabular-nums">
                      {snapshot.feedObservability.cursorPaginationUsagePct}%
                    </div>
                    <div className="text-[10px] text-zinc-500">Paginação determinística</div>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800">
                    <div className="text-[10px] font-mono text-zinc-400">FALHAS DE PREFS</div>
                    <div
                      className={`text-base font-bold tabular-nums ${
                        snapshot.feedObservability.prefsFailureCount24h > 0 ? 'text-amber-300' : 'text-emerald-300'
                      }`}
                    >
                      {snapshot.feedObservability.prefsFailureCount24h}
                    </div>
                    <div className="text-[10px] text-zinc-500">Degradação parcial</div>
                  </div>
                </div>

                {snapshot.feedObservability.alerts.length > 0 && (
                  <div className="space-y-1.5">
                    {snapshot.feedObservability.alerts.map((al) => (
                      <div
                        key={al.code}
                        className={`p-2.5 rounded-xl border text-xs ${
                          al.severity === 'CRITICAL'
                            ? 'bg-red-950/30 border-red-800/60 text-red-200'
                            : 'bg-amber-950/30 border-amber-800/50 text-amber-200'
                        }`}
                      >
                        [{al.severity}] {al.message}
                      </div>
                    ))}
                  </div>
                )}

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-zinc-800 text-[11px] font-mono text-zinc-400">
                        <th className="py-2 pr-3">Modo</th>
                        <th className="py-2 pr-3">Req (24h)</th>
                        <th className="py-2 pr-3">Avg / P95</th>
                        <th className="py-2 pr-3">SQL Médio</th>
                        <th className="py-2 pr-3">Erros</th>
                        <th className="py-2 pr-3">Vazios</th>
                        <th className="py-2 pr-3">Cursor / Fallback</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-900 text-zinc-300 font-mono">
                      {snapshot.feedObservability.byMode.map((row) => (
                        <tr key={row.mode}>
                          <td className="py-2 pr-3 text-white">{row.mode}</td>
                          <td className="py-2 pr-3">{row.requests24h}</td>
                          <td className="py-2 pr-3">
                            {row.avgDurationMs}ms / {row.p95DurationMs}ms
                          </td>
                          <td className="py-2 pr-3">{row.avgSqlQueries}</td>
                          <td className={`py-2 pr-3 ${row.errorCount > 0 ? 'text-red-300' : 'text-zinc-400'}`}>
                            {row.errorCount} ({row.errorRatePct}%)
                          </td>
                          <td className="py-2 pr-3">
                            {row.emptyCount} ({row.emptyRatePct}%)
                          </td>
                          <td className="py-2 pr-3 text-zinc-400">
                            {row.cursorRequests} / {row.fallbackCount}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Fila Segura de Revisão Editorial (Casos Ambíguos) */}
          <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-white">
                <GitMerge className="w-4 h-4 text-amber-300" />
                <span>Fila de Revisão de Clusters Ambíguos</span>
              </div>
              <span className="text-xs font-mono text-zinc-400">
                {snapshot.pendingReviews.length} pendente(s)
              </span>
            </div>

            {snapshot.pendingReviews.length === 0 ? (
              <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800/80 text-xs text-zinc-400 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Nenhum caso ambíguo aguardando decisão humana no momento.</span>
              </div>
            ) : (
              <div className="space-y-3">
                {snapshot.pendingReviews.map((rev) => (
                  <div
                    key={rev.id}
                    className="p-4 rounded-xl bg-zinc-950/80 border border-zinc-800/90 space-y-3"
                  >
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-2">
                      <div className="space-y-1 min-w-0">
                        <div className="text-xs font-semibold text-white break-words">
                          Matéria nova: {rev.articleTitle}
                        </div>
                        <div className="text-xs text-zinc-400 break-words">
                          Evento candidato:{' '}
                          <span className="text-zinc-200">{rev.candidateEventTitle || rev.candidateEventId}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-zinc-400">
                          <span>Domínio: {rev.articleDomain || 'n/d'}</span>
                          <span>·</span>
                          <span>Similaridade: {(rev.similarityScore * 100).toFixed(0)}%</span>
                          <span>·</span>
                          <span>Confiança: {(rev.confidenceScore * 100).toFixed(0)}%</span>
                        </div>
                      </div>
                      {rev.articleUrl && (
                        <a
                          href={rev.articleUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] text-zinc-300 hover:text-white shrink-0"
                        >
                          <span>Abrir fonte</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>

                    {Array.isArray(rev.conflictFlags) && rev.conflictFlags.length > 0 && (
                      <div className="text-[11px] font-mono text-amber-300 bg-amber-950/30 border border-amber-800/40 rounded-lg px-2.5 py-1.5">
                        Alertas factuais: {rev.conflictFlags.join(' | ')}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={resolvingId === rev.id}
                        onClick={() => handleDecision(rev, 'APPROVE_LINK')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium transition cursor-pointer disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Vincular esta matéria ao evento</span>
                      </button>
                      <button
                        type="button"
                        disabled={resolvingId === rev.id}
                        onClick={() => handleDecision(rev, 'REJECT_SEPARATE')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium transition cursor-pointer disabled:opacity-50"
                      >
                        <Layers className="w-3.5 h-3.5" />
                        <span>Manter separados</span>
                      </button>
                      <button
                        type="button"
                        disabled={resolvingId === rev.id}
                        onClick={() => handleDecision(rev, 'DISMISS')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-400 text-xs transition cursor-pointer disabled:opacity-50"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        <span>Dispensar</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Últimas Execuções do Pipeline */}
          <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-3">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <Clock className="w-4 h-4 text-zinc-400" />
              <span>Execuções Recentes do Motor de Ingestão (V2.6+)</span>
            </div>
            {snapshot.recentRuns.length === 0 ? (
              <p className="text-xs text-zinc-500">Nenhuma execução V2.6+ registrada no histórico recente.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-zinc-800 text-[11px] font-mono text-zinc-400">
                      <th className="py-2 pr-3">Run ID</th>
                      <th className="py-2 pr-3">Recebidas / Válidas</th>
                      <th className="py-2 pr-3">Duplicatas</th>
                      <th className="py-2 pr-3">Eventos (Novos/Atu/Igual)</th>
                      <th className="py-2 pr-3">Entidades</th>
                      <th className="py-2 pr-3">SQL / Duração</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-900 text-zinc-300 font-mono">
                    {snapshot.recentRuns.slice(0, 10).map((run) => (
                      <tr key={run.runId}>
                        <td className="py-2 pr-3 text-white">{run.runId.slice(0, 18)}</td>
                        <td className="py-2 pr-3">
                          {run.articlesReceived} / {run.articlesValid}
                        </td>
                        <td className="py-2 pr-3 text-emerald-400">{run.duplicatesRemoved}</td>
                        <td className="py-2 pr-3">
                          {run.eventsCreated} / {run.eventsUpdated} / {run.eventsUnchanged}
                        </td>
                        <td className="py-2 pr-3 text-sky-300">{run.entityLinksCreated}</td>
                        <td className="py-2 pr-3 text-zinc-400">
                          {run.sqlQueriesCount} queries · {run.durationMs}ms
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
