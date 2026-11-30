# Complex UI Grounding, Set-of-Mark Fallback, and Testability Debt

## 3-tier grounding cascade

1. **Tier 1 (`tier1_semantic`)**: Lock container + parent node identity (`[data-node-id='...']`), then resolve `data-testid`, ARIA `role + name`, or `label` under Playwright strict mode (0-token, deterministic).
2. **Tier 2 (`tier2_scoped_dom`)**: Audited `scoped_css` constrained inside a verified container and node scope. Zero matches (`ZERO_MATCH`) or >1 matches (`AMBIGUOUS_MULTI_MATCH`) fail fast; never silently click `.first()`.
3. **Tier 3 (`tier3_som_visual`) — Built-in Set-of-Mark local fallback**:
   - Enabled ONLY when a control declares `som_fallback.enabled = true` AND the approved `RunPlan` uses `browser_controller: "playwright_with_som"`.
   - `captureSetOfMark()` injects high-contrast numbered bounding boxes (`#1`, `#2`, ...) over visible interactive candidates, saves a `scale="css"` annotated PNG + SHA-256 + candidate manifest (including `ancestor_node_id`, SVG `icon_kind`, `bbox`, and `dom_snippet`), and removes the overlay before clicking.
   - If the selected mark belongs to the wrong parent node (`SOM_WRONG_NODE_REJECTED`) or remains ambiguous, the runner refuses to click rather than silently clicking a sibling icon.

## Network-anchored async waiting and same-flow correlation

- Attach passive `network_watches` before clicking UI controls.
- End async steps on explicit business signals (`node_children_loaded`, `aria_not_busy`, `response_watch`) rather than fixed sleeps.
- Extract server-generated keys (`conditionId`, `ruleId`, `version`) directly from captured responses and feed them into read-only backend probes.

## Testability Debt handoff

Every Tier-3 SoM fallback or locator ambiguity automatically writes a `TestabilityDebt` entry containing route, `control_id`, `node_id`, occurrence count, `dom_snippet`, annotated screenshot path, and a concrete `data-testid` / `aria-label` recommendation. `green-proof report generate` exports `testability/debt.md` so frontend teams can fix root testability gaps and promote slow visual steps into zero-token Tier-1 regressions.
