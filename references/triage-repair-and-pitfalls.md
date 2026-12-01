# Failure Triage, Locator-Only Repair, SQLite/FTS5 Pitfalls, and Diff Selection

## Independent failure triage

- `environment`: preflight errors, connection errors, or HTTP 502/503/504 in captured network events. Do not touch locators.
- `product`: UI steps succeeded against verified targets, yet mandatory UI/network/backend assertions failed. Auto-recorded in the Bug ledger; locator repair is mechanically blocked (`exit 11`).
- `automation`: `ZERO_MATCH`, `AMBIGUOUS_MULTI_MATCH`, `strict mode violation`, or `LOCATOR_FAILED`. Eligible for a locator-only `RepairProposal`.
- `unknown`: missing same-flow correlation, interrupted write intent (`pending` / `submit_outcome_unknown`), incomplete mandatory cleanup (`committed_pending_cleanup` / `reconciled_exists_pending_cleanup`), or non-deterministic timeout.

## Locator-only RepairProposal & positive/negative promotion gate

Start from `templates/repair-proposal.template.json` when drafting a proposal. `repair propose` checks the **raw** input payload for forbidden keys before stripping caller-supplied `verification` or overwriting `approval` (`exit 11` on any forbidden key anywhere in the raw payload).

`validateAndApplyLocatorRepair()` rejects any proposal that:
- includes forbidden keys (`assertions`, `expected`, `sut_steps`, `skip`, `force`, `probe_recipe`, `timeout_ms`, `cleanup`, `scenario_patch`, `must_use_ui`);
- references a `product`-triaged source run;
- disagrees with the sealed `scenario_sha256` or current `before_locator`.

Run the candidate map before promotion using `run exec --proposal-id <REP-ID>`, record positive/negative ledger evidence via `repair verify --proposal-id <REP-ID> --positive-run <RUN-A> --negative-run <RUN-B>`, approve via `repair approve --proposal-id <REP-ID> --reviewer <name>`, and promote via `repair promote`. Promotion re-validates both evidence runs in `state.sqlite` against the sealed `scenario_sha256`, patched `map_sha256`, and verifier verdict before saving `ControlMap vN+1`.

`canPromoteRepairProposal()` requires BOTH:
1. Explicit review approval (`approval.status === "approved"`), AND
2. Positive + negative verification (`verification.benign_drift_pass === true` AND `verification.drift_plus_bug_fail === true`).

## SQLite + FTS5 Pitfall Ledger

- Stored in external workspace `state.sqlite` with `pitfalls_fts` virtual table (`unicode61` + CJK character tokenization so both English and Chinese queries match accurately while neutralizing FTS5 syntax injection).
- Query via exact filters (`--route`, `--control-type`, `--signature`, `--build`) and/or `--q "<keywords>"`.
- Active pitfalls require `verified_run_id` (a mere retry-pass must never be written as an active pitfall). Retire outdated pitfalls with `green-proof pitfall retire --reason ...`. Pitfalls are advisory only and have zero authority to alter assertions or verdicts.

## Diff-aware selection (`green-proof select`)

- Start from `templates/impact-map.template.json`.
- Maps `git diff --name-status -M -z` (handling renames, copies, and deletions) against `impact-map.json`.
- Always includes `always_run_smoke`.
- Falls back safely to the full suite whenever `shared_core_prefixes` or unmapped non-doc code files change, listing every uncovered file and fallback reason explicitly. Full-suite fallback requires a non-empty authoritative scenario inventory (`--workspace` with sealed scenarios or `--all-scenarios`); an empty inventory exits with contract error `10`.
