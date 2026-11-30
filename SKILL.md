---
name: green-proof
description: "Tamper-proof, evidence-correlated E2E QA governance harness for complex Web applications. Separates immutable sealed Scenario assertions from mutable ControlMaps, enforces locator-only RepairProposals with positive/negative verification, provides Set-of-Mark (SoM) visual fallback for legacy icon-only UIs with Testability Debt handoff, SQLite/FTS5 pitfall recall, diff-aware selection, and single-file offline HTML reports."
---

# Green Proof

Verify real user journeys on complex Web applications without allowing AI self-healing to mask real product bugs.

AI drafts scenarios, inspects complex UI controls, diagnoses failures, and proposes locator-only repairs. The deterministic Playwright runner executes constrained contracts, correlates UI + network + backend evidence via the same flow key, reconciles crash side effects, and computes tamper-checked verdicts.

## Hard rules

1. **External workspace only**: Store all SQLite ledgers (`state.sqlite`), sealed specs, control maps, run plans, screenshots, reports, and logs in a user-specified external directory (`--workspace`), never inside this skill repository.
2. **Immutable sealed intent**: Never edit a sealed `Scenario` (`specs/<id>-v<N>.spec.json`) to make a failing test pass. Any change to expected behavior, assertions, or business steps requires a new version (`v<N+1>`) and fresh review.
3. **Locator-only repair, never auto-promoted**: `RepairProposal` may ONLY replace the locator binding of one existing `control_id` in `ControlMap`. Reject any patch touching expectations, `must_use_ui`, `force`, `skip`, or backend probes. Never repair a run triaged as `product`. Promote a proposal ONLY after explicit approval and positive/negative verification (passes on benign UI drift, still fails when drift is combined with a real bug).
4. **Fullstack PASS requires same-flow proof and cleanup**: A UI screenshot or green toast never proves backend truth. Fullstack `PASS` requires verified UI step traces, a same-flow correlation ID captured during that exact attempt, passing mandatory backend readback, intact scenario seal, and completed required cleanup (`release_gate_eligible: true`).
5. **Crash-first side-effect reconciliation**: Before starting a new attempt or cleaning up after an interrupted write step (`submit_outcome_unknown`), run `green-proof run reconcile` with an approved read-only probe.
6. **Set-of-Mark visual fallback is local and audited**: Use Tier-3 SoM fallback ONLY for legacy controls lacking stable semantic/DOM identity (e.g., icon-only condition tree buttons). Every SoM use logs its numbered overlay image SHA-256 and automatically emits a `TestabilityDebt` item so frontend teams can add `data-testid` / `aria-label` and promote the step to zero-token Tier-1 regression.
7. **Authorization boundaries**: Local synthetic sandboxes use fixed sandbox config. On real target systems, read-only exploration may use session scope, while ANY run containing writes or cleanup MUST bind an explicitly approved hash-pinned `RunPlan`.

## 7-event lifecycle hooks (Codex & Claude Code)

Install stdlib-only lifecycle hooks (`hooks/hook-entry.mjs`) with absolute paths:

```bash
green-proof install-hooks --host codex --scope project --project-dir /path/to/target-repo
# or --host claude --scope project --project-dir /path/to/target-repo
export GREEN_PROOF_WORKSPACE=/path/to/external-workspace
```

## Core execution loop

1. **Probe environment**: Run `green-proof doctor` to verify Node >=22.5, `node:sqlite` FTS5, and Playwright Chromium availability.
2. **Initialize external workspace**: Run `green-proof init <ws>`.
3. **Seal scenario & register control map**:
   - Validate contracts: `green-proof validate --kind scenario <file>` and `green-proof validate --kind control-map <file>`.
   - Seal immutable intent: `green-proof spec seal --workspace <ws> <scenario.json>`.
   - Register versioned control bindings: `green-proof map register --workspace <ws> <map.json>`.
4. **Create and approve RunPlan**:
   - `green-proof plan create --workspace <ws> <plan.json>`
   - Obtain explicit user approval, then record: `green-proof plan approve --workspace <ws> --plan-id <PLAN-ID> --approver <name>`.
5. **Execute & correlate**:
   - Query active pitfalls before writing/repairing bindings: `green-proof pitfall query --workspace <ws> --route <route> --q "<keywords>"`.
   - Execute: `green-proof run exec --workspace <ws> --plan-id <PLAN-ID> --run-id <RUN-ID>`.
   - For legacy icon-only UI inspection outside a run, capture numbered overlays: `green-proof som capture --url <URL> --output <png> --manifest-out <json>`.
   - If a write step crashes mid-flight, reconcile first: `green-proof run reconcile --workspace <ws> --run-id <RUN-ID> --probe-recipe <recipe> --cleanup-recipe <recipe>`.
6. **Triage & controlled repair**:
   - `product`: record in Bug ledger; locator repair is FORBIDDEN.
   - `environment`: fix target environment; do not touch locators.
   - `automation`: submit a locator-only proposal (`green-proof repair propose --workspace <ws> <proposal.json>`), run positive/negative verification, obtain review approval, then `green-proof repair promote --workspace <ws> --proposal-id <REP-ID>`.
7. **Select, report & benchmark**:
   - Diff-aware selection in a code repo: `green-proof select --repo <dir> --base main --head HEAD --impact-map <impact.json>`.
   - Generate canonical Markdown, single-file offline HTML report, Bug index, and Testability Debt handoff: `green-proof report generate --workspace <ws>`.
   - Run the offline RuleForge Condition Tree benchmark: `green-proof eval run --workspace <ws>`.
   - Before publishing artifacts, scan hygiene: `green-proof sanitize-check <dir>`.

## Reference guides

- Sealed contracts, anti-false-pass verdict rules, and security boundaries: [references/contracts-and-tamper-guard.md](references/contracts-and-tamper-guard.md)
- Complex UI handling, Set-of-Mark visual fallback, network correlation, and Testability Debt: [references/complex-ui-and-som.md](references/complex-ui-and-som.md)
- Failure triage, locator-only repair proposals, SQLite/FTS5 pitfall lifecycle, and diff selection: [references/triage-repair-and-pitfalls.md](references/triage-repair-and-pitfalls.md)
- Machine-enforced CLI and schema contracts: [contracts/cli.json](contracts/cli.json)
