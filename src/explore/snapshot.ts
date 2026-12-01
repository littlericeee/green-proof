import type { ElementHandle, Locator, Page } from "@playwright/test";
import { sha256Hex } from "../contracts/validator.js";
import { buildLocatorFromSpec } from "../runner/locator.js";
import type { ContainerBinding, ControlBinding, ExploreOptions, LocatorSpec } from "../types.js";
import { inspectControl } from "./action-guard.js";
import { routeShape, safeIdentifier, staticLabel } from "./privacy.js";

type Handle = ElementHandle<HTMLElement>;
type Info = ReturnType<typeof inspectControl>;
export type Ref = {
  element: Handle; scope: ElementHandle<Element> | null; node: ElementHandle<Element> | null;
  info: Info; locator?: Locator; scopeLocator?: Locator
};
type Row = { ref: string; role: string; label?: string; expanded?: boolean; selected?: boolean; enabled: boolean; allowed_actions: Info["actions"] };
const controlSelector = 'button,a[href],input:not([type=hidden]),textarea,select,summary,main,nav,dialog,[role="main"],[role="button"],[role="tab"],[role="tabpanel"],[role="dialog"],[role="treeitem"],[role="region"],[aria-expanded]';

export function budgetRows(rows: Row[], offset: number, revision: number, folded: number, options: ExploreOptions, branches: number[] = []) {
  const controls: Row[] = [];
  const perBranch = new Map<number, number>();
  const result = () => {
    const remaining = rows.length - offset - controls.length;
    return {
      controls, truncated: remaining + folded > 0, omitted_at_least: remaining + folded,
      folded: folded ? "... (+" + folded + " similar items folded)" : undefined,
      next_cursor: remaining > 0 && controls.length ? revision + "." + (offset + controls.length) : null
    };
  };
  for (const row of rows.slice(offset, offset + (options.max_controls ?? 80))) {
    const branch = branches[offset + controls.length];
    if (branch !== undefined) {
      if ((perBranch.get(branch) ?? 0) >= 12) break;
      perBranch.set(branch, (perBranch.get(branch) ?? 0) + 1);
    }
    controls.push(row);
    if (Buffer.byteLength(JSON.stringify(result())) > (options.max_chars ?? 16384)) {
      controls.pop();
      if (!controls.length) {
        const allowed_actions = [...row.allowed_actions];
        controls.push({ ref: row.ref, role: row.role, enabled: row.enabled, allowed_actions });
        while (allowed_actions.length && Buffer.byteLength(JSON.stringify(result())) > (options.max_chars ?? 16384)) allowed_actions.pop();
      }
      break;
    }
  }
  return result();
}

async function matches(locator: Locator, el: ElementHandle<Element>): Promise<boolean> {
  return locator.evaluateAll((nodes, expected) => nodes.length === 1 && nodes[0] === expected, el).catch(() => false);
}

export class Projection {
  readonly refs = new Map<string, Ref>();
  readonly controls = new Map<string, ControlBinding>();
  readonly containers = new Map<string, ContainerBinding>();
  readonly debt = new Map<string, { control_id: string; route: string; reason: string }>();
  private rows: Row[] = [];
  private branches: number[] = [];
  private folded = 0;
  private sequence = 0;
  private selectedTab = "";
  constructor(readonly page: Page, readonly origin: string, private terms?: string[]) { }
  snapshotPage(revision: number) { return budgetRows(this.rows, 0, revision, this.folded, {}, this.branches); }
  selectTab(identity: string) { this.selectedTab = sha256Hex(identity); }
  privateLabels() {
    return this.rows.flatMap(row => row.label && !["textbox", "searchbox", "combobox"].includes(row.role)
      ? [{ element: this.refs.get(row.ref)!.element, label: row.label }] : []);
  }

  async current(ref: string | undefined, marked = false) {
    const item = ref && this.refs.get(ref);
    if (!item || (!marked && (!item.locator || !await matches(item.locator, item.element))) ||
      item.scopeLocator && item.scope && !await matches(item.scopeLocator, item.scope)) return;
    const check = await item.element.evaluate(inspectControl, { origin: this.origin, expected: item.info.identity, scope: item.scope, node: item.node }).catch(() => null);
    if (check?.result === "OK") return item;
  }

