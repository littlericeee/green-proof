import assert from "node:assert/strict";
import { test } from "node:test";
import { sealScenario, validateContract } from "../../../src/contracts/validator.js";
import {
  canPromoteRepairProposal,
  evaluateRunVerdict,
  validateAndApplyLocatorRepair,
  type EvaluateRunVerdictParams,
  type ValidateAndApplyLocatorRepairParams
} from "../../../src/policy/verifier.js";
import { EXIT_CODES, type OverallVerdict, type ScenarioContract, type TriageCategory } from "../../../src/types.js";
import { controlMap, fixtureTime, repairProposal, runKey, runRecord, scenarioDraft, sealedScenario, writeIntent } from "./fixtures.js";

function evidence(): EvaluateRunVerdictParams {
  const scenario = sealedScenario();
  const record = runRecord(scenario);
  return {
    scenario, scenarioSha256: record.scenario_sha256, steps: record.steps,
    assertions: record.assertions, sameFlowVars: record.same_flow_vars,
    cleanupResult: record.cleanup_result, writeIntents: record.write_intents
  };
}

type EvidenceCase = [string, (input: EvaluateRunVerdictParams) => void, OverallVerdict, TriageCategory];
const cases: EvidenceCase[] = [
  ["verified healthy attempt", () => {}, "PASS", "none"],
  ["missing seal", (input) => { delete input.scenario.sealed; }, "BLOCKED", "unknown"],
  ["changed sealed expectation", (input) => { input.scenario.assertions[0]!.expected = false; }, "BLOCKED", "unknown"],
  ["recomputed seal differs from the plan", (input) => {
    const draft = scenarioDraft();
    draft.assertions[0]!.expected = false;
    input.scenario = sealScenario(draft, fixtureTime);
  }, "BLOCKED", "unknown"],
  ["UI bypass marked PASS", (input) => { input.steps[1]!.must_use_ui_verified = false; }, "BLOCKED", "unknown"],
  ["wrong UI action", (input) => { input.steps[1]!.action = "assert_visible"; }, "BLOCKED", "unknown"],
  ["correct action at wrong node", (input) => { input.steps[1]!.node_id = "parent-02"; }, "BLOCKED", "unknown"],
  ["correct action at wrong control", (input) => { input.steps[1]!.control_id = "rule-name"; }, "BLOCKED", "unknown"],
  ["duplicate step evidence", (input) => { input.steps = [...input.steps, input.steps[1]!]; }, "BLOCKED", "unknown"],
  ["invented step evidence", (input) => {
    input.steps = [...input.steps, { ...input.steps[0]!, step_id: "S99" }];
  }, "BLOCKED", "unknown"],
  ["duplicate assertion evidence", (input) => {
    input.assertions = [...input.assertions, input.assertions[0]!];
  }, "BLOCKED", "unknown"],
  ["invented assertion evidence", (input) => {
    input.assertions = [...input.assertions, { ...input.assertions[0]!, assertion_id: "A99" }];
  }, "BLOCKED", "unknown"],
  ["weakened assertion expectation", (input) => { input.assertions[0]!.expected = false; }, "BLOCKED", "unknown"],
  ["changed assertion mandatory flag", (input) => { input.assertions[0]!.mandatory = false; }, "BLOCKED", "unknown"],
  ["changed assertion channel", (input) => { input.assertions[1]!.channel = "ui"; }, "BLOCKED", "unknown"],
  ["denied unauthorized write", (input) => { input.unauthorizedWritesDetected = true; }, "BLOCKED", "unknown"],
  ["crash after submit", (input) => {
    input.writeIntents = [writeIntent("submit_outcome_unknown")];
  }, "BLOCKED", "unknown"],
  ["unresolved pending intent", (input) => { input.writeIntents = [writeIntent()]; }, "BLOCKED", "unknown"],
  ["reconciled write intent", (input) => { input.writeIntents = [writeIntent("reconciled_exists")]; }, "PASS", "none"],
  ["preflight failure", (input) => {
    input.preflightError = new Error("Browser binary unavailable");
    input.steps = [];
    input.assertions = [];
  }, "BLOCKED", "environment"],
  ["network outage in captured events", (input) => {
    input.steps[1]!.network_events![0]!.status = 503;
  }, "BLOCKED", "environment"],
  ["network disconnection", (input) => {
    Object.assign(input.steps[0]!, { status: "FAIL", error: "net::ERR_CONNECTION_RESET" });
  }, "BLOCKED", "environment"],
  ["required backend failed after UI pass", (input) => {
    input.assertions[1]!.status = "FAIL";
  }, "FAIL", "product"],
  ["required UI assertion failed after UI pass", (input) => {
    input.assertions[0]!.status = "FAIL";
  }, "FAIL", "product"],
  ["required assertion blocked", (input) => { input.assertions[1]!.status = "BLOCKED"; }, "BLOCKED", "unknown"],
  ["required backend not run", (input) => { input.assertions[1]!.status = "NOT_RUN"; }, "INCOMPLETE", "unknown"],
  ["missing UI step", (input) => { input.steps = input.steps.slice(0, 1); }, "INCOMPLETE", "unknown"],
  ["missing mandatory assertion", (input) => { input.assertions = input.assertions.slice(0, 1); }, "INCOMPLETE", "unknown"],
  ["missing backend key", (input) => { delete input.assertions[1]!.same_flow_key; }, "INCOMPLETE", "unknown"],
  ["backend key from a different attempt", (input) => {
    input.assertions[1]!.same_flow_key = "foreign-rule";
  }, "INCOMPLETE", "unknown"],
  ["backend key has no attempt provenance", (input) => {
    delete input.sameFlowVars;
    delete input.steps[1]!.network_events;
  }, "INCOMPLETE", "unknown"],
  ["network evidence disagrees with attempt vars", (input) => {
    input.steps[1]!.network_events![0]!.extracted_vars.rule_id = "foreign-rule";
  }, "INCOMPLETE", "unknown"],
  ["capture alone proves the key", (input) => { delete input.sameFlowVars; }, "PASS", "none"],
  ["explicit attempt vars alone prove the key", (input) => { delete input.steps[1]!.network_events; }, "PASS", "none"],
  ["required cleanup failed", (input) => { input.cleanupResult.status = "FAIL"; }, "FAIL", "unknown"],
  ["required cleanup blocked", (input) => { input.cleanupResult.status = "BLOCKED"; }, "BLOCKED", "unknown"],
  ["required cleanup allegedly skipped", (input) => {
    input.cleanupResult = { required: false, executed: false, status: "SKIPPED" };
  }, "INCOMPLETE", "unknown"],
  ["required cleanup PASS without execution", (input) => {
    input.cleanupResult.executed = false;
  }, "INCOMPLETE", "unknown"],
  ["no execution", (input) => {
    input.steps = [];
    input.assertions = [];
    input.cleanupResult = { required: true, executed: false, status: "SKIPPED" };
  }, "NOT_RUN", "none"],
  ["not-run placeholders", (input) => {
    for (const step of input.steps) {
      step.status = "NOT_RUN";
      step.must_use_ui_verified = false;
      delete step.network_events;
    }
    for (const assertion of input.assertions) assertion.status = "NOT_RUN";
    input.cleanupResult = { required: true, executed: false, status: "SKIPPED" };
  }, "NOT_RUN", "none"]
];

