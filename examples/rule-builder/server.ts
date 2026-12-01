import http from "node:http";
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";

export type SandboxVariant =
  | "v1_healthy"
  | "v1_legacy_icons"
  | "v1_wrong_parent_bug"
  | "v1_missing_correlation"
  | "v2_ui_drift"
  | "v2_drift_and_bug";

export interface RuleCondition {
  conditionId: string;
  parentNodeId: string;
  field: string;
  operator: string;
  value: string;
  runMarker: string;
  createdAt: string;
}

export interface RuleGroupNode {
  nodeId: string;
  label: string;
  kind: "group";
}

export interface RuleRecord {
  ruleId: string;
  name: string;
  version: number;
  runMarker: string;
  nodes: RuleGroupNode[];
  conditions: RuleCondition[];
}

export interface RuleBuilderServerHandle {
  url: string;
  port: number;
  variant: SandboxVariant;
  buildId: string;
  close: () => Promise<void>;
  getRule: (ruleId: string) => RuleRecord | undefined;
  listRules: () => RuleRecord[];
}

const OPERATORS_BY_FIELD: Record<string, string[]> = {
  amount: ["GT", "GTE", "LT", "EQ"],
  region: ["EQ", "IN", "NEQ"],
  tier: ["EQ", "NEQ"]
};

function createDefaultRule(ruleId: string, runMarker: string): RuleRecord {
  return {
    ruleId,
    name: `Draft Rule (${runMarker})`,
    version: 1,
    runMarker,
    nodes: [
      { nodeId: "grp-region", label: "Region Rules", kind: "group" },
      { nodeId: "grp-tier", label: "Tier Rules", kind: "group" }
    ],
    conditions: [
      {
        conditionId: `cond-seed-region-${ruleId}`,
        parentNodeId: "grp-region",
        field: "region",
        operator: "EQ",
        value: "APAC",
        runMarker,
        createdAt: new Date().toISOString()
      },
      {
        conditionId: `cond-seed-tier-${ruleId}`,
        parentNodeId: "grp-tier",
        field: "tier",
        operator: "EQ",
        value: "GOLD",
        runMarker,
        createdAt: new Date().toISOString()
      }
    ]
  };
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(body);
}

