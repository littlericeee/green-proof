import {
  computeControlMapDigest,
  computeRunPlanDigest,
  sealScenario
} from "../../../src/contracts/validator.js";
import type {
  ControlMapContract,
  PitfallContract,
  RepairProposalContract,
  RunPlanContract,
  RunRecordContract,
  ScenarioContract,
  WriteIntentRecord
} from "../../../src/types.js";

export const fixtureTime = "2026-01-01T00:00:00.000Z";
export const runKey = "rule-test-001";

export function scenarioDraft(): ScenarioContract {
  return {
    contract_version: "1.0.0",
    scenario_id: "RULE_CREATE",
    version: 1,
    title: "Create a synthetic rule",
    business_intent: "Store a rule under the selected parent",
    coverage_mode: "fullstack",
    route: "/rules",
    preconditions: [],
    network_watches: [{
      watch_id: "create-rule", method: "POST", url_pattern: "/api/rules",
      extract_vars: { rule_id: "id" }
    }],
    sut_steps: [
      { step_id: "S01", action: "navigate", url_path: "/rules", must_use_ui: true },
      { step_id: "S02", action: "click_control", control_id: "submit-rule", node_id: "parent-01",
        must_use_ui: true, is_write_action: true }
    ],
    assertions: [
      { assertion_id: "A01", channel: "ui", mandatory: true, comparator: "exists", expected: true },
      { assertion_id: "A02", channel: "backend", mandatory: true, comparator: "equals",
        probe_recipe: "find-rule", same_flow_var: "rule_id", expected: { parent_id: "parent-01", active: true } }
    ],
    cleanup: { required: true, recipe_id: "remove-rule", same_flow_var: "rule_id" }
  };
}

export function sealedScenario(): ScenarioContract {
  return sealScenario(scenarioDraft(), fixtureTime);
}

export function controlMap(): ControlMapContract {
  return {
    contract_version: "1.0.0", map_id: "rules_map", version: 1, route: "/rules", build_id: "build-1",
    containers: [{ container_id: "rule-tree", locator: { strategy: "testid", value: "rule-tree" } }],
    controls: [
      { control_id: "submit-rule", control_type: "button", container_id: "rule-tree", node_scoped: true,
        strategy_tier: "tier1_semantic", locator: { strategy: "role", role: "button", name: "Submit" } },
      { control_id: "rule-name", control_type: "input",
        strategy_tier: "tier1_semantic", locator: { strategy: "label", value: "Rule name" } }
    ]
  };
}

export function runPlan(scenario = sealedScenario(), map = controlMap()): RunPlanContract {
  const plan: RunPlanContract = {
    contract_version: "1.0.0", plan_id: "PLAN-RULE", mode: "verify",
    scenario_ref: { scenario_id: scenario.scenario_id, version: scenario.version,
      scenario_sha256: scenario.sealed!.scenario_sha256 },
    map_ref: { map_id: map.map_id, version: map.version, map_sha256: computeControlMapDigest(map) },
    target: { base_url: "https://example.test", environment_alias: "fixture", build_id: map.build_id },
    account_alias: "fixture", run_marker: "rule-fixture", browser_controller: "playwright",
    allowed_writes: ["S02"], allowed_recipes: ["remove-rule"], cleanup_authorized: true,
    evidence_dir: "runs/run-01", authorization: { approved: false, scope_mode: "per_run" }
  };
  plan.plan_sha256 = computeRunPlanDigest(plan);
  return plan;
}

export function runRecord(
  scenario = sealedScenario(), map = controlMap(), runId = "run-01"
): RunRecordContract {
  const plan = runPlan(scenario, map);
  return {
    contract_version: "1.0.0", run_id: runId, attempt_id: "attempt-01",
    plan_id: plan.plan_id, plan_sha256: plan.plan_sha256!,
    scenario_id: scenario.scenario_id, scenario_version: scenario.version,
    scenario_sha256: scenario.sealed!.scenario_sha256, map_id: map.map_id,
    map_version: map.version, map_sha256: plan.map_ref.map_sha256,
    coverage_mode: scenario.coverage_mode, phase: "finalized", started_at: fixtureTime,
    same_flow_vars: { rule_id: runKey },
    write_intents: [],
    steps: [
      { step_id: "S01", action: "navigate", status: "PASS", must_use_ui_verified: true, duration_ms: 20 },
      { step_id: "S02", action: "click_control", control_id: "submit-rule", node_id: "parent-01",
        status: "PASS", must_use_ui_verified: true, duration_ms: 20,
        grounding_mode: "tier1_semantic", network_events: [
          { watch_id: "create-rule", method: "POST", url: "https://example.test/api/rules", status: 201,
            extracted_vars: { rule_id: runKey } }
        ] }
    ],
    assertions: [
      { assertion_id: "A01", channel: "ui", mandatory: true, status: "PASS", expected: true },
      { assertion_id: "A02", channel: "backend", mandatory: true, status: "PASS", same_flow_key: runKey,
        expected: { active: true, parent_id: "parent-01" } }
    ],
    cleanup_result: { required: true, executed: true, status: "PASS", cleaned_records: [runKey] },
    tamper_checks: {
      scenario_hash_valid: true, ui_steps_verified: true, same_flow_correlation_valid: true,
      unauthorized_writes_detected: false
    },
    triage: { category: "none", summary: "All required checks passed" },
    testability_debt: [],
    overall_verdict: "PASS",
    release_gate_eligible: true
  };
}

export function writeIntent(status: WriteIntentRecord["status"] = "pending"): WriteIntentRecord {
  return { intent_id: "intent-01", step_id: "S02", record_key: runKey, status, created_at: fixtureTime };
}

export function repairProposal(
  scenario = sealedScenario(), map = controlMap(), sourceRun = runRecord(scenario, map)
): RepairProposalContract {
  return {
    contract_version: "1.0.0", proposal_id: "REP-DRIFT", source_run_id: sourceRun.run_id,
    scenario_id: scenario.scenario_id, scenario_version: scenario.version, scenario_sha256: sourceRun.scenario_sha256,
    map_id: map.map_id, base_map_version: map.version, target_control_id: "submit-rule",
    patch_kind: "locator_binding_replace", before_locator: structuredClone(map.controls[0]!.locator),
    after_locator: { strategy: "testid", value: "submit-rule-v2" }, rationale: "Accessible label changed",
    same_node_proof: "Stable fixture parent identifier", approval: { status: "proposed" }
  };
}

export function pitfall(): PitfallContract {
  return {
    contract_version: "1.0.0", pitfall_id: "PIT-TREE", route: "/rules", control_type: "tree_toggle",
    failure_signature: "ZERO_MATCH", applicable_build: "build-1",
    symptom: 'The tree-toggle button disappears. 规则条件树的展开按钮失效。',
    root_cause: "A legacy entry has no accessible name",
    guard_rule: "Resolve the button under its stable parent",
    source_run_id: "run-01", verified_run_id: "run-02", status: "active"
  };
}
