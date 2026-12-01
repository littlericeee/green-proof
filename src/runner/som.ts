import { inferIconKind } from "./icon-kind.js";
import { atomicWriteFile } from "../storage/ledger.js";
import type { ElementHandle, Page } from "@playwright/test";
import { renderPrivateMarks } from "./private-som.js";
import { sha256Hex } from "../contracts/validator.js";
import type { ControlBinding, SomCandidate } from "../types.js";

export interface SomCaptureResult {
  annotated_image_path: string;
  offset?: { x: number; y: number };
  annotated_image_sha256: string;
  candidates: SomCandidate[];
}

export type SomResolverFn = ((context: {
  control: ControlBinding;
  nodeId?: string;
  candidates: SomCandidate[];
  annotatedImagePath: string;
}) => Promise<{ mark_id: number; resolver_source: string } | null> | { mark_id: number; resolver_source: string } | null) & { usesExternalModel?: boolean };

export interface SomResolutionResult {
  resolved: boolean;
  candidate?: SomCandidate;
  resolver_source: string;
  reason?: string;
  model_calls: number;
}

/**
 * Captures a deterministic Set-of-Mark (SoM) annotated screenshot (scale="css") and
 * candidate manifest inside an optional container selector, then removes all overlay DOM.
 */
export async function captureSetOfMark(
  page: Page,
  options: {
    outputPath: string;
    validateOutputPath?: (file: string) => string;
    containerSelector?: string;
    maxCandidates?: number;
    privateScope?: ElementHandle<HTMLElement>;
    privateLabels?: { element:ElementHandle<HTMLElement>; label:string }[];
  }
): Promise<SomCaptureResult> {
  const maxCandidates = options.maxCandidates ?? 32;
  if (options.privateScope) {
    const { bytes, candidates, offset } = await renderPrivateMarks(page, options.privateScope, maxCandidates, options.privateLabels);
    atomicWriteFile(options.validateOutputPath?.(options.outputPath) ?? options.outputPath, bytes);
    return { annotated_image_path: options.outputPath, annotated_image_sha256: sha256Hex(bytes), candidates, offset };
  }
  const overlayId = "__gp_som_overlay";
  const candidates = await page.evaluate(
    ({ containerSelector, maxCount, overlayId }) => {
      const containers = containerSelector === undefined ? undefined : document.querySelectorAll(containerSelector);
      if (containers && containers.length !== 1) throw new Error("LOCATOR_FAILED: SoM requires exactly one container");
      const root: ParentNode = containers?.[0] ?? document;

      const nodes = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button, [role="button"], a[href], input, select, textarea, [data-action]'
        )
      );

      // Remove any stale overlay first
      document.getElementById(overlayId)?.remove();

      const overlay = document.createElement("div");
      overlay.id = overlayId;
      overlay.style.position = "fixed";
      overlay.style.inset = "0";
      overlay.style.pointerEvents = "none";
      overlay.style.zIndex = "2147483647";
      document.body.appendChild(overlay);


      const perNodeCounters = new Map<string, number>();
      const collected: Array<{
        mark_id: number;
        tag: string;
        role: string;
        accessible_name: string;
        aria_label: string;
        text: string;
        has_text: boolean;
        svgMarkup: string | null;
        svg_fingerprint: string;
        ancestor_node_id: string;
        relative_index_in_node: number;
        bbox: { x: number; y: number; width: number; height: number };
        dom_snippet: string;
      }> = [];

      let markId = 0;
      for (const el of nodes) {
        if (markId >= maxCount) break;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 6 || rect.height < 6) continue;
        if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) {
          continue;
        }

        markId += 1;
        const ancestor = el.closest<HTMLElement>("[data-node-id]");
        const ancestorNodeId = ancestor?.getAttribute("data-node-id") ?? "";
        const relIdx = (perNodeCounters.get(ancestorNodeId) ?? 0) + 1;
        perNodeCounters.set(ancestorNodeId, relIdx);

        const text = el.matches("input, textarea, select") ? "" : (el.innerText ?? "").trim();
        const ariaLabel = el.getAttribute("aria-label") ?? "";
        const accessibleName = (ariaLabel || el.getAttribute("title") || text).trim();
        const svg = el.querySelector("svg");
        const svgFp = svg ? svg.innerHTML.replace(/\s+/g, " ").trim().slice(0, 120) : "";

        // Draw crisp numbered bounding box on overlay
        const box = document.createElement("div");
        box.style.position = "fixed";
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${rect.width}px`;
        box.style.height = `${rect.height}px`;
        box.style.border = "2px solid #dc2626";
        box.style.borderRadius = "4px";
        box.style.boxSizing = "border-box";

        const badge = document.createElement("span");
        badge.textContent = `#${markId}`;
        badge.style.position = "absolute";
        badge.style.left = "-2px";
        badge.style.top = "-16px";
        badge.style.background = "#dc2626";
        badge.style.color = "#ffffff";
        badge.style.fontSize = "10px";
        badge.style.fontWeight = "700";
        badge.style.fontFamily = "ui-monospace, monospace";
        badge.style.padding = "0 4px";
        badge.style.borderRadius = "3px";
        badge.style.lineHeight = "14px";
        box.appendChild(badge);
        overlay.appendChild(box);

        const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
        const attrs = ["role", "type", "data-testid", "data-action", "aria-label", "class"].flatMap(attr => {
          const value = el.getAttribute(attr);
          return value ? [" " + attr + '="' + escape(value.slice(0, 48)) + '"'] : [];
        }).join("");
        const summary = "<" + el.localName + attrs + ">" + (svg ? "<svg>…</svg>" : escape(text.slice(0, 32))) + "</" + el.localName + ">";
        collected.push({
          mark_id: markId,
          tag: el.tagName.toLowerCase(),
          role: el.getAttribute("role") ?? (el.tagName.toLowerCase() === "button" ? "button" : el.tagName.toLowerCase()),
          accessible_name: accessibleName,
          aria_label: ariaLabel,
          text,
          has_text: text.length > 0,
          svgMarkup: svg?.innerHTML ?? null,
          svg_fingerprint: svgFp,
          ancestor_node_id: ancestorNodeId,
          relative_index_in_node: relIdx,
          bbox: {
            x: Math.round(rect.x * 100) / 100,
            y: Math.round(rect.y * 100) / 100,
            width: Math.round(rect.width * 100) / 100,
            height: Math.round(rect.height * 100) / 100
          },
          dom_snippet: summary
        });
      }

      return collected;
    },
    { containerSelector: options.containerSelector, maxCount: maxCandidates, overlayId }
  );

  let imageBytes: Buffer;
  try {
    imageBytes = await page.screenshot({ type: "png", scale: "css", timeout: 5000 });
    atomicWriteFile(options.validateOutputPath?.(options.outputPath) ?? options.outputPath, imageBytes);
  } finally {
    await page.evaluate(id => document.getElementById(id)?.remove(), overlayId);
  }

  const annotated_image_sha256 = sha256Hex(imageBytes);

  return {
    annotated_image_path: options.outputPath,
    annotated_image_sha256,
    candidates: candidates.map(({ svgMarkup, ...candidate }) => ({
      ...candidate, svg_fingerprint: candidate.svg_fingerprint ? sha256Hex(candidate.svg_fingerprint) : "",
      icon_kind: inferIconKind(svgMarkup, candidate.text)
    }))
  };
}

