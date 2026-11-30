/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect } from 'react';
import { Event, UserSubscription } from '../types/sinal';
import { User as SupabaseUser } from '@supabase/supabase-js';
import {
  Sun,
  Moon,
  Clock,
  ChevronRight,
  Search,
  Settings,
  Mail,
  Check,
  Send,
  X,
  FileText,
  ArrowLeft,
  AlertCircle,
  RefreshCw
} from 'lucide-react';
import { FatosBrLogo } from './FatosBrLogo';
import { FeedSkeleton } from './GeneralStates';
import { resendService } from '../services/resendService';
import { userService } from '../services/userService';
import { briefingService, RealBriefingItem } from '../services/briefingService';
import { useDebounce } from '../hooks/useDebounce';

export type BriefingItem = RealBriefingItem;

interface BriefingViewProps {
  events?: Event[];
  subscription?: UserSubscription;
  currentUser?: SupabaseUser | null;
  initialBriefingId?: string | null;
  onClearInitialBriefing?: () => void;
  onOpenEventDetail?: (event: Event) => void;
  onOpenBilling?: () => void;
  onRequireAuth?: () => void;
  isSuperAdmin?: boolean;
}

// Imagens oficiais otimizadas em WebP (~95% menores)
const MORNING_IMG = '/assets/aistudio/Amanhecer_sobre_a_cidade__1__638f4414.webp';
const EVENING_IMG = '/assets/aistudio/Horizonte_urbano_ao_anoitecer__2__4a1dd254.webp';