for (const [name, change, verdict, triage] of cases) {
  test(`verdict: ${name}`, () => {
    const input = evidence();
    change(input);
    const output = evaluateRunVerdict(input);
    assert.equal(output.overall_verdict, verdict);
    assert.equal(output.triage.category, triage);
    assert.equal(output.release_gate_eligible, verdict === "PASS");
  });
}

test("a malformed sealed scenario is blocked before accessing missing evidence specifications", () => {
  const input = evidence();
  const { sut_steps, ...malformed } = input.scenario;
  input.scenario = malformed as ScenarioContract;
  const result = evaluateRunVerdict(input);
  assert.equal(result.overall_verdict, "BLOCKED");
  assert.equal(result.tamper_checks.scenario_hash_valid, false);
  assert.match(result.tamper_checks.details?.join("\n") ?? "", /sut_steps/);
});

test("a numeric business record ID is not an HTTP failure", () => {
  const input = evidence();
  Object.assign(input.assertions[1]!, { status: "FAIL", reason: "Rule 503 has the wrong parent" });
  assert.equal(evaluateRunVerdict(input).triage.category, "product");
});

for (const failure of ["ZERO_MATCH", "AMBIGUOUS_MULTI_MATCH", "strict mode violation", "LOCATOR_FAILED"]) {
  test(`locator failure ${failure} is independent automation triage`, () => {
    const input = evidence();
    Object.assign(input.steps[1]!, { status: "FAIL", must_use_ui_verified: false, error: failure });
    const result = evaluateRunVerdict(input);
    assert.equal(result.overall_verdict, "FAIL");
    assert.equal(result.triage.category, "automation");
    assert.equal(result.tamper_checks.ui_steps_verified, false);
    assert.equal(result.release_gate_eligible, false);
  });
}

