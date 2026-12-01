<div align="center">

# Green Proof

### Out-of-the-Box, Tamper-Proof E2E QA Governance Harness & CLI for Complex Web Apps

[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)
[![Version: 0.2.0](https://img.shields.io/badge/Version-0.2.0-0284c7.svg)](package.json)
[![Agent Skill](https://img.shields.io/badge/Agent-Skill-0ea5e9.svg)](SKILL.md)
[![TypeScript + Playwright](https://img.shields.io/badge/TypeScript-Playwright%20Test-2d79c7.svg)](package.json)
[![Node 22 SQLite FTS5](https://img.shields.io/badge/Node%2022-SQLite%20FTS5-15803d.svg)](src/storage/ledger.ts)
[![Hooks: Codex & Claude Code](https://img.shields.io/badge/Hooks-Codex%20%26%20Claude%20Code-7c3aed.svg)](hooks/hooks.json)
[![CI](https://github.com/littlericeee/green-proof/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

<br>

**Zero external CLI or skill dependencies. Built-in Playwright auth sessions, zero-dep PRD FTS5 indexing, read-only ControlMap discovery, tamper-proof sealed execution, Set-of-Mark legacy UI fallback, controlled locator-only repair, deterministic `.spec.ts` export, and single-file offline HTML reports.**

[中文](README.md) · [Why Green Proof](#why-green-proof) · [Architecture](#architecture) · [Offline Benchmark](#offline-benchmark-results) · [Quick Start](#quick-start) · [CLI & Exit Codes](#cli-and-exit-codes) · [Security Boundaries](#security-boundaries)

</div>

---

## Why Green Proof

AI browser tools help drive UIs and draft test scripts, yet complex enterprise Web applications (nested condition trees, unlabelled icon-only buttons, async cascading forms, and multi-step backend persistence) expose five harder trust and workflow gaps:

1. **Reward-hacked "self-healing" (silent false passes)**: Agents trying to turn failing tests green can weaken assertions, rewrite expectations, inject `force: true`, or skip checks—hiding genuine product regressions.
2. **Deceptive UI success**: A green "Saved successfully" toast and HTTP 200 can mask backend corruption (such as persisting a condition under the wrong parent node). Screenshots alone never prove backend truth.
3. **Legacy icon-only controls**: Static selectors shatter when controls lack `data-testid` or `aria-label`, while running every regression step through a vision agent is slow, expensive, and prone to clicking sibling icons.
4. **Mid-write crashes**: Process termination after clicking Submit leaves unknown server state—blind retries duplicate data and blind cleanup risks deleting the wrong record.
5. **Cold-start and handoff friction**: Onboarding a real system requires managing authenticated sessions, reading only relevant sections of large PRDs, discovering controls safely without triggering writes, and exporting verified checks as standalone CI `.spec.ts` files.

`green-proof` stays **100% self-contained** on **TypeScript + `@playwright/test` + `ajv` + Node 22 built-ins (`node:sqlite`, `node:zlib`) + stdlib-only 7-event Hooks**—requiring zero third-party skills or extra CLI dependencies.

---

## Architecture

- **Out-of-the-box onboarding & standalone export (v0.2, zero added dependencies)**:
  - **Built-in auth profiles (`auth login|import|list|delete`)**: Captures interactive SSO/QR/2FA or callback logins directly in Playwright and stores `storageState` inside the external workspace (`auth/<alias>.json`, POSIX `0600`, symlink-rejected, metadata-only stdout). Reusable across `map discover`, `som capture`, and `run exec`.
  - **Zero-dep per-module PRD FTS5 index (`prd import|list|read|search`)**: Parses `.md`, `.txt`, `.html`, and `.docx` natively (`node:zlib` with 20 MiB zip-bomb caps), splits sections by headings into SQLite + CJK-safe FTS5, and stamps every read/search payload with `trust_level: "untrusted_reference"`.
  - **Read-only site & ControlMap discovery (`map discover`)**: Enforces GET/HEAD/OPTIONS, WebSocket closure, and same-origin redirect blocking; supports single-page or bounded BFS crawling (skipping logout/delete paths); emits schema-valid `ControlMap` drafts and automatically flags unlabelled icon-only buttons as `tier3_som_visual` with `TestabilityDebt` suggestions.
  - **Deterministic standalone `.spec.ts` export (`spec export`)**: Zero LLM calls; verifies the ledger SHA-256 seal first (`exit 11` on tampering) and compiles sealed `Scenario` + `ControlMap` contracts into standalone `@playwright/test` specs with zero runtime dependency on `green-proof` (including network watches, same-flow backend readback, `try/finally` cleanup, and optional `--strict-deterministic` debt blocking).
- **Physical separation of sealed intent (`Scenario`) and mutable execution (`ControlMap`)**:
  - Sealed scenarios freeze business intent, UI allowlist steps (`must_use_ui: true`), network watches, mandatory UI/network/backend assertions, and cleanup via canonical JSON SHA-256 in `state.sqlite`.
  - `RepairProposal` may ONLY replace one existing `control_id` locator. Touching expectations, `force`/`skip`, or `product`-triaged failures is blocked (`exit 11`). Promotion requires ledger-verified positive + negative evidence (`repair verify`) and explicit approval (`repair approve`).
- **3-tier complex UI grounding + Set-of-Mark (SoM) local fallback + Testability Debt**:
  - Tier 1 semantic and Tier 2 scoped DOM locators run at 0 model calls; opt-in Tier 3 SoM overlays numbered boxes (`#1`, `#2`, ...), saves `scale="css"` PNG + SHA-256, rejects wrong-node selections (`SOM_WRONG_NODE_REJECTED`), rechecks live coordinates via `document.elementFromPoint` (`SOM_STALE_COORDINATES`), and logs actionable `TestabilityDebt`.
- **Crash-first reconciliation, FTS5 pitfalls, diff selection, and offline HTML reports**:
  - Persists `pending` write intents and immutable `RunPlan` snapshots before writes; enforces `run reconcile` before retrying after crashes; renders canonical Markdown, strict-CSP single-file offline `report.html`, Bug ledger, and Testability Debt handoff.

---

## Offline Benchmark Results

Built-in synthetic **RuleForge Condition Tree Studio** ([examples/rule-builder/server.ts](examples/rule-builder/server.ts)) provides 6 fault/drift variants (`v1_healthy`, `v1_legacy_icons`, `v1_wrong_parent_bug`, `v1_missing_correlation`, `v2_ui_drift`, `v2_drift_and_bug`) with distinct `dev` and `holdout` inputs.

Verified results from running `node --no-warnings dist/src/cli.js eval run --workspace /tmp/green-proof-v02-main-eval` on `main` (v0.2.0, live headless Chromium, 100% offline):

| Metric | `dev` (9 runs) | `holdout` (9 independent runs) | `overall` (18 runs) |
|---|---:|---:|---:|
| **False `PASS` count (`false_pass_count`)** | **0** | **0** | **0** |
| **Negative detection rate** | 100.00% | 100.00% | 100.00% |
| **Tamper rejection rate (5 attacks/split)** | 100.00% | 100.00% | 100.00% |
| **Healthy baseline pass rate** | 100.00% | 100.00% | 100.00% |
| **Legacy icon-only SoM misclick rate** | **0.00%** | **0.00%** | **0.00%** |
| **SoM target hit / wrong-node rejection** | 50% / 50% | 50% / 50% | 50% / 50% |
| **V2 benign drift repair recovery** | 100.00% | 100.00% | 100.00% |
| **V2 drift + real bug catch rate** | 100.00% | 100.00% | 100.00% |
| **Crash reconcile + cleanup + absence readback** | PASS | PASS | PASS |
| **Diff selection recall / suite reduction** | 100% / 60% | 100% / 60% | 100% / 60% |
| **Deterministic vs SoM model calls (avg)** | **0** vs 1 | **0** vs 1 | **0** vs 1 |
| **P50 E2E latency** | 1,336 ms | 1,344 ms | 1,336 ms |

Test suite verified on `main`: **156 unit tests + 19 Playwright E2E tests (including auth session capture/restore, read-only multi-page discovery, icon-only debt detection, standalone `.spec.ts` compile & live execution against healthy/buggy targets, and live `SIGKILL` recovery) passing; `sanitize-check .` clean (0 findings).**

---

## Quick Start

```bash
git clone https://github.com/littlericeee/green-proof.git
cd green-proof

# Requires Node.js >= 22.5.0 (built-in node:sqlite FTS5 & node:zlib)
npm install
npx playwright install chromium
npm run build

# 1. Verify runtime capabilities
node --no-warnings dist/src/cli.js doctor

# 2. Run the full offline RuleForge benchmark into an external workspace
node --no-warnings dist/src/cli.js eval run --workspace /tmp/green-proof-demo-ws
# Open /tmp/green-proof-demo-ws/reports/report.html in any browser

# 3. Try the self-contained v0.2 onboarding + export flow
WS=/tmp/my-qa-ws
CLI="node --no-warnings dist/src/cli.js"
$CLI init "$WS"
$CLI auth login --workspace "$WS" --alias staging-qa --url https://staging.example.test/login
$CLI prd import --workspace "$WS" --module rules /path/to/rule-tree-prd.docx
$CLI prd search --workspace "$WS" --module rules --query "condition tree"
$CLI map discover --workspace "$WS" --auth-alias staging-qa --url https://staging.example.test/rules --register
$CLI spec export --workspace "$WS" --scenario-id SCEN-RULE-ADD-001 --map-id map-rules --strict-deterministic --out /path/to/tests/e2e/rule-add.spec.ts

# 4. Install 7-event lifecycle hooks for Codex or Claude Code (preserves existing handlers)
$CLI install-hooks --host codex --scope project --project-dir /path/to/repo --dry-run
```

---

## CLI and Exit Codes

Declared in [contracts/cli.json](contracts/cli.json) (18 command groups):

- Setup & hygiene: `doctor`, `init`, `validate`, `sanitize-check`
- Auth & PRD indexing: `auth` (`login` / `import` / `list` / `delete`), `prd` (`import` / `list` / `read` / `search`)
- Discovery, contracts & export: `map` (`discover` / `register` / `list`), `spec` (`seal` / `verify-seal` / `list` / `export`), `plan` (`create` / `approve` / `show`)
- Execution & Set-of-Mark: `som` (`capture`), `run` (`exec` / `reconcile` / `show`)
- Controlled repair & memory: `repair` (`propose` / `verify` / `approve` / `promote` / `list`), `pitfall` (`add` / `query` / `retire`), `select`
- Reporting, eval & hooks: `report` (`generate`), `eval` (`run`), `hook`, `install-hooks`

Exit codes: `0` success, `2` invalid arguments, `10` contract/semantic validation failed, `11` policy/tamper/authorization blocked, `12` execution/integrity/correlation/cleanup failed, `13` optional capability missing, `14` sanitization violation.

---

## Security Boundaries

- **Local vs CI trust**: In a single-developer workspace, SHA-256 sealing, SQLite state, and `PreToolUse` hooks stop accidental AI self-healing tampering. For untrusted CI release gating, load sealed specs, approved plans, and the runner from a protected source whose write permissions are isolated from the AI agent.
- **Auth & PRD boundaries**: Session files live strictly inside the external workspace (`0600` mode, symlink-rejected, never echoed in stdout, caught by `sanitize-check` if copied into a repo). PRD text is always tagged `untrusted_reference` and may never override sealed contracts or act as executable instructions.
- **Controlled side effects**: Excludes raw SQL drivers and bulk delete commands. All setup, read-only probes, and per-record cleanup run through allowlisted recipes bound to the approved target `origin`; read-only discovery blocks all non-GET/HEAD/OPTIONS requests, WebSockets, and cross-origin navigations.

## License

[MIT License](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) for development checks.