export const BriefingView: React.FC<BriefingViewProps> = ({
  events = [],
  subscription: _subscription,
  currentUser,
  initialBriefingId,
  onClearInitialBriefing,
  onOpenEventDetail,
  onOpenBilling: _onOpenBilling,
  onRequireAuth
}) => {
  // Estados de filtro e busca
  const [activeFilter, setActiveFilter] = useState<'all' | 'morning' | 'evening' | 'preferences'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebounce(searchQuery, 180);
  const [selectedBriefing, setSelectedBriefing] = useState<RealBriefingItem | null>(null);
  const [isPreferencesOpen, setIsPreferencesOpen] = useState(false);

  // Preferências individuais do usuário autenticado
  const [morningEnabled, setMorningEnabled] = useState(true);
  const [eveningEnabled, setEveningEnabled] = useState(true);
  const [weekendEdition, setWeekendEdition] = useState(false);
  const [morningTime, setMorningTime] = useState('07:00');
  const [eveningTime, setEveningTime] = useState('20:00');
  const [timezone, setTimezone] = useState('America/Sao_Paulo');
  const [prefsUpdatedAt, setPrefsUpdatedAt] = useState<string | null>(null);
  const [emailAddress, setEmailAddress] = useState(currentUser?.email || '');
  const [isLoadingPrefs, setIsLoadingPrefs] = useState(false);
  const [isSavingPrefs, setIsSavingPrefs] = useState(false);
  const [prefsError, setPrefsError] = useState<string | null>(null);
  const [prefsSessionExpired, setPrefsSessionExpired] = useState(false);

  // Briefings reais e estados de carregamento/erro
  const [isLoadingBriefings, setIsLoadingBriefings] = useState(false);
  const [userBriefings, setUserBriefings] = useState<RealBriefingItem[]>([]);
  const [briefingsError, setBriefingsError] = useState<string | null>(null);
  const [briefingsSessionExpired, setBriefingsSessionExpired] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Teste de e-mail via Resend
  const [isSendingTest, setIsSendingTest] = useState(false);
  const [testCooldown, setTestCooldown] = useState(0);
  const [resendAvailability, setResendAvailability] = useState<'checking' | 'available' | 'unavailable'>('checking');
  const [toastMsg, setToastMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  const showToast = (text: string, isError = false) => {
    setToastMsg({ text, isError });
    setTimeout(() => setToastMsg(null), 4000);
  };

  // Cooldown timer de 30s para o botão de teste de e-mail
  useEffect(() => {
    if (testCooldown <= 0) return;
    const interval = setInterval(() => {
      setTestCooldown((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(interval);
  }, [testCooldown]);

  // Verifica disponibilidade real do provedor de e-mail (Resend) ao abrir o modal
  useEffect(() => {
    if (!isPreferencesOpen) return;
    let active = true;
    setResendAvailability('checking');
    resendService.getStatus()
      .then((status) => {
        if (!active) return;
        setResendAvailability(status.connected ? 'available' : 'unavailable');
      })
      .catch(() => {
        if (!active) return;
        setResendAvailability('unavailable');
      });
    return () => {
      active = false;
    };
  }, [isPreferencesOpen]);

  // Carregamento de preferências e briefings associados exclusivamente ao usuário autenticado
  useEffect(() => {
    // Limpa estado privado anterior imediatamente ao trocar de usuário ou fazer logout
    setSelectedBriefing(null);
    setPrefsError(null);
    setPrefsSessionExpired(false);
    setBriefingsError(null);
    setBriefingsSessionExpired(false);

    if (!currentUser?.id) {
      setEmailAddress('');
      setMorningEnabled(true);
      setEveningEnabled(true);
      setWeekendEdition(false);
      setMorningTime('07:00');
      setEveningTime('20:00');
      setTimezone('America/Sao_Paulo');
      setPrefsUpdatedAt(null);
      setUserBriefings([]);
      return;
    }

    let cancelled = false;

    // Inicializa com valores padrão da conta ativa antes de hidratar cache/banco
    setEmailAddress(currentUser.email || '');
    setMorningEnabled(true);
    setEveningEnabled(true);
    setWeekendEdition(false);
    setMorningTime('07:00');
    setEveningTime('20:00');
    setTimezone('America/Sao_Paulo');
    setPrefsUpdatedAt(null);
    setUserBriefings([]);

    // 1. Hidratação rápida via cache privado isolado por user_id
    try {
      const cacheKey = `fatosbr_briefing_prefs_${currentUser.id}`;
      const saved = localStorage.getItem(cacheKey);
      if (saved) {
        const p = JSON.parse(saved);
        if (p.emailAddress) setEmailAddress(p.emailAddress);
        if (p.morningTime) setMorningTime(p.morningTime);
        if (p.eveningTime) setEveningTime(p.eveningTime);
        if (p.timezone) setTimezone(p.timezone);
        if (p.updatedAt) setPrefsUpdatedAt(p.updatedAt);
        if (typeof p.morningEnabled === 'boolean') setMorningEnabled(p.morningEnabled);
        if (typeof p.eveningEnabled === 'boolean') setEveningEnabled(p.eveningEnabled);
        if (typeof p.weekendEdition === 'boolean') setWeekendEdition(p.weekendEdition);
      }

      const briefingsCache = localStorage.getItem(briefingService.getUserCacheKey(currentUser.id));
      if (briefingsCache) {
        const parsedBriefings = JSON.parse(briefingsCache);
        if (Array.isArray(parsedBriefings)) {
          setUserBriefings(parsedBriefings);
        }
      }
    } catch {}

    // 2. Consulta canônica de preferências reais no Supabase
    setIsLoadingPrefs(true);
    userService.getUserPreferencesDetailed(currentUser.id)
      .then((res) => {
        if (cancelled) return;
        if (res.error) {
          setPrefsError(res.error);
          setPrefsSessionExpired(Boolean(res.sessionExpired));
          return;
        }
        const prefs = res.data;
        if (prefs) {
          const nextEmail = prefs.briefing_email || currentUser.email || '';
          const nextMorning = typeof prefs.email_morning_briefing === 'boolean' ? prefs.email_morning_briefing : true;
          const nextEvening = typeof prefs.email_evening_briefing === 'boolean' ? prefs.email_evening_briefing : true;
          const nextWeekend = typeof prefs.weekend_edition === 'boolean' ? prefs.weekend_edition : false;
          const nextMorningTime = prefs.morning_time || '07:00';
          const nextEveningTime = prefs.evening_time || '20:00';
          const nextTz = prefs.timezone || 'America/Sao_Paulo';
          const nextUpdatedAt = prefs.updated_at || null;

          setEmailAddress(nextEmail);
          setMorningEnabled(nextMorning);
          setEveningEnabled(nextEvening);
          setWeekendEdition(nextWeekend);
          setMorningTime(nextMorningTime);
          setEveningTime(nextEveningTime);
          setTimezone(nextTz);
          setPrefsUpdatedAt(nextUpdatedAt);

          try {
            localStorage.setItem(
              `fatosbr_briefing_prefs_${currentUser.id}`,
              JSON.stringify({
                emailAddress: nextEmail,
                morningEnabled: nextMorning,
                eveningEnabled: nextEvening,
                weekendEdition: nextWeekend,
                morningTime: nextMorningTime,
                eveningTime: nextEveningTime,
                timezone: nextTz,
                updatedAt: nextUpdatedAt
              })
            );
          } catch {}
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPrefs(false);
      });

    // 3. Consulta canônica de briefings reais do usuário no Supabase
    setIsLoadingBriefings(true);
    briefingService.getUserBriefingsDetailed(currentUser.id, events)
      .then((res) => {
        if (cancelled) return;
        if (res.error) {
          setBriefingsError(res.error);
          setBriefingsSessionExpired(Boolean(res.sessionExpired));
          return;
        }
        setUserBriefings(res.items);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingBriefings(false);
      });

    return () => {
      cancelled = true;
    };
  }, [currentUser?.id, currentUser?.email, events, reloadNonce]);

  // Deep-link automático quando o usuário abre um briefing a partir de uma notificação BRIEFING_READY
  useEffect(() => {
    if (!initialBriefingId || userBriefings.length === 0) return;
    const target = userBriefings.find((b) => b.id === initialBriefingId);
    if (target) {
      setSelectedBriefing(target);
      onClearInitialBriefing?.();
    }
  }, [initialBriefingId, userBriefings, onClearInitialBriefing]);

  // Filtragem dos briefings reais do usuário com debounce
  const filteredBriefings = useMemo(() => {
    const q = debouncedSearchQuery.trim().toLowerCase();
    return userBriefings.filter((item) => {
      if (activeFilter === 'morning' && item.type !== 'morning') return false;
      if (activeFilter === 'evening' && item.type !== 'evening') return false;
      if (q) {
        return (
          item.title.toLowerCase().includes(q) ||
          item.description.toLowerCase().includes(q) ||
          item.groupDate.toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [userBriefings, activeFilter, debouncedSearchQuery]);

  // Agrupamento por Hoje, Ontem e datas anteriores
  const todayItems = filteredBriefings.filter((b) => b.groupDate === 'Hoje');
  const yesterdayItems = filteredBriefings.filter((b) => b.groupDate === 'Ontem');
  const pastDateItems = filteredBriefings.filter((b) => b.groupDate !== 'Hoje' && b.groupDate !== 'Ontem');

  // Envio de teste de e-mail (autenticação + verificação real no servidor, sem falso sucesso)
  const handleSendTest = async () => {
    if (!currentUser?.id) {
      showToast('Faça login para enviar um e-mail de teste.', true);
      onRequireAuth?.();
      return;
    }

    if (resendAvailability === 'unavailable') {
      showToast('Serviço de envio de e-mail indisponível no servidor no momento.', true);
      return;
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailAddress || !emailRegex.test(emailAddress.trim())) {
      showToast('Por favor, informe um e-mail válido antes de testar.', true);
      return;
    }

    setIsSendingTest(true);
    try {
      const cleanEmail = emailAddress.trim();

      // Verifica status de conectividade real do serviço de e-mail antes de despachar
      const status = await resendService.getStatus();
      if (!status.connected) {
        setResendAvailability('unavailable');
        showToast('Serviço de envio de e-mail indisponível no servidor.', true);
        return;
      }

      const res = await resendService.sendBriefing(
        cleanEmail,
        'FatosBR • Prévia do Briefing Matinal',
        'Os principais acontecimentos das últimas horas, organizados e resumidos para você.'
      );
      if (res.success) {
        setTestCooldown(30);
        showToast(`E-mail de teste enviado para ${cleanEmail}!`);
      } else {
        if (res.statusCode === 503) setResendAvailability('unavailable');
        showToast(res.error || res.message || 'Não foi possível disparar o teste no momento.', true);
      }
    } catch {
      showToast('Falha de conexão ao contatar o servidor de e-mail.', true);
    } finally {
      setIsSendingTest(false);
    }
  };

  // Persistência imediata dos toggles rápidos da coluna lateral
  const handleSidebarToggle = async (field: 'morning' | 'evening', nextValue: boolean) => {
    if (!currentUser?.id) {
      showToast('Faça login para alterar suas preferências.', true);
      onRequireAuth?.();
      return;
    }

    const prevMorning = morningEnabled;
    const prevEvening = eveningEnabled;

    if (field === 'morning') setMorningEnabled(nextValue);
    else setEveningEnabled(nextValue);

    const res = await userService.updateUserPreferencesDetailed(currentUser.id, {
      email_morning_briefing: field === 'morning' ? nextValue : morningEnabled,
      email_evening_briefing: field === 'evening' ? nextValue : eveningEnabled,
      weekend_edition: weekendEdition,
      morning_time: morningTime,
      evening_time: eveningTime,
      timezone,
      briefing_email: (emailAddress || currentUser.email || '').trim() || undefined
    });

    if (!res.success) {
      // Reverte estado otimista se falhar no Supabase
      setMorningEnabled(prevMorning);
      setEveningEnabled(prevEvening);
      showToast(res.error || 'Falha ao salvar preferência no servidor.', true);
      if (res.sessionExpired) onRequireAuth?.();
      return;
    }

    if (res.updatedAt) setPrefsUpdatedAt(res.updatedAt);
    try {
      localStorage.setItem(
        `fatosbr_briefing_prefs_${currentUser.id}`,
        JSON.stringify({
          emailAddress: emailAddress || currentUser.email || '',
          morningEnabled: field === 'morning' ? nextValue : morningEnabled,
          eveningEnabled: field === 'evening' ? nextValue : eveningEnabled,
          weekendEdition,
          morningTime,
          eveningTime,
          timezone,
          updatedAt: res.updatedAt || new Date().toISOString()
        })
      );
    } catch {}
    showToast('Preferência atualizada!');
  };

  return (
    <div className="w-full max-w-[1240px] mx-auto px-4 sm:px-8 py-6 sm:py-8 text-zinc-100 font-sans overflow-x-hidden">
      {/* Toast Monocromático */}
      {toastMsg && (
        <div
          role="status"
          className={`fixed top-5 right-5 z-50 border px-4 py-2.5 rounded-xl shadow-2xl text-xs flex items-center gap-2 animate-fade-in font-medium max-w-[90vw] ${
            toastMsg.isError
              ? 'bg-[#1a1114] border-red-800/70 text-red-100'
              : 'bg-[#161820] border-zinc-700 text-white'
          }`}
        >
          {toastMsg.isError ? <AlertCircle className="w-4 h-4 text-red-400 shrink-0" /> : <Check className="w-4 h-4 text-white shrink-0" />}
          <span>{toastMsg.text}</span>
        </div>
      )}

      {/* ================= 1. CABEÇALHO (Título e Busca) ================= */}
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-5 mb-8">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white mb-1.5">
            Briefings
          </h1>
          <p className="text-sm text-zinc-400">
            Resumos do que realmente importa, direto no seu e-mail e aqui na FatosBR.
          </p>
        </div>

        {/* Campo de Busca */}
        <div className="relative w-full sm:w-72 shrink-0">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400 pointer-events-none" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar briefings..."
            className="w-full bg-transparent border border-zinc-800 focus:border-zinc-500 rounded-full pl-10 pr-4 py-2 text-sm text-white placeholder-zinc-500 outline-none transition"
          />
        </div>
      </div>

      {/* ================= 2. FILTROS (Pílulas) ================= */}
      <div className="flex items-center gap-2.5 overflow-x-auto no-scrollbar pb-1 mb-8">
        <button
          onClick={() => setActiveFilter('all')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
            activeFilter === 'all'
              ? 'bg-white text-black shadow-sm'
              : 'bg-transparent text-zinc-400 hover:text-white border border-zinc-800 hover:border-zinc-700'
          }`}
        >
          Mais recentes
        </button>

        <button
          onClick={() => setActiveFilter('morning')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
            activeFilter === 'morning'
              ? 'bg-white text-black shadow-sm'
              : 'bg-transparent text-zinc-400 hover:text-white border border-zinc-800 hover:border-zinc-700'
          }`}
        >
          Manhã
        </button>

        <button
          onClick={() => setActiveFilter('evening')}
          className={`px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap transition cursor-pointer ${
            activeFilter === 'evening'
              ? 'bg-white text-black shadow-sm'
              : 'bg-transparent text-zinc-400 hover:text-white border border-zinc-800 hover:border-zinc-700'
          }`}
        >
          Noite
        </button>

        <button
          onClick={() => setIsPreferencesOpen(true)}
          className="px-4 py-2 rounded-full text-xs font-semibold whitespace-nowrap transition cursor-pointer bg-transparent text-zinc-400 hover:text-white border border-zinc-800 hover:border-zinc-700 flex items-center gap-1.5"
        >
          <Settings className="w-3.5 h-3.5" />
          <span>Preferências</span>
        </button>
      </div>

      {/* ================= 3. GRID PRINCIPAL (Feed + Sidebar) ================= */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-8 xl:gap-12 items-start">
        
        {/* COLUNA ESQUERDA: Feed de Briefings */}
        <div className="space-y-8 min-w-0">
          
          {/* Indicador de Carregamento (Skeleton editorial) */}
          {isLoadingBriefings && userBriefings.length === 0 && (
            <FeedSkeleton count={3} />
          )}

          {/* Estado de Erro / Sessão Expirada no carregamento */}
          {!isLoadingBriefings && briefingsError && (
            <div className="rounded-2xl border border-zinc-800 bg-[#0d0e12] p-8 sm:p-10 text-center max-w-xl mx-auto space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mx-auto text-zinc-300">
                <AlertCircle className="w-6 h-6 text-zinc-300" />
              </div>
              <div className="space-y-1.5">
                <h3 className="text-base sm:text-lg font-bold text-white tracking-tight">
                  {briefingsSessionExpired ? 'Sessão expirada' : 'Falha ao carregar briefings'}
                </h3>
                <p className="text-xs sm:text-sm text-zinc-400 leading-relaxed max-w-md mx-auto">
                  {briefingsError}
                </p>
              </div>
              <div className="pt-1 flex items-center justify-center gap-2.5 flex-wrap">
                {briefingsSessionExpired ? (
                  <button
                    type="button"
                    onClick={() => onRequireAuth?.()}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-black text-xs font-bold transition cursor-pointer min-h-[44px]"
                  >
                    <span>Fazer login novamente</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-black text-xs font-bold transition cursor-pointer min-h-[44px]"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Tentar novamente</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Empty State Oficial quando não há briefings persistidos ainda */}
          {!isLoadingBriefings && !briefingsError && filteredBriefings.length === 0 && (
            <div className="rounded-2xl border border-zinc-800/80 bg-[#0d0e12] p-8 sm:p-12 text-center max-w-xl mx-auto space-y-4">
              <div className="w-12 h-12 rounded-2xl bg-zinc-900 border border-zinc-800 flex items-center justify-center mx-auto text-zinc-300">
                <Sun className="w-6 h-6 text-zinc-400" />
              </div>
              <div className="space-y-1.5">
                <h3 className="text-base sm:text-lg font-bold text-white tracking-tight">
                  {userBriefings.length > 0
                    ? 'Nenhum briefing encontrado para este filtro'
                    : 'Nenhum briefing disponível no momento'}
                </h3>
                <p className="text-xs sm:text-sm text-zinc-400 leading-relaxed max-w-md mx-auto">
                  {userBriefings.length > 0
                    ? 'Altere os filtros ou a busca para visualizar seus resumos salvos.'
                    : 'Seus resumos matinais e noturnos serão exibidos aqui assim que forem gerados e persistidos para sua conta.'}
                </p>
              </div>
              <div className="pt-2 flex items-center justify-center gap-2 flex-wrap">
                {userBriefings.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveFilter('all');
                      setSearchQuery('');
                    }}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-black text-xs font-bold transition cursor-pointer min-h-[44px]"
                  >
                    <span>Limpar filtros</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setIsPreferencesOpen(true)}
                    className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-zinc-200 text-black text-xs font-bold transition cursor-pointer active:scale-95 shadow-sm min-h-[44px]"
                  >
                    <Settings className="w-3.5 h-3.5" />
                    <span>Configurar preferências de envio</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* SEÇÃO HOJE (Cards Hero) */}
          {todayItems.length > 0 && (
            <div>
              <h2 className="text-lg font-bold text-white mb-4">Hoje</h2>
              <div className="space-y-5">
                {todayItems.map((briefing) => (
                  <div
                    key={briefing.id}
                    className="relative rounded-2xl overflow-hidden border border-zinc-800/90 min-h-[220px] sm:min-h-[240px] flex flex-col justify-between p-6 sm:p-7 bg-zinc-950 bg-cover bg-center transition-all duration-300 hover:border-zinc-600 group shadow-xl"
                    style={{ backgroundImage: `url('${briefing.bgImage}')` }}
                  >
                    {/* Overlay escuro para legibilidade */}
                    <div className="absolute inset-0 bg-gradient-to-b from-[#09090b]/40 via-[#09090b]/75 to-[#09090b]/95 pointer-events-none" />

                    {/* Top: Tag + Status Badge */}
                    <div className="relative z-10 flex items-center justify-between gap-2 mb-4">
                      <span className="inline-flex items-center gap-2 text-xs font-medium text-zinc-200">
                        {briefing.type === 'evening' ? (
                          <Moon className="w-4 h-4 text-zinc-300" />
                        ) : (
                          <Sun className="w-4 h-4 text-zinc-300" />
                        )}
                        <span>{briefing.type === 'evening' ? 'Resumo da noite' : 'Resumo da manhã'}</span>
                      </span>

                      <span className="text-[11px] font-semibold px-2.5 py-1 rounded-md bg-[#09090b]/80 border border-zinc-700/80 text-white backdrop-blur-md">
                        {briefing.status}
                      </span>
                    </div>

                    {/* Conteúdo Central */}
                    <div className="relative z-10 space-y-2 mb-6 max-w-xl">
                      <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight leading-tight group-hover:text-zinc-100">
                        {briefing.title}
                      </h3>
                      <p className="text-xs sm:text-sm text-zinc-300 leading-relaxed line-clamp-2">
                        {briefing.description}
                      </p>
                    </div>

                    {/* Bottom: Metadados + Botão Abrir */}
                    <div className="relative z-10 flex items-center justify-between gap-4 mt-auto">
                      <div className="flex items-center gap-3 sm:gap-4 text-xs text-zinc-400 font-medium flex-wrap">
                        <span className="inline-flex items-center gap-1.5">
                          <FileText className="w-3.5 h-3.5 text-zinc-400" />
                          <span>{briefing.eventsCount} acontecimentos</span>
                        </span>
                        <span className="inline-flex items-center gap-1.5">
                          <Clock className="w-3.5 h-3.5 text-zinc-400" />
                          <span>{briefing.readTime}</span>
                        </span>
                        <span className="font-mono text-zinc-400 text-[11px]">
                          {briefing.timeFormatted}
                        </span>
                      </div>

                      <button
                        onClick={() => setSelectedBriefing(briefing)}
                        className="bg-white hover:bg-zinc-200 text-black px-4 py-2 sm:px-4.5 sm:py-2.5 rounded-lg text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5 transition shrink-0 active:scale-95 shadow-md"
                        aria-label="Abrir briefing"
                      >
                        <span className="hidden sm:inline">Abrir briefing</span>
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* SEÇÃO ONTEM (Lista compacta com thumbnail) */}
          {yesterdayItems.length > 0 && (
            <div>
              <h2 className="text-base font-bold text-white mb-3">Ontem</h2>
              <div className="space-y-3">
                {yesterdayItems.map((briefing) => (
                  <div
                    key={briefing.id}
                    onClick={() => setSelectedBriefing(briefing)}
                    className="flex items-center bg-[#121215] hover:bg-[#18181b] border border-zinc-800/80 hover:border-zinc-700 rounded-xl p-3.5 sm:p-4 transition cursor-pointer group"
                  >
                    <img
                      src={briefing.bgImage}
                      alt={briefing.title}
                      width={56}
                      height={56}
                      loading="lazy"
                      decoding="async"
                      className="w-14 h-14 rounded-lg object-cover mr-4 shrink-0 border border-zinc-800"
                    />
                    <div className="flex-1 min-w-0 pr-3">
                      <div className="flex items-center gap-2 mb-1 min-w-0">
                        <h4 className="text-sm font-semibold text-white truncate group-hover:text-zinc-200">
                          {briefing.title}
                        </h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 shrink-0">
                          {briefing.status}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-xs text-zinc-400 font-medium flex-wrap">
                        <span>{briefing.eventsCount} acontecimentos</span>
                        <span className="w-1 h-1 rounded-full bg-zinc-600" />
                        <span>{briefing.readTime}</span>
                        <span className="w-1 h-1 rounded-full bg-zinc-600 hidden sm:inline" />
                        <span className="hidden sm:inline">{briefing.dateLabel}</span>
                      </div>
                    </div>
                    <ChevronRight className="w-5 h-5 text-zinc-600 group-hover:text-white transition shrink-0" />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* SEÇÃO DATAS ANTERIORES */}
          {pastDateItems.length > 0 && (
            <div>
              <h2 className="text-base font-bold text-white mb-3">
                {pastDateItems[0]?.groupDate || 'Anteriores'}
              </h2>
              <div className="space-y-3">
                {pastDateItems.map((briefing) => (
                  <div
                    key={briefing.id}
                    onClick={() => setSelectedBriefing(briefing)}
                    className="flex items-center bg-[#121215] hover:bg-[#18181b] border border-zinc-800/80 hover:border-zinc-700 rounded-xl p-3.5 sm:p-4 transition cursor-pointer group"
                  >
                    <img
                      src={briefing.bgImage}
                      alt={briefing.title}
                      width={56}
                      height={56}
                      loading="lazy"
                      decoding="async"
                      className="w-14 h-14 rounded-lg object-cover mr-4 shrink-0 border border-zinc-800"
                    />
                    <div className="flex-1 min-w-0 pr-3">
                      <div className="flex items-center gap-2 mb-1 min-w-0">
                        <h4 className="text-sm font-semibold text-white truncate group-hover:text-zinc-200">
                          {briefing.title}
                        </h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 shrink-0">
                          {briefing.status}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 text-xs text-zinc-400 font-medium flex-wrap">
                        <span>{briefing.eventsCount} acontecimentos</span>
                        <span className="w-1 h-1 rounded-full bg-zinc-600" />
                        <span>{briefing.readTime}</span>
                        <span className="w-1 h-1 rounded-full bg-zinc-600 hidden sm:inline" />
                        <span className="hidden sm:inline">{briefing.dateLabel}</span>
                      </div>
                    </div>
                    <ChevronRight className="w-5 h-5 text-zinc-600 group-hover:text-white transition shrink-0" />
                  </div>
                ))}
              </div>
            </div>
          )}

        </div>

        {/* COLUNA DIREITA: Widgets de Configuração (Desktop) */}
        <aside className="space-y-5">
          {/* Card Seus Briefings */}
          <div className="bg-[#121215] border border-zinc-800/80 rounded-2xl p-6 space-y-5">
            <div>
              <h3 className="text-sm sm:text-base font-semibold text-white mb-1">
                Seus briefings
              </h3>
              <p className="text-xs text-zinc-400 leading-relaxed">
                Escolha quando receber os resumos do que você acompanha.
              </p>
            </div>

            {/* Toggle Briefing da manhã */}
            <div className="flex items-center justify-between py-3 border-b border-zinc-800/60">
              <div className="flex items-center gap-3">
                <Sun className="w-4 h-4 text-zinc-400" />
                <div>
                  <h4 className="text-xs sm:text-sm font-medium text-white">Briefing da manhã</h4>
                  <p className="text-[11px] text-zinc-500 font-mono">{morningTime}</p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer min-h-[44px] min-w-[44px] justify-center">
                <input
                  type="checkbox"
                  checked={morningEnabled}
                  disabled={isLoadingPrefs || isSavingPrefs}
                  onChange={(e) => void handleSidebarToggle('morning', e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-10 h-5 bg-zinc-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-black after:content-[''] after:absolute after:top-[14px] after:left-[4px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-white peer-checked:after:bg-black" />
              </label>
            </div>

            {/* Toggle Briefing da noite */}
            <div className="flex items-center justify-between py-3">
              <div className="flex items-center gap-3">
                <Moon className="w-4 h-4 text-zinc-400" />
                <div>
                  <h4 className="text-xs sm:text-sm font-medium text-white">Briefing da noite</h4>
                  <p className="text-[11px] text-zinc-500 font-mono">{eveningTime}</p>
                </div>
              </div>
              <label className="relative inline-flex items-center cursor-pointer min-h-[44px] min-w-[44px] justify-center">
                <input
                  type="checkbox"
                  checked={eveningEnabled}
                  disabled={isLoadingPrefs || isSavingPrefs}
                  onChange={(e) => void handleSidebarToggle('evening', e.target.checked)}
                  className="sr-only peer"
                />
                <div className="w-10 h-5 bg-zinc-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-black after:content-[''] after:absolute after:top-[14px] after:left-[4px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-white peer-checked:after:bg-black" />
              </label>
            </div>

            <div className="text-[11px] text-zinc-500 border-t border-zinc-800/60 pt-4 leading-relaxed font-mono">
              {timezone.replace('_', ' ')} · e-mail e leitura na FatosBR.
              {isLoadingPrefs && <span className="block text-zinc-400 mt-1">Sincronizando preferências...</span>}
            </div>

            <button
              onClick={() => setIsPreferencesOpen(true)}
              className="w-full flex items-center justify-between px-4 py-3 rounded-xl border border-zinc-800 hover:border-zinc-700 hover:bg-zinc-900/60 text-xs font-semibold text-white transition cursor-pointer"
            >
              <span className="flex items-center gap-2">
                <Settings className="w-4 h-4 text-zinc-400" />
                <span>Configurar preferências</span>
              </span>
              <ChevronRight className="w-4 h-4 text-zinc-500" />
            </button>
          </div>
        </aside>

      </div>

      {/* ================= MODAL: LEITOR DE BRIEFING SELECIONADO ================= */}
      {selectedBriefing && (
        <div
          className="fixed inset-0 z-50 bg-black/90 backdrop-blur-md flex items-center justify-center sm:p-6 animate-fade-in"
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedBriefing(null);
          }}
        >
          <div className="bg-[#090a0d] sm:border sm:border-zinc-800 sm:rounded-2xl max-w-2xl w-full h-full sm:h-auto sm:max-h-[90vh] overflow-hidden flex flex-col shadow-2xl">
            {/* Barra Superior Consistente com a Home */}
            <div className="sticky top-0 z-20 px-4 sm:px-6 h-14 bg-[#090a0d]/95 backdrop-blur-md border-b border-zinc-800/80 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setSelectedBriefing(null)}
                  className="min-h-[44px] min-w-[44px] -ml-2 flex items-center justify-center rounded-xl text-zinc-300 hover:text-white hover:bg-zinc-900 transition cursor-pointer"
                  aria-label="Voltar para Briefings"
                >
                  <ArrowLeft className="w-5 h-5" />
                </button>
                <FatosBrLogo size="sm" variant="compact" glow={false} />
              </div>

              <button
                type="button"
                onClick={() => setSelectedBriefing(null)}
                className="min-h-[44px] min-w-[44px] -mr-2 flex items-center justify-center rounded-xl text-zinc-400 hover:text-white hover:bg-zinc-900 transition cursor-pointer"
                aria-label="Fechar briefing"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Capa Editorial do Briefing */}
            <div
              className="relative px-6 py-7 bg-cover bg-center min-h-[168px] flex flex-col justify-end shrink-0 border-b border-zinc-800/80"
              style={{ backgroundImage: `url('${selectedBriefing.bgImage}')` }}
            >
              <div className="absolute inset-0 bg-gradient-to-t from-[#090a0d] via-[#090a0d]/75 to-black/55 pointer-events-none" />
              <div className="relative z-10 space-y-2">
                <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-zinc-300">
                  {selectedBriefing.type === 'evening' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
                  <span>{selectedBriefing.type === 'evening' ? 'Resumo da noite' : 'Resumo da manhã'}</span>
                </div>

                <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight leading-snug">
                  {selectedBriefing.title}
                </h2>
                <p className="text-xs text-zinc-400 font-mono tabular-nums">
                  {selectedBriefing.dateLabel} · {selectedBriefing.readTime}
                </p>
              </div>
            </div>

            {/* Lista de acontecimentos reais vinculados a este briefing */}
            <div className="p-5 sm:p-6 overflow-y-auto space-y-4 flex-1">
              <p className="text-sm sm:text-base text-zinc-200 leading-relaxed pb-2 border-b border-zinc-800/80">
                {selectedBriefing.description}
              </p>

              {selectedBriefing.rawStatus === 'FAILED' ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 text-xs text-zinc-300">
                  A geração desta edição apresentou falha no servidor e não possui acontecimentos consolidados.
                </div>
              ) : selectedBriefing.rawStatus === 'CANCELED' ? (
                <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4 text-xs text-zinc-300">
                  Esta edição foi cancelada antes da conclusão e não possui acontecimentos publicados.
                </div>
              ) : selectedBriefing.rawEvents && selectedBriefing.rawEvents.length > 0 ? (
                <div className="divide-y divide-zinc-800/70">
                  {selectedBriefing.rawEvents.map((ev) => {
                    const sectionMeta = selectedBriefing.itemSections?.[ev.id];
                    return (
                    <div
                      key={ev.id}
                      onClick={() => {
                        setSelectedBriefing(null);
                        onOpenEventDetail?.(ev);
                      }}
                      className="py-4 first:pt-2 hover:bg-zinc-900/50 px-3 -mx-3 rounded-xl transition cursor-pointer group"
                    >
                      <div className="flex items-center gap-2 text-[11px] text-zinc-400 font-mono mb-1.5 flex-wrap">
                        {sectionMeta?.label && (
                          <>
                            <span className="uppercase tracking-wider text-white font-semibold">
                              {sectionMeta.label}
                            </span>
                            <span>·</span>
                          </>
                        )}
                        <span className="uppercase tracking-wider text-zinc-300">{ev.category}</span>
                        {ev.sources && ev.sources.length > 0 && (
                          <>
                            <span>·</span>
                            <span>
                              {ev.sources.length} {ev.sources.length === 1 ? 'fonte apurada' : 'fontes apuradas'}
                              {ev.sources.some((s) => s.sourceName)
                                ? ` (${ev.sources.map((s) => s.sourceName).filter(Boolean).slice(0, 3).join(', ')})`
                                : ''}
                            </span>
                          </>
                        )}
                        {ev.relativeTime && (
                          <>
                            <span>·</span>
                            <span>{ev.relativeTime}</span>
                          </>
                        )}
                      </div>
                      <h4 className="text-sm sm:text-base font-bold text-white group-hover:text-zinc-200 transition leading-snug">
                        {ev.title}
                      </h4>
                      <p className="text-xs sm:text-sm text-zinc-400 mt-1.5 line-clamp-2 leading-relaxed">
                        {ev.summary}
                      </p>
                    </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/30 p-5 text-center text-xs text-zinc-400">
                  {selectedBriefing.rawStatus === 'PENDING'
                    ? 'Este briefing está agendado e será preparado no próximo ciclo de geração.'
                    : selectedBriefing.rawStatus === 'GENERATING'
                      ? 'Este briefing está em preparação e os acontecimentos serão listados assim que a edição for concluída.'
                      : 'Nenhum acontecimento vinculado a esta edição.'}
                </div>
              )}
            </div>

            {/* Rodapé do Modal */}
            <div className="px-5 py-3.5 bg-[#0a0b0e] border-t border-zinc-800 flex items-center justify-between shrink-0">
              <span className="text-xs text-zinc-400 font-mono">
                FatosBR · Edição consolidada
              </span>
              <button
                type="button"
                onClick={() => setSelectedBriefing(null)}
                className="min-h-[40px] px-4 py-2 bg-white text-black text-xs font-bold rounded-xl hover:bg-zinc-200 transition cursor-pointer"
              >
                Fechar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ================= MODAL: CONFIGURAÇÃO DE PREFERÊNCIAS DE BRIEFINGS (V2.2) ================= */}
      {isPreferencesOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 sm:p-6 animate-fade-in"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsPreferencesOpen(false);
          }}
        >
          <div
            className="bg-[#090a0d] border border-zinc-800/90 rounded-2xl max-w-md w-full max-h-[85vh] overflow-y-auto no-scrollbar p-5 sm:p-6 shadow-2xl flex flex-col space-y-5 text-zinc-100"
            role="dialog"
            aria-modal="true"
            aria-labelledby="briefing-prefs-title"
          >
            {/* Cabeçalho do Modal */}
            <div className="flex items-start justify-between border-b border-zinc-800/80 pb-4">
              <div>
                <h3 id="briefing-prefs-title" className="text-base sm:text-lg font-bold text-white tracking-tight">
                  Preferências de briefings
                </h3>
                <p className="text-xs sm:text-sm text-zinc-400 mt-1 leading-relaxed">
                  Escolha quando deseja receber seu resumo de notícias.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setIsPreferencesOpen(false)}
                className="p-2 -mr-1 rounded-xl text-zinc-400 hover:text-white hover:bg-zinc-800/60 transition cursor-pointer min-h-[44px] min-w-[44px] flex items-center justify-center"
                aria-label="Fechar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Feedback de Carregamento / Erro de Rede ou Sessão */}
            {isLoadingPrefs && (
              <div className="rounded-xl border border-zinc-800 bg-[#111317] px-3.5 py-2.5 text-xs text-zinc-300 flex items-center gap-2">
                <RefreshCw className="w-3.5 h-3.5 animate-spin text-zinc-400" />
                <span>Carregando preferências salvas da sua conta...</span>
              </div>
            )}

            {prefsError && (
              <div className="rounded-xl border border-red-900/60 bg-red-950/30 px-3.5 py-2.5 text-xs text-red-200 flex items-start justify-between gap-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <span>{prefsError}</span>
                </div>
                {prefsSessionExpired ? (
                  <button
                    type="button"
                    onClick={() => onRequireAuth?.()}
                    className="text-[11px] font-semibold underline text-white shrink-0 cursor-pointer"
                  >
                    Entrar
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setReloadNonce((n) => n + 1)}
                    className="text-[11px] font-semibold underline text-white shrink-0 cursor-pointer"
                  >
                    Recarregar
                  </button>
                )}
              </div>
            )}

            {/* Campo E-mail de Recebimento */}
            <div className="space-y-2">
              <label htmlFor="briefing-email" className="block text-xs font-semibold text-zinc-300">
                E-mail de recebimento
              </label>
              <div className="relative">
                <Mail className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="briefing-email"
                  type="email"
                  value={emailAddress}
                  onChange={(e) => setEmailAddress(e.target.value)}
                  className="w-full bg-[#121318] border border-zinc-800 focus:border-zinc-500 rounded-xl pl-10 pr-3.5 py-3 text-sm text-white placeholder-zinc-500 outline-none transition min-h-[44px]"
                  placeholder="seuemail@exemplo.com"
                  autoComplete="email"
                />
              </div>
            </div>

            {/* Configuração dos Horários dos Briefings */}
            <div className="space-y-3 pt-1">
              {/* Briefing da manhã */}
              <div className="p-3.5 rounded-xl bg-[#111317] border border-zinc-800/80 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <Sun className="w-4 h-4 text-zinc-300" />
                    <div>
                      <h4 className="text-xs sm:text-sm font-semibold text-white">Briefing da manhã</h4>
                      <p className="text-[11px] text-zinc-400">Destaques para iniciar o dia</p>
                    </div>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer min-h-[44px] min-w-[44px] justify-center">
                    <input
                      type="checkbox"
                      checked={morningEnabled}
                      onChange={(e) => setMorningEnabled(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-zinc-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-black after:content-[''] after:absolute after:top-[12px] after:left-[4px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-white peer-checked:after:bg-black" />
                  </label>
                </div>
                <div className="flex items-center justify-between pt-1 border-t border-zinc-800/60">
                  <span className="text-xs text-zinc-400 font-medium">Horário de entrega</span>
                  <input
                    type="time"
                    value={morningTime}
                    disabled={!morningEnabled}
                    onChange={(e) => setMorningTime(e.target.value)}
                    className="bg-[#181a22] border border-zinc-800 rounded-lg px-3 py-1.5 text-xs font-mono text-white outline-none focus:border-zinc-500 disabled:opacity-40 disabled:cursor-not-allowed min-h-[36px]"
                  />
                </div>
              </div>

              {/* Briefing da noite */}
              <div className="p-3.5 rounded-xl bg-[#111317] border border-zinc-800/80 space-y-2.5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <Moon className="w-4 h-4 text-zinc-400" />
                    <div>
                      <h4 className="text-xs sm:text-sm font-semibold text-white">Briefing da noite</h4>
                      <p className="text-[11px] text-zinc-400">Consolidação e fechamento dos mercados</p>
                    </div>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer min-h-[44px] min-w-[44px] justify-center">
                    <input
                      type="checkbox"
                      checked={eveningEnabled}
                      onChange={(e) => setEveningEnabled(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-11 h-6 bg-zinc-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-black after:content-[''] after:absolute after:top-[12px] after:left-[4px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-white peer-checked:after:bg-black" />
                  </label>
                </div>
                <div className="flex items-center justify-between pt-1 border-t border-zinc-800/60">
                  <span className="text-xs text-zinc-400 font-medium">Horário de entrega</span>
                  <input
                    type="time"
                    value={eveningTime}
                    disabled={!eveningEnabled}
                    onChange={(e) => setEveningTime(e.target.value)}
                    className="bg-[#181a22] border border-zinc-800 rounded-lg px-3 py-1.5 text-xs font-mono text-white outline-none focus:border-zinc-500 disabled:opacity-40 disabled:cursor-not-allowed min-h-[36px]"
                  />
                </div>
              </div>

              {/* Edição aos fins de semana */}
              <div className="p-3.5 rounded-xl bg-[#111317] border border-zinc-800/80 flex items-center justify-between gap-3">
                <div>
                  <h4 className="text-xs sm:text-sm font-semibold text-white">Edição aos fins de semana</h4>
                  <p className="text-[11px] text-zinc-400">Gerar e entregar briefings também aos sábados e domingos</p>
                </div>
                <label className="relative inline-flex items-center cursor-pointer min-h-[44px] min-w-[44px] justify-center shrink-0">
                  <input
                    id="briefing-weekend-edition"
                    type="checkbox"
                    checked={weekendEdition}
                    onChange={(e) => setWeekendEdition(e.target.checked)}
                    className="sr-only peer"
                  />
                  <div className="w-11 h-6 bg-zinc-800 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-black after:content-[''] after:absolute after:top-[12px] after:left-[4px] after:bg-white after:border-zinc-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-white peer-checked:after:bg-black" />
                </label>
              </div>

              {/* Fuso Horário & Última alteração */}
              <div className="p-3.5 rounded-xl bg-[#111317] border border-zinc-800/80 space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <label htmlFor="briefing-timezone" className="text-xs text-zinc-400 font-medium">
                    Fuso horário
                  </label>
                  <select
                    id="briefing-timezone"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    className="bg-[#181a22] border border-zinc-800 rounded-lg px-2.5 py-1.5 text-xs font-mono text-white outline-none focus:border-zinc-500 min-h-[36px] max-w-[220px]"
                  >
                    {[
                      'America/Sao_Paulo',
                      'America/Manaus',
                      'America/Fortaleza',
                      'America/Recife',
                      'America/Cuiaba',
                      'America/Rio_Branco',
                      'America/New_York',
                      'America/Los_Angeles',
                      'Europe/London',
                      'Europe/Lisbon',
                      'Europe/Madrid',
                      'Asia/Tokyo',
                      'UTC',
                      ...(timezone &&
                      ![
                        'America/Sao_Paulo',
                        'America/Manaus',
                        'America/Fortaleza',
                        'America/Recife',
                        'America/Cuiaba',
                        'America/Rio_Branco',
                        'America/New_York',
                        'America/Los_Angeles',
                        'Europe/London',
                        'Europe/Lisbon',
                        'Europe/Madrid',
                        'Asia/Tokyo',
                        'UTC'
                      ].includes(timezone)
                        ? [timezone]
                        : [])
                    ].map((tzOption) => (
                      <option key={tzOption} value={tzOption}>
                        {tzOption}
                      </option>
                    ))}
                  </select>
                </div>
                {prefsUpdatedAt && (
                  <p className="text-[11px] text-zinc-500 font-mono">
                    Última alteração: {new Date(prefsUpdatedAt).toLocaleString('pt-BR')}
                  </p>
                )}
              </div>
            </div>

            {/* Seção Secundária: Enviar e-mail de teste */}
            <div className="p-4 rounded-xl bg-[#111317] border border-zinc-800/80 space-y-3">
              <div>
                <h4 className="text-xs sm:text-sm font-semibold text-white">
                  Enviar e-mail de teste
                </h4>
                <p className="text-xs text-zinc-400 mt-0.5 leading-relaxed">
                  {resendAvailability === 'unavailable'
                    ? 'Envio de e-mail indisponível no servidor no momento (serviço Resend não configurado).'
                    : 'Receba uma prévia para conferir como seu briefing chegará.'}
                </p>
              </div>

              <button
                type="button"
                onClick={handleSendTest}
                disabled={isSendingTest || testCooldown > 0 || resendAvailability === 'unavailable' || resendAvailability === 'checking'}
                className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl border border-zinc-700/80 hover:border-zinc-500 bg-[#161820] hover:bg-[#1c1e27] text-white text-xs font-semibold transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed min-h-[44px]"
              >
                {resendAvailability === 'checking' ? (
                  <span>Verificando serviço de e-mail...</span>
                ) : resendAvailability === 'unavailable' ? (
                  <span>Envio de teste indisponível</span>
                ) : isSendingTest ? (
                  <span>Enviando teste...</span>
                ) : testCooldown > 0 ? (
                  <span>Aguarde {testCooldown}s para reenviar</span>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5 text-zinc-300" />
                    <span>Enviar teste</span>
                  </>
                )}
              </button>
            </div>

            {/* Rodapé: Salvar Preferências */}
            <div className="pt-2 flex items-center justify-end gap-3 border-t border-zinc-800/70">
              <button
                type="button"
                onClick={() => setIsPreferencesOpen(false)}
                className="px-4 py-2.5 rounded-xl text-xs font-medium text-zinc-400 hover:text-white hover:bg-zinc-850 transition cursor-pointer min-h-[44px]"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isSavingPrefs}
                onClick={async () => {
                  if (!currentUser?.id) {
                    showToast('Faça login para salvar suas preferências.', true);
                    onRequireAuth?.();
                    return;
                  }

                  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
                  if (!emailAddress || !emailRegex.test(emailAddress.trim())) {
                    showToast('Por favor, informe um endereço de e-mail válido.', true);
                    return;
                  }

                  setIsSavingPrefs(true);
                  setPrefsError(null);
                  setPrefsSessionExpired(false);
                  try {
                    const cleanEmail = emailAddress.trim();
                    const res = await userService.updateUserPreferencesDetailed(currentUser.id, {
                      briefing_email: cleanEmail,
                      email_morning_briefing: morningEnabled,
                      email_evening_briefing: eveningEnabled,
                      weekend_edition: weekendEdition,
                      morning_time: morningTime,
                      evening_time: eveningTime,
                      timezone
                    });

                    if (!res.success) {
                      const errMsg = res.error || 'Não foi possível persistir no servidor. Verifique a conexão.';
                      setPrefsError(errMsg);
                      setPrefsSessionExpired(Boolean(res.sessionExpired));
                      showToast(errMsg, true);
                      return;
                    }

                    const updatedAt = res.updatedAt || new Date().toISOString();
                    setPrefsUpdatedAt(updatedAt);

                    const prefs = {
                      emailAddress: cleanEmail,
                      morningEnabled,
                      eveningEnabled,
                      weekendEdition,
                      morningTime,
                      eveningTime,
                      timezone,
                      updatedAt
                    };

                    // Cache local isolado exclusivamente por usuário
                    localStorage.setItem(`fatosbr_briefing_prefs_${currentUser.id}`, JSON.stringify(prefs));
                    window.dispatchEvent(new CustomEvent('fatosbr_briefing_prefs_updated'));
                    setIsPreferencesOpen(false);
                    showToast('Preferências salvas com sucesso!');
                  } catch {
                    setPrefsError('Falha de conexão ao salvar preferências. Tente novamente.');
                    showToast('Erro de conexão ao salvar preferências.', true);
                  } finally {
                    setIsSavingPrefs(false);
                  }
                }}
                className="px-5 py-2.5 bg-white hover:bg-zinc-200 text-black font-bold text-xs rounded-xl transition cursor-pointer min-h-[44px] shadow-sm active:scale-95 disabled:opacity-50"
              >
                {isSavingPrefs ? 'Salvando...' : 'Salvar preferências'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
