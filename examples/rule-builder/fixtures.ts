import { computeControlMapDigest, computeRunPlanDigest, sealScenario } from "../../src/contracts/validator.js";
import type {
  ControlMapContract,
  ImpactMapConfig,
  EvalSplit,
  RunPlanContract,
  ScenarioContract
} from "../../src/types.js";

export function createAddConditionScenario(sealedAt = "2026-11-30T00:00:00.000Z", split?: EvalSplit): ScenarioContract {
  const holdout = split === "holdout";
  const node = holdout ? "grp-tier" : "grp-region";
  const childrenWatch = holdout ? "watch_children_tier" : "watch_children_region";
  const draft: ScenarioContract = {
    contract_version: "1.0.0",
    scenario_id: holdout ? "RULE_TIER_REGION" : "RULE_ADD_CONDITION",
    version: 1,
    title: holdout ? "Add an APAC-EU region condition under Tier Rules" : "Add amount condition under Region Rules and verify backend persistence",
    business_intent:
      holdout ? "Attach region IN APAC-EU under grp-tier and read the saved condition back by ID." :
      "Attach a new amount > 50000 condition specifically under grp-region via real UI and verify persisted parentNodeId and rule version via same-flow backend readback.",
    source_ref: "examples/rule-builder",
    coverage_mode: "fullstack",
    route: "/rules",
    start_state_summary: "Seeded draft rule with two empty/initial groups (grp-region, grp-tier)",
    preconditions: [
      {
        recipe_id: "rule_builder.seed_draft_rule",
        params: {},
        description: "Seed an isolated draft rule tagged with run_marker"
      }
    ],
    network_watches: [
      {
        watch_id: childrenWatch,
        method: "GET",
        url_pattern: `/api/rules/.+/nodes/${node}/children`
      },
      {
        watch_id: "watch_operators",
        method: "GET",
        url_pattern: "/api/meta/operators\\?field=amount"
      },
      {
        watch_id: "watch_save_condition",
        method: "POST",
        url_pattern: "/api/rules/.+/conditions",
        extract_vars: {
          condition_id: "conditionId",
          rule_id: "ruleId",
          rule_version: "version"
        }
      }
    ],
    sut_steps: [
      {
        step_id: "S01",
        action: "navigate",
        url_path: "/rules?ruleId=${seed.ruleId}&runMarker=${run_marker}",
        must_use_ui: true,
        description: "Open seeded draft rule in RuleForge Condition Tree Studio"
      },
      {
        step_id: "S02",
        action: "expand_node",
        control_id: "node_toggle_btn",
        node_id: node,
        watch_id: childrenWatch,
        must_use_ui: true,
        description: `Expand ${node} parent group and load its children`
      },
      {
        step_id: "S03",
        action: "wait_for_business_signal",
        node_id: node,
        wait_signal: { kind: "node_children_loaded", node_id: node },
        must_use_ui: true,
        timeout_ms: 8000,
        description: `Wait until ${node} child list is loaded and aria-busy is false`
      },
      {
        step_id: "S04",
        action: "click_control",
        control_id: "add_condition_btn",
        node_id: node,
        watch_id: "watch_operators",
        must_use_ui: true,
        description: `Click the + icon button scoped inside ${node}`
      },
      {
        step_id: "S05",
        action: "wait_for_business_signal",
        control_id: "operator_select",
        wait_signal: { kind: "aria_not_busy", control_id: "operator_select" },
        must_use_ui: true,
        timeout_ms: 8000,
        description: "Wait for async operator cascade dropdown to finish loading"
      },
      {
        step_id: "S06",
        action: "select_option",
        control_id: "operator_select",
        value: holdout ? "IN" : "GT",
        must_use_ui: true,
        description: holdout ? "Select IN operator" : "Select GT operator"
      },
      {
        step_id: "S07",
        action: "fill_control",
        control_id: "value_input",
        value: holdout ? "APAC-EU" : "50000",
        must_use_ui: true,
        description: holdout ? "Enter region set APAC-EU" : "Enter threshold value 50000"
      },
      {
        step_id: "S08",
        action: "click_control",
        control_id: "save_condition_btn",
        watch_id: "watch_save_condition",
        is_write_action: true,
        must_use_ui: true,
        description: "Submit condition through UI Save Condition button"
      },
      {
        step_id: "S09",
        action: "assert_visible",
        control_id: "save_toast",
        must_use_ui: true,
        description: "Observe UI confirmation toast"
      }
    ],
    assertions: [
      {
        assertion_id: "A01",
        channel: "ui",
        mandatory: true,
        control_id: "save_toast",
        comparator: "contains",
        expected: "Condition saved",
        description: "UI shows saved confirmation toast"
      },
      {
        assertion_id: "A02",
        channel: "network",
        mandatory: true,
        watch_id: "watch_save_condition",
        comparator: "status_ok",
        expected: true,
        description: "POST /conditions returned HTTP 2xx"
      },
      {
        assertion_id: "A03",
        channel: "backend",
        mandatory: true,
        probe_recipe: "rule_builder.probe_condition",
        same_flow_var: "condition_id",
        comparator: "subset_match",
        expected: {
          parentNodeId: node,
          field: holdout ? "region" : "amount",
          operator: holdout ? "IN" : "GT",
          value: holdout ? "APAC-EU" : "50000"
        },
        description: `Read-only backend probe confirms persisted parentNodeId=${node} and exact field/operator/value`
      }
    ],
    cleanup: {
      required: true,
      recipe_id: "rule_builder.cleanup_rule",
      same_flow_var: "rule_id"
    },
    review_attestation: {
      reviewer_id: "isolated-reviewer-v1",
      isolated_context: true,
      reviewed_at: sealedAt,
      verdict: "approved",
      notes: "Verified fullstack parentNodeId readback and per-record cleanup boundary"
    }
  };

  if (split) {
    // Both benchmark splits wait for actual tree hydration after DOMContentLoaded.
    if (!holdout) draft.version = 2;
    draft.sut_steps.splice(1, 0, { step_id: "S10", action: "wait_for_business_signal", must_use_ui: true,
      wait_signal: { kind: "control_visible", control_id: "ready_node" } });
  }
  if (holdout) {
    draft.network_watches!.push({ watch_id: "region_operators", method: "GET", url_pattern: "/api/meta/operators\\?field=region" });
    const edit = draft.sut_steps.findIndex(step => step.step_id === "S05");
    draft.sut_steps.splice(edit, 0, { step_id: "S11", action: "select_option", control_id: "field_select",
      watch_id: "region_operators", value: "region", must_use_ui: true });
  }
  return sealScenario(draft, sealedAt);
}

