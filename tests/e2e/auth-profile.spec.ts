import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Browser, type BrowserContextOptions } from "@playwright/test";
import { runCli } from "../../src/cli.js";
import { discoverControlMap } from "../../src/discover/mapper.js";
import { executeApprovedPlan } from "../../src/runner/executor.js";
import { computeRunPlanDigest, sealScenario } from "../../src/contracts/validator.js";
import { WorkspaceLedger } from "../../src/storage/ledger.js";
import { controlMap, runPlan, scenarioDraft } from "../unit/core/fixtures.js";

test("login captures one session and both SoM and approved execution restore it before navigation", async ({ browser }) => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    if (req.url === "/login") {
      res.setHeader("Set-Cookie", "fixture=demo-session; Path=/; HttpOnly");
      res.end(`<script>localStorage.setItem("pref", "demo-pref");
        const db = indexedDB.open("account", 1); db.onupgradeneeded = () => db.result.createObjectStore("settings");
        db.onsuccess = () => { const tx = db.result.transaction("settings","readwrite");
          tx.objectStore("settings").put("synthetic-record", "member"); tx.oncomplete = () => location.replace("/ready"); };</script>`);
    } else if (req.headers.cookie === "fixture=demo-session") {
      res.end(`<script>const db = indexedDB.open("account"); db.onsuccess = () => {
        if (!db.result.objectStoreNames.contains("settings")) return;
        const get = db.result.transaction("settings").objectStore("settings").get("member"); get.onsuccess = () => {
          if(localStorage.pref==="demo-pref" && get.result==="synthetic-record") {
            const b = document.createElement("button"); b.textContent="Session restored"; document.body.append(b);
          }}; };</script>`);
    } else res.end("<button>Guest</button>");
  });
  await new Promise<void>((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const ws = mkdtempSync(join(tmpdir(), "green-proof-auth-browser-"));
  const ledger = new WorkspaceLedger(ws);
  async function cli(...args: string[]) {
    let output = "";
    const code = await runCli([...args, "--workspace", ws], payload => { output = JSON.stringify(payload); });
    expect(code, output).toBe(0);
    expect(output).not.toContain("demo-session");
    expect(output).not.toContain("demo-pref");
    return JSON.parse(output);
  }
  try {
    const saved = await cli("auth", "login", "--alias", "fixture", "--url", origin + "/login", "--headless", "--wait-url", "/ready$");
    expect(saved).toMatchObject({ saved: true, cookie_count: 1, local_storage_key_count: 1 });
    for (const selector of [["--auth-alias", "fixture"], ["--storage-state", ledger.resolveAuthPath("fixture")]]) {
      const som = await cli("som", "capture", "--url", origin, "--output", join(ws, "view.png"), ...selector);
      expect(som.candidates[0].accessible_name).toBe("Session restored");
    }
    const draft = scenarioDraft();
    draft.coverage_mode = "ui";
    draft.sut_steps = [draft.sut_steps[0]!];
    draft.assertions = [{ assertion_id: "A01", channel: "ui", control_id: "restored", comparator: "exists", expected: true, mandatory: true }];
    draft.cleanup = { required: false };
    const scenario = sealScenario(draft);
    const map = controlMap();
    map.controls = [{ control_id: "restored", control_type: "button", strategy_tier: "tier1_semantic",
      locator: { strategy: "role", role: "button", name: "Session restored" } }];
    ledger.saveSealedScenario(scenario);
    ledger.saveControlMap(map);
    const plan = runPlan(scenario, map);
    plan.target.base_url = origin;
    plan.authorization = { approved: false, scope_mode: "readonly_session" };
    plan.allowed_writes = [];
    plan.allowed_recipes = [];
    plan.cleanup_authorized = false;
    plan.plan_sha256 = computeRunPlanDigest(plan);
    ledger.saveRunPlan(plan);
    await cli("plan", "approve", "--plan-id", plan.plan_id, "--approver", "fixture-reviewer");
    for (const selector of [["--use-account-auth"], ["--auth-alias", "fixture"], ["--storage-state", ledger.resolveAuthPath("fixture")]]) {
      const run = await cli("run", "exec", "--plan-id", plan.plan_id, ...selector);
      expect(run.overall_verdict).toBe("PASS");
    }
    const path = join(ws, "selected.json");
    const before = readFileSync(ledger.resolveAuthPath("fixture"));
    const swapAtContextCreation = { newContext: (options: BrowserContextOptions) => {
      writeFileSync(path, JSON.stringify({ cookies: [], origins: [] }));
      expect(typeof options.storageState).toBe("object");
      return browser.newContext(options);
    } } as Browser;
    writeFileSync(path, before);
    const discovery = await discoverControlMap({ url: origin, storageStatePath: path, browser: swapAtContextCreation });
    expect(discovery.control_map.controls.some(c => c.locator.name === "Session restored")).toBe(true);
    writeFileSync(path, before);
    const run = await executeApprovedPlan({ ledger, plan: ledger.getRunPlan(plan.plan_id)!, scenario, controlMap: map,
      runId: "memory-session", browser: swapAtContextCreation, storageStatePath: path });
    expect(run.overall_verdict).toBe("PASS");
  } finally {
    ledger.close();
    await new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); });
  }
});
