# Interactive Exploration, Auth, PRD Index, Static Discovery, Templates, Generic REST Recipes, and Standalone Export

Green Proof v0.4 ships the entire discovery, authoring, execution, and export lifecycle with **zero additional npm dependencies** and **zero external CLI requirements**—using only `@playwright/test` (`^1.65.1`), `ajv`, `ajv-formats`, and Node >= 22.13 built-ins (`node:sqlite`, `node:zlib`).

## 1. Interactive Read-Only Exploration (`explore`)

When controls live behind tabs, modals, drawers, lazy-loaded trees, or filter panels that static BFS cannot reach, use a persistent read-only explore session. A detached supervisor owns the Chromium browser process while an isolated worker communicates through an HMAC-SHA256-authenticated per-session SQLite command queue (`<workspace>/explore/<session_id>/session.sqlite` + `0600` `capability.key`).

```bash
# 1) Open a guarded persistent session (idle TTL defaults to 10m, hard cap 60m)
green-proof explore open --workspace <ws> --url https://staging.example.test/rules \
  [--auth-alias staging-admin | --storage-state /path/state.json] \
  [--read-policy /path/read-policy.json] [--strict-same-origin] [--strict-redaction]

# 2) Inspect bounded, privacy-redacted controls & allowed actions (16 KiB / 80 controls cap)
green-proof explore snapshot --workspace <ws> --session <id> [--scope <ref>] [--cursor <rev.offset>]

# 3) Perform one read-only UI interaction with revision lock & request idempotency
green-proof explore act --workspace <ws> --session <id> --snapshot <rev> \
  --action <select_tab|expand|open_panel|dismiss_panel|scroll|click|filter> \
  --request-id <req-id> [--ref <eN> | --mark-id <n>] [--value <filter-text>]

# 4) Capture a privacy-cropped Set-of-Mark overlay on the live page for icon-only controls
green-proof explore som --workspace <ws> --session <id> --snapshot <rev> [--scope <ref>]

# 5) Atomically export frozen ControlMap draft + untrusted GET watch suggestions + manifest
green-proof explore export --workspace <ws> --session <id> --snapshot <rev> [--register]

# 6) Check status (never extends idle TTL), list/reap sessions, or close cleanly
green-proof explore status --workspace <ws> --session <id>
green-proof explore list --workspace <ws>
green-proof explore close --workspace <ws> --session <id>
```

### Guardrails, strict switches, and reason codes

- **Balanced defaults + strict opt-in**:
  - Always blocks non-`GET`/`HEAD`/`OPTIONS` HTTP writes, WebSockets, Service Workers, file downloads, popups, cross-origin document/iframe navigations & redirects, cross-origin `fetch`/`xhr`, and destructive GET URLs (`/logout`, `/delete`, Chinese `退出`/`登出`/`删除`, including percent-encoded variants).
  - By default allows credential-less cross-origin static assets (`stylesheet`, `font`, `image`, `script`, `media`) so CDN-backed SPAs render cleanly; pass `--strict-same-origin` to block every cross-origin resource on every redirect hop.
  - Pass `--read-policy <file>` (`contracts/explore-read-policy.schema.json`) to allowlist exact same-origin GET path templates and query parameter types on sensitive internal environments.
  - By default preserves concise static UI control labels while redacting input values, table data cells, emails, phones, JWT/tokens, and URLs; pass `--strict-redaction` to emit only policy-approved static UI terms. Redacted text is never emitted as a `ControlMap` locator name.
- **Two-tier read-only action vocabulary**:
  - Primary reveal actions: `select_tab`, `expand`, `open_panel`, `dismiss_panel`, `scroll`.
  - Guarded safe exploration actions: `click` (re-verifies live element identity, uniqueness, visibility, non-submit, non-download, non-external link, and EN/ZH destructive keyword guard) and `filter` (non-password, non-file search/filter inputs only).
- **Optimistic locking & crash safety**:
  - `STALE_REF`: snapshot revision moved or live element changed/detached; refresh with `explore snapshot` before acting.
  - `ACTION_DENIED`: element failed safety checks or does not support the requested action.
  - `CONFLICTING_REQUEST_ID`: same `--request-id` reused with different arguments (same ID + same payload returns cached result idempotently).
  - `OUTCOME_UNKNOWN`: worker crashed after dispatching an action; automatic retry is refused, capability key is revoked, and supervisor closes the owned Chromium tree.
  - `AUTH_REQUIRED`: target returned HTTP 401/403; refresh credentials via `auth login` and open a new session.
- **Draft boundary & governance isolation**: `explore` never touches `state.sqlite` governance tables (`RunRecord`, `RunPlan`, `write_intents`, sealed `Scenario`, `RepairProposal`). Exports write exclusively to server-managed `<workspace>/explore/<session_id>/export-r<rev>/` (`map.json`, `watch-suggestions.json` tagged `trust: "untrusted_draft"`, `debt-candidates.json`, `manifest.json`). Request-initiated GET attribution filters out polling/telemetry/static assets and never stores response bodies, cookies, auth headers, or raw query values.

## 2. Workspace Auth Profiles (`auth`)

Store authenticated Playwright `storageState` profiles strictly inside the external workspace (`<workspace>/auth/<alias>.json`, POSIX mode `0600`). Never place session files inside a source repository (`sanitize-check` flags `auth/*.json`, `storage-state*.json`, `auth-state*.json`, `cookies*.json`, `explore/*/capability.key`, and `explore/*/session.sqlite`).

