import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Browser } from "@playwright/test";
import { createSandboxRunPlan } from "../../examples/rule-builder/fixtures.js";
import { computeRunPlanDigest, sealScenario } from "../../src/contracts/validator.js";
import { saveAuthProfileData } from "../../src/auth/store.js";
import { runCli } from "../../src/cli.js";
import { executeApprovedPlan, reconcileRunWriteIntents } from "../../src/runner/executor.js";
import { captureSetOfMark, clickSomCandidate, resolveSomCandidate } from "../../src/runner/som.js";
import { WorkspaceLedger } from "../../src/storage/ledger.js";
import type { ControlMapContract, ScenarioContract } from "../../src/types.js";

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  return { server, url: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    close: () => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }) };
}

const marker = "fixture-marker";
function fixture(url: string, edit?: (draft: ScenarioContract, map: ControlMapContract) => void) {
  const ledger = new WorkspaceLedger(mkdtempSync(join(tmpdir(), "green-proof-browser-guards-")));
  const map: ControlMapContract = { contract_version: "1.0.0", map_id: "synthetic-map", version: 1, route: "/",
    build_id: "test", containers: [], controls: [
      { control_id: "save", control_type: "button", strategy_tier: "tier1_semantic", locator: { strategy: "testid", value: "save" } },
      { control_id: "missing", control_type: "text", strategy_tier: "tier1_semantic", locator: { strategy: "testid", value: "missing" } }
    ] };
  const draft: ScenarioContract = { contract_version: "1.0.0", scenario_id: "SYNTHETIC_CREATE", title: "Save a draft",
    version: 1, coverage_mode: "fullstack", business_intent: "Read back the submitted condition", route: "/",
    preconditions: [], cleanup: { required: true, recipe_id: "rule_builder.cleanup_rule", same_flow_var: "rule_id" },
    network_watches: [{ watch_id: "saved", method: "POST", url_pattern: "/api/rules/.+/conditions",
      extract_vars: { condition_id: "conditionId", rule_id: "ruleId" } }],
    sut_steps: [
      { step_id: "S01", action: "navigate", url_path: "/?runMarker=${run_marker}", must_use_ui: true },
      { step_id: "S02", action: "click_control", control_id: "save", watch_id: "saved", is_write_action: true,
        must_use_ui: true, timeout_ms: 3000 }
    ],
    assertions: [
      { assertion_id: "A01", channel: "ui", control_id: "missing", comparator: "exists", expected: false, mandatory: true },
      { assertion_id: "A02", channel: "backend", probe_recipe: "rule_builder.probe_condition",
        probe_params: { conditionId: "old" }, same_flow_var: "condition_id", field_path: "values",
        comparator: "equals", expected: { a: 1, b: 2 }, mandatory: true },
      { assertion_id: "A03", channel: "network", watch_id: "saved", comparator: "status_ok", expected: true, mandatory: true }
    ] };
  edit?.(draft, map);
  const scenario = sealScenario(draft);
  ledger.saveSealedScenario(scenario);
  ledger.saveControlMap(map);
  const plan = createSandboxRunPlan({ scenario, map, baseUrl: url, buildId: "test", runMarker: marker,
    planId: "PLAN-FIXTURE", evidenceDir: "evidence" });
  ledger.saveRunPlan(plan);
  return { ledger, plan, scenario, map, execute: (browser: Browser, runId = "run-guard") =>
    executeApprovedPlan({ ledger, plan, scenario, controlMap: map, runId, browser }) };
}

