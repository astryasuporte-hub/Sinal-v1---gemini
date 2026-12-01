/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useState, useCallback } from 'react';
import {
  Activity,
  AlertTriangle,
  Archive,
  Bell,
  CheckCircle2,
  Clock,
  Eye,
  Inbox,
  Lock,
  Mail,
  PauseCircle,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Users
} from 'lucide-react';
import {
  adminService,
  BriefingDryRunResultDto,
  BriefingOpsActionResultDto,
  BriefingOpsSnapshotDto,
  formatBriefingBlockedReason,
  formatOutboxErrorMessage,
  OutboxActionResultDto,
  OutboxOpsSnapshotDto
} from '../services/adminService';

const STATUS_BADGE_MAP: Record<string, { label: string; cls: string }> = {
  READY: { label: 'READY', cls: 'bg-zinc-800 text-zinc-100 border-zinc-600' },
  SENT: { label: 'SENT', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  COMPLETED: { label: 'COMPLETED', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  PROCESS: { label: 'PROCESS', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' },
  FAILED: { label: 'FAILED', cls: 'bg-red-500/15 text-red-300 border-red-500/40' },
  DEAD_LETTER: { label: 'DEAD_LETTER', cls: 'bg-red-500/20 text-red-200 border-red-500/50' },
  DEAD_LETTER_INVALID: { label: 'INVALID', cls: 'bg-red-500/20 text-red-200 border-red-500/50' },
  ERROR: { label: 'ERROR', cls: 'bg-red-500/20 text-red-200 border-red-500/50' },
  GENERATING: { label: 'GENERATING', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
  PROCESSING: { label: 'PROCESSING', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/40' },
  PENDING: { label: 'PENDING', cls: 'bg-zinc-900 text-zinc-300 border-zinc-700' },
  DISCARDED: { label: 'DISCARDED', cls: 'bg-zinc-900 text-zinc-400 border-zinc-700' },
  DISCARD_OBSOLETE: { label: 'OBSOLETO', cls: 'bg-zinc-900 text-zinc-400 border-zinc-700' },
  CANCELED: { label: 'CANCELED', cls: 'bg-zinc-900 text-zinc-500 border-zinc-800' },
};

type PendingConfirmation =
  | {
      type: 'discard_obsolete';
      matchedCount: number;
      preservedByEditorialCount: number;
      maxAgeHours: number;
      limit: number;
    }
  | { type: 'replay'; matchedCount: number; limit: number }
  | { type: 'process'; limit: number; maxAgeHours: number }
  | null;

export const AdminBriefingOpsPanel: React.FC = () => {
  const [snapshot, setSnapshot] = useState<BriefingOpsSnapshotDto | null>(null);
  const [outboxOps, setOutboxOps] = useState<OutboxOpsSnapshotDto | null>(null);
  const [outboxError, setOutboxError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [actionLimit, setActionLimit] = useState<number>(10);
  const [maxAgeHours, setMaxAgeHours] = useState<number>(72);
  const [runningAction, setRunningAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionResult, setActionResult] = useState<OutboxActionResultDto | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation>(null);

  const [dryRunType, setDryRunType] = useState<'AUTO' | 'MORNING' | 'EVENING'>('AUTO');
  const [dryRunRespectSchedule, setDryRunRespectSchedule] = useState<boolean>(true);
  const [dryRunMaxUsers, setDryRunMaxUsers] = useState<number>(25);
  const [isRunningBriefingDryRun, setIsRunningBriefingDryRun] = useState(false);
  const [briefingDryRunError, setBriefingDryRunError] = useState<string | null>(null);
  const [briefingDryRunResult, setBriefingDryRunResult] = useState<BriefingDryRunResultDto | null>(null);
  const [pilotConfirmOpen, setPilotConfirmOpen] = useState(false);
  const [isRunningAdminPilot, setIsRunningAdminPilot] = useState(false);

  const [schedulerConfirm, setSchedulerConfirm] = useState<
    'pause' | 'resume' | 'reset_cursor' | 'retry_failed_briefings' | null
  >(null);
  const [pauseReasonInput, setPauseReasonInput] = useState<string>(
    'Pausa preventiva acionada via Admin Center'
  );
  const [isRunningSchedulerAction, setIsRunningSchedulerAction] = useState(false);
  const [schedulerActionError, setSchedulerActionError] = useState<string | null>(null);
  const [schedulerActionResult, setSchedulerActionResult] =
    useState<BriefingOpsActionResultDto | null>(null);

  const handleExecuteSchedulerAction = async (
    action: 'pause' | 'resume' | 'reset_cursor' | 'retry_failed_briefings'
  ) => {
    setIsRunningSchedulerAction(true);
    setSchedulerActionError(null);
    const res = await adminService.runBriefingOpsAction({
      action,
      ...(action === 'pause' ? { reason: pauseReasonInput.trim() || undefined } : {}),
      ...(action === 'retry_failed_briefings' ? { confirm: true, dryRun: false, limit: 10 } : {}),
    });
    setIsRunningSchedulerAction(false);
    setSchedulerConfirm(null);
    if (!res.success || !res.result) {
      setSchedulerActionError(
        formatOutboxErrorMessage(res.error || 'Falha ao executar ação de governança do agendador.')
      );
      return;
    }
    setSchedulerActionResult(res.result);
    await loadSnapshot();
  };

  const handleRunBriefingDryRun = async () => {
    setIsRunningBriefingDryRun(true);
    setBriefingDryRunError(null);
    const res = await adminService.runBriefingDryRun({
      type: dryRunType,
      respectSchedule: dryRunRespectSchedule,
      maxUsers: dryRunMaxUsers,
    });
    setIsRunningBriefingDryRun(false);
    if (!res.success || !res.result) {
      setBriefingDryRunError(
        formatOutboxErrorMessage(res.error || 'Falha ao simular geração de briefings.')
      );
      return;
    }
    setBriefingDryRunResult(res.result);
  };

  const handleRunAdminPilot = async () => {
    setIsRunningAdminPilot(true);
    setBriefingDryRunError(null);
    const edition: 'MORNING' | 'EVENING' =
      dryRunType === 'EVENING' ? 'EVENING' : 'MORNING';
    const res = await adminService.runBriefingAdminPilot({ type: edition });
    setIsRunningAdminPilot(false);
    setPilotConfirmOpen(false);
    if (!res.success || !res.result) {
      setBriefingDryRunError(
        formatOutboxErrorMessage(res.error || 'Falha ao executar piloto administrativo.')
      );
      return;
    }
    setBriefingDryRunResult(res.result);
    void loadSnapshot();
  };

  const loadSnapshot = useCallback(async () => {
    setLoading(true);
    setError(null);
    setOutboxError(null);

    const [briefingRes, outboxRes] = await Promise.all([
      adminService.getBriefingOperationsSnapshot(),
      adminService.getOutboxOperationsSnapshot(15, 20),
    ]);

    if (!briefingRes.success || !briefingRes.snapshot) {
      setError(formatOutboxErrorMessage(briefingRes.error || 'Não foi possível carregar os dados operacionais.'));
      setLoading(false);
      return;
    }

    setSnapshot(briefingRes.snapshot);

    if (outboxRes.success && outboxRes.snapshot) {
      setOutboxOps(outboxRes.snapshot);
    } else {
      setOutboxError(formatOutboxErrorMessage(outboxRes.error || 'Telemetria detalhada da outbox indisponível.'));
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const executeOutboxAction = async (
    label: string,
    payload: Parameters<typeof adminService.runOutboxAdminAction>[0],
    options?: { clearConfirm?: boolean; refreshAfter?: boolean; openConfirmOnDryRun?: boolean }
  ) => {
    setRunningAction(label);
    setActionError(null);
    if (options?.clearConfirm) {
      setPendingConfirm(null);
    }

    const res = await adminService.runOutboxAdminAction(payload);
    setRunningAction(null);

    if (!res.success || !res.result) {
      setActionError(formatOutboxErrorMessage(res.error || 'Falha ao executar ação administrativa na outbox.'));
      return;
    }

    setActionResult(res.result);

    if (res.result.mode === 'discard_obsolete' && res.result.dryRun && options?.openConfirmOnDryRun) {
      const matched = Number(res.result.discardResult?.matchedCount || 0);
      const preserved = Number(res.result.discardResult?.preservedByEditorialCount || 0);
      if (matched > 0) {
        setPendingConfirm({
          type: 'discard_obsolete',
          matchedCount: matched,
          preservedByEditorialCount: preserved,
          maxAgeHours: res.result.discardResult?.maxAgeHours ?? maxAgeHours,
          limit: 100,
        });
      } else {
        setPendingConfirm(null);
      }
    } else if (res.result.mode === 'replay' && res.result.dryRun && options?.openConfirmOnDryRun) {
      const matched = Number(res.result.replayResult?.matchedCount || 0);
      if (matched > 0) {
        setPendingConfirm({
          type: 'replay',
          matchedCount: matched,
          limit: Math.min(25, actionLimit),
        });
      } else {
        setPendingConfirm(null);
      }
    }

    if (options?.refreshAfter) {
      await loadSnapshot();
    }
  };

  const outboxSummary = outboxOps?.summary || snapshot?.outboxSummary;
  const recentRuns = outboxOps?.recentRuns || [];

  const historicalDedupSkipped = recentRuns.reduce(
    (acc, run) => acc + Number(run.duplicatesSkipped ?? 0),
    0
  );
  const historicalPrefSkipped = recentRuns.reduce(
    (acc, run) => acc + Number(run.preferencesSkipped ?? 0),
    0
  );
  const historicalAccessSkipped = recentRuns.reduce(
    (acc, run) => acc + Number(run.accessBlockedSkipped ?? 0),
    0
  );
  const historicalFloodSkipped = recentRuns.reduce(
    (acc, run) => acc + Number(run.floodCappedSkipped ?? 0),
    0
  );

  return (
    <div className="p-4 sm:p-5 rounded-2xl bg-[#0e1320] border border-[#182136] space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-[#182136]">
        <div>
          <h3 className="text-sm sm:text-base font-bold text-white flex items-center gap-2">
            <Activity className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>Monitoramento Operacional — Briefings, Outbox & Notificações</span>
          </h3>
          <p className="text-xs text-zinc-400 mt-0.5">
            Histórico real de edições, telemetria da Notification Outbox, execuções do worker e fila de atenção (sem PII).
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadSnapshot()}
          disabled={loading}
          className="px-3.5 py-2 rounded-xl bg-[#141a2b] hover:bg-[#1a2238] border border-[#24304d] text-xs font-semibold text-zinc-100 inline-flex items-center gap-2 cursor-pointer transition disabled:opacity-50 self-start sm:self-auto"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>{loading ? 'Atualizando...' : 'Atualizar Telemetria'}</span>
        </button>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-950/30 border border-red-800/50 text-xs text-red-200 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-red-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {snapshot && (
        <>
          {/* Indicadores Principais */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-1">
              <div className="text-[11px] text-zinc-400 flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-zinc-400" />
                <span>Briefings (Sent / Ready)</span>
              </div>
              <div className="text-lg font-bold text-white font-mono tabular-nums">
                {snapshot.briefingsSummary.byStatus.SENT} / {snapshot.briefingsSummary.byStatus.READY}
              </div>
              <div className="text-[11px] text-zinc-500 font-mono tabular-nums">
                Total: {snapshot.briefingsSummary.total} · Falhas: {snapshot.briefingsSummary.byStatus.FAILED}
                {typeof snapshot.briefingsSummary.averageDurationMs === 'number' && snapshot.briefingsSummary.averageDurationMs > 0
                  ? ` · Média: ${snapshot.briefingsSummary.averageDurationMs}ms`
                  : ''}
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-1">
              <div className="text-[11px] text-zinc-400 flex items-center gap-1.5">
                <Bell className="w-3.5 h-3.5 text-zinc-400" />
                <span>Notificações Processadas</span>
              </div>
              <div className="text-lg font-bold text-white font-mono tabular-nums">
                {snapshot.notificationsSummary.totalProcessed}
              </div>
              <div className="text-[11px] text-zinc-500 font-mono tabular-nums">
                Não lidas: {snapshot.notificationsSummary.unreadTotal} · Briefings: {snapshot.notificationsSummary.briefingReadyCount}
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-1">
              <div className="text-[11px] text-zinc-400 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5 text-zinc-400" />
                <span>Destinatários Elegíveis</span>
              </div>
              <div className="text-lg font-bold text-white font-mono tabular-nums">
                {snapshot.schedulesSummary.recipientsWithEmailCount}
              </div>
              <div className="text-[11px] text-zinc-500 font-mono tabular-nums">
                E-mail M/N: {snapshot.schedulesSummary.eligibleMorningUsers}/{snapshot.schedulesSummary.eligibleEveningUsers}
                {' · '}App M/N: {snapshot.schedulesSummary.inAppMorningUsers ?? snapshot.schedulesSummary.eligibleMorningUsers}/{snapshot.schedulesSummary.inAppEveningUsers ?? snapshot.schedulesSummary.eligibleEveningUsers}
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-1">
              <div className="text-[11px] text-zinc-400 flex items-center gap-1.5">
                <ShieldCheck className="w-3.5 h-3.5 text-zinc-400" />
                <span>Prontidão do Ambiente</span>
              </div>
              <div className="flex flex-wrap gap-1.5 pt-1">
                <span className={`text-[10px] font-mono px-2 py-0.5 rounded border ${snapshot.environment.resendConfigured ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-amber-500/10 text-amber-300 border-amber-500/30'}`}>
                  {snapshot.environment.resendConfigured ? 'RESEND OK' : 'SEM RESEND_KEY'}
                </span>
                <span className={`text-[10px] font-mono px-2 py-0.5 rounded border ${snapshot.environment.resendWebhookSecretConfigured ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-zinc-800 text-zinc-400 border-zinc-700'}`}>
                  {snapshot.environment.resendWebhookSecretConfigured ? 'WEBHOOK OK' : 'SEM WEBHOOK_SEC'}
                </span>
                <span className={`text-[10px] font-mono px-2 py-0.5 rounded border ${snapshot.environment.cronSecretConfigured ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30' : 'bg-zinc-800 text-zinc-400 border-zinc-700'}`}>
                  {snapshot.environment.cronSecretConfigured ? 'CRON_SECRET OK' : 'SEM CRON_SECRET'}
                </span>
              </div>
              <div className="text-[10px] text-zinc-500 font-mono flex flex-wrap items-center gap-2 pt-0.5 tabular-nums">
                <span className="inline-flex items-center gap-1">
                  <Lock className="w-3 h-3" />
                  <span>Locks: {snapshot.environment.activeLocks.length}</span>
                </span>
                <span>
                  Worker: {snapshot.environment.outboxWorkerReady ? 'pronto' : 'aguardando CRON_SECRET'}
                </span>
              </div>
            </div>
          </div>

          {/* Métricas de Entrega Resend & Próxima Janela de Execução */}
          {(snapshot.resendSummary || snapshot.schedulesSummary.nextMorningRunUtc) && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] font-mono tabular-nums">
              {snapshot.resendSummary && (
                <div className="px-3.5 py-2.5 rounded-xl bg-[#0a0e17] border border-[#182136] flex flex-wrap items-center justify-between gap-2 text-zinc-300">
                  <span className="text-zinc-400">Entregas Resend:</span>
                  <span>
                    Aceitas {snapshot.resendSummary.accepted} · Entregues {snapshot.resendSummary.delivered} · Falhas {snapshot.resendSummary.failed} · Bounce {snapshot.resendSummary.bounced}
                  </span>
                </div>
              )}
              <div className="px-3.5 py-2.5 rounded-xl bg-[#0a0e17] border border-[#182136] flex flex-wrap items-center justify-between gap-2 text-zinc-300">
                <span className="text-zinc-400">Próxima Janela:</span>
                <span>
                  {snapshot.schedulesSummary.nextMorningRunUtc
                    ? `Manhã ${new Date(snapshot.schedulesSummary.nextMorningRunUtc).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`
                    : '—'}
                  {' · '}
                  {snapshot.schedulesSummary.nextEveningRunUtc
                    ? `Noite ${new Date(snapshot.schedulesSummary.nextEveningRunUtc).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`
                    : '—'}
                </span>
              </div>
            </div>
          )}

          {/* Estado do Agendador & Governança (V2.5.3) */}
          <div className="p-4 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-2.5 border-b border-[#182136]">
              <div>
                <h4 className="text-xs sm:text-sm font-bold text-white flex items-center gap-2">
                  <PauseCircle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>Estado do Agendador & Governança Automática</span>
                </h4>
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  Diagnóstico de flags do servidor (somente leitura), pausa emergencial, cursor de lote e recuperação de falhas.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span
                  className={`font-mono px-2 py-1 rounded border text-[10px] ${
                    snapshot.environment.schedulerStatus === 'PAUSED'
                      ? 'bg-red-500/15 text-red-200 border-red-500/40'
                      : snapshot.environment.schedulerStatus === 'FAILING'
                        ? 'bg-amber-500/15 text-amber-200 border-amber-500/40'
                        : snapshot.environment.schedulerStatus === 'READY'
                          ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/40'
                          : 'bg-sky-500/15 text-sky-200 border-sky-500/40'
                  }`}
                >
                  STATUS: {snapshot.environment.schedulerStatus || 'SIMULATION_ONLY'}
                </span>

                {snapshot.schedulerState?.paused ? (
                  <button
                    type="button"
                    disabled={isRunningSchedulerAction}
                    onClick={() => setSchedulerConfirm('resume')}
                    className="px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-xs font-medium text-emerald-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                  >
                    <Play className="w-3 h-3 text-emerald-300" />
                    <span>Retomar Agendador</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isRunningSchedulerAction}
                    onClick={() => setSchedulerConfirm('pause')}
                    className="px-2.5 py-1 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-xs font-medium text-amber-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                  >
                    <PauseCircle className="w-3.5 h-3.5 text-amber-300" />
                    <span>Pausar Agendador</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={isRunningSchedulerAction}
                  onClick={() => setSchedulerConfirm('retry_failed_briefings')}
                  className="px-2.5 py-1 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3 text-sky-400" />
                  <span>Reprocessar Briefings Falhos</span>
                </button>

                {snapshot.schedulerState?.hasPendingCursor && (
                  <button
                    type="button"
                    disabled={isRunningSchedulerAction}
                    onClick={() => setSchedulerConfirm('reset_cursor')}
                    className="px-2.5 py-1 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-xs font-medium text-zinc-300 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                  >
                    <span>Limpar Cursor</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] font-mono tabular-nums">
              <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                <div className="text-[10px] text-zinc-400">Flags do Servidor (Read-only)</div>
                <div className="text-zinc-200 mt-0.5">
                  Automação: <strong>{snapshot.environment.automationEnabled ? 'ON' : 'OFF (simulação)'}</strong>
                </div>
                <div className="text-[10px] text-zinc-400">
                  E-mail Resend: <strong>{snapshot.environment.emailDispatchEnabled ? 'ON' : 'BLOQUEADO'}</strong>
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                <div className="text-[10px] text-zinc-400">Última Execução Auto</div>
                <div className="text-zinc-200 mt-0.5">
                  {snapshot.schedulerState?.lastAutoStatus || 'SEM REGISTRO'}
                </div>
                <div className="text-[10px] text-zinc-400">
                  Falhas seguidas: {snapshot.schedulerState?.consecutiveFailures ?? 0} · Cursor:{' '}
                  {snapshot.schedulerState?.hasPendingCursor ? snapshot.schedulerState.cursorMask : 'livre'}
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                <div className="text-[10px] text-zinc-400">Resiliência (24h)</div>
                <div className="text-zinc-200 mt-0.5">
                  Cortes/Locks: {snapshot.briefingsSummary.interruptedRuns24h ?? 0} · Atrasados rec.:{' '}
                  {snapshot.briefingsSummary.missedRecovered24h ?? 0}
                </div>
                <div className="text-[10px] text-zinc-400">
                  Bloqueados janela/acesso: {snapshot.briefingsSummary.skippedDisabled24h ?? 0}
                </div>
              </div>

              <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                <div className="text-[10px] text-zinc-400">Atraso & Retries</div>
                <div className="text-zinc-200 mt-0.5">
                  Pendente antigo: {(snapshot.briefingsSummary.oldestOverdueAgeHours ?? 0).toFixed(1)}h
                </div>
                <div className="text-[10px] text-zinc-400">
                  E-mails p/ retry: {snapshot.briefingsSummary.retryableDeliveriesCount ?? 0}
                </div>
              </div>
            </div>

            {Array.isArray(snapshot.environment.configWarnings) &&
              snapshot.environment.configWarnings.length > 0 && (
                <div className="text-[10px] font-mono text-amber-200/90 flex flex-wrap gap-1.5">
                  <span className="text-zinc-400">Diagnóstico:</span>
                  {snapshot.environment.configWarnings.map((w) => (
                    <span
                      key={w}
                      className="px-1.5 py-0.5 rounded bg-amber-500/10 border border-amber-500/30"
                    >
                      {w}
                    </span>
                  ))}
                </div>
              )}

            {schedulerConfirm && (
              <div className="p-3 rounded-lg bg-amber-950/30 border border-amber-700/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="text-amber-100 space-y-1 flex-1">
                  {schedulerConfirm === 'pause' && (
                    <div className="space-y-1.5">
                      <div>
                        Confirmar <strong>pausa emergencial</strong> do agendador automático de briefings (dry-run continuará permitido)?
                      </div>
                      <input
                        type="text"
                        value={pauseReasonInput}
                        onChange={(e) => setPauseReasonInput(e.target.value)}
                        placeholder="Motivo da pausa operacional"
                        className="w-full max-w-md bg-[#0c111d] border border-[#24304d] rounded px-2 py-1 text-[11px] text-zinc-200"
                      />
                    </div>
                  )}
                  {schedulerConfirm === 'resume' && (
                    <div>
                      Confirmar <strong>retomada</strong> do estado operacional do agendador? (A execução real continua sujeita às flags de ambiente do servidor.)
                    </div>
                  )}
                  {schedulerConfirm === 'reset_cursor' && (
                    <div>
                      Confirmar limpeza do cursor de paginação pendente? O próximo ciclo iniciará do começo da fila ordenada.
                    </div>
                  )}
                  {schedulerConfirm === 'retry_failed_briefings' && (
                    <div>
                      Confirmar reprocessamento seguro de até 10 briefings em <strong>FAILED</strong> / <strong>GENERATING</strong> travados (somente in-app, <code className="font-mono">sendEmail=false</code>)?
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isRunningSchedulerAction}
                    onClick={() => setSchedulerConfirm(null)}
                    className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={isRunningSchedulerAction}
                    onClick={() => void handleExecuteSchedulerAction(schedulerConfirm)}
                    className="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs cursor-pointer disabled:opacity-50"
                  >
                    {isRunningSchedulerAction ? 'Executando...' : 'Confirmar Ação'}
                  </button>
                </div>
              </div>
            )}

            {schedulerActionError && (
              <div className="p-2.5 rounded-lg bg-red-950/30 border border-red-800/50 text-xs text-red-200 flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>{schedulerActionError}</span>
              </div>
            )}

            {schedulerActionResult && (
              <div className="p-2.5 rounded-lg bg-[#111625] border border-[#24304d] text-[11px] font-mono text-zinc-200 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Ação aplicada: <strong>{schedulerActionResult.action}</strong>
                  {schedulerActionResult.action === 'retry_failed_briefings'
                    ? ` · elegíveis ${schedulerActionResult.matchedCount ?? 0} · recuperados ${schedulerActionResult.recovered ?? 0} · falhas ${schedulerActionResult.failed ?? 0}`
                    : schedulerActionResult.schedulerState
                      ? ` · pausado: ${schedulerActionResult.schedulerState.paused ? 'sim' : 'não'}`
                      : ''}
                </span>
                {schedulerActionResult.schedulerState?.pauseReason && (
                  <span className="text-amber-300">{schedulerActionResult.schedulerState.pauseReason}</span>
                )}
              </div>
            )}
          </div>

          {/* Simulador Dry-Run do Briefing Engine (V2.5.2) */}
          <div className="p-4 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-3">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-2.5 border-b border-[#182136]">
              <div>
                <h4 className="text-xs sm:text-sm font-bold text-white flex items-center gap-2">
                  <Eye className="w-4 h-4 text-sky-400 shrink-0" />
                  <span>Briefing Engine — Simulação Segura (Dry-Run)</span>
                </h4>
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  Valida elegibilidade por fuso horário, preferências, eventos reais e seleção editorial sem gravar no banco e sem enviar e-mails.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <select
                  aria-label="Edição da simulação"
                  value={dryRunType}
                  onChange={(e) => setDryRunType(e.target.value as 'AUTO' | 'MORNING' | 'EVENING')}
                  className="bg-[#111625] border border-[#24304d] rounded-lg px-2 py-1 text-zinc-200 font-mono"
                >
                  <option value="AUTO">AUTO (por fuso)</option>
                  <option value="MORNING">MORNING</option>
                  <option value="EVENING">EVENING</option>
                </select>

                <select
                  aria-label="Limite de usuários na simulação"
                  value={dryRunMaxUsers}
                  onChange={(e) => setDryRunMaxUsers(Number(e.target.value) || 25)}
                  className="bg-[#111625] border border-[#24304d] rounded-lg px-2 py-1 text-zinc-200 font-mono"
                >
                  <option value={10}>10 usuários</option>
                  <option value={25}>25 usuários</option>
                  <option value={50}>50 usuários</option>
                </select>

                <label className="inline-flex items-center gap-1.5 text-zinc-300 font-mono cursor-pointer px-2 py-1 rounded-lg bg-[#111625] border border-[#24304d]">
                  <input
                    type="checkbox"
                    checked={dryRunRespectSchedule}
                    onChange={(e) => setDryRunRespectSchedule(e.target.checked)}
                    className="accent-sky-400"
                  />
                  <span>Respeitar janela/fds</span>
                </label>

                <button
                  type="button"
                  disabled={isRunningBriefingDryRun || isRunningAdminPilot}
                  onClick={() => void handleRunBriefingDryRun()}
                  className="px-3 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-xs font-semibold text-sky-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                >
                  <Eye className="w-3.5 h-3.5 text-sky-300" />
                  <span>{isRunningBriefingDryRun ? 'Simulando...' : 'Simular Geração (Dry-Run)'}</span>
                </button>

                <button
                  type="button"
                  disabled={isRunningBriefingDryRun || isRunningAdminPilot}
                  onClick={() => setPilotConfirmOpen((v) => !v)}
                  className="px-2.5 py-1.5 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                >
                  <Play className="w-3 h-3 text-emerald-400" />
                  <span>Piloto Admin (1 conta)</span>
                </button>
              </div>
            </div>

            {pilotConfirmOpen && (
              <div className="p-3 rounded-lg bg-emerald-950/25 border border-emerald-700/45 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="text-emerald-100 space-y-0.5">
                  <div>
                    Executar <strong>Piloto Controlado</strong> para <strong>apenas a sua conta administrativa autenticada</strong> (edição{' '}
                    <strong>{dryRunType === 'EVENING' ? 'EVENING' : 'MORNING'}</strong>, com <code className="font-mono">sendEmail=false</code>)?
                  </div>
                  <div className="text-[11px] text-emerald-200/80">
                    Nenhuma outra conta recebe notificações, nenhum e-mail é disparado e a outbox antiga permanece intocada.
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={isRunningAdminPilot}
                    onClick={() => setPilotConfirmOpen(false)}
                    className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    disabled={isRunningAdminPilot}
                    onClick={() => void handleRunAdminPilot()}
                    className="px-3 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer disabled:opacity-50"
                  >
                    {isRunningAdminPilot ? 'Gerando piloto...' : 'Confirmar Piloto Admin'}
                  </button>
                </div>
              </div>
            )}

            {briefingDryRunError && (
              <div className="p-2.5 rounded-lg bg-red-950/30 border border-red-800/50 text-xs text-red-200 flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>{briefingDryRunError}</span>
              </div>
            )}

            {briefingDryRunResult && (
              <div className="p-3.5 rounded-xl bg-[#111625] border border-[#24304d] space-y-3 text-xs">
                {/* Confirmação Explícita de Zero Efeitos Colaterais */}
                <div
                  className={`p-2.5 rounded-lg border flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] ${
                    briefingDryRunResult.dryRun
                      ? 'bg-sky-950/35 border-sky-700/45 text-sky-100'
                      : 'bg-emerald-950/35 border-emerald-700/45 text-emerald-100'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <ShieldCheck
                      className={`w-4 h-4 shrink-0 ${
                        briefingDryRunResult.dryRun ? 'text-sky-400' : 'text-emerald-400'
                      }`}
                    />
                    <span>
                      {briefingDryRunResult.dryRun
                        ? 'Simulação concluída com segurança: nada foi gravado no banco e nenhum e-mail foi enviado.'
                        : 'Piloto administrativo executado (sendEmail=false): edição gerada apenas para a conta admin autorizada, zero e-mails enviados.'}
                    </span>
                  </div>
                  <span className="font-mono text-[10px] opacity-80 shrink-0 tabular-nums">
                    {briefingDryRunResult.type} · {briefingDryRunResult.localDate || 'fuso local'} ·{' '}
                    {briefingDryRunResult.durationMs ?? 0}ms
                  </span>
                </div>

                {/* Grade de Diagnóstico (7 Requisitos de Homologação) */}
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 font-mono tabular-nums">
                  <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236]">
                    <div className="text-[10px] text-zinc-400">Considerados</div>
                    <div className="text-base font-bold text-white">
                      {briefingDryRunResult.consideredUsers ?? briefingDryRunResult.eligibleUsers ?? 0}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      {briefingDryRunResult.mode === 'SINGLE_USER' ? 'conta admin' : 'contas analisadas'}
                    </div>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236]">
                    <div className="text-[10px] text-zinc-400">Elegíveis</div>
                    <div className="text-base font-bold text-emerald-300">
                      {briefingDryRunResult.eligibleUsers ?? 0}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      {briefingDryRunResult.stoppedByTimeBudget ? 'corte 45s' : 'aptos no ciclo'}
                    </div>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236]">
                    <div className="text-[10px] text-zinc-400">Bloqueados</div>
                    <div className="text-base font-bold text-amber-300">
                      {briefingDryRunResult.blockedUsers ?? 0}
                    </div>
                    <div className="text-[10px] text-zinc-500">acesso/janela/canal</div>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236]">
                    <div className="text-[10px] text-zinc-400">Acontecimentos</div>
                    <div className="text-base font-bold text-sky-300">
                      {briefingDryRunResult.selectedEventsCount ?? 0}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      pool real: {briefingDryRunResult.poolEventsCount ?? 0}
                    </div>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236]">
                    <div className="text-[10px] text-zinc-400">
                      {briefingDryRunResult.dryRun ? 'Briefings a Gerar' : 'Briefings Gerados'}
                    </div>
                    <div className="text-base font-bold text-white">
                      {(briefingDryRunResult.ready ?? 0) + (briefingDryRunResult.sent ?? 0)}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      dup: {briefingDryRunResult.skippedDuplicates ?? 0} · vazio: {briefingDryRunResult.skippedNoEvents ?? 0}
                    </div>
                  </div>

                  <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236]">
                    <div className="text-[10px] text-zinc-400">Falhas</div>
                    <div
                      className={`text-base font-bold ${
                        (briefingDryRunResult.failed ?? 0) > 0 ? 'text-red-300' : 'text-emerald-300'
                      }`}
                    >
                      {briefingDryRunResult.failed ?? 0}
                    </div>
                    <div className="text-[10px] text-zinc-500">
                      e-mails: {briefingDryRunResult.emailsDispatched ?? 0} · DB:{' '}
                      {briefingDryRunResult.persisted ? 'gravado' : '0 escritas'}
                    </div>
                  </div>
                </div>

                {/* Motivos de Bloqueio (Sem PII) */}
                {briefingDryRunResult.blockedReasons &&
                  Object.keys(briefingDryRunResult.blockedReasons).length > 0 && (
                    <div className="p-2.5 rounded-lg bg-[#0c111d] border border-[#1a2236] space-y-1.5">
                      <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-400">
                        Motivos de bloqueio/filtragem (sem PII)
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {Object.entries(briefingDryRunResult.blockedReasons).map(([reasonKey, count]) => (
                          <span
                            key={reasonKey}
                            className="text-[11px] font-mono px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-200 tabular-nums"
                          >
                            {formatBriefingBlockedReason(reasonKey)}: <strong>{count}</strong>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                {/* Alerta de Falha de Execução */}
                {(briefingDryRunResult.failed ?? 0) > 0 && (
                  <div className="p-2.5 rounded-lg bg-red-950/30 border border-red-800/50 text-[11px] text-red-200 space-y-1">
                    <div className="font-semibold flex items-center gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                      <span>
                        {briefingDryRunResult.failed} execução(ões) falharam durante a simulação:
                      </span>
                    </div>
                    {Array.isArray(briefingDryRunResult.failedErrors) &&
                      briefingDryRunResult.failedErrors.map((errLine, idx) => (
                        <div key={idx} className="font-mono text-[10px] text-red-300 break-words">
                          {errLine}
                        </div>
                      ))}
                  </div>
                )}
              </div>
            )}

            {((snapshot.briefingsSummary.recentFailedBriefings?.length ?? 0) > 0 ||
              (snapshot.resendSummary?.recentFailedDeliveries?.length ?? 0) > 0) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[11px] font-mono tabular-nums pt-1">
                {(snapshot.briefingsSummary.recentFailedBriefings?.length ?? 0) > 0 && (
                  <div className="p-2.5 rounded-lg bg-red-950/20 border border-red-900/40 space-y-1">
                    <div className="text-red-300 font-bold">Falhas / Travados Recentes (Briefings)</div>
                    {snapshot.briefingsSummary.recentFailedBriefings!.slice(0, 5).map((fb) => (
                      <div key={fb.id} className="text-zinc-300 flex items-center justify-between gap-2">
                        <span>{fb.type} · {fb.localDate || '--'}</span>
                        <span className="text-red-300">{fb.status}</span>
                      </div>
                    ))}
                  </div>
                )}
                {(snapshot.resendSummary?.recentFailedDeliveries?.length ?? 0) > 0 && (
                  <div className="p-2.5 rounded-lg bg-amber-950/20 border border-amber-900/40 space-y-1">
                    <div className="text-amber-300 font-bold">Falhas / Retries Resend (Sem PII)</div>
                    {snapshot.resendSummary!.recentFailedDeliveries!.slice(0, 5).map((fd, idx) => (
                      <div key={`${fd.briefingId}_${idx}`} className="text-zinc-300 flex items-center justify-between gap-2">
                        <span className="truncate">{fd.editionType} · HTTP {fd.lastHttpStatus ?? '--'} · {fd.attemptCount}x</span>
                        <span className="text-amber-300 shrink-0">{fd.status}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Central de Notificações & Notification Outbox (V2.5.1) */}
          <div className="p-4 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-4">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-[#182136]">
              <div>
                <h4 className="text-xs sm:text-sm font-bold text-white flex items-center gap-2">
                  <Inbox className="w-4 h-4 text-emerald-400 shrink-0" />
                  <span>Notification Outbox — Central de Notificações</span>
                </h4>
                <p className="text-[11px] text-zinc-400 mt-0.5">
                  Inspeção sem efeitos colaterais (Dry-Run), proteção editorial de relevância e confirmação obrigatória com registro de auditoria.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <label className="inline-flex items-center gap-1.5 text-zinc-400 font-mono">
                  <span>Lote:</span>
                  <select
                    value={actionLimit}
                    onChange={(e) => setActionLimit(Number(e.target.value) || 10)}
                    className="bg-[#111625] border border-[#24304d] rounded-lg px-2 py-1 text-zinc-200 font-mono"
                  >
                    <option value={5}>5</option>
                    <option value={10}>10</option>
                    <option value={15}>15</option>
                    <option value={25}>25</option>
                  </select>
                </label>

                <label className="inline-flex items-center gap-1.5 text-zinc-400 font-mono">
                  <span>Janela obsoletos &gt;</span>
                  <select
                    value={maxAgeHours}
                    onChange={(e) => setMaxAgeHours(Number(e.target.value) || 72)}
                    className="bg-[#111625] border border-[#24304d] rounded-lg px-2 py-1 text-zinc-200 font-mono"
                  >
                    <option value={24}>24h</option>
                    <option value={48}>48h</option>
                    <option value={72}>72h</option>
                    <option value={120}>120h</option>
                  </select>
                </label>

                <button
                  type="button"
                  disabled={loading || Boolean(runningAction)}
                  onClick={() => void loadSnapshot()}
                  className="px-2.5 py-1 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-[11px] font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
                  <span>Atualizar estatísticas</span>
                </button>
              </div>
            </div>

            {outboxError && (
              <div className="p-2.5 rounded-lg bg-amber-950/30 border border-amber-800/40 text-[11px] text-amber-200 flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>{outboxError}</span>
              </div>
            )}

            {outboxSummary && (
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 font-mono tabular-nums">
                <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                  <div className="text-[10px] text-zinc-400">Pendentes</div>
                  <div className="text-base font-bold text-white">{outboxSummary.pending}</div>
                  <div className="text-[10px] text-zinc-500">
                    Mais antigo: {Number(outboxSummary.oldestPendingAgeHours ?? 0).toFixed(1)}h
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                  <div className="text-[10px] text-zinc-400">Processando</div>
                  <div className="text-base font-bold text-amber-300">{outboxSummary.processing}</div>
                  <div className="text-[10px] text-zinc-500">
                    Expirados: {outboxSummary.staleProcessing ?? 0}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                  <div className="text-[10px] text-zinc-400">Concluídos</div>
                  <div className="text-base font-bold text-emerald-300">{outboxSummary.completed}</div>
                  <div className="text-[10px] text-zinc-500">Notificações: {snapshot.notificationsSummary.totalProcessed}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                  <div className="text-[10px] text-zinc-400">Falhas (Retry)</div>
                  <div className="text-base font-bold text-orange-300">{outboxSummary.failed}</div>
                  <div className="text-[10px] text-zinc-500">Aguardando backoff</div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                  <div className="text-[10px] text-zinc-400">Dead-Letter</div>
                  <div className="text-base font-bold text-red-300">{outboxSummary.deadLetter}</div>
                  <div className="text-[10px] text-zinc-500">Requer revisão</div>
                </div>
                <div className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236]">
                  <div className="text-[10px] text-zinc-400">Descartados</div>
                  <div className="text-base font-bold text-zinc-300">{outboxSummary.discarded ?? 0}</div>
                  <div className="text-[10px] text-zinc-500">Arquivados (auditável)</div>
                </div>
              </div>
            )}

            {/* Estatísticas de Deduplicação & Filtragem por Preferências / Elegibilidade */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[11px] font-mono tabular-nums">
              <div className="p-3 rounded-lg bg-[#111625] border border-[#1a2236] space-y-1">
                <div className="text-[10px] text-zinc-400 uppercase tracking-wider">
                  Deduplicação & Idempotência
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-200">
                  <span>Duplicatas evitadas (histórico): <strong>{historicalDedupSkipped}</strong></span>
                  <span>Última simulação/lote: <strong>{actionResult?.duplicatesSkipped ?? 0}</strong></span>
                </div>
                <div className="text-[10px] text-zinc-500">
                  Chave única por usuário, tipo, evento e revisão + outbox dedup_key.
                </div>
              </div>

              <div className="p-3 rounded-lg bg-[#111625] border border-[#1a2236] space-y-1">
                <div className="text-[10px] text-zinc-400 uppercase tracking-wider">
                  Filtragem por Preferências, Acesso & Anti-Flood
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-zinc-200">
                  <span>Preferências: <strong>{historicalPrefSkipped}</strong> (+{actionResult?.preferencesSkipped ?? 0})</span>
                  <span>Acesso/Trial: <strong>{historicalAccessSkipped}</strong> (+{actionResult?.accessBlockedSkipped ?? 0})</span>
                  <span>Anti-Flood: <strong>{historicalFloodSkipped}</strong> (+{actionResult?.floodCappedSkipped ?? 0})</span>
                </div>
                <div className="text-[10px] text-zinc-500">
                  Proteção editorial ativa no descarte ({actionResult?.editorialProtectedCount ?? actionResult?.discardResult?.preservedByEditorialCount ?? 0} protegidos na última verificação).
                </div>
              </div>
            </div>

            {/* Barra dos 5 Controles de Ação da Fila (+ Atualizar estatísticas acima = 6 controles) */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={Boolean(runningAction)}
                onClick={() =>
                  void executeOutboxAction(
                    'preview',
                    {
                      mode: 'preview',
                      dryRun: true,
                      limit: actionLimit,
                      maxAgeHours,
                    },
                    { clearConfirm: true }
                  )
                }
                className="px-3 py-1.5 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
              >
                <Eye className="w-3.5 h-3.5 text-emerald-400" />
                <span>{runningAction === 'preview' ? 'Simulando...' : 'Pré-visualizar'}</span>
              </button>

              <button
                type="button"
                disabled={Boolean(runningAction)}
                onClick={() =>
                  void executeOutboxAction(
                    'discard_dry',
                    {
                      mode: 'discard_obsolete',
                      dryRun: true,
                      maxAgeHours,
                      limit: 100,
                    },
                    { clearConfirm: true }
                  )
                }
                className="px-3 py-1.5 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
              >
                <Archive className="w-3.5 h-3.5 text-amber-400" />
                <span>{runningAction === 'discard_dry' ? 'Simulando...' : 'Simular descarte'}</span>
              </button>

              <button
                type="button"
                disabled={Boolean(runningAction)}
                onClick={() =>
                  setPendingConfirm({
                    type: 'process',
                    limit: Math.min(15, actionLimit),
                    maxAgeHours,
                  })
                }
                className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-xs font-medium text-emerald-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5 text-emerald-300" />
                <span>Processar lote</span>
              </button>

              <button
                type="button"
                disabled={Boolean(runningAction)}
                onClick={() =>
                  void executeOutboxAction(
                    'replay_dry',
                    {
                      mode: 'replay',
                      dryRun: true,
                      includeFailed: true,
                      includeDeadLetter: true,
                      limit: Math.min(25, actionLimit),
                    },
                    { openConfirmOnDryRun: true }
                  )
                }
                className="px-3 py-1.5 rounded-lg bg-[#141a2b] hover:bg-[#1b233a] border border-[#273454] text-xs font-medium text-zinc-100 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5 text-sky-400" />
                <span>{runningAction === 'replay_dry' ? 'Verificando...' : 'Reprocessar falhas'}</span>
              </button>

              <button
                type="button"
                disabled={Boolean(runningAction)}
                onClick={() =>
                  void executeOutboxAction(
                    'discard_confirm',
                    {
                      mode: 'discard_obsolete',
                      dryRun: true,
                      maxAgeHours,
                      limit: 100,
                    },
                    { openConfirmOnDryRun: true }
                  )
                }
                className="px-3 py-1.5 rounded-lg bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/40 text-xs font-medium text-amber-200 inline-flex items-center gap-1.5 cursor-pointer transition disabled:opacity-50"
              >
                <Archive className="w-3.5 h-3.5 text-amber-300" />
                <span>{runningAction === 'discard_confirm' ? 'Auditando...' : 'Descartar obsoletos'}</span>
              </button>
            </div>

            {/* Banner de Confirmação Explícita antes de Mutação */}
            {pendingConfirm && (
              <div className="p-3 rounded-lg bg-amber-950/30 border border-amber-700/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="text-amber-100 space-y-0.5">
                  {pendingConfirm.type === 'discard_obsolete' && (
                    <div>
                      Auditoria prévia encontrou <strong>{pendingConfirm.matchedCount}</strong> item(ns) elegível(is) para descarte (&gt;{' '}
                      <strong>{pendingConfirm.maxAgeHours}h</strong>, máx <strong>{pendingConfirm.limit}</strong> por ação) e preservou{' '}
                      <strong>{pendingConfirm.preservedByEditorialCount}</strong> item(ns) por relevância editorial. Confirmar arquivamento seguro para{' '}
                      <code className="font-mono">DISCARDED</code> com registro de auditoria?
                    </div>
                  )}
                  {pendingConfirm.type === 'replay' && (
                    <div>
                      Verificação encontrou <strong>{pendingConfirm.matchedCount}</strong> item(ns) em FAILED/DEAD_LETTER (máximo de{' '}
                      <strong>{pendingConfirm.limit}</strong> item(ns) neste lote). Confirmar reenfileiramento com auditoria em{' '}
                      <code className="font-mono">internal.outbox_job_runs</code>?
                    </div>
                  )}
                  {pendingConfirm.type === 'process' && (
                    <div>
                      Confirmar processamento controlado de no máximo <strong>{pendingConfirm.limit}</strong> item(ns) (1 lote, proteção editorial acima de{' '}
                      <strong>{pendingConfirm.maxAgeHours}h</strong>, anti-flood ativo e auditoria em <code className="font-mono">internal.outbox_job_runs</code>)?
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setPendingConfirm(null)}
                    className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs cursor-pointer"
                  >
                    Cancelar
                  </button>
                  {pendingConfirm.type === 'discard_obsolete' && (
                    <button
                      type="button"
                      disabled={Boolean(runningAction)}
                      onClick={() =>
                        void executeOutboxAction(
                          'discard_apply',
                          {
                            mode: 'discard_obsolete',
                            dryRun: false,
                            maxAgeHours: pendingConfirm.maxAgeHours,
                            limit: pendingConfirm.limit,
                          },
                          { clearConfirm: true, refreshAfter: true }
                        )
                      }
                      className="px-3 py-1 rounded bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs cursor-pointer disabled:opacity-50"
                    >
                      Confirmar Arquivamento
                    </button>
                  )}
                  {pendingConfirm.type === 'replay' && (
                    <button
                      type="button"
                      disabled={Boolean(runningAction)}
                      onClick={() =>
                        void executeOutboxAction(
                          'replay_apply',
                          {
                            mode: 'replay',
                            dryRun: false,
                            includeFailed: true,
                            includeDeadLetter: true,
                            limit: pendingConfirm.limit,
                          },
                          { clearConfirm: true, refreshAfter: true }
                        )
                      }
                      className="px-3 py-1 rounded bg-sky-500 hover:bg-sky-400 text-zinc-950 font-semibold text-xs cursor-pointer disabled:opacity-50"
                    >
                      Confirmar Replay
                    </button>
                  )}
                  {pendingConfirm.type === 'process' && (
                    <button
                      type="button"
                      disabled={Boolean(runningAction)}
                      onClick={() =>
                        void executeOutboxAction(
                          'process_apply',
                          {
                            mode: 'process',
                            dryRun: false,
                            limit: pendingConfirm.limit,
                            maxBatches: 1,
                            maxAgeHours: pendingConfirm.maxAgeHours,
                          },
                          { clearConfirm: true, refreshAfter: true }
                        )
                      }
                      className="px-3 py-1 rounded bg-emerald-500 hover:bg-emerald-400 text-zinc-950 font-semibold text-xs cursor-pointer disabled:opacity-50"
                    >
                      Confirmar Lote Piloto
                    </button>
                  )}
                </div>
              </div>
            )}

            {actionError && (
              <div className="p-2.5 rounded-lg bg-red-950/30 border border-red-800/50 text-xs text-red-200 flex items-center gap-2">
                <AlertTriangle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                <span>{actionError}</span>
              </div>
            )}

            {/* Resultado Estruturado da Última Ação */}
            {actionResult && (
              <div className="p-3 rounded-lg bg-[#111625] border border-[#24304d] space-y-2 text-[11px] font-mono tabular-nums">
                <div className="flex flex-wrap items-center justify-between gap-2 text-zinc-200">
                  <span>
                    Última ação: <strong>{actionResult.mode}</strong> ·{' '}
                    {actionResult.dryRun ? 'DRY-RUN (sem escrita)' : 'APLICADA'}
                  </span>
                  <span className="text-zinc-400">
                    Histórico salvo: {actionResult.runRecorded ? 'sim' : 'pendente'}
                  </span>
                </div>

                {actionResult.discardResult && (
                  <div className="text-zinc-300 flex flex-wrap gap-x-3 gap-y-0.5">
                    <span>
                      Elegíveis descarte (&gt;{actionResult.discardResult.maxAgeHours}h):{' '}
                      {actionResult.discardResult.matchedCount}
                    </span>
                    <span>Arquivados: {actionResult.discardResult.discardedCount}</span>
                    <span>
                      Protegidos por relevância editorial:{' '}
                      {actionResult.discardResult.preservedByEditorialCount ?? 0}
                    </span>
                  </div>
                )}

                {actionResult.replayResult && (
                  <div className="text-zinc-300">
                    Elegíveis p/ replay: {actionResult.replayResult.matchedCount} · Reenfileirados:{' '}
                    {actionResult.replayResult.requeuedCount}
                  </div>
                )}

                {(actionResult.mode === 'preview' || actionResult.mode === 'process') && (
                  <div className="text-zinc-300 flex flex-wrap gap-x-3 gap-y-1">
                    <span>Claimed: {actionResult.claimed ?? 0}</span>
                    <span>Completed: {actionResult.completed ?? 0}</span>
                    <span>Alertas gerados: {actionResult.notificationsCreated ?? 0}</span>
                    <span>Dup: {actionResult.duplicatesSkipped ?? 0}</span>
                    <span>Pref: {actionResult.preferencesSkipped ?? 0}</span>
                    <span>Bloq. Acesso: {actionResult.accessBlockedSkipped ?? 0}</span>
                    <span>Anti-Flood: {actionResult.floodCappedSkipped ?? 0}</span>
                    <span>Obsoletos: {actionResult.discarded ?? 0}</span>
                    <span>Prot. Editorial: {actionResult.editorialProtectedCount ?? 0}</span>
                    <span>DLQ: {actionResult.deadLettered ?? 0}</span>
                  </div>
                )}

                {Array.isArray(actionResult.errors) && actionResult.errors.length > 0 && (
                  <div className="text-red-300 text-[10px] space-y-0.5">
                    {actionResult.errors.slice(0, 5).map((errText, idx) => (
                      <div key={idx}>{formatOutboxErrorMessage(errText)}</div>
                    ))}
                  </div>
                )}

                {Array.isArray(actionResult.previewItems) && actionResult.previewItems.length > 0 && (
                  <div className="pt-2 border-t border-[#1e2842] space-y-1.5 max-h-48 overflow-y-auto pr-1">
                    {actionResult.previewItems.map((item) => {
                      const badge = STATUS_BADGE_MAP[item.predictedOutcome] || STATUS_BADGE_MAP.PENDING;
                      return (
                        <div
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 p-2 rounded bg-[#0c111d] border border-[#1a2236] text-[10px]"
                        >
                          <div className="text-zinc-200 space-y-0.5 min-w-0">
                            <div className="flex flex-wrap items-center gap-1">
                              <span className="font-bold break-all">{item.eventId}</span>
                              <span className="text-zinc-400">
                                ({item.ageHours.toFixed(1)}h · {item.ageBucket || 'N/A'}
                                {item.relevanceScore !== undefined ? ` · Rel ${item.relevanceScore}` : ''})
                              </span>
                              {item.editorialProtected && (
                                <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                  PROTEGIDO (RELEVÂNCIA)
                                </span>
                              )}
                            </div>
                            {item.reason && (
                              <div className="text-zinc-400 break-words">{formatOutboxErrorMessage(item.reason)}</div>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-zinc-400">
                            <span>
                              Alvo {item.targetedUsers} · Prev. {item.estimatedDeliveries} · Dup {item.estimatedDuplicates} · Pref {item.estimatedSkippedByPreferences} · Bloq {item.estimatedBlockedByAccess}
                            </span>
                            <span className={`px-1.5 py-0.5 rounded border ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Execuções Recentes do Outbox Worker & Fila de Atenção */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h5 className="text-xs font-bold text-white">Execuções Recentes do Outbox Worker</h5>
                  <span className="text-[10px] font-mono text-zinc-500">internal.outbox_job_runs</span>
                </div>

                {!outboxOps || outboxOps.recentRuns.length === 0 ? (
                  <p className="text-xs text-zinc-500 py-4 text-center border border-dashed border-[#1a2236] rounded-lg">
                    Nenhuma execução de outbox registrada ainda.
                  </p>
                ) : (
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {outboxOps.recentRuns.map((run) => (
                      <div
                        key={run.runId}
                        className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236] text-[11px] font-mono tabular-nums space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 text-zinc-200">
                          <span>
                            {run.mode} {run.dryRun ? '(dry-run)' : ''} ·{' '}
                            {new Date(run.startedAt).toLocaleString('pt-BR', {
                              day: '2-digit',
                              month: '2-digit',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </span>
                          <span className="text-zinc-400">{run.durationMs}ms</span>
                        </div>
                        <div className="text-zinc-400 flex flex-wrap gap-x-2.5 gap-y-0.5">
                          <span>Claim: {run.claimed}</span>
                          <span>Ok: {run.completed}</span>
                          <span>Alertas: {run.notificationsCreated}</span>
                          <span>Dup: {run.duplicatesSkipped ?? 0}</span>
                          <span>Pref: {run.preferencesSkipped ?? 0}</span>
                          <span>Acesso: {run.accessBlockedSkipped ?? 0}</span>
                          <span>Flood: {run.floodCappedSkipped ?? 0}</span>
                          <span>Retry: {run.retried}</span>
                          <span>DLQ: {run.deadLettered}</span>
                          <span>Disc: {run.discarded}</span>
                          {run.errorsCount > 0 && (
                            <span className="text-red-300">Erros: {run.errorsCount}</span>
                          )}
                        </div>
                        {run.errorSummary && (
                          <div className="text-red-300 text-[10px] break-words">
                            {formatOutboxErrorMessage(run.errorSummary)}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <h5 className="text-xs font-bold text-white">Fila de Atenção (Sem PII)</h5>
                  <span className="text-[10px] font-mono text-zinc-500">
                    DEAD_LETTER · FAILED · PENDING
                  </span>
                </div>

                {!outboxOps || outboxOps.attentionItems.length === 0 ? (
                  <p className="text-xs text-zinc-500 py-4 text-center border border-dashed border-[#1a2236] rounded-lg">
                    Nenhum item pendente ou em atenção na fila.
                  </p>
                ) : (
                  <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                    {outboxOps.attentionItems.map((item) => {
                      const badge = STATUS_BADGE_MAP[item.status] || STATUS_BADGE_MAP.PENDING;
                      return (
                        <div
                          key={item.id}
                          className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236] text-[11px] font-mono tabular-nums space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-zinc-200 truncate">{item.eventId}</span>
                            <span className={`text-[10px] px-1.5 py-0.5 rounded border shrink-0 ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </div>
                          <div className="text-zinc-400 text-[10px] flex flex-wrap gap-x-2.5">
                            <span>Tentativas: {item.attempts}/{item.maxAttempts}</span>
                            {item.staleRecoveryCount > 0 && (
                              <span className="text-amber-300">Stale recov: {item.staleRecoveryCount}</span>
                            )}
                            {item.createdAt && (
                              <span>
                                Criado: {new Date(item.createdAt).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                              </span>
                            )}
                          </div>
                          {(item.lastError || item.discardReason) && (
                            <div className="text-red-300 text-[10px] break-words">
                              {formatOutboxErrorMessage(item.lastError || item.discardReason)}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Histórico de Briefings Persistidos */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-white flex items-center gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Últimas Edições Persistidas (DB)</span>
                </h4>
                <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
                  MORNING {snapshot.briefingsSummary.byType.MORNING} · EVENING {snapshot.briefingsSummary.byType.EVENING}
                </span>
              </div>

              {snapshot.recentBriefings.length === 0 ? (
                <p className="text-xs text-zinc-500 py-4 text-center">
                  Nenhum briefing gerado ainda neste ambiente.
                </p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                  {snapshot.recentBriefings.map((b) => {
                    const badge = STATUS_BADGE_MAP[b.status] || STATUS_BADGE_MAP.PENDING;
                    return (
                      <div
                        key={b.id}
                        className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-[#111625] border border-[#1a2236] text-xs"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-200">
                            <span className="font-bold">{b.type}</span>
                            <span className="text-zinc-500">{b.localDate || 'sem data'}</span>
                            <span className="text-zinc-500">{b.userMask}</span>
                          </div>
                          <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                            {b.sentAt
                              ? `Enviado: ${new Date(b.sentAt).toLocaleString('pt-BR')}`
                              : b.scheduledFor
                                ? `Agendado: ${new Date(b.scheduledFor).toLocaleString('pt-BR')}`
                                : ''}
                          </div>
                        </div>
                        <span className={`text-[10px] font-mono px-2 py-0.5 rounded border shrink-0 ${badge.cls}`}>
                          {badge.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Logs Sanitizados de Execução do Motor */}
            <div className="p-4 rounded-xl bg-[#0a0e17] border border-[#182136] space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-white flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Histórico de Execuções do Motor (Briefings)</span>
                </h4>
                <span className="text-[10px] font-mono text-zinc-500">
                  {snapshot.environment.externalSchedulerConfigured
                    ? 'Agendador externo: ativo'
                    : 'Agendador externo: aguardando secrets/vars'}
                </span>
              </div>

              {snapshot.recentRunLogs.length === 0 ? (
                <p className="text-xs text-zinc-500 py-4 text-center">
                  Nenhuma execução registrada nesta instância desde a inicialização.
                </p>
              ) : (
                <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                  {snapshot.recentRunLogs.map((log) => (
                    <div
                      key={log.runId}
                      className="p-2.5 rounded-lg bg-[#111625] border border-[#1a2236] text-[11px] font-mono tabular-nums space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2 text-zinc-200">
                        <span>
                          {log.type} · {log.mode} {log.dryRun ? '(dry-run)' : ''} · {log.localDate}
                          {log.triggerSource ? ` · ${log.triggerSource}` : ''}
                        </span>
                        <span className="text-zinc-400">{log.durationMs}ms</span>
                      </div>
                      <div className="text-zinc-400 flex flex-wrap gap-x-3 gap-y-0.5">
                        <span>Elegíveis: {log.eligibleUsers}</span>
                        <span>Ready: {log.ready}</span>
                        <span>Sent: {log.sent}</span>
                        <span>Dup: {log.skippedDuplicates}</span>
                        <span>Desativado/Janela: {log.skippedDisabled ?? 0}</span>
                        {(log.missedRecovered ?? 0) > 0 && (
                          <span className="text-sky-300">Atrasados rec.: {log.missedRecovered}</span>
                        )}
                        <span>Falhas: {log.failed}</span>
                        {log.hasMore && <span className="text-amber-300">HAS MORE</span>}
                        {log.stoppedByTimeBudget && <span className="text-amber-300">TIME BUDGET</span>}
                        {log.pauseBlocked && <span className="text-red-300">PAUSED</span>}
                        {log.locked && <span className="text-amber-300">LOCKED</span>}
                      </div>
                      {log.error && (
                        <div className="text-red-300 text-[10px] break-all">{log.error}</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};
