import type { RunRecordContract } from "../../../src/types.js";

export const scenarioHash = "a".repeat(64);

export function makeRun(overrides: Partial<RunRecordContract> = {}): RunRecordContract {
  return {
    contract_version: "1.0.0",
    run_id: "run-1",
    attempt_id: "attempt-1",
    plan_id: "plan-1",
    plan_sha256: "b".repeat(64),
    scenario_id: "update-rule",
    scenario_version: 1,
    scenario_sha256: scenarioHash,
    map_id: "rule-map",
    map_version: 1,
    map_sha256: "c".repeat(64),
    coverage_mode: "fullstack",
    phase: "finalized",
    started_at: "2026-01-01T00:00:00Z",
    finished_at: "2026-01-01T00:00:01Z",
    steps: [{ step_id: "save", action: "click_control", status: "PASS", must_use_ui_verified: true, duration_ms: 100 }],
    assertions: [{ assertion_id: "backend", channel: "backend", status: "PASS", mandatory: true, same_flow_key: "rule-51" }],
    same_flow_vars: { rule_id: "rule-51" },
    write_intents: [],
    cleanup_result: { required: true, executed: true, status: "PASS" },
    tamper_checks: {
      scenario_hash_valid: true, ui_steps_verified: true, same_flow_correlation_valid: true, unauthorized_writes_detected: false
    },
    triage: { category: "none", summary: "" },
    testability_debt: [],
    overall_verdict: "PASS",
    release_gate_eligible: true,
    ...overrides
  };
}