async function app(options: { status?: number; onSubmit?: () => void; delayButton?: boolean; failFirstDelete?: boolean; bodyDelay?: number; requireCookie?: boolean; rotateCookie?: boolean } = {}) {
  let storedMarker: string | null = null;
  let exists = false;
  let deletes = 0;
  const site = await serve((req, res) => {
    if (options.requireCookie && req.headers.cookie !== "member=fixture") { res.writeHead(404); res.end(); return; }
    if (req.url === "/api/fixtures/seed") { res.end(JSON.stringify({ ruleId: marker })); return; }
    const url = new URL(req.url!, "http://localhost");
    if (options.rotateCookie && url.pathname.startsWith("/api/") && req.headers.cookie !== "member=fresh") {
      res.writeHead(401); res.end(); return;
    }
    if (url.pathname === "/") {
      res.setHeader("content-type", "text/html");
      if (options.rotateCookie) res.setHeader("set-cookie", "member=fresh; Path=/; HttpOnly");
      res.end(`<html><body><script>
        setTimeout(() => {
          const button = document.createElement("button");
          button.dataset.testid = "save";
          button.textContent = "Save";
          button.onclick = () => fetch("/api/rules/draft/conditions" + location.search, {method: "POST"});
          document.body.append(button);
        }, ${options.delayButton ? 1150 : 0});
      </script></body></html>`);
      return;
    }
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      exists = true;
      storedMarker = url.searchParams.get("runMarker");
      options.onSubmit?.();
      res.writeHead(options.status ?? 201);
      res.flushHeaders();
      setTimeout(() => res.end(JSON.stringify({ ruleId: marker, conditionId: "fresh" })), options.bodyDelay ?? 220);
    } else if (req.method === "DELETE") {
      if (options.failFirstDelete) { options.failFirstDelete = false; res.writeHead(500); res.end("{}"); return; }
      if (req.url?.startsWith("/api/rules/" + marker + "?")) { exists = false; deletes++; }
      res.end("{}");
    } else if (url.pathname === "/api/rules") {
      const runMarker = url.searchParams.get("runMarker");
      res.end(JSON.stringify({ runMarker, records: exists && storedMarker === runMarker ? [{ ruleId: marker, runMarker }] : [] }));
    } else if (req.url === "/api/rules/" + marker && exists) {
      res.end(JSON.stringify({ ruleId: marker, runMarker: storedMarker, version: 2, conditions: [
        { conditionId: "old", values: {} }, { conditionId: "fresh", values: { b: 2, a: 1 }, runMarker: storedMarker }
      ] }));
    } else {
      res.writeHead(404);
      res.end("{}");
    }
  });
  return { ...site, exists: () => exists, deletes: () => deletes };
}

test("UI-only creation waits for mount and response JSON, verifies runtime ID, and cleans the captured record", async ({ browser }) => {
  const site = await app({ delayButton: true });
  const f = fixture(site.url, draft => {
    draft.sut_steps.push({ step_id: "S03", action: "wait_for_business_signal", watch_id: "saved",
      wait_signal: { kind: "response_watch" }, must_use_ui: true });
  });
  try {
    const result = await f.execute(browser);
    expect(result.overall_verdict, result.stop_reason).toBe("PASS");
    expect(result.steps.map(s => s.network_events?.length ?? 0)).toEqual([0, 1, 0]);
    expect(result.same_flow_vars).toEqual({ condition_id: "fresh", rule_id: marker });
    expect(result.cleanup_result.cleaned_records).toEqual([marker]);
    expect(result.write_intents[0]?.status).toBe("committed");
    expect(site.deletes()).toBe(1);
    const wrongId = await executeApprovedPlan({ ledger: f.ledger, plan: f.plan, scenario: f.scenario, controlMap: f.map,
      runId: "wrong-readback", browser, customRecipes: {
        "rule_builder.probe_condition": async () => ({ ok: true, data: { conditionId: "other", values: { a: 1, b: 2 } } })
      } });
    expect(wrongId.assertions.find(a => a.channel === "backend")?.status).toBe("FAIL");
  } finally { f.ledger.close(); await site.close(); }
});

