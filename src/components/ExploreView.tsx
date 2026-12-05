/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { Entity, Topic, Source, Event, ExploreFacetsDto } from '../types/sinal';
import { eventService } from '../services/eventService';
import { CompanyLogoBadge } from './CompanyLogoBadge';
import { HorizontalFilterTabs } from './HorizontalFilterTabs';
import { useDebounce } from '../hooks/useDebounce';
import {
  Search,
  Check,
  Plus,
  Flame,
  ChevronRight,
  Clock,
  X,
  AlertTriangle,
  RefreshCw,
  Layers
} from 'lucide-react';

interface CatalogStatusProp {
  loading?: boolean;
  error?: string | null;
  partial?: boolean;
  warning?: string | null;
}

interface ExploreViewProps {
  entities: Entity[];
  topics: Topic[];
  sources: Source[];
  events: Event[];
  catalogStatus?: CatalogStatusProp;
  onRetryCatalog?: () => void;
  onToggleFollowEntity: (id: string) => void;
  onToggleFollowTopic: (id: string) => void;
  onToggleFollowSource: (id: string) => void;
  onOpenEntity: (entity: Entity) => void;
  onOpenEvent: (event: Event) => void;
}

function formatRecentCountLabel(count?: number): string {
  if (typeof count === 'number' && count > 0) {
    return `${count} ${count === 1 ? 'acontecimento' : 'acontecimentos'} (30d)`;
  }
  return 'Sem eventos recentes';
}

