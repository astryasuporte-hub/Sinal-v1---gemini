/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6 — Admin Intelligence Center UI (M09)
 * Painel operacional para qualidade editorial, telemetria de ingestão,
 * IA híbrida e fila segura de revisão de agrupamentos ambíguos.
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
} from 'lucide-react';
import {
  adminService,
  IntelligenceOpsSnapshotDto,
  IntelligenceReviewItemDto,
} from '../services/adminService';

export const AdminIntelligencePanel: React.FC = () => {
  const [snapshot, setSnapshot] = useState<IntelligenceOpsSnapshotDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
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

  return (
    <div className="space-y-6">
      <div className="p-5 rounded-2xl bg-[#0e1320] border border-[#182136] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-white font-semibold text-base">
            <Sparkles className="w-5 h-5 text-emerald-400" />
            <span>Intelligence Engine V2.6 — Saúde Editorial & Fila de Revisão</span>
          </div>
          <p className="text-xs text-zinc-400">
            Monitoramento de deduplicação, agrupamento multi-fonte, IA híbrida com fallback determinístico e revisão humana sem merge destrutivo.
          </p>
        </div>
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

      {snapshot && (
        <>
          {/* Métricas de Qualidade Editorial */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
            <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
              <div className="text-[11px] font-mono uppercase text-zinc-400">Acontecimentos (24h / Total)</div>
              <div className="text-xl font-bold text-white tabular-nums">
                {snapshot.catalogTotals.eventsLast24h} / {snapshot.catalogTotals.totalEvents}
              </div>
              <div className="text-[11px] text-zinc-500">
                {snapshot.catalogTotals.totalArticles} matérias persistidas
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
              <div className="text-[11px] font-mono uppercase text-zinc-400">Média de Fontes / Evento</div>
              <div className="text-xl font-bold text-white tabular-nums">
                {snapshot.catalogTotals.avgSourcesPerEvent}
              </div>
              <div className="text-[11px] text-zinc-500">
                Eventos sem fonte: {snapshot.catalogTotals.zeroSourceEvents}
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
              <div className="text-[11px] font-mono uppercase text-zinc-400">Duplicatas Barradas (24h)</div>
              <div className="text-xl font-bold text-emerald-400 tabular-nums">
                {snapshot.runsSummary24h.duplicatesRemoved24h}
              </div>
              <div className="text-[11px] text-zinc-500">
                {snapshot.runsSummary24h.runs24h} execuções · média {snapshot.runsSummary24h.avgDurationMs24h}ms
              </div>
            </div>

            <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-1">
              <div className="text-[11px] font-mono uppercase text-zinc-400">Fila Ambígua Pendente</div>
              <div className="text-xl font-bold text-amber-300 tabular-nums">
                {snapshot.catalogTotals.pendingReviews}
              </div>
              <div className="text-[11px] text-zinc-500">
                IA 24h: {snapshot.runsSummary24h.aiCalls24h} chamadas ({snapshot.runsSummary24h.aiFailures24h} fallbacks)
              </div>
            </div>
          </div>

          {/* Provedores Configurados (somente status booleano, zero segredos) */}
          <div className="p-4 rounded-2xl bg-[#0e1320] border border-[#182136] flex flex-wrap items-center gap-3 text-xs">
            <span className="font-mono uppercase text-[11px] text-zinc-400 mr-1">Sinais Server-Side:</span>
            <span className={snapshot.environment.nvidiaConfigured ? 'text-emerald-300' : 'text-zinc-500'}>
              NVIDIA NIM: {snapshot.environment.nvidiaConfigured ? 'Configurada' : 'Inativa (Fallback Determinístico)'}
            </span>
            <span className="text-zinc-700">·</span>
            <span className={snapshot.environment.gnewsConfigured ? 'text-emerald-300' : 'text-zinc-500'}>
              GNews: {snapshot.environment.gnewsConfigured ? 'Ativo' : 'Off'}
            </span>
            <span className="text-zinc-700">·</span>
            <span className={snapshot.environment.newsapiConfigured ? 'text-emerald-300' : 'text-zinc-500'}>
              NewsAPI: {snapshot.environment.newsapiConfigured ? 'Ativo' : 'Off'}
            </span>
            <span className="text-zinc-700">·</span>
            <span className={snapshot.environment.worldNewsConfigured ? 'text-emerald-300' : 'text-zinc-500'}>
              WorldNews: {snapshot.environment.worldNewsConfigured ? 'Ativo' : 'Off'}
            </span>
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
                          Evento candidato: <span className="text-zinc-200">{rev.candidateEventTitle || rev.candidateEventId}</span>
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
              <span>Execuções Recentes do Motor de Ingestão</span>
            </div>
            {snapshot.recentRuns.length === 0 ? (
              <p className="text-xs text-zinc-500">Nenhuma execução registrada no histórico recente.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-zinc-800 text-[11px] font-mono text-zinc-400">
                      <th className="py-2 pr-3">Run ID</th>
                      <th className="py-2 pr-3">Recebidas / Válidas</th>
                      <th className="py-2 pr-3">Duplicatas</th>
                      <th className="py-2 pr-3">Eventos (Novos/Atu/Igual)</th>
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