test("approved session cookies authenticate setup, UI, backend, cleanup and recovery using the original account", async ({ browser }) => {
  const site = await app({ requireCookie: true });
  const f = fixture(site.url, draft => {
    draft.preconditions = [{ recipe_id: "rule_builder.seed_draft_rule", params: {} }];
  });
  try {
    saveAuthProfileData(f.ledger, f.plan.account_alias, { cookies: [
      { name: "member", value: "fixture", domain: new URL(site.url).hostname, path: "/" }
    ], origins: [] });
    const args = { ledger: f.ledger, plan: f.plan, scenario: f.scenario, controlMap: f.map, authAlias: f.plan.account_alias, browser };
    const normal = await executeApprovedPlan({ ...args, runId: "session-normal" });
    expect(normal.overall_verdict, normal.stop_reason).toBe("PASS");
    const crash = await executeApprovedPlan({ ...args, runId: "session-recovery", simulateCrashAfterSubmit: true });
    expect(crash.write_intents.find(i => i.step_id === "S02")?.status).toBe("submit_outcome_unknown");
    expect(site.exists()).toBe(true);
    const cliArgs = ["run", "reconcile", "--workspace", f.ledger.workspacePath, "--run-id", crash.run_id,
      "--probe-recipe", "rule_builder.probe_by_marker", "--cleanup-recipe", "rule_builder.cleanup_rule"];
    expect(await runCli(cliArgs, () => {})).toBe(11);
    expect(f.ledger.getWriteIntents(crash.run_id).find(i => i.step_id === "S02")?.status).toBe("submit_outcome_unknown");
    expect(site.exists()).toBe(true);
    expect(await runCli([...cliArgs, "--use-account-auth"], () => {})).toBe(0);
    expect(site.exists()).toBe(false);
    expect(site.deletes()).toBe(2);
  } finally { f.ledger.close(); await site.close(); }
});

test("unconfirmed submissions retain records and stop the next run", async ({ browser }) => {
  for (const mode of ["missing_watch", "rejected", "timeout"] as const) {
    const site = await app({ status: mode === "rejected" ? 409 : 201, bodyDelay: mode === "timeout" ? 1200 : 120 });
    const f = fixture(site.url, draft => {
      if (mode === "missing_watch") delete draft.sut_steps[1]!.watch_id;
      if (mode === "timeout") draft.sut_steps[1]!.timeout_ms = 500;
    });
    try {
      const result = await f.execute(browser);
      expect(result.overall_verdict).toBe("BLOCKED");
      expect(result.write_intents[0]?.status).toBe("submit_outcome_unknown");
      expect(result.cleanup_result.executed).toBe(false);
      expect(site.deletes()).toBe(0);
      expect((await f.execute(browser, "next")).stop_reason).toContain("Unreconciled");
    } finally { f.ledger.close(); await site.close(); }
  }
});

test("negative status expectations distinguish HTTP 204 from 404", async ({ browser }) => {
  for (const status of [204, 404]) {
    const site = await serve((req, res) => {
      if (req.url === "/check") { res.writeHead(status); res.end(); return; }
      res.setHeader("content-type", "text/html");
      res.end('<button data-testid="save" onclick="fetch(\'/check\')">Check</button>');
    });
    const f = fixture(site.url, draft => {
      draft.coverage_mode = "ui";
      draft.cleanup = { required: false };
      draft.network_watches = [{ watch_id: "check", method: "GET", url_pattern: "/check" }];
      draft.sut_steps[1]!.watch_id = "check";
      delete draft.sut_steps[1]!.is_write_action;
      draft.assertions = [{ assertion_id: "A01", channel: "network", watch_id: "check",
        comparator: "status_ok", expected: false, mandatory: true }];
    });
    try { expect((await f.execute(browser)).overall_verdict).toBe(status === 404 ? "PASS" : "FAIL"); }
    finally { f.ledger.close(); await site.close(); }
  }
});

test("browser-issued cookies reach backend assertions and required cleanup", async ({ browser }) => {
  const site = await app({ rotateCookie: true });
  const f = fixture(site.url);
  try {
    const run = await f.execute(browser);
    expect(run.overall_verdict, JSON.stringify(run.assertions)).toBe("PASS");
    expect(site.deletes()).toBe(1);
  } finally { f.ledger.close(); await site.close(); }
});

test("failed normal cleanup blocks admission and is retried for its captured business key", async ({ browser }) => {
  const site = await app({ failFirstDelete: true });
  const f = fixture(site.url);
  try {
    const run = await f.execute(browser);
    expect(run.write_intents[0]).toMatchObject({ record_key: marker, run_marker: run.run_marker, status: "committed_pending_cleanup" });
    expect((await f.execute(browser, "retry")).stop_reason).toContain("Unreconciled");
    const result = await reconcileRunWriteIntents({ ledger: f.ledger, runId: run.run_id,
      probeRecipeId: "rule_builder.probe_by_marker", cleanupRecipeId: "rule_builder.cleanup_rule" });
    expect(result.reconciled[0]?.status).toBe("reconciled_cleaned");
    expect(site.deletes()).toBe(1);
  } finally { f.ledger.close(); await site.close(); }
});

