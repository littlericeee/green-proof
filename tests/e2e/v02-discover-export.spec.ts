import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { createAddConditionScenario, createRuleBuilderControlMap } from "../../examples/rule-builder/fixtures.js";
import { startRuleBuilderServer } from "../../examples/rule-builder/server.js";
import { runCli } from "../../src/cli.js";
import { computeControlMapDigest, computeRunPlanDigest, sealScenario, validateContract } from "../../src/contracts/validator.js";
import { WorkspaceLedger } from "../../src/storage/ledger.js";
import type { DiscoverMapResult, ScenarioContract } from "../../src/types.js";
import { approveExport } from "../export-plan.js";
import { createSandboxRunPlan } from "../../examples/rule-builder/fixtures.js";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const workspace = () => mkdtempSync(join(tmpdir(), "gp-discover-export-"));

test("run exec and standalone specs agree on negative visibility, expected wait text and watched 503 responses", async () => {
  test.setTimeout(180_000);
  const site = await serve((req, res) => {
    if (req.url === "/health") { res.writeHead(503); res.end(); return; }
    res.setHeader("content-type", "text/html");
    res.end(`<div data-testid="duplicate" hidden>Hidden</div><div data-testid="duplicate">Visible</div>
      <button data-testid="status" onclick="fetch('/health')">Waiting</button>
      ${req.url === "/ready" ? '<script>setTimeout(() => document.querySelector("button").textContent = "Ready", 250)</script>' : ""}`);
  });
  const ws = workspace();
  const ledger = new WorkspaceLedger(ws);
  try {
    const map = createRuleBuilderControlMap({});
    map.controls = ["duplicate", "status"].map(id => ({ control_id: id, control_type: "text", strategy_tier: "tier1_semantic",
      locator: { strategy: "testid", value: id } }));
    ledger.saveControlMap(map);
    for (const name of ["duplicate", "waiting", "ready", "unavailable"]) {
      const scenario = sealScenario({ contract_version: "1.0.0", scenario_id: "CHECK_" + name.toUpperCase(), version: 1,
        title: name, business_intent: "Verify UI and captured network evidence", coverage_mode: "ui", route: "/", preconditions: [],
        cleanup: { required: false }, network_watches: [{ watch_id: "health", method: "GET", url_pattern: "^/health$" }],
        sut_steps: [{ step_id: "S01", action: "navigate", url_path: "/" + name, must_use_ui: true },
          ...(name === "waiting" || name === "ready" ? [{ step_id: "S02", action: "wait_for_business_signal" as const, must_use_ui: true as const,
            timeout_ms: 1000, wait_signal: { kind: "control_visible" as const, control_id: "status", expected_text: "Ready" } }] :
            name === "unavailable" ? [{ step_id: "S02", action: "click_control" as const, control_id: "status", watch_id: "health",
              must_use_ui: true as const }] : [])],
        assertions: [{ assertion_id: "A01", mandatory: true, channel: "ui", control_id: name === "duplicate" ? "duplicate" : "status",
          comparator: "exists", expected: name !== "duplicate" }] });
      ledger.saveSealedScenario(scenario);
      const plan = createSandboxRunPlan({ scenario, map, baseUrl: site.url, buildId: map.build_id, runMarker: "verify-mark",
        planId: "PLAN-" + name.toUpperCase(), evidenceDir: "evidence" });
      ledger.saveRunPlan(plan);
      let output: unknown;
      const code = await runCli(["run", "exec", "--plan-id", plan.plan_id, "--workspace", ws], result => { output = result; });
      expect(code, JSON.stringify(output)).toBe(name === "ready" ? 0 : name === "unavailable" ? 11 : 12);
      await cli("spec", "export", "--workspace", ws, "--scenario-id", scenario.scenario_id, "--map-id", map.map_id,
        "--out", join(ws, name + ".spec.ts"), "--base-url", site.url);
    }
    symlinkSync(resolve("node_modules"), join(ws, "node_modules"), "junction");
    const result = await execute(process.execPath, [require.resolve("@playwright/test/cli"), "test", "--workers=1", "--reporter=list"],
      { cwd: ws }).then(v => ({ code: 0, stdout: v.stdout }), (e: { code: number; stdout: string }) => e);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("3 failed");
    expect(result.stdout).toContain("1 passed");
    for (const name of ["duplicate", "waiting", "unavailable"]) expect(result.stdout).toMatch(new RegExp("✘.*" + name + ".spec.ts"));
  } finally { ledger.close(); await site.close(); }
});

