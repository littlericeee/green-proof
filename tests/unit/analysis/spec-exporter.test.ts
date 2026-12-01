import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { createAddConditionScenario, createRuleBuilderControlMap } from "../../../examples/rule-builder/fixtures.js";
import { runCli } from "../../../src/cli.js";
import { approveExport } from "../../export-plan.js";
import { computeControlMapDigest, computeRunPlanDigest, sealScenario } from "../../../src/contracts/validator.js";
import { exportSealedScenarioToPlaywright } from "../../../src/export/spec-exporter.js";
import { WorkspaceLedger } from "../../../src/storage/ledger.js";
import { ContractError, PolicyError, type RunPlanContract, type ScenarioContract } from "../../../src/types.js";

function fixture(t: TestContext) {
  const ws = mkdtempSync(join(tmpdir(), "gp-spec-export-"));
  const ledger = new WorkspaceLedger(ws);
  t.after(() => ledger.close());
  const scenario = createAddConditionScenario();
  const map = createRuleBuilderControlMap({});
  ledger.saveSealedScenario(scenario);
  ledger.saveControlMap(map);
  const plan = approveExport(ledger, scenario, map);
  const options = { ledger, scenarioId: scenario.scenario_id, mapId: map.map_id, planId: plan.plan_id };
  const file = join(ws, "exported.spec.ts");
  async function cli(...args: string[]) {
    let output = "";
    const status = await runCli(["spec", "export", "--workspace", ws, "--map-id", map.map_id, "--scenario-id", scenario.scenario_id,
      "--plan-id", options.planId, "--out", file, ...args], payload => { output = JSON.stringify(payload); });
    return { status, output };
  }
  function revise(change: (draft: ScenarioContract) => void) {
    const draft = structuredClone(scenario);
    delete draft.sealed;
    draft.version = 2;
    change(draft);
    const next = sealScenario(draft);
    ledger.saveSealedScenario(next);
    options.planId = approveExport(ledger, next, map, undefined, "PLAN-NEXT").plan_id;
  }
  return { options, scenario, map, ws, file, cli, revise, plan };
}

test("standalone export is byte reproducible, uses the requested versions and embeds only the session path", t => {
  const { options, scenario, map, ws, revise } = fixture(t);
  revise(draft => { draft.title = "Revised scenario"; });
  options.ledger.saveControlMap({ ...map, version: 2 });
  const file = join(ws, "session.json");
  writeFileSync(file, JSON.stringify({ cookies: [{ name: "test", value: "fixture-private-value", domain: "example.test", path: "/" }], origins: [] }));
  const pinned = { ...options, planId: "PLAN-EXPORT", storageStatePath: file, scenarioVersion: 1, mapVersion: 1, strictDeterministic: true };
  const first = exportSealedScenarioToPlaywright(pinned);
  assert.deepEqual(first, exportSealedScenarioToPlaywright(pinned));
  assert.deepEqual(first.testability_debt_controls, []);
  assert.equal(first.map_sha256, computeControlMapDigest(map));
  assert.equal(first.scenario_sha256, scenario.sealed!.scenario_sha256);
  for (const term of [first.scenario_sha256, first.map_sha256, "resolveControlLocator", "request.post(", "request.get(",
    "request.delete(", "finally", "observeNetwork", "sameFlowVars", `test.use({ storageState: ${JSON.stringify(file)} });`]) assert.ok(first.spec.includes(term), term);
  assert.doesNotMatch(first.spec, /GREEN_PROOF_STORAGE_STATE/);
  assert.deepEqual(first.spec.match(/^import .*$/gm), ['import { randomUUID } from "node:crypto";',
    'import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";']);
  assert.ok(!first.spec.includes("fixture-private-value"));
  approveExport(options.ledger, options.ledger.getSealedScenario(scenario.scenario_id, 2)!, { ...map, version: 2 }, undefined, options.planId);
  const latest = exportSealedScenarioToPlaywright(options);
  assert.doesNotMatch(latest.spec, /storageState:/);
  assert.equal(latest.scenario_version, 2);
  assert.equal(latest.map_version, 2);
  assert.throws(() => exportSealedScenarioToPlaywright({ ...options, mapVersion: 80 }), ContractError);
  assert.throws(() => exportSealedScenarioToPlaywright({ ...options, scenarioId: "MISSING" }), ContractError);
});

for (const problem of ["tampered", "unsealed"] as const) {
  test("export rejects " + problem + " ledger rows before writing any file", async t => {
    const { scenario, options, cli, ws, file } = fixture(t);
    if (problem === "tampered") scenario.assertions[0]!.expected = "changed";
    else delete scenario.sealed;
    const db = new DatabaseSync(join(ws, "state.sqlite"));
    try { db.prepare("UPDATE sealed_scenarios SET json=? WHERE id=?").run(JSON.stringify(scenario), scenario.scenario_id); }
    finally { db.close(); }
    assert.throws(() => exportSealedScenarioToPlaywright(options), PolicyError);
    const result = await cli();
    assert.equal(result.status, 11);
    assert.match(result.output, /TAMPERED_SPEC/);
    assert.equal(existsSync(file), false);
  });
}

