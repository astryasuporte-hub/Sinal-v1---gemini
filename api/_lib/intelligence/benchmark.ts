/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * FatosBR V2.6.1.1 — Motor de Benchmark Supervisionado & Auditoria Verificável
 *
 * Regras estritas:
 * - Zero números hardcoded de precisão/recall/F1 em produção ou endpoints.
 * - Validação obrigatória de dataset vazio e rótulos inválidos.
 * - Geração de artefato reproduzível com `datasetHash` (SHA-256), `algorithmSha` (SHA-256),
 *   data/hora real de execução e detecção automática de obsolescência (`STALE`) ou ausência (`NOT_EXECUTED`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractFactualSignature, normalizePtText } from './deduplication.js';
import { evaluateArticleToEventMatch, PairMatchEvaluation } from './clustering.js';

export const BENCHMARK_ALGORITHM_VERSION = 'V2.6.1.1';

export type GoldenPairLabel =
  | 'SAME_EVENT'
  | 'EVENT_UPDATE'
  | 'RELATED_DIFFERENT_EVENT'
  | 'UNRELATED_EVENT'
  | 'INSUFFICIENT_EVIDENCE';

export const VALID_GOLDEN_PAIR_LABELS: ReadonlySet<GoldenPairLabel> = new Set([
  'SAME_EVENT',
  'EVENT_UPDATE',
  'RELATED_DIFFERENT_EVENT',
  'UNRELATED_EVENT',
  'INSUFFICIENT_EVIDENCE',
]);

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
  baselinePrecisionPct: number;
  baselineRecallPct: number;
  baselineF1Pct: number;
  perCategory: CategoryBenchmarkBreakdown[];
  errors: GoldenPairEvaluationResult[];
  results: GoldenPairEvaluationResult[];
}

export interface VerifiedBenchmarkArtifact extends SupervisedBenchmarkReport {
  schemaVersion: string;
  algorithmVersion: string;
  algorithmSha: string;
  datasetVersion: string;
  datasetHash: string;
  executedAt: string;
  sourceFilesHashed: string[];
}

export type BenchmarkVerificationState = 'VERIFIED' | 'STALE' | 'NOT_EXECUTED';

export interface VerifiedBenchmarkStatus {
  status: BenchmarkVerificationState;
  executed: boolean;
  isStale: boolean;
  staleReasons: string[];
  integrityChecked: {
    datasetHashMatched: boolean | null;
    algorithmShaMatched: boolean | null;
  };
  message: string;
  artifact: VerifiedBenchmarkArtifact | null;
}

export function isPositiveGroupingLabel(label: GoldenPairLabel): boolean {
  return label === 'SAME_EVENT' || label === 'EVENT_UPDATE';
}

export function validateGoldenDatasetPairs(pairs: unknown): asserts pairs is GoldenDatasetPair[] {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    throw new Error('BENCHMARK_EMPTY_DATASET: O conjunto de benchmark está vazio ou inválido.');
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i] as any;
    if (!p || typeof p !== 'object') {
      throw new Error(`BENCHMARK_INVALID_PAIR: Item na posição ${i} não é um objeto válido.`);
    }
    const id = String(p.id || '').trim();
    if (!id) {
      throw new Error(`BENCHMARK_INVALID_PAIR: Par na posição ${i} sem identificador (id).`);
    }
    if (seenIds.has(id)) {
      throw new Error(`BENCHMARK_DUPLICATE_ID: Identificador duplicado '${id}' no dataset.`);
    }
    seenIds.add(id);

    if (!VALID_GOLDEN_PAIR_LABELS.has(p.label)) {
      throw new Error(
        `BENCHMARK_INVALID_LABEL: Par '${id}' possui rótulo inválido '${String(p.label)}'.`
      );
    }
    if (!p.category || typeof p.category !== 'string') {
      throw new Error(`BENCHMARK_INVALID_PAIR: Par '${id}' sem categoria válida.`);
    }
    if (!p.articleA?.title || !p.articleB?.title) {
      throw new Error(`BENCHMARK_INVALID_PAIR: Par '${id}' sem manchete em articleA ou articleB.`);
    }
  }
}