test("importing another session over an alias cannot clean that account's record", async ({ browser }) => {
  const accountB = new Set([marker]);
  let requestsB = 0;
  const site = await app({ failFirstDelete: true });
  const f = fixture(site.url);
  const state = (value: string) => ({ cookies: [{ name: "member", value, domain: new URL(site.url).hostname, path: "/" }], origins: [] });
  site.server.prependListener("request", req => {
    if (req.headers.cookie !== "member=account-b") return;
    requestsB++;
    if (req.method === "DELETE") accountB.delete(marker);
  });
  try {
    saveAuthProfileData(f.ledger, f.plan.account_alias, state("account-a"));
    const run = await executeApprovedPlan({ ...f, browser, controlMap: f.map, runId: "alias-swap", authAlias: f.plan.account_alias });
    expect(run.write_intents[0]?.status).toBe("committed_pending_cleanup");
    const ws = f.ledger.workspacePath, file = join(ws, "synthetic-b.json");
    writeFileSync(file, JSON.stringify(state("account-b")));
    expect(await runCli(["auth", "import", file, "--workspace", ws, "--alias", f.plan.account_alias], () => {})).toBe(0);
    expect(await runCli(["run", "reconcile", "--workspace", ws, "--run-id", run.run_id, "--use-account-auth",
      "--probe-recipe", "rule_builder.probe_by_marker", "--cleanup-recipe", "rule_builder.cleanup_rule"], () => {})).toBe(11);
    expect(requestsB).toBe(0);
    expect(accountB.has(marker)).toBe(true);
    expect(f.ledger.getWriteIntents(run.run_id)[0]?.status).toBe("committed_pending_cleanup");
  } finally { f.ledger.close(); await site.close(); }
});

test("an allowlisted autosave during fill has no persisted write step", async ({ browser }) => {
  let posts = 0;
  const site = await serve((req, res) => {
    if (req.method === "POST") posts++;
    res.setHeader("content-type", "text/html");
    res.end(`<input data-testid="save" oninput="fetch('/api/rules/draft/conditions',{method:'POST'}).catch(()=>{})">`);
  });
  const f = fixture(site.url, draft => {
    draft.coverage_mode = "ui";
    draft.cleanup = { required: false };
    draft.sut_steps[1] = { step_id: "S02", action: "fill_control", control_id: "save", value: "draft", must_use_ui: true };
    draft.assertions = [draft.assertions[0]!];
  });
  try {
    const run = await f.execute(browser);
    expect(run.tamper_checks.unauthorized_writes_detected).toBe(true);
    expect(run.write_intents).toEqual([]);
    expect(run.overall_verdict).toBe("BLOCKED");
    expect(posts).toBe(0);
  } finally { f.ledger.close(); await site.close(); }
});

test("unresolved business signals and incomplete node scopes fail before a UI write", async ({ browser }) => {
  const site = await app();
  try {
    for (const mode of ["control_visible", "aria_not_busy", "missing_template", "missing_node"] as const) {
      const f = fixture(site.url, (draft, map) => {
        const step = draft.sut_steps[1]!;
        delete step.is_write_action;
        delete step.watch_id;
        if (mode === "control_visible" || mode === "aria_not_busy") {
          step.action = "wait_for_business_signal";
          step.wait_signal = { kind: mode, control_id: "unregistered" };
        } else {
          map.controls[0]!.node_scoped = true;
          map.controls[0]!.container_id = "tree";
          map.containers.push({ container_id: "tree", locator: { strategy: "scoped_css", value: "body" },
            ...(mode === "missing_node" ? { node_locator_template: "[data-node-id='${node_id}']" } : {}) });
          if (mode === "missing_template") step.node_id = "row";
        }
      });
      try {
        const result = await f.execute(browser);
        expect(result.steps[1]?.error).toContain("LOCATOR_FAILED");
        expect(result.overall_verdict).not.toBe("PASS");
        expect(site.exists()).toBe(false);
      } finally { f.ledger.close(); }
    }
  } finally { await site.close(); }
});