test("missing or blank correlation downgrades only the affected backend assertion", () => {
  const input = evidence();
  input.assertions[1]!.same_flow_key = " ";
  const result = evaluateRunVerdict(input);
  assert.equal(result.tamper_checks.same_flow_correlation_valid, false);
  assert.equal(result.assertions[0]!.status, "PASS");
  assert.equal(result.assertions[1]!.status, "UNVERIFIED");
  assert.match(result.assertions[1]!.reason ?? "", /same_flow_key/);
  assert.equal(input.assertions[1]!.status, "PASS");
  assert.equal(result.overall_verdict, "INCOMPLETE");
});

test("same-flow evidence must be unambiguous when no attempt variables identify the key", () => {
  const input = evidence();
  delete input.sameFlowVars;
  const events = input.steps[1]!.network_events!;
  events.push({ ...events[0]!, extracted_vars: { rule_id: "foreign-rule" } });
  const result = evaluateRunVerdict(input);
  assert.equal(result.assertions[1]!.status, "UNVERIFIED");
  assert.equal(result.release_gate_eligible, false);
  input.sameFlowVars = { rule_id: runKey };
  assert.equal(evaluateRunVerdict(input).release_gate_eligible, true);
});

test("a healthy UI-only scenario can pass with skipped optional cleanup and optional failed assertions", () => {
  const draft = scenarioDraft();
  draft.coverage_mode = "ui";
  draft.cleanup = { required: false };
  draft.assertions[1]!.mandatory = false;
  const scenario = sealScenario(draft, fixtureTime);
  const input = evidence();
  input.scenario = scenario;
  input.scenarioSha256 = scenario.sealed!.scenario_sha256;
  input.assertions[1]!.mandatory = false;
  input.assertions[1]!.status = "FAIL";
  input.cleanupResult = { required: false, executed: false, status: "SKIPPED" };
  assert.equal(evaluateRunVerdict(input).release_gate_eligible, true);
});

test("policy output can populate the canonical run contract", () => {
  const run = runRecord();
  const result = evaluateRunVerdict(evidence());
  assert.equal(validateContract("run-record", { ...run, ...result }).valid, true);
  assert.deepEqual(result.tamper_checks, { ...run.tamper_checks, details: [] });
});

function repairInput(): ValidateAndApplyLocatorRepairParams {
  const scenario = sealedScenario();
  const map = controlMap();
  const sourceRun = runRecord(scenario, map);
  sourceRun.triage = { category: "automation", summary: "Locator mismatch" };
  sourceRun.overall_verdict = "FAIL";
  sourceRun.release_gate_eligible = false;
  return { scenario, controlMap: map, sourceRun, proposal: repairProposal(scenario, map, sourceRun) };
}

test("locator repair increments the version and replaces exactly one existing binding", () => {
  const input = repairInput();
  const previous = structuredClone(input.controlMap);
  const result = validateAndApplyLocatorRepair({ ...input, rawProposalPayload: structuredClone(input.proposal) });
  assert.equal(result.allowed, true);
  if (!result.allowed) return;
  const expected = structuredClone(previous);
  expected.version += 1;
  expected.controls[0]!.locator = input.proposal.after_locator;
  assert.deepEqual(result.controlMap, expected);
  assert.deepEqual(input.controlMap, previous);
  result.controlMap.controls[1]!.locator.value = "unrelated";
  assert.deepEqual(input.controlMap, previous);
});

