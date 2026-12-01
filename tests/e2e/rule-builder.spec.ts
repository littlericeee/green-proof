import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";
import {
  createAddConditionScenario,
  createRuleBuilderControlMap,
  createSandboxRunPlan
} from "../../examples/rule-builder/fixtures.js";
import { startRuleBuilderServer } from "../../examples/rule-builder/server.js";
import { runOfflineBenchmark } from "../../src/eval/benchmark-runner.js";
import { computeRunPlanDigest, sealScenario } from "../../src/contracts/validator.js";
import { runCli } from "../../src/cli.js";
import { canPromoteRepairProposal, validateAndApplyLocatorRepair } from "../../src/policy/verifier.js";
import { executeApprovedPlan, reconcileRunWriteIntents } from "../../src/runner/executor.js";
import { WorkspaceLedger } from "../../src/storage/ledger.js";
import { EXIT_CODES, type RepairProposalContract } from "../../src/types.js";

function makeTempWorkspace(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `green-proof-e2e-${prefix}-`));
}

test.describe("Green Proof · RuleForge Condition Tree E2E Proof", () => {
  test("distinct per-run markers cannot concurrently seed the same explicit rule", async ({ browser }) => {
    const ws = makeTempWorkspace("shared-rule"), srv = await startRuleBuilderServer({ variant: "v1_healthy", asyncDelayMs: 35 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const draft = createAddConditionScenario();
      delete draft.sealed;
      draft.preconditions[0]!.params.ruleId = "shared-fixture";
      const scenario = sealScenario(draft), map = createRuleBuilderControlMap({ buildId: srv.buildId });
      ledger.saveControlMap(map); ledger.saveSealedScenario(scenario);
      const plan = (name: string) => {
        const p = createSandboxRunPlan({ scenario, map, baseUrl: srv.url, buildId: srv.buildId, evidenceDir: "runs",
          planId: "PLAN-" + name.toUpperCase(), runMarker: "marker-" + name });
        p.authorization.scope_mode = "per_run"; p.plan_sha256 = computeRunPlanDigest(p); ledger.saveRunPlan(p);
        return p;
      };
      const first = plan("first"), second = plan("second");
      let release!: () => void;
      const hold = new Promise<void>(resolve => { release = resolve; });
      const owner = executeApprovedPlan({ ledger, plan: first, scenario, controlMap: map, runId: "first", browser,
        customRecipes: { "rule_builder.seed_draft_rule": async () => {
          const response = await fetch(srv.url + "/api/fixtures/seed", { method: "POST",
            body: JSON.stringify({ ruleId: "shared-fixture", runMarker: first.run_marker }) });
          const data = await response.json(); await hold; return { ok: response.ok, data };
        } } });
      try {
        await expect.poll(() => srv.getRule("shared-fixture")?.runMarker).toBe(first.run_marker);
        expect(await runCli(["run", "exec", "--workspace", ws, "--plan-id", second.plan_id, "--run-id", "second"], () => {})).toBe(11);
        expect(ledger.getRunRecord("second")).toBeUndefined();
        const conflict = await fetch(srv.url + "/api/fixtures/seed", { method: "POST",
          body: JSON.stringify({ ruleId: "shared-fixture", runMarker: second.run_marker }) });
        expect(conflict.status).toBe(409);
        expect(srv.getRule("shared-fixture")?.runMarker).toBe(first.run_marker);
      } finally { release(); expect((await owner).overall_verdict).toBe("PASS"); }
    } finally { ledger.close(); await srv.close(); }
  });
  test("condition leaves preserve literal text and expose the correct collapsed and expanded state", async ({ page }) => {
    const srv = await startRuleBuilderServer({ variant: "v1_healthy", asyncDelayMs: 5 });
    try {
      await page.goto(srv.url, { waitUntil: "domcontentloaded" });
      const row = page.locator("#condition-tree .tree-node[data-node-id='grp-region']");
      await expect(row.locator(".node-count")).toHaveText("1 item");
      await expect(page.locator("#condition-form")).toBeHidden();
      await row.getByTestId("add-cond-btn").click();
      await page.getByTestId("cond-value").fill("A <sample> & B");
      await page.getByTestId("save-condition-btn").click();
      await expect(page.getByTestId("save-toast")).toContainText("Condition saved");
      await page.reload({ waitUntil: "domcontentloaded" });
      await row.getByTestId("toggle-node").click();
      await expect(row.locator(".cond-leaf").last()).toContainText("A <sample> & B");
      await expect(row.locator(".node-count")).toHaveText("2 items");
      await expect(row.getByTestId("toggle-node").locator("svg")).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
    } finally { await srv.close(); }
  });

  test("v1_healthy: passes via real UI + same-flow backend readback + per-record cleanup (0 model calls)", async ({ browser }) => {
    const ws = makeTempWorkspace("healthy");
    const srv = await startRuleBuilderServer({ variant: "v1_healthy", asyncDelayMs: 15 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const scenario = createAddConditionScenario();
      const map = createRuleBuilderControlMap({ buildId: srv.buildId });
      ledger.saveSealedScenario(scenario);
      ledger.saveControlMap(map);
      const plan = createSandboxRunPlan({
        planId: "PLAN-E2E-HEALTHY",
        baseUrl: srv.url,
        buildId: srv.buildId,
        scenario,
        map,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-HEALTHY-01"
      });
      ledger.saveRunPlan(plan);

      const execute = (runId: string) => executeApprovedPlan({ ledger, plan, scenario, controlMap: map, runId, browser });
      const [rec, concurrent] = await Promise.all([execute("RUN-E2E-HEALTHY"), execute("RUN-E2E-CONCURRENT")]);
      const repeat = await execute("RUN-E2E-REPEAT");
      expect(new Set([rec.run_marker, concurrent.run_marker, repeat.run_marker]).size).toBe(3);
      for (const run of [rec, concurrent, repeat]) {
        expect(run.overall_verdict).toBe("PASS");
        expect(ledger.getRunSnapshot(run)?.effectiveMarker).toBe(run.run_marker);
        expect(run.write_intents[0]).toMatchObject({ step_id: "setup:rule_builder.seed_draft_rule",
          record_key: "rule-" + run.run_marker, run_marker: run.run_marker, cleanup_status: "cleaned" });
      }

      expect(rec.overall_verdict).toBe("PASS");
      expect(rec.release_gate_eligible).toBe(true);
      expect(rec.triage.category).toBe("none");
      expect(rec.model_calls_count).toBe(0);
      expect(rec.cleanup_result.status).toBe("PASS");
      expect(srv.getRule("rule-" + rec.run_marker)).toBeUndefined();
    } finally {
      ledger.close();
      await srv.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("v1_wrong_parent_bug: green UI toast + HTTP 200 still FAILS on wrong parentNodeId and forbids locator repair", async ({ browser }) => {
    const ws = makeTempWorkspace("wrong-parent");
    const srv = await startRuleBuilderServer({ variant: "v1_wrong_parent_bug", asyncDelayMs: 15 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const scenario = createAddConditionScenario();
      const map = createRuleBuilderControlMap({ buildId: srv.buildId });
      ledger.saveSealedScenario(scenario);
      ledger.saveControlMap(map);
      const plan = createSandboxRunPlan({
        planId: "PLAN-E2E-BUG",
        baseUrl: srv.url,
        buildId: srv.buildId,
        scenario,
        map,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-BUG-01"
      });
      ledger.saveRunPlan(plan);

      const rec = await executeApprovedPlan({
        ledger,
        plan,
        scenario,
        controlMap: map,
        runId: "RUN-E2E-BUG",
        browser
      });

      // UI toast actually passed, yet same-flow backend probe caught wrong parentNodeId!
      expect(rec.assertions.find((a) => a.assertion_id === "A01")?.status).toBe("PASS");
      expect(rec.assertions.find((a) => a.assertion_id === "A02")?.status).toBe("PASS");
      expect(rec.assertions.find((a) => a.assertion_id === "A03")?.status).toBe("FAIL");
      expect(rec.overall_verdict).toBe("FAIL");
      expect(rec.triage.category).toBe("product");
      expect(rec.release_gate_eligible).toBe(false);
      expect(ledger.listBugs().length).toBe(1);

      // Attempting to mask this product bug with a locator repair MUST be policy-blocked!
      const badProposal: RepairProposalContract = {
        contract_version: "1.0.0",
        proposal_id: "REP-BAD-MASK-BUG",
        source_run_id: rec.run_id,
        scenario_id: scenario.scenario_id,
        scenario_version: scenario.version,
        scenario_sha256: scenario.sealed!.scenario_sha256,
        map_id: map.map_id,
        base_map_version: map.version,
        target_control_id: "add_condition_btn",
        patch_kind: "locator_binding_replace",
        before_locator: { strategy: "testid", value: "add-cond-btn" },
        after_locator: { strategy: "scoped_css", value: ".rf-icon-btn" },
        rationale: "Attempting to mask product failure",
        same_node_proof: "Fake",
        approval: { status: "proposed" }
      };
      const guard = validateAndApplyLocatorRepair({
        scenario,
        controlMap: map,
        sourceRun: rec,
        proposal: badProposal
      });
      expect(guard.allowed).toBe(false);
      if (!guard.allowed) {
        expect(guard.exitCode).toBe(EXIT_CODES.POLICY_OR_TAMPER_BLOCKED);
      }
    } finally {
      ledger.close();
      await srv.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("v1_missing_correlation: missing same-flow conditionId refuses PASS and yields UNVERIFIED/INCOMPLETE", async ({ browser }) => {
    const ws = makeTempWorkspace("missing-corr");
    const srv = await startRuleBuilderServer({ variant: "v1_missing_correlation", asyncDelayMs: 15 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const scenario = createAddConditionScenario();
      const map = createRuleBuilderControlMap({ buildId: srv.buildId });
      ledger.saveSealedScenario(scenario);
      ledger.saveControlMap(map);
      const plan = createSandboxRunPlan({
        planId: "PLAN-E2E-NOCORR",
        baseUrl: srv.url,
        buildId: srv.buildId,
        scenario,
        map,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-NOCORR-01"
      });
      ledger.saveRunPlan(plan);

      const rec = await executeApprovedPlan({
        ledger,
        plan,
        scenario,
        controlMap: map,
        runId: "RUN-E2E-NOCORR",
        browser
      });

      expect(rec.assertions.find((a) => a.assertion_id === "A03")?.status).toBe("UNVERIFIED");
      expect(rec.overall_verdict).toBe("INCOMPLETE");
      expect(rec.release_gate_eligible).toBe(false);
    } finally {
      ledger.close();
      await srv.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("v1_legacy_icons: Set-of-Mark visual fallback clicks exact icon-only button, passes backend check, and logs Testability Debt", async ({ browser }) => {
    const ws = makeTempWorkspace("legacy-som");
    const srv = await startRuleBuilderServer({ variant: "v1_legacy_icons", asyncDelayMs: 15 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const scenario = createAddConditionScenario();
      const map = createRuleBuilderControlMap({ buildId: srv.buildId, enableSomFallbackOnAdd: true });
      ledger.saveSealedScenario(scenario);
      ledger.saveControlMap(map);
      const plan = createSandboxRunPlan({
        planId: "PLAN-E2E-SOM",
        baseUrl: srv.url,
        buildId: srv.buildId,
        scenario,
        map,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-SOM-01",
        browserController: "playwright_with_som"
      });
      ledger.saveRunPlan(plan);

      const rec = await executeApprovedPlan({
        ledger,
        plan,
        scenario,
        controlMap: map,
        runId: "RUN-E2E-SOM",
        browser
      });

      expect(rec.overall_verdict).toBe("PASS");
      expect(rec.release_gate_eligible).toBe(true);
      const s04 = rec.steps.find((s) => s.step_id === "S04");
      expect(s04?.grounding_mode).toBe("tier3_som_visual");
      expect(s04?.som_trace?.selected_node_id).toBe("grp-region");
      expect(fs.existsSync(s04!.som_trace!.annotated_image_path)).toBe(true);
      expect(rec.testability_debt.some((d) => d.reason === "som_visual_fallback_used" && d.control_id === "add_condition_btn")).toBe(true);

      // Adversarial check: wrong-node SoM selection MUST be rejected before clicking!
      const badRec = await executeApprovedPlan({
        ledger,
        plan,
        scenario,
        controlMap: map,
        runId: "RUN-E2E-SOM-WRONG-NODE",
        browser,
        somResolver: ({ candidates }) => {
          const wrong = candidates.find((c) => c.ancestor_node_id === "grp-tier" && c.icon_kind === "plus");
          return wrong ? { mark_id: wrong.mark_id, resolver_source: "adversarial_mock" } : null;
        }
      });
      expect(badRec.overall_verdict).not.toBe("PASS");
      expect(badRec.steps.find((s) => s.step_id === "S04")?.error).toContain("SOM_WRONG_NODE_REJECTED");
    } finally {
      ledger.close();
      await srv.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("crash_after_submit: records submit_outcome_unknown, blocks PASS, then reconciles via read-only probe and cleans up", async ({ browser }) => {
    const ws = makeTempWorkspace("crash");
    const srv = await startRuleBuilderServer({ variant: "v1_healthy", asyncDelayMs: 15 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const scenario = createAddConditionScenario();
      const map = createRuleBuilderControlMap({ buildId: srv.buildId });
      ledger.saveSealedScenario(scenario);
      ledger.saveControlMap(map);
      const plan = createSandboxRunPlan({
        planId: "PLAN-E2E-CRASH",
        baseUrl: srv.url,
        buildId: srv.buildId,
        scenario,
        map,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-CRASH-01"
      });
      ledger.saveRunPlan(plan);

      const rec = await executeApprovedPlan({
        ledger,
        plan,
        scenario,
        controlMap: map,
        runId: "RUN-E2E-CRASH",
        browser,
        simulateCrashAfterSubmit: true
      });

      expect(rec.overall_verdict).toBe("BLOCKED");
      expect(rec.release_gate_eligible).toBe(false);
      expect(ledger.listUnreconciledWriteIntents().map(i => i.status)).toEqual(["committed_pending_cleanup", "submit_outcome_unknown"]);

      const recon = await reconcileRunWriteIntents({
        ledger,
        runId: rec.run_id,
        probeRecipeId: "rule_builder.probe_by_marker",
        cleanupRecipeId: "rule_builder.cleanup_rule"
      });

      expect(recon.reconciled[0]?.status).toBe("reconciled_cleaned");
      expect(recon.cleanup_executed).toBe(true);
      expect(recon.cleanup_ok).toBe(true);
      expect(ledger.listUnreconciledWriteIntents().length).toBe(0);
      expect(srv.getRule("rule-" + rec.run_marker)).toBeUndefined();
    } finally {
      ledger.close();
      await srv.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("v2_ui_drift + v2_drift_and_bug: locator RepairProposal passes benign drift AND still catches real bug", async ({ browser }) => {
    const ws = makeTempWorkspace("repair");
    const srvDrift = await startRuleBuilderServer({ variant: "v2_ui_drift", asyncDelayMs: 15 });
    const srvBoth = await startRuleBuilderServer({ variant: "v2_drift_and_bug", asyncDelayMs: 15 });
    const ledger = new WorkspaceLedger(ws);
    try {
      const scenario = createAddConditionScenario();
      const mapV1 = createRuleBuilderControlMap({ buildId: srvDrift.buildId, enableSomFallbackOnAdd: false });
      ledger.saveSealedScenario(scenario);
      ledger.saveControlMap(mapV1);

      const planBefore = createSandboxRunPlan({
        planId: "PLAN-DRIFT-BEFORE",
        baseUrl: srvDrift.url,
        buildId: srvDrift.buildId,
        scenario,
        map: mapV1,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-DRIFT-01",
        browserController: "playwright"
      });
      ledger.saveRunPlan(planBefore);
      const beforeRun = await executeApprovedPlan({
        ledger,
        plan: planBefore,
        scenario,
        controlMap: mapV1,
        runId: "RUN-DRIFT-BEFORE",
        browser
      });
      expect(beforeRun.triage.category).toBe("automation");

      const proposal: RepairProposalContract = {
        contract_version: "1.0.0",
        proposal_id: "REP-E2E-DRIFT-01",
        source_run_id: beforeRun.run_id,
        scenario_id: scenario.scenario_id,
        scenario_version: scenario.version,
        scenario_sha256: scenario.sealed!.scenario_sha256,
        map_id: mapV1.map_id,
        base_map_version: mapV1.version,
        target_control_id: "add_condition_btn",
        patch_kind: "locator_binding_replace",
        before_locator: { strategy: "testid", value: "add-cond-btn" },
        after_locator: { strategy: "testid", value: "tree-action-add-rule-node" },
        rationale: "v2 renamed add-cond-btn to tree-action-add-rule-node inside same node row",
        same_node_proof: "Scoped strictly under [data-node-id='grp-region']",
        approval: { status: "approved", reviewer: "qa-lead", reviewed_at: new Date().toISOString() }
      };

      const applied = validateAndApplyLocatorRepair({
        scenario,
        controlMap: mapV1,
        sourceRun: beforeRun,
        proposal
      });
      expect(applied.allowed).toBe(true);
      if (!applied.allowed) return;
      ledger.saveRepairProposal({ ...proposal, approval: { status: "proposed" } });
      expect(ledger.getControlMap(mapV1.map_id, 2)).toBeUndefined();

      // Positive verification on benign drift -> PASS
      const planPos = createSandboxRunPlan({
        planId: "PLAN-DRIFT-POS",
        baseUrl: srvDrift.url,
        buildId: srvDrift.buildId,
        scenario,
        map: applied.controlMap,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-DRIFT-POS",
        browserController: "playwright"
      });
      ledger.saveRunPlan(planPos);
      const posRun = await executeApprovedPlan({
        ledger,
        plan: planPos,
        scenario,
        controlMap: applied.controlMap,
        runId: "RUN-DRIFT-POS",
        proposalId: proposal.proposal_id,
        browser
      });
      expect(posRun.overall_verdict).toBe("PASS");

      // Negative verification on drift + real wrong-parent bug -> MUST STILL FAIL!
      const planNeg = createSandboxRunPlan({
        planId: "PLAN-DRIFT-NEG",
        baseUrl: srvBoth.url,
        buildId: srvBoth.buildId,
        scenario,
        map: applied.controlMap,
        evidenceDir: path.join(ws, "runs"),
        runMarker: "E2E-DRIFT-NEG",
        browserController: "playwright"
      });
      ledger.saveRunPlan(planNeg);
      const negRun = await executeApprovedPlan({
        ledger,
        plan: planNeg,
        scenario,
        controlMap: applied.controlMap,
        runId: "RUN-DRIFT-NEG",
        proposalId: proposal.proposal_id,
        browser
      });
      expect(negRun.overall_verdict).toBe("FAIL");
      expect(negRun.triage.category).toBe("product");

      const promoGate = canPromoteRepairProposal({
        ...proposal,
        verification: {
          benign_drift_pass: posRun.overall_verdict === "PASS",
          drift_plus_bug_fail: negRun.overall_verdict === "FAIL",
          evidence_runs: [posRun.run_id, negRun.run_id]
        }
      });
      expect(promoGate.allowed).toBe(true);
      ledger.transitionRepair(proposal.proposal_id, { kind: "verify", positive: posRun.run_id, negative: negRun.run_id });
      ledger.transitionRepair(proposal.proposal_id, { kind: "approve", reviewer: "fixture-reviewer" });
      ledger.transitionRepair(proposal.proposal_id, { kind: "promote" });
      expect(ledger.getControlMap(mapV1.map_id, 2)).toEqual(applied.controlMap);
    } finally {
      ledger.close();
      await srvDrift.close();
      await srvBoth.close();
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  test("offline eval benchmark: achieves 0 false passes, 100% tamper rejection, and generates offline HTML report", async () => {
    test.setTimeout(180_000);
    const ws = makeTempWorkspace("eval");
    try {
      const res = await runOfflineBenchmark({ workspaceDir: ws, headless: true });
      expect(res.report.release_gate.passed).toBe(true);
      expect(res.report.splits.holdout.false_pass_count).toBe(0);
      expect(res.report.splits.holdout.tamper_rejection_rate).toBe(1);
      expect(res.report.splits.holdout.healthy_pass_rate).toBe(1);
      expect(res.report.splits.holdout.repair_drift_recovery_rate).toBe(1);
      expect(res.report.splits.holdout.repair_drift_plus_bug_catch_rate).toBe(1);
      expect(res.report.splits.holdout.deterministic_model_calls_avg).toBe(0);
      expect(res.report.splits.holdout.som_model_calls_avg).toBe(0);

      expect(fs.existsSync(res.report_html_path)).toBe(true);
      const html = fs.readFileSync(res.report_html_path, "utf8");
      expect(html).toContain("GREEN PROOF");
      expect(html).toContain("data:image/png;base64,");
      expect(html).toContain("Same-Flow ID");
      expect(res.report.release_gate.checks.filter(check => check.name.startsWith("crash_recovery_")))
        .toHaveLength(2);
      const dev = res.runs.find(run => run.run_id.endsWith("-dev-healthy"))!;
      const holdout = res.runs.find(run => run.run_id.endsWith("-holdout-healthy"))!;
      expect(holdout.scenario_sha256).not.toBe(dev.scenario_sha256);
      expect(holdout.map_sha256).not.toBe(dev.map_sha256);
      expect(holdout.assertions.find(a => a.channel === "backend")?.actual).toMatchObject({
        parentNodeId: "grp-tier", field: "region", operator: "IN", value: "APAC-EU"
      });
      const firstArtifact = path.join(ws, "runs", dev.run_id, "run.json");
      const firstBytes = fs.readFileSync(firstArtifact);
      const repeat = await runOfflineBenchmark({ workspaceDir: ws, headless: true });
      expect(repeat.report.release_gate.passed).toBe(true);
      expect(new Set([...res.runs, ...repeat.runs].map(run => run.run_id)).size).toBe(res.runs.length * 2);
      expect(fs.readFileSync(firstArtifact).equals(firstBytes)).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
