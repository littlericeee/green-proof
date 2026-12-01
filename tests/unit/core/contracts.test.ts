import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import {
  canonicalJson,
  computeControlMapDigest,
  computeRunPlanDigest,
  computeScenarioDigest,
  resolveContractsDir,
  sealScenario,
  sha256Hex,
  validateContract,
  type ContractKind
} from "../../../src/contracts/validator.js";
import type { LocatorSpec, RunRecordContract, SutStep } from "../../../src/types.js";
import { controlMap, fixtureTime, pitfall, repairProposal, runPlan, runRecord, scenarioDraft, sealedScenario, writeIntent } from "./fixtures.js";

test("canonical JSON sorts nested keys and omits undefined object properties", () => {
  const left = { z: { b: 2, a: 1 }, omitted: undefined, items: [2, 1] };
  const right = { items: [2, 1], z: { a: 1, b: 2 } };
  assert.equal(canonicalJson(left), '{"items":[2,1],"z":{"a":1,"b":2}}');
  assert.equal(canonicalJson(left), canonicalJson(right));
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

function valid(kind: ContractKind, data: unknown): void {
  assert.deepEqual(validateContract(kind, data), { valid: true, errors: [] });
}

function invalid(kind: ContractKind, data: unknown, expected: RegExp): void {
  const result = validateContract(kind, data);
  assert.equal(result.valid, false);
  assert.match(result.errors.join("\n"), expected);
}

for (const kind of ["scenario", "run-plan", "repair-proposal"] as const) {
  test("starter template validates as " + kind, () => {
    const template = JSON.parse(readFileSync(join(resolveContractsDir(), "../templates", kind + ".template.json"), "utf8"));
    valid(kind, template);
    if (kind === "run-plan") assert.deepEqual(template.authorization, { approved: false, scope_mode: "per_run" });
  });
}

test("keyboard and checkbox actions enforce their operands before sealing", () => {
  const scenario = scenarioDraft();
  const step = (fields: Partial<SutStep>) => ({ ...scenario, sut_steps: [
    { step_id: "S01", action: "press_key" as const, must_use_ui: true as const, ...fields }
  ] });
  for (const value of [undefined, "", "  "]) {
    invalid("scenario", step({ value }), /value/);
    assert.throws(() => sealScenario(step({ value })), /value/);
  }
  for (const control_id of [undefined, "editor"]) valid("scenario", step({ value: "Control+Enter", control_id }));
  for (const action of ["check_control", "uncheck_control"] as const) {
    invalid("scenario", step({ action }), /control_id/);
    assert.throws(() => sealScenario(step({ action })), /control_id/);
    valid("scenario", step({ action, control_id: "done" }));
  }
});

test("canonical JSON preserves array positions, sorts numeric keys and retains JSON object keys", () => {
  assert.equal(canonicalJson({ "2": 2, "10": 10, array: [undefined, { a: undefined }] }),
    '{"10":10,"2":2,"array":[null,{}]}');
  assert.equal(canonicalJson(JSON.parse('{"__proto__":{"a":2},"a":1}')), '{"__proto__":{"a":2},"a":1}');
  assert.equal(sha256Hex(Buffer.from("abc")), sha256Hex("abc"));
  assert.throws(() => canonicalJson(undefined), /JSON value/);
});

test("compiled validation loads all six frozen schemas and the common definitions", () => {
  const directory = resolveContractsDir();
  assert.ok(isAbsolute(directory));
  assert.ok(statSync(join(directory, "common.schema.json")).isFile());
  const contracts: Array<[ContractKind, unknown]> = [
    ["scenario", sealedScenario()], ["control-map", controlMap()], ["run-plan", runPlan()],
    ["run-record", runRecord()], ["repair-proposal", repairProposal()], ["pitfall", pitfall()]
  ];
  for (const [kind, data] of contracts) {
    valid(kind, data);
    invalid(kind, { ...data as object, invented: true }, /\/invented/);
    invalid(kind, null, /object/);
  }
});

test("scenario validation rejects duplicate IDs, UI bypass and inadequate fullstack coverage", () => {
  const scenario = scenarioDraft();
  invalid("scenario", { ...scenario, sut_steps: [...scenario.sut_steps, scenario.sut_steps[0]] }, /Duplicate step_id/);
  invalid("scenario", { ...scenario, assertions: [...scenario.assertions, scenario.assertions[0]] }, /Duplicate assertion_id/);
  invalid("scenario", { ...scenario, sut_steps: [{ ...scenario.sut_steps[0], must_use_ui: false }] }, /must_use_ui/);
  invalid("scenario", { ...scenario, cleanup: { required: true, recipe_id: " " } }, /cleanup\.recipe_id/);
  for (const changes of [{ mandatory: false }, { probe_recipe: "" }, { same_flow_var: undefined }]) {
    invalid("scenario", { ...scenario, assertions: [{ ...scenario.assertions[1], ...changes }] },
      /mandatory backend assertion/);
  }
  valid("scenario", { ...scenario, coverage_mode: "ui", assertions: [scenario.assertions[0]] });
});

test("every UI action and business signal requires its action-specific inputs", () => {
  const scenario = scenarioDraft();
  const cases: Array<[Partial<SutStep>, Partial<SutStep>, RegExp]> = [
    [{ action: "navigate" }, { url_path: "/rules" }, /url_path/],
    [{ action: "expand_node", control_id: "tree" }, { node_id: "parent-01" }, /node_id/],
    [{ action: "expand_node", node_id: "parent-01" }, { control_id: "tree" }, /control_id/],
    [{ action: "click_control" }, { control_id: "submit-rule" }, /control_id/],
    [{ action: "fill_control", control_id: "rule-name" }, { value: "" }, /value/],
    [{ action: "select_option", value: "draft" }, { control_id: "rule-status" }, /control_id/],
    [{ action: "select_option", control_id: "rule-status" }, { value: "draft" }, /value/],
    [{ action: "assert_visible" }, { control_id: "submit-rule" }, /control_id/],
    [{ action: "wait_for_business_signal" }, { watch_id: "create-rule" }, /watch_id/],
    [{ action: "wait_for_business_signal", wait_signal: { kind: "response_watch" } }, { watch_id: "create-rule" }, /watch_id/],
    [{ action: "wait_for_business_signal", wait_signal: { kind: "control_visible" } },
      { wait_signal: { kind: "control_visible", control_id: "submit-rule" } }, /control_id/],
    [{ action: "wait_for_business_signal", wait_signal: { kind: "node_children_loaded" } }, { node_id: "parent-01" }, /node_id/],
    [{ action: "wait_for_business_signal", wait_signal: { kind: "aria_not_busy", node_id: "node" } }, { control_id: "rule-tree" }, /control_id/]
  ];
  for (const [action, fields, expected] of cases) {
    const step = { step_id: "S01", must_use_ui: true, ...action };
    invalid("scenario", { ...scenario, sut_steps: [step] }, expected);
    valid("scenario", { ...scenario, sut_steps: [{ ...step, ...fields }] });
  }
});

test("scenario seals ignore metadata but detect changed expected values and cannot reseal a tampered scenario", () => {
  const draft = scenarioDraft();
  const sealed = sealScenario(draft, fixtureTime);
  assert.equal(draft.sealed, undefined);
  assert.equal(sealed.sealed?.scenario_sha256, computeScenarioDigest(draft));
  assert.equal(computeScenarioDigest(sealed), computeScenarioDigest(draft));
  assert.deepEqual(sealScenario(sealed, "2026-02-01T00:00:00Z"), sealed);
  invalid("scenario", { ...sealed, sealed: { ...sealed.sealed, sealed_at: "yesterday" } }, /date-time/);
  invalid("scenario", { ...sealed, sealed: { ...sealed.sealed, scenario_sha256: "bad" } }, /TAMPERED_SPEC/);
  sealed.assertions[0]!.expected = false;
  assert.equal(draft.assertions[0]!.expected, true);
  invalid("scenario", sealed, /TAMPERED_SPEC/);
  assert.throws(() => sealScenario(sealed, fixtureTime), /TAMPERED_SPEC/);
});

test("control maps guard identities, references, locator strategies and SoM fallback", () => {
  const map = controlMap();
  const target = map.controls[0]!;
  invalid("control-map", { ...map, controls: [target, target] }, /Duplicate control_id/);
  invalid("control-map", { ...map, containers: [map.containers[0], map.containers[0]] }, /Duplicate container_id/);
  invalid("control-map", { ...map, containers: [] }, /unknown container_id/);
  invalid("control-map", { ...map, controls: [{ ...target, locator: { strategy: "role" } }] }, /requires role/);
  invalid("control-map", { ...map, controls: [{ ...target, locator: { strategy: "testid" } }] }, /requires value/);
  for (const value of ["JavaScript:example", "eval (example)", ".rule::force"]) {
    invalid("control-map", { ...map, controls: [{ ...target, locator: { strategy: "scoped_css", value } }] },
      /unsafe locator/);
  }
  invalid("control-map", { ...map, containers: [{ ...map.containers[0], node_locator_template: "x::force" }] }, /unsafe locator/);
  const visual = { ...target, strategy_tier: "tier3_som_visual",
    som_fallback: { enabled: false, visual_hint: "expand icon" } };
  invalid("control-map", { ...map, controls: [visual] }, /som_fallback\.enabled/);
  valid("control-map", { ...map, controls: [{ ...visual, som_fallback: { ...visual.som_fallback, enabled: true } }] });
  assert.notEqual(computeControlMapDigest(map), computeControlMapDigest({ ...map, build_id: "build-2" }));
});

test("run plan authorization is separately mutable while its execution body is hash-bound", () => {
  const plan = runPlan();
  invalid("run-plan", { ...plan, account_alias: "someone-else" }, /TAMPERED_PLAN/);
  invalid("run-plan", { ...plan, authorization: { ...plan.authorization, approved: true } }, /approver/);
  const approved = { ...plan, authorization: { ...plan.authorization, approved: true, approver: "reviewer" } };
  valid("run-plan", approved);
  for (const policy of [{ scope_mode: "sandbox_fixed" as const }, { expires_at: fixtureTime }]) {
    assert.notEqual(computeRunPlanDigest({ ...plan, authorization: { ...plan.authorization, ...policy } }), plan.plan_sha256);
  }
  assert.equal(computeRunPlanDigest(approved), plan.plan_sha256);
  invalid("run-plan", { ...plan, target: { ...plan.target, base_url: "/relative" } }, /uri/);
  valid("run-plan", { ...plan, plan_sha256: undefined });
});

test("repair validation requires a real, safe, locator-only change", () => {
  const repair = repairProposal();
  invalid("repair-proposal", { ...repair, patch_kind: "expected_replace" }, /patch_kind/);
  invalid("repair-proposal", { ...repair, after_locator: { ...repair.before_locator, value: undefined } }, /must differ/);
  for (const side of ["before_locator", "after_locator"] as const) {
    const locator: LocatorSpec = { strategy: "text", value: "example::force" };
    invalid("repair-proposal", { ...repair, [side]: locator }, new RegExp(`${side}.*unsafe locator`));
  }
});

test("active and retired pitfalls require verification and retirement metadata respectively", () => {
  const entry = pitfall();
  invalid("pitfall", { ...entry, verified_run_id: "" }, /verified_run_id/);
  invalid("pitfall", { ...entry, status: "retired" }, /retired_reason/);
  valid("pitfall", { ...entry, status: "retired", retired_reason: "Fixed" });
  valid("pitfall", { ...entry, status: "draft", verified_run_id: undefined });
});

test("run record release gate checks the verdict, execution of cleanup, all tamper flags and intents", () => {
  const run = runRecord();
  invalid("run-record", { ...run, overall_verdict: "FAIL" }, /overall_verdict/);
  invalid("run-record", { ...run, cleanup_result: { ...run.cleanup_result, status: "FAIL" } }, /cleanup_result/);
  invalid("run-record", { ...run, cleanup_result: { ...run.cleanup_result, executed: false } }, /cleanup_result/);
  for (const evidence of [{ phase: "executing" }, { steps: [] }, { assertions: [] }, { assertions: [run.assertions[0]] },
    { assertions: [{ ...run.assertions[1], same_flow_key: "" }] }]) {
    for (const release_gate_eligible of [false, true]) invalid("run-record", { ...run, ...evidence, release_gate_eligible }, /PASS/);
  }
  const unsafeFlags: Array<[keyof RunRecordContract["tamper_checks"], boolean]> = [
    ["scenario_hash_valid", false], ["ui_steps_verified", false],
    ["same_flow_correlation_valid", false], ["unauthorized_writes_detected", true]
  ];
  for (const [flag, value] of unsafeFlags) {
    invalid("run-record", { ...run, tamper_checks: { ...run.tamper_checks, [flag]: value } }, /tamper_checks/);
  }
  invalid("run-record", { ...run, write_intents: [writeIntent("submit_outcome_unknown")] }, /write_intents/);
  valid("run-record", { ...run, cleanup_result: { required: false, executed: false, status: "SKIPPED" } });
  valid("run-record", { ...run, release_gate_eligible: false, overall_verdict: "INCOMPLETE" });
});