/**
 * Resolves a Set-of-Mark candidate conservatively.
 * If a custom host/model resolver is supplied, validates the selected mark against node scope.
 * Otherwise uses strict container+node+icon fingerprint matching and REJECTS any ambiguity.
 */
export async function resolveSomCandidate(params: {
  control: ControlBinding;
  nodeId?: string;
  candidates: SomCandidate[];
  annotatedImagePath: string;
  customResolver?: SomResolverFn;
}): Promise<SomResolutionResult> {
  const { control, nodeId, candidates, annotatedImagePath, customResolver } = params;
  if (control.node_scoped && !nodeId) {
    return { resolved: false, resolver_source: "scope_guard", reason: "SOM_WRONG_NODE_REJECTED: missing node_id", model_calls: 0 };
  }

  if (customResolver) {
    const calls = customResolver.usesExternalModel === true ? 1 : 0;
    let picked: Awaited<ReturnType<SomResolverFn>>;
    try {
      picked = await customResolver({ control: structuredClone(control), nodeId,
        candidates: structuredClone(candidates), annotatedImagePath });
    } catch {
      return { resolved: false, resolver_source: "custom_som_resolver", reason: "SOM_REJECTED: resolver failed", model_calls: calls };
    }
    if (!picked) {
      return {
        resolved: false,
        resolver_source: "custom_som_resolver",
        reason: "SOM_REJECTED: resolver declined to select an ambiguous candidate",
        model_calls: calls
      };
    }
    const found = candidates.find((c) => c.mark_id === picked.mark_id);
    if (!found) {
      return {
        resolved: false,
        resolver_source: picked.resolver_source,
        reason: `SOM_REJECTED: selected mark_id #${picked.mark_id} does not exist`,
        model_calls: calls
      };
    }
    if (nodeId && found.ancestor_node_id !== nodeId) {
      return {
        resolved: false,
        resolver_source: picked.resolver_source,
        reason: `SOM_WRONG_NODE_REJECTED: mark #${found.mark_id} belongs to '${found.ancestor_node_id}', expected '${nodeId}'`,
        model_calls: calls
      };
    }
    return {
      resolved: true,
      candidate: found,
      resolver_source: picked.resolver_source,
      model_calls: calls
    };
  }

  // Built-in conservative structural+icon matcher (strictly locks node_id + expected_icon_kind)
  let pool = [...candidates];
  if (control.node_scoped && nodeId) {
    pool = pool.filter((c) => c.ancestor_node_id === nodeId);
  }
  const expectedIcon = control.som_fallback?.expected_icon_kind;
  if (expectedIcon) {
    pool = pool.filter((c) => c.icon_kind === expectedIcon);
  } else if (control.control_type === "icon_button") {
    pool = pool.filter((c) => !c.has_text && c.svg_fingerprint.length > 0);
  }

  if (pool.length === 0) {
    return {
      resolved: false,
      resolver_source: "builtin_som_anchor",
      reason: `ZERO_MATCH: no SoM candidate matched control '${control.control_id}' (node='${nodeId ?? "*"}', icon='${expectedIcon ?? "any"}')`,
      model_calls: 0
    };
  }
  if (pool.length > 1) {
    return {
      resolved: false,
      resolver_source: "builtin_som_anchor",
      reason: `AMBIGUOUS_MULTI_MATCH: ${pool.length} SoM candidates matched control '${control.control_id}' (marks: ${pool.map((c) => `#${c.mark_id}`).join(", ")})`,
      model_calls: 0
    };
  }

  return {
    resolved: true,
    candidate: pool[0]!,
    resolver_source: "builtin_som_anchor",
    model_calls: 0
  };
}

