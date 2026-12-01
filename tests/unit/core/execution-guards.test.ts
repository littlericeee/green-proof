import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { computeRunPlanDigest, sealScenario } from "../../../src/contracts/validator.js";
import { executeApprovedPlan, reconcileRunWriteIntents } from "../../../src/runner/executor.js";
import { runCli } from "../../../src/cli.js";
import { saveAuthProfileData } from "../../../src/auth/store.js";
import { WorkspaceLedger } from "../../../src/storage/ledger.js";
import { PolicyError, type RunPlanContract } from "../../../src/types.js";
import { controlMap, runPlan, runRecord, scenarioDraft, writeIntent } from "./fixtures.js";

function setup(t: TestContext) {
  const ws = mkdtempSync(join(tmpdir(), "green-proof-guards-"));
  const ledger = new WorkspaceLedger(ws);
  t.after(() => ledger.close());
  const draft = scenarioDraft();
  draft.cleanup.recipe_id = "rule_builder.cleanup_rule";
  draft.preconditions = [{ recipe_id: "rule_builder.seed_draft_rule", params: {} }];
  const scenario = sealScenario(draft);
  const map = controlMap();
  ledger.saveControlMap(map);
  const plan = runPlan(scenario, map);
  plan.authorization = { approved: true, approver: "reviewer", scope_mode: "per_run" };
  plan.allowed_recipes = ["rule_builder.seed_draft_rule", "rule_builder.probe_by_marker", "rule_builder.cleanup_rule"];
  plan.evidence_dir = "evidence";
  function save(p: RunPlanContract = plan) {
    p.plan_sha256 = computeRunPlanDigest(p);
    ledger.saveRunPlan(p);
  }
  save();
  let seeds = 0;
  const execute = (id: string, candidate = scenario) => executeApprovedPlan({ ledger, plan, controlMap: map,
    runId: id, scenario: candidate, customRecipes: { "rule_builder.seed_draft_rule": async () => {
      seeds++;
      assert.equal(ledger.getRunRecord(id)?.phase, "executing");
      return { ok: false, error: "fixture stops before browser startup" };
    } } });
  return { ws, ledger, plan, save, scenario, execute, seeds: () => seeds };
}

for (const table of ["sealed_scenarios", "control_maps"]) {
  test("exec checks the independent " + table + " digest before setup or plan claim", async t => {
    const f = setup(t);
    f.ledger.saveSealedScenario(f.scenario);
    const db = new DatabaseSync(join(f.ws, "state.sqlite"));
    t.after(() => db.close());
    db.prepare(`UPDATE ${table} SET digest = ?`).run("0".repeat(64));
    if (table === "sealed_scenarios") {
      assert.equal(await runCli(["spec", "verify-seal", "--workspace", f.ws,
        join(f.ws, "specs", f.scenario.scenario_id + "-v1.spec.json")], () => {}), 11);
    }
    await assert.rejects(f.execute("tampered"), PolicyError);
    assert.equal(await runCli(["run", "exec", "--workspace", f.ws, "--plan-id", f.plan.plan_id], () => {}), 11);
    assert.equal(f.seeds(), 0);
    assert.equal(f.ledger.listRuns().length, 0);
    assert.equal(db.prepare("SELECT run_id FROM claimed_plans").get(), undefined);
  });
}

test("in-process sandbox admission is loopback only and active fixed-marker owners are exclusive", async t => {
  const f = setup(t);
  f.ledger.saveSealedScenario(f.scenario);
  const map = controlMap();
  const plan = structuredClone(f.plan);
  plan.plan_id = "PLAN-UNSTORED";
  plan.mode = "sandbox";
  plan.authorization.scope_mode = "sandbox_fixed";
  const begin = (id: string) => {
    plan.plan_sha256 = computeRunPlanDigest(plan);
    return f.ledger.beginRun({ ...runRecord(f.scenario, map, id), plan_id: plan.plan_id,
      plan_sha256: plan.plan_sha256, phase: "executing", overall_verdict: "INCOMPLETE", release_gate_eligible: false }, plan);
  };
  for (const host of ["example.test", "localhost.example.test", "127.0.0.2"]) {
    plan.target.base_url = "http://" + host;
    assert.throws(() => begin("outside"), PolicyError);
    const result = await executeApprovedPlan({ ledger: f.ledger, scenario: f.scenario, plan, controlMap: map, runId: "outside" });
    assert.match(result.stop_reason!, /ledger authorization/);
  }
  for (const [i, host] of ["localhost", "127.0.0.1", "[::1]"].entries()) {
    plan.target.base_url = "http://" + host;
    begin("local" + i);
    f.ledger.releaseRun("local" + i);
  }
  plan.authorization.scope_mode = "per_run";
  f.save(plan);
  begin("first");
  plan.plan_id = "PLAN-SECOND";
  f.save(plan);
  assert.throws(() => begin("second"), /Active run/);
  f.ledger.releaseRun("first");
  begin("second");
  f.ledger.releaseRun("second");
});

