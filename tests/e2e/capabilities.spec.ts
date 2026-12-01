import { execFile } from "node:child_process";
import { statSync, symlinkSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { runCli } from "../../src/cli.js";
import { computeRunPlanDigest, sealScenario } from "../../src/contracts/validator.js";
import { WorkspaceLedger } from "../../src/storage/ledger.js";
import type { ControlBinding, ControlMapContract, DiscoverMapResult, ScenarioContract } from "../../src/types.js";
import { approveExport } from "../export-plan.js";
import { cli, serve, workspace } from "./fixture-site.js";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);

function checklistMap(): ControlMapContract {
  const control = (id: string, type: ControlBinding["control_type"]): ControlBinding => ({
    control_id: id, control_type: type, strategy_tier: "tier1_semantic", locator: { strategy: "testid", value: id }
  });
  return { contract_version: "1.0.0", map_id: "checklist", version: 1, route: "/list", build_id: "fixture",
    containers: [], controls: [control("title", "input"), control("done", "input"), control("status", "text")] };
}

async function executeBoth(ledger: WorkspaceLedger, scenario: ScenarioContract, url: string, allowed: string[]) {
  const ws = ledger.workspacePath;
  const map = checklistMap();
  ledger.saveControlMap(map);
  ledger.saveSealedScenario(scenario);
  const plan = approveExport(ledger, scenario, map, url);
  plan.allowed_writes = allowed;
  plan.plan_sha256 = computeRunPlanDigest(plan);
  ledger.saveRunPlan(plan);
  const run = await cli<{ run_id: string; overall_verdict: string }>("run", "exec", "--workspace", ws, "--plan-id", plan.plan_id);
  expect(run.overall_verdict).toBe("PASS");
  const output = join(ws, "checklist.spec.ts");
  await cli("spec", "export", "--workspace", ws, "--plan-id", plan.plan_id, "--map-id", map.map_id,
    "--scenario-id", scenario.scenario_id, "--out", output);
  symlinkSync(resolve("node_modules"), join(ws, "node_modules"), "junction");
  await execute(process.execPath, [require.resolve("typescript/bin/tsc"), "--strict", "--noUncheckedIndexedAccess",
    "--target", "ES2023", "--module", "NodeNext", "--skipLibCheck", "--noEmit", output], { cwd: ws });
  const result = await execute(process.execPath, [require.resolve("@playwright/test/cli"), "test", "checklist.spec.ts",
    "--workers=1", "--reporter=list"], { cwd: ws });
  expect(result.stdout).toContain("1 passed");
  return { plan, record: ledger.getRunRecord(run.run_id)! };
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("checklist submits on Enter and verifies both watched checkbox transitions in runner and export", async () => {
  test.setTimeout(120_000);
  const writes: unknown[] = [];
  const site = await serve(async (req, res) => {
    if (req.url === "/items" && ["POST", "PATCH"].includes(req.method!)) {
      writes.push(await readBody(req));
      res.writeHead(200, { "content-type": "application/json" }).end('{"id":"todo-1"}');
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<input data-testid="title" id="title">
      <label hidden id="row"><input data-testid="done" type="checkbox" id="done">Done</label><output data-testid="status"></output>
      <script>
      const titleInput = document.querySelector("#title"), checkbox = document.querySelector("#done");
      const send = (method, data) => fetch("/items", {method, body: JSON.stringify(data)});
      titleInput.onkeydown = async event => {
        if (event.key === "Enter") { await send("POST", {title: titleInput.value}); document.querySelector("#row").hidden = false; }
      };
      checkbox.onchange = async () => { await send("PATCH", {done: checkbox.checked});
        document.querySelector("output").textContent = checkbox.checked ? "Done" : "Open"; };
      </script>`);
  });
  const ledger = new WorkspaceLedger(workspace());
  try {
    const scenario = sealScenario({ contract_version: "1.0.0", scenario_id: "CHECKLIST_KEYS", version: 1, title: "Submit and toggle an item",
      business_intent: "Add a checklist item, complete it and reopen it", route: "/", coverage_mode: "ui", preconditions: [],
      cleanup: { required: false }, network_watches: [
        { watch_id: "create", method: "POST", url_pattern: "^/items$", extract_vars: { item_id: "id" } },
        { watch_id: "toggle", method: "PATCH", url_pattern: "^/items$" }
      ], sut_steps: [
        { step_id: "S01", action: "navigate", url_path: "/", must_use_ui: true },
        { step_id: "S02", action: "press_key", value: "Tab", must_use_ui: true },
        { step_id: "S03", action: "fill_control", control_id: "title", value: "Review checklist", must_use_ui: true },
        { step_id: "S04", action: "press_key", control_id: "title", value: "Enter", must_use_ui: true, is_write_action: true, watch_id: "create" },
        { step_id: "S05", action: "check_control", control_id: "done", must_use_ui: true, is_write_action: true, watch_id: "toggle" },
        { step_id: "S06", action: "uncheck_control", control_id: "done", must_use_ui: true, is_write_action: true, watch_id: "toggle" }
      ], assertions: [{ assertion_id: "A01", channel: "ui", mandatory: true, control_id: "status", comparator: "equals", expected: "Open" }]
    });
    const { record } = await executeBoth(ledger, scenario, site.url, ["POST ^/items$", "PATCH ^/items$"]);
    expect(record.steps.every(s => s.must_use_ui_verified && s.grounding_mode === "tier1_semantic")).toBe(true);
    expect(record.same_flow_vars).toMatchObject({ item_id: "todo-1" });
    expect(record.write_intents.map(i => i.status)).toEqual(["committed", "committed", "committed"]);
    const cycle = [{ title: "Review checklist" }, { done: true }, { done: false }];
    expect(writes).toEqual([...cycle, ...cycle]);
  } finally { ledger.close(); await site.close(); }
});

test("generic REST seed, UI edit, keyed readback and deletion agree in runner, export and crash recovery", async () => {
  test.setTimeout(120_000);
  const items = new Map<string, string>(), events: string[] = [], markers: string[] = [];
  const site = await serve(async (req, res) => {
    if (req.url === "/tenant/items" && req.method === "POST") {
      const id = "item " + (markers.length + 1);
      const body = await readBody(req);
      markers.push(body.meta[0].marker);
      items.set(id, body.title);
      events.push("seed " + id);
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ item: { id, key: "row-" + markers.length }, batch: { id: "batch 1" } }));
      return;
    }
    if (req.url?.startsWith("/tenant/items/")) {
      const url = new URL(req.url, "http://fixture.test");
      const id = decodeURIComponent(url.pathname.slice("/tenant/items/".length));
      events.push(req.method + " " + id);
      if (!items.has(id)) { res.writeHead(404).end(); return; }
      if (req.method === "DELETE") {
        if (url.searchParams.get("batch") !== "batch 1") { res.writeHead(400).end(); return; }
        items.delete(id); res.writeHead(204).end(); return;
      }
      if (req.method === "PATCH") items.set(id, (await readBody(req)).title);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, title: items.get(id) }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<input data-testid="title"><output data-testid="status"></output>
      <script>const input = document.querySelector("input"); input.onkeydown = async e => {
        if (e.key !== "Enter") return;
        const id = new URL(location.href).searchParams.get("id");
        const r = await fetch("/tenant/items/" + encodeURIComponent(id), { method:"PATCH", body:JSON.stringify({title: input.value}) });
        document.querySelector("output").textContent = r.ok ? "Saved" : "Failed";
      };</script>`);
  });
  const ws = workspace(), ledger = new WorkspaceLedger(ws);
  try {
    const scenario = sealScenario({ contract_version: "1.0.0", scenario_id: "CHECKLIST_REST", version: 1, route: "/tenant/list",
      title: "Edit a seeded item", business_intent: "Verify that the saved checklist title persists", coverage_mode: "fullstack",
      preconditions: [{ recipe_id: "http.seed_json_post", params: { path: "items", body: { title: "Draft", meta: [{ marker: "${run_marker}" }] },
        record_key_field: "item.key", extract_vars: { item_id: "item.id", batch: "batch" } } }],
      network_watches: [{ watch_id: "save", method: "PATCH", url_pattern: "^/tenant/items/" }],
      sut_steps: [
        { step_id: "S01", action: "navigate", url_path: "/tenant/list?id=${item_id}", must_use_ui: true },
        { step_id: "S02", action: "fill_control", control_id: "title", value: "Reviewed", must_use_ui: true },
        { step_id: "S03", action: "press_key", value: "Enter", must_use_ui: true, is_write_action: true, watch_id: "save" }
      ], assertions: [
        { assertion_id: "A01", channel: "ui", control_id: "status", comparator: "equals", expected: "Saved", mandatory: true },
        { assertion_id: "A02", channel: "backend", probe_recipe: "http.readonly_json_probe", same_flow_var: "item_id",
          probe_params: { path: "/tenant/items/${item_id}", identity_field: "id" }, field_path: "title", comparator: "equals", expected: "Reviewed", mandatory: true }
      ], cleanup: { required: true, same_flow_var: "item_id", recipe_id: "http.cleanup_delete", params: { path: "items/${item_id}?batch=${batch.id}" } }
    });
    const { plan, record } = await executeBoth(ledger, scenario, site.url + "/tenant/",
      ["POST ^/tenant/items$", "PATCH ^/tenant/items/[^/]+$", "DELETE ^/tenant/items/[^/]+$"]);
    expect(record.same_flow_vars).toMatchObject({ item_id: "item 1", record_key: "row-1" });
    expect(record.write_intents.map(i => [i.record_key, i.cleanup_status])).toEqual([["row-1", "cleaned"], ["row-1", "cleaned"]]);
    expect(record.assertions[1]).toMatchObject({ status: "PASS", same_flow_key: "item 1", actual: "Reviewed" });
    expect(items.size).toBe(0);
    const crash = await runCli(["run", "exec", "--workspace", ws, "--plan-id", plan.plan_id, "--run-id", "interrupted", "--simulate-crash-after-submit"], () => {});
    expect(crash).toBe(11);
    expect(ledger.getRunRecord("interrupted")?.stop_reason).toBe("SIMULATED_CRASH_AFTER_SUBMIT");
    expect(items.size).toBe(1);
    const recovery = await cli("run", "reconcile", "--workspace", ws, "--run-id", "interrupted", "--probe-recipe", "http.readonly_json_probe",
      "--cleanup-recipe", "http.cleanup_delete");
    expect(recovery).toMatchObject({ cleanup_executed: true, cleanup_ok: true });
    expect(items.size).toBe(0);
    expect(events).toEqual([1, 2, 3].flatMap(i => ["seed", "PATCH", "GET", "DELETE"].map(action => action + " item " + i)));
    expect(markers[0]).toBe(record.run_marker);
    expect(markers[1]).toBeTruthy();
    expect(markers[1]).not.toBe(markers[0]);
  } finally { ledger.close(); await site.close(); }
});

test("one submit with two POST responses cleans both distinct records in the runner and exported spec", async () => {
  test.setTimeout(120_000);
  let count = 0;
  const records = new Set<string>(), deleted: string[] = [];
  const site = await serve(async (req, res) => {
    if (req.method === "POST" && req.url === "/items") {
      const id = "item-" + ++count;
      records.add(id);
      if (count % 2 === 0) await new Promise(done => setTimeout(done, 450));
      res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ id }));
    } else if (req.method === "DELETE") {
      const id = req.url!.slice("/items/".length);
      if (records.delete(id)) { deleted.push(id); res.writeHead(204).end(); } else res.writeHead(404).end();
    } else res.writeHead(200, { "content-type": "text/html" }).end(
      '<button data-testid="status" onclick="for(let i=0;i<2;i++) fetch(\'/items\',{method:\'POST\'})">Submit</button>');
  });
  const ledger = new WorkspaceLedger(workspace());
  try {
    const scenario = sealScenario({ contract_version: "1.0.0", scenario_id: "DOUBLE_SUBMIT", version: 1, route: "/",
      title: "Create two items", business_intent: "Submit and clean both items", coverage_mode: "ui", preconditions: [],
      sut_steps: [{ step_id: "S01", action: "navigate", url_path: "/", must_use_ui: true },
        { step_id: "S02", action: "click_control", control_id: "status", must_use_ui: true, is_write_action: true, watch_id: "created" }],
      network_watches: [{ watch_id: "created", method: "POST", url_pattern: "^/items$", extract_vars: { item_id: "id" } }],
      assertions: [{ assertion_id: "A01", channel: "network", watch_id: "created", comparator: "status_ok", expected: true, mandatory: true }],
      cleanup: { required: true, same_flow_var: "item_id", recipe_id: "http.cleanup_delete", params: { path: "/items/${item_id}" } } });
    const { record } = await executeBoth(ledger, scenario, site.url, ["POST ^/items$", "DELETE ^/items/"]);
    expect(record.write_intents.map(i => [i.record_key, i.cleanup_status])).toEqual([["item-1", "cleaned"], ["item-2", "cleaned"]]);
    expect(deleted.sort()).toEqual(["item-1", "item-2", "item-3", "item-4"]);
    expect(records.size).toBe(0);
  } finally { ledger.close(); await site.close(); }
});

