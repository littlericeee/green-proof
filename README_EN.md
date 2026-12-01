<div align="center">

# Green Proof

### Tamper-proof fullstack E2E QA governance workflow and CLI for complex web apps

[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](LICENSE)
[![Agent Skill](https://img.shields.io/badge/Agent-Skill-0ea5e9.svg)](SKILL.md)
[![Hooks: Codex & Claude Code](https://img.shields.io/badge/Hooks-Codex%20%26%20Claude%20Code-7c3aed.svg)](hooks/hooks.json)
[![LLM Agnostic](https://img.shields.io/badge/LLM-Agnostic-6366f1.svg)](#installation)
[![Node 22.13+](https://img.shields.io/badge/Node-22.13%2B-15803d.svg)](package.json)
[![TypeScript + Playwright](https://img.shields.io/badge/TypeScript-Playwright%20Test-2d79c7.svg)](package.json)
[![CI](https://github.com/littlericeee/green-proof/actions/workflows/ci.yml/badge.svg)](.github/workflows/ci.yml)

<br>

An Agent Skill and CLI toolset for read-only web exploration, sealed acceptance contracts, fullstack truth verification with controlled locator repairs, standalone Playwright exports, and single-file offline reports.

**19 CLI groups · interactive read-only explore · 3-tier grounding + local visual fallback · 7 cross-host hooks · zero external dependencies**

[简体中文](README.md) · [Why I built this](#why-i-built-this) · [How it differs](#how-it-differs-from-typical-ai-browser-testing) · [Core capabilities](#core-capabilities) · [Sample output](#sample-output) · [Installation](#installation) · [Usage](#usage) · [Design trade-offs](#design-trade-offs) · [Contributing](CONTRIBUTING.md)

</div>

## Why I built this

Running pre-release E2E checks on rule engines, approval consoles, nested condition trees, or internal admin apps breaks down in five predictable ways when driven by prompts alone:

- When a UI shifts or a real defect appears, an agent trying to make tests pass often weakens assertions, edits expected values, or skips failing steps, turning real bugs into false passes.
- A page can show a green "Saved successfully" toast and return HTTP 200 while persisting the record under the wrong parent node. Screenshots alone cannot prove backend state.
- Legacy pages are full of unlabelled icon-only buttons. Static selectors break easily, while routing every click through a vision model is slow, costly, and prone to clicking sibling rows.
- When a process crashes after clicking Submit or cleanup fails, server state becomes uncertain. Blind retries create duplicates, and blind cleanup can wipe the wrong record.
- Onboarding a new app still means dealing with SSO logins, reading long PRDs, clicking through tabs and modals to map controls, and turning verified flows into clean CI specs.

`green-proof` moves those failure points out of prompts and into an external ledger, structured contracts, a constrained Playwright runner, and lifecycle hooks. Runtime dependencies stay limited to Playwright Test, a JSON Schema validator, and Node 22.13+ built-ins.

## How it differs from typical AI browser testing

| Dimension | Typical browser agent / self-healing script | `green-proof` |
|---|---|---|
| **Handling red tests** | Edits the test file directly, often relaxing assertions and hiding bugs | Splits acceptance intent from DOM locators; sealed scenarios are immutable, repairs touch only one control locator, and promotion requires positive/negative proof + approval |
| **Defining a pass** | Trusts UI toasts or screenshots | Correlates real UI actions, network watches, read-only backend readbacks, and per-record cleanup on the same flow |
| **Unlabelled icon UIs** | Static selectors break; full vision loops are slow and misclick siblings | Defaults to zero-model semantic and container locators, falls back locally on opt-in legacy icons, and hands frontend teams a debt list |
| **Crashed writes** | Retries leave duplicates or blind cleanup deletes the wrong row | Logs write intent first; crashes or failed cleanup lock new runs until a read-only probe confirms state and cleanup succeeds |
| **Cold-start mapping** | Static link crawling misses tabs and modals; open agents risk writes | Runs a persistent read-only explore session across CLI turns with dual-layer write guards and automatic redaction |

## Core capabilities

### 1. Sealed acceptance intent and controlled locator repair

`green-proof` separates "what the feature must do" from "where each button lives" inside an external workspace outside your source repo.

- **Immutable sealed scenarios**: Once sealed, steps, assertions, and cleanup rules cannot be overwritten in place. Changing expectations requires a new version and review. Four valid starter templates ship ready to adapt.
- **Four-way triage before any repair**: Failures classify into environment, product, automation, or unknown. Product defects go straight to the Bug ledger, and locator repair is blocked in code.
- **Locator-only repair with positive/negative proof**: Proposals may replace only one existing control locator and reject any raw payload touching assertions. Promotion requires passing benign UI drift while still catching a real bug paired with that drift, plus explicit approval.

### 2. Fullstack pass gate, write-intent logging, and crash reconciliation

No green checkmark from screenshots alone, and no blind retries after an interrupted write.

- **Four-way same-flow proof**: Fullstack pass requires verified UI steps, a same-flow business key captured during that exact attempt, a passing read-only backend readback, and synchronous cleanup. Negative visibility checks inspect all matched elements rather than only the first.
- **Authorization and concurrency guards**: External plans always have pre-filled approvals cleared, and approval binds scope mode and expiration. WebSockets stay blocked on every run, and browser HTTP writes only pass inside an active persisted write step so silent autosaves cannot bypass the ledger.
- **Reconcile before retrying**: Setup seeding and UI submits record write intent first while keeping server business keys separate from run markers. Crashes or failed cleanup block new runs until an approved read-only probe confirms state, verifies the original account identity, and completes cleanup.

### 3. Interactive read-only exploration and tiered grounding

Explore complex dynamic screens deeply while keeping daily regressions fast and zero-model.

| Layer / Stage | How it works | Problem solved |
|---|---|---|
| **Interactive read-only explore** | A lightweight supervisor keeps one guarded browser alive via a signed local command queue across turns to open tabs, modals, lazy trees, and read-only filters, with idle auto-shutdown | Reaches controls static crawling misses while dual-layer guards block writes, fold huge tables, redact PII, and leave formal test ledgers untouched |
| **Tier 1 / 2 standard runs** | Resolves test IDs, accessible roles, labels, and container-scoped DOM locators | Zero external model calls, fast and deterministic for routine regressions |
| **Tier 3 local visual fallback** | Opt-in on unlabelled legacy icons only; enforces unique container, parent node ancestry, live coordinate checks, and isolated canvas capture in private mode | Handles legacy icon toolbars at zero external model cost without clicking sibling rows or leaking off-scope pixels |
| **Testability debt handoff** | Logs every visual fallback or ambiguous match with route, control, screenshot, and suggested test ID | Helps frontend teams retire fragile selectors so suites get faster and sturdier over time |

### 4. Out-of-the-box onboarding and delivery toolkit

Everything from login to CI export ships inside the CLI with zero extra plugins:

| Capability | What it does |
|---|---|
| **Static read-only crawl** | Scans multiple same-origin pages (preserving SPA client-side routes), deduplicates repeated row templates before control caps, and flags icon-only debt |
| **Built-in auth profiles** | Captures manual SSO/QR or callback logins into private files outside your repo, prints metadata only, and refreshes live cookies for backend probes and cleanup |
| **Per-module PRD index** | Parses Markdown, plain text, HTML, and Word (`.docx`) natively for English and Chinese search; tags excerpts as untrusted reference |
| **Generic REST recipes** | Built-in JSON seed, read-only probe, and per-record delete shared across runner and exports, preventing collection wipes and unconfirmed async deletes |
| **Standalone `.spec.ts` export** | Compiles verified sealed scenarios into zero-model `@playwright/test` files with zero runtime dependency on `green-proof` |
| **Pitfall ledger & diff selection** | Local full-text pitfall recall by route/build; Git diff selection falls back to the full sealed suite on shared core or unmapped changes |
| **Single-file offline reports** | Generates Markdown, a strict-CSP interactive HTML report with integrity-checked embedded screenshots, a Bug ledger, and a Testability Debt handoff |

### 5. 7-event lifecycle hooks for Codex and Claude Code

Prompt rules fade over long sessions. `green-proof` ships a Node-stdlib-only entrypoint ([hooks/hook-entry.mjs](hooks/hook-entry.mjs)) and one-command installer that keeps a first-run backup and prints only a redacted summary:

| Event | Action |
| :--- | :--- |
| `SessionStart` / `UserPromptSubmit` | Injects or restates sealed-contract, locator-only repair, and fullstack rules with current workspace status. |
| `PreToolUse` | Allows read-only inspection of sealed files, blocks edits/deletes targeting sealed specs or the ledger, and blocks new runs while unreconciled or pending-cleanup intents remain. |
| `PostToolUse` | Reminds the agent not to modify assertions and to route drift through locator-only repairs. |
| `PreCompact` / `SessionEnd` | Carries active rules and workspace status across compaction or session exit. |
| `Stop` | Blocks early exit while unreconciled or pending-cleanup write intents remain (loop-safe). |

## Sample output

### 1. Built-in complex UI sandbox (RuleForge)

Left: local numbered visual grounding (`#1`–`#8`) on the unlabelled icon-only condition tree. Right: three-channel assertion table on `v1_wrong_parent_bug`, where UI shows a green success toast and HTTP 200, yet same-flow backend readback catches the wrong parent group and flags `FAIL / product`:

| Numbered visual grounding on legacy icons (`v1_legacy_icons`) | Three-channel anti-false-pass table (`v1_wrong_parent_bug`) |
|---|---|
| ![Set-of-Mark red numbered boxes over unlabelled icon-only condition tree buttons](docs/assets/som-legacy-icons.png) | ![Anti-false-pass three-channel UI, network, and backend assertion table](docs/assets/anti-false-pass-assertions.png) |

The single-file offline report pairs the **Bug ledger** (repair forbidden) with frontend **Testability debt** fixes:

![Offline report.html Bug Ledger and Testability Debt panels](docs/assets/report-ledgers-debt.png)

### 2. Live public website walkthrough (`https://playwright.dev`)

Full self-contained run against `https://playwright.dev` with no external plugins: static read-only crawl mapped 40 controls across 2 pages (0 blocked requests) → Markdown PRD indexed and queried → read-only visual capture boxed 32 marks → zero-model execution passed 5 UI steps and 3 assertions → strict deterministic export passed directly under stock `playwright test` (`1 passed, 2.8s`) → offline report rendered `Green lock · Checks verified`:

| Live read-only visual capture (`playwright.dev/docs/intro`, 32 marks) | Verified offline report (`Green lock · Checks verified`) |
|---|---|
| ![Live read-only Set-of-Mark capture on https://playwright.dev/docs/intro](docs/assets/public-site-som.png) | ![Verified Green Lock offline report from live https://playwright.dev run](docs/assets/public-site-verified.png) |

### 3. Offline benchmark baseline (`eval run`)

Measured across all 6 RuleForge variants on independent `dev` (9 runs) and `holdout` (9 runs) splits in live headless Chromium (100% offline, 6 / 6 release gates passing):

| Core benchmark metric | `dev` | `holdout` | `overall` |
|---|---:|---:|---:|
| False `PASS` count | **0** | **0** | **0** |
| Negative & 5-class tamper rejection rate | 100% | 100% | 100% |
| Legacy icon-only visual misclick rate | **0.00%** | **0.00%** | **0.00%** |
| Drift repair recovery / drift + bug catch | 100% / 100% | 100% / 100% | 100% / 100% |
| Crash reconcile + cleanup + absence readback | PASS | PASS | PASS |
| Deterministic / built-in local visual model calls | **0** / **0** | **0** / **0** | **0** / **0** |
| P50 E2E latency | 1,450 ms | 1,635 ms | 1,561 ms |

Automated verification covers 196 unit tests and 37 live Chromium Playwright E2E tests, 0 sanitization findings, plus an offline consumer tarball installation smoke check in CI.

## Installation

### 1. Install the Agent Skill

```bash
# Claude Code
npx skills add littlericeee/green-proof --global --agent claude-code

# Codex
npx skills add littlericeee/green-proof --global --agent codex

# Other agents (Cursor, Windsurf, Gemini CLI, GitHub Copilot, and others)
npx skills add littlericeee/green-proof --global --agent '*'
```

Omit `--global` to install only for the current project. If your host does not support Skills CLI, load the cloned repo or copy [SKILL.md](SKILL.md), [references/](references), [contracts/](contracts), [templates/](templates), and [hooks/](hooks) into your host's skills directory.

### 2. Install the local Node CLI (required, Node >= 22.13.0)

```bash
git clone https://github.com/littlericeee/green-proof.git
cd green-proof

npm install
npx playwright install chromium
npm run build
npm link

green-proof doctor
green-proof --help
```

If you skip `npm link`, run `node --no-warnings /path/to/green-proof/dist/src/cli.js <command>`. Every subcommand supports `--help` and rejects unknown options.

### 3. Install 7-event hooks (recommended for Codex and Claude Code)

```bash
green-proof install-hooks --host codex --scope project --project-dir /path/to/your-app --dry-run
green-proof install-hooks --host codex --scope project --project-dir /path/to/your-app

# For Claude Code
green-proof install-hooks --host claude --scope project --project-dir /path/to/your-app
```

## Usage

**1. Interactive read-only exploration on a multi-tab app, exporting a draft map and GET suggestions**

```text
Use green-proof explore with external workspace ~/.green-proof-ws on https://staging.example.test/rules.
Open tabs, expand lazy tree nodes, and open the detail drawer; use explore som for any unlabelled icon buttons.
Finish with explore export --register to save the draft control map and read-only GET watch suggestions, then close the session.
```

**2. Authenticated fullstack regression with a module PRD and starter templates**

```text
Run a fullstack regression on https://staging.example.test in ~/.green-proof-ws.
Start with green-proof auth login so I can sign in via SSO as staging-qa, then import /tmp/rule-tree-prd.docx as external reference.
Draft and seal the scenario from templates/scenario.template.json using built-in generic REST recipes for seed, readback, and cleanup.
Triage any failure into environment, product, or automation; log product bugs and never propose locator repairs for them.
```

**3. Legacy icon-only page with local visual fallback, CI export, and debt handoff**

```text
The condition tree on this legacy page uses icon-only row actions with no test IDs.
Run the sealed scenario in ~/.green-proof-ws with local visual fallback enabled, export verified semantic flows to tests/e2e/ via spec export --strict-deterministic, and generate the offline HTML report and frontend debt handoff.
```

All ledgers, explore sessions, auth profiles, PRD copies, screenshots, and reports stay inside `--workspace` outside your repository.

## Architecture

```mermaid
flowchart LR
    P["Auth Profiles / Module PRD / Pitfall Ledger"] --> M["Interactive Explore / Static Crawl<br/>Privacy Redaction + Cropped Marks + Draft Watches"]
    M --> C["Draft from Templates & Seal Scenario<br/>+ Versioned Control Map"]
    C --> D["Scope-Bound Plan + Explicit Approval"]
    D --> E["Constrained Playwright Runner<br/>(Semantic -> Scoped DOM -> Local Visual)"]
    E --> F["Write Intent -> Real UI -> Backend Readback -> Cleanup"]
    F --> G["Tamper-Checked Verdict + 4-Way Triage"]
    G -- "product bug" --> H["Bug Ledger (Repair Forbidden)"]
    G -- "automation drift" --> I["Locator-Only Repair + Dual Proof"]
    G -- "verified scenario" --> K["Standalone .spec.ts + Offline Report"]
```

## Offline verification and CLI walkthrough

<details>
<summary>1. Run the offline RuleForge benchmark and open the single-file HTML report</summary>

```bash
green-proof eval run --workspace /tmp/green-proof-demo-ws
```

Outputs under `/tmp/green-proof-demo-ws/`:
- Offline reports: `reports/report.html`, `reports/eval-report.md`, `reports/eval-report.json`
- Bug ledger and testability debt: `bugs/index.md`, `testability/debt.md`

Start any RuleForge fault variant locally:

```bash
# Variants: v1_healthy | v1_legacy_icons | v1_wrong_parent_bug | v1_missing_correlation | v2_ui_drift | v2_drift_and_bug
node --no-warnings dist/examples/rule-builder/server.js --variant v1_legacy_icons --port 8788
```

</details>

<details>
<summary>2. Validate starter templates and run interactive explore + seal + export</summary>

```bash
WS=/tmp/gp-quickstart-ws
mkdir -p "$WS" && chmod 700 "$WS"
green-proof init "$WS"

# 1) Validate shipped starter templates
green-proof validate --kind scenario templates/scenario.template.json
green-proof validate --kind run-plan templates/run-plan.template.json
green-proof validate --kind repair-proposal templates/repair-proposal.template.json

# 2) Start local sandbox, explore interactively across CLI turns, and register the map
node --no-warnings dist/examples/rule-builder/server.js --variant v1_healthy --port 8789 &
SRV_PID=$!

green-proof explore open --workspace "$WS" --url http://127.0.0.1:8789/ --session-id demo
green-proof explore snapshot --workspace "$WS" --session demo
green-proof explore export --workspace "$WS" --session demo --snapshot 2 --register
green-proof explore close --workspace "$WS" --session demo
kill "$SRV_PID"

# 3) Full write-capable execution and standalone export on a target app
green-proof auth login --workspace "$WS" --alias staging-qa --url https://staging.example.test/login
green-proof spec seal --workspace "$WS" /path/to/scenario.json
green-proof plan create --workspace "$WS" /path/to/sandbox-plan.json
green-proof plan approve --workspace "$WS" --plan-id PLAN-ID --approver qa-lead
green-proof run exec --workspace "$WS" --plan-id PLAN-ID --use-account-auth
green-proof spec export --workspace "$WS" --scenario-id SCEN-ID --map-id MAP-ID \
  --plan-id PLAN-ID --strict-deterministic --out /path/to/app/tests/e2e/flow.spec.ts
green-proof report generate --workspace "$WS" --embed-images
```

</details>

## Design trade-offs

- **Enforce AI guardrails in deterministic code instead of hoping prompts hold.** Splitting sealed intent from mutable locators lets the agent explore and diagnose freely while keeping release gates locked mechanically.
- **Tier grounding by cost and reliability, then feed debt back to frontend.** Defaulting to zero-model locators, isolating local visual fallback to legacy icons, and tracking testability debt makes suites faster and sturdier over time.
- **Keep interactive exploration read-only without exposing local browser control ports.** A supervisor owning the browser plus a signed local command queue, optimistic revision locking, idempotent request IDs, and idle auto-shutdown keeps exploration isolated from formal test state.
- **Separate repeatable sandbox exports from single-use live runs.** Write-capable `.spec.ts` exports require approved repeatable sandbox plans pinned to origin and base path, keeping single-use live approvals inside the ledger-locked runner.
- **Stay lightweight on Node 22.13+ built-ins.** Skipping native C++ bindings, external Word parsers, and companion browser plugins keeps installation predictable across laptops and CI runners.

## Scope, security boundaries, and CLI reference

Targets multi-module Web and H5 apps (rule builders, SaaS consoles, approval flows, operations tools); excludes native apps, mini-programs, and canvas-only games without DOM identity.

<details>
<summary>Expand security boundaries, 19 CLI command groups, and exit codes</summary>

### Security boundaries and known limitations
- **Local workspace vs protected CI**: On a developer machine, sealed contracts, ledger checks, and hooks catch agent tampering. For untrusted CI release gating, load sealed specs, approved plans, and the runner from a source isolated from AI write permissions.
- **Workspace permissions and platforms**: On Linux, macOS, and WSL, store external workspaces on a local private filesystem (such as `~/.green-proof-ws`, not synced or cross-OS mounts).
- **Auth and side effects**: Session profiles and explore keys stay inside the external workspace and are flagged by sanitization checks if copied into a repo. No raw DB drivers or bulk deletes are included; setup, readback, and cleanup run through allowlisted recipes bound to origin and per-record keys.
- **Known limitations**: Redirect guards rely on Chromium CDP (Firefox and WebKit non-CDP guards are deferred). In-memory session loading covers cookies, `localStorage`, and `indexedDB`, excluding WebAuthn passkey top-level credentials.

### 19 CLI command groups (declared in [contracts/cli.json](contracts/cli.json))
- Diagnostics and hooks: `doctor`, `init`, `validate`, `sanitize-check`, `hook`, `install-hooks`
- Interactive explore and discovery: `explore` (`open`, `snapshot`, `act`, `som`, `export`, `status`, `list`, `close`), `map` (`discover`, `register`, `list`)
- Auth and PRD index: `auth` (`login`, `import`, `list`, `delete`), `prd` (`import`, `list`, `read`, `search`)
- Contracts, plans, and export: `spec` (`seal`, `verify-seal`, `list`, `export`), `plan` (`create`, `approve`, `show`)
- Execution and visual capture: `som` (`capture`), `run` (`exec`, `reconcile`, `show`)
- Repair, memory, and delivery: `repair` (`propose`, `verify`, `approve`, `promote`, `list`), `pitfall` (`add`, `query`, `retire`), `select`, `report` (`generate`), `eval` (`run`)

Exit codes: `0` success · `2` invalid arguments · `10` contract failure · `11` policy/tamper/auth block · `12` execution/correlation/cleanup failure · `13` optional capability missing · `14` sanitization violation.

### Testing and release checks

```bash
npm run typecheck
npm run build
npm run test:unit
npm run test:e2e
node --no-warnings dist/src/cli.js sanitize-check .
npm pack --dry-run
```

</details>

## License

Released under the [MIT License](LICENSE). Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) for setup and hygiene checks.
