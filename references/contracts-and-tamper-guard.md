# Contracts and Anti-False-Pass Tamper Guard

## Physical separation of intent and execution

- **Sealed `Scenario`** (`contracts/scenario.schema.json`): freezes `business_intent`, `preconditions`, finite `sut_steps` (every step requires `must_use_ui: true`), `network_watches`, mandatory `assertions` (`ui` / `network` / `backend` bound via `same_flow_var`), and `cleanup`. Once sealed via `green-proof spec seal`, canonical JSON SHA-256 is recorded in `state.sqlite`; overwriting `(scenario_id, version)` with a different digest fails immediately.
- **Versioned `ControlMap`** (`contracts/control-map.schema.json`): holds container identities, node scope templates (`[data-node-id='${node_id}']`), structured locators (`testid`, `role`, `label`, `text`, `scoped_css`), and optional Tier-3 Set-of-Mark fallback hints.
- **Hash-bound `RunPlan`** (`contracts/run-plan.schema.json`): pins exact `scenario_sha256`, `map_sha256`, target URL, build ID, unique `run_marker`, `allowed_writes`, `allowed_recipes`, and explicit `authorization`.

## Mechanical anti-false-pass checks (`src/policy/verifier.ts`)

1. Recomputes `scenario_sha256` and compares against both the sealed ledger and `RunPlan`.
2. Confirms every `sut_step` executed through real browser UI (`must_use_ui_verified: true`) with matching action, `control_id`, and `node_id`.
3. Confirms every mandatory `backend` assertion on a `fullstack` scenario carries a `same_flow_key` actually captured in *this exact attempt* (missing or mismatched provenance downgrades the assertion to `UNVERIFIED` and overall verdict to `INCOMPLETE`, never `PASS`).
4. Verifies zero unauthorized mutating HTTP requests and zero unreconciled write intents (`pending` / `submit_outcome_unknown`).
5. Sets `release_gate_eligible = true` ONLY when `overall_verdict === "PASS"`, all tamper checks pass, and required cleanup succeeded.

## Security boundary honesty

Local hash verification and `PreToolUse` hooks protect against accidental or self-healing AI tampering in single-developer workspaces. For untrusted CI release gating, read sealed specs, approved plans, and the runner from a protected source whose write permissions are isolated from the AI workspace.