test("export emits scoped and page keypresses plus strict checkbox actions inside watched steps", t => {
  const { revise, options, map } = fixture(t);
  revise(s => {
    const control_id = map.controls[0]!.control_id;
    const watched = { control_id, must_use_ui: true as const, is_write_action: true, watch_id: s.network_watches![0]!.watch_id };
    s.sut_steps = [
      { step_id: "S01", action: "press_key", value: "Tab", must_use_ui: true },
      { step_id: "S02", action: "press_key", value: "Enter", ...watched },
      { step_id: "S03", action: "check_control", ...watched }, { step_id: "S04", action: "uncheck_control", ...watched }
    ];
  });
  const { spec } = exportSealedScenarioToPlaywright(options);
  for (const call of ['page.keyboard.press("Tab")', 'locator.press("Enter", { timeout: remaining() })',
    'locator.check({ timeout: remaining() })', 'locator.uncheck({ timeout: remaining() })']) assert.ok(spec.includes(call), call);
  assert.equal(spec.match(/inWriteStep = true;/g)?.length, 3);
});

for (const action of ["press_key", "check_control", "uncheck_control"] as const) {
  test("export rejects unknown control_id on " + action, t => {
    const { revise, options } = fixture(t);
    revise(s => { s.sut_steps = [{ step_id: "S01", action, value: "Enter", must_use_ui: true, control_id: "unmapped" }]; });
    assert.throws(() => exportSealedScenarioToPlaywright(options), /Unknown control_id/);
  });
}

for (const reference of ["step control", "wait control", "assertion control", "step watch", "wait watch", "assertion watch"]) {
  test("export rejects missing " + reference, async t => {
    const { options, revise, cli, file } = fixture(t);
    revise(draft => {
      switch (reference) {
        case "step control": draft.sut_steps[1]!.control_id = "absent"; break;
        case "wait control": draft.sut_steps[4]!.wait_signal!.control_id = "absent"; break;
        case "assertion control": draft.assertions[0]!.control_id = "absent"; break;
        case "step watch": draft.sut_steps[1]!.watch_id = "absent"; break;
        case "wait watch": draft.sut_steps[2]!.wait_signal = { kind: "response_watch", watch_id: "absent" }; break;
        case "assertion watch": draft.assertions[1]!.watch_id = "absent"; break;
      }
    });
    assert.throws(() => exportSealedScenarioToPlaywright(options), ContractError);
    assert.equal((await cli()).status, 10);
    assert.equal(existsSync(file), false);
  });
}