function renderHtml(variant: SandboxVariant, buildId: string): string {
  const isLegacy = variant === "v1_legacy_icons";
  const isDrift = variant === "v2_ui_drift" || variant === "v2_drift_and_bug";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>RuleForge · Condition Tree Studio (${variant})</title>
  <style>
    :root {
      --bg: #f3f6f4;
      --surface: #ffffff;
      --surface-alt: #f8faf9;
      --ink: #142623;
      --muted: #526864;
      --border: #d5e0db;
      --primary: #14533c;
      --primary-hover: #0e3f2d;
      --accent-soft: #e2f2ea;
      --danger: #a63228;
      --toast-bg: #124733;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--ink); font-size: 14px; line-height: 1.45; }
    header {
      background: #132c26; color: #eef8f3; padding: 14px 24px;
      display: flex; align-items: center; justify-content: space-between;
      border-bottom: 3px solid #59ad86;
    }
    header .title-wrap { display: flex; align-items: baseline; gap: 12px; }
    header h1 { margin: 0; font-size: 18px; letter-spacing: 0.02em; }
    header .badge {
      font-family: ui-monospace, monospace; font-size: 12px;
      background: rgba(165, 214, 191, 0.16); color: #b6e3cd;
      border: 1px solid rgba(165, 214, 191, 0.35); border-radius: 999px;
      padding: 2px 10px;
    }
    .layout {
      max-width: 1180px; margin: 20px auto; padding: 0 20px;
      display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 18px;
    }
    @media (max-width: 820px) { .layout { grid-template-columns: 1fr; } }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 10px; overflow: hidden; box-shadow: 0 1px 3px rgba(16, 36, 30, 0.05);
    }
    .card-head {
      padding: 12px 16px; background: var(--surface-alt); border-bottom: 1px solid var(--border);
      display: flex; align-items: center; justify-content: space-between;
    }
    .card-head h2 { margin: 0; font-size: 15px; font-weight: 650; }
    .card-body { padding: 16px; }
    .rule-meta {
      display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
      margin-bottom: 14px; padding: 10px 12px; background: var(--surface-alt);
      border: 1px solid var(--border); border-radius: 8px; font-size: 13px; color: var(--muted);
    }
    .rule-meta strong { color: var(--ink); }
    .tree-root { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
    .tree-node {
      border: 1px solid var(--border); border-radius: 8px; background: #fff;
      transition: border-color 0.15s ease;
    }
    .tree-node.selected { border-color: var(--primary); box-shadow: 0 0 0 2px rgba(20, 83, 60, 0.12); }
    .node-row {
      display: flex; align-items: center; justify-content: space-between;
      padding: 10px 12px; gap: 8px;
    }
    .node-left { display: flex; align-items: center; gap: 8px; min-width: 0; }
    .node-label { font-weight: 620; color: var(--ink); }
    .node-count {
      font-size: 12px; color: var(--muted); background: #edf3f0;
      padding: 1px 7px; border-radius: 999px;
    }
    .icon-actions, .rf-drift-actions { display: inline-flex; gap: 6px; align-items: center; }
    .rf-icon-btn {
      width: 30px; height: 30px; border-radius: 6px; border: 1px solid var(--border);
      background: #fff; color: var(--ink); cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; padding: 0;
    }
    .rf-icon-btn:hover { background: var(--accent-soft); border-color: var(--primary); color: var(--primary); }
    .rf-icon-btn svg { width: 15px; height: 15px; pointer-events: none; }
    .node-children {
      list-style: none; margin: 0; padding: 0 12px 12px 38px;
      display: flex; flex-direction: column; gap: 6px;
    }
    [hidden] { display: none !important; }
    .rf-icon-btn[aria-expanded="true"] svg { transform: rotate(90deg); }
    .cond-leaf {
      display: flex; align-items: center; justify-content: space-between;
      padding: 7px 10px; border-radius: 6px; background: var(--surface-alt);
      border: 1px solid #e1eae6; font-family: ui-monospace, monospace; font-size: 12.5px;
    }
    .cond-leaf .cond-id { color: var(--muted); font-size: 11px; }
    .loading-hint { font-size: 12px; color: var(--muted); padding: 4px 0; }
    .form-grid { display: flex; flex-direction: column; gap: 12px; }
    .field-group { display: flex; flex-direction: column; gap: 5px; }
    .field-group label { font-size: 12.5px; font-weight: 620; color: var(--muted); }
    .field-group input, .field-group select {
      height: 36px; padding: 0 10px; border: 1px solid #bfcec7;
      border-radius: 6px; font-size: 14px; background: #fff; color: var(--ink);
    }
    .field-group input:focus, .field-group select:focus {
      outline: 2px solid rgba(20, 83, 60, 0.25); border-color: var(--primary);
    }
    .btn-row { display: flex; gap: 10px; margin-top: 6px; }
    .btn-primary {
      background: var(--primary); color: #fff; border: none; border-radius: 6px;
      padding: 9px 16px; font-size: 14px; font-weight: 600; cursor: pointer;
    }
    .btn-primary:hover { background: var(--primary-hover); }
    .btn-primary:disabled { opacity: 0.55; cursor: not-allowed; }
    .btn-secondary {
      background: #fff; color: var(--ink); border: 1px solid var(--border);
      border-radius: 6px; padding: 9px 14px; font-size: 14px; cursor: pointer;
    }
    .toast {
      position: fixed; right: 20px; bottom: 20px; z-index: 50;
      background: var(--toast-bg); color: #f2fbf6; padding: 11px 16px;
      border-radius: 8px; box-shadow: 0 8px 24px rgba(12, 34, 26, 0.22);
      font-weight: 550; font-size: 13.5px; display: none;
    }
    .toast.visible { display: block; }
    .editor-empty { color: var(--muted); padding: 18px 0; font-size: 13.5px; }
  </style>
</head>
<body>
  <header>
    <div class="title-wrap">
      <h1>RuleForge · Condition Tree Studio</h1>
      <span class="badge" data-testid="variant-badge">${variant}</span>
      <span class="badge" data-testid="build-badge">${buildId}</span>
    </div>
    <span class="badge" id="status-pill">Ready</span>
  </header>

  <main class="layout">
    <section class="card" aria-label="Condition Tree">
      <div class="card-head">
        <h2>Condition Breakdown Tree</h2>
        <span id="tree-version" data-testid="rule-version">v1</span>
      </div>
      <div class="card-body">
        <div class="rule-meta" data-testid="rule-meta">
          <span>Rule ID: <strong id="meta-rule-id">loading...</strong></span>
          <span>Run Marker: <strong id="meta-run-marker">—</strong></span>
        </div>
        <ul id="condition-tree" class="tree-root" data-testid="condition-tree" aria-busy="false"></ul>
      </div>
    </section>

    <section class="card" aria-label="Condition Editor" data-testid="editor-panel">
      <div class="card-head">
        <h2>Condition Editor</h2>
        <span id="editor-target-badge" data-testid="editor-target-badge">No parent selected</span>
      </div>
      <div class="card-body">
        <p id="editor-empty" class="editor-empty">
          Expand a parent rule group and click its <strong>+</strong> icon button to attach a new condition.
        </p>
        <form id="condition-form" class="form-grid" hidden>
          <div class="field-group">
            <label for="cond-field">Field</label>
            <select id="cond-field" data-testid="cond-field">
              <option value="amount">amount</option>
              <option value="region">region</option>
              <option value="tier">tier</option>
            </select>
          </div>
          <div class="field-group">
            <label for="cond-operator">Operator</label>
            <select id="cond-operator" data-testid="cond-operator" aria-busy="false"></select>
          </div>
          <div class="field-group">
            <label for="cond-value">Value</label>
            <input id="cond-value" type="text" data-testid="cond-value" placeholder="e.g. 50000" />
          </div>
          <div class="btn-row">
            <button type="submit" class="btn-primary" data-testid="save-condition-btn">Save Condition</button>
            <button type="button" class="btn-secondary" id="cancel-btn" data-testid="cancel-condition-btn">Cancel</button>
          </div>
        </form>
      </div>
    </section>
  </main>

  <div id="toast" class="toast" role="status" data-testid="save-toast"></div>

  <script>
    const VARIANT = ${JSON.stringify(variant)};
    const IS_LEGACY = ${JSON.stringify(isLegacy)};
    const IS_DRIFT = ${JSON.stringify(isDrift)};

    const params = new URLSearchParams(window.location.search);
    let activeRuleId = params.get("ruleId") || "rule-default";
    let activeRunMarker = params.get("runMarker") || "DEMO-LOCAL";
    let currentRule = null;
    let selectedParentId = null;
    const expandedNodes = new Set();
    const loadedChildren = new Map();

    const SVG_CHEVRON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 3l6 5-6 5"/></svg>';
    const SVG_PLUS = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"><path d="M8 3v10M3 8h10"/></svg>';
    const SVG_EDIT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 13l2.5-.5L13 5l-2-2-7.5 7.5L3 13z"/></svg>';
    const SVG_TRASH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 4h10M6 4V2.5h4V4M5 4l.6 9.5h4.8L11 4"/></svg>';

    function showToast(msg) {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("visible");
      document.getElementById("status-pill").textContent = msg;
    }

    async function loadOperators(field) {
      const select = document.getElementById("cond-operator");
      select.setAttribute("aria-busy", "true");
      select.disabled = true;
      const res = await fetch("/api/meta/operators?field=" + encodeURIComponent(field));
      const data = await res.json();
      select.innerHTML = "";
      for (const op of data.operators) {
        const opt = document.createElement("option");
        opt.value = op;
        opt.textContent = op;
        select.appendChild(opt);
      }
      select.disabled = false;
      select.setAttribute("aria-busy", "false");
    }

    async function loadNodeChildren(nodeId) {
      const treeEl = document.getElementById("condition-tree");
      treeEl.setAttribute("aria-busy", "true");
      const res = await fetch("/api/rules/" + encodeURIComponent(activeRuleId) + "/nodes/" + encodeURIComponent(nodeId) + "/children");
      const data = await res.json();
      loadedChildren.set(nodeId, data.conditions);
      treeEl.setAttribute("aria-busy", "false");
      renderTree();
    }

    function openEditorForParent(node) {
      selectedParentId = node.nodeId;
      document.getElementById("editor-empty").hidden = true;
      document.getElementById("condition-form").hidden = false;
      document.getElementById("editor-target-badge").textContent = "Target: " + node.label + " (" + node.nodeId + ")";
      document.getElementById("cond-field").value = "amount";
      document.getElementById("cond-value").value = "";
      loadOperators("amount");
      renderTree();
    }

    function renderTree() {
      const treeEl = document.getElementById("condition-tree");
      treeEl.innerHTML = "";
      if (!currentRule) return;

      document.getElementById("meta-rule-id").textContent = currentRule.ruleId;
      document.getElementById("meta-run-marker").textContent = currentRule.runMarker;
      document.getElementById("tree-version").textContent = "v" + currentRule.version;

      // On v2_ui_drift / v2_drift_and_bug, reorder siblings so brittle nth-child index scripts fail!
      const orderedNodes = IS_DRIFT ? [...currentRule.nodes].reverse() : [...currentRule.nodes];

      for (const node of orderedNodes) {
        const li = document.createElement("li");
        li.className = "tree-node" + (selectedParentId === node.nodeId ? " selected" : "");
        li.setAttribute("data-node-id", node.nodeId);

        const row = document.createElement("div");
        row.className = "node-row";

        const left = document.createElement("div");
        left.className = "node-left";

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "rf-icon-btn";
        toggleBtn.innerHTML = SVG_CHEVRON;
        toggleBtn.setAttribute("aria-expanded", String(expandedNodes.has(node.nodeId)));
        if (!IS_LEGACY) {
          toggleBtn.setAttribute("aria-label", "Expand " + node.label);
          toggleBtn.setAttribute("data-testid", "toggle-node");
        } else {
          toggleBtn.setAttribute("data-testid", "toggle-node");
        }
        toggleBtn.addEventListener("click", async () => {
          if (expandedNodes.has(node.nodeId)) {
            expandedNodes.delete(node.nodeId);
            renderTree();
          } else {
            expandedNodes.add(node.nodeId);
            renderTree();
            await loadNodeChildren(node.nodeId);
          }
        });

        const labelSpan = document.createElement("span");
        labelSpan.className = "node-label";
        labelSpan.textContent = node.label;

        const children = loadedChildren.get(node.nodeId) ?? currentRule.conditions.filter((c) => c.parentNodeId === node.nodeId);
        const countBadge = document.createElement("span");
        countBadge.className = "node-count";
        countBadge.textContent = children.length + (children.length === 1 ? " item" : " items");

        left.appendChild(toggleBtn);
        left.appendChild(labelSpan);
        left.appendChild(countBadge);

        const actions = document.createElement("div");
        actions.className = IS_DRIFT ? "rf-drift-actions" : "icon-actions";

        const addBtn = document.createElement("button");
        addBtn.type = "button";
        addBtn.className = IS_DRIFT ? "rf-icon-btn rf-drift-add" : "rf-icon-btn";
        addBtn.innerHTML = SVG_PLUS;
        if (IS_LEGACY) {
          // Intentionally NO data-testid and NO aria-label (legacy icon-only pain point!)
        } else if (IS_DRIFT) {
          addBtn.setAttribute("data-testid", "tree-action-add-rule-node");
          addBtn.setAttribute("aria-label", "Attach condition under " + node.label);
        } else {
          addBtn.setAttribute("data-testid", "add-cond-btn");
          addBtn.setAttribute("aria-label", "Add condition to " + node.label);
        }
        addBtn.addEventListener("click", () => openEditorForParent(node));

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "rf-icon-btn";
        editBtn.innerHTML = SVG_EDIT;
        if (!IS_LEGACY) {
          editBtn.setAttribute("data-testid", "edit-group-btn");
          editBtn.setAttribute("aria-label", "Edit " + node.label);
        }
        editBtn.addEventListener("click", () => showToast("Edited group metadata: " + node.label));

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "rf-icon-btn";
        delBtn.innerHTML = SVG_TRASH;
        if (!IS_LEGACY) {
          delBtn.setAttribute("data-testid", "delete-group-btn");
          delBtn.setAttribute("aria-label", "Delete " + node.label);
        }
        delBtn.addEventListener("click", () => showToast("Cannot delete non-empty group"));

        actions.appendChild(addBtn);
        actions.appendChild(editBtn);
        actions.appendChild(delBtn);

        row.appendChild(left);
        row.appendChild(actions);
        li.appendChild(row);

        const childList = document.createElement("ul");
        childList.className = "node-children";
        childList.setAttribute("data-testid", "node-children");
        childList.hidden = !expandedNodes.has(node.nodeId);
        if (expandedNodes.has(node.nodeId)) {
          if (!loadedChildren.has(node.nodeId)) {
            const loading = document.createElement("li");
            loading.className = "loading-hint";
            loading.textContent = "Loading conditions...";
            childList.appendChild(loading);
          } else {
            for (const cond of loadedChildren.get(node.nodeId)) {
              const cLi = document.createElement("li");
              cLi.className = "cond-leaf";
              cLi.setAttribute("data-condition-id", cond.conditionId);
              const expression = document.createElement("span");
              expression.textContent = [cond.field, cond.operator, cond.value].join(" ");
              const id = document.createElement("span");
              id.className = "cond-id";
              id.textContent = cond.conditionId;
              cLi.append(expression, id);
              childList.appendChild(cLi);
            }
          }
        }
        li.appendChild(childList);
        treeEl.appendChild(li);
      }
    }

    document.getElementById("cond-field").addEventListener("change", (ev) => {
      loadOperators(ev.target.value);
    });

    document.getElementById("cancel-btn").addEventListener("click", () => {
      selectedParentId = null;
      document.getElementById("condition-form").hidden = true;
      document.getElementById("editor-empty").hidden = false;
      renderTree();
    });

    document.getElementById("condition-form").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!selectedParentId) return;
      const field = document.getElementById("cond-field").value;
      const operator = document.getElementById("cond-operator").value;
      const value = document.getElementById("cond-value").value.trim();
      const res = await fetch("/api/rules/" + encodeURIComponent(activeRuleId) + "/conditions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          parentNodeId: selectedParentId,
          field,
          operator,
          value,
          runMarker: activeRunMarker
        })
      });
      const data = await res.json();
      if (res.ok && data.ok) {
        // Refresh rule & show green toast even on wrong-parent bug (silent false-pass trap!)
        const ruleRes = await fetch("/api/rules/" + encodeURIComponent(activeRuleId));
        currentRule = await ruleRes.json();
        // UI naively appends optimistic item under selectedParentId to simulate a deceptive UI!
        const list = loadedChildren.get(selectedParentId) ?? currentRule.conditions.filter((c) => c.parentNodeId === selectedParentId);
        const optimisticId = data.conditionId || ("ui-local-" + Date.now());
        if (!list.some((c) => c.conditionId === optimisticId)) {
          list.push({ conditionId: optimisticId, parentNodeId: selectedParentId, field, operator, value });
        }
        loadedChildren.set(selectedParentId, list);
        expandedNodes.add(selectedParentId);
        renderTree();
        showToast("Condition saved successfully");
      }
    });

    async function bootstrap() {
      const res = await fetch("/api/rules/" + encodeURIComponent(activeRuleId));
      if (res.ok) {
        currentRule = await res.json();
      } else {
        const seedRes = await fetch("/api/fixtures/seed", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ruleId: activeRuleId, runMarker: activeRunMarker })
        });
        currentRule = await seedRes.json();
      }
      renderTree();
    }
    bootstrap();
  </script>