for (const mode of ["external_storage_state", "account_alias"] as const) {
  test(mode + " provenance blocks anonymous reconciliation before probing", async t => {
    const f = setup(t);
    f.plan.authorization.scope_mode = "sandbox_fixed";
    f.save();
    f.ledger.saveSealedScenario(f.scenario);
    const state = { cookies: [{ name: "member", value: "synthetic", domain: "example.test", path: "/" }], origins: [] };
    saveAuthProfileData(f.ledger, f.plan.account_alias, state);
    const auth = mode === "external_storage_state" ? { storageState: state } : { authAlias: f.plan.account_alias };
    const runId = "recovery";
    await executeApprovedPlan({ ledger: f.ledger, scenario: f.scenario, controlMap: controlMap(), plan: f.plan,
      runId, ...auth, customRecipes: { "rule_builder.seed_draft_rule": async () => ({ ok: false }) } });
    assert.equal(f.ledger.getWriteIntents(runId)[0]?.step_id, "setup:rule_builder.seed_draft_rule");
    let probes = 0;
    const probeRecipeId = "rule_builder.probe_by_marker";
    const args = { ledger: f.ledger, runId, probeRecipeId, customRecipes: {
      [probeRecipeId]: Object.assign(async () => { probes++; return { ok: true, data: { exists: false } }; }, { supportsMarkerLookup: true })
    } };
    await assert.rejects(reconcileRunWriteIntents(args), /Authenticated run requires matching auth credentials/);
    if (mode === "account_alias") {
      await assert.rejects(reconcileRunWriteIntents({ ...args, storageState: state }), PolicyError);
      await assert.rejects(reconcileRunWriteIntents({ ...args, ...auth, storageState: { cookies: [], origins: [] } }), PolicyError);
    }
    if (mode === "external_storage_state") await assert.rejects(reconcileRunWriteIntents({ ...args, storageState: { ...state, cookies: [{ ...state.cookies[0]!, value: "other" }] } }), PolicyError);
    assert.equal(probes, 0);
    assert.equal(f.ledger.getWriteIntents(runId)[0]?.status, "pending");
    const unsupported = await reconcileRunWriteIntents({ ...args, ...auth, customRecipes: {
      [probeRecipeId]: async () => { throw new Error("key-only probe must not be called"); }
    } });
    assert.equal(unsupported.cleanup_ok, false);
    assert.equal(unsupported.reconciled[0]?.status, "submit_outcome_unknown");
    assert.equal((await reconcileRunWriteIntents({ ...args, ...auth })).reconciled[0]?.status, "reconciled_absent");
  });
}

test("unsealed, absent, changed, expired and read-only executions have zero setup and evidence side effects", async t => {
  const f = setup(t);
  const check = async (reason: RegExp, candidate = f.scenario) => {
    const result = await f.execute("guard", candidate);
    assert.equal(result.overall_verdict, "BLOCKED");
    assert.match(result.stop_reason!, reason);
    assert.equal(f.seeds(), 0);
    assert.equal(f.ledger.listRuns().length, 0);
    assert.equal(existsSync(join(f.ws, "evidence")), false);
  };
  await check(/baseline/);
  f.ledger.saveSealedScenario(f.scenario);
  await check(/baseline/, { ...f.scenario, sealed: undefined });
  await check(/TAMPERED_SPEC/, { ...f.scenario, title: "Changed after seal" });
  f.plan.authorization.expires_at = "2000-01-01T00:00:00Z";
  f.save();
  await check(/expired/);
  delete f.plan.authorization.expires_at;
  f.plan.authorization.scope_mode = "readonly_session";
  f.save();
  await check(/Read-only/);
});

test("admission rejects unsafe IDs, existing evidence and symlink escapes before claiming a per-run plan", async t => {
  const f = setup(t);
  f.ledger.saveSealedScenario(f.scenario);
  const outside = mkdtempSync(join(tmpdir(), "green-proof-external-"));
  symlinkSync(outside, join(f.ws, "link"));
  for (const dir of [outside, "link/missing", "..", "."]) {
    f.plan.evidence_dir = dir;
    f.save();
    assert.equal((await f.execute("guard")).overall_verdict, "BLOCKED");
    assert.equal(existsSync(join(outside, "guard")), false);
    assert.equal(existsSync(join(outside, "missing")), false);
  }
  f.plan.evidence_dir = "evidence";
  f.save();
  for (const id of ["../bad", "a/b", "a\\b", "a..b", "a\0b"]) {
    assert.equal((await f.execute(id)).overall_verdict, "BLOCKED");
  }
  mkdirSync(join(f.ws, "evidence", "occupied"), { recursive: true });
  assert.match((await f.execute("occupied")).stop_reason!, /already exists/);
  assert.equal(f.seeds(), 0);
  await Promise.all([f.execute("original"), f.execute("second")]);
  assert.equal(f.seeds(), 1);
  assert.equal(f.ledger.listRuns().length, 1);
  const original = f.ledger.getRunRecord("original")!;
  assert.match((await f.execute("original")).stop_reason!, /already exists/);
  assert.deepEqual(f.ledger.getRunRecord("original"), original);
  assert.match((await f.execute("third")).stop_reason!, /already claimed|Unreconciled/);
});

