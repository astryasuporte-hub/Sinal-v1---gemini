/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6 — M04 & M07: Relevância Editorial Global Explicável + Personalização Real com Diversidade
 *
 * Separa rigorosamente:
 * 1. Relevância Editorial Global (sinais determinísticos auditáveis — nunca mistura opinião/fonte única com fato multi-fonte confirmado)
 * 2. Relevância Pessoal do Usuário (entidades, tópicos e veículos seguidos + histórico salvo/visto + quota de descoberta + anti-bolha)
 */

import { EditorialLifecycleState } from './clustering.js';
import { FactModality } from './deduplication.js';

export interface GlobalRelevanceBreakdown {
  recencyScore: number;
  sourceAuthorityScore: number;
  sourceDiversityScore: number;
  factualImportanceScore: number;
  evidenceQualityScore: number;
  lifecycleBonus: number;
  antiDominancePenalty: number;
  capApplied?: string | null;
  total: number;
}

export interface GlobalRelevanceInput {
  publishedAt: string | Date;
  lastUpdatedAt?: string | Date;
  sourceAuthorities: number[];
  sourceDiversityCount: number;
  articleCount: number;
  editorialState: EditorialLifecycleState;
  modality: FactModality;
  entityCount: number;
  hasDescriptionEvidence: boolean;
  sameTopicFrequencyInBatch?: number;
  now?: Date;
}

/**
 * M04: Pontuação Editorial Global determinística, transparente e calibrada (10..99).
 */
export function computeGlobalRelevanceScore(input: GlobalRelevanceInput): GlobalRelevanceBreakdown {
  const nowMs = (input.now || new Date()).getTime();
  const refMs = new Date(input.lastUpdatedAt || input.publishedAt).getTime();
  const ageHours = Number.isFinite(refMs) ? Math.max(0, (nowMs - refMs) / 3_600_000) : 24;

  // 1. Recência (0..26 pts, meia-vida ~30h)
  let recencyScore = 26;
  if (ageHours <= 2) recencyScore = 26;
  else if (ageHours <= 6) recencyScore = 24;
  else if (ageHours <= 12) recencyScore = 22;
  else if (ageHours <= 24) recencyScore = 21;
  else if (ageHours <= 48) recencyScore = 15;
  else if (ageHours <= 96) recencyScore = 9;
  else recencyScore = 3;

  // 2. Autoridade média das fontes (0..20 pts)
  const auths = input.sourceAuthorities.length > 0 ? input.sourceAuthorities : [75];
  const avgAuth = auths.reduce((acc, a) => acc + Math.max(10, Math.min(100, a)), 0) / auths.length;
  const sourceAuthorityScore = Math.round((avgAuth / 100) * 20);

  // 3. Diversidade de fontes independentes (0..24 pts)
  const div = Math.max(1, input.sourceDiversityCount);
  let sourceDiversityScore = 10;
  if (div === 2) sourceDiversityScore = 16;
  else if (div === 3) sourceDiversityScore = 20;
  else if (div >= 4) sourceDiversityScore = 24;

  // 4. Importância factual & entidade (0..16 pts)
  let factualImportanceScore = 8;
  if (input.entityCount >= 2) factualImportanceScore += 5;
  else if (input.entityCount === 1) factualImportanceScore += 3;
  if (input.modality === 'CONFIRMED') factualImportanceScore += 3;
  else if (input.modality === 'FORECAST') factualImportanceScore -= 2;
  factualImportanceScore = Math.max(2, Math.min(16, factualImportanceScore));

  // 5. Qualidade de evidência / completude (0..8 pts)
  const evidenceQualityScore = (input.hasDescriptionEvidence ? 5 : 1) + (input.articleCount >= 2 ? 3 : 1);

  // 6. Ciclo de vida (0..5 pts ou penalidade em CLOSED/RETRACTED)
  let lifecycleBonus = 2;
  if (input.editorialState === 'CONFIRMED') lifecycleBonus = 5;
  else if (input.editorialState === 'UPDATED') lifecycleBonus = 4;
  else if (input.editorialState === 'CORRECTION') lifecycleBonus = 4;
  else if (input.editorialState === 'STABILIZED') lifecycleBonus = 2;
  else if (input.editorialState === 'CLOSED') lifecycleBonus = -8;
  else if (input.editorialState === 'RETRACTED') lifecycleBonus = -18;

  // 7. Penalidade anti-dominância por excesso repetitivo do mesmo tema no lote
  const topicFreq = Math.max(0, Number(input.sameTopicFrequencyInBatch || 0));
  const antiDominancePenalty = topicFreq > 3 ? Math.min(12, (topicFreq - 3) * 3) : 0;

  let rawTotal =
    recencyScore +
    sourceAuthorityScore +
    sourceDiversityScore +
    factualImportanceScore +
    evidenceQualityScore +
    lifecycleBonus -
    antiDominancePenalty;

  let capApplied: string | null = null;
  // Proteção editorial: opinião/previsão de fonte única NUNCA recebe score de consenso confirmado
  if (div === 1 && input.modality === 'FORECAST') {
    if (rawTotal > 74) {
      rawTotal = 74;
      capApplied = 'SINGLE_SOURCE_FORECAST_CAP';
    }
  } else if (div === 1) {
    if (rawTotal > 82) {
      rawTotal = 82;
      capApplied = 'SINGLE_SOURCE_CAP';
    }
  }

  const total = Math.max(10, Math.min(99, Math.round(rawTotal)));

  return {
    recencyScore,
    sourceAuthorityScore,
    sourceDiversityScore,
    factualImportanceScore,
    evidenceQualityScore,
    lifecycleBonus,
    antiDominancePenalty,
    capApplied,
    total,
  };
}