</body>
</html>`;
}

export async function startRuleBuilderServer(options: {
  variant?: SandboxVariant;
  port?: number;
  host?: string;
  asyncDelayMs?: number;
} = {}): Promise<RuleBuilderServerHandle> {
  const variant: SandboxVariant = options.variant ?? "v1_healthy";
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const asyncDelayMs = options.asyncDelayMs ?? 35;
  const buildId = `rule-builder-${variant}-1.0.0`;

  const store = new Map<string, RuleRecord>();
  store.set("rule-default", createDefaultRule("rule-default", "DEMO-LOCAL"));

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url ?? "/", `http://${host}`);
      const pathname = urlObj.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && (pathname === "/" || pathname === "/rules")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(renderHtml(variant, buildId));
        return;
      }

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, { ok: true, variant, build_id: buildId });
        return;
      }

      if (method === "GET" && pathname === "/api/meta/operators") {
        const field = urlObj.searchParams.get("field") ?? "amount";
        await delay(asyncDelayMs);
        sendJson(res, 200, { field, operators: OPERATORS_BY_FIELD[field] ?? ["EQ"] });
        return;
      }

      if (method === "POST" && pathname === "/api/fixtures/seed") {
        const body = await readJsonBody(req);
        const runMarker = String(body.runMarker ?? `GP-${randomUUID().slice(0, 8)}`);
        const ruleId = String(body.ruleId ?? `rule-${randomUUID().slice(0, 8)}`);
        const existing = store.get(ruleId);
        if (existing && existing.runMarker !== runMarker) {
          sendJson(res, 409, { error: "Rule belongs to another run" });
          return;
        }
        const record = createDefaultRule(ruleId, runMarker);
        store.set(ruleId, record);
        sendJson(res, 201, record);
        return;
      }

      if (method === "GET" && pathname === "/api/rules" && urlObj.searchParams.has("runMarker")) {
        const runMarker = urlObj.searchParams.get("runMarker");
        const records = [...store.values()].filter(rule => rule.runMarker === runMarker)
          .map(rule => ({ ruleId: rule.ruleId, runMarker }));
        sendJson(res, 200, { runMarker, records });
        return;
      }

      const childrenMatch = pathname.match(/^\/api\/rules\/([^/]+)\/nodes\/([^/]+)\/children$/);
      if (method === "GET" && childrenMatch) {
        const ruleId = decodeURIComponent(childrenMatch[1]!);
        const nodeId = decodeURIComponent(childrenMatch[2]!);
        const rule = store.get(ruleId);
        if (!rule) {
          sendJson(res, 404, { error: "Rule not found" });
          return;
        }
        await delay(asyncDelayMs);
        sendJson(res, 200, {
          ruleId,
          nodeId,
          conditions: rule.conditions.filter((c) => c.parentNodeId === nodeId)
        });
        return;
      }

      const addCondMatch = pathname.match(/^\/api\/rules\/([^/]+)\/conditions$/);
      if (method === "POST" && addCondMatch) {
        const ruleId = decodeURIComponent(addCondMatch[1]!);
        const rule = store.get(ruleId);
        if (!rule) {
          sendJson(res, 404, { error: "Rule not found" });
          return;
        }
        const body = await readJsonBody(req);
        const requestedParent = String(body.parentNodeId ?? "");
        const field = String(body.field ?? "amount");
        const operator = String(body.operator ?? "GT");
        const value = String(body.value ?? "");
        const runMarker = String(body.runMarker ?? rule.runMarker);
        const conditionId = `cond-${randomUUID().slice(0, 8)}`;

        // Silent wrong-parent persistence bug in bug variants!
        const persistedParent =
          variant === "v1_wrong_parent_bug" || variant === "v2_drift_and_bug"
            ? requestedParent === "grp-region"
              ? "grp-tier"
              : "grp-region"
            : requestedParent;

        const condition: RuleCondition = {
          conditionId,
          parentNodeId: persistedParent,
          field,
          operator,
          value,
          runMarker,
          createdAt: new Date().toISOString()
        };
        rule.conditions.push(condition);
        rule.version += 1;

        if (variant === "v1_missing_correlation") {
          // Deliberately omits conditionId so same-flow correlation cannot be established!
          sendJson(res, 200, { ok: true, ruleId, version: rule.version, message: "Saved successfully" });
          return;
        }

        sendJson(res, 200, {
          ok: true,
          ruleId,
          conditionId,
          requestedParent,
          version: rule.version,
          message: "Saved successfully"
        });
        return;
      }

      const ruleMatch = pathname.match(/^\/api\/rules\/([^/]+)$/);
      if (ruleMatch) {
        const ruleId = decodeURIComponent(ruleMatch[1]!);
        const rule = store.get(ruleId);
        if (method === "GET") {
          if (!rule) {
            sendJson(res, 404, { error: "Rule not found" });
            return;
          }
          sendJson(res, 200, rule);
          return;
        }
        if (method === "DELETE") {
          if (!rule) {
            sendJson(res, 404, { error: "Rule not found" });
            return;
          }
          const marker = urlObj.searchParams.get("runMarker");
          if (!marker || marker !== rule.runMarker) {
            sendJson(res, 403, { error: "Cleanup rejected: runMarker ownership mismatch" });
            return;
          }
          store.delete(ruleId);
          sendJson(res, 200, { deleted: true, ruleId });
          return;
        }
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://${host}:${addr.port}`;

  return {
    url: baseUrl,
    port: addr.port,
    variant,
    buildId,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
    getRule: (ruleId: string) => store.get(ruleId),
    listRules: () => [...store.values()]
  };
}

// Allow standalone launch for live browser inspection: node dist/examples/rule-builder/server.js --variant v1_healthy --port 8788
const invokedDirectly =
  process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const variant = (getArg("--variant") as SandboxVariant | undefined) ?? "v1_healthy";
  const port = Number(getArg("--port") ?? "8788");
  startRuleBuilderServer({ variant, port })
    .then((handle) => {
      console.log(JSON.stringify({ ready: true, url: handle.url, variant: handle.variant, build_id: handle.buildId }));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