async function cli<T>(...args: string[]): Promise<T> {
  let result: unknown;
  const code = await runCli(args, output => { result = output; });
  expect(code, JSON.stringify(result)).toBe(0);
  return result as T;
}

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  return {
    url: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); })
  };
}

test("RuleForge discovery registers semantic bindings and identifies unlabelled legacy icons without interaction", async ({ page }) => {
  const ws = workspace();
  const ledger = new WorkspaceLedger(ws);
  try {
    for (const variant of ["v1_healthy", "v1_legacy_icons"] as const) {
      const site = await startRuleBuilderServer({ variant });
      try {
        const output = join(ws, "discovered.json");
        const result = await cli<DiscoverMapResult & { registered: boolean; map_sha256: string }>("map", "discover", "--url", site.url + "/rules",
          ...(variant === "v1_healthy" ? ["--workspace", ws, "--register", "--out", output] : []));
        const map = result.control_map;
        expect(validateContract("control-map", map)).toEqual({ valid: true, errors: [] });
        expect(result.routes_visited).toEqual([site.url + "/rules"]);
        expect(result.map_sha256).toBe(computeControlMapDigest(map));
        expect(map.containers.some(c => c.node_locator_template?.includes("${node_id}"))).toBe(true);
        expect(map.controls.every(c => /^[a-z0-9_.-]+$/.test(c.control_id))).toBe(true);
        expect(result.stats.tier1_semantic).toBeGreaterThan(0);
        if (variant === "v1_healthy") {
          expect(result.registered).toBe(true);
          expect(ledger.getControlMap(map.map_id, 1)).toEqual(map);
          expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(map);
          expect(map.controls.some(c => c.locator.value === "add-cond-btn")).toBe(true);
          expect(result.testability_debt_candidates).toEqual([]);
        } else {
          expect(result.registered).toBe(false);
          expect(result.stats.tier3_som_visual).toBe(3);
          expect(result.testability_debt_candidates.map(c => c.icon_kind).sort()).toEqual(["delete", "edit", "plus"]);
          await page.goto(site.url + "/rules");
          for (const debt of result.testability_debt_candidates) {
            const binding = map.controls.find(c => c.control_id === debt.control_id)!;
            expect(binding).toMatchObject({
              control_type: "icon_button", node_scoped: true, strategy_tier: "tier3_som_visual", locator: { strategy: "scoped_css" },
              som_fallback: { enabled: true, expected_icon_kind: debt.icon_kind, recommended_testid: debt.recommended_testid, max_candidates: 32 }
            });
            const node = page.locator(binding.som_fallback!.container_selector!).locator('[data-node-id="grp-region"]');
            await expect(node.locator(binding.locator.value!)).toHaveCount(1);
          }
        }
      } finally { await site.close(); }
    }
  } finally { ledger.close(); }
});