  async capture(revision: number, options: ExploreOptions = {}) {
    if (options.cursor) {
      const [r, offset] = options.cursor.split(".").map(Number);
      if (r !== revision || !Number.isSafeInteger(offset) || offset! < 0 || offset! >= this.rows.length || options.scope) throw new Error("STALE_REF");
      return budgetRows(this.rows, offset!, revision, this.folded, options, this.branches);
    }
    const scope = options.scope ? await this.current(options.scope) : undefined;
    if (options.scope && !scope) throw new Error("STALE_REF");
    const collection = await this.page.evaluateHandle(({ scope, selector, depth }) => {
      const dialogs = document.querySelectorAll<HTMLElement>('dialog[open],[role=dialog]:not([hidden]):not([aria-hidden=true])');
      const active = Array.from(dialogs).slice(0, 12).find(el => el.checkVisibility({ checkVisibilityCSS: true }) && el.getBoundingClientRect().width > 0);
      const root = scope ?? active ?? document.body;
      const elements: HTMLElement[] = [];
      const branches: number[] = [];
      const parents = new WeakMap<Element, number>();
      let folded = 0, visited = 0;
      const end = performance.now() + 100;
      const walk = (el: Element, level: number) => {
        if (visited++ >= 2048 || elements.length >= 192 || performance.now() > end) { folded++; return; }
        if (!(el instanceof HTMLElement) || el.hidden || el.matches('script,style,template,noscript,[inert],[aria-hidden=true]') ||
          !el.checkVisibility({ checkVisibilityCSS: true }) && getComputedStyle(el).display !== "contents") return;
        const control = el.matches(selector);
        if (control) {
          elements.push(el);
          const parent = el.parentElement ?? el;
          if (!parents.has(parent)) parents.set(parent, visited);
          branches.push(parents.get(parent)!);
        }
        if (el.matches("input,textarea,select,p") || level >= depth) return;
        const children = el.children;
        const repeated = el.matches("table,tbody,thead,ul,ol,[role=tree],[role=group],[role=list],[role=rowgroup]");
        const limit = Math.min(children.length, repeated ? 12 : 2048);
        folded += children.length - limit;
        for (let i = 0; i < limit; i++) {
          if (visited >= 2048 || elements.length >= 192 || performance.now() > end) { folded += limit - i; break; }
          walk(children[i]!, level + (control || el.matches("tr,li,[role=row]") ? 1 : 0));
        }
      };
      walk(root, 0);
      return { elements, folded, branches };
    }, { scope: scope?.element, selector: controlSelector, depth: options.depth ?? 4 });
    for (const old of this.refs.values()) await Promise.all([old.element.dispose(), old.scope?.dispose(), old.node?.dispose()]);
    this.refs.clear();
    this.rows = [];
    this.branches = [];
    const route = routeShape(new URL(this.page.url()));
    // Include the active tab in the inventory key even for legacy shared panel markup.
    const tab = await this.page.locator('[role=tab][aria-selected=true]').evaluateAll(els => els.slice(0, 8).map(e =>
      (e.id || e.getAttribute("aria-label") || e.textContent || "").slice(0, 80)).join("|"));
    try {
      const count = await collection.evaluate(c => c.elements.length);
      const branches = await collection.evaluate(c => c.branches);
      this.folded = await collection.evaluate(c => c.folded);
      for (let i = 0; i < count; i++) {
        const handle = await collection.evaluateHandle((c, i) => c.elements[i]!, i);
        await this.add(handle, route, tab || this.selectedTab, options.depth ?? 4);
        if (this.rows.length > this.branches.length) this.branches.push(branches[i]!);
      }
    } finally { await collection.dispose(); }
    return budgetRows(this.rows, 0, revision, this.folded, options, this.branches);
  }

