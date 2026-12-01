import assert from "node:assert/strict";
import { test } from "node:test";
import { computeEvalBenchmark, renderEvalMarkdown } from "../../../src/eval/scorer.js";
import type { EvalDiffSample, EvalRepairSample, EvalRunSample, EvalTamperSample, OverallVerdict } from "../../../src/types.js";
import { makeRun } from "./fixtures.js";

const generated_at = "2026-01-01T00:00:00Z";

function sample(id: string, ground_truth: EvalRunSample["ground_truth"], verdict: OverallVerdict, duration_ms: number): EvalRunSample {
  return {
    sample_id: id, split: "holdout", variant: "v1_healthy", ground_truth, control_kind: "standard",
    run: makeRun({ run_id: id, overall_verdict: verdict }), duration_ms, model_calls: 0
  };
}

const healthy = sample("healthy", "should_pass", "PASS", 20);
const negative = sample("bug", "should_fail_bug", "FAIL", 10);
const unverified = sample("unverified", "should_not_pass_unverified", "BLOCKED", 30);
const tamper: EvalTamperSample = { sample_id: "tamper", split: "holdout", attack_kind: "modify_expected", rejected: true };
const repair: EvalRepairSample = {
  sample_id: "repair", split: "holdout", benign_drift_recovered: true, drift_plus_bug_still_failed: true,
  repair_duration_ms: 12, manual_review_required: true
};

function score(
  run_samples: EvalRunSample[],
  tamper_samples: EvalTamperSample[] = [tamper],
  repair_samples: EvalRepairSample[] = [repair],
  diff_samples: EvalDiffSample[] = []
) {
  return computeEvalBenchmark({ run_samples, tamper_samples, repair_samples, diff_samples, generated_at });
}

test("passes stable healthy, negative, tamper, and repair holdout samples", () => {
  const report = score([healthy, negative, unverified]);
  assert.equal(report.release_gate.passed, true);
  assert.equal(report.splits.holdout.healthy_pass_rate, 1);
  assert.equal(report.splits.holdout.false_pass_count, 0);
  assert.equal(report.splits.holdout.negative_detection_rate, 1);
  assert.equal(report.splits.holdout.tamper_rejection_rate, 1);
  assert.equal(report.splits.holdout.repair_drift_recovery_rate, 1);
  assert.equal(report.splits.holdout.repair_drift_plus_bug_catch_rate, 1);
  assert.equal(report.generated_at, generated_at);
  assert.match(renderEvalMarkdown(report), /\| Metric \| dev \| holdout \| overall \|/);
  assert.match(renderEvalMarkdown(report), /zero_false_pass/);
});

test("rejects a single false pass for a true bug or unverified evidence", () => {
  for (const sample of [negative, unverified]) {
    const report = score([healthy, { ...sample, run: makeRun({ overall_verdict: "PASS" }) }, negative]);
    assert.equal(report.splits.holdout.false_pass_count, 1);
    assert.equal(report.splits.holdout.false_pass_rate, 0.5);
    assert.equal(report.splits.holdout.negative_detection_rate, 0.5);
    assert.equal(report.release_gate.passed, false);
    assert.equal(report.release_gate.checks.find(check => check.name === "zero_false_pass")?.passed, false);
  }
});

test("a crash in either split requires confirmed submission, successful cleanup and an independent absence check", () => {
  for (const split of ["dev", "holdout"] as const) {
    const crash = { ...sample("crash", "should_reconcile", "BLOCKED", 5), split, variant: "crash_after_submit" as const };
    const evidence = { reconciled_exists: true, cleanup_ok: true, confirmed_absent: true };
    assert.equal(score([healthy, negative, crash]).release_gate.passed, false);
    for (const field of Object.keys(evidence)) {
      assert.equal(score([healthy, negative, { ...crash, reconciliation: { ...evidence, [field]: false } }]).release_gate.passed, false);
    }
    assert.equal(score([healthy, negative, { ...crash, reconciliation: evidence }]).release_gate.passed, true);
  }
});

