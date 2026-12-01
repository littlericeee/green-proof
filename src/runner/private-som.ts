import type { ElementHandle, Page } from "@playwright/test";
import type { SomCandidate } from "../types.js";

export async function renderPrivateMarks(page: Page, scope: ElementHandle<HTMLElement>, max: number,
  labels: { element: ElementHandle<HTMLElement>; label: string }[] = []) {
  const scene = await scope.evaluate((root, { labels, max }) => {
    const bounds = root.getBoundingClientRect();
    const left = Math.max(0, bounds.left), top = Math.max(0, bounds.top);
    const right = Math.min(innerWidth, bounds.right), bottom = Math.min(innerHeight, bounds.bottom);
    if (right <= left || bottom <= top) throw new Error("STALE_REF");
    const shapes: Record<string, string[]> = { path: ["d"], polygon: ["points"], polyline: ["points"],
      line: ["x1", "y1", "x2", "y2"], circle: ["cx", "cy", "r"], ellipse: ["cx", "cy", "rx", "ry"],
      rect: ["x", "y", "width", "height", "rx", "ry"] };
    function iconGeometry(el: Element) {
      const svg = el.querySelector("svg");
      if (!svg) return;
      const v = svg.viewBox.baseVal;
      const viewBox = v.width > 0 && v.height > 0 ? [v.x, v.y, v.width, v.height] : [0, 0, 24, 24];
      const paths = [];
      for (const shape of Array.from(svg.querySelectorAll("path,polygon,polyline,line,circle,ellipse,rect")).slice(0, 16)) {
        if (shape.closest("text,title,desc,foreignObject,defs,mask,clipPath")) continue;
        const attrs: [string, string][] = [];
        for (const attr of shapes[shape.localName] ?? []) {
          const value = shape.getAttribute(attr);
          const syntax = attr === "d" ? /^[MmZzLlHhVvCcSsQqTtAa0-9Ee.,+\s-]+$/ : /^[0-9Ee.,+\s-]+$/;
          if (value && value.length <= 2048 && syntax.test(value)) attrs.push([attr, value]);
        }
        if (attrs.length) paths.push({ tag: shape.localName, attrs });
      }
      if (paths.length) return { viewBox, paths };
    }
    const marks = [];
    const controls = root.querySelectorAll<HTMLElement>('button,[role=button],[role=tab],[role=treeitem],a[href],input,select,textarea,[data-action]');
    for (const el of Array.from(controls)) {
      if (marks.length >= max) break;
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const r = el.getBoundingClientRect();
      const x = Math.max(left, r.left), y = Math.max(top, r.top);
      const width = Math.min(right, r.right) - x, height = Math.min(bottom, r.bottom) - y;
      if (width < 6 || height < 6 || !el.contains(document.elementFromPoint(x + width / 2, y + height / 2))) continue;
      marks.push({ id: marks.length + 1, bbox: { x, y, width, height }, icon: iconGeometry(el),
        label: labels.find(entry => entry.element === el)?.label });
    }
    return { left, top, width: Math.ceil(right - left), height: Math.ceil(bottom - top), marks };
  }, { labels, max });

  // A fresh browser context contains no target styles, scripts, frames, or pixels.
  const browser = page.context().browser();
  if (!browser) throw new Error("Private capture requires an isolated browser page");
  const blank = await browser.newPage({ viewport: { width: scene.width, height: scene.height }, deviceScaleFactor: 1 });
  try {
    await blank.evaluate(scene => {
      document.body.style.cssText = "margin:0;background:white;overflow:hidden";
      for (const { id, bbox, icon, label } of scene.marks) {
        const box = document.createElement("div");
        box.style.cssText = "position:absolute;box-sizing:border-box;border:2px solid #334155;background:#f1f5f9;color:#172033;overflow:hidden;font:12px sans-serif";
        Object.assign(box.style, { left: bbox.x - scene.left + "px", top: bbox.y - scene.top + "px",
          width: bbox.width + "px", height: bbox.height + "px" });
        box.append("#" + id + " ");
        if (icon) {
          const ns = "http://www.w3.org/2000/svg";
          const svg = document.createElementNS(ns, "svg");
          svg.setAttribute("viewBox", icon.viewBox.join(" "));
          svg.setAttribute("width", "14"); svg.setAttribute("height", "14");
          svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "#172033");
          for (const { tag, attrs } of icon.paths) {
            const shape = document.createElementNS(ns, tag);
            for (const [key, value] of attrs) shape.setAttribute(key, value);
            svg.append(shape);
          }
          box.append(svg);
        }
        if (label) box.append(label);
        document.body.append(box);
      }
    }, scene);
    const bytes = await blank.screenshot({ type: "png", scale: "css", timeout: 5000 });
    const candidates: SomCandidate[] = scene.marks.map(({ id, bbox }) => ({ mark_id: id, bbox,
      tag: "", role: "", accessible_name: "", aria_label: "", text: "", has_text: false, icon_kind: "",
      svg_fingerprint: "", ancestor_node_id: "", relative_index_in_node: 0, dom_snippet: "" }));
    return { bytes, candidates, offset: { x: scene.left, y: scene.top } };
  } finally { await blank.close(); }
}
