/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6 — M02 & M03: Agrupamento Inteligente de Eventos + Lifecycle + Novelty Gate
 *
 * Responsabilidades:
 * - M02: Agrupar matérias dentro do lote E contra eventos recentes do banco (cross-batch),
 *        usando afinidade multi-sinal (texto ponderado PT-BR, bigramas, entidades, janela temporal,
 *        e proximidade temática flexível) + veto factual explícito.
 * - M02 Safe Review: Casos ambíguos (ou com conflito + alta sobreposição) NUNCA fazem auto-merge;
 *        são separados com segurança e registrados para fila de revisão editorial.
 * - M03: Ciclo de vida editorial (DETECTED, DEVELOPING, UPDATED, CONFIRMED, STABILIZED,
 *        CORRECTION, RETRACTED, CLOSED) compatível com o status legado de `public.events`
 *        ('DEVELOPING' | 'CONFIRMED' | 'UPDATED' | 'ARCHIVED') e gated por novidade factual real.
 */

import {
  computeWeightedTextSimilarity,
  detectFactualConflicts,
  extractFactualSignature,
  FactualSignature,
  normalizePtText,
} from './deduplication.js';

export type LegacyEventStatus = 'DEVELOPING' | 'CONFIRMED' | 'UPDATED' | 'ARCHIVED';

export type EditorialLifecycleState =
  | 'DETECTED'
  | 'DEVELOPING'
  | 'UPDATED'
  | 'CONFIRMED'
  | 'STABILIZED'
  | 'CORRECTION'
  | 'RETRACTED'
  | 'CLOSED';

export interface UpdateHistoryEntry {
  revision: number;
  at: string;
  editorialState: EditorialLifecycleState;
  changeReason: string;
  whatChanged: string;
  newDomains: string[];
  articleCount: number;
}

export interface ClusterableArticle {
  id: string;
  title: string;
  description: string;
  url: string;
  canonicalUrl: string;
  sourceName: string;
  domain: string;
  author?: string;
  imageUrl?: string;
  publishedAt: string;
  category: string;
  topicSlug: string;
  entityIds: string[];
  contentHash: string;
  dedupFingerprint: string;
  factualSignature: FactualSignature;
  sourceAuthority?: number;
  isNewArticle?: boolean;
}

export interface CandidateDbEvent {
  id: string;
  title: string;
  slug: string;
  summary: string;
  whyItMatters: string;
  status: LegacyEventStatus;
  editorialState: EditorialLifecycleState;
  relevanceScore: number;
  articleCount: number;
  revision: number;
  publishedAt: string;
  lastUpdatedAt: string;
  lastFactChangeAt?: string | null;
  whatChanged?: string | null;
  updateHistory: UpdateHistoryEntry[];
  topicSlugs: string[];
  entityIds: string[];
  articleIds: string[];
  domains: string[];
  primaryArticleId?: string | null;
  factualSignature: FactualSignature;
  enrichmentProvider?: string | null;
}

export interface AmbiguousReviewCandidate {
  articleId: string;
  articleTitle: string;
  articleUrl: string;
  articleDomain: string;
  candidateEventId: string;
  candidateEventTitle: string;
  similarityScore: number;
  confidenceScore: number;
  signals: Record<string, unknown>;
  conflictFlags: string[];
}

export interface EventCluster {
  clusterKey: string;
  existingDbEvent: CandidateDbEvent | null;
  anchorArticle: ClusterableArticle;
  articles: Array<{
    article: ClusterableArticle;
    similarityScore: number;
    confidenceScore: number;
    isPrimary: boolean;
  }>;
  category: string;
  topicSlug: string;
  entityIds: string[];
  confidenceScore: number;
  matchReason: string;
}

export interface ClusteringOutcome {
  clusters: EventCluster[];
  ambiguousReviews: AmbiguousReviewCandidate[];
}

