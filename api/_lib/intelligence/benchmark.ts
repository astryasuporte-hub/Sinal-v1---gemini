/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6.1 — Motor de Benchmark Supervisionado & Auditoria de Qualidade Editorial
 */

import { extractFactualSignature } from './deduplication.js';
import { evaluateArticleToEventMatch, PairMatchEvaluation } from './clustering.js';

export type GoldenPairLabel =
  | 'SAME_EVENT'
  | 'EVENT_UPDATE'
  | 'RELATED_DIFFERENT_EVENT'
  | 'UNRELATED_EVENT'
  | 'INSUFFICIENT_EVIDENCE';

export interface GoldenPairArticle {
  title: string;
  description?: string;
  domain?: string;
  topicSlug: string;
  entityIds: string[];
  publishedAt?: string;
}

export interface GoldenDatasetPair {
  id: string;
  category: string;
  label: GoldenPairLabel;
  notes?: string;
  articleA: GoldenPairArticle;
  articleB: GoldenPairArticle;
}

export interface GoldenPairEvaluationResult {
  id: string;
  category: string;
  expectedLabel: GoldenPairLabel;
  expectedGroup: boolean;
  decision: PairMatchEvaluation['decision'];
  confidenceScore: number;
  similarityScore: number;
  conflictFlags: string[];
  outcome: 'TP' | 'FP' | 'FN' | 'TN' | 'AMBIGUOUS_POSITIVE' | 'AMBIGUOUS_NEGATIVE';
  durationMs: number;
}

export interface CategoryBenchmarkBreakdown {
  category: string;
  total: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  ambiguous: number;
  precisionPct: number;
  recallPct: number;
  f1Pct: number;
}

export interface SupervisedBenchmarkReport {
  totalPairs: number;
  positivesTotal: number;
  negativesTotal: number;
  confusionMatrix: {
    tp: number;
    fp: number;
    fn: number;
    tn: number;
  };
  ambiguousOnPositives: number;
  ambiguousOnNegatives: number;
  precisionPct: number;
  recallPct: number;
  f1Pct: number;
  falseMergeRatePct: number;
  residualDuplicatesRatePct: number;
  ambiguousRatePct: number;
  avgComparisonTimeMs: number;
  totalBenchmarkTimeMs: number;
  perCategory: CategoryBenchmarkBreakdown[];
  errors: GoldenPairEvaluationResult[];
  results: GoldenPairEvaluationResult[];
}

export function isPositiveGroupingLabel(label: GoldenPairLabel): boolean {
  return label === 'SAME_EVENT' || label === 'EVENT_UPDATE';
}