export interface ViewedEventState {
  viewedAt: string;
  lastEventUpdatedAt?: string | null;
}

export interface UserPersonalizationProfile {
  userId?: string;
  followedEntityIds: Set<string>;
  followedTopicIds?: Set<string>;
  followedTopicSlugs: Set<string>;
  followedTopicNames: Set<string>;
  followedSourceIds: Set<string>;
  followedSourceDomains: Set<string>;
  onboardingThemeSlugs?: Set<string>;
  onboardingThemeNames?: Set<string>;
  savedTopicSlugs: Set<string>;
  savedEventIds?: Set<string>;
  viewedEventIds: Set<string>;
  viewedEventsMap?: Map<string, ViewedEventState>;
  hiddenEventIds: Set<string>;
  hasCompletedOnboarding?: boolean;
  prefsLoadErrors?: number;
}

export type FeedExplainabilityReasonCode =
  | 'followed_event_update'
  | 'entity_follow'
  | 'topic_follow'
  | 'source_follow'
  | 'user_interest_topic'
  | 'saved_topic_affinity'
  | 'updated_since_viewed'
  | 'discovery_slot'
  | 'global_relevance';

export interface FeedExplainabilityReason {
  code: FeedExplainabilityReasonCode;
  kind: 'entity' | 'topic' | 'source' | 'update' | 'editorial';
  label: string;
  entityId?: string;
  entityName?: string;
  topicId?: string;
  topicSlug?: string;
  topicName?: string;
  sourceId?: string;
  sourceName?: string;
}

export interface FeedExplainability {
  primaryReason: string;
  reasons: FeedExplainabilityReason[];
  isDiscoverySlot: boolean;
  matchedFollowsCount: number;
  coldStart: boolean;
}

export type ReadingContinuityStatus = 'unread' | 'viewed' | 'saved' | 'updated_since_viewed';

export interface ReadingContinuityState {
  status: ReadingContinuityStatus;
  isViewed: boolean;
  isSaved: boolean;
  viewedAt: string | null;
  updatedSinceViewed: boolean;
  lastMaterialChangeAt: string | null;
}

export interface RankableFeedEvent {
  id: string;
  title: string;
  category: string;
  topicIds?: string[];
  topicSlugs?: string[];
  topics?: Array<{ id?: string; name?: string; slug?: string }>;
  relevanceScore: number;
  publishedAt: string;
  updatedAt?: string;
  lastFactChangeAt?: string | null;
  whatChanged?: string | null;
  sourcesConfirmedCount?: number;
  entities?: Array<{ id: string; name: string }>;
  sources?: Array<{ id?: string; domain?: string; sourceName?: string }>;
  [key: string]: any;
}

export interface PersonalizedFeedEvent<T extends RankableFeedEvent> {
  event: T;
  globalScore: number;
  globalRelevanceScore: number;
  personalBoost: number;
  personalRelevanceScore: number;
  discoveryScore: number;
  finalScore: number;
  finalFeedScore: number;
  isDiscoverySlot: boolean;
  personalRelevanceReason: string | null;
  explainability: FeedExplainability;
  readingState: ReadingContinuityState;
}