test("only referenced tier-3 controls incur debt and strict export rejects them with remediation", async t => {
  const { map, options, cli } = fixture(t);
  const add = map.controls.find(c => c.control_id === "add_condition_btn")!;
  add.strategy_tier = "tier3_som_visual";
  add.som_fallback!.recommended_aria_label = "Add condition";
  map.controls.push({ ...add, control_id: "unused_button" });
  options.ledger.saveControlMap({ ...map, version: 2 });
  approveExport(options.ledger, options.ledger.getSealedScenario(options.scenarioId, 1)!, { ...map, version: 2 });
  const result = exportSealedScenarioToPlaywright(options);
  assert.deepEqual(result.testability_debt_controls, [add.control_id]);
  assert.match(result.spec, /\/\/ TODO\(testability-debt\): .*\n\s*\["add_condition_btn"/);
  assert.throws(() => exportSealedScenarioToPlaywright({ ...options, strictDeterministic: true }), PolicyError);
  const strict = await cli("--strict-deterministic");
  assert.equal(strict.status, 11);
  for (const term of ["add_condition_btn", "add-cond-btn", "Add condition"]) assert.ok(strict.output.includes(term));
});

test("custom recipes fail closed in generated setup, probe and finally blocks", t => {
  const { options, revise } = fixture(t);
  revise(draft => {
    draft.preconditions[0]!.recipe_id = "custom.setup";
    draft.assertions[2]!.probe_recipe = "custom.read";
    draft.cleanup.recipe_id = "custom.clean";
  });
  const { spec } = exportSealedScenarioToPlaywright(options);
  for (const expected of ["precondition recipe custom.setup", "backend probe recipe custom.read", "cleanup recipe custom.clean"]) {
    assert.ok(spec.includes('throw new Error("Implement ' + expected + '")'));
  }
  assert.ok(spec.indexOf("Implement cleanup recipe") > spec.lastIndexOf("finally {"));
});

test("write export requires exact, unexpired authorization and recipe coverage before creating output", async t => {
  const { options, ws, cli, file, plan } = fixture(t);
  for (const planId of [undefined, "PLAN-MISSING"]) {
    assert.throws(() => exportSealedScenarioToPlaywright({ ...options, planId }), PolicyError);
  }
  for (const url of ["https://other.example.test", "invalid-url"]) assert.equal((await cli("--base-url", url)).status, 11);
  const db = new DatabaseSync(join(ws, "state.sqlite"));
  t.after(() => db.close());
  const mutations: ((p: RunPlanContract) => void)[] = [
    p => { p.authorization.approved = false; }, p => { p.authorization.scope_mode = "readonly_session"; },
    p => { p.authorization.expires_at = "2000-01-01T00:00:00Z"; }, p => { p.cleanup_authorized = false; },
    ...plan.allowed_recipes.map(id => (p: RunPlanContract) => { p.allowed_recipes = p.allowed_recipes.filter(recipe => recipe !== id); }),
    p => { p.plan_id = "PLAN-DIFFERENT"; }, p => { p.scenario_ref.scenario_id += "x"; }, p => { p.scenario_ref.version++; },
    p => { p.scenario_ref.scenario_sha256 = "a".repeat(64); }, p => { p.map_ref.map_id += "x"; },
    p => { p.map_ref.version++; }, p => { p.map_ref.map_sha256 = "a".repeat(64); }
  ];
  const update = db.prepare("UPDATE run_plans SET json=? WHERE id=?");
  for (const mutate of mutations) {
    const candidate = structuredClone(plan);
    mutate(candidate);
    candidate.plan_sha256 = computeRunPlanDigest(candidate);
    update.run(JSON.stringify(candidate), plan.plan_id);
    assert.equal((await cli()).status, 11);
  }
  for (const invalid of [{ ...plan, plan_sha256: undefined }, { ...plan, plan_sha256: "b".repeat(64) }, {}, null]) {
    update.run(JSON.stringify(invalid), plan.plan_id);
    assert.equal((await cli()).status, 11);
  }
  assert.equal(existsSync(file), false);
});

test("write export requires repeatable scope and pins the normalized tenant base path", async t => {
  const { options, plan, cli, file } = fixture(t);
  plan.authorization.scope_mode = "per_run";
  plan.target.base_url = "https://example.test/tenant/a/";
  const save = () => {
    plan.plan_sha256 = computeRunPlanDigest(plan);
    options.ledger.saveRunPlan(plan);
  };
  save();
  const refused = await cli();
  assert.equal(refused.status, 11);
  assert.match(refused.output, /sandbox_fixed.*per_run.*green-proof run exec/);
  plan.authorization.scope_mode = "sandbox_fixed";
  save();
  for (const path of ["/", "/tenant/another", "/tenant/a/child"]) {
    assert.equal((await cli("--base-url", "https://example.test" + path)).status, 11);
  }
  assert.equal(existsSync(file), false);
  const spec = exportSealedScenarioToPlaywright({ ...options, baseUrl: "https://example.test/tenant/a" }).spec;
  assert.match(spec, /const APPROVED_BASE_PATH = "\/tenant\/a"/);
});

test("export verifies both SQLite digests for latest and exact versions", async t => {
  const { options, file, ws, cli, map, scenario } = fixture(t);
  const db = new DatabaseSync(join(ws, "state.sqlite"));
  t.after(() => db.close());
  for (const [table, digest] of [["sealed_scenarios", scenario.sealed!.scenario_sha256], ["control_maps", computeControlMapDigest(map)]]) {
    const set = db.prepare("UPDATE " + table + " SET digest=?");
    set.run("0".repeat(64));
    assert.equal((await cli()).status, 11);
    assert.throws(() => exportSealedScenarioToPlaywright({ ...options, scenarioVersion: 1, mapVersion: 1 }), /TAMPERED_SPEC/);
    set.run(digest!);
  }
  assert.equal(existsSync(file), false);
});

test("export timeout includes the sealed step budgets and allows a pure read-only export without approval", t => {
  const { options, revise } = fixture(t);
  revise(s => {
    s.coverage_mode = "ui";
    s.cleanup = { required: false };
    s.preconditions = [];
    s.sut_steps = [{ step_id: "S01", action: "navigate", must_use_ui: true, url_path: "/", timeout_ms: 55_000 }];
    s.assertions = [s.assertions[0]!];
  });
  const { spec } = exportSealedScenarioToPlaywright({ ...options, planId: undefined });
  assert.match(spec, /installOriginGuard\(page.context\(\), page, APPROVED_ORIGIN, \[\],/);
  const timeout = Number(/test\.setTimeout\((\d+)\)/.exec(spec)?.[1]);
  assert.ok(timeout >= 75_000);
});
