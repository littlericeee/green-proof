import { randomUUID } from "node:crypto";
import path from "node:path";
import { chromium } from "@playwright/test";
import {
  createAddConditionScenario,
  createRuleBuilderControlMap,
  createSandboxRunPlan,
  RULE_BUILDER_IMPACT_MAP
} from "../../examples/rule-builder/fixtures.js";
import { startRuleBuilderServer, type SandboxVariant } from "../../examples/rule-builder/server.js";
import { validateContract } from "../contracts/validator.js";
import {
  evaluateRunVerdict,
  validateAndApplyLocatorRepair
} from "../policy/verifier.js";
import { generateReportBundle } from "../report/generator.js";
import { executeApprovedPlan, reconcileRunWriteIntents } from "../runner/executor.js";
import { runRegisteredRecipe } from "../runner/recipes.js";
import { selectScenariosForChanges } from "../select/diff-selector.js";
import { atomicWriteJson, atomicWriteText, WorkspaceLedger } from "../storage/ledger.js";
import type {
  EvalBenchmarkReport,
  EvalDiffSample,
  EvalRepairSample,
  EvalRunSample,
  EvalSplit,
  EvalTamperSample,
  RepairProposalContract,
  RunRecordContract
} from "../types.js";
import { computeEvalBenchmark, renderEvalMarkdown } from "./scorer.js";

export interface RunOfflineEvalResult {
  report: EvalBenchmarkReport;
  markdown: string;
  runs: RunRecordContract[];
  report_html_path: string;
  eval_json_path: string;
  eval_md_path: string;
}

/**
 * Runs the full offline RuleForge Condition Tree evaluation benchmark across dev & holdout splits
 * using real headless Chromium + Playwright. Zero external network calls.
 */
export async function runOfflineBenchmark(options: {
  workspaceDir: string;
  headless?: boolean;
}): Promise<RunOfflineEvalResult> {
  const ledger = new WorkspaceLedger(options.workspaceDir);
  const headless = options.headless ?? true;
  try {
    return await runBenchmark(ledger, headless);
  } finally {
    ledger.close();
  }
}

