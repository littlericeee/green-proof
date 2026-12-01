import type { ContainerBinding, ControlType, LocatorSpec } from "../types.js";
import type { Page } from "@playwright/test";
import { buildLocatorFromSpec } from "../runner/locator.js";

// Playwright serializes this function into the page. Keep its DOM helpers local.
export function inspectPage({ maxControls, crawl }: { maxControls: number; crawl: boolean }) {
  const interactive = 'button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="combobox"], [role="tab"], [role="treeitem"], [role="alert"], [role="status"], [data-action]';
  const landmarks = 'main, form, [role="tree"], [role="dialog"], section[id], [data-testid]:is(section, article, main, nav, aside, header, footer, form, fieldset, ul, ol, table, div, [role])';
  const meaningful = /[\p{L}\p{N}]/u;
  const visible = (element: Element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    && element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;

  function css(element: Element, root: Element | null = null): string {
    if (/^[a-zA-Z_][\w-]*$/.test(element.id) && (root ?? document).querySelectorAll("#" + element.id).length === 1) {
      return "#" + element.id;
    }
    const parts: string[] = [];
    for (let current: Element | null = element; current && current !== root; current = current.parentElement) {
      const parent: Element | null = current.parentElement;
      if (!parent) { parts.unshift("html"); break; }
      parts.unshift(":nth-child(" + (Array.prototype.indexOf.call(parent.children, current) + 1) + ")");
    }
    return (root ? ":scope > " : "") + parts.join(" > ");
  }

  const containers = Array.from(document.querySelectorAll(landmarks)).filter(visible).map(element => {
    const selector = css(element);
    const testid = element.getAttribute("data-testid")?.trim();
    const locator: LocatorSpec = testid && document.querySelectorAll('[data-testid="' + CSS.escape(testid) + '"]').length === 1
      ? { strategy: "testid", value: testid }
      : { strategy: "scoped_css", value: selector, audited_legacy_reason: "Visible landmark discovered in the page DOM" };
    const binding: ContainerBinding = {
      container_id: testid || element.id || element.getAttribute("role") || element.localName,
      locator,
      ...(element.querySelector("[data-node-id]") && { node_locator_template: '[data-node-id="${node_id}"]' })
    };
    return { element, selector, binding };
  });
  const containerIndex = new Map(containers.map(({ element }, index) => [element, index]));
  const candidates = [];
  const nodeTemplates = new Set<string>();
  const occurrences = new WeakMap<Element, Map<string, number>>();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>(interactive))) {
    if (candidates.length >= maxControls) break;
    if (!visible(el)) continue;
    const tag = el.localName;
    const formControl = el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement;
    const testid = el.getAttribute("data-testid")?.trim();
    const ariaLabel = el.getAttribute("aria-label")?.trim();
    const labelledBy = el.getAttribute("aria-labelledby")?.trim();
    const labelText = labelledBy?.split(/\s+/).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(" ")
      || ariaLabel || (formControl && Array.from(el.labels ?? []).map(label => label.innerText.trim()).join(" ").trim());
    const title = el.getAttribute("title")?.trim() ?? "";
    const text = (el.innerText ?? el.textContent ?? "").trim().replace(/\s+/g, " ");
    const type = el instanceof HTMLInputElement ? el.type : "";
    const inputRoles: Record<string, string> = {
      text: "textbox", email: "textbox", url: "textbox", tel: "textbox", checkbox: "checkbox", radio: "radio",
      button: "button", submit: "button", reset: "button"
    };
    const role = el.getAttribute("role") || (tag === "button" ? "button" : tag === "a" ? "link" :
      tag === "textarea" ? "textbox" : tag === "select" ? ((el as HTMLSelectElement).multiple ? "listbox" : "combobox") : inputRoles[type]);
    const name = labelText || (formControl ? (role === "button" ? (el as HTMLInputElement).value : "") : text) || title;
    const iconOnly = el.matches('button, [role="button"], [data-action]') && !testid && !ariaLabel && !labelledBy && !title && !meaningful.test(text);
    const ancestor = el.parentElement?.closest(landmarks);
    const index = ancestor && containerIndex.has(ancestor) ? containerIndex.get(ancestor)! : -1;
    const container = containers[index];
    const node = container?.binding.node_locator_template ? el.parentElement?.closest("[data-node-id]") : null;
    const nodeScoped = !!node && container!.element.contains(node) && container!.element !== node;
    let locator: LocatorSpec;
    if (testid) locator = { strategy: "testid", value: testid };
    else if (formControl && labelText) locator = { strategy: "label", value: labelText, exact: true };
    else if (role && ["button", "link", "textbox", "combobox", "tab", "checkbox", "radio", "treeitem"].includes(role) && meaningful.test(name)) {
      locator = { strategy: "role", role, name, exact: true };
    } else {
      locator = { strategy: "scoped_css", value: css(el, nodeScoped ? node! : container?.element),
        audited_legacy_reason: iconOnly ? "Unlabelled icon-only control discovered without data-testid or accessible name"
          : "Visible control lacks a stable semantic locator" };
    }
    const svg = el.matches("svg") ? el : el.querySelector("svg");
    let controlType: ControlType = "text";
    if (role === "treeitem") controlType = "tree_node";
    else if (role === "status" || role === "alert") controlType = "toast";
    else if (el.matches('table, [role="table"]')) controlType = "table";
    else if (el.matches('[role="dialog"], section')) controlType = "panel";
    else if (tag === "select" || role === "combobox") controlType = "select";
    else if (role === "button" || el.hasAttribute("data-action")) controlType = !meaningful.test(text) ? "icon_button" : "button";
    else if (formControl) controlType = "input";
    if (nodeScoped && node) {
      const key = JSON.stringify([index, controlType, iconOnly, locator]);
      // Equal accessible names within one row can resolve to distinct positional bindings.
      const counts = occurrences.get(node) ?? new Map<string, number>();
      const ordinal = counts.get(key) ?? 0;
      counts.set(key, ordinal + 1);
      occurrences.set(node, counts);
      const template = key + ordinal;
      if (nodeTemplates.has(template)) continue;
      nodeTemplates.add(template);
    }
    const root = nodeScoped ? node! : container?.element ?? null;
    const row = el.parentElement?.closest('tr, [role="row"], li, [data-row-id]');
    const scopedCss = row && row !== root && (!root || root.contains(row))
      ? css(row, root) + " " + css(el, row).replace(/^:scope /, "") : css(el, root);
    const hint = testid || el.id || el.getAttribute("name") || name || controlType;
    candidates.push({ index, locator, controlType, hint, nodeScoped, iconOnly, scopedCss,
      scopeSelector: root ? css(root) : undefined, elementSelector: css(el),
      text: iconOnly ? text : "", svg: iconOnly && svg ? svg.innerHTML : null,
      // Structural snippet only. Inline handlers and form values may contain session data.
      snippet: iconOnly ? "<" + tag + ">" + (svg ? "<svg>…</svg>" : text.slice(0, 32)) + "</" + tag + ">" : "" });
  }
  const links = [];
  if (crawl) {
    const skip = /(?:logout|log[-_]?out|sign[-_]?out|delete|destroy|remove|退出|登出|注销|删除)/i;
    for (const anchor of Array.from(document.querySelectorAll<HTMLAnchorElement>('nav a[href], aside a[href], [role="navigation"] a[href], header a[href], main a[href]'))) {
      if (!visible(anchor)) continue;
      const url = URL.parse(anchor.href);
      if (!url || url.origin !== location.origin || !["http:", "https:"].includes(url.protocol)) continue;
      let route: string;
      try { route = decodeURIComponent(url.pathname + url.search + url.hash); }
      catch { continue; }
      if ([route, anchor.innerText, anchor.getAttribute("aria-label") ?? "", anchor.title].some(value => skip.test(value))) continue;
      if (!url.hash.startsWith("#/")) url.hash = "";
      links.push(url.href);
    }
  }
  return { url: location.href, title: document.title, containers: containers.map(({ binding, selector }) => ({ binding, selector })), candidates, links };
}

export async function inspectVisibleControls(page: Page, options: Parameters<typeof inspectPage>[0]) {
  const snapshot = await page.evaluate(inspectPage, options);
  for (const candidate of snapshot.candidates) {
    if (candidate.locator.strategy === "scoped_css") continue;
    const scope = candidate.scopeSelector ? page.locator(candidate.scopeSelector) : page;
    const matches = buildLocatorFromSpec(scope, candidate.locator);
    // Use the same accessible-name and strict matching rules as execution.
    const unique = await matches.evaluateAll((els, selector) =>
      els.length === 1 && els[0] === document.querySelector(selector), candidate.elementSelector);
    if (!unique) candidate.locator = { strategy: "scoped_css", value: candidate.scopedCss,
      audited_legacy_reason: "Duplicate accessible name in container scope; scoped to unique DOM position" };
  }
  return snapshot;
}