export function computeDatasetHash(pairs: GoldenDatasetPair[]): string {
  const canonical = pairs.map((p) => ({
    id: p.id,
    category: p.category,
    label: p.label,
    articleA: {
      title: p.articleA.title,
      description: p.articleA.description || '',
      domain: p.articleA.domain || '',
      topicSlug: p.articleA.topicSlug,
      entityIds: Array.isArray(p.articleA.entityIds) ? [...p.articleA.entityIds].sort() : [],
      publishedAt: p.articleA.publishedAt || '',
    },
    articleB: {
      title: p.articleB.title,
      description: p.articleB.description || '',
      domain: p.articleB.domain || '',
      topicSlug: p.articleB.topicSlug,
      entityIds: Array.isArray(p.articleB.entityIds) ? [...p.articleB.entityIds].sort() : [],
      publishedAt: p.articleB.publishedAt || '',
    },
  }));
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

const DEFAULT_ALGORITHM_FILES = [
  'api/_lib/intelligence/deduplication.ts',
  'api/_lib/intelligence/clustering.ts',
  'api/_lib/intelligence/benchmark.ts',
];

export function computeAlgorithmSha(baseDir: string = process.cwd()): {
  sha: string | null;
  filesChecked: string[];
  missingFiles: string[];
} {
  const hash = crypto.createHash('sha256');
  const filesChecked: string[] = [];
  const missingFiles: string[] = [];

  for (const relPath of DEFAULT_ALGORITHM_FILES) {
    const absPath = path.resolve(baseDir, relPath);
    if (!fs.existsSync(absPath)) {
      missingFiles.push(relPath);
      continue;
    }
    const content = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n');
    hash.update(`FILE:${relPath}\n`);
    hash.update(content);
    hash.update('\n');
    filesChecked.push(relPath);
  }

  if (filesChecked.length !== DEFAULT_ALGORITHM_FILES.length) {
    return { sha: null, filesChecked, missingFiles };
  }

  return { sha: hash.digest('hex'), filesChecked, missingFiles };
}

/**
 * Baseline ingênuo puramente lexical (Jaccard >= 0.45 em tokens do título normalizados sem sinônimos ou veto factual),
 * calculado dinamicamente sobre o mesmo conjunto para comparação objetiva e não hardcoded.
 */
function computeNaiveLexicalBaseline(pairs: GoldenDatasetPair[]): {
  precisionPct: number;
  recallPct: number;
  f1Pct: number;
} {
  const tokenize = (t: string): Set<string> =>
    new Set(
      normalizePtText(t)
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((w) => w.length >= 4)
    );

  let tp = 0;
  let fp = 0;
  let fn = 0;

  for (const pair of pairs) {
    const a = tokenize(pair.articleA.title);
    const b = tokenize(pair.articleB.title);
    let shared = 0;
    for (const tok of a) {
      if (b.has(tok)) shared++;
    }
    const union = new Set([...a, ...b]).size;
    const jaccard = union > 0 ? shared / union : 0;
    const predictedGroup = jaccard >= 0.45;
    const expectedGroup = isPositiveGroupingLabel(pair.label);

    if (expectedGroup && predictedGroup) tp++;
    else if (!expectedGroup && predictedGroup) fp++;
    else if (expectedGroup && !predictedGroup) fn++;
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;

  return {
    precisionPct: Number((precision * 100).toFixed(2)),
    recallPct: Number((recall * 100).toFixed(2)),
    f1Pct: Number((f1 * 100).toFixed(2)),
  };
}

export function runSupervisedBenchmark(pairs: GoldenDatasetPair[]): SupervisedBenchmarkReport {
  validateGoldenDatasetPairs(pairs);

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
  const baseline = computeNaiveLexicalBaseline(pairs);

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
    baselinePrecisionPct: baseline.precisionPct,
    baselineRecallPct: baseline.recallPct,
    baselineF1Pct: baseline.f1Pct,
    perCategory,
    errors,
    results,
  };
}

export function buildVerifiedBenchmarkArtifact(options?: {
  datasetPath?: string;
  baseDir?: string;
  executedAt?: string;
}): VerifiedBenchmarkArtifact {
  const baseDir = options?.baseDir || process.cwd();
  const datasetPath =
    options?.datasetPath ||
    path.resolve(baseDir, 'tests/fixtures/intelligence-v2_6_1-golden-dataset.json');

  if (!fs.existsSync(datasetPath)) {
    throw new Error(`BENCHMARK_DATASET_NOT_FOUND: Arquivo não encontrado em ${datasetPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
  const pairs = raw?.pairs;
  validateGoldenDatasetPairs(pairs);

  const report = runSupervisedBenchmark(pairs);
  const datasetHash = computeDatasetHash(pairs);
  const algoInfo = computeAlgorithmSha(baseDir);

  return {
    schemaVersion: 'v2.6.1.1',
    algorithmVersion: BENCHMARK_ALGORITHM_VERSION,
    algorithmSha: algoInfo.sha || 'runtime-unavailable',
    datasetVersion: String(raw?.version || 'v2.6.1'),
    datasetHash,
    executedAt: options?.executedAt || new Date().toISOString(),
    sourceFilesHashed: algoInfo.filesChecked,
    ...report,
  };
}

export function writeBenchmarkArtifactFile(options?: {
  datasetPath?: string;
  artifactPath?: string;
  baseDir?: string;
}): { artifactPath: string; artifact: VerifiedBenchmarkArtifact } {
  const baseDir = options?.baseDir || process.cwd();
  const artifactPath =
    options?.artifactPath ||
    path.resolve(baseDir, 'api/_lib/intelligence/benchmark-artifact.json');
  const artifact = buildVerifiedBenchmarkArtifact({
    datasetPath: options?.datasetPath,
    baseDir,
  });
  fs.writeFileSync(artifactPath, JSON.stringify(artifact, null, 2) + '\n', 'utf8');
  return { artifactPath, artifact };
}

export function loadVerifiedBenchmarkStatus(options?: {
  artifactPath?: string;
  datasetPath?: string;
  baseDir?: string;
}): VerifiedBenchmarkStatus {
  const baseDir = options?.baseDir || process.cwd();
  const artifactPath =
    options?.artifactPath ||
    path.resolve(baseDir, 'api/_lib/intelligence/benchmark-artifact.json');
  const datasetPath =
    options?.datasetPath ||
    path.resolve(baseDir, 'tests/fixtures/intelligence-v2_6_1-golden-dataset.json');

  if (!fs.existsSync(artifactPath)) {
    return {
      status: 'NOT_EXECUTED',
      executed: false,
      isStale: false,
      staleReasons: ['ARTIFACT_MISSING'],
      integrityChecked: {
        datasetHashMatched: null,
        algorithmShaMatched: null,
      },
      message: 'Benchmark não executado ou não disponível.',
      artifact: null,
    };
  }

  let parsed: VerifiedBenchmarkArtifact;
  try {
    parsed = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
  } catch {
    return {
      status: 'NOT_EXECUTED',
      executed: false,
      isStale: false,
      staleReasons: ['ARTIFACT_CORRUPT'],
      integrityChecked: {
        datasetHashMatched: null,
        algorithmShaMatched: null,
      },
      message: 'Benchmark não executado ou artefato corrompido.',
      artifact: null,
    };
  }

  if (
    !parsed ||
    typeof parsed.totalPairs !== 'number' ||
    parsed.totalPairs <= 0 ||
    !parsed.datasetHash ||
    !parsed.algorithmSha ||
    !parsed.executedAt ||
    !parsed.confusionMatrix
  ) {
    return {
      status: 'NOT_EXECUTED',
      executed: false,
      isStale: false,
      staleReasons: ['ARTIFACT_INVALID_STRUCTURE'],
      integrityChecked: {
        datasetHashMatched: null,
        algorithmShaMatched: null,
      },
      message: 'Benchmark não executado ou sem métricas válidas registradas.',
      artifact: null,
    };
  }

  const staleReasons: string[] = [];
  let datasetHashMatched: boolean | null = null;
  let algorithmShaMatched: boolean | null = null;

  if (fs.existsSync(datasetPath)) {
    try {
      const dsRaw = JSON.parse(fs.readFileSync(datasetPath, 'utf8'));
      validateGoldenDatasetPairs(dsRaw?.pairs);
      const currentDatasetHash = computeDatasetHash(dsRaw.pairs);
      datasetHashMatched = currentDatasetHash === parsed.datasetHash;
      if (!datasetHashMatched) {
        staleReasons.push('DATASET_HASH_MISMATCH');
      }
    } catch {
      datasetHashMatched = false;
      staleReasons.push('DATASET_VALIDATION_FAILED');
    }
  }

  const algoInfo = computeAlgorithmSha(baseDir);
  if (algoInfo.sha) {
    algorithmShaMatched = algoInfo.sha === parsed.algorithmSha;
    if (!algorithmShaMatched) {
      staleReasons.push('ALGORITHM_SHA_MISMATCH');
    }
  }

  const isStale = staleReasons.length > 0;
  return {
    status: isStale ? 'STALE' : 'VERIFIED',
    executed: true,
    isStale,
    staleReasons,
    integrityChecked: {
      datasetHashMatched,
      algorithmShaMatched,
    },
    message: isStale
      ? 'Benchmark desatualizado após alteração do algoritmo ou conjunto de avaliação.'
      : `Benchmark verificado (${parsed.datasetVersion}, ${parsed.totalPairs} pares).`,
    artifact: parsed,
  };
}