test("exec and reconcile reject mismatched accounts and arbitrary per-run state before reading profiles or running recipes", async t => {
  const f = setup(t);
  f.ledger.saveSealedScenario(f.scenario);
  const options = { ledger: f.ledger, plan: f.plan, controlMap: controlMap(), scenario: f.scenario, runId: "guard" };
  const cli = (args: string[]) => runCli(["run", ...args, "--workspace", f.ws], () => {});
  saveAuthProfileData(f.ledger, f.plan.account_alias, { cookies: [], origins: [] });
  await assert.rejects(executeApprovedPlan({ ...options, authAlias: f.plan.account_alias, storageState: {
    cookies: [{ name: "member", value: "other", domain: "example.test", path: "/" }], origins: []
  } }), PolicyError);
  for (const auth of [{ authAlias: "other" }, { storageStatePath: "absent.json" }]) {
    await assert.rejects(executeApprovedPlan({ ...options, ...auth }), PolicyError);
  }
  for (const selector of [["--auth-alias", "other"], ["--storage-state", "absent.json"]]) {
    assert.equal(await cli(["exec", "--plan-id", f.plan.plan_id, ...selector]), 11);
  }
  assert.equal(f.ledger.listRuns().length, 0);
  await f.execute("original");
  f.plan.account_alias = "other";
  f.plan.authorization.scope_mode = "sandbox_fixed";
  f.save();
  for (const selector of [["--auth-alias", "other"], ["--storage-state", "absent.json"]]) {
    assert.equal(await cli(["reconcile", "--run-id", "original", "--probe-recipe", "rule_builder.probe_by_marker", ...selector]), 11);
  }
  assert.equal(await cli(["reconcile", "--run-id", "original", "--probe-recipe", "rule_builder.probe_by_marker",
    "--auth-alias", "other", "--use-account-auth"]), 2);
});

test("reconciliation uses the admitted snapshot, strict booleans, per-key cleanup and durable retry progress", async t => {
  const f = setup(t);
  f.ledger.saveSealedScenario(f.scenario);
  await f.execute("recovery");
  const original = f.ledger.getRunRecord("recovery")!;
  f.plan.target.base_url = "https://changed.example.test";
  f.save();
  for (const key of ["absent", "one", "two", "two-copy"]) {
    f.ledger.recordWriteIntent("recovery", { ...writeIntent(), intent_id: key, record_key: key.replace("-copy", "") });
  }
  assert.match(readFileSync(join(f.ws, "workspace-summary.md"), "utf8"), /Reconciliation required/);
  assert.match((await f.execute("blocked")).stop_reason!, /Unreconciled|already claimed/);
  const probeRecipeId = "rule_builder.probe_by_marker";
  const cleanupRecipeId = "rule_builder.cleanup_rule";
  const args = { ledger: f.ledger, runId: original.run_id, probeRecipeId, cleanupRecipeId };
  for (const id of [cleanupRecipeId, "rule_builder.seed_draft_rule"]) {
    await assert.rejects(reconcileRunWriteIntents({ ...args, probeRecipeId: id }), PolicyError);
  }
  await assert.rejects(reconcileRunWriteIntents({ ...args, customRecipes: {
    [probeRecipeId]: async () => ({ ok: true, data: { exists: "false" } })
  } }), /boolean exists/);
  assert.equal(f.ledger.listUnreconciledWriteIntents().length, 5);
  const cleaned: string[] = [];
  const run = () => reconcileRunWriteIntents({ ...args, customRecipes: {
    [probeRecipeId]: Object.assign(async (ctx: import("../../../src/runner/recipes.js").RecipeContext, params: Record<string, unknown>) => {
      assert.equal(ctx.baseUrl, original.target_url);
      return { ok: true, data: { exists: Boolean(params.ruleId) && params.ruleId !== "absent" } };
    }, { supportsMarkerLookup: true }),
    [cleanupRecipeId]: async (_ctx, params) => {
      const key = String(params.ruleId);
      cleaned.push(key);
      return { ok: key !== "two" || cleaned.length > 2 };
    }
  } });
  assert.equal((await run()).cleanup_ok, false);
  assert.deepEqual(cleaned, ["one", "two"]);
  assert.equal((await run()).cleanup_ok, true);
  assert.deepEqual(cleaned, ["one", "two", "two"]);
  assert.equal((await run()).cleanup_executed, false);
  assert.equal(f.ledger.getWriteIntents("recovery").filter(i => i.cleanup_status === "cleaned").length, 3);
  assert.doesNotMatch(readFileSync(join(f.ws, "workspace-summary.md"), "utf8"), /Reconciliation required/);
  assert.throws(() => f.ledger.saveRunRecord({ ...original, plan_sha256: "a".repeat(64) }), /overwrite/);
  f.ledger.saveRunRecord({ ...original, run_id: "legacy" });
  await assert.rejects(reconcileRunWriteIntents({ ...args, runId: "legacy" }), /snapshot/);
});