test("som capture completes while a long-poll response remains open", async () => {
  test.setTimeout(15_000);
  let connected = false;
  const site = await serve((req, res) => {
    if (req.url === "/updates") { connected = true; res.writeHead(200, { "content-type": "text/plain" }); res.write("waiting"); return; }
    res.writeHead(200, { "content-type": "text/html" }).end('<button>Save</button><script>fetch("/updates").then(r => r.text())</script>');
  });
  try {
    const ws = workspace(), png = join(ws, "capture.png");
    const capture = await cli<{ candidates: unknown[] }>("som", "capture", "--url", site.url, "--workspace", ws, "--output", png);
    expect(connected).toBe(true);
    expect(capture.candidates.length).toBeGreaterThan(0);
    expect(statSync(png).size).toBeGreaterThan(0);
  } finally { await site.close(); }
});

test("map discover budgets distinct node templates before a footer Save button", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => `<li data-node-id="item-${i}"><button>Edit</button><button>Remove</button></li>`).join("");
  const site = await serve((_req, res) => res.writeHead(200, { "content-type": "text/html" })
    .end(`<main><ul role="tree">${rows}</ul><footer><button>Save</button></footer></main>`));
  try {
    const result = await cli<DiscoverMapResult>("map", "discover", "--url", site.url, "--max-controls", "15");
    expect(result.control_map.controls.map(c => [c.locator.name, !!c.node_scoped])).toEqual([["Edit", true], ["Remove", true], ["Save", false]]);
    expect(result.route_inventory[0]!.control_count).toBe(3);
  } finally { await site.close(); }
});