test("authenticated BFS excludes logout, blocks writes and direct and redirected cross-origin documents before delivery", async () => {
  const ws = workspace();
  const foreignHits: string[] = [], hits: string[] = [];
  let mutations = 0;
  const foreign = await serve((req, res) => { foreignHits.push(req.url!); res.end("Foreign document"); });
  const site = await serve((req, res) => {
    hits.push(req.url!);
    if (req.method === "POST") mutations++;
    if (req.url === "/login") {
      res.writeHead(302, { "set-cookie": "fixture=demo-session; Path=/; HttpOnly", location: "/ready" });
      res.end(); return;
    }
    if (req.url === "/jump") { res.writeHead(302, { location: foreign.url + "/redirected?private=fixture" }); res.end(); return; }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.headers.cookie !== "fixture=demo-session") { res.end("<main>Guest</main>"); return; }
    if (req.url === "/start") {
      res.end(`<main><h1>Account</h1><button>Member settings</button><button>+</button><button>⋮</button>
        <div style="opacity:0"><button>Invisible control</button></div>
        <input id="anonymous"><label for="project">Project name</label><input id="project">
        <a href="/next#fragment">More</a><a href="/next">More again</a><a href="/logout">Exit</a>
        <a href="/end">Sign-out</a><a href="${foreign.url}/link">External</a>
        <a href="/act?cmd=delete">Next</a><a href="/leave" aria-label="退出">Next</a>
        <a href="/leave2" title="注销">Next</a><a href="/leave3">删除</a>
        <a href="/leave4?cmd=删除">Next</a>
        <iframe src="${foreign.url}/direct"></iframe><iframe src="/jump"></iframe>
        <script>fetch("/api/mutate?private=fixture", {method:"POST"}).catch(() => {});</script></main>`);
    } else if (req.url === "/next") res.end("<title>Details</title><main><button>Member details</button><a href='/start#top'>Back</a></main>");
    else res.end("<main>Ready</main>");
  });
  try {
    await cli("auth", "login", "--workspace", ws, "--alias", "member", "--url", site.url + "/login", "--headless", "--wait-url", "/ready$");
    const result = await cli<DiscoverMapResult>("map", "discover", "--url", site.url + "/start#top", "--workspace", ws,
      "--auth-alias", "member", "--max-pages", "3");
    expect(result.routes_visited).toEqual([site.url + "/start", site.url + "/next"]);
    expect(result.route_inventory.map(r => [r.pathname, r.som_candidate_count])).toEqual([["/start", 2], ["/next", 0]]);
    expect(result.route_inventory[1]!.title).toBe("Details");
    const controls = result.control_map.controls;
    expect(controls.some(c => c.locator.name === "Member details")).toBe(true);
    expect(controls.some(c => c.locator.name === "Invisible control")).toBe(false);
    expect(controls.some(c => c.strategy_tier === "tier2_scoped_dom" && c.control_type === "input")).toBe(true);
    expect(controls.some(c => c.locator.strategy === "label" && c.locator.value === "Project name")).toBe(true);
    expect(result.blocked_requests).toEqual(expect.arrayContaining([
      "POST " + site.url + "/api/mutate", "GET " + foreign.url + "/direct", "GET " + foreign.url + "/redirected"
    ]));
    expect(result.blocked_requests.join(" ")).not.toContain("private=");
    expect(mutations).toBe(0);
    expect(hits).not.toContain("/logout");
    expect(hits).not.toContain("/end");
    expect(hits.filter(h => h.startsWith("/act?") || h.startsWith("/leave"))).toEqual([]);
    expect(foreignHits).toEqual([]);
  } finally { await site.close(); await foreign.close(); }
});

