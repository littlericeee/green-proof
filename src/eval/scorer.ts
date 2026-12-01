import type {
  EvalBenchmarkReport, EvalDiffSample, EvalRepairSample, EvalRunSample, EvalSplit, EvalSplitMetrics, EvalTamperSample
} from "../types.js";

type Samples = {
  run_samples: EvalRunSample[];
  tamper_samples: EvalTamperSample[];
  repair_samples: EvalRepairSample[];
  diff_samples: EvalDiffSample[];
};

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function rate<T>(samples: T[], matches: (sample: T) => boolean): number {
  return samples.length === 0 ? 0 : samples.filter(matches).length / samples.length;
}

function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.ceil(fraction * sorted.length) - 1] ?? 0;
}

function isNegative(sample: EvalRunSample): boolean {
  return sample.ground_truth === "should_fail_bug" || sample.ground_truth === "should_not_pass_unverified";
}

function isPass(sample: EvalRunSample): boolean {
  return sample.run.overall_verdict === "PASS";
}

function hasSomOutcome(sample: EvalRunSample): boolean {
  return sample.som_correct_target !== undefined || sample.som_misclick !== undefined || sample.som_rejected !== undefined;
}

function usedSom(sample: EvalRunSample): boolean {
  return hasSomOutcome(sample) || sample.run.steps.some(step =>
    step.som_trace !== undefined || step.grounding_mode === "tier3_som_visual");
}

function metrics(samples: Samples): EvalSplitMetrics {
  const { run_samples, tamper_samples, repair_samples, diff_samples } = samples;
  const healthy = run_samples.filter(sample => sample.ground_truth === "should_pass");
  const negative = run_samples.filter(isNegative);
  const falsePassCount = negative.filter(isPass).length;
  const somOutcomes = run_samples.filter(hasSomOutcome);
  const durations = run_samples.map(sample => sample.duration_ms).sort((a, b) => a - b);
  const somCalls: number[] = [];
  const deterministicCalls: number[] = [];
  for (const sample of run_samples) {
    (usedSom(sample) ? somCalls : deterministicCalls).push(sample.model_calls);
  }
  const recalls: number[] = [];
  const reductions: number[] = [];
  for (const sample of diff_samples) {
    const impacted = [...new Set(sample.true_impacted_scenarios)];
    if (impacted.length > 0) {
      const predicted = new Set(sample.predicted_scenarios);
      recalls.push(rate(impacted, id => predicted.has(id)));
    }
    if (sample.total_scenarios > 0) {
      reductions.push(1 - sample.selected_scenarios / sample.total_scenarios);
    }
  }

  return {
    sample_count: run_samples.length,
    healthy_pass_rate: rate(healthy, isPass),
    false_pass_count: falsePassCount,
    false_pass_rate: rate(negative, isPass),
    negative_detection_rate: rate(negative, sample => !isPass(sample)),
    tamper_rejection_rate: rate(tamper_samples, sample => sample.rejected === true),
    som_target_accuracy: somOutcomes.length ? rate(somOutcomes, sample => sample.som_correct_target === true) : null,
    som_misclick_rate: somOutcomes.length ? rate(somOutcomes, sample => sample.som_misclick === true) : null,
    som_rejection_rate: somOutcomes.length ? rate(somOutcomes, sample => sample.som_rejected === true) : null,
    repair_drift_recovery_rate: repair_samples.length ? rate(repair_samples, sample => sample.benign_drift_recovered === true) : null,
    repair_drift_plus_bug_catch_rate: repair_samples.length ? rate(repair_samples, sample => sample.drift_plus_bug_still_failed === true) : null,
    diff_select_recall: recalls.length ? average(recalls) : null,
    diff_select_reduction_rate: reductions.length ? average(reductions) : null,
    p50_duration_ms: percentile(durations, 0.5),
    p95_duration_ms: percentile(durations, 0.95),
    deterministic_model_calls_avg: average(deterministicCalls),
    som_model_calls_avg: average(somCalls)
  };
}

function filterSplit(samples: Samples, split: EvalSplit): Samples {
  return {
    run_samples: samples.run_samples.filter(sample => sample.split === split),
    tamper_samples: samples.tamper_samples.filter(sample => sample.split === split),
    repair_samples: samples.repair_samples.filter(sample => sample.split === split),
    diff_samples: samples.diff_samples.filter(sample => sample.split === split)
  };
}

