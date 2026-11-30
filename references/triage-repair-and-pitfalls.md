# Failure Triage, Locator-Only Repair, SQLite/FTS5 Pitfalls, and Diff Selection

## Independent failure triage

- `environment`: preflight errors, connection errors, or HTTP 502/503/504 in captured network events. Do not touch locators.
- `product`: UI steps succeeded against verified targets, yet mandatory UI/network/backend assertions failed. Auto-recorded in the Bug ledger; locator repair is mechanically blocked (`exit 11`).
- `automation`: `ZERO_MATCH`, `AMBIGUOUS_MULTI_MATCH`, `strict mode violation`, or `LOCATOR_FAILED`. Eligible for a locator-only `RepairProposal`.
- `unknown`: missing same-flow correlation, interrupted write intent (`submit_outcome_unknown`), or non-deterministic timeout.

## Locator-only RepairProposal & positive/negative promotion gate

`validateAndApplyLocatorRepair()` rejects any proposal that:
- includes forbidden keys (`assertions`, `expected`, `sut_steps`, `skip`, `force`, `probe_recipe`, `timeout_ms`, `cleanup`, `scenario_patch`, `must_use_ui`);
- references a `product`-triaged source run;
- disagrees with the sealed `scenario_sha256` or current `before_locator`.

`canPromoteRepairProposal()` requires BOTH:
1. Explicit review approval (`approval.status === "approved"`), AND
2. Positive + negative verification (`verification.benign_drift_pass === true` AND `verification.drift_plus_bug_fail === true`).

## SQLite + FTS5 Pitfall Ledger

- Stored in external workspace `state.sqlite` with `pitfalls_fts` virtual table (`unicode61` + CJK character tokenization so both English and Chinese queries match accurately while neutralizing FTS5 syntax injection).
- Query via exact filters (`--route`, `--control-type`, `--signature`, `--build`) and/or `--q "<keywords>"`.
- Active pitfalls require `verified_run_id` (a mere retry-pass must never be written as an active pitfall). Retire outdated pitfalls with `green-proof pitfall retire --reason ...`. Pitfalls are advisory only and have zero authority to alter assertions or verdicts.

## Diff-aware selection (`green-proof select`)

- Maps `git diff --name-status -M -z` (handling renames, copies, and deletions) against `impact-map.json`.
- Always includes `always_run_smoke`.
- Falls back safely to the full suite whenever `shared_core_prefixes` or unmapped non-doc code files change, listing every uncovered file and fallback reason explicitly.
