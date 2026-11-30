import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { computeRunPlanDigest, sealScenario } from "../../../src/contracts/validator.js";
import { executeApprovedPlan, reconcileRunWriteIntents } from "../../../src/runner/executor.js";
import { WorkspaceLedger } from "../../../src/storage/ledger.js";
import { PolicyError, type RunPlanContract } from "../../../src/types.js";
import { controlMap, runPlan, scenarioDraft, writeIntent } from "./fixtures.js";

function setup(t: TestContext) {
  const ws = mkdtempSync(join(tmpdir(), "green-proof-guards-"));
  const ledger = new WorkspaceLedger(ws);
  t.after(() => ledger.close());
  const draft = scenarioDraft();
  draft.preconditions = [{ recipe_id: "rule_builder.seed_draft_rule", params: {} }];
  const scenario = sealScenario(draft);
  const map = controlMap();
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
  assert.match((await f.execute("third")).stop_reason!, /already claimed/);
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
  assert.match((await f.execute("blocked")).stop_reason!, /Unreconciled/);
  const probeRecipeId = "rule_builder.probe_by_marker";
  const cleanupRecipeId = "rule_builder.cleanup_rule";
  const args = { ledger: f.ledger, runId: original.run_id, probeRecipeId, cleanupRecipeId };
  for (const id of [cleanupRecipeId, "rule_builder.seed_draft_rule"]) {
    await assert.rejects(reconcileRunWriteIntents({ ...args, probeRecipeId: id }), PolicyError);
  }
  await assert.rejects(reconcileRunWriteIntents({ ...args, customRecipes: {
    [probeRecipeId]: async () => ({ ok: true, data: { exists: "false" } })
  } }), /boolean exists/);
  assert.equal(f.ledger.listUnreconciledWriteIntents().length, 4);
  const cleaned: string[] = [];
  const run = () => reconcileRunWriteIntents({ ...args, customRecipes: {
    [probeRecipeId]: async (ctx, params) => {
      assert.equal(ctx.baseUrl, original.target_url);
      return { ok: true, data: { exists: params.ruleId !== "absent" } };
    },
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
