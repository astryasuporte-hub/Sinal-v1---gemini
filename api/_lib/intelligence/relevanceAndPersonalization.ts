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

export interface UserPersonalizationProfile {
  userId?: string;
  followedEntityIds: Set<string>;
  followedTopicSlugs: Set<string>;
  followedTopicNames: Set<string>;
  followedSourceIds: Set<string>;
  followedSourceDomains: Set<string>;
  savedTopicSlugs: Set<string>;
  viewedEventIds: Set<string>;
  hiddenEventIds: Set<string>;
}

export interface RankableFeedEvent {
  id: string;
  title: string;
  category: string;
  topicSlugs?: string[];
  relevanceScore: number;
  publishedAt: string;
  updatedAt?: string;
  entities?: Array<{ id: string; name: string }>;
  sources?: Array<{ id?: string; domain?: string; sourceName?: string }>;
  [key: string]: any;
}

export interface PersonalizedFeedEvent<T extends RankableFeedEvent> {
  event: T;
  globalScore: number;
  personalBoost: number;
  finalScore: number;
  isDiscoverySlot: boolean;
  personalRelevanceReason: string | null;
}

/**
 * M07: Ordenação personalizada server-side com proteção anti-bolha e diversidade temática/entidade.
 */
export function rankFeedEvents<T extends RankableFeedEvent>(
  events: T[],
  profile?: UserPersonalizationProfile | null,
  options?: { sortMode?: 'personalized' | 'relevance' | 'recent' }
): Array<PersonalizedFeedEvent<T>> {
  const sortMode = options?.sortMode || (profile ? 'personalized' : 'relevance');

  const visible = events.filter((ev) => !(profile?.hiddenEventIds.has(String(ev.id))));

  const scored: Array<PersonalizedFeedEvent<T>> = visible.map((ev) => {
    const globalScore = Number(ev.relevanceScore || 50);

    if (!profile || sortMode !== 'personalized') {
      return {
        event: ev,
        globalScore,
        personalBoost: 0,
        finalScore: globalScore,
        isDiscoverySlot: false,
        personalRelevanceReason: null,
      };
    }

    let boost = 0;
    const reasons: string[] = [];

    const matchedEntities = (ev.entities || []).filter((e) => profile.followedEntityIds.has(String(e.id)));
    if (matchedEntities.length > 0) {
      boost += Math.min(28, matchedEntities.length * 18);
      reasons.push(`Seguindo ${matchedEntities.slice(0, 2).map((e) => e.name).join(', ')}`);
    }

    const evTopicSlugs = new Set([
      ...(ev.topicSlugs || []).map((s) => s.toLowerCase()),
      String(ev.category || '').toLowerCase(),
    ]);
    const topicHit =
      Array.from(evTopicSlugs).some(
        (s) => profile.followedTopicSlugs.has(s) || profile.followedTopicNames.has(s)
      );
    if (topicHit) {
      boost += 12;
      reasons.push(`Tema ${ev.category}`);
    } else if (Array.from(evTopicSlugs).some((s) => profile.savedTopicSlugs.has(s))) {
      boost += 5;
      reasons.push(`Interesse em ${ev.category}`);
    }

    const matchedSources = (ev.sources || []).filter(
      (s) =>
        (s.id && profile.followedSourceIds.has(String(s.id))) ||
        (s.domain && profile.followedSourceDomains.has(String(s.domain).toLowerCase()))
    );
    if (matchedSources.length > 0) {
      boost += Math.min(12, matchedSources.length * 7);
      const srcName = matchedSources[0].sourceName || matchedSources[0].domain;
      if (srcName) reasons.push(`Veículo ${srcName}`);
    }

    // Decaimento suave se o usuário já visualizou (não oculta, apenas dá chance a novidades)
    const viewedPenalty = profile.viewedEventIds.has(String(ev.id)) ? -6 : 0;

    return {
      event: ev,
      globalScore,
      personalBoost: boost + viewedPenalty,
      finalScore: globalScore + boost + viewedPenalty,
      isDiscoverySlot: false,
      personalRelevanceReason: reasons.length > 0 ? reasons.join(' · ') : null,
    };
  });

  if (sortMode === 'recent') {
    scored.sort(
      (a, b) =>
        Date.parse(b.event.publishedAt || b.event.updatedAt || '0') -
        Date.parse(a.event.publishedAt || a.event.updatedAt || '0')
    );
    return scored;
  }

  // Ordenação inicial por score
  scored.sort((a, b) => {
    if (b.finalScore !== a.finalScore) return b.finalScore - a.finalScore;
    return Date.parse(b.event.publishedAt || '0') - Date.parse(a.event.publishedAt || '0');
  });

  // Re-ranqueamento de diversidade (evita repetição excessiva do mesmo tema/entidade) + slot de descoberta global
  if (scored.length <= 3) return scored;

  const remaining = [...scored];
  const diversified: Array<PersonalizedFeedEvent<T>> = [];
  const topicCounts = new Map<string, number>();
  const entityCounts = new Map<string, number>();

  while (remaining.length > 0) {
    // Reserva o slot 4 (index 3) para o acontecimento global mais importante fora da bolha pessoal, se existir
    if (sortMode === 'personalized' && diversified.length === 3) {
      const discoveryIdx = remaining.findIndex(
        (item) => item.personalBoost <= 0 && item.globalScore >= 82
      );
      if (discoveryIdx >= 0) {
        const [disc] = remaining.splice(discoveryIdx, 1);
        disc.isDiscoverySlot = true;
        disc.personalRelevanceReason = disc.personalRelevanceReason || 'Relevância editorial global';
        diversified.push(disc);
        const catKey = String(disc.event.category || 'geral').toLowerCase();
        topicCounts.set(catKey, (topicCounts.get(catKey) || 0) + 1);
        continue;
      }
    }

    let bestIdx = 0;
    let bestEffective = -Infinity;
    const lookahead = Math.min(remaining.length, 12);

    for (let i = 0; i < lookahead; i++) {
      const cand = remaining[i];
      const catKey = String(cand.event.category || 'geral').toLowerCase();
      const catSeen = topicCounts.get(catKey) || 0;
      const prevCatSame =
        diversified.length > 0 &&
        String(diversified[diversified.length - 1].event.category || '').toLowerCase() === catKey;

      let entPenalty = 0;
      for (const ent of cand.event.entities || []) {
        const ec = entityCounts.get(String(ent.id)) || 0;
        if (ec >= 2) entPenalty += 6;
      }

      const diversityPenalty = (prevCatSame ? 10 : 0) + (catSeen >= 2 ? (catSeen - 1) * 5 : 0) + entPenalty;
      const effective = cand.finalScore - diversityPenalty;
      if (effective > bestEffective) {
        bestEffective = effective;
        bestIdx = i;
      }
    }

    const [picked] = remaining.splice(bestIdx, 1);
    diversified.push(picked);
    const pickedCat = String(picked.event.category || 'geral').toLowerCase();
    topicCounts.set(pickedCat, (topicCounts.get(pickedCat) || 0) + 1);
    for (const ent of picked.event.entities || []) {
      entityCounts.set(String(ent.id), (entityCounts.get(String(ent.id)) || 0) + 1);
    }
  }

  return diversified;
}