function normToken(raw: unknown): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function normSlug(raw: unknown): string {
  return normToken(raw)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function computeReadingStateForEvent(
  ev: RankableFeedEvent,
  profile?: UserPersonalizationProfile | null
): ReadingContinuityState {
  const idStr = String(ev.id);
  const viewedRecord = profile?.viewedEventsMap?.get(idStr);
  const isViewed = Boolean(viewedRecord || profile?.viewedEventIds?.has(idStr));
  const isSaved = Boolean(profile?.savedEventIds?.has(idStr) || ev.isSaved);
  const viewedAt = viewedRecord?.viewedAt || null;

  const materialChangeCandidate = ev.lastFactChangeAt || (ev.whatChanged ? ev.updatedAt : null) || null;
  let updatedSinceViewed = false;
  if (isViewed && viewedAt) {
    const viewedMs = Date.parse(viewedAt);
    const changeRef = materialChangeCandidate || ev.updatedAt || null;
    const changeMs = changeRef ? Date.parse(String(changeRef)) : NaN;
    if (Number.isFinite(viewedMs) && Number.isFinite(changeMs) && changeMs > viewedMs + 1000) {
      updatedSinceViewed = true;
    }
  }

  let status: ReadingContinuityStatus = 'unread';
  if (updatedSinceViewed) status = 'updated_since_viewed';
  else if (isSaved) status = 'saved';
  else if (isViewed) status = 'viewed';

  return {
    status,
    isViewed,
    isSaved,
    viewedAt,
    updatedSinceViewed,
    lastMaterialChangeAt: materialChangeCandidate ? String(materialChangeCandidate) : null,
  };
}

export function matchEventToUserFollows(
  ev: RankableFeedEvent,
  profile?: UserPersonalizationProfile | null
) {
  if (!profile) {
    return {
      matches: false,
      matchedEntities: [] as Array<{ id: string; name: string }>,
      matchedTopics: [] as Array<{ id?: string; slug: string; name: string }>,
      matchedSources: [] as Array<{ id?: string; domain?: string; sourceName?: string }>,
    };
  }

  const matchedEntities = (ev.entities || []).filter((e) => profile.followedEntityIds.has(String(e.id)));

  const matchedTopics: Array<{ id?: string; slug: string; name: string }> = [];
  const seenTopicKey = new Set<string>();

  const eventTopicRecords: Array<{ id?: string; slug: string; name: string }> = [];
  if (Array.isArray(ev.topics) && ev.topics.length > 0) {
    for (const t of ev.topics) {
      eventTopicRecords.push({
        id: t.id ? String(t.id) : undefined,
        slug: normSlug(t.slug || t.name || ''),
        name: String(t.name || t.slug || ''),
      });
    }
  }
  if (Array.isArray(ev.topicSlugs)) {
    for (let i = 0; i < ev.topicSlugs.length; i++) {
      const sl = normSlug(ev.topicSlugs[i]);
      const tid = Array.isArray(ev.topicIds) ? ev.topicIds[i] : undefined;
      if (sl && !eventTopicRecords.some((x) => x.slug === sl)) {
        eventTopicRecords.push({ id: tid ? String(tid) : undefined, slug: sl, name: ev.category || sl });
      }
    }
  }
  if (ev.category) {
    const catSlug = normSlug(ev.category);
    if (catSlug && !eventTopicRecords.some((x) => x.slug === catSlug)) {
      eventTopicRecords.push({ slug: catSlug, name: ev.category });
    }
  }

  for (const t of eventTopicRecords) {
    const idHit = Boolean(t.id && profile.followedTopicIds?.has(t.id));
    const slugHit = Boolean(t.slug && profile.followedTopicSlugs.has(t.slug));
    const nameHit = Boolean(t.name && profile.followedTopicNames.has(normToken(t.name)));
    if (idHit || slugHit || nameHit) {
      const k = t.id || t.slug || normToken(t.name);
      if (!seenTopicKey.has(k)) {
        seenTopicKey.add(k);
        matchedTopics.push(t);
      }
    }
  }

  const matchedSources = (ev.sources || []).filter(
    (s) =>
      (s.id && profile.followedSourceIds.has(String(s.id))) ||
      (s.domain && profile.followedSourceDomains.has(String(s.domain).toLowerCase()))
  );

  return {
    matches: matchedEntities.length > 0 || matchedTopics.length > 0 || matchedSources.length > 0,
    matchedEntities,
    matchedTopics,
    matchedSources,
  };
}

function hasAnyPersonalProfileSignals(profile?: UserPersonalizationProfile | null): boolean {
  if (!profile) return false;
  return (
    profile.followedEntityIds.size > 0 ||
    (profile.followedTopicIds?.size || 0) > 0 ||
    profile.followedTopicSlugs.size > 0 ||
    profile.followedTopicNames.size > 0 ||
    profile.followedSourceIds.size > 0 ||
    profile.followedSourceDomains.size > 0 ||
    (profile.onboardingThemeSlugs?.size || 0) > 0 ||
    profile.savedTopicSlugs.size > 0
  );
}

/**
 * M07 & V2.7: Ordenação inteligente server-side separando:
 * - globalRelevanceScore (editorial objetivo, recência e convergência de fontes)
 * - personalRelevanceScore (entidades/tópicos/fontes seguidos, onboarding, atualizações após leitura)
 * - finalFeedScore (composição explicável + proteção anti-bolha + slot de descoberta)
 */
export function rankFeedEvents<T extends RankableFeedEvent>(
  events: T[],
  profile?: UserPersonalizationProfile | null,
  options?: {
    sortMode?: 'personalized' | 'relevance' | 'recent' | 'following' | 'explore' | 'trending';
    nowMs?: number;
  }
): Array<PersonalizedFeedEvent<T>> {
  const sortMode = options?.sortMode || (profile ? 'personalized' : 'relevance');
  const nowMs = options?.nowMs ?? Date.now();
  const coldStart = !hasAnyPersonalProfileSignals(profile);

  const visible = events.filter((ev) => !(profile?.hiddenEventIds.has(String(ev.id))));

  const scored: Array<PersonalizedFeedEvent<T>> = visible.map((ev) => {
    const baseRelevance = Math.max(10, Math.min(99, Number(ev.relevanceScore || 50)));
    const refMs = Date.parse(String(ev.lastFactChangeAt || ev.updatedAt || ev.publishedAt || ''));
    const ageHours = Number.isFinite(refMs) ? Math.max(0, (nowMs - refMs) / 3_600_000) : 24;

    // Decaimento temporal leve na pontuação dinâmica de feed (sem alterar o relevanceScore persistido)
    const recencyAdjustment =
      ageHours <= 4 ? 4 : ageHours <= 12 ? 2 : ageHours <= 24 ? 0 : ageHours <= 48 ? -4 : ageHours <= 96 ? -9 : -14;
    const convergenceBonus =
      Number(ev.sourcesConfirmedCount || ev.sources?.length || 1) >= 3
        ? 4
        : Number(ev.sourcesConfirmedCount || ev.sources?.length || 1) === 2
          ? 2
          : 0;
    const materialUpdateBonus = ev.whatChanged ? 4 : 0;

    const globalRelevanceScore = Math.max(
      10,
      Math.min(105, Math.round(baseRelevance + recencyAdjustment + convergenceBonus + materialUpdateBonus))
    );
    const discoveryScore = Math.max(
      10,
      Math.min(105, Math.round(baseRelevance + convergenceBonus + (ev.whatChanged ? 3 : 0)))
    );
    const readingState = computeReadingStateForEvent(ev, profile);

    if (!profile || (sortMode !== 'personalized' && sortMode !== 'following')) {
      const editorialReason: FeedExplainabilityReason = ev.whatChanged
        ? {
            code: 'global_relevance',
            kind: 'update',
            label: 'Atualização relevante de acontecimento em curso',
          }
        : {
            code: 'global_relevance',
            kind: 'editorial',
            label:
              Number(ev.sourcesConfirmedCount || ev.sources?.length || 1) >= 2
                ? 'Alta convergência multi-fonte e relevância editorial'
                : 'Relevância editorial global',
          };

      return {
        event: ev,
        globalScore: globalRelevanceScore,
        globalRelevanceScore,
        personalBoost: 0,
        personalRelevanceScore: 0,
        discoveryScore,
        finalScore: sortMode === 'trending' ? discoveryScore + recencyAdjustment : globalRelevanceScore,
        finalFeedScore: sortMode === 'trending' ? discoveryScore + recencyAdjustment : globalRelevanceScore,
        isDiscoverySlot: false,
        personalRelevanceReason: null,
        explainability: {
          primaryReason: editorialReason.label,
          reasons: [editorialReason],
          isDiscoverySlot: false,
          matchedFollowsCount: 0,
          coldStart,
        },
        readingState,
      };
    }

    let boost = 0;
    const explainReasons: FeedExplainabilityReason[] = [];
    const followMatch = matchEventToUserFollows(ev, profile);
    const matchedFollowsCount =
      followMatch.matchedEntities.length +
      followMatch.matchedTopics.length +
      followMatch.matchedSources.length;

    // 1. Atualização material relevante desde a última leitura ou em item seguido
    if (readingState.updatedSinceViewed) {
      boost += 16;
      explainReasons.push({
        code: 'updated_since_viewed',
        kind: 'update',
        label: 'Atualizado desde sua última leitura',
      });
    } else if (ev.whatChanged && matchedFollowsCount > 0) {
      boost += 8;
      explainReasons.push({
        code: 'followed_event_update',
        kind: 'update',
        label: 'Atualização relevante em item que você acompanha',
      });
    }

    // 2. Entidades seguidas (com vínculo DB verificado no evento)
    if (followMatch.matchedEntities.length > 0) {
      boost += Math.min(34, followMatch.matchedEntities.length * 22);
      for (const ent of followMatch.matchedEntities.slice(0, 2)) {
        explainReasons.push({
          code: 'entity_follow',
          kind: 'entity',
          label: `Você segue ${ent.name}`,
          entityId: ent.id,
          entityName: ent.name,
        });
      }
    }

    // 3. Tópicos seguidos explicitamente
    if (followMatch.matchedTopics.length > 0) {
      boost += 13;
      const top = followMatch.matchedTopics[0];
      explainReasons.push({
        code: 'topic_follow',
        kind: 'topic',
        label: `Você segue o tópico ${top.name || ev.category}`,
        topicId: top.id,
        topicSlug: top.slug,
        topicName: top.name || ev.category,
      });
    } else {
      // 4. Interesses declarados no Onboarding / Preferências (somente se não já contado como follow de tópico)
      const evTopicSlugs = new Set([
        ...(ev.topicSlugs || []).map((s) => normSlug(s)),
        normSlug(ev.category || ''),
      ]);
      const matchedOnboardingSlug = Array.from(evTopicSlugs).find(
        (sl) => sl && profile.onboardingThemeSlugs?.has(sl)
      );
      if (matchedOnboardingSlug) {
        boost += 9;
        explainReasons.push({
          code: 'user_interest_topic',
          kind: 'topic',
          label: `Alinhado ao seu interesse em ${ev.category}`,
          topicSlug: matchedOnboardingSlug,
          topicName: ev.category,
        });
      } else if (Array.from(evTopicSlugs).some((sl) => sl && profile.savedTopicSlugs.has(sl))) {
        boost += 5;
        explainReasons.push({
          code: 'saved_topic_affinity',
          kind: 'topic',
          label: `Relacionado a leituras salvas em ${ev.category}`,
          topicName: ev.category,
        });
      }
    }

    // 5. Fontes seguidas explicitamente
    if (followMatch.matchedSources.length > 0) {
      boost += Math.min(12, followMatch.matchedSources.length * 7);
      const src = followMatch.matchedSources[0];
      const srcName = src.sourceName || src.domain;
      if (srcName) {
        explainReasons.push({
          code: 'source_follow',
          kind: 'source',
          label: `Publicado por ${srcName}`,
          sourceId: src.id ? String(src.id) : undefined,
          sourceName: srcName,
        });
      }
    }

    // Decaimento suave apenas para itens já visualizados que NÃO tiveram atualização material após leitura
    const viewedPenalty = readingState.isViewed && !readingState.updatedSinceViewed ? -7 : 0;
    const personalRelevanceScore = boost + viewedPenalty;
    const finalFeedScore = globalRelevanceScore + personalRelevanceScore;

    if (explainReasons.length === 0) {
      explainReasons.push({
        code: 'global_relevance',
        kind: 'editorial',
        label: coldStart
          ? 'Destaque editorial de alta relevância'
          : 'Alta relevância editorial global',
      });
    }

    const primaryReason = explainReasons[0].label;

    return {
      event: ev,
      globalScore: globalRelevanceScore,
      globalRelevanceScore,
      personalBoost: personalRelevanceScore,
      personalRelevanceScore,
      discoveryScore,
      finalScore: finalFeedScore,
      finalFeedScore,
      isDiscoverySlot: false,
      personalRelevanceReason: explainReasons.some((r) => r.code !== 'global_relevance')
        ? explainReasons.map((r) => r.label).slice(0, 2).join(' · ')
        : null,
      explainability: {
        primaryReason,
        reasons: explainReasons,
        isDiscoverySlot: false,
        matchedFollowsCount,
        coldStart,
      },
      readingState,
    };
  });

  if (sortMode === 'recent') {
    scored.sort((a, b) => {
      const tDiff =
        Date.parse(b.event.publishedAt || b.event.updatedAt || '0') -
        Date.parse(a.event.publishedAt || a.event.updatedAt || '0');
      if (tDiff !== 0) return tDiff;
      return String(b.event.id).localeCompare(String(a.event.id));
    });
    return scored;
  }

  // Ordenação determinística inicial com tie-breaker por ID
  scored.sort((a, b) => {
    if (b.finalFeedScore !== a.finalFeedScore) return b.finalFeedScore - a.finalFeedScore;
    const tDiff =
      Date.parse(b.event.publishedAt || '0') - Date.parse(a.event.publishedAt || '0');
    if (tDiff !== 0) return tDiff;
    return String(b.event.id).localeCompare(String(a.event.id));
  });

  if (scored.length <= 3) return scored;

  // Re-ranqueamento de diversidade (evita bolha de mesmo tema/entidade) + slot controlado de descoberta
  const remaining = [...scored];
  const diversified: Array<PersonalizedFeedEvent<T>> = [];
  const topicCounts = new Map<string, number>();
  const entityCounts = new Map<string, number>();

  while (remaining.length > 0) {
    // Reserva o slot 4 (index 3) para descoberta global fora dos seguidos quando personalizado e não-cold-start
    if (sortMode === 'personalized' && !coldStart && diversified.length === 3) {
      const discoveryIdx = remaining.findIndex(
        (item) => item.explainability.matchedFollowsCount === 0 && item.globalRelevanceScore >= 78
      );
      if (discoveryIdx >= 0) {
        const [disc] = remaining.splice(discoveryIdx, 1);
        disc.isDiscoverySlot = true;
        disc.personalRelevanceReason = 'Descoberta editorial fora dos seus seguidos';
        disc.explainability = {
          primaryReason: 'Descoberta editorial fora dos seus seguidos',
          reasons: [
            {
              code: 'discovery_slot',
              kind: 'editorial',
              label: 'Descoberta editorial fora dos seus seguidos',
            },
            ...disc.explainability.reasons.filter((r) => r.code !== 'global_relevance'),
          ],
          isDiscoverySlot: true,
          matchedFollowsCount: 0,
          coldStart,
        };
        diversified.push(disc);
        const catKey = normToken(disc.event.category || 'geral');
        topicCounts.set(catKey, (topicCounts.get(catKey) || 0) + 1);
        continue;
      }
    }

    let bestIdx = 0;
    let bestEffective = -Infinity;
    const lookahead = Math.min(remaining.length, 15);

    for (let i = 0; i < lookahead; i++) {
      const cand = remaining[i];
      const catKey = normToken(cand.event.category || 'geral');
      const catSeen = topicCounts.get(catKey) || 0;
      const prevCatSame =
        diversified.length > 0 &&
        normToken(diversified[diversified.length - 1].event.category || '') === catKey;

      let entPenalty = 0;
      for (const ent of cand.event.entities || []) {
        const ec = entityCounts.get(String(ent.id)) || 0;
        if (ec >= 2) entPenalty += 7;
      }

      const diversityPenalty = (prevCatSame ? 10 : 0) + (catSeen >= 2 ? (catSeen - 1) * 5 : 0) + entPenalty;
      const effective = cand.finalFeedScore - diversityPenalty;
      if (effective > bestEffective) {
        bestEffective = effective;
        bestIdx = i;
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    diversified.push(picked);
    const pickedCat = normToken(picked.event.category || 'geral');
    topicCounts.set(pickedCat, (topicCounts.get(pickedCat) || 0) + 1);
    for (const ent of picked.event.entities || []) {
      entityCounts.set(String(ent.id), (entityCounts.get(String(ent.id)) || 0) + 1);
    }
  }

  return diversified;
}