function releaseGate(samples: Samples, holdout: EvalSplitMetrics, allRuns: EvalRunSample[]): EvalBenchmarkReport["release_gate"] {
  const checks: EvalBenchmarkReport["release_gate"]["checks"] = [];
  if (Object.values(samples).every(group => group.length === 0)) {
    checks.push({ name: "holdout_samples_present", passed: false, detail: "No holdout samples were supplied. Release requires holdout evidence." });
  }
  const healthyCount = samples.run_samples.filter(sample => sample.ground_truth === "should_pass").length;
  const negativeCount = samples.run_samples.filter(isNegative).length;
  const tamperCount = samples.tamper_samples.length;
  checks.push(
    {
      name: "zero_false_pass",
      passed: negativeCount > 0 && holdout.false_pass_count === 0,
      detail: `${holdout.false_pass_count} false PASS verdicts across ${negativeCount} negative holdout samples.`
    },
    {
      name: "tamper_100pct_rejected",
      passed: tamperCount > 0 && holdout.tamper_rejection_rate === 1,
      detail: `${samples.tamper_samples.filter(sample => sample.rejected === true).length} of ${tamperCount} holdout tamper samples rejected. At least one is required.`
    },
    {
      name: "healthy_stable_pass",
      passed: healthyCount > 0 && holdout.healthy_pass_rate === 1,
      detail: `${samples.run_samples.filter(sample => sample.ground_truth === "should_pass" && isPass(sample)).length} of ${healthyCount} healthy holdout runs passed. At least one is required.`
    }
  );
  if (samples.repair_samples.length > 0) {
    checks.push({
      name: "repair_positive_negative_verified",
      passed: holdout.repair_drift_recovery_rate === 1 && holdout.repair_drift_plus_bug_catch_rate === 1,
      detail: `Holdout repair recovery ${holdout.repair_drift_recovery_rate! * 100}%, bug catch ${holdout.repair_drift_plus_bug_catch_rate! * 100}%.`
    });
  }
  for (const sample of allRuns.filter(sample => sample.variant === "crash_after_submit")) {
    const evidence = sample.reconciliation;
    checks.push({ name: `crash_recovery_${sample.sample_id}`,
      passed: sample.run.overall_verdict !== "PASS" && evidence?.reconciled_exists === true &&
        evidence.cleanup_ok === true && evidence.confirmed_absent === true,
      detail: `Reconciled existing write: ${!!evidence?.reconciled_exists}, cleanup succeeded: ${!!evidence?.cleanup_ok}, confirmed absent: ${!!evidence?.confirmed_absent}.` });
  }
  return { passed: checks.every(check => check.passed), checks };
}

export function computeEvalBenchmark(params: Samples & { generated_at?: string }): EvalBenchmarkReport {
  const holdoutSamples = filterSplit(params, "holdout");
  const holdout = metrics(holdoutSamples);
  return {
    contract_version: "1.0.0",
    generated_at: params.generated_at ?? new Date().toISOString(),
    splits: { dev: metrics(filterSplit(params, "dev")), holdout, overall: metrics(params) },
    release_gate: releaseGate(holdoutSamples, holdout, params.run_samples)
  };
}

const metricLabels = {
  sample_count: "Run samples",
  healthy_pass_rate: "Healthy pass rate",
  false_pass_count: "False pass count",
  false_pass_rate: "False pass rate",
  negative_detection_rate: "Negative detection rate",
  tamper_rejection_rate: "Tamper rejection rate",
  som_target_accuracy: "SoM target accuracy",
  som_misclick_rate: "SoM misclick rate",
  som_rejection_rate: "SoM rejection rate",
  repair_drift_recovery_rate: "Repair drift recovery rate",
  repair_drift_plus_bug_catch_rate: "Repair drift + bug catch rate",
  diff_select_recall: "Diff selection recall",
  diff_select_reduction_rate: "Diff selection reduction rate",
  p50_duration_ms: "P50 duration (ms)",
  p95_duration_ms: "P95 duration (ms)",
  deterministic_model_calls_avg: "Deterministic model calls (avg)",
  som_model_calls_avg: "SoM model calls (avg)"
} satisfies Record<keyof EvalSplitMetrics, string>;

function markdownCell(value: string): string {
  return value.replace(/[&<>]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!)
    .replace(/[\\|*~[\]\x60]/g, "\\$&").replace(/\r?\n|\r/g, " ");
}

export function renderEvalMarkdown(report: EvalBenchmarkReport): string {
  const { dev, holdout, overall } = report.splits;
  const rows = (Object.keys(metricLabels) as (keyof EvalSplitMetrics)[]).map(key => {
    const cells = [dev, holdout, overall].map(split => {
      const value = split[key];
      if (value === null) return "—";
      if (key.endsWith("_rate") || key === "som_target_accuracy" || key === "diff_select_recall") {
        return `${(value * 100).toFixed(2)}%`;
      }
      return String(Number(value.toFixed(2)));
    });
    return `| ${metricLabels[key]} | ${cells.join(" | ")} |`;
  });
  return [
    "# Green Proof evaluation benchmark", "", `Generated ${markdownCell(report.generated_at)}`, "",
    `## Release gate · ${report.release_gate.passed ? "PASS" : "FAIL"}`, "",
    "| Check | Result | Detail |", "| --- | --- | --- |",
    ...report.release_gate.checks.map(check =>
      `| ${markdownCell(check.name)} | ${check.passed ? "PASS" : "FAIL"} | ${markdownCell(check.detail)} |`),
    "", "## Split metrics", "",
    "| Metric | dev | holdout | overall |", "| --- | ---: | ---: | ---: |", ...rows, ""
  ].join("\n");
}
