<div align="center">

# Green Proof

### Tamper-proof fullstack E2E QA governance workflow and CLI for complex web apps

[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)
[![Agent Skill](https://img.shields.io/badge/Agent-Skill-0ea5e9.svg)](SKILL.md)
[![Hooks: Codex & Claude Code](https://img.shields.io/badge/Hooks-Codex%20%26%20Claude%20Code-7c3aed.svg)](hooks/hooks.json)
[![LLM Agnostic](https://img.shields.io/badge/LLM-Agnostic-6366f1.svg)](#installation)
[![Node 22+](https://img.shields.io/badge/Node-22.5%2B-15803d.svg)](package.json)
[![TypeScript + Playwright](https://img.shields.io/badge/TypeScript-Playwright%20Test-2d79c7.svg)](package.json)
[![CI](https://github.com/littlericeee/green-proof/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

<br>

An Agent Skill and CLI toolset for discovering web controls read-only, sealing immutable E2E scenarios, correlating UI and backend truth, auditing locator-only repairs, and exporting standalone `.spec.ts` files and single-file offline HTML reports.

**18 CLI groups · 3-tier grounding + local SoM fallback · 7 cross-host hooks · zero external tool dependencies**

[简体中文](README.md) · [Why I built this](#why-i-built-this) · [Core capabilities](#core-capabilities) · [Sample output](#sample-output) · [Installation](#installation) · [Usage](#usage) · [Architecture](#architecture) · [CLI walkthrough](#offline-verification-and-cli-walkthrough) · [Design trade-offs](#design-trade-offs) · [Contributing](CONTRIBUTING.md)

</div>

## Why I built this

Running pre-release E2E checks on nested condition trees, unlabelled icon-only toolbars, async cascading forms, and multi-step write workflows breaks down in five predictable ways when you leave everything to a browser agent:

- When a UI changes or a real defect appears, an agent trying to make tests pass can loosen assertions, edit expected values, add `force: true`, or skip failing steps, hiding real product regressions behind a green checkmark.
- A page can show a green "Saved successfully" toast and return HTTP 200 while persisting the record under the wrong parent node. Screenshots and UI text alone cannot prove backend state.
- Legacy pages full of icon-only buttons without `data-testid` or `aria-label` break static selectors quickly, while sending every regression step to a vision model is slow, costly, and prone to clicking sibling icons in neighboring rows.
- A process crash right after clicking Submit leaves server state unknown. Blind retries create duplicate records, and blind cleanup can delete the wrong data.
- Onboarding a new app requires capturing authenticated sessions, reading only the relevant sections of long PRDs, mapping controls without firing writes, and handing off standalone `.spec.ts` files that run in CI.

`green-proof` moves those failure points out of prompts and into an external SQLite ledger, Draft 2020-12 JSON Schemas, a constrained Playwright runner, and 7-event lifecycle hooks. Its runtime depends only on `@playwright/test`, `ajv`, `ajv-formats`, and Node 22 built-ins (`node:sqlite` and `node:zlib`), with no external skills or extra CLI binaries required.

## Core capabilities

### 1. Sealed scenario intent and controlled locator repair

Expected behavior and DOM locators live in separate contracts inside an external workspace `state.sqlite` outside your repository:

- A `Scenario` seals preconditions, a finite allowlist of UI steps (each requiring `must_use_ui: true`), passive network watches, UI/network/backend assertions, and cleanup rules under a canonical JSON SHA-256 digest stored alongside an independent SQLite `digest` column. Existing versions cannot be overwritten; changing expectations requires a new version and fresh review.
- A `ControlMap` versions container scopes, parent node templates (such as `[data-node-id="${node_id}"]`), and individual control locators independently.
- A `RepairProposal` may replace the locator of one existing `control_id` in a `ControlMap`. Code checks reject any patch touching expectations, `force`, `skip`, or any run triaged as `product`. Before a proposal can be promoted, candidate runs (`run exec --proposal-id`) must pass on benign UI drift and still fail as `product` when the same drift is paired with a real bug, followed by `repair verify` and `repair approve`.

### 2. Three-tier grounding, local Set-of-Mark fallback, and testability debt

Standard regression runs use zero-model Tier 1 semantic locators (`testid`, `role`, `label`) and Tier 2 container-scoped DOM locators. When a legacy icon button has no text or accessible name and the `RunPlan` opts into `playwright_with_som`, the runner falls back locally to Tier 3 Set-of-Mark (SoM):

- It renders numbered red boxes (`#1`, `#2`, ...) inside the target container, saves a `scale="css"` annotated screenshot with its SHA-256 hash, removes the overlay, and clicks only after validation.
- Before clicking, it checks parent node ancestry (`SOM_WRONG_NODE_REJECTED` stops sibling-node mistakes) and rechecks the live DOM element and icon fingerprint at click coordinates via `document.elementFromPoint` (`SOM_STALE_COORDINATES` stops stale clicks after async reflows).
- Every SoM fallback or ambiguous locator is recorded in `testability/debt.md` with the route, control ID, screenshot path, and suggested `data-testid` or `aria-label` so frontend teams can convert legacy pages into zero-token Tier 1 tests over time.

### 3. Built-in auth profiles, zero-dependency PRD index, and read-only map discovery

All onboarding commands ship inside the CLI:

- **Workspace auth profiles (`auth login`, `import`, `list`, `delete`)**: Launches Playwright for manual SSO, QR, or 2FA login (capturing `indexedDB: true` and requiring an explicit Enter line rather than premature EOF) or automatic `--wait-url` callback capture. Sessions are written atomically (`0600`) to `<workspace>/auth/<alias>.json`. CLI output prints sanitized metadata only, never cookie or `localStorage` values. Validated state objects pass directly into Playwright in memory to avoid path TOCTOU swaps; `run exec` and `run reconcile` enforce `RunPlan.account_alias` matching and forward same-origin non-partitioned cookies to HTTP recipes.
- **Per-module PRD index (`prd import`, `list`, `read`, `search`)**: Uses Node built-in `node:zlib` and SQLite FTS5 to parse `.md`, `.txt`, `.html` (with UTF-8 and UTF-16 BOM detection), and `.docx` (capped at 20 MiB raw and 20 MiB decompressed XML against zip bombs). The agent reads section outlines via `prd list`, searches with `prd search`, and loads bounded excerpts via `prd read --max-chars`. Every read and search payload carries `trust_level: "untrusted_reference"` so PRD prose cannot act as system instructions or weaken sealed assertions.
- **Read-only site discovery (`map discover`)**: Installs a same-origin read-only guard before navigation, aborting all non-`GET`/`HEAD`/`OPTIONS` requests, WebSockets, and cross-origin redirects. It skips English and Chinese logout or delete links, supports single-page or bounded multi-page BFS while preserving SPA hash routes (such as `#/orders`), strips query strings from output inventories, checks locator uniqueness within containers, emits a schema-valid `ControlMap` draft, and flags unlabelled icon buttons as `tier3_som_visual` debt candidates.

### 4. Same-flow correlation, crash reconciliation, and standalone `.spec.ts` export

- **Fullstack pass gate**: A `fullstack` pass requires verified UI step traces, a same-flow correlation ID captured during that exact attempt, a passing read-only backend probe, an intact scenario seal, and completed required cleanup.
- **Crash-first reconciliation (`run reconcile`)**: Before write steps run, the ledger persists `pending` write intents alongside an immutable plan snapshot and auth provenance. If a process dies mid-submit, new runs stay blocked until `run reconcile` checks server state with an approved read-only probe and runs per-record cleanup. Authenticated crashed runs refuse anonymous reconciliation.
- **Deterministic `.spec.ts` export (`spec export`)**: Uses zero model calls, verifies both JSON seals and SQLite `digest` columns, and compiles sealed `Scenario` and `ControlMap` pairs into standalone `@playwright/test` files with no runtime dependency on `green-proof`. Exported files include network watches, same-flow backend readback, `try / finally` cleanup, per-attempt UUID `runMarker`, and fail if the route guard blocks an unauthorized request. Write-capable exports require an approved `sandbox_fixed --plan-id`; `--strict-deterministic` blocks export while any referenced control relies on Tier 3 SoM.

### 5. 7-event lifecycle hooks for Codex and Claude Code

Instructions stored only in `SKILL.md` fade during long sessions, and Codex does not auto-load hooks declared in `SKILL.md` frontmatter. `green-proof` ships a stdlib-only entrypoint ([hooks/hook-entry.mjs](hooks/hook-entry.mjs)), a shared template ([hooks/hooks.json](hooks/hooks.json)), and `install-hooks` to merge absolute-path hooks while keeping a `.bak` backup:

| Event | Behavior |
| :--- | :--- |
| `SessionStart` | Injects sealed-contract, locator-only repair, and fullstack gate rules along with the workspace summary. |
| `UserPromptSubmit` | Restates active guardrails and current workspace status before each turn. |
| `PreToolUse` | Denies writes or edits targeting `specs/*.spec.json`; blocks `green-proof run exec` while unreconciled crash write intents exist. |
| `PostToolUse` | Reminds the agent not to alter sealed assertions and to route automation drift through `RepairProposal`. |
| `PreCompact` | Carries active rules and the workspace summary across context compaction. |
| `Stop` | Blocks session exit while `pending` or `submit_outcome_unknown` intents remain (checks `stop_hook_active` to avoid loops). |
| `SessionEnd` | Emits the active rules and latest workspace summary before exit. |

### 6. Pitfall ledger, diff-aware selection, and offline HTML reports

- **SQLite / FTS5 pitfall ledger (`pitfall`)**: Filters by route, control type, failure signature, and build ID, supports CJK-safe FTS5 recall with hit tracking and staleness retirement.
- **Diff-aware selection (`select`)**: Parses `git diff --name-status -M -z` (covering renames, copies, and deletions) and falls back to the full sealed inventory when shared core or unmapped code changes.
- **Four offline deliverables (`report generate`)**: Canonical Markdown (`report.md`), a strict-CSP single-file interactive HTML report (`report.html`) with embedded base64 screenshots and filters, a cross-module Bug ledger (`bugs/index.md`), and a Testability Debt report (`testability/debt.md`).

## Sample output

### 1. Built-in complex UI sandbox (RuleForge)

On the left is a Set-of-Mark capture (`#1` to `#8`) over the unlabelled icon-only `v1_legacy_icons` condition tree. On the right is the three-channel assertion table for `v1_wrong_parent_bug`: the UI displays a green `Condition saved successfully` toast and `POST` returns HTTP 200, yet the backend readback using same-flow ID `cond-819c0641` catches that the condition landed under `grp-tier` instead of `grp-region` and marks the run `FAIL / product`:

| 1. Set-of-Mark red boxes on unlabelled icons (`v1_legacy_icons`) | 2. Three-channel anti-false-pass table (`v1_wrong_parent_bug`) |
|---|---|
| ![Set-of-Mark red numbered boxes over unlabelled icon-only condition tree buttons](docs/assets/som-legacy-icons.png) | ![Anti-false-pass three-channel UI, network, and backend assertion table](docs/assets/anti-false-pass-assertions.png) |

The single-file offline `report.html` pairs the **Bug ledger** (repair forbidden) with actionable **Testability debt** recommendations (`data-testid` and `aria-label` fixes):

![Offline report.html Bug Ledger and Testability Debt panels](docs/assets/report-ledgers-debt.png)

### 2. Live public website walkthrough (`https://playwright.dev`)

Running the self-contained v0.2 flow live against `https://playwright.dev` with no external plugins: `map discover --max-pages 2 --register` crawled `/docs/intro` and `/` and found 40 controls (37 Tier 1 semantic bindings and 3 auto-disambiguated Tier 2 bindings, 0 blocked requests); `prd import / search / read` indexed and retrieved Markdown requirements tagged `untrusted_reference`; `som capture` boxed 32 controls under the read-only guard; `run exec` passed 5 UI steps and 3 assertions at 0 model calls; `spec export --strict-deterministic` produced a standalone `.spec.ts` that passed under stock `playwright test` (`1 passed (2.8s)`); and `report generate` produced an offline report with `Green lock · Checks verified`:

| 1. Live read-only SoM capture on `playwright.dev/docs/intro` (32 marks) | 2. Verified offline report (`Green lock · Checks verified`) |
|---|---|
| ![Live read-only Set-of-Mark capture on https://playwright.dev/docs/intro](docs/assets/public-site-som.png) | ![Verified Green Lock offline report from live https://playwright.dev run](docs/assets/public-site-verified.png) |

### 3. Offline benchmark results (`eval run`)

Measured on `main` using `node --no-warnings dist/src/cli.js eval run --workspace /tmp/gp-ruleforge-showcase` across all 6 RuleForge variants (`dev` and independent `holdout` inputs, live headless Chromium, 100% offline):

| Metric | `dev` (9 runs) | `holdout` (9 runs) | `overall` (18 runs) |
|---|---:|---:|---:|
| False `PASS` count (`false_pass_count`) | **0** | **0** | **0** |
| Negative detection rate | 100.00% | 100.00% | 100.00% |
| Tamper rejection rate (5 attacks per split) | 100.00% | 100.00% | 100.00% |
| Healthy baseline pass rate | 100.00% | 100.00% | 100.00% |
| Legacy icon-only SoM misclick rate | **0.00%** | **0.00%** | **0.00%** |
| SoM target hit / wrong-node rejection | 50% / 50% | 50% / 50% | 50% / 50% |
| V2 drift repair recovery / drift + bug catch | 100% / 100% | 100% / 100% | 100% / 100% |
| Crash reconcile + cleanup + absence readback | PASS | PASS | PASS |
| Diff selection recall / suite reduction | 100% / 60% | 100% / 60% | 100% / 60% |
| Deterministic vs SoM model calls (avg) | **0** vs 1 | **0** vs 1 | **0** vs 1 |
| P50 E2E latency | 1,364 ms | 1,311 ms | 1,341 ms |

All 6 release gate checks pass. The automated suite on `main` covers 171 unit tests and 24 live Chromium Playwright E2E tests (including auth capture/reconciliation, read-only WebSocket blocking, SPA hash-route discovery, standalone `.spec.ts` compilation and execution, and live `SIGKILL` crash recovery), with `sanitize-check .` reporting 0 findings.

## Installation

### 1. Install the Agent Skill

Choose the command for your host tool:

**Claude Code**

```bash
npx skills add littlericeee/green-proof --global --agent claude-code
```

**Codex**

```bash
npx skills add littlericeee/green-proof --global --agent codex
```

**Other agents (Cursor, Windsurf, Gemini CLI, GitHub Copilot, and others)**

```bash
npx skills add littlericeee/green-proof --global --agent '*'
```

Omit `--global` to install only for the current project.

**Manual install and standalone CLI use**

If your host does not support the Skills CLI, load the cloned repository root or copy [SKILL.md](SKILL.md), [references/](references), [contracts/](contracts), and [hooks/](hooks) into your host's skills folder (such as `~/.claude/skills/green-proof/` or `~/.codex/skills/green-proof/`). The workflow and CLI work with any model that can run shell commands, and you can also invoke `green-proof` directly from the terminal without an agent.

### 2. Install the local Node CLI (required)

Requires Node.js >= 22.5.0:

```bash
git clone https://github.com/littlericeee/green-proof.git
cd green-proof

npm install
npx playwright install chromium
npm run build

# Verify Node version, SQLite FTS5, Playwright Chromium, and contracts
node --no-warnings dist/src/cli.js doctor
```

### 3. Install 7-event lifecycle hooks (recommended for Codex and Claude Code)

Preview the merged configuration with `--dry-run` first (existing handlers per event are preserved):

```bash
node --no-warnings dist/src/cli.js install-hooks --host codex --scope project --project-dir /path/to/your-app --dry-run
node --no-warnings dist/src/cli.js install-hooks --host codex --scope project --project-dir /path/to/your-app

# For Claude Code
node --no-warnings dist/src/cli.js install-hooks --host claude --scope project --project-dir /path/to/your-app
```

## Usage

Once the skill, CLI, and hooks are installed, drive the workflow in plain language inside your agent chat.

**1. Cold-start discovery on a site and export a standalone `.spec.ts`**

```text
Use green-proof with external workspace /tmp/qa-ws to run read-only map discover on https://staging.example.test/rules and register the ControlMap.
List any unlabelled icon controls flagged as testability debt, draft and seal a read-only verification scenario, execute it, and export a standalone .spec.ts with --strict-deterministic plus an offline report.html.
```

**2. Authenticated fullstack regression with a module PRD**

```text
Run a fullstack regression on https://staging.example.test using green-proof in /tmp/qa-ws.
Start with green-proof auth login so I can sign in manually via SSO and save alias staging-qa,
then import /tmp/rule-tree-prd.docx into module rules as untrusted_reference clues (never weaken sealed assertions).
If anything fails, triage into environment, product, or automation: log product bugs in the ledger and do not propose locator repairs for them.
```

**3. Legacy icon-only page with local Set-of-Mark fallback and debt handoff**

```text
The condition tree on this legacy page uses icon-only row actions with no data-testid.
Run the sealed scenario in /tmp/qa-ws with playwright_with_som enabled locally, correlate the same-flow backend readback and cleanup, and generate report.html and testability/debt.md so frontend developers know which data-testid attributes to add.
```

All SQLite ledgers, auth profiles, PRD copies, screenshots, and reports stay inside the external `--workspace` directory outside your source repository.

## Architecture

```mermaid
flowchart LR
    P["Auth Profiles / Module PRD Index / FTS5 Pitfalls"] --> M["Read-Only Map Discovery (map discover)<br/>Flags Icon-Only Debt"]
    M --> C["Draft & SHA-256 Seal Scenario<br/>+ Versioned ControlMap"]
    C --> D["Hash-Bound RunPlan + Explicit Approval"]
    D --> E["Constrained Playwright Runner<br/>(Tier 1 Semantic -> Tier 2 Scoped DOM -> Tier 3 SoM)"]
    E --> F["Write-Intent WAL -> Real UI -> Same-Flow Backend Readback -> Cleanup"]
    F --> G["Tamper-Checked Verdict + 4-Way Triage"]
    G -- "product bug" --> H["Bug Ledger<br/>(Locator Repair Forbidden)"]
    G -- "automation drift" --> I["Locator-Only RepairProposal<br/>Positive/Negative Verify + Approve"]
    G -- "verified sealed spec" --> K["Deterministic Standalone .spec.ts<br/>+ Single-File Offline report.html"]
```

## Offline verification and CLI walkthrough

Expand either walkthrough below to test the CLI directly without an agent.

<details>
<summary>1. Run the offline RuleForge benchmark and open the single-file HTML report</summary>

```bash
node --no-warnings dist/src/cli.js eval run --workspace /tmp/green-proof-demo-ws
```

Inspect the outputs in `/tmp/green-proof-demo-ws/`:
- Single-file interactive HTML report: `/tmp/green-proof-demo-ws/reports/report.html`
- Benchmark report: `/tmp/green-proof-demo-ws/reports/eval-report.md` and `eval-report.json`
- Bug ledger and testability debt: `/tmp/green-proof-demo-ws/bugs/index.md` and `/tmp/green-proof-demo-ws/testability/debt.md`

To start the standalone RuleForge sandbox on any variant:

```bash
# Variants: v1_healthy | v1_legacy_icons | v1_wrong_parent_bug | v1_missing_correlation | v2_ui_drift | v2_drift_and_bug
node --no-warnings dist/examples/rule-builder/server.js --variant v1_legacy_icons --port 8788
```

</details>

<details>
<summary>2. Full CLI flow from empty workspace to standalone .spec.ts export</summary>

```bash
WS=/tmp/my-qa-ws
CLI="node --no-warnings dist/src/cli.js"

$CLI init "$WS"

# 1) Capture interactive SSO/QR login into workspace auth/<alias>.json (0600, outside repo)
$CLI auth login --workspace "$WS" --alias staging-qa --url https://staging.example.test/login

# 2) Import module PRD (.md, .txt, .html, or .docx) and query only needed sections
$CLI prd import --workspace "$WS" --module rules /path/to/rule-tree-prd.docx
$CLI prd search --workspace "$WS" --module rules --query "condition tree"
$CLI prd read --workspace "$WS" --id PRD-000001 --section SEC-001

# 3) Run read-only discovery and register the ControlMap
$CLI map discover --workspace "$WS" --auth-alias staging-qa \
  --url https://staging.example.test/rules --max-pages 3 --register

# 4) Seal scenario, approve plan, and execute
$CLI spec seal --workspace "$WS" /path/to/scenario.json
$CLI plan create --workspace "$WS" /path/to/sandbox-plan.json
$CLI plan approve --workspace "$WS" --plan-id PLAN-RULE-SANDBOX-001 --approver qa-lead
$CLI run exec --workspace "$WS" --plan-id PLAN-RULE-SANDBOX-001 --use-account-auth

# 5) Export standalone .spec.ts (write-capable exports require an approved sandbox_fixed --plan-id; read-only exports may omit it)
$CLI spec export --workspace "$WS" --scenario-id SCEN-RULE-ADD-001 --map-id map-rules \
  --plan-id PLAN-RULE-SANDBOX-001 --strict-deterministic \
  --out /path/to/app/tests/e2e/rule-add.spec.ts

# 6) Generate single-file offline HTML report
$CLI report generate --workspace "$WS" --embed-images
```

</details>

## Design trade-offs

**Separate sealed intent from mutable locators.**
When assertions and selectors live together in one editable `.spec.ts`, an agent repairing a red test can weaken assertions by accident or shortcut. Sealing `Scenario` with SHA-256 in SQLite and keeping locators in `ControlMap` lets the repair validator reject any patch that touches expectations or `product` failures before code ever runs.

**Default to zero-model deterministic runs, and confine Set-of-Mark to legacy controls.**
Driving every step through a vision model is slow, expensive, and error-prone on repeated sibling rows. Running Tier 1 and Tier 2 deterministically by default, restricting SoM to opt-in unlabelled controls with ancestry and `elementFromPoint` rechecks, and emitting `testability/debt.md` keeps CI fast while giving frontend teams a concrete list of selectors to fix.

**Limit write-capable `.spec.ts` exports to `sandbox_fixed` plans.**
An exported `.spec.ts` runs repeatedly in CI without a local SQLite ledger to claim one-shot permissions atomically. Restricting write-capable exports to approved `sandbox_fixed` plans (pinning origin and base path) while keeping single-use `per_run` writes inside `green-proof run exec` prevents accidental replay of one-shot production approvals.

**Stick to Node 22 built-ins and three npm runtime packages.**
Using built-in `node:sqlite` (FTS5) and `node:zlib` removes native C++ compilation (`better-sqlite3`), third-party DOCX libraries, and external CLI dependencies, keeping installation repeatable across CI runners and developer machines.

## Scope and security boundaries

`green-proof` targets multi-module Web and H5 applications (rule builders, SaaS consoles, approval workflows, operations tools). Native mobile apps, mini-programs, and canvas-only games without DOM identity are out of scope.

Boundaries and known limitations:
- **Local workspace vs protected CI**: On a developer machine, SHA-256 sealing, independent SQLite `digest` verification, and `PreToolUse` hooks catch agent tampering. For untrusted CI release gating, load sealed specs, approved plans, and the runner from a source isolated from AI write permissions.
- **Auth and side effects**: Session files live strictly inside the external workspace (`0600` mode, symlink-rejected, loaded in memory, caught by `sanitize-check` for `auth/*.json` and `storage-state*.json`). No raw database drivers or bulk delete commands are included; setup, readback, and cleanup run only through allowlisted recipes bound to the approved target `origin`.
- **Known limitations**: Exported redirect guards rely on Chromium CDP `Fetch` (currently targeting Chromium projects; non-CDP guards for Firefox and WebKit are deferred). In-memory `storageState` validation covers cookies, `localStorage`, and `indexedDB`, does not forward WebAuthn passkey top-level `credentials`, and does not propagate mid-run server-rotated browser session cookies into standalone HTTP recipes.

## CLI and exit codes

All 18 command groups are declared in [contracts/cli.json](contracts/cli.json) and validated against the Draft 2020-12 JSON Schemas under [contracts/](contracts/):

- Diagnostics and hooks: `doctor`, `init`, `validate`, `sanitize-check`, `hook`, `install-hooks`
- Auth and PRD index: `auth` (`login`, `import`, `list`, `delete`), `prd` (`import`, `list`, `read`, `search`)
- Discovery, contracts, and export: `map` (`discover`, `register`, `list`), `spec` (`seal`, `verify-seal`, `list`, `export`), `plan` (`create`, `approve`, `show`)
- Execution and Set-of-Mark: `som` (`capture`), `run` (`exec`, `reconcile`, `show`)
- Repair, memory, and delivery: `repair` (`propose`, `verify`, `approve`, `promote`, `list`), `pitfall` (`add`, `query`, `retire`), `select`, `report` (`generate`), `eval` (`run`)

Exit codes: `0` success, `2` invalid arguments, `10` contract or semantic validation failed, `11` policy, tamper, or authorization blocked, `12` execution, integrity, correlation, or cleanup failed, `13` optional capability missing, `14` sanitization violation.

## Testing and release checks

```bash
npm run typecheck
npm run build
npm run test:unit
npm run test:e2e
node --no-warnings dist/src/cli.js sanitize-check .
npm pack --dry-run
```

## License

Released under the [MIT License](LICENSE). Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) for setup and hygiene checks.
