/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Script reproduzível para execução oficial do Benchmark Supervisionado do Intelligence Engine
 * e geração do artefato verificável `api/_lib/intelligence/benchmark-artifact.json`.
 */

import { writeBenchmarkArtifactFile } from '../api/_lib/intelligence/benchmark.js';

function main() {
  const { artifactPath, artifact } = writeBenchmarkArtifactFile();
  console.log('======================================================================');
  console.log('📊 FATOSBR INTELLIGENCE BENCHMARK — EXECUÇÃO OFICIAL REPRODUZÍVEL');
  console.log('======================================================================');
  console.log(`Artifact        : ${artifactPath}`);
  console.log(`Executed At     : ${artifact.executedAt}`);
  console.log(`Algorithm       : ${artifact.algorithmVersion} (SHA ${artifact.algorithmSha})`);
  console.log(`Dataset         : ${artifact.datasetVersion} (${artifact.totalPairs} pares | Hash ${artifact.datasetHash})`);
  console.log(
    `Confusion Matrix: TP=${artifact.confusionMatrix.tp} FP=${artifact.confusionMatrix.fp} FN=${artifact.confusionMatrix.fn} TN=${artifact.confusionMatrix.tn}`
  );
  console.log(
    `Metrics         : Precision=${artifact.precisionPct}% | Recall=${artifact.recallPct}% | F1=${artifact.f1Pct}% | FalseMerge=${artifact.falseMergeRatePct}% | ResidualDup=${artifact.residualDuplicatesRatePct}% | Ambiguous=${artifact.ambiguousRatePct}%`
  );
  console.log(
    `Naive Baseline  : Precision=${artifact.baselinePrecisionPct}% | Recall=${artifact.baselineRecallPct}% | F1=${artifact.baselineF1Pct}%`
  );
  console.log(`Errors (${artifact.errors.length})     : ${artifact.errors.map((e) => `${e.id}(${e.outcome})`).join(', ') || 'Nenhum'}`);
}

main();