const RELATED_TOPIC_GROUPS: Array<Set<string>> = [
  new Set(['economia', 'financas', 'empresas', 'politica']),
  new Set(['tecnologia', 'inteligencia-artificial', 'ciencia', 'empresas']),
  new Set(['politica', 'internacional', 'economia']),
  new Set(['ciencia', 'tecnologia']),
];

function areTopicsRelated(slugA: string, slugB: string): boolean {
  const a = normalizePtText(slugA);
  const b = normalizePtText(slugB);
  if (!a || !b) return false;
  if (a === b) return true;
  return RELATED_TOPIC_GROUPS.some((grp) => grp.has(a) && grp.has(b));
}

export interface PairMatchEvaluation {
  similarityScore: number;
  confidenceScore: number;
  sharedTokens: string[];
  sharedEntities: string[];
  conflictFlags: string[];
  hasHardConflict: boolean;
  decision: 'MATCH' | 'AMBIGUOUS' | 'SEPARATE';
  signals: Record<string, number | string | boolean | string[]>;
}

/**
 * Avalia par (artigo x âncora de evento) com pontuação explicável e veto factual estrito.
 */
export function evaluateArticleToEventMatch(
  article: {
    title: string;
    description?: string;
    topicSlug: string;
    entityIds: string[];
    publishedAt?: string;
    factualSignature: FactualSignature;
  },
  target: {
    title: string;
    summary?: string;
    topicSlugs: string[];
    entityIds: string[];
    publishedAt?: string;
    factualSignature: FactualSignature;
  }
): PairMatchEvaluation {
  const titleSim = computeWeightedTextSimilarity(article.title, target.title);
  const bodySim = computeWeightedTextSimilarity(
    `${article.title} ${article.description || ''}`,
    `${target.title} ${target.summary || ''}`
  );

  const entitySetTarget = new Set(target.entityIds || []);
  const sharedEntities = (article.entityIds || []).filter((id) => entitySetTarget.has(id));
  const minEntityCount = Math.min(article.entityIds.length, target.entityIds.length);
  const entityOverlapRatio = minEntityCount > 0 ? sharedEntities.length / minEntityCount : 0;

  const conflict = detectFactualConflicts(article.factualSignature, target.factualSignature, {
    publishedAtA: article.publishedAt,
    publishedAtB: target.publishedAt,
    maxWindowHours: 96,
  });

  // Proximidade temporal (bônus <= 24h, penalidade > 72h)
  let temporalScore = 0.7;
  let hoursApart = 0;
  if (article.publishedAt && target.publishedAt) {
    const msA = Date.parse(article.publishedAt);
    const msB = Date.parse(target.publishedAt);
    if (Number.isFinite(msA) && Number.isFinite(msB)) {
      hoursApart = Math.abs(msA - msB) / 3_600_000;
      if (hoursApart <= 6) temporalScore = 1.0;
      else if (hoursApart <= 24) temporalScore = 0.9;
      else if (hoursApart <= 48) temporalScore = 0.72;
      else if (hoursApart <= 72) temporalScore = 0.5;
      else temporalScore = 0.2;
    }
  }

  const sameTopic = (target.topicSlugs || []).some((s) => s === article.topicSlug);
  const relatedTopic = sameTopic || (target.topicSlugs || []).some((s) => areTopicsRelated(s, article.topicSlug));
  const topicBoost = sameTopic ? 0.06 : relatedTopic ? 0.02 : -0.08;

  // Confiança ponderada: título ponderado + corpo + bigramas + entidades + janela temporal + afinidade temática
  const lexicalCore =
    titleSim.weightedJaccard * 0.42 +
    titleSim.weightedOverlap * 0.16 +
    bodySim.weightedJaccard * 0.22 +
    titleSim.bigramOverlap * 0.12;

  const entityBoost =
    sharedEntities.length >= 2
      ? 0.14
      : sharedEntities.length === 1
        ? 0.08 + entityOverlapRatio * 0.04
        : 0;

  // Bônus se ambos compartilham mesmo número percentual ou métrica numérica relevante (mesmo fato quantitativo)
  const sharedPct =
    article.factualSignature.percentages.length > 0 &&
    article.factualSignature.percentages.some((p) => target.factualSignature.percentages.includes(p));
  const sharedNum =
    article.factualSignature.numbers.length > 0 &&
    article.factualSignature.numbers.some((n) => n.length >= 2 && target.factualSignature.numbers.includes(n));
  const quantBoost = sharedPct || sharedNum ? 0.07 : 0;

  const strongTitleAnchorBoost =
    titleSim.sharedTokens.length >= 3 && titleSim.weightedOverlap >= 0.5 ? 0.08 : 0;

  const correctionAnchorBoost =
    article.factualSignature.isRetractionOrCorrection &&
    !conflict.hasHardConflict &&
    (titleSim.sharedTokens.length >= 3 || (sharedEntities.length >= 1 && titleSim.sharedTokens.length >= 2))
      ? 0.08
      : 0;

  // Quando não há vínculo prévio de entidades no catálogo, compensa parcialmente sobreposição lexical robusta
  const noEntityLexicalBoost =
    article.entityIds.length === 0 && target.entityIds.length === 0 && !conflict.hasHardConflict
      ? titleSim.sharedTokens.length >= 4 && titleSim.weightedOverlap >= 0.5
        ? 0.08
        : titleSim.sharedTokens.length >= 3 && titleSim.weightedJaccard >= 0.34
          ? 0.05
          : 0
      : 0;

  const rawConfidence =
    lexicalCore +
    entityBoost +
    quantBoost +
    strongTitleAnchorBoost +
    correctionAnchorBoost +
    noEntityLexicalBoost +
    temporalScore * 0.08 +
    topicBoost;

  const confidenceScore = Math.max(0, Math.min(0.99, Number(rawConfidence.toFixed(4))));
  const similarityScore = Math.max(
    0,
    Math.min(0.99, Number((titleSim.weightedJaccard * 0.65 + bodySim.weightedJaccard * 0.35).toFixed(4)))
  );

  // Veto factual: se houver conflito duro, NUNCA faz auto-merge
  let decision: 'MATCH' | 'AMBIGUOUS' | 'SEPARATE' = 'SEPARATE';
  if (conflict.hasHardConflict) {
    // Se apesar do conflito houver sobreposição relevante de texto/entidade (ex: 1T25 vs 2T25 ou previsão vs confirmado),
    // registra como AMBIGUOUS para revisão humana segura (mantendo clusters separados, nunca auto-agrupa).
    const isCloseEnoughForReview =
      !conflict.conflictFlags.some((f) => f.startsWith('TEMPORAL_WINDOW_EXCEEDED')) &&
      (similarityScore >= 0.45 ||
        (sharedEntities.length >= 1 && (titleSim.weightedJaccard >= 0.25 || bodySim.weightedJaccard >= 0.25)));
    decision = isCloseEnoughForReview ? 'AMBIGUOUS' : 'SEPARATE';
  } else {
    const hasMeaningfulLexicalAnchor =
      titleSim.sharedTokens.length >= 2 ||
      (sharedEntities.length >= 1 && titleSim.sharedTokens.length >= 1 && bodySim.weightedOverlap >= 0.42);

    if (confidenceScore >= 0.55 && hasMeaningfulLexicalAnchor && (relatedTopic || sharedEntities.length >= 1 || similarityScore >= 0.48)) {
      decision = 'MATCH';
    } else if (confidenceScore >= 0.39 && (titleSim.sharedTokens.length >= 2 || sharedEntities.length >= 1)) {
      decision = 'AMBIGUOUS';
    } else {
      decision = 'SEPARATE';
    }
  }

  return {
    similarityScore,
    confidenceScore,
    sharedTokens: titleSim.sharedTokens,
    sharedEntities,
    conflictFlags: conflict.conflictFlags,
    hasHardConflict: conflict.hasHardConflict,
    decision,
    signals: {
      titleWeightedJaccard: Number(titleSim.weightedJaccard.toFixed(3)),
      bodyWeightedJaccard: Number(bodySim.weightedJaccard.toFixed(3)),
      bigramOverlap: Number(titleSim.bigramOverlap.toFixed(3)),
      sharedTokens: titleSim.sharedTokens.slice(0, 8),
      sharedEntitiesCount: sharedEntities.length,
      sameTopic,
      relatedTopic,
      hoursApart: Number(hoursApart.toFixed(1)),
    },
  };
}

