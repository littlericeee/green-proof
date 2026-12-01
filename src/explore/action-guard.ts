import type { ExploreAction } from "../types.js";

// This function runs as a single browser task. The same pinned element, ancestor
// and state examined here receive the action. No selector is re-resolved to click.
export function inspectControl(el: HTMLElement, args: {
  origin: string; expected?: string; expectedElement?: Element; scope?: Element | null; node?: Element | null; action?: ExploreAction;
  value?: string; mark?: { x: number; y: number; scope: Element }; privateMark?: boolean;
}) {
  const panel = el.parentElement?.closest('[role="dialog"],dialog,[role="tabpanel"],main,[role="main"],nav') ?? null;
  const node = el.parentElement?.closest("[data-node-id]") ?? null;
  const tag = el.localName;
  const type = (el.getAttribute("type") ?? "").toLowerCase();
  const input = tag === "input" || tag === "textarea";
  const rawRole = el.getAttribute("role") ?? ({
    button: "button", a: "link", input: type === "search" ? "searchbox" : "textbox",
    textarea: "textbox", main: "main", nav: "navigation", dialog: "dialog", summary: "button", select: "combobox"
  } as Record<string, string>)[tag] ?? "group";
  const role = ["button", "tab", "treeitem", "link", "textbox", "searchbox", "main", "navigation", "dialog", "tabpanel", "combobox", "group", "tree", "region"].includes(rawRole) ? rawRole : "group";
  let text = "";
  const cell = "td,th,[role=cell],[role=gridcell]";
  if (["button", "tab", "link", "treeitem"].includes(role) && !input && !el.matches(cell)) {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = 0; n < 12 && text.length < 160; n++) {
      const leaf = walk.nextNode();
      if (!leaf) break;
      const excluded = leaf.parentElement?.closest("input,textarea,select,table,td,th,[role=cell],[role=gridcell],p,script,style,[hidden],[aria-hidden=true]");
      if (!excluded || !el.contains(excluded))
        text += (leaf.nodeValue ?? "").slice(0, 160 - text.length);
    }
    text = text.trim();
  }
  const labelled = (el.getAttribute("aria-labelledby") ?? "").trim().split(/\s+/).slice(0, 4).map(id => {
    const label = document.getElementById(id);
    return label && label.childElementCount === 0 && !label.closest(cell + ",input,textarea,p") ? label.textContent?.slice(0, 80) : "";
  }).filter(Boolean).join(" ");
  const label = (labelled || el.getAttribute("aria-label") || el.title || text || (el.closest(cell) && el.getAttribute("data-testid")) || "").trim().slice(0, 160);
  const href = el.closest("a")?.getAttribute("href") ?? null;
  const expanded = el.getAttribute("aria-expanded");
  const selected = el.getAttribute("aria-selected");
  const testid = el.getAttribute("data-testid") ?? "";
  const controls = el.getAttribute("aria-controls") ?? "";
  const ancestor = el.closest("a,button,input,form,[role=button],[role=link]");
  const button = el.closest("button");
  const form = (el as HTMLInputElement).form || el.closest("form");
  const inline = [el, ancestor, form].filter(Boolean).map(e => e!.getAttribute("onclick") ?? "").join(" ");
  const identity = JSON.stringify([location.href, tag, type, role, label, testid, el.id, href, expanded, selected, controls, inline,
    button?.type, !!form, el.getAttribute("aria-haspopup"), el.getAttribute("data-action"), panel?.id, node?.getAttribute("data-node-id")]);
  const rect = el.getBoundingClientRect();
  const visible = el.isConnected && rect.width > 0 && rect.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    !el.closest('[hidden],[inert],[aria-hidden=true]');
  const enabled = !el.matches(":disabled") && !el.closest("[aria-disabled=true]");
  const bad = /log[\s_-]*(?:out|in)|sign[\s_-]*(?:out|in)|switch[\s_-]*account|delete|destroy|remove|submit|save|publish|confirm|create|update|pay|checkout|transfer|退出|登出|登录|切换账号|注销|删除|提交|保存|发布|确认|支付|转账/i;
  const risk = [label, text, el.title, el.getAttribute("aria-label"), el.getAttribute("data-action"), controls, el.id, testid, inline].join(" ");
  const url = href === null ? null : URL.parse(href, location.href);
  let decoded = url?.href ?? "";
  try { decoded = decodeURIComponent(decoded); } catch { decoded = "delete"; }
  const unsafe = bad.test(risk) || (href !== null && (!url || url.origin !== args.origin || !/^https?:$/.test(url.protocol) || bad.test(decoded))) ||
    !!el.closest("a[download],a[target]:not([target='_self']),[formaction],[contenteditable]:not([contenteditable=false])") ||
    !!(button && (button.hasAttribute("type") ? button.type === "submit" || button.type === "reset" : button.form)) ||
    tag === "input" && !["", "text", "search"].includes(type) || el.closest("label") !== null;
  const actions: ExploreAction[] = [];
  if (visible && enabled && !unsafe) {
    if (["main", "region", "tabpanel", "dialog", "tree", "group", "navigation"].includes(role)) actions.push("scroll");
    if (input && !el.hasAttribute("readonly") && (/search|filter|搜索|筛选/i.test([type, role, label, el.getAttribute("placeholder"), el.getAttribute("name")].join(" ")))) actions.push("filter");
    if (!input && (["button", "tab", "treeitem", "link"].includes(role) || tag === "summary")) {
      if (label || (args.privateMark && tag === "button" && !form && (controls || expanded !== null || el.hasAttribute("aria-haspopup")))) {
        actions.push("click");
        if (role === "tab") actions.push("select_tab");
        if (expanded === "false" || tag === "summary" && !el.closest("details")?.open) actions.push("expand");
        if (controls || el.hasAttribute("aria-haspopup") || /open|show|details|打开|详情|展开/i.test(label)) actions.push("open_panel");
        if (/close|dismiss|cancel|关闭|取消/i.test(label)) actions.push("dismiss_panel");
      }
    }
  }
  let result = "OK";
  if (args.expected !== undefined && (!visible || args.expected !== identity || args.scope !== panel || args.node !== node ||
    args.expectedElement && args.expectedElement !== el)) result = "STALE_REF";
  else if (args.action) {
    const point = args.mark ?? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    const bounds = args.mark?.scope.getBoundingClientRect();
    if (args.mark && (!args.mark.scope.contains(el) || !bounds || point.x < bounds.left || point.y < bounds.top ||
      point.x >= bounds.right || point.y >= bounds.bottom)) result = "STALE_REF";
    else if (!actions.includes(args.action)) result = "ACTION_DENIED";
    else if (args.action !== "scroll" && !el.contains(document.elementFromPoint(point.x, point.y))) result = "STALE_REF";
    else if (args.action === "scroll") el.scrollBy({ top: Math.min(600, window.innerHeight), behavior: "instant" });
    else if (args.action === "filter") {
      if (typeof args.value !== "string") result = "ACTION_DENIED";
      else {
        const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, args.value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
    } else HTMLElement.prototype.click.call(el);
  }
  return {
    identity, role, label, testid, id: el.id, visible, enabled, actions, expanded, selected, result,
    small: !input && el.childElementCount === 0 && text.length <= 64
  };
}