export const ExploreView: React.FC<ExploreViewProps> = ({
  entities,
  topics,
  sources,
  events,
  catalogStatus,
  onRetryCatalog,
  onToggleFollowEntity,
  onToggleFollowTopic,
  onToggleFollowSource,
  onOpenEntity,
  onOpenEvent
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebounce(searchQuery, 250);
  const [selectedPillCategory, setSelectedPillCategory] = useState<string>('all');
  const [selectedEntityFilter, setSelectedEntityFilter] = useState<string | null>(null);
  const [selectedSourceFilter, setSelectedSourceFilter] = useState<string | null>(null);
  const [updatedOnly, setUpdatedOnly] = useState(false);
  const [selectedSubTab, setSelectedSubTab] = useState<
    'companies' | 'people' | 'organizations' | 'sources' | 'topics'
  >('companies');
  const [catalogRenderLimit, setCatalogRenderLimit] = useState(24);

  // Live Explore Discovery state (GET /api/proxy/events?mode=explore&includeExploreFacets=true)
  const [exploreEvents, setExploreEvents] = useState<Event[]>(() => events.slice(0, 12));
  const [exploreFacets, setExploreFacets] = useState<ExploreFacetsDto | undefined>(undefined);
  const [exploreHasMore, setExploreHasMore] = useState(false);
  const [exploreNextCursor, setExploreNextCursor] = useState<string | null>(null);
  const [exploreLoading, setExploreLoading] = useState(false);
  const [exploreLoadingMore, setExploreLoadingMore] = useState(false);
  const [exploreError, setExploreError] = useState<string | null>(null);
  const exploreAbortRef = useRef<AbortController | null>(null);

  const pillCategories = useMemo(() => {
    const activeTopics = topics.filter((t) => t.isActive !== false);
    return [
      { id: 'all', label: 'Todos' },
      ...activeTopics.map((t) => ({ id: t.slug || t.id, label: t.name })),
    ];
  }, [topics]);

  const loadExploreDiscovery = useCallback(
    async (cursorToUse?: string | null) => {
      const isLoadMore = Boolean(cursorToUse);
      if (!isLoadMore) {
        exploreAbortRef.current?.abort();
        const controller = new AbortController();
        exploreAbortRef.current = controller;
        setExploreLoading(true);
        setExploreError(null);

        try {
          const result = await eventService.getEventsPage({
            mode: 'explore',
            sort: 'relevance',
            limit: 12,
            includeExploreFacets: true,
            q: debouncedSearchQuery.trim() || undefined,
            topic: selectedPillCategory !== 'all' ? selectedPillCategory : undefined,
            entityId: selectedEntityFilter || undefined,
            sourceId: selectedSourceFilter || undefined,
            updatedOnly: updatedOnly || undefined,
            signal: controller.signal
          });

          if (controller.signal.aborted) return;

          if (result.error && result.events.length === 0) {
            setExploreError(result.error);
            setExploreEvents([]);
            setExploreHasMore(false);
            setExploreNextCursor(null);
          } else {
            setExploreEvents(result.events);
            setExploreHasMore(Boolean(result.hasMore && result.nextCursor));
            setExploreNextCursor(result.nextCursor || null);
            if (result.exploreFacets) {
              setExploreFacets(result.exploreFacets);
            }
          }
        } catch (err: any) {
          if (err?.name === 'AbortError') return;
          setExploreError('Não foi possível atualizar a descoberta agora.');
        } finally {
          if (!controller.signal.aborted) {
            setExploreLoading(false);
          }
        }
        return;
      }

      setExploreLoadingMore(true);
      try {
        const result = await eventService.getEventsPage({
          mode: 'explore',
          sort: 'relevance',
          limit: 12,
          cursor: cursorToUse,
          q: debouncedSearchQuery.trim() || undefined,
          topic: selectedPillCategory !== 'all' ? selectedPillCategory : undefined,
          entityId: selectedEntityFilter || undefined,
          sourceId: selectedSourceFilter || undefined,
          updatedOnly: updatedOnly || undefined
        });
        setExploreEvents((prev) => {
          const existing = new Set(prev.map((e) => e.id));
          return [...prev, ...result.events.filter((e) => !existing.has(e.id))];
        });
        setExploreHasMore(Boolean(result.hasMore && result.nextCursor));
        setExploreNextCursor(result.nextCursor || null);
      } catch {
        setExploreError('Falha ao carregar mais acontecimentos.');
      } finally {
        setExploreLoadingMore(false);
      }
    },
    [debouncedSearchQuery, selectedPillCategory, selectedEntityFilter, selectedSourceFilter, updatedOnly]
  );

  useEffect(() => {
    void loadExploreDiscovery(null);
    return () => {
      exploreAbortRef.current?.abort();
    };
  }, [loadExploreDiscovery]);

  const renderEntityLogo = (
    name: string,
    brandColor?: string,
    customType?: string,
    imageUrl?: string,
    logoUrl?: string,
    website?: string,
    domain?: string
  ) => (
    <CompanyLogoBadge
      name={name}
      brandColor={brandColor}
      type={customType}
      imageUrl={imageUrl}
      logoUrl={logoUrl}
      website={website}
      domain={domain}
      size="md"
    />
  );

  const companies = useMemo(() => entities.filter((e) => e.type === 'company'), [entities]);
  const people = useMemo(() => entities.filter((e) => e.type === 'person'), [entities]);
  const organizations = useMemo(() => entities.filter((e) => e.type === 'organization'), [entities]);

  // Busca multicatálogo local + acontecimentos reais retornados pelo servidor
  const searchResults = useMemo(() => {
    const q = debouncedSearchQuery.trim().toLowerCase();
    if (!q) return null;

    const matchedCompanies = companies.filter(
      (c) => c.name.toLowerCase().includes(q) || (c.sector && c.sector.toLowerCase().includes(q))
    );
    const matchedPeople = people.filter(
      (p) => p.name.toLowerCase().includes(q) || (p.role && p.role.toLowerCase().includes(q))
    );
    const matchedOrgs = organizations.filter(
      (o) => o.name.toLowerCase().includes(q) || (o.sector && o.sector.toLowerCase().includes(q))
    );
    const matchedTopics = topics.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q) ||
        (t.description && t.description.toLowerCase().includes(q))
    );
    const matchedSources = sources.filter(
      (s) => s.name.toLowerCase().includes(q) || s.domain.toLowerCase().includes(q)
    );

    const totalCount =
      matchedCompanies.length +
      matchedPeople.length +
      matchedOrgs.length +
      matchedTopics.length +
      matchedSources.length +
      exploreEvents.length;

    return {
      query: debouncedSearchQuery.trim(),
      totalCount,
      companies: matchedCompanies,
      people: matchedPeople,
      organizations: matchedOrgs,
      topics: matchedTopics,
      sources: matchedSources,
      events: exploreEvents
    };
  }, [debouncedSearchQuery, companies, people, organizations, topics, sources, exploreEvents]);

  // Em alta agora 100% lastreado em exploreFacets / catalog real (zero static mocks)
  const trendingEntitiesList = useMemo(() => {
    const entityById = new Map(entities.map((e) => [e.id, e]));
    const facetItems = exploreFacets?.trendingEntities || [];

    if (facetItems.length > 0) {
      return facetItems.slice(0, 6).map((item, idx) => {
        const resolved = entityById.get(item.id);
        return {
          rank: idx + 1,
          id: item.id,
          name: resolved?.name || item.name,
          type: resolved?.type || item.type || 'company',
          imageUrl: resolved?.imageUrl || resolved?.logoUrl || item.imageUrl,
          website: resolved?.website,
          brandColor: resolved?.brandColor || item.brandColor,
          count: item.count,
          isFollowed: Boolean(resolved?.isFollowed),
          resolvedEntity: resolved
        };
      });
    }

    return [...entities]
      .sort((a, b) => (b.recentEventsCount || 0) - (a.recentEventsCount || 0))
      .slice(0, 6)
      .map((ent, idx) => ({
        rank: idx + 1,
        id: ent.id,
        name: ent.name,
        type: ent.type,
        imageUrl: ent.imageUrl || ent.logoUrl || ent.avatarUrl,
        website: ent.website,
        brandColor: ent.brandColor,
        count: typeof ent.recentEventsCount === 'number' ? ent.recentEventsCount : 0,
        isFollowed: ent.isFollowed,
        resolvedEntity: ent
      }));
  }, [entities, exploreFacets?.trendingEntities]);

  // Temas / Facetas reais (exploreFacets.topics + topics catalog)
  const topicFacetCards = useMemo(() => {
    const topicBySlug = new Map(topics.map((t) => [t.slug.toLowerCase(), t]));
    const topicByName = new Map(topics.map((t) => [t.name.trim().toLowerCase(), t]));

    if (exploreFacets?.topics && exploreFacets.topics.length > 0) {
      return exploreFacets.topics.slice(0, 8).map((ft) => {
        const matched =
          topicBySlug.get(ft.slug.toLowerCase()) ||
          topicByName.get(ft.name.trim().toLowerCase());
        return {
          id: matched?.id || ft.slug,
          topicId: matched?.id,
          name: ft.name,
          slug: ft.slug,
          count: ft.count,
          updatedCount: ft.updatedCount,
          isFollowed: Boolean(matched?.isFollowed),
          brandColor: matched?.brandColor || '#3b82f6'
        };
      });
    }

    return [...topics]
      .sort((a, b) => (b.recentEventsCount || 0) - (a.recentEventsCount || 0))
      .slice(0, 8)
      .map((t) => ({
        id: t.id,
        topicId: t.id,
        name: t.name,
        slug: t.slug,
        count: typeof t.recentEventsCount === 'number' ? t.recentEventsCount : 0,
        updatedCount: 0,
        isFollowed: t.isFollowed,
        brandColor: t.brandColor || '#3b82f6'
      }));
  }, [topics, exploreFacets?.topics]);

  const activeEntityName = useMemo(() => {
    if (!selectedEntityFilter) return null;
    return (
      entities.find((e) => e.id === selectedEntityFilter)?.name ||
      exploreFacets?.trendingEntities.find((e) => e.id === selectedEntityFilter)?.name ||
      'Entidade selecionada'
    );
  }, [selectedEntityFilter, entities, exploreFacets?.trendingEntities]);

  const activeSourceName = useMemo(() => {
    if (!selectedSourceFilter) return null;
    return (
      sources.find((s) => s.id === selectedSourceFilter)?.name ||
      exploreFacets?.activeSources.find((s) => s.id === selectedSourceFilter)?.name ||
      'Fonte selecionada'
    );
  }, [selectedSourceFilter, sources, exploreFacets?.activeSources]);

  const hasActiveDiscoveryFilters =
    selectedPillCategory !== 'all' ||
    Boolean(selectedEntityFilter) ||
    Boolean(selectedSourceFilter) ||
    updatedOnly ||
    debouncedSearchQuery.trim().length > 0;

  const resetAllFilters = () => {
    setSearchQuery('');
    setSelectedPillCategory('all');
    setSelectedEntityFilter(null);
    setSelectedSourceFilter(null);
    setUpdatedOnly(false);
  };

  return (
    <div className="w-full max-w-5xl mx-auto space-y-7 pb-20 sm:pb-12 text-zinc-100 font-sans">
      {/* 1. Header */}
      <div className="space-y-1 pt-1">
        <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
          Explorar
        </h1>
        <p className="text-xs sm:text-sm text-zinc-400">
          Descubra acontecimentos em andamento, entidades em alta, temas e fontes verificadas.
        </p>
      </div>

      {/* 2. Busca unificada */}
      <div className="relative w-full">
        <Search className="w-4 h-4 absolute left-3.5 top-3.5 text-zinc-500" />
        <input
          type="text"
          placeholder="Buscar acontecimentos, temas, empresas, pessoas ou fontes..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="w-full bg-[#111216] border border-[#1e2026] rounded-xl pl-10 pr-12 py-3 text-xs sm:text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 transition shadow-sm"
        />
        {searchQuery ? (
          <button
            type="button"
            onClick={() => setSearchQuery('')}
            className="absolute right-3.5 top-3 text-zinc-500 hover:text-white p-0.5 rounded cursor-pointer"
            aria-label="Limpar busca"
          >
            <X className="w-4 h-4" />
          </button>
        ) : (
          <span className="hidden sm:inline-block absolute right-3.5 top-3 text-[10px] font-mono text-zinc-500 bg-zinc-900 px-1.5 py-0.5 rounded border border-zinc-800">
            ⌘ K
          </span>
        )}
      </div>

      {/* 3. Pills de Temas + Filtro Atualizados */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex-1 min-w-0">
          <HorizontalFilterTabs
            tabs={pillCategories}
            activeTabId={selectedPillCategory}
            onSelectTab={setSelectedPillCategory}
            ariaLabel="Categorias do explorar"
          />
        </div>
        <button
          type="button"
          onClick={() => setUpdatedOnly((prev) => !prev)}
          className={`min-h-[40px] px-3.5 py-2 rounded-xl border text-xs font-semibold transition flex items-center gap-2 shrink-0 cursor-pointer ${
            updatedOnly
              ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
              : 'bg-[#111215] border-[#1e2026] text-zinc-300 hover:text-white hover:border-zinc-700'
          }`}
        >
          <Flame className="w-3.5 h-3.5 text-amber-400" />
          <span>Atualizados recentemente</span>
          {typeof exploreFacets?.updatedEventsCount === 'number' && (
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-black/40 border border-white/10">
              {exploreFacets.updatedEventsCount}
            </span>
          )}
        </button>
      </div>

      {/* Chips de filtros ativos de entidade / fonte */}
      {(activeEntityName || activeSourceName) && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-zinc-500">Filtros ativos:</span>
          {activeEntityName && (
            <button
              type="button"
              onClick={() => setSelectedEntityFilter(null)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200 hover:text-white cursor-pointer"
            >
              <span>Entidade: {activeEntityName}</span>
              <X className="w-3 h-3" />
            </button>
          )}
          {activeSourceName && (
            <button
              type="button"
              onClick={() => setSelectedSourceFilter(null)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-700 text-zinc-200 hover:text-white cursor-pointer"
            >
              <span>Fonte: {activeSourceName}</span>
              <X className="w-3 h-3" />
            </button>
          )}
          <button
            type="button"
            onClick={resetAllFilters}
            className="text-zinc-400 hover:text-white underline cursor-pointer ml-1"
          >
            Limpar todos
          </button>
        </div>
      )}

      {/* Aviso explícito de catálogo */}
      {(catalogStatus?.error || catalogStatus?.partial) && (
        <div
          role="alert"
          className={`rounded-2xl border px-4 py-3 text-xs flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 ${
            catalogStatus?.error
              ? 'border-red-900/60 bg-red-950/30 text-red-200'
              : 'border-amber-800/60 bg-amber-950/25 text-amber-200'
          }`}
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="leading-snug">
              {catalogStatus.error ||
                catalogStatus.warning ||
                'Parte do catálogo está temporariamente indisponível.'}
            </span>
          </div>
          {onRetryCatalog && (
            <button
              type="button"
              onClick={onRetryCatalog}
              disabled={catalogStatus.loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white text-black text-xs font-bold hover:bg-zinc-200 transition cursor-pointer shrink-0 self-start sm:self-auto disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${catalogStatus.loading ? 'animate-spin' : ''}`} />
              <span>{catalogStatus.loading ? 'Atualizando...' : 'Tentar novamente'}</span>
            </button>
          )}
        </div>
      )}

      {/* ================= RESULTADOS DA BUSCA ================= */}
      {searchResults !== null ? (
        <div className="space-y-6 pt-2">
          <div className="flex items-center justify-between text-xs text-zinc-400 border-b border-zinc-800 pb-3">
            <span>Resultados para &ldquo;{searchResults.query}&rdquo;</span>
            <span className="font-mono">{searchResults.totalCount} encontrado(s)</span>
          </div>

          {searchResults.totalCount === 0 && !exploreLoading ? (
            <div className="rounded-2xl border border-[#1e2026] bg-[#111215] p-10 text-center space-y-3">
              <Search className="w-8 h-8 mx-auto text-zinc-600" />
              <h3 className="text-sm font-bold text-white">Não encontramos nada para essa busca.</h3>
              <p className="text-xs text-zinc-400 max-w-sm mx-auto">
                Tente outro termo ou limpe os filtros para explorar os acontecimentos em andamento.
              </p>
              <button
                type="button"
                onClick={resetAllFilters}
                className="px-4 py-2 rounded-xl bg-white text-black text-xs font-bold hover:bg-zinc-200 transition cursor-pointer"
              >
                Limpar busca
              </button>
            </div>
          ) : (
            <div className="space-y-6">
              {searchResults.events.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 font-mono">
                    Acontecimentos ({searchResults.events.length})
                  </h4>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {searchResults.events.map((ev) => (
                      <button
                        type="button"
                        key={ev.id}
                        onClick={() => onOpenEvent(ev)}
                        className="text-left p-4 rounded-xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700 transition space-y-2 cursor-pointer"
                      >
                        <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono">
                          <span>{ev.category}</span>
                          <span>{ev.relativeTime || 'Recente'}</span>
                        </div>
                        <div className="text-sm font-bold text-white line-clamp-2">{ev.title}</div>
                        <p className="text-xs text-zinc-400 line-clamp-2">{ev.summary}</p>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {searchResults.companies.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 font-mono">
                    Empresas ({searchResults.companies.length})
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {searchResults.companies.map((c) => (
                      <div
                        key={c.id}
                        className="p-3.5 rounded-xl border border-[#1e2026] bg-[#111215] flex items-center justify-between hover:border-zinc-700 transition"
                      >
                        <div
                          onClick={() => onOpenEntity(c)}
                          className="flex items-center space-x-3 cursor-pointer overflow-hidden"
                        >
                          {renderEntityLogo(c.name, c.brandColor, c.type, c.imageUrl, c.logoUrl, c.website)}
                          <div className="overflow-hidden">
                            <div className="text-xs font-bold text-white truncate">{c.name}</div>
                            <div className="text-[11px] text-zinc-400 truncate">
                              {formatRecentCountLabel(c.recentEventsCount)}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onToggleFollowEntity(c.id)}
                          className={`min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                            c.isFollowed
                              ? 'bg-zinc-800 text-white border border-zinc-700'
                              : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white border border-zinc-800'
                          }`}
                        >
                          {c.isFollowed ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {searchResults.people.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 font-mono">
                    Pessoas ({searchResults.people.length})
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {searchResults.people.map((p) => (
                      <div
                        key={p.id}
                        className="p-3.5 rounded-xl border border-[#1e2026] bg-[#111215] flex items-center justify-between hover:border-zinc-700 transition"
                      >
                        <div
                          onClick={() => onOpenEntity(p)}
                          className="flex items-center space-x-3 cursor-pointer overflow-hidden"
                        >
                          {renderEntityLogo(
                            p.name,
                            p.brandColor,
                            p.type,
                            p.imageUrl,
                            p.logoUrl || p.avatarUrl,
                            p.website
                          )}
                          <div className="overflow-hidden">
                            <div className="text-xs font-bold text-white truncate">{p.name}</div>
                            <div className="text-[11px] text-zinc-400 truncate">
                              {formatRecentCountLabel(p.recentEventsCount)}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onToggleFollowEntity(p.id)}
                          className={`min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                            p.isFollowed
                              ? 'bg-zinc-800 text-white border border-zinc-700'
                              : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white border border-zinc-800'
                          }`}
                        >
                          {p.isFollowed ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {searchResults.topics.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 font-mono">
                    Temas ({searchResults.topics.length})
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {searchResults.topics.map((t) => (
                      <div
                        key={t.id}
                        className="p-3.5 rounded-xl border border-[#1e2026] bg-[#111215] flex items-center justify-between hover:border-zinc-700 transition"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            const targetKey = t.slug || t.id;
                            setSelectedPillCategory((prev) => (prev === targetKey ? 'all' : targetKey));
                            setSearchQuery('');
                          }}
                          className="flex items-center space-x-3 overflow-hidden flex-1 text-left cursor-pointer"
                        >
                          {renderEntityLogo(t.name, t.brandColor, 'Tema')}
                          <div className="overflow-hidden">
                            <div className="text-xs font-bold text-white truncate">{t.name}</div>
                            <div className="text-[11px] text-zinc-400 truncate">
                              {formatRecentCountLabel(t.recentEventsCount)}
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => onToggleFollowTopic(t.id)}
                          className={`min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                            t.isFollowed
                              ? 'bg-zinc-800 text-white border border-zinc-700'
                              : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white border border-zinc-800'
                          }`}
                        >
                          {t.isFollowed ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {searchResults.sources.length > 0 && (
                <div className="space-y-3">
                  <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-400 font-mono">
                    Fontes ({searchResults.sources.length})
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                    {searchResults.sources.map((s) => (
                      <div
                        key={s.id}
                        className="p-3.5 rounded-xl border border-[#1e2026] bg-[#111215] flex items-center justify-between hover:border-zinc-700 transition"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedSourceFilter((prev) => (prev === s.id ? null : s.id));
                            setSearchQuery('');
                          }}
                          className="flex items-center space-x-3 overflow-hidden flex-1 text-left cursor-pointer"
                        >
                          {renderEntityLogo(
                            s.name,
                            s.brandColor,
                            'source',
                            s.logoUrl,
                            s.logoUrl,
                            undefined,
                            s.domain
                          )}
                          <div className="overflow-hidden">
                            <div className="text-xs font-bold text-white truncate">{s.name}</div>
                            <div className="text-[11px] text-zinc-400 truncate">{s.domain}</div>
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={() => onToggleFollowSource(s.id)}
                          className={`min-w-[36px] min-h-[36px] rounded-lg flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                            s.isFollowed
                              ? 'bg-zinc-800 text-white border border-zinc-700'
                              : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-400 hover:text-white border border-zinc-800'
                          }`}
                        >
                          {s.isFollowed ? <Check className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        /* ================= VISTA DE DESCOBERTA AO VIVO ================= */
        <div className="space-y-9">
          {/* 4. SEÇÃO: EM ALTA AGORA (dados reais do backend/catálogo) */}
          <section className="space-y-3.5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white tracking-tight">
                Entidades em alta agora
              </h2>
              {selectedEntityFilter && (
                <button
                  type="button"
                  onClick={() => setSelectedEntityFilter(null)}
                  className="text-xs text-zinc-400 hover:text-white transition flex items-center gap-0.5 cursor-pointer"
                >
                  <span>Limpar filtro</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {trendingEntitiesList.length === 0 ? (
              <div className="p-6 rounded-2xl border border-[#1e2026] bg-[#111215] text-xs text-zinc-400 text-center">
                Nenhuma entidade em destaque no período atual.
              </div>
            ) : (
              <>
                <div className="hidden sm:grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
                  {trendingEntitiesList.map((item) => {
                    const isSelected = selectedEntityFilter === item.id;
                    return (
                      <div
                        key={item.id}
                        className={`p-3.5 rounded-2xl border transition flex flex-col justify-between space-y-3 text-center items-center ${
                          isSelected
                            ? 'border-white/50 bg-[#161820]'
                            : 'border-[#1e2026] bg-[#111215] hover:border-zinc-700'
                        }`}
                      >
                        <div className="w-full flex justify-between items-center text-[10px] text-zinc-500 font-mono">
                          <span className="w-4 h-4 rounded-full bg-zinc-900 flex items-center justify-center font-bold">
                            {item.rank}
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedEntityFilter((prev) => (prev === item.id ? null : item.id))
                            }
                            className="text-[10px] text-zinc-400 hover:text-white cursor-pointer"
                          >
                            {isSelected ? 'Filtrando' : 'Filtrar'}
                          </button>
                        </div>

                        <button
                          type="button"
                          onClick={() => {
                            if (item.resolvedEntity) onOpenEntity(item.resolvedEntity);
                          }}
                          className="flex flex-col items-center space-y-1.5 cursor-pointer"
                        >
                          {renderEntityLogo(
                            item.name,
                            item.brandColor,
                            item.type,
                            item.imageUrl,
                            item.imageUrl,
                            item.website
                          )}
                          <div>
                            <div className="text-xs font-bold text-white truncate max-w-[120px]">
                              {item.name}
                            </div>
                            <div className="text-[10px] text-zinc-400 font-medium capitalize">
                              {item.type === 'person'
                                ? 'Pessoa'
                                : item.type === 'organization'
                                  ? 'Organização'
                                  : 'Empresa'}
                            </div>
                          </div>
                        </button>

                        <div className="w-full space-y-2">
                          <div className="text-[10px] text-zinc-500 font-mono">
                            {item.count > 0 ? `${item.count} eventos` : 'Sem eventos recentes'}
                          </div>
                          <button
                            type="button"
                            onClick={() => onToggleFollowEntity(item.id)}
                            className={`w-full min-h-[36px] py-1.5 px-2 rounded-xl text-xs font-semibold transition cursor-pointer flex items-center justify-center gap-1 ${
                              item.isFollowed
                                ? 'bg-zinc-800 text-zinc-200 border border-zinc-700 hover:bg-zinc-700'
                                : 'bg-white text-black hover:bg-zinc-200 shadow-sm'
                            }`}
                          >
                            {item.isFollowed ? (
                              <>
                                <Check className="w-3 h-3" />
                                <span>Seguindo</span>
                              </>
                            ) : (
                              <>
                                <Plus className="w-3 h-3" />
                                <span>Seguir</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Mobile vertical list (>= 44px touch targets) */}
                <div className="sm:hidden space-y-2.5">
                  {trendingEntitiesList.slice(0, 5).map((item) => (
                    <div
                      key={item.id}
                      className="p-3 rounded-2xl border border-[#1e2026] bg-[#111215] flex items-center justify-between gap-2"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (item.resolvedEntity) onOpenEntity(item.resolvedEntity);
                          else setSelectedEntityFilter(item.id);
                        }}
                        className="flex items-center space-x-3 overflow-hidden text-left flex-1 cursor-pointer"
                      >
                        <span className="font-mono text-xs font-bold text-zinc-500 w-4 text-center shrink-0">
                          {item.rank}
                        </span>
                        {renderEntityLogo(
                          item.name,
                          item.brandColor,
                          item.type,
                          item.imageUrl,
                          item.imageUrl,
                          item.website
                        )}
                        <div className="overflow-hidden">
                          <div className="text-xs font-bold text-white truncate">{item.name}</div>
                          <div className="text-[10px] text-zinc-400">
                            {item.count > 0 ? `${item.count} acontecimentos` : 'Sem eventos recentes'}
                          </div>
                        </div>
                      </button>

                      <button
                        type="button"
                        onClick={() => onToggleFollowEntity(item.id)}
                        className={`min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center transition cursor-pointer shrink-0 ${
                          item.isFollowed
                            ? 'bg-zinc-800 text-white border border-zinc-700'
                            : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                        }`}
                        aria-label={item.isFollowed ? `Seguindo ${item.name}` : `Seguir ${item.name}`}
                      >
                        {item.isFollowed ? <Check className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
                      </button>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>

          {/* 5. SEÇÃO: TEMAS EM DESCOBERTA (FACETAS REAIS) */}
          <section className="space-y-3.5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white tracking-tight">
                Temas e Facetas Editoriais
              </h2>
              {selectedPillCategory !== 'all' && (
                <button
                  type="button"
                  onClick={() => setSelectedPillCategory('all')}
                  className="text-xs text-zinc-400 hover:text-white transition flex items-center gap-0.5 cursor-pointer"
                >
                  <span>Ver todos</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              {topicFacetCards.map((topicCard) => {
                const isActiveTopic =
                  selectedPillCategory.toLowerCase() === topicCard.slug.toLowerCase() ||
                  selectedPillCategory.toLowerCase() === topicCard.name.toLowerCase();
                return (
                  <div
                    key={topicCard.id}
                    className={`p-3.5 rounded-2xl border transition flex items-center justify-between gap-2 ${
                      isActiveTopic
                        ? 'border-white/50 bg-[#161820]'
                        : 'border-[#1e2026] bg-[#111215] hover:border-zinc-700/80'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedPillCategory((prev) =>
                          prev === topicCard.slug ? 'all' : topicCard.slug
                        )
                      }
                      className="flex items-center gap-2.5 min-w-0 text-left flex-1 cursor-pointer"
                    >
                      <div className="w-8 h-8 rounded-lg bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0">
                        <Layers className="w-4 h-4 text-zinc-300" />
                      </div>
                      <div className="min-w-0">
                        <div className="text-xs font-bold text-white truncate">{topicCard.name}</div>
                        <div className="text-[10px] text-zinc-400 font-mono truncate">
                          {topicCard.count > 0
                            ? `${topicCard.count} acontecimentos`
                            : 'Sem eventos recentes'}
                        </div>
                      </div>
                    </button>

                    {topicCard.topicId && (
                      <button
                        type="button"
                        onClick={() => onToggleFollowTopic(topicCard.topicId!)}
                        className={`min-w-[34px] min-h-[34px] rounded-lg flex items-center justify-center transition cursor-pointer shrink-0 ${
                          topicCard.isFollowed
                            ? 'bg-zinc-800 text-white border border-zinc-700'
                            : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                        }`}
                        title={topicCard.isFollowed ? 'Deixar de seguir tema' : 'Seguir tema'}
                      >
                        {topicCard.isFollowed ? (
                          <Check className="w-3.5 h-3.5" />
                        ) : (
                          <Plus className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* 6. SEÇÃO: DESCOBERTA DE ACONTECIMENTOS (LIVE SERVER DISCOVERY) */}
          <section className="space-y-3.5">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-bold text-white tracking-tight">
                  Descoberta de Acontecimentos
                </h2>
                <p className="text-xs text-zinc-400">
                  {typeof exploreFacets?.totalEvaluatedEvents === 'number'
                    ? `${exploreFacets.totalEvaluatedEvents} acontecimentos avaliados nesta janela`
                    : 'Fatos recentes cruzados de múltiplas fontes'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadExploreDiscovery(null)}
                disabled={exploreLoading}
                className="text-xs text-zinc-400 hover:text-white flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-zinc-800 bg-[#111215] cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${exploreLoading ? 'animate-spin' : ''}`} />
                <span>Atualizar</span>
              </button>
            </div>

            {exploreError ? (
              <div className="p-5 rounded-2xl border border-red-900/50 bg-red-950/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-red-200">
                <span>{exploreError}</span>
                <button
                  type="button"
                  onClick={() => void loadExploreDiscovery(null)}
                  className="px-3.5 py-2 rounded-xl bg-white text-black font-bold cursor-pointer self-start sm:self-auto"
                >
                  Tentar novamente
                </button>
              </div>
            ) : exploreLoading && exploreEvents.length === 0 ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                {[0, 1, 2, 3].map((idx) => (
                  <div
                    key={idx}
                    className="h-36 rounded-2xl border border-[#1e2026] bg-[#111215] animate-pulse p-4"
                  />
                ))}
              </div>
            ) : exploreEvents.length === 0 ? (
              <div className="p-8 rounded-2xl border border-[#1e2026] bg-[#111215] text-center space-y-3">
                <p className="text-xs text-zinc-400">
                  Nenhum acontecimento encontrado para os filtros aplicados no Explorar.
                </p>
                {hasActiveDiscoveryFilters && (
                  <button
                    type="button"
                    onClick={resetAllFilters}
                    className="px-4 py-2 rounded-xl bg-white text-black text-xs font-bold hover:bg-zinc-200 transition cursor-pointer"
                  >
                    Restaurar descoberta completa
                  </button>
                )}
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  {exploreEvents.map((ev) => {
                    const sourceCount = ev.sources?.length || 0;
                    return (
                      <button
                        type="button"
                        key={ev.id}
                        onClick={() => onOpenEvent(ev)}
                        className="text-left p-4 rounded-2xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700 transition space-y-2.5 cursor-pointer flex flex-col justify-between"
                      >
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400 font-mono">
                            <span className="truncate">{ev.category}</span>
                            <div className="flex items-center gap-2 shrink-0">
                              {ev.updatedSinceViewed && (
                                <span className="text-amber-300 font-sans font-semibold">
                                  Atualizado
                                </span>
                              )}
                              <span>{ev.relativeTime || 'Recente'}</span>
                            </div>
                          </div>
                          <h3 className="text-sm font-bold text-white leading-snug line-clamp-2">
                            {ev.title}
                          </h3>
                          <p className="text-xs text-zinc-400 line-clamp-2 leading-relaxed">
                            {ev.summary}
                          </p>
                        </div>

                        <div className="flex items-center justify-between gap-2 pt-1 text-[11px] text-zinc-400 border-t border-zinc-900">
                          <span className="flex items-center gap-1 font-mono">
                            <Clock className="w-3 h-3 text-zinc-500" />
                            <span>
                              {sourceCount > 0
                                ? `${sourceCount} ${sourceCount === 1 ? 'fonte' : 'fontes'}`
                                : ev.sourceCountText || 'Fonte verificada'}
                            </span>
                          </span>
                          {ev.explainability?.primaryReason && (
                            <span className="text-zinc-500 truncate max-w-[180px]">
                              {ev.explainability.primaryReason}
                            </span>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {exploreHasMore && exploreNextCursor && (
                  <div className="flex justify-center pt-1">
                    <button
                      type="button"
                      disabled={exploreLoadingMore}
                      onClick={() => void loadExploreDiscovery(exploreNextCursor)}
                      className="min-h-[44px] px-5 py-2.5 rounded-xl border border-zinc-800 bg-[#111215] hover:bg-zinc-900 text-xs font-semibold text-zinc-200 hover:text-white transition cursor-pointer disabled:opacity-60"
                    >
                      {exploreLoadingMore
                        ? 'Carregando mais acontecimentos...'
                        : 'Carregar mais acontecimentos'}
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* 7. SEÇÃO: SUBTABS DE CATÁLOGO (Empresas, Pessoas, Organizações, Fontes, Temas) */}
          <section className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#1a1c22] pb-3">
              <HorizontalFilterTabs
                tabs={[
                  { id: 'companies', label: 'Empresas' },
                  { id: 'people', label: 'Pessoas' },
                  { id: 'organizations', label: 'Organizações' },
                  { id: 'sources', label: 'Fontes' },
                  { id: 'topics', label: 'Temas' }
                ]}
                activeTabId={selectedSubTab}
                onSelectTab={(id) => {
                  setSelectedSubTab(id as any);
                  setCatalogRenderLimit(24);
                }}
                ariaLabel="Tipos de entidades no explorar"
              />

              <span className="text-xs text-zinc-500 font-mono self-end sm:self-auto">
                {selectedSubTab === 'companies' && `${companies.length} empresas`}
                {selectedSubTab === 'people' && `${people.length} pessoas`}
                {selectedSubTab === 'organizations' && `${organizations.length} organizações`}
                {selectedSubTab === 'sources' && `${sources.length} fontes`}
                {selectedSubTab === 'topics' && `${topics.length} temas`}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
              {selectedSubTab === 'companies' &&
                companies.slice(0, catalogRenderLimit).map((company) => (
                  <div
                    key={company.id}
                    className="p-3.5 rounded-2xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700/80 transition flex items-center justify-between"
                  >
                    <div
                      onClick={() => onOpenEntity(company)}
                      className="flex items-center space-x-3 cursor-pointer overflow-hidden flex-1"
                    >
                      {renderEntityLogo(
                        company.name,
                        company.brandColor,
                        company.type,
                        company.imageUrl,
                        company.logoUrl,
                        company.website
                      )}
                      <div className="overflow-hidden">
                        <div className="text-xs font-bold text-white truncate">{company.name}</div>
                        <div className="text-[11px] text-zinc-400 truncate">
                          {company.sector || 'Empresa'}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                          {formatRecentCountLabel(company.recentEventsCount)}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onToggleFollowEntity(company.id)}
                      className={`min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                        company.isFollowed
                          ? 'bg-zinc-800 text-white border border-zinc-700'
                          : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                      }`}
                    >
                      {company.isFollowed ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Plus className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ))}

              {selectedSubTab === 'people' &&
                people.slice(0, catalogRenderLimit).map((person) => (
                  <div
                    key={person.id}
                    className="p-3.5 rounded-2xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700/80 transition flex items-center justify-between"
                  >
                    <div
                      onClick={() => onOpenEntity(person)}
                      className="flex items-center space-x-3 cursor-pointer overflow-hidden flex-1"
                    >
                      {renderEntityLogo(
                        person.name,
                        person.brandColor,
                        person.type,
                        person.imageUrl,
                        person.logoUrl || person.avatarUrl,
                        person.website
                      )}
                      <div className="overflow-hidden">
                        <div className="text-xs font-bold text-white truncate">{person.name}</div>
                        <div className="text-[11px] text-zinc-400 truncate">
                          {person.role || person.sector || 'Pessoa pública'}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                          {formatRecentCountLabel(person.recentEventsCount)}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onToggleFollowEntity(person.id)}
                      className={`min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                        person.isFollowed
                          ? 'bg-zinc-800 text-white border border-zinc-700'
                          : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                      }`}
                    >
                      {person.isFollowed ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Plus className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ))}

              {selectedSubTab === 'organizations' &&
                organizations.slice(0, catalogRenderLimit).map((org) => (
                  <div
                    key={org.id}
                    className="p-3.5 rounded-2xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700/80 transition flex items-center justify-between"
                  >
                    <div
                      onClick={() => onOpenEntity(org)}
                      className="flex items-center space-x-3 cursor-pointer overflow-hidden flex-1"
                    >
                      {renderEntityLogo(
                        org.name,
                        org.brandColor,
                        org.type,
                        org.imageUrl,
                        org.logoUrl,
                        org.website
                      )}
                      <div className="overflow-hidden">
                        <div className="text-xs font-bold text-white truncate">{org.name}</div>
                        <div className="text-[11px] text-zinc-400 truncate">
                          {org.sector || 'Organização'}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                          {formatRecentCountLabel(org.recentEventsCount)}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => onToggleFollowEntity(org.id)}
                      className={`min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                        org.isFollowed
                          ? 'bg-zinc-800 text-white border border-zinc-700'
                          : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                      }`}
                    >
                      {org.isFollowed ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Plus className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ))}

              {selectedSubTab === 'sources' &&
                sources.slice(0, catalogRenderLimit).map((src) => (
                  <div
                    key={src.id}
                    className="p-3.5 rounded-2xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700/80 transition flex items-center justify-between"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedSourceFilter((prev) => (prev === src.id ? null : src.id))
                      }
                      className="flex items-center space-x-3 overflow-hidden flex-1 text-left cursor-pointer"
                    >
                      {renderEntityLogo(
                        src.name,
                        src.brandColor,
                        'source',
                        src.logoUrl,
                        src.logoUrl,
                        undefined,
                        src.domain
                      )}
                      <div className="overflow-hidden">
                        <div className="text-xs font-bold text-white truncate">{src.name}</div>
                        <div className="text-[11px] text-zinc-400 truncate">{src.domain}</div>
                        <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                          {formatRecentCountLabel(src.recentEventsCount)}
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => onToggleFollowSource(src.id)}
                      className={`min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                        src.isFollowed
                          ? 'bg-zinc-800 text-white border border-zinc-700'
                          : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                      }`}
                    >
                      {src.isFollowed ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Plus className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ))}

              {selectedSubTab === 'topics' && topics.length === 0 && (
                <div className="col-span-full rounded-2xl border border-[#1e2026] bg-[#111215] p-6 text-center text-xs text-zinc-400">
                  Nenhum tema disponível no catálogo no momento.
                </div>
              )}

              {selectedSubTab === 'topics' &&
                topics.slice(0, catalogRenderLimit).map((topic) => (
                  <div
                    key={topic.id}
                    className="p-3.5 rounded-2xl border border-[#1e2026] bg-[#111215] hover:border-zinc-700/80 transition flex items-center justify-between"
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedPillCategory((prev) =>
                          prev === (topic.slug || topic.id) ? 'all' : (topic.slug || topic.id)
                        )
                      }
                      className="flex items-center space-x-3 overflow-hidden flex-1 text-left cursor-pointer"
                    >
                      {renderEntityLogo(topic.name, topic.brandColor, 'Tema')}
                      <div className="overflow-hidden">
                        <div className="text-xs font-bold text-white truncate">{topic.name}</div>
                        <div className="text-[11px] text-zinc-400 truncate">
                          {topic.description || 'Tema editorial'}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono mt-0.5">
                          {formatRecentCountLabel(topic.recentEventsCount)}
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => onToggleFollowTopic(topic.id)}
                      className={`min-w-[40px] min-h-[40px] rounded-xl flex items-center justify-center transition cursor-pointer shrink-0 ml-2 ${
                        topic.isFollowed
                          ? 'bg-zinc-800 text-white border border-zinc-700'
                          : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                      }`}
                    >
                      {topic.isFollowed ? (
                        <Check className="w-4 h-4" />
                      ) : (
                        <Plus className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                ))}
            </div>
            {((selectedSubTab === 'companies' && companies.length > catalogRenderLimit) ||
              (selectedSubTab === 'people' && people.length > catalogRenderLimit) ||
              (selectedSubTab === 'organizations' && organizations.length > catalogRenderLimit) ||
              (selectedSubTab === 'sources' && sources.length > catalogRenderLimit) ||
              (selectedSubTab === 'topics' && topics.length > catalogRenderLimit)) && (
              <div className="flex justify-center pt-2">
                <button
                  type="button"
                  onClick={() => setCatalogRenderLimit((prev) => prev + 24)}
                  className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-800 bg-[#111215] hover:bg-zinc-900 text-xs font-semibold text-zinc-300 hover:text-white transition cursor-pointer"
                >
                  Mostrar mais itens
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};