/**
 * M02: Agrupamento cross-batch + batch interno com fila segura para casos ambíguos.
 */
export function clusterArticlesAgainstExistingAndBatch(
  articles: ClusterableArticle[],
  existingDbEvents: CandidateDbEvent[]
): ClusteringOutcome {
  const clusters: EventCluster[] = [];
  const ambiguousReviews: AmbiguousReviewCandidate[] = [];
  const dbClusterById = new Map<string, EventCluster>();

  // Ordena por data mais antiga primeiro ou maior autoridade para estabilizar âncora do cluster
  const sorted = [...articles].sort((a, b) => {
    const authDiff = (b.sourceAuthority || 80) - (a.sourceAuthority || 80);
    if (authDiff !== 0) return authDiff;
    return Date.parse(a.publishedAt || '0') - Date.parse(b.publishedAt || '0');
  });

  for (const art of sorted) {
    // 0. Se o artigo já está explicitamente vinculado a um evento existente no banco, anexa direto
    const directDbMatch = existingDbEvents.find((ev) => ev.articleIds.includes(art.id));
    if (directDbMatch) {
      let existingCluster = dbClusterById.get(directDbMatch.id);
      if (!existingCluster) {
        existingCluster = {
          clusterKey: directDbMatch.id,
          existingDbEvent: directDbMatch,
          anchorArticle: art,
          articles: [],
          category: art.category,
          topicSlug: directDbMatch.topicSlugs[0] || art.topicSlug,
          entityIds: Array.from(new Set([...directDbMatch.entityIds, ...art.entityIds])),
          confidenceScore: 1,
          matchReason: 'EXISTING_ARTICLE_LINK',
        };
        dbClusterById.set(directDbMatch.id, existingCluster);
        clusters.push(existingCluster);
      }
      existingCluster.articles.push({
        article: art,
        similarityScore: 1,
        confidenceScore: 1,
        isPrimary: directDbMatch.primaryArticleId === art.id || existingCluster.articles.length === 0,
      });
      existingCluster.entityIds = Array.from(new Set([...existingCluster.entityIds, ...art.entityIds]));
      continue;
    }

    // 1. Procura melhor correspondência entre eventos recentes já existentes no PostgreSQL (Cross-batch!)
    let bestDbEvent: CandidateDbEvent | null = null;
    let bestDbEval: PairMatchEvaluation | null = null;
    let bestAmbiguousDb: { event: CandidateDbEvent; evalRes: PairMatchEvaluation } | null = null;

    for (const dbEv of existingDbEvents) {
      const evalRes = evaluateArticleToEventMatch(art, {
        title: dbEv.title,
        summary: dbEv.summary,
        topicSlugs: dbEv.topicSlugs,
        entityIds: dbEv.entityIds,
        publishedAt: dbEv.lastUpdatedAt || dbEv.publishedAt,
        factualSignature: dbEv.factualSignature,
      });

      if (evalRes.decision === 'MATCH') {
        if (!bestDbEval || evalRes.confidenceScore > bestDbEval.confidenceScore) {
          bestDbEvent = dbEv;
          bestDbEval = evalRes;
        }
      } else if (evalRes.decision === 'AMBIGUOUS') {
        if (!bestAmbiguousDb || evalRes.confidenceScore > bestAmbiguousDb.evalRes.confidenceScore) {
          bestAmbiguousDb = { event: dbEv, evalRes };
        }
      }
    }

    if (bestDbEvent && bestDbEval) {
      let cluster = dbClusterById.get(bestDbEvent.id);
      if (!cluster) {
        cluster = {
          clusterKey: bestDbEvent.id,
          existingDbEvent: bestDbEvent,
          anchorArticle: art,
          articles: [],
          category: art.category,
          topicSlug: bestDbEvent.topicSlugs[0] || art.topicSlug,
          entityIds: Array.from(new Set([...bestDbEvent.entityIds, ...art.entityIds])),
          confidenceScore: bestDbEval.confidenceScore,
          matchReason: 'CROSS_BATCH_DB_MATCH',
        };
        dbClusterById.set(bestDbEvent.id, cluster);
        clusters.push(cluster);
      }
      cluster.articles.push({
        article: art,
        similarityScore: bestDbEval.similarityScore,
        confidenceScore: bestDbEval.confidenceScore,
        isPrimary: false,
      });
      cluster.entityIds = Array.from(new Set([...cluster.entityIds, ...art.entityIds]));
      cluster.confidenceScore = Math.max(cluster.confidenceScore, bestDbEval.confidenceScore);
      continue;
    }

    // 2. Procura melhor correspondência entre clusters recém-formados no lote atual
    let bestBatchCluster: EventCluster | null = null;
    let bestBatchEval: PairMatchEvaluation | null = null;
    let bestAmbiguousBatch: { cluster: EventCluster; evalRes: PairMatchEvaluation } | null = null;

    for (const cl of clusters) {
      if (cl.existingDbEvent) continue; // DB events já foram testados acima
      const anchor = cl.anchorArticle;
      const evalRes = evaluateArticleToEventMatch(art, {
        title: anchor.title,
        summary: anchor.description,
        topicSlugs: [cl.topicSlug, anchor.topicSlug],
        entityIds: cl.entityIds,
        publishedAt: anchor.publishedAt,
        factualSignature: anchor.factualSignature,
      });

      if (evalRes.decision === 'MATCH') {
        if (!bestBatchEval || evalRes.confidenceScore > bestBatchEval.confidenceScore) {
          bestBatchCluster = cl;
          bestBatchEval = evalRes;
        }
      } else if (evalRes.decision === 'AMBIGUOUS') {
        if (!bestAmbiguousBatch || evalRes.confidenceScore > bestAmbiguousBatch.evalRes.confidenceScore) {
          bestAmbiguousBatch = { cluster: cl, evalRes };
        }
      }
    }

    if (bestBatchCluster && bestBatchEval) {
      bestBatchCluster.articles.push({
        article: art,
        similarityScore: bestBatchEval.similarityScore,
        confidenceScore: bestBatchEval.confidenceScore,
        isPrimary: false,
      });
      bestBatchCluster.entityIds = Array.from(new Set([...bestBatchCluster.entityIds, ...art.entityIds]));
      bestBatchCluster.confidenceScore = Math.max(
        bestBatchCluster.confidenceScore,
        bestBatchEval.confidenceScore
      );
      continue;
    }

    // 3. Caso contrário: cria um novo cluster separado (preserva integridade!)
    //    Se houve candidato ambíguo (seja no DB ou no lote), enfileira para revisão humana segura.
    if (bestAmbiguousDb) {
      ambiguousReviews.push({
        articleId: art.id,
        articleTitle: art.title,
        articleUrl: art.canonicalUrl,
        articleDomain: art.domain,
        candidateEventId: bestAmbiguousDb.event.id,
        candidateEventTitle: bestAmbiguousDb.event.title,
        similarityScore: bestAmbiguousDb.evalRes.similarityScore,
        confidenceScore: bestAmbiguousDb.evalRes.confidenceScore,
        signals: bestAmbiguousDb.evalRes.signals,
        conflictFlags: bestAmbiguousDb.evalRes.conflictFlags,
      });
    } else if (bestAmbiguousBatch) {
      ambiguousReviews.push({
        articleId: art.id,
        articleTitle: art.title,
        articleUrl: art.canonicalUrl,
        articleDomain: art.domain,
        candidateEventId: bestAmbiguousBatch.cluster.clusterKey,
        candidateEventTitle: bestAmbiguousBatch.cluster.anchorArticle.title,
        similarityScore: bestAmbiguousBatch.evalRes.similarityScore,
        confidenceScore: bestAmbiguousBatch.evalRes.confidenceScore,
        signals: bestAmbiguousBatch.evalRes.signals,
        conflictFlags: bestAmbiguousBatch.evalRes.conflictFlags,
      });
    }

    clusters.push({
      clusterKey: art.canonicalUrl,
      existingDbEvent: null,
      anchorArticle: art,
      articles: [
        {
          article: art,
          similarityScore: 1,
          confidenceScore: 1,
          isPrimary: true,
        },
      ],
      category: art.category,
      topicSlug: art.topicSlug,
      entityIds: [...art.entityIds],
      confidenceScore: 1,
      matchReason: 'NEW_EVENT_CLUSTER',
    });
  }

  return { clusters, ambiguousReviews };
}