export function runSupervisedBenchmark(pairs: GoldenDatasetPair[]): SupervisedBenchmarkReport {
  const results: GoldenPairEvaluationResult[] = [];
  const startAll = performance.now();

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let ambiguousOnPositives = 0;
  let ambiguousOnNegatives = 0;
  let totalCompMs = 0;

  const byCategory = new Map<
    string,
    { total: number; tp: number; fp: number; fn: number; tn: number; ambiguous: number }
  >();

  for (const pair of pairs) {
    const t0 = performance.now();
    const sigA = extractFactualSignature(`${pair.articleA.title} ${pair.articleA.description || ''}`);
    const sigB = extractFactualSignature(`${pair.articleB.title} ${pair.articleB.description || ''}`);

    const evalRes = evaluateArticleToEventMatch(
      {
        title: pair.articleB.title,
        description: pair.articleB.description || '',
        topicSlug: pair.articleB.topicSlug,
        entityIds: pair.articleB.entityIds || [],
        publishedAt: pair.articleB.publishedAt,
        factualSignature: sigB,
      },
      {
        title: pair.articleA.title,
        summary: pair.articleA.description || '',
        topicSlugs: [pair.articleA.topicSlug],
        entityIds: pair.articleA.entityIds || [],
        publishedAt: pair.articleA.publishedAt,
        factualSignature: sigA,
      }
    );
    const dt = performance.now() - t0;
    totalCompMs += dt;

    const expectedGroup = isPositiveGroupingLabel(pair.label);
    let outcome: GoldenPairEvaluationResult['outcome'];

    if (expectedGroup) {
      if (evalRes.decision === 'MATCH') {
        tp++;
        outcome = 'TP';
      } else {
        // Both SEPARATE and AMBIGUOUS on a positive pair count as not auto-grouped (FN in grouping recall),
        // while also tracking ambiguousOnPositives separately.
        fn++;
        if (evalRes.decision === 'AMBIGUOUS') {
          ambiguousOnPositives++;
          outcome = 'AMBIGUOUS_POSITIVE';
        } else {
          outcome = 'FN';
        }
      }
    } else {
      if (evalRes.decision === 'MATCH') {
        fp++;
        outcome = 'FP';
      } else {
        tn++;
        if (evalRes.decision === 'AMBIGUOUS') {
          ambiguousOnNegatives++;
          outcome = 'AMBIGUOUS_NEGATIVE';
        } else {
          outcome = 'TN';
        }
      }
    }

    const catStats = byCategory.get(pair.category) || {
      total: 0,
      tp: 0,
      fp: 0,
      fn: 0,
      tn: 0,
      ambiguous: 0,
    };
    catStats.total++;
    if (outcome === 'TP') catStats.tp++;
    else if (outcome === 'FP') catStats.fp++;
    else if (outcome === 'FN') catStats.fn++;
    else if (outcome === 'TN') catStats.tn++;
    else if (outcome === 'AMBIGUOUS_POSITIVE') {
      catStats.fn++;
      catStats.ambiguous++;
    } else if (outcome === 'AMBIGUOUS_NEGATIVE') {
      catStats.tn++;
      catStats.ambiguous++;
    }
    byCategory.set(pair.category, catStats);

    results.push({
      id: pair.id,
      category: pair.category,
      expectedLabel: pair.label,
      expectedGroup,
      decision: evalRes.decision,
      confidenceScore: evalRes.confidenceScore,
      similarityScore: evalRes.similarityScore,
      conflictFlags: evalRes.conflictFlags,
      outcome,
      durationMs: Number(dt.toFixed(4)),
    });
  }

  const totalBenchmarkTimeMs = Number((performance.now() - startAll).toFixed(3));
  const positivesTotal = tp + fn;
  const negativesTotal = tn + fp;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = positivesTotal > 0 ? tp / positivesTotal : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const falseMergeRate = negativesTotal > 0 ? fp / negativesTotal : 0;
  const residualDuplicatesRate = positivesTotal > 0 ? fn / positivesTotal : 0;
  const totalAmbiguous = ambiguousOnPositives + ambiguousOnNegatives;
  const ambiguousRate = pairs.length > 0 ? totalAmbiguous / pairs.length : 0;

  const perCategory: CategoryBenchmarkBreakdown[] = Array.from(byCategory.entries()).map(
    ([category, s]) => {
      const p = s.tp + s.fp > 0 ? s.tp / (s.tp + s.fp) : 1;
      const r = s.tp + s.fn > 0 ? s.tp / (s.tp + s.fn) : 1;
      const f = p + r > 0 ? (2 * p * r) / (p + r) : 0;
      return {
        category,
        total: s.total,
        tp: s.tp,
        fp: s.fp,
        fn: s.fn,
        tn: s.tn,
        ambiguous: s.ambiguous,
        precisionPct: Number((p * 100).toFixed(2)),
        recallPct: Number((r * 100).toFixed(2)),
        f1Pct: Number((f * 100).toFixed(2)),
      };
    }
  );

  const errors = results.filter(
    (r) => r.outcome === 'FP' || r.outcome === 'FN' || r.outcome === 'AMBIGUOUS_POSITIVE'
  );

  return {
    totalPairs: pairs.length,
    positivesTotal,
    negativesTotal,
    confusionMatrix: { tp, fp, fn, tn },
    ambiguousOnPositives,
    ambiguousOnNegatives,
    precisionPct: Number((precision * 100).toFixed(2)),
    recallPct: Number((recall * 100).toFixed(2)),
    f1Pct: Number((f1 * 100).toFixed(2)),
    falseMergeRatePct: Number((falseMergeRate * 100).toFixed(2)),
    residualDuplicatesRatePct: Number((residualDuplicatesRate * 100).toFixed(2)),
    ambiguousRatePct: Number((ambiguousRate * 100).toFixed(2)),
    avgComparisonTimeMs: Number((totalCompMs / Math.max(1, pairs.length)).toFixed(4)),
    totalBenchmarkTimeMs,
    perCategory,
    errors,
    results,
  };
}