const forbiddenKeys = ["assertions", "expected", "sut_steps", "skip", "force",
  "probe_recipe", "timeout_ms", "cleanup", "scenario_patch", "must_use_ui"];
for (const key of forbiddenKeys) {
  test(`raw repair rejects nested forbidden key ${key} before normalization`, () => {
    const input = repairInput();
    const raw = { ...input.proposal, approval: { ...input.proposal.approval, [key]: undefined } };
    const result = validateAndApplyLocatorRepair({ ...input, rawProposalPayload: raw });
    assert.equal(result.allowed, false);
    assert.match(result.reasons.join(" "), new RegExp(key));
    if (!result.allowed) assert.equal(result.exitCode, EXIT_CODES.POLICY_OR_TAMPER_BLOCKED);
  });
}

test("true schema extras and differences in the raw repair are also rejected", () => {
  const input = repairInput();
  for (const raw of [
    null, { ...input.proposal, extra: 1 }, { ...input.proposal, rationale: "A different claim" }
  ]) {
    assert.equal(validateAndApplyLocatorRepair({ ...input, rawProposalPayload: raw }).allowed, false);
  }
});

type RepairCase = [string, (input: ValidateAndApplyLocatorRepairParams) => void, RegExp];
const repairCases: RepairCase[] = [
  ["product failure", (input) => { input.sourceRun.triage.category = "product"; }, /Product/],
  ["invalid proposal digest", (input) => { input.proposal.scenario_sha256 = "1".repeat(64); }, /TAMPERED_SPEC/],
  ["tampered scenario", (input) => { input.scenario.cleanup.required = false; }, /TAMPERED_SPEC/],
  ["wrong source digest", (input) => { input.sourceRun.scenario_sha256 = "1".repeat(64); }, /TAMPERED_SPEC/],
  ["wrong scenario version", (input) => { input.proposal.scenario_version += 1; }, /TAMPERED_SPEC/],
  ["wrong source run", (input) => { input.proposal.source_run_id = "run-elsewhere"; }, /source_run_id/],
  ["wrong map ID", (input) => { input.proposal.map_id = "different_map"; }, /base control map/],
  ["stale map version", (input) => { input.proposal.base_map_version += 1; }, /base control map/],
  ["stale map digest", (input) => { input.sourceRun.map_sha256 = "1".repeat(64); }, /base control map/],
  ["missing target", (input) => { input.proposal.target_control_id = "unbound"; }, /target_control_id/],
  ["stale locator", (input) => { input.proposal.before_locator.name = "Previous label"; }, /before_locator/],
  ["dangerous locator", (input) => { input.proposal.after_locator.value = "button::force"; }, /unsafe locator/],
  ["unchanged locator", (input) => { input.proposal.after_locator = input.proposal.before_locator; }, /must differ/]
];

for (const [name, change, expected] of repairCases) {
  test(`locator repair blocks ${name}`, () => {
    const input = repairInput();
    change(input);
    const result = validateAndApplyLocatorRepair(input);
    assert.equal(result.allowed, false);
    assert.match(result.reasons.join(" "), expected);
    if (!result.allowed) assert.equal(result.exitCode, EXIT_CODES.POLICY_OR_TAMPER_BLOCKED);
  });
}

test("promotion requires approval and both positive and negative verification independently", () => {
  const proposal = repairProposal();
  assert.equal(canPromoteRepairProposal(proposal).reasons.length, 3);
  for (const approval of ["approved", "proposed", "rejected", "promoted"] as const) {
    for (const driftPass of [true, false]) {
      for (const bugFail of [true, false]) {
        proposal.approval.status = approval;
        proposal.verification = {
          benign_drift_pass: driftPass, drift_plus_bug_fail: bugFail, evidence_runs: ["run-02", "run-03"]
        };
        const result = canPromoteRepairProposal(proposal);
        const guardsFailed = Number(approval !== "approved") + Number(!driftPass) + Number(!bugFail);
        assert.equal(result.allowed, guardsFailed === 0);
        assert.equal(result.reasons.length, guardsFailed);
      }
    }
  }
});