export function createRuleBuilderControlMap(options: {
  version?: number;
  buildId?: string;
  enableSomFallbackOnAdd?: boolean;
  addBtnTestId?: string;
  split?: EvalSplit;
} = {}): ControlMapContract {
  const version = options.version ?? 1;
  const buildId = options.buildId ?? "rule-builder-v1_healthy-1.0.0";
  const enableSom = options.enableSomFallbackOnAdd ?? true;
  const addTestId = options.addBtnTestId ?? "add-cond-btn";

  return {
    contract_version: "1.0.0",
    map_id: options.split ? `rule-builder-tree-${options.split}` : "rule-builder-tree",
    version,
    route: "/rules",
    build_id: buildId,
    source_file_hints: ["examples/rule-builder/server.ts"],
    api_endpoints: [
      "/api/rules/:ruleId",
      "/api/rules/:ruleId/nodes/:nodeId/children",
      "/api/rules/:ruleId/conditions",
      "/api/meta/operators"
    ],
    containers: [
      {
        container_id: "tree_root",
        locator: { strategy: "testid", value: "condition-tree" },
        node_locator_template: "[data-node-id='${node_id}']",
        description: "Condition tree root with stable per-node data-node-id identity"
      },
      {
        container_id: "editor_panel",
        locator: { strategy: "testid", value: "editor-panel" },
        description: "Right-hand dynamic condition editor panel"
      }
    ],
    controls: [
      ...(options.split ? [{
        control_id: "ready_node", control_type: "tree_node" as const, strategy_tier: "tier2_scoped_dom" as const,
        locator: { strategy: "scoped_css" as const, value: `#condition-tree .tree-node[data-node-id='${options.split === "holdout" ? "grp-tier" : "grp-region"}']` }
      }] : []),
      ...(options.split === "holdout" ? [{
        control_id: "field_select", control_type: "select" as const, strategy_tier: "tier1_semantic" as const,
        container_id: "editor_panel", locator: { strategy: "testid" as const, value: "cond-field" }
      }] : []),
      {
        control_id: "node_toggle_btn",
        control_type: "tree_toggle",
        container_id: "tree_root",
        node_scoped: true,
        strategy_tier: "tier1_semantic",
        locator: { strategy: "testid", value: "toggle-node" },
        source_component_hint: "ConditionTreeNode.toggle"
      },
      {
        control_id: "add_condition_btn",
        control_type: "icon_button",
        container_id: "tree_root",
        node_scoped: true,
        strategy_tier: "tier1_semantic",
        locator: options.split === "holdout" ? { strategy: "role", role: "button", name: "Add condition to Tier Rules", exact: true } :
          { strategy: "testid", value: addTestId },
        ...(enableSom
          ? {
              som_fallback: {
                enabled: true,
                container_selector: "[data-testid='condition-tree']",
                visual_hint: "Plus (+) icon button inside target parent rule group row",
                expected_icon_kind: "plus",
                max_candidates: 24,
                recommended_testid: "add-cond-btn",
                recommended_aria_label: "Add condition to <group>"
              }
            }
          : {}),
        source_component_hint: "ConditionTreeNode.addAction"
      },
      {
        control_id: "operator_select",
        control_type: "select",
        container_id: "editor_panel",
        strategy_tier: "tier1_semantic",
        locator: { strategy: "testid", value: "cond-operator" }
      },
      {
        control_id: "value_input",
        control_type: "input",
        container_id: "editor_panel",
        strategy_tier: "tier1_semantic",
        locator: { strategy: "testid", value: "cond-value" }
      },
      {
        control_id: "save_condition_btn",
        control_type: "button",
        container_id: "editor_panel",
        strategy_tier: "tier1_semantic",
        locator: { strategy: "testid", value: "save-condition-btn" }
      },
      {
        control_id: "save_toast",
        control_type: "toast",
        strategy_tier: "tier1_semantic",
        locator: { strategy: "testid", value: "save-toast" }
      }
    ]
  };
}