test("read-only execution blocks WebSockets before the server receives an upgrade", async ({ browser }) => {
  const site = await serve((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<button hidden data-testid="save">Done</button><script>
      new WebSocket("ws://" + location.host + "/socket").onclose = () => document.querySelector("button").hidden = false;
    </script>`);
  });
  let upgrades = 0;
  site.server.on("upgrade", (_req, socket) => { upgrades++; socket.destroy(); });
  const f = fixture(site.url, draft => {
    draft.coverage_mode = "ui";
    draft.cleanup = { required: false };
    draft.sut_steps = [draft.sut_steps[0]!, { step_id: "S02", action: "assert_visible", control_id: "save", must_use_ui: true }];
    draft.assertions = [{ assertion_id: "A01", channel: "ui", control_id: "save", mandatory: true, comparator: "exists", expected: true }];
  });
  try {
    for (const scope of ["readonly_session", "sandbox_fixed"] as const) {
      f.plan.authorization.scope_mode = scope;
      f.plan.allowed_writes = scope === "sandbox_fixed" ? ["POST /api/save"] : [];
      f.plan.allowed_recipes = [];
      f.plan.cleanup_authorized = false;
      f.plan.plan_sha256 = computeRunPlanDigest(f.plan);
      f.ledger.saveRunPlan(f.plan);
      const result = await f.execute(browser, scope);
      expect(result.steps.at(-1)?.status).toBe("PASS");
      expect(result.tamper_checks.unauthorized_writes_detected).toBe(true);
      expect(result.overall_verdict).toBe("BLOCKED");
      expect(upgrades).toBe(0);
    }
  } finally { f.ledger.close(); await site.close(); }
});

test("foreign reads cannot satisfy a watch and foreign writes and redirected navigation stay blocked", async ({ browser }) => {
  const hits: string[] = [];
  const foreign = await serve((req, res) => { hits.push(req.method! + " " + req.url); res.end("ok"); });
  const site = await serve((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { location: foreign.url + "/land" }); res.end(); return; }
    res.setHeader("content-type", "text/html");
    res.end(`<button data-testid="save" onclick="fetch('${foreign.url}/api/rules/draft/conditions', {method:'POST',mode:'no-cors'})">Save</button>
      <img src="${foreign.url}/observe">`);
  });
  try {
    for (const redirect of [false, true]) {
      const f = fixture(site.url, draft => {
        draft.network_watches!.push({ watch_id: "foreign", method: "GET", url_pattern: "/observe" });
        draft.sut_steps[1]!.timeout_ms = 500;
        if (redirect) draft.sut_steps[0]!.url_path = "/redirect";
      });
      try {
        const result = await f.execute(browser);
        expect(result.overall_verdict).toBe("BLOCKED");
        expect(result.tamper_checks.unauthorized_writes_detected).toBe(true);
        expect(result.steps.flatMap(s => s.network_events ?? [])).toEqual([]);
      } finally { f.ledger.close(); }
    }
    expect(hits).toContain("GET /observe");
    expect(hits).not.toContain("GET /land");
    expect(hits.some(entry => entry.startsWith("POST"))).toBe(false);
  } finally { await site.close(); await foreign.close(); }
});

test("a real SIGKILL with a write in flight is recoverable using the persisted original plan", async () => {
  test.setTimeout(120_000);
  let signalSubmit!: () => void;
  const submitted = new Promise<void>(resolve => { signalSubmit = resolve; });
  const site = await app({ onSubmit: signalSubmit, failFirstDelete: true });
  const f = fixture(site.url);
  const child = spawn(process.execPath, ["--no-warnings", resolve("dist/src/cli.js"), "run", "exec",
    "--plan-id", f.plan.plan_id, "--run-id", "interrupted", "--workspace", f.ledger.workspacePath],
    { stdio: ["ignore", "pipe", "pipe"] });
  let diagnostics = "";
  child.stdout.on("data", bytes => { diagnostics += bytes; });
  child.stderr.on("data", bytes => { diagnostics += bytes; });
  const closed = new Promise<NodeJS.Signals | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (_code, signal) => resolve(signal));
  });
  try {
    await Promise.race([submitted, closed.then(() => { throw new Error("CLI exited before submission: " + diagnostics); })]);
    await expect(reconcileRunWriteIntents({ ledger: f.ledger, runId: "interrupted", probeRecipeId: "rule_builder.probe_by_marker" })).rejects.toThrow("Active run");
    child.kill("SIGKILL");
    expect(await closed).toBe("SIGKILL");
    const run = f.ledger.getRunRecord("interrupted")!;
    expect(run.phase).toBe("executing");
    expect(run.overall_verdict).toBe("INCOMPLETE");
    expect(run.write_intents[0]?.status).toBe("pending");
    expect(run.write_intents[0]?.record_key).toBeUndefined();
    const pending = await reconcileRunWriteIntents({ ledger: f.ledger, runId: run.run_id, probeRecipeId: "rule_builder.probe_by_marker" });
    expect(pending).toMatchObject({ cleanup_required: true, cleanup_executed: false, cleanup_ok: false });
    expect(pending.reconciled[0]).toMatchObject({ record_key: marker, status: "reconciled_exists_pending_cleanup" });
    const failedCleanup = await new Promise<{ code: number | string; output: string }>(done =>
      execFile(process.execPath, [resolve("dist/src/cli.js"), "run", "reconcile", "--workspace", f.ledger.workspacePath,
        "--run-id", run.run_id, "--probe-recipe", "rule_builder.probe_by_marker", "--cleanup-recipe", "rule_builder.cleanup_rule"],
      (err, stdout) => done({ code: err?.code ?? 0, output: stdout })));
    expect(failedCleanup.code).toBe(12);
    expect(JSON.parse(failedCleanup.output).cleanup_ok).toBe(false);
    expect(site.exists()).toBe(true);
    const result = await reconcileRunWriteIntents({ ledger: f.ledger, runId: run.run_id,
      probeRecipeId: "rule_builder.probe_by_marker", cleanupRecipeId: "rule_builder.cleanup_rule" });
    expect(result.reconciled[0]?.status).toBe("reconciled_cleaned");
    expect(result.cleanup_ok).toBe(true);
    expect(site.exists()).toBe(false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    f.ledger.close();
    await site.close();
  }
});

test("SoM rejects missing node ancestry and rechecks the live coordinate before clicking", async ({ page }) => {
  await page.setContent('<div data-node-id="node"><button>Save</button></div>');
  const dir = mkdtempSync(join(tmpdir(), "green-proof-som-"));
  for (const selector of [".missing", "div, button"]) {
    await expect(captureSetOfMark(page, { outputPath: join(dir, "unused.png"), containerSelector: selector })).rejects.toThrow("exactly one container");
  }
  const capture = await captureSetOfMark(page, { outputPath: join(dir, "marks.png") });
  const candidate = capture.candidates[0]!;
  const result = await resolveSomCandidate({ control: { control_id: "save", control_type: "button",
    locator: { strategy: "testid", value: "save" }, strategy_tier: "tier1_semantic", node_scoped: true },
    candidates: [{ ...candidate, ancestor_node_id: "" }], nodeId: "node", annotatedImagePath: capture.annotated_image_path,
    customResolver: () => ({ mark_id: candidate.mark_id, resolver_source: "fixture" }) });
  expect(result.resolved).toBe(false);
  expect(result.model_calls).toBe(0);
  const external = await resolveSomCandidate({ control: { control_id: "save", control_type: "button",
    locator: { strategy: "testid", value: "save" }, strategy_tier: "tier1_semantic" }, candidates: [candidate],
    annotatedImagePath: capture.annotated_image_path,
    customResolver: Object.assign(() => null, { usesExternalModel: true }) });
  expect(external.model_calls).toBe(1);
  await page.locator("button").evaluate(el => { el.textContent = "Cancel"; });
  await expect(clickSomCandidate(page, candidate)).rejects.toThrow("SOM_STALE_COORDINATES");
});