export async function clickSomCandidate(page: Page, candidate: SomCandidate): Promise<void> {
  const cx = candidate.bbox.x + candidate.bbox.width / 2;
  const cy = candidate.bbox.y + candidate.bbox.height / 2;
  const fingerprint = await page.evaluate(({ cx, cy, candidate }) => {
    const hit = document.elementFromPoint(cx, cy)?.closest<HTMLElement>(
      'button, [role="button"], a[href], input, select, textarea, [data-action]'
    );
    if (!hit || hit.tagName.toLowerCase() !== candidate.tag) return null;
    const node = hit.closest("[data-node-id]")?.getAttribute("data-node-id") ?? "";
    const svg = hit.querySelector("svg")?.innerHTML.replace(/\s+/g, " ").trim().slice(0, 120) ?? "";
    const text = hit.matches("input, textarea, select") ? "" : hit.innerText;
    const name = (hit.getAttribute("aria-label") || hit.getAttribute("title") || text || "").trim();
    return node === candidate.ancestor_node_id && name === candidate.accessible_name ? svg : null;
  }, { cx, cy, candidate });
  if (fingerprint === null || (fingerprint !== candidate.svg_fingerprint && sha256Hex(fingerprint) !== candidate.svg_fingerprint)) {
    throw new Error("SOM_STALE_COORDINATES: hit target changed since capture");
  }
  await page.mouse.click(cx, cy);
}
