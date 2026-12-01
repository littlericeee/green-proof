# Contracts, Anti-False-Pass Tamper Guard, and Reconciliation Boundaries

## Physical separation of intent and execution

- **Sealed `Scenario`** (`contracts/scenario.schema.json`): freezes `business_intent`, `preconditions`, finite `sut_steps` (every step requires `must_use_ui: true`; supports `navigate`, `expand_node`, `click_control`, `press_key`, `check_control`, `uncheck_control`, `fill_control`, `select_option`, `wait_for_business_signal`, `assert_visible`), `network_watches`, mandatory `assertions` (`ui` / `network` / `backend` bound via `same_flow_var`), and `cleanup`. Once sealed via `green-proof spec seal`, canonical JSON SHA-256 is recorded in `state.sqlite` alongside an independent `digest` column. `spec verify-seal`, `run exec`, and `spec export` all verify both the JSON seal and the SQLite `digest` column.
- **Versioned `ControlMap`** (`contracts/control-map.schema.json`): holds container identities, node scope templates (`[data-node-id='${node_id}']`), structured locators (`testid`, `role`, `label`, `text`, `scoped_css`), and optional Tier-3 Set-of-Mark fallback hints.
- **Hash-bound `RunPlan`** (`contracts/run-plan.schema.json`): pins exact `scenario_sha256`, `map_sha256`, target URL, build ID, `run_marker`, `allowed_writes`, `allowed_recipes`, and authorization policy.
  - `computeRunPlanDigest()` binds `authorization.scope_mode` and `authorization.expires_at` (excluding only approval outputs `approved`, `approver`, `approved_at`).
  - `plan create` clears pre-filled approvals on ALL external plans. Only in-process `sandbox_fixed` runs targeting a strict loopback host (`localhost`, `127.0.0.1`, `[::1]`) may use automatic sandbox approval; every other target must match an explicitly approved ledger plan.

## Mechanical anti-false-pass checks (`src/policy/verifier.ts` & `src/contracts/validator.ts`)

1. Recomputes `scenario_sha256` and compares against both the sealed ledger (`getVerifiedSealedScenario`) and `RunPlan`.
2. Confirms every `sut_step` executed through real browser UI (`must_use_ui_verified: true`) with matching action, `control_id`, and `node_id`. Actions requiring a control (`expand_node`, `check_control`, `uncheck_control`, `aria_not_busy`, `wait_signal.expected_text`) are enforced at seal time, execution time, and export time.
3. Evaluates UI `exists: false` across ALL matched elements (`locator.filter({ visible: true }).count() === 0`), never `.first()`, in both `run exec` and exported `.spec.ts`. Honors `wait_signal.expected_text` within the step budget.
4. Confirms every mandatory `backend` assertion on a `fullstack` scenario carries a `same_flow_key` captured in *this exact attempt* and verified against the probed record's identity/marker (missing or mismatched provenance downgrades the assertion to `UNVERIFIED` and overall verdict to `INCOMPLETE`, never `PASS`).
5. Blocks WebSockets on ALL runs (read-only and write-capable) and gates browser HTTP writes on BOTH `allowed_writes` AND an active `is_write_action` step whose `pending` write intent is already persisted to SQLite (aborting unexpected autosaves outside write steps).
6. Rejects empty or unfinalized `RunRecord` payloads claiming `PASS` or `release_gate_eligible: true` in `validateContract("run-record")`, `saveRunRecord`, and `repair promote`.
7. Sets `release_gate_eligible = true` ONLY when `overall_verdict === "PASS"`, all tamper checks pass, all write intents are resolved, and required cleanup succeeded. `report generate` reflects any mandatory assertion failure or ineligible latest run in the top lock banner and verifies screenshot realpath containment, non-symlink status, and SHA-256 before embedding base64 images.

## Concurrency, setup intents, and crash/cleanup reconciliation

- **Run-level ownership & per-run markers**: `WorkspaceLedger` tracks active runs in `active_runs` (with PID liveness / heartbeat) so `run reconcile` cannot race an in-flight executor (`exit 11`), and repeatable `sandbox_fixed` runs receive isolated per-run `effective_run_marker` values persisted in `plan_snapshots`.
- **Setup & cleanup intents**: Mutating setup recipes (`seed` kind) persist a `pending` write intent before firing. Write intents keep `record_key` separate from `run_marker` so server-assigned keys are never mistaken for markers during reconciliation.
- **Pending cleanup tracking**: Write intent statuses distinguish `committed_pending_cleanup`, `reconciled_exists_pending_cleanup`, and `reconciled_cleaned`. If required cleanup is omitted or fails during `run exec` or `run reconcile`, new runs stay blocked and `run reconcile` exits `12` until cleanup succeeds.
- **Auth provenance & cookie sync**: `plan_snapshots` records `auth_mode`, `auth_alias`, and origin-scoped session fingerprints so authenticated crashed runs refuse anonymous or mismatched-session reconciliation. Live browser cookies are refreshed from the `BrowserContext` before post-step HTTP probes and cleanup recipes run.

## Security boundary honesty

Local hash verification and structured `PreToolUse` hooks protect against accidental or self-healing AI tampering in single-developer workspaces. For untrusted CI release gating, read sealed specs, approved plans, and the runner from a protected source whose write permissions are isolated from the AI workspace.