export interface LifecycleEvaluationResult {
  legacyStatus: LegacyEventStatus;
  editorialState: EditorialLifecycleState;
  hasMaterialChange: boolean;
  shouldBumpRevision: boolean;
  shouldNotify: boolean;
  revision: number;
  significantChangeReason?: string;
  whatChanged: string | null;
  updateHistory: UpdateHistoryEntry[];
  totalArticleCount: number;
  sourceDiversityCount: number;
  lastFactChangeAt: string | null;
}

export function mapEditorialToLegacyStatus(state: EditorialLifecycleState): LegacyEventStatus {
  switch (state) {
    case 'DETECTED':
    case 'DEVELOPING':
      return 'DEVELOPING';
    case 'CONFIRMED':
    case 'STABILIZED':
      return 'CONFIRMED';
    case 'UPDATED':
    case 'CORRECTION':
      return 'UPDATED';
    case 'RETRACTED':
    case 'CLOSED':
      return 'ARCHIVED';
  }
}

/**
 * M03: Avaliador de Ciclo de Vida Editorial & Gate de Novidade Factual.
 * Evita bump de revisão e disparo de notificação quando não há mudança factual real.
 */
export function evaluateLifecycleTransition(
  cluster: EventCluster,
  options?: { now?: Date; nextRelevanceScore?: number }
): LifecycleEvaluationResult {
  const now = options?.now || new Date();
  const nowIso = now.toISOString();
  const existing = cluster.existingDbEvent;

  const incomingIds = cluster.articles.map((a) => a.article.id);
  const incomingDomains = cluster.articles.map((a) => a.article.domain.toLowerCase());
  const hasCorrectionArticle = cluster.articles.some((a) => a.article.factualSignature.isRetractionOrCorrection);

  if (!existing) {
    const distinctDomains = Array.from(new Set(incomingDomains));
    const editorialState: EditorialLifecycleState = hasCorrectionArticle
      ? 'CORRECTION'
      : distinctDomains.length >= 2
        ? 'CONFIRMED'
        : 'DEVELOPING';

    const initialEntry: UpdateHistoryEntry = {
      revision: 1,
      at: nowIso,
      editorialState,
      changeReason: 'NEW_EVENT',
      whatChanged:
        distinctDomains.length >= 2
          ? `Fato confirmado inicialmente por ${distinctDomains.length} veículos independentes (${distinctDomains.slice(0, 3).join(', ')}).`
          : `Primeiro registro captado por ${cluster.anchorArticle.sourceName || cluster.anchorArticle.domain}.`,
      newDomains: distinctDomains,
      articleCount: cluster.articles.length,
    };

    return {
      legacyStatus: mapEditorialToLegacyStatus(editorialState),
      editorialState,
      hasMaterialChange: true,
      shouldBumpRevision: false,
      shouldNotify: true,
      revision: 1,
      significantChangeReason: 'NEW_EVENT',
      whatChanged: null,
      updateHistory: [initialEntry],
      totalArticleCount: cluster.articles.length,
      sourceDiversityCount: distinctDomains.length,
      lastFactChangeAt: nowIso,
    };
  }

  // Comparação com evento pré-existente no PostgreSQL
  const prevArticleSet = new Set(existing.articleIds);
  const prevDomainSet = new Set(existing.domains.map((d) => d.toLowerCase()));
  const prevNumbersSet = new Set([
    ...existing.factualSignature.percentages,
    ...existing.factualSignature.numbers,
  ]);

  const genuinelyNewArticles = cluster.articles.filter((a) => !prevArticleSet.has(a.article.id));
  const newlyAddedDomains = Array.from(
    new Set(
      genuinelyNewArticles
        .map((a) => a.article.domain.toLowerCase())
        .filter((d) => d && !prevDomainSet.has(d))
    )
  );

  const combinedArticleIds = new Set([...prevArticleSet, ...incomingIds]);
  const combinedDomains = new Set([...prevDomainSet, ...incomingDomains]);
  const totalArticleCount = Math.max(existing.articleCount, combinedArticleIds.size);
  const sourceDiversityCount = Math.max(1, combinedDomains.size);

  // Detecta novidades quantitativas reais ou ângulos significativamente distintos
  const newNumbers: string[] = [];
  let hasDistinctHeadlineAngle = false;
  for (const item of genuinelyNewArticles) {
    const sig = item.article.factualSignature;
    for (const num of [...sig.percentages, ...sig.numbers]) {
      if (!prevNumbersSet.has(num)) newNumbers.push(num);
    }
    const titleDiff = computeWeightedTextSimilarity(item.article.title, existing.title);
    if (titleDiff.weightedJaccard < 0.72 || sig.isUpdateSignal) {
      hasDistinctHeadlineAngle = true;
    }
  }

  const prevState: EditorialLifecycleState = existing.editorialState || 'DEVELOPING';
  const promotedToConfirmed =
    prevState !== 'CONFIRMED' && prevState !== 'STABILIZED' && sourceDiversityCount >= 2;
  const hasNewCorrection = genuinelyNewArticles.some(
    (a) => a.article.factualSignature.isRetractionOrCorrection
  );
  const hasNewQuantFacts = newNumbers.length > 0;
  const hasNewDomain = newlyAddedDomains.length > 0;

  // Gate de Novidade Real (M03):
  // Se só chegaram artigos já vinculados ou cópias quase idênticas do mesmo domínio sem dado novo,
  // NÃO incrementa revision, NÃO dispara outbox, NÃO polui whatChanged.
  const hasMaterialChange =
    genuinelyNewArticles.length > 0 &&
    (hasNewCorrection || promotedToConfirmed || hasNewDomain || hasNewQuantFacts || hasDistinctHeadlineAngle);

  const lastFactMs = Date.parse(existing.lastFactChangeAt || existing.lastUpdatedAt || existing.publishedAt || nowIso);
  const hoursSinceLastFact = Number.isFinite(lastFactMs) ? (now.getTime() - lastFactMs) / 3_600_000 : 0;

  let nextEditorialState: EditorialLifecycleState = prevState;
  let significantChangeReason: string | undefined;
  let nextWhatChanged: string | null = existing.whatChanged || null;

  if (hasNewCorrection) {
    nextEditorialState = 'CORRECTION';
    significantChangeReason = 'FACTUAL_CORRECTION';
    const corrArt = genuinelyNewArticles.find((a) => a.article.factualSignature.isRetractionOrCorrection)?.article;
    nextWhatChanged = `Correção/esclarecimento registrado por ${corrArt?.sourceName || corrArt?.domain || 'veículo apurado'}: ${corrArt?.title || 'informação retificada'}.`;
  } else if (promotedToConfirmed) {
    nextEditorialState = 'CONFIRMED';
    significantChangeReason = 'STATUS_CONFIRMED';
    nextWhatChanged = `Acontecimento confirmado por cobertura independente (${newlyAddedDomains.slice(0, 2).join(', ')}); agora conta com ${sourceDiversityCount} veículos.`;
  } else if (hasMaterialChange) {
    nextEditorialState = sourceDiversityCount >= 2 && !hasNewQuantFacts ? 'CONFIRMED' : 'UPDATED';
    if (hasNewQuantFacts) {
      significantChangeReason = 'NEW_QUANTITATIVE_FACTS';
      nextWhatChanged = `Novos dados incluídos (${newNumbers.slice(0, 2).join(', ')})${hasNewDomain ? ` com apuração de ${newlyAddedDomains.join(', ')}` : ''}.`;
    } else if (hasNewDomain) {
      significantChangeReason = 'NEW_INDEPENDENT_SOURCE';
      nextWhatChanged = `Nova cobertura independente de ${newlyAddedDomains.slice(0, 2).join(', ')} adicionou contexto ao acontecimento.`;
    } else {
      significantChangeReason = 'MATERIAL_FACT_UPDATE';
      nextWhatChanged = `Atualização factual incorporada: ${genuinelyNewArticles[0].article.title}.`;
    }
  } else if (hoursSinceLastFact >= 168) {
    nextEditorialState = 'CLOSED';
  } else if ((prevState === 'CONFIRMED' || prevState === 'UPDATED') && hoursSinceLastFact >= 24) {
    nextEditorialState = 'STABILIZED';
  }

  const prevRelevance = Number(existing.relevanceScore || 0);
  const nextRel = Number(options?.nextRelevanceScore ?? prevRelevance);
  const crossedHighThreshold = prevRelevance < 85 && nextRel >= 85;
  const majorSurge = nextRel >= prevRelevance + 8;

  if (!significantChangeReason && hasMaterialChange && (crossedHighThreshold || majorSurge)) {
    significantChangeReason = crossedHighThreshold ? 'RELEVANCE_THRESHOLD_CROSSED' : 'RELEVANCE_SURGE';
  }

  const shouldBumpRevision = hasMaterialChange;
  const nextRevision = shouldBumpRevision ? existing.revision + 1 : existing.revision;
  const shouldNotify =
    hasMaterialChange &&
    (hasNewCorrection || promotedToConfirmed || nextRevision <= 5);

  const nextHistory = Array.isArray(existing.updateHistory) ? [...existing.updateHistory] : [];
  if (shouldBumpRevision && nextWhatChanged) {
    nextHistory.unshift({
      revision: nextRevision,
      at: nowIso,
      editorialState: nextEditorialState,
      changeReason: significantChangeReason || 'UPDATED',
      whatChanged: nextWhatChanged,
      newDomains: newlyAddedDomains,
      articleCount: totalArticleCount,
    });
  }

  return {
    legacyStatus: mapEditorialToLegacyStatus(nextEditorialState),
    editorialState: nextEditorialState,
    hasMaterialChange,
    shouldBumpRevision,
    shouldNotify,
    revision: nextRevision,
    significantChangeReason,
    whatChanged: nextWhatChanged,
    updateHistory: nextHistory.slice(0, 10),
    totalArticleCount,
    sourceDiversityCount,
    lastFactChangeAt: hasMaterialChange ? nowIso : existing.lastFactChangeAt || existing.lastUpdatedAt || nowIso,
  };
}