```bash
# Interactive SSO / QR / 2FA login (opens headed Chromium by default)
green-proof auth login --workspace <ws> --alias staging-admin --url https://staging.example.test/login

# Automated callback login (completes automatically once URL matches regex)
green-proof auth login --workspace <ws> --alias staging-admin --url https://staging.example.test/login --wait-url "/dashboard$" --timeout-ms 120000

# Or import an existing Playwright storageState JSON
green-proof auth import --workspace <ws> --alias staging-admin /path/to/storage-state.json

# Inspect sanitized profile metadata only (cookie & localStorage values are never printed)
green-proof auth list --workspace <ws>
green-proof auth delete --workspace <ws> --alias staging-admin
```

Select at most one auth flag on `explore open`, `map discover`, `som capture`, `run exec`, or `run reconcile`:
- `--auth-alias <alias>` (in-memory validated load; on `run exec`/`run reconcile`, must match `plan.account_alias` AND verify the stored `auth_fingerprint` so overwriting an alias via `auth import` cannot delete another account's records)
- `--storage-state <path>` (validated external file; on `run exec`/`run reconcile`, allowed only for `sandbox_fixed` or `readonly_session` plans; for migrated pre-v0.2.1 runs lacking a stored fingerprint, pass explicit `--rebind-legacy-auth` once with a valid target-origin state file to bind it)
- `--use-account-auth` (`run exec`/`run reconcile` — loads `<workspace>/auth/<plan.account_alias>.json` for browser UI and same-origin HTTP recipes, excluding cross-site partitioned cookies; refreshes live browser cookies before post-step HTTP probes and cleanup)

## 3. Zero-Dependency Per-Module PRD Index (`prd`)

Import requirements per business module into SQLite + FTS5 without dumping full documents into context. Supports `.md`, `.markdown`, `.txt`, `.text`, `.html`, `.htm` (UTF-8 / UTF-16 BOM aware), and `.docx` (20 MiB raw and 20 MiB decompressed XML caps via `node:zlib`):

```bash
green-proof prd import --workspace <ws> --module rule-engine /path/to/rule-tree-prd.docx
green-proof prd list --workspace <ws> --module rule-engine
green-proof prd search --workspace <ws> --module rule-engine --query "条件树" --limit 5
green-proof prd read --workspace <ws> --id PRD-000001 --section SEC-002 --max-chars 4000
```

Every `prd read` and `prd search` response is tagged `trust_level: "untrusted_reference"`.

## 4. Static Read-Only Site & Control Map Discovery (`map discover`)

Bootstrap a schema-valid `ControlMap` draft via bounded same-origin BFS while blocking non-read HTTP methods, WebSockets, and cross-origin redirects. Repeated node-scoped templates inside large `[data-node-id]` lists/trees are deduplicated **before** applying `--max-controls` so footer actions are not crowded out:

```bash
green-proof map discover --url https://staging.example.test/rules \
  --workspace <ws> --auth-alias staging-admin \
  --map-id map-rules --max-pages 5 --max-controls 100 --register
```

## 5. Starter JSON Templates & Generic REST Recipes

Copy and adapt validated starter files shipped in `templates/`:
- `templates/scenario.template.json`
- `templates/run-plan.template.json` (default `approved: false`, `scope_mode: "per_run"`)
- `templates/repair-proposal.template.json`
- `templates/impact-map.template.json`

Built-in generic REST recipes (identical implementation in both `run exec` and exported `.spec.ts`):
- **`http.seed_json_post`** (`preconditions`, `seed` kind): posts an interpolated JSON object `body` to relative `path`, validates origin + normalized tenant base path + `allowed_writes` + `allowed_recipes`, extracts optional `record_key_field` and `extract_vars`, and records a `pending` write intent before sending.
- **`http.readonly_json_probe`** (`assertions` & `run reconcile`, `readonly_probe` kind): same-origin GET JSON readback bound to `same_flow_var` via path interpolation or `identity_field`.
- **`http.cleanup_delete`** (`cleanup` & `run reconcile`, `cleanup` kind): requires `cleanup_authorized: true`, `allowed_recipes`, `allowed_writes`, and a resolved per-record identifier slot in `path` (preventing collection-wide deletes). Accepts synchronous completion (`200` or `204`, plus `404` only when `allow_404: true` is explicitly set); HTTP `202 Accepted` keeps cleanup pending rather than marking records cleaned.

## 6. Deterministic Standalone `.spec.ts` Export (`spec export`)

Export verified sealed scenarios into zero-LLM, zero-`green-proof`-runtime-dependency Playwright Test files:

```bash
# Write-capable scenario export (requires an approved repeatable sandbox_fixed --plan-id)
green-proof spec export --workspace <ws> \
  --scenario-id SCEN-RULE-ADD-001 --map-id map-rule-builder \
  --plan-id PLAN-RULE-SANDBOX-001 [--strict-deterministic] \
  --out /path/to/repo/tests/e2e/rule-add.spec.ts

# Read-only scenario export (--plan-id optional)
green-proof spec export --workspace <ws> \
  --scenario-id SCEN-PWDOCS-NAV-001 --map-id map-playwright-docs \
  --base-url https://playwright.dev --strict-deterministic \
  --out /path/to/repo/tests/e2e/playwright-docs-nav.spec.ts
```

Guarantees:
- Verifies JSON seals and independent SQLite `digest` columns for both `Scenario` and `ControlMap` before writing.
- Matches `run exec` semantics on `press_key`, `check_control`, `uncheck_control`, `exists: false` (all matched elements), `wait_signal.expected_text`, `502/503/504` watched-response environment blocks, active write-step route guarding, and generic REST recipes (`http.seed_json_post`, `http.readonly_json_probe`, `http.cleanup_delete`).
- Write-capable exports require an approved `sandbox_fixed` plan, pin origin + normalized base path + storage-state path, generate per-attempt UUID `runMarker`, preserve records on unknown write outcomes, and fail closed on custom non-builtin recipes.