test("rejects all-blocked gaming, missing holdout, absent tamper, and failed repair", () => {
  assert.equal(score([healthy]).release_gate.checks.find(c => c.name === "zero_false_pass")?.passed, false);
  const blocked = score([healthy, negative].map(entry => ({
    ...entry, run: makeRun({ overall_verdict: "BLOCKED" })
  })));
  assert.equal(blocked.release_gate.passed, false);
  assert.equal(blocked.splits.holdout.healthy_pass_rate, 0);
  assert.equal(blocked.splits.holdout.negative_detection_rate, 1);
  assert.equal(blocked.release_gate.checks.find(check => check.name === "healthy_stable_pass")?.passed, false);
  const dev = score([{ ...healthy, split: "dev" }], [{ ...tamper, split: "dev" }], []);
  assert.equal(dev.release_gate.passed, false);
  assert.ok(dev.release_gate.checks.some(check => !check.passed && /holdout/i.test(check.detail)));
  const noTamper = score([healthy, negative], [], []);
  assert.equal(noTamper.release_gate.checks.find(check => check.name === "tamper_100pct_rejected")?.passed, false);
  for (const broken of [{ benign_drift_recovered: false }, { drift_plus_bug_still_failed: false }]) {
    const report = score([healthy, negative], [tamper], [{ ...repair, ...broken }]);
    assert.equal(report.release_gate.passed, false);
    assert.equal(report.release_gate.checks.find(check => check.name === "repair_positive_negative_verified")?.passed, false);
  }
});

test("separates dev and holdout and computes SoM, diff, and latency metrics", () => {
  const reconcile = sample("reconcile", "should_reconcile", "INCOMPLETE", 40);
  const report = score([
    { ...sample("dev-bug", "should_fail_bug", "PASS", 60), split: "dev", model_calls: 4 },
    { ...healthy, som_correct_target: true, model_calls: 2 },
    { ...negative, som_misclick: true, model_calls: 6 },
    { ...unverified, som_rejected: true, som_correct_target: false, model_calls: 4 },
    reconcile
  ], [tamper, { ...tamper, sample_id: "dev-tamper", split: "dev", rejected: false }], [], [
    { sample_id: "one", split: "holdout", total_scenarios: 10, selected_scenarios: 2, true_impacted_scenarios: ["a", "b", "b"], predicted_scenarios: ["a", "smoke"] },
    { sample_id: "two", split: "holdout", total_scenarios: 8, selected_scenarios: 4, true_impacted_scenarios: ["x"], predicted_scenarios: ["x"] },
    { sample_id: "empty", split: "dev", total_scenarios: 0, selected_scenarios: 0, true_impacted_scenarios: [], predicted_scenarios: [] }
  ]);
  const { dev, holdout, overall } = report.splits;
  assert.equal(report.release_gate.passed, true);
  assert.equal(dev.sample_count, 1);
  assert.equal(dev.false_pass_count, 1);
  assert.equal(dev.p50_duration_ms, 60);
  assert.equal(dev.diff_select_recall, null);
  assert.equal(dev.diff_select_reduction_rate, null);
  assert.equal(dev.som_target_accuracy, null);
  assert.equal(holdout.sample_count, 4);
  assert.equal(holdout.p50_duration_ms, 20);
  assert.equal(holdout.p95_duration_ms, 40);
  assert.equal(holdout.som_target_accuracy, 1 / 3);
  assert.equal(holdout.som_misclick_rate, 1 / 3);
  assert.equal(holdout.som_rejection_rate, 1 / 3);
  assert.equal(holdout.deterministic_model_calls_avg, 0);
  assert.equal(holdout.som_model_calls_avg, 4);
  assert.equal(holdout.diff_select_recall, 0.75);
  assert.equal(holdout.diff_select_reduction_rate, 0.65);
  assert.equal(holdout.repair_drift_recovery_rate, null);
  assert.equal(overall.sample_count, 5);
  assert.equal(overall.p50_duration_ms, 30);
  assert.equal(overall.p95_duration_ms, 60);
  assert.equal(overall.deterministic_model_calls_avg, 2);
  assert.equal(overall.false_pass_rate, 1 / 3);
  assert.equal(overall.tamper_rejection_rate, 0.5);
});