export function createSandboxRunPlan(params: {
  planId: string;
  baseUrl: string;
  buildId: string;
  scenario: ScenarioContract;
  map: ControlMapContract;
  evidenceDir: string;
  runMarker: string;
  browserController?: "playwright" | "playwright_with_som";
  approved?: boolean;
}): RunPlanContract {
  const plan: RunPlanContract = {
    contract_version: "1.0.0",
    plan_id: params.planId,
    mode: "sandbox",
    scenario_ref: {
      scenario_id: params.scenario.scenario_id,
      version: params.scenario.version,
      scenario_sha256: params.scenario.sealed!.scenario_sha256
    },
    map_ref: {
      map_id: params.map.map_id,
      version: params.map.version,
      map_sha256: computeControlMapDigest(params.map)
    },
    target: {
      base_url: params.baseUrl,
      environment_alias: "local-sandbox",
      build_id: params.buildId
    },
    account_alias: "sandbox-runner",
    run_marker: params.runMarker,
    browser_controller: params.browserController ?? "playwright_with_som",
    allowed_writes: ["POST /api/rules/.+/conditions"],
    allowed_recipes: [
      "rule_builder.seed_draft_rule",
      "rule_builder.probe_condition",
      "rule_builder.probe_by_marker",
      "rule_builder.cleanup_rule"
    ],
    cleanup_authorized: true,
    evidence_dir: params.evidenceDir,
    authorization: {
      approved: params.approved ?? true,
      approver: "sandbox-fixed-policy",
      approved_at: "2026-11-30T00:00:00.000Z",
      scope_mode: "sandbox_fixed"
    }
  };
  return { ...plan, plan_sha256: computeRunPlanDigest(plan) };
}

export const RULE_BUILDER_IMPACT_MAP: ImpactMapConfig = {
  contract_version: "1.0.0",
  always_run_smoke: ["RULE_HEALTH_SMOKE"],
  shared_core_prefixes: ["src/policy/", "src/contracts/"],
  mappings: [
    {
      path_prefix: "examples/rule-builder/",
      layer: "ui_component",
      scenario_ids: ["RULE_ADD_CONDITION"]
    },
    {
      path_prefix: "src/runner/som.ts",
      layer: "ui_component",
      scenario_ids: ["RULE_ADD_CONDITION", "RULE_LEGACY_SOM"]
    }
  ]
};