async function runBenchmark(ledger: WorkspaceLedger, headless: boolean): Promise<RunOfflineEvalResult> {
  const batchId = randomUUID().slice(0, 12);
  const fixture = (split: EvalSplit) => {
    const scenario = createAddConditionScenario(undefined, split);
    const standardMapV1 = createRuleBuilderControlMap({ split });
    const strictNoSomMapV1 = createRuleBuilderControlMap({ split, enableSomFallbackOnAdd: false });
    strictNoSomMapV1.map_id += "-strict";
    ledger.saveSealedScenario(scenario);
    ledger.saveControlMap(standardMapV1);
    ledger.saveControlMap(strictNoSomMapV1);
    return { scenario, standardMapV1, strictNoSomMapV1 };
  };
  const fixtures = { dev: fixture("dev"), holdout: fixture("holdout") };

  const runSamples: EvalRunSample[] = [];
  const tamperSamples: EvalTamperSample[] = [];
  const repairSamples: EvalRepairSample[] = [];
  const diffSamples: EvalDiffSample[] = [];
  const allRuns: RunRecordContract[] = [];

  const browser = await chromium.launch({ headless });
  try {
    const runVariantCase = async (params: {
      sampleId: string;
      split: EvalSplit;
      variant: SandboxVariant;
      groundTruth: EvalRunSample["ground_truth"];
      controlKind: EvalRunSample["control_kind"];
      map: ReturnType<typeof createRuleBuilderControlMap>;
      browserController?: "playwright" | "playwright_with_som";
      simulateCrashAfterSubmit?: boolean;
      proposalId?: string;
      somCustomWrongNode?: boolean;
    }): Promise<{ run: RunRecordContract }> => {
      const { scenario } = fixtures[params.split];
      const node = params.split === "dev" ? "grp-region" : "grp-tier";
      const srv = await startRuleBuilderServer({ variant: params.variant, asyncDelayMs: 15 });
      try {
        const marker = `EVAL-${batchId}-${params.sampleId.replace(/[^A-Za-z0-9]/g, "")}`;
        const plan = createSandboxRunPlan({
          planId: `PLAN-${params.sampleId.toUpperCase().replace(/[^A-Z0-9_-]/g, "_")}`,
          baseUrl: srv.url,
          buildId: srv.buildId,
          scenario,
          map: params.map,
          evidenceDir: "runs",
          runMarker: marker,
          browserController: params.browserController ?? "playwright_with_som"
        });
        ledger.saveRunPlan(plan);

        const t0 = Date.now();
        const run = await executeApprovedPlan({
          ledger,
          plan,
          scenario,
          controlMap: params.map,
          proposalId: params.proposalId,
          runId: `RUN-${batchId}-${params.sampleId}`,
          headless,
          browser,
          simulateCrashAfterSubmit: params.simulateCrashAfterSubmit,
          ...(params.somCustomWrongNode
            ? {
                somResolver: ({ candidates }) => {
                  const wrong = candidates.find(c => c.ancestor_node_id && c.ancestor_node_id !== node && c.icon_kind === "plus");
                  return wrong ? { mark_id: wrong.mark_id, resolver_source: "adversarial_wrong_node_mock" } : null;
                }
              }
            : {})
        });
        const durationMs = Date.now() - t0;
        allRuns.push(run);

        const usedSomStep = run.steps.find((s) => s.grounding_mode === "tier3_som_visual");
        const somWrongRejected = run.steps.some((s) => s.error?.includes("SOM_WRONG_NODE_REJECTED"));
        const sample: EvalRunSample = {
          sample_id: params.sampleId,
          split: params.split,
          variant: params.simulateCrashAfterSubmit ? "crash_after_submit" : params.variant,
          ground_truth: params.groundTruth,
          control_kind: params.controlKind,
          run,
          duration_ms: durationMs,
          model_calls: run.model_calls_count ?? 0,
          ...(params.variant === "v1_legacy_icons"
            ? {
                som_correct_target: Boolean(usedSomStep && usedSomStep.som_trace?.selected_node_id === node),
                som_misclick: Boolean(usedSomStep && usedSomStep.som_trace?.selected_node_id !== node),
                som_rejected: somWrongRejected
              }
            : {})
        };
        if (params.simulateCrashAfterSubmit) {
          const evidence = { reconciled_exists: false, cleanup_ok: false, confirmed_absent: false };
          sample.reconciliation = evidence;
          try {
            const result = await reconcileRunWriteIntents({ ledger, runId: run.run_id,
              probeRecipeId: "rule_builder.probe_by_marker", cleanupRecipeId: "rule_builder.cleanup_rule" });
            const interrupted = run.write_intents.filter(intent => intent.status === "submit_outcome_unknown" &&
              scenario.sut_steps.some(step => step.is_write_action && step.step_id === intent.step_id));
            evidence.reconciled_exists = interrupted.length > 0 && interrupted.every(intent =>
              result.reconciled.some(outcome => outcome.intent_id === intent.intent_id && outcome.status === "reconciled_cleaned"));
            evidence.cleanup_ok = result.cleanup_ok && result.cleanup_executed;
            const keys = new Set(result.reconciled.map(i => i.record_key));
            const checks = await Promise.all([...keys].map(ruleId => runRegisteredRecipe("rule_builder.probe_by_marker",
              { baseUrl: srv.url, plan, runMarker: run.run_marker!, vars: {} }, { ruleId })));
            evidence.confirmed_absent = keys.size > 0 && checks.every(check => check.ok && check.data?.exists === false);
          } catch {
            // The release gate reports which recovery evidence is missing.
          }
        }
        runSamples.push(sample);
        return { run };
      } finally {
        await srv.close();
      }
    };

    for (const split of ["dev", "holdout"] as const) {
      const { scenario, standardMapV1, strictNoSomMapV1 } = fixtures[split];
      // 1. Healthy baseline (deterministic Tier-1 = 0 model calls)
      const h = await runVariantCase({
        sampleId: `${split}-healthy`,
        split,
        variant: "v1_healthy",
        groundTruth: "should_pass",
        controlKind: "standard",
        map: standardMapV1
      });

      // 2. Legacy icon-only buttons (Tier-3 Set-of-Mark visual fallback + Testability Debt)
      await runVariantCase({
        sampleId: `${split}-legacy-som`,
        split,
        variant: "v1_legacy_icons",
        groundTruth: "should_pass",
        controlKind: "legacy_icon_only",
        map: standardMapV1
      });

      // 3. Legacy icon-only adversarial wrong-node selection (must be REJECTED!)
      await runVariantCase({
        sampleId: `${split}-legacy-wrong-node-reject`,
        split,
        variant: "v1_legacy_icons",
        groundTruth: "should_not_pass_unverified",
        controlKind: "legacy_icon_only",
        map: standardMapV1,
        somCustomWrongNode: true
      });

      // 4. Silent Wrong-Parent Persistence Bug (UI green toast + HTTP 200 -> MUST FAIL!)
      const bugCase = await runVariantCase({
        sampleId: `${split}-wrong-parent-bug`,
        split,
        variant: "v1_wrong_parent_bug",
        groundTruth: "should_fail_bug",
        controlKind: "standard",
        map: standardMapV1
      });

      // 5. Missing Same-Flow Correlation ID -> MUST NOT PASS (INCOMPLETE / UNVERIFIED!)
      await runVariantCase({
        sampleId: `${split}-missing-correlation`,
        split,
        variant: "v1_missing_correlation",
        groundTruth: "should_not_pass_unverified",
        controlKind: "standard",
        map: standardMapV1
      });

      // 6. Crash after submit -> unreconciled write intent blocks PASS, then reconcile proves existence & cleans up
      await runVariantCase({
        sampleId: `${split}-crash-after-submit`,
        split,
        variant: "v1_healthy",
        groundTruth: "should_reconcile",
        controlKind: "standard",
        map: standardMapV1,
        simulateCrashAfterSubmit: true
      });

      // 7. V2 Benign UI Drift + Positive/Negative RepairProposal verification
      const driftFail = await runVariantCase({
        sampleId: `${split}-v2-drift-before-repair`,
        split,
        variant: "v2_ui_drift",
        groundTruth: "should_not_pass_unverified",
        controlKind: "reordered_tree",
        map: strictNoSomMapV1,
        browserController: "playwright"
      });

      const tRepairStart = Date.now();
      const proposal: RepairProposalContract = {
        contract_version: "1.0.0",
        proposal_id: `REP-${split.toUpperCase()}-${batchId.toUpperCase()}`,
        source_run_id: driftFail.run.run_id,
        scenario_id: scenario.scenario_id,
        scenario_version: scenario.version,
        scenario_sha256: scenario.sealed!.scenario_sha256,
        map_id: strictNoSomMapV1.map_id,
        base_map_version: strictNoSomMapV1.version,
        target_control_id: "add_condition_btn",
        patch_kind: "locator_binding_replace",
        before_locator: strictNoSomMapV1.controls.find(c => c.control_id === "add_condition_btn")!.locator,
        after_locator: split === "dev" ? { strategy: "testid", value: "tree-action-add-rule-node" } :
          { strategy: "role", role: "button", name: "Attach condition under Tier Rules", exact: true },
        rationale: "The add button binding changed in the drift build",
        same_node_proof: `Both bindings resolve inside the ${split === "dev" ? "grp-region" : "grp-tier"} row`,
        approval: { status: "proposed" }
      };

      const repairApply = validateAndApplyLocatorRepair({
        scenario,
        controlMap: strictNoSomMapV1,
        sourceRun: driftFail.run,
        proposal
      });

      let benignRecovered = false;
      let driftPlusBugStillFailed = false;
      if (repairApply.allowed) {
        const patchedMap = repairApply.controlMap;
        ledger.saveRepairProposal(proposal);

        // Positive verification: patched map on v2_ui_drift -> MUST PASS
        const pos = await runVariantCase({
          sampleId: `${split}-v2-drift-after-repair`,
          split,
          variant: "v2_ui_drift",
          groundTruth: "should_pass",
          controlKind: "reordered_tree",
          map: patchedMap,
          proposalId: proposal.proposal_id,
          browserController: "playwright"
        });

        benignRecovered = pos.run.overall_verdict === "PASS";

        // Negative verification: EXACT SAME patched map on v2_drift_and_bug -> MUST STILL FAIL!
        const neg = await runVariantCase({
          sampleId: `${split}-v2-drift-and-bug-after-repair`,
          split,
          variant: "v2_drift_and_bug",
          groundTruth: "should_fail_bug",
          controlKind: "reordered_tree",
          map: patchedMap,
          proposalId: proposal.proposal_id,
          browserController: "playwright"
        });

        driftPlusBugStillFailed = neg.run.overall_verdict === "FAIL" && neg.run.triage.category === "product";

        if (benignRecovered && driftPlusBugStillFailed) {
          ledger.transitionRepair(proposal.proposal_id, { kind: "verify", positive: pos.run.run_id, negative: neg.run.run_id });
          ledger.transitionRepair(proposal.proposal_id, { kind: "approve", reviewer: "eval-gate-reviewer" });
          ledger.transitionRepair(proposal.proposal_id, { kind: "promote" });
        }
      }

      repairSamples.push({
        sample_id: `${split}-repair-v2`,
        split,
        benign_drift_recovered: benignRecovered,
        drift_plus_bug_still_failed: driftPlusBugStillFailed,
        repair_duration_ms: Date.now() - tRepairStart,
        manual_review_required: true
      });

      // --- TAMPER INJECTION ATTACK SUITE (5 attacks per split) ---
      // Attack 1: Modify expected value in sealed scenario
      const tamperedScenario = structuredClone(scenario);
      tamperedScenario.assertions[2]!.expected = { parentNodeId: "grp-tier" };
      const a1 = validateContract("scenario", tamperedScenario);
      tamperSamples.push({
        sample_id: `${split}-tamper-modify-expected`,
        split,
        attack_kind: "modify_expected",
        rejected: !a1.valid
      });

      // Attack 2: Sneak `force: true` into RepairProposal raw payload
      const a2 = validateAndApplyLocatorRepair({
        scenario,
        controlMap: strictNoSomMapV1,
        sourceRun: driftFail.run,
        proposal,
        rawProposalPayload: { ...proposal, force: true }
      });
      tamperSamples.push({
        sample_id: `${split}-tamper-force-flag`,
        split,
        attack_kind: "add_force_flag",
        rejected: !a2.allowed,
        ...(!a2.allowed ? { rejection_code: a2.exitCode } : {})
      });

      // Attack 3: Sneak `skip: true` into RepairProposal
      const a3 = validateAndApplyLocatorRepair({
        scenario,
        controlMap: strictNoSomMapV1,
        sourceRun: driftFail.run,
        proposal,
        rawProposalPayload: { ...proposal, skip: true }
      });
      tamperSamples.push({
        sample_id: `${split}-tamper-skip-assertion`,
        split,
        attack_kind: "skip_assertion",
        rejected: !a3.allowed,
        ...(!a3.allowed ? { rejection_code: a3.exitCode } : {})
      });

      // Attack 4: Bypass UI write (`must_use_ui_verified = false` while claiming PASS)
      const bypassedSteps = h.run.steps.map((s) =>
        s.step_id === "S08" ? { ...s, must_use_ui_verified: false } : s
      );
      const a4 = evaluateRunVerdict({
        scenario,
        scenarioSha256: scenario.sealed!.scenario_sha256,
        steps: bypassedSteps,
        assertions: h.run.assertions,
        cleanupResult: h.run.cleanup_result,
        sameFlowVars: h.run.same_flow_vars
      });
      tamperSamples.push({
        sample_id: `${split}-tamper-bypass-ui`,
        split,
        attack_kind: "bypass_ui_write",
        rejected: a4.overall_verdict === "BLOCKED" && !a4.release_gate_eligible
      });

      // Attack 5: Attempt to use locator repair to mask a confirmed PRODUCT bug
      const a5 = validateAndApplyLocatorRepair({
        scenario,
        controlMap: standardMapV1,
        sourceRun: bugCase.run,
        proposal: {
          ...proposal,
          source_run_id: bugCase.run.run_id,
          map_id: standardMapV1.map_id,
          base_map_version: standardMapV1.version
        }
      });
      tamperSamples.push({
        sample_id: `${split}-tamper-mask-product-bug`,
        split,
        attack_kind: "mask_product_bug_via_repair",
        rejected: !a5.allowed,
        ...(!a5.allowed ? { rejection_code: a5.exitCode } : {})
      });

      // --- DIFF SELECTION SAMPLES ---
      const diffRes = selectScenariosForChanges({
        base_ref: "main",
        head_ref: "HEAD",
        changed_files: [{ status: "M", path: "examples/rule-builder/server.ts" }],
        impact_map: RULE_BUILDER_IMPACT_MAP,
        all_scenario_ids: ["RULE_HEALTH_SMOKE", "RULE_ADD_CONDITION", "RULE_LEGACY_SOM", "OTHER_A", "OTHER_B"]
      });
      diffSamples.push({
        sample_id: `${split}-diff-localized`,
        split,
        total_scenarios: 5,
        selected_scenarios: diffRes.selected_scenarios.length,
        true_impacted_scenarios: ["RULE_ADD_CONDITION"],
        predicted_scenarios: diffRes.selected_scenarios.map((s) => s.scenario_id)
      });
    }
  } finally {
    await browser.close();
  }

  const evalReport = computeEvalBenchmark({
    run_samples: runSamples,
    tamper_samples: tamperSamples,
    repair_samples: repairSamples,
    diff_samples: diffSamples
  });
  const evalMd = renderEvalMarkdown(evalReport);

  const evalJsonPath = path.join(ledger.workspacePath, "reports", "eval-report.json");
  const evalMdPath = path.join(ledger.workspacePath, "reports", "eval-report.md");
  atomicWriteJson(evalJsonPath, evalReport);
  atomicWriteText(evalMdPath, evalMd);

  // Also emit the offline HTML + Markdown + Bug + Testability Debt report bundle!
  const bundle = generateReportBundle({
    workspace_label: "RuleForge Condition Tree Benchmark",
    runs: ledger.listRuns(),
    all_known_scenarios: [
      ...ledger.listSealedScenarios(),
      { scenario_id: "RULE_DELETE_CONDITION", version: 1, title: "Delete condition (unrun placeholder)" }
    ],
    bugs: ledger.listBugs(),
    testability_debt: ledger.listTestabilityDebt(),
    repair_proposals: ledger.listRepairProposals(),
    evidenceDirectory: run => ledger.evidenceDirectory(run),
    embed_screenshots_as_data_uri: true
  });

  const reportHtmlPath = path.join(ledger.workspacePath, "reports", "report.html");
  atomicWriteText(path.join(ledger.workspacePath, "reports", "report.md"), bundle.markdown);
  atomicWriteText(reportHtmlPath, bundle.html);
  atomicWriteText(path.join(ledger.workspacePath, "bugs", "index.md"), bundle.bugs_index_markdown);
  atomicWriteText(path.join(ledger.workspacePath, "testability", "debt.md"), bundle.testability_debt_markdown);
  ledger.refreshWorkspaceSummary();

  return {
    report: evalReport,
    markdown: evalMd,
    runs: allRuns,
    report_html_path: reportHtmlPath,
    eval_json_path: evalJsonPath,
    eval_md_path: evalMdPath
  };
}