test("discovery follows distinct SPA routes with full navigation URLs, publishes query-free routes and unique row bindings", async ({ page }) => {
  const site = await serve((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<main><table><tr><td><button>Edit</button><input aria-label="Note"></td></tr>
      <tr><td><button>Edit</button><input aria-label="Note"></td></tr></table>
      <button data-testid="duplicate">A</button><button data-testid="duplicate">B</button>
      <a href="?q=private#/users?tab=private">Users</a><button id="current"></button></main>
      <script>function show() { current.textContent = location.hash.includes("users?tab=private") ? "Manage users" : "Open orders" }
      show(); onhashchange = show;</script>`);
  });
  try {
    const start = site.url + "/?q=private#/orders?filter=private";
    const result = await cli<DiscoverMapResult>("map", "discover", "--url", start, "--max-pages", "2");
    expect(result.control_map.route).toBe("/#/orders");
    expect(result.route_inventory.map(r => r.pathname)).toEqual(["/#/orders", "/#/users"]);
    expect(result.routes_visited).toEqual(result.route_inventory.map(r => r.url));
    expect(result.routes_visited).toEqual([site.url + "/#/orders", site.url + "/#/users"]);
    expect(result.control_map.controls.some(c => c.locator.name === "Manage users")).toBe(true);
    await page.goto(start);
    const duplicates = result.control_map.controls.filter(c => c.locator.audited_legacy_reason?.startsWith("Duplicate"));
    expect(duplicates.length).toBeGreaterThanOrEqual(6);
    const css = new Set(duplicates.map(c => c.locator.value!));
    expect(css.size).toBe(6);
    for (const selector of css) await expect(page.locator("main").locator(selector)).toHaveCount(1);
  } finally { await site.close(); }
});

test("SoM capture blocks mutations, foreign documents, sockets and service workers and returns structural snippets", async () => {
  const ws = workspace();
  const hits: string[] = [];
  const foreign = await serve((req, res) => { hits.push("foreign"); res.end(); });
  const site = await serve((req, res) => {
    if (req.url !== "/") { hits.push(req.method + " " + req.url); res.end(); return; }
    res.setHeader("content-type", "text/html");
    res.end(`<input value="private-input" type="text" class="member">
      <a href="/private-link" onclick="/*private-handler*/">Open</a><textarea>private-text</textarea>
      <button data-testid="keep" aria-label="Current" data-token="private-attr"><svg><path data-token="private-svg"/></svg></button>
      <iframe src="${foreign.url}/jump"></iframe><script>
      fetch("/mutate?q=private-query", {method:"POST"}).catch(() => {});
      new WebSocket("ws://" + location.host + "/socket");
      navigator.serviceWorker.register("/sw.js").catch(() => {});</script>`);
  });
  try {
    const capture = await cli<{ blocked_requests: string[]; candidates: { dom_snippet: string }[] }>(
      "som", "capture", "--workspace", ws, "--url", site.url, "--output", join(ws, "view.png"));
    expect(capture.blocked_requests).toEqual(expect.arrayContaining(["POST " + site.url + "/mutate", "GET " + foreign.url + "/jump"]));
    expect(hits).toEqual([]);
    const snippets = capture.candidates.map(c => c.dom_snippet).join(" ");
    expect(snippets).toContain('<input type="text" class="member">');
    expect(snippets).toContain('data-testid="keep" aria-label="Current"><svg>…</svg>');
    expect(snippets).toContain(">Open</a>");
    expect(JSON.stringify(capture)).not.toContain("private-");
    expect(await runCli(["som", "capture", "--url", "file:///sample", "--output", join(ws, "bad.png")], () => {})).toBe(11);
  } finally { await site.close(); await foreign.close(); }
});

test("standalone guards restrict writes to the approved path and block foreign documents in both export modes", async () => {
  test.setTimeout(180_000);
  const ws = workspace();
  const ledger = new WorkspaceLedger(ws);
  const foreignHits: string[] = [], writes: string[] = [], visits: string[] = [];
  const foreign = await serve((req, res) => { foreignHits.push(req.url!); res.end(); });
  const site = await serve((req, res) => {
    if (req.method === "POST") { writes.push(req.url!); res.end("{}"); return; }
    visits.push(req.url!);
    if (req.url === "/jump") { res.writeHead(302, { location: foreign.url + "/redirect" }); res.end(); return; }
    res.setHeader("content-type", "text/html");
    res.end(`<button id="save">Save</button><iframe src="${foreign.url}/document"></iframe><iframe src="/jump"></iframe>
      <script>save.onclick = async () => {
        await fetch("/other", {method:"POST"}).catch(() => {});
        await fetch("/allowed", {method:"POST"}).catch(() => {});
        save.textContent="Done";
      }</script>`);
  });
  try {
    const map = createRuleBuilderControlMap({});
    map.controls = [{ control_id: "save", control_type: "button", strategy_tier: "tier2_scoped_dom",
      locator: { strategy: "scoped_css", value: "#save", audited_legacy_reason: "Stable fixture id" } }];
    ledger.saveControlMap(map);
    for (const write of [false, true]) {
      const scenario = sealScenario({ contract_version: "1.0.0", scenario_id: write ? "SCEN_WRITE" : "SCEN_READ",
        version: 1, title: "Guarded navigation", business_intent: "Observe allowed requests", coverage_mode: "ui", route: "/",
        preconditions: [], cleanup: { required: false }, network_watches: [{ watch_id: "allowed", method: "POST", url_pattern: "^/allowed$" }],
        sut_steps: [{ step_id: "S01", action: "navigate", url_path: write ? "screen" : "/", must_use_ui: true },
          { step_id: "S02", action: "click_control", control_id: "save", must_use_ui: true,
            ...(write && { is_write_action: true, watch_id: "allowed" }) }],
        assertions: [{ assertion_id: "A01", mandatory: true, channel: "ui", control_id: "save", comparator: "equals", expected: "Done" }]
      } satisfies ScenarioContract);
      ledger.saveSealedScenario(scenario);
      const plan = write ? approveExport(ledger, scenario, map, site.url + "/tenant/") : undefined;
      if (plan) {
        plan.allowed_writes = ["POST ^/allowed$"];
        plan.plan_sha256 = computeRunPlanDigest(plan);
        ledger.saveRunPlan(plan);
      }
      await cli("spec", "export", "--workspace", ws, "--map-id", map.map_id, "--scenario-id", scenario.scenario_id,
        "--out", join(ws, scenario.scenario_id + ".spec.ts"), "--base-url", site.url + "/tenant", ...(plan ? ["--plan-id", plan.plan_id] : []));
    }
    symlinkSync(resolve("node_modules"), join(ws, "node_modules"), "junction");
    const result = await execute(process.execPath, [require.resolve("@playwright/test/cli"), "test", "--workers=1", "--reporter=list"],
      { cwd: ws, env: { ...process.env, BASE_URL: site.url + "/tenant" } }).catch(e => e);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("2 failed");
    expect(result.stdout).toContain("Unauthorized writes or cross-origin navigations blocked:");
    expect(result.stdout).toContain("POST " + site.url + "/other");
    expect(writes).toEqual(["/allowed"]);
    expect(visits).toContain("/tenant/screen");
    expect(foreignHits).toEqual([]);
  } finally { ledger.close(); await site.close(); await foreign.close(); }
});

test("standalone export typechecks, passes healthy fullstack execution and detects wrong persisted data with cleanup", async () => {
  test.setTimeout(300_000);
  const ws = workspace();
  const site = await startRuleBuilderServer({ variant: "v1_healthy" });
  const ledger = new WorkspaceLedger(ws);
  try {
    const map = createRuleBuilderControlMap({});
    const draft = createAddConditionScenario();
    delete draft.sealed;
    draft.sut_steps.push({ step_id: "S10", action: "wait_for_business_signal", must_use_ui: true,
      wait_signal: { kind: "response_watch", watch_id: "watch_save_condition" } });
    draft.assertions.push(
      { assertion_id: "A04", mandatory: true, channel: "backend", probe_recipe: "rule_builder.probe_by_marker",
        same_flow_var: "condition_id", field_path: "exists", comparator: "equals", expected: true },
      { assertion_id: "A05", mandatory: true, channel: "backend", probe_recipe: "http.readonly_json_probe",
        same_flow_var: "rule_id", probe_params: { path: "/api/rules/${same_flow_key}", identity_field: "ruleId" }, field_path: "version", comparator: "equals", expected: 2 },
      { assertion_id: "A06", mandatory: true, channel: "network", watch_id: "watch_save_condition", field_path: "condition_id",
        comparator: "exists", expected: true },
      { assertion_id: "A07", mandatory: false, channel: "backend", probe_recipe: "http.readonly_json_probe",
        same_flow_var: "rule_id", probe_params: { path: "/api/rules/${rule_id}", identity_field: "version" }, comparator: "exists", expected: true },
      { assertion_id: "A08", mandatory: false, channel: "backend", probe_recipe: "http.readonly_json_probe",
        same_flow_var: "rule_id", probe_params: { path: "/health" }, comparator: "exists", expected: true }
    );
    const scenario = sealScenario(draft);
    ledger.saveSealedScenario(scenario);
    ledger.saveControlMap(map);
    const output = join(ws, "exported.spec.ts");
    const plan = approveExport(ledger, scenario, map, site.url);
    const exportArgs = ["spec", "export", "--workspace", ws, "--scenario-id", scenario.scenario_id, "--map-id", map.map_id,
      "--out", output, "--strict-deterministic", "--plan-id", plan.plan_id];
    const summary = await cli(...exportArgs);
    expect(summary).toMatchObject({ exported: true, output_path: output, warnings: [], testability_debt_controls: [] });
    // Supply the existing toolchain in the isolated consumer project.
    symlinkSync(resolve("node_modules"), join(ws, "node_modules"), "junction");
    await execute(process.execPath, [require.resolve("typescript/bin/tsc"), "--strict", "--noUncheckedIndexedAccess",
      "--target", "ES2023", "--module", "NodeNext", "--skipLibCheck", "--noEmit", output], { cwd: ws });

    const marker = "export-fixture";
    const childEnv = { ...process.env, BASE_URL: site.url, GREEN_PROOF_RUN_MARKER: marker };
    const args = [require.resolve("@playwright/test/cli"), "test", "exported.spec.ts", "--workers=1", "--reporter=list,json"];
    const report = join(ws, "report.json");
    const passed = await execute(process.execPath, args, { cwd: ws, env: { ...childEnv, PLAYWRIGHT_JSON_OUTPUT_NAME: report } });
    expect(passed.stdout).toContain("1 passed");
    const annotations = readFileSync(report, "utf8");
    expect(annotations).toContain("optional-assertion-failed");
    expect(annotations).toContain("Read-only probe identity_field mismatch");
    expect(annotations).toContain("requires path interpolation");
    expect(site.listRules().map(rule => rule.ruleId)).toEqual(["rule-default"]);

    const buggy = await startRuleBuilderServer({ variant: "v1_wrong_parent_bug" });
    try {
      const wrongOrigin = await execute(process.execPath, args, { cwd: ws, env: { ...childEnv, BASE_URL: buggy.url } }).catch(e => e);
      expect(wrongOrigin.code).toBe(1);
      expect(wrongOrigin.stdout).toContain("BASE_URL outside approved origin");
      const wrongPath = await execute(process.execPath, args, { cwd: ws, env: { ...childEnv, BASE_URL: site.url + "/other" } }).catch(e => e);
      expect(wrongPath.code).toBe(1);
      expect(wrongPath.stdout).toContain("BASE_URL outside approved base path");
      approveExport(ledger, scenario, map, buggy.url);
      await cli(...exportArgs);
      const failed = await execute(process.execPath, args, { cwd: ws, env: { ...childEnv, BASE_URL: buggy.url } })
        .then(() => ({ code: 0, stdout: "" }), (error: { code: number; stdout: string }) => error);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toContain("1 failed");
      expect(failed.stdout).toContain("subset_match");
      expect(buggy.listRules().map(rule => rule.ruleId)).toEqual(["rule-default"]);
    } finally { await buggy.close(); }

    draft.version++;
    draft.network_watches!.find(w => w.watch_id === "watch_save_condition")!.url_pattern = "^/never-observed$";
    draft.sut_steps.find(s => s.is_write_action)!.timeout_ms = 1000;
    const unknown = sealScenario(draft);
    ledger.saveSealedScenario(unknown);
    approveExport(ledger, unknown, map, site.url);
    await cli(...exportArgs);
    const unconfirmed = await execute(process.execPath, [...args, "--workers=2", "--repeat-each=2"], { cwd: ws,
      env: { ...childEnv, GREEN_PROOF_RUN_MARKER: "shared prefix", PLAYWRIGHT_JSON_OUTPUT_NAME: report } }).catch(e => e);
    expect(unconfirmed.code).toBe(1);
    const remaining = site.listRules().filter(rule => rule.ruleId !== "rule-default");
    expect(new Set(remaining.map(r => r.runMarker)).size).toBe(2);
    expect(remaining).toHaveLength(2);
    const diagnostics = readFileSync(report, "utf8");
    const consumer = JSON.parse(diagnostics);
    for (const entry of consumer.suites[0].specs) {
      for (const run of entry.tests) {
        expect(run.results[0].error.message).toContain("toBe");
        expect(run.results[0].error.message).not.toContain("Reconciliation required");
      }
    }
    for (const rule of remaining) {
      expect(rule.runMarker).toMatch(/^shared-prefix-[0-9a-f-]{12}$/);
      expect(diagnostics).toContain("record preserved. runMarker=" + rule.runMarker + " ruleId=" + rule.ruleId);
    }
  } finally { ledger.close(); await site.close(); }
});
