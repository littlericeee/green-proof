# Complex UI Grounding, Set-of-Mark Fallback, and Testability Debt

## 3-tier grounding cascade

1. **Tier 1 (`tier1_semantic`)**: Lock container + parent node identity (`[data-node-id='...']`), then resolve `data-testid`, ARIA `role + name`, or `label` under Playwright strict mode (0-token, deterministic).
2. **Tier 2 (`tier2_scoped_dom`)**: Audited `scoped_css` constrained inside a verified container and node scope. Zero matches (`ZERO_MATCH`) or >1 matches (`AMBIGUOUS_MULTI_MATCH`) fail fast; never silently click `.first()`.
3. **Tier 3 (`tier3_som_visual`) — Built-in Set-of-Mark local fallback**:
   - Enabled ONLY when a control declares `som_fallback.enabled = true` AND the approved `RunPlan` uses `browser_controller: "playwright_with_som"`.
   - When `container_selector` is configured, `captureSetOfMark()` requires `document.querySelectorAll(container_selector).length === 1` and fails fast rather than silently falling back to the full `document`.
   - Renders high-contrast numbered bounding boxes (`#1`, `#2`, ...) over visible interactive candidates, saves a `scale="css"` annotated PNG + SHA-256 + candidate manifest (including `ancestor_node_id`, SVG `icon_kind`, `bbox`, and sanitized structural `dom_snippet`), and removes the overlay before clicking.
   - Before clicking, checks parent node ancestry (`SOM_WRONG_NODE_REJECTED`) and rechecks live DOM hit-testing at click coordinates via `document.elementFromPoint` (`SOM_STALE_COORDINATES`).
   - Built-in local anchor matching (`builtin_som_anchor`) records `model_calls: 0`; only external VLM `customResolver` implementations with `usesExternalModel: true` increment `model_calls`.

## Standalone SoM capture (`som capture`) vs live exploration SoM (`explore som`)

- **`green-proof som capture`**: Requires `--workspace <ws>` outside Git repositories, rejects managed ledger directories and reserved workspace files (such as `state.sqlite`, `auth/`, `specs/`, `plans/`, `runs/`), enforces `.png` / `.json` extensions and distinct real paths, blocks writes/WebSockets/cross-origin navigations, and uses bounded `domcontentloaded` + 1500ms `networkidle` navigation waiting so pages with analytics beacons or long-polling never stall.
- **`green-proof explore som`**: Captures directly on the live explored page without relaunching a browser or re-navigating. Extracts only approved control geometry, sanitized SVG icon shapes, and approved redacted labels, then renders the PNG onto an **isolated blank browser page** (`src/runner/private-som.ts`) so zero target-DOM pixels or CSS-overridden private text can ever bleed into the image. Writes server-managed `explore/<session_id>/som-<rev>.png` + `som-<rev>.json`, and validates `--mark-id` clicks through both live `elementFromPoint` and the read-only action guard.

## Network-anchored async waiting and same-flow correlation

- Attach passive `network_watches` before UI actions (`click_control`, `expand_node`, `press_key`, `check_control`, `uncheck_control`, `fill_control`, `select_option`).
- End async steps on explicit business signals (`node_children_loaded`, `aria_not_busy`, `control_visible`, `response_watch`) and optional `expected_text` assertions rather than fixed sleeps.
- Extract server-generated keys (`conditionId`, `ruleId`, `item_id`, `version`) directly from captured responses and feed them into read-only backend probes.

## Testability Debt handoff

Every Tier-3 SoM fallback or locator ambiguity automatically writes a `TestabilityDebt` entry containing route, `control_id`, `node_id`, occurrence count, sanitized `dom_snippet`, annotated screenshot path, and a concrete `data-testid` / `aria-label` recommendation. `green-proof report generate` exports `testability/debt.md` so frontend teams can fix root testability gaps and promote visual steps into zero-token Tier-1 regressions.
