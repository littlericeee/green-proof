import { chromium } from "@playwright/test";
import { browserStorageState, readExternalStorageState } from "../auth/store.js";
import { sha256Hex, validateContract } from "../contracts/validator.js";
import { inferIconKind } from "../runner/icon-kind.js";
import { installOriginGuard } from "../runner/origin-guard.js";
import { ContractError, PolicyError, type ControlBinding, type ControlMapContract, type DiscoverMapOptions, type DiscoverMapResult } from "../types.js";
import { inspectVisibleControls } from "./inspect-page.js";

function displayRoute(url: URL): string {
  return url.pathname + (url.hash.startsWith("#/") ? url.hash.split("?", 1)[0] : "");
}

function boundedInteger(value: number, max: number, name: string) {
  if (!Number.isInteger(value) || value < 1 || value > max) throw new ContractError(`${name} must be an integer from 1 to ${max}`);
  return value;
}

function uniqueSlug(hint: string, used: Set<string>, fallback: string) {
  const base = hint.toLowerCase().replace(/[^a-z0-9_.-]+/g, "-").replace(/^[_.-]+|[_.-]+$/g, "").slice(0, 64) || fallback;
  let id = base;
  for (let i = 2; used.has(id); i++) id = `${base}-${i}`;
  used.add(id);
  return id;
}

export async function discoverControlMap(options: DiscoverMapOptions): Promise<DiscoverMapResult> {
  const start = URL.parse(options.url);
  if (!start || !["http:", "https:"].includes(start.protocol)) throw new PolicyError("Discovery URL must use HTTP or HTTPS");
  if (!start.hash.startsWith("#/")) start.hash = "";
  const maxPages = boundedInteger(options.maxPages ?? 1, 20, "maxPages");
  const maxControls = boundedInteger(options.maxControls ?? 80, 200, "maxControls");
  const storageState = browserStorageState(options.storageState ??
    (options.storageStatePath === undefined ? undefined : readExternalStorageState(options.storageStatePath).state));
  const map: ControlMapContract = {
    contract_version: "1.0.0", map_id: options.mapId ?? "map-" + sha256Hex(start.href).slice(0, 16),
    version: options.version ?? 1, route: displayRoute(start), build_id: options.buildId ?? "discovered",
    containers: [], controls: []
  };
  const result: DiscoverMapResult = { control_map: map, routes_visited: [], route_inventory: [], testability_debt_candidates: [],
    blocked_requests: [], stats: { total_controls: 0, tier1_semantic: 0, tier2_scoped_dom: 0, tier3_som_visual: 0 } };
  const browser = options.browser ?? await chromium.launch({ headless: options.headless ?? true });
  try {
    const context = await browser.newContext({ storageState, serviceWorkers: "block" }).catch(error => {
      if (storageState) throw new ContractError("Could not initialize browser context with storageState");
      throw error;
    });
    try {
      const page = await context.newPage();
      await installOriginGuard(context, page, start.origin, [], result.blocked_requests);
      const queue = [start.href];
      const scheduled = new Set(queue);
      const visited = new Set<string>();
      const containerIds = new Set<string>(), controlIds = new Set<string>();
      const containerKeys = new Map<string, string>(), controlKeys = new Set<string>();
      for (let i = 0; i < queue.length && i < maxPages; i++) {
        const target = queue[i]!;
        if (visited.has(target)) continue;
        try {
          await page.goto(target, { waitUntil: "domcontentloaded", timeout: 15000 });
        } catch (error) {
          if (error instanceof Error && error.message.includes("ERR_BLOCKED_BY_CLIENT")) {
            if (!i) throw new PolicyError("Discovery navigation blocked by origin policy");
            continue;
          }
          throw error;
        }
        await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(error => {
          if (error.name !== "TimeoutError") throw error;
        });
        const snapshot = await inspectVisibleControls(page, { maxControls, crawl: maxPages > 1 });
        const url = new URL(snapshot.url);
        if (!["http:", "https:"].includes(url.protocol) || url.origin !== start.origin) throw new PolicyError("Discovery navigation outside target origin");
        if (!url.hash.startsWith("#/")) url.hash = "";
        const route = displayRoute(url);
        const displayUrl = url.origin + route;
        if (visited.has(url.href)) continue;
        visited.add(url.href);
        scheduled.add(url.href);

        const scopes = snapshot.containers.map(({ binding }) => {
          const key = JSON.stringify(binding);
          let id = containerKeys.get(key);
          if (!id) {
            id = uniqueSlug(binding.container_id, containerIds, "landmark");
            containerKeys.set(key, id);
            map.containers.push({ ...binding, container_id: id });
          }
          return id;
        });
        let count = 0, debtCount = 0;
        const routeBindings = new Set<string>();
        for (const item of snapshot.candidates) {
          const { locator, iconOnly } = item;
          const icon = iconOnly ? inferIconKind(item.svg, item.text) : undefined;
          const containerId = scopes[item.index];
          const key = JSON.stringify([containerId, item.nodeScoped, locator, item.controlType, icon, locator.strategy === "scoped_css" ? url.href : null]);
          if (routeBindings.has(key)) continue;
          routeBindings.add(key);
          if (!controlKeys.has(key)) {
            if (map.controls.length === maxControls) continue;
            controlKeys.add(key);
            const id = uniqueSlug(iconOnly ? icon + "-button" : item.hint, controlIds, item.controlType);
            const control: ControlBinding = {
              control_id: id, control_type: icon === "chevron" ? "tree_toggle" : item.controlType,
              strategy_tier: iconOnly ? "tier3_som_visual" : locator.strategy === "scoped_css" ? "tier2_scoped_dom" : "tier1_semantic",
              locator, ...(containerId && { container_id: containerId }), ...(item.nodeScoped && { node_scoped: true })
            };
            if (icon) {
              const reason = locator.audited_legacy_reason!;
              const labels: Record<string, string> = { plus: "Add", chevron: "Expand or collapse", edit: "Edit", delete: "Delete" };
              const label = labels[icon] ?? "Describe " + id;
              control.som_fallback = { enabled: true, container_selector: snapshot.containers[item.index]?.selector ?? "body",
                expected_icon_kind: icon, visual_hint: icon + " button", max_candidates: 32,
                recommended_testid: id, recommended_aria_label: label };
              result.testability_debt_candidates.push({ control_id: id, route, control_type: control.control_type,
                icon_kind: icon, reason, recommended_testid: id, recommended_aria_label: label, dom_snippet: item.snippet });
            }
            result.stats[control.strategy_tier]++;
            map.controls.push(control);
          }
          count++;
          if (iconOnly) debtCount++;
        }
        result.routes_visited.push(displayUrl);
        result.route_inventory.push({ url: displayUrl, pathname: route, title: snapshot.title, control_count: count, som_candidate_count: debtCount });
        for (const link of snapshot.links) {
          if (!scheduled.has(link)) { scheduled.add(link); queue.push(link); }
        }
      }
    } finally { await context.close(); }
  } finally { if (!options.browser) await browser.close(); }
  result.stats.total_controls = map.controls.length;
  const check = validateContract("control-map", map);
  if (!check.valid) throw new ContractError(check.errors.join("\n"));
  return result;
}