  private async add(element: Handle, route: string, tab: string, depth: number) {
    const info = await element.evaluate(inspectControl, { origin: this.origin });
    if (!info.visible) { await element.dispose(); return; }
    const scopeHandle = await element.evaluateHandle(el => el.parentElement?.closest('[role="dialog"],dialog,[role="tabpanel"],main,[role="main"],nav') ?? null);
    const nodeHandle = await element.evaluateHandle(el => el.parentElement?.closest("[data-node-id]") ?? null);
    const scope = scopeHandle.asElement(), node = nodeHandle.asElement();
    const label = staticLabel(info.label, this.terms);
    const candidates = (testid: string, id: string, role: string, name?: string): LocatorSpec[] => [
      ...(safeIdentifier(testid) ? [{ strategy: "testid" as const, value: testid }] : []),
      ...(safeIdentifier(id) ? [{ strategy: "scoped_css" as const, value: "#" + id }] : []),
      ...(role !== "group" && (name || ["main", "dialog", "navigation", "tabpanel"].includes(role)) ?
        [{ strategy: "role" as const, role, name, exact: true }] : [])];
    const unique = async (root: Page | Locator, el: ElementHandle<Element>, specs: LocatorSpec[]) => {
      for (const spec of specs) {
        const locator = buildLocatorFromSpec(root, spec);
        if (await matches(locator, el)) return { spec, locator };
      }
    };
    let container: ContainerBinding | undefined, scopeLocator: Locator | undefined;
    if (scope) {
      const s = await scope.evaluate(el => {
        // Structural selectors distinguish simultaneous panels even when both have
        // the same role and label. No page-provided attribute text is interpolated.
        const parts: string[] = [];
        let current: Element | null = el;
        while (current?.parentElement && parts.length < 12) {
          const parent: Element = current.parentElement;
          parts.unshift(":nth-child(" + (Array.prototype.indexOf.call(parent.children, current) + 1) + ")");
          current = parent;
        }
        return {
          id: el.id, testid: el.getAttribute("data-testid") ?? "", role: el.getAttribute("role") ?? el.localName,
          label: el.getAttribute("aria-label") ?? "", path: current === document.documentElement ? "html > " + parts.join(" > ") : ""
        };
      });
      const scopes = candidates(s.testid, s.id, s.role, staticLabel(s.label, this.terms));
      if (s.path && !s.id && !s.testid) scopes.unshift({ strategy: "scoped_css", value: s.path });
      const found = await unique(this.page, scope, scopes);
      if (found) {
        scopeLocator = found.locator;
        const container_id = "panel-" + sha256Hex(JSON.stringify([route, tab, found.spec])).slice(0, 16);
        container = { container_id, locator: found.spec, ...(node ? { node_locator_template: '[data-node-id="\u0024{node_id}"]' } : {}) };
        if (this.containers.get(container_id)?.node_locator_template) container.node_locator_template = '[data-node-id="\u0024{node_id}"]';
      }
    }
    const nodeId = node && await node.getAttribute("data-node-id");
    const scopedNode = !!(container && nodeId && /^[\w-]{1,64}$/.test(nodeId));
    const root = scopedNode ? scopeLocator!.locator('[data-node-id="' + nodeId + '"]') : scopeLocator ?? this.page;
    const binding = await unique(root, element, candidates(info.testid, info.id, info.role, label));
    const ref = "e" + (++this.sequence);
    this.refs.set(ref, { element, scope, node, info, locator: binding?.locator, scopeLocator });
    let ariaLabel = label;
    if (binding && info.small && label) {
      const aria = await binding.locator.ariaSnapshotJSON?.({ mode: "ai", depth, timeout: 200 }).catch(() => null);
      if (aria && !Array.isArray(aria) && "name" in aria && aria.name === label) ariaLabel = staticLabel(aria.name, this.terms);
    }
    this.rows.push({
      ref, role: info.role, label: ariaLabel, enabled: info.enabled,
      ...(info.expanded === null ? {} : { expanded: info.expanded === "true" }), ...(info.selected === null ? {} : { selected: info.selected === "true" }),
      allowed_actions: binding ? info.actions : []
    });
    const key = JSON.stringify([route, tab, container?.container_id, scopedNode, binding?.spec ?? info.identity]);
    const id = "ctrl-" + sha256Hex(key).slice(0, 20);
    if ((!binding || (info.role === "button" && !info.label)) && this.debt.size < 4096)
      this.debt.set(id, { control_id: id, route, reason: info.label ? "no_unique_locator" : "missing_accessible_name" });
    if (binding && this.controls.size < 4096 && !["main", "navigation", "region", "group"].includes(info.role)) {
      if (container) this.containers.set(container.container_id, container);
      this.controls.set(key, {
        control_id: id, control_type: ["searchbox", "textbox"].includes(info.role) ? "input" :
          info.role === "combobox" ? "select" : info.role === "treeitem" ? "tree_node" : ["dialog", "tabpanel"].includes(info.role) ? "panel" : "button",
        container_id: container?.container_id, node_scoped: scopedNode, strategy_tier: binding.spec.strategy === "scoped_css" ? "tier2_scoped_dom" : "tier1_semantic", locator: binding.spec
      });
    }
  }
}
