import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { validateContract } from "../../src/contracts/validator.js";
import { WorkspaceLedger } from "../../src/storage/ledger.js";
import { controlMap, repairProposal, runPlan, runRecord, sealedScenario, writeIntent } from "../unit/core/fixtures.js";
import { Projection } from "../../src/explore/snapshot.js";
import { inspectControl } from "../../src/explore/action-guard.js";
import { sessionCommand } from "../../src/explore/daemon.js";
import { startupTimeout } from "../../src/explore/ipc.js";

async function server(handler: RequestListener) {
  const s = createServer(handler);
  await new Promise<void>((done, reject) => s.once("error", reject).listen(0, "127.0.0.1", done));
  return {
    url: "http://127.0.0.1:" + (s.address() as AddressInfo).port, server: s,
    close: () => new Promise<void>(done => { s.closeAllConnections(); s.close(() => done()); })
  };
}
function session(env = process.env) {
  const ws = mkdtempSync(join(tmpdir(), "gp-explore-")), id = "test-" + randomUUID();
  const dir = join(ws, "explore", id);
  const cli = async (op: string, args: string[] = [], expected = 0) => {
    // Each independent CLI process may cold-load dependencies from a mounted drive.
    const timeout = op === "open" ? startupTimeout + 10000 : 40000;
    test.setTimeout(test.info().timeout + timeout);
    const params = ["--no-warnings", resolve("dist/src/cli.js"), "explore", op, "--workspace", ws,
      ...(op === "list" ? [] : [op === "open" ? "--session-id" : "--session", id]), ...args];
    let stdout: string, code = 0;
    try { ({ stdout } = await promisify(execFile)(process.execPath, params, { env, timeout, maxBuffer: 1024 * 1024 })); }
    catch (e) { const err = e as { code: number; stdout: string }; code = err.code; stdout = err.stdout; }
    expect(code, op + " " + stdout).toBe(expected);
    return JSON.parse(stdout);
  };
  return { ws, id, dir, cli };
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
test("the worker can import Playwright before the supervisor's cold import completes", async () => {
  test.setTimeout(135000);
  const dir = mkdtempSync(join(tmpdir(), "gp-cold-"));
  const preload = join(dir, "preload.cjs");
  // Pause evaluation of Playwright's CJS entry until the worker is evaluating it too.
  writeFileSync(preload, `const Module = require("node:module"), fs = require("node:fs"), path = require("node:path");
const compile = Module.prototype._compile, role = path.basename(process.argv[1] || "");
Module.prototype._compile = function(source, filename) {
  if (filename.endsWith(path.join("playwright", "test.js"))) {
    const warmed = path.join(__dirname, "worker-import");
    if (role === "worker.js") fs.writeFileSync(warmed, "");
    if (role === "supervisor.js") {
      const end = Date.now() + 30000, signal = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(warmed) && Date.now() < end) Atomics.wait(signal, 0, 0, 25);
      if (!fs.existsSync(warmed)) throw Error("Worker import serialized behind supervisor launch");
      fs.writeFileSync(path.join(__dirname, "supervisor-import"), "");
    }
  }
  return compile.call(this, source, filename);
};`);
  const s = session({ ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, "--require=" + preload].filter(Boolean).join(" ") });
  const app = await server((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<main>Ready</main>"));
  try {
    expect((await s.cli("open", ["--url", app.url])).status).toBe("ready");
    expect(existsSync(join(dir, "supervisor-import"))).toBe(true);
  } finally { await s.cli("close"); await app.close(); }
});
test("open reports a startup API authentication failure behind a successful HTML response", async () => {
  const s = session();
  const app = await server((req, res) => {
    if (req.url === "/api/me") { res.writeHead(401).end(); return; }
    res.writeHead(200, { "content-type": "text/html" }).end('<main><script>fetch("/api/me")</script></main>');
  });
  try { expect((await s.cli("open", ["--url", app.url], 11)).reason).toBe("AUTH_REQUIRED"); }
  finally { await app.close(); }
});

test("an acting session survives idle expiry and resets the idle deadline on completion", async () => {
  const s = session(), app = await server((_req, res) => res.end("<main></main>"));
  try {
    validateContract("explore-protocol", {});
    const opened = await s.cli("open", ["--url", app.url, "--idle-ttl-ms", "1500"]);
    const result = await sessionCommand(s.ws, s.id, "act", { action: "scroll", wait_ms: 2200 }, opened.revision);
    expect(result).toMatchObject({ code: 0, data: { reason: "OK" } });
    expect((await sessionCommand(s.ws, s.id, "status")).data.status).toBe("ready");
  } finally { await sessionCommand(s.ws, s.id, "close"); await app.close(); }
});

test("table actions retain refs, marks and exported bindings while private SoM excludes live page pixels", async ({ page }) => {
  const s = session();
  const app = await server((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(
    '<main><div id="sample" style="visibility:visible!important;color:red;font-size:32px">TOP_SECRET_PII</div>' +
    '<table><tr><td>alice@secret.test</td><td><button data-testid="row-details" onclick="sample.style.color=\'lime\'">Details</button></td></tr></table></main>'));
  try {
    await s.cli("open", ["--url", app.url]);
    const view = await s.cli("snapshot"), rev = ["--snapshot", String(view.revision)];
    const row = view.snapshot.controls.find((c: { label?: string }) => c.label === "Details");
    expect(row.ref).toMatch(/^e\d+$/);
    const marks = await s.cli("som", rev);
    expect(marks.candidates).toHaveLength(1);
    expect(marks.candidates[0].role).toBe("button");
    const pixels = await page.evaluate(async data => {
      const image = new Image(); image.src = "data:image/png;base64," + data; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d")!; ctx.drawImage(image, 0, 0);
      const rgba = ctx.getImageData(0, 0, image.width, image.height).data;
      let red = 0, ink = 0, secretBandInk = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i] === 255 && rgba[i + 1] === 0 && rgba[i + 2] === 0) red++;
        if (i < 24 * image.width * 4 && (rgba[i] !== 255 || rgba[i + 1] !== 255 || rgba[i + 2] !== 255)) secretBandInk++;
        if (rgba[i]! < 128) ink++;
      }
      return { red, ink, secretBandInk };
    }, readFileSync(marks.image_path).toString("base64"));
    expect(pixels.red).toBe(0); expect(pixels.secretBandInk).toBe(0); expect(pixels.ink).toBeGreaterThan(0);
    const draft = await s.cli("export", rev), map = readFileSync(join(draft.export_dir, "map.json"), "utf8");
    expect(map).toContain("row-details");
    expect(JSON.stringify([view, marks, draft, map])).not.toMatch(/alice@secret\.test|TOP_SECRET_PII/);
    const action = await s.cli("act", [...rev, "--action", "click", "--request-id", "row-action", "--mark-id", String(marks.candidates[0].mark_id)]);
    expect(action.reason).toBe("OK");
    const recolored = await s.cli("som", ["--snapshot", String(action.revision)]);
    expect(readFileSync(recolored.image_path)).toEqual(readFileSync(marks.image_path));
  } finally { await s.cli("close"); await app.close(); }
});
test("read guard proves zero deliveries under both policies, including redirects, writes and websocket upgrades", async () => {
  test.setTimeout(120000);
  let banned = 0, cdn = 0, credentials = 0, start = 0;
  const remote = await server((req, res) => {
    if (req.url === "/style.css" || req.url === "/redirected.css") {
      cdn++; if (req.headers.cookie || req.headers.authorization || req.headers.referer) credentials++;
      res.setHeader("content-type", "text/css"); res.end("main { display:block }"); return;
    }
    banned++; res.end("blocked destination");
  });
  const local = await server((req, res) => {
    if (req.url === "/") {
      start++;
      res.setHeader("set-cookie", "synthetic=fixture; Path=/");
      res.setHeader("content-type", "text/html");
      res.end('<main><button>Inventory</button></main><link rel="stylesheet" href="' + remote.url + '/style.css"><link rel="stylesheet" href="/redirect/style">' +
        '<iframe src="/redirect/doc"></iframe><iframe src="' + remote.url + '/frame"></iframe><script>' +
        'for (const u of ["/redirect/fetch","/delete","/logout","/?action=delete","' + remote.url + '/fetch"]) fetch(u).catch(()=>{});' +
        'for (const method of ["POST","PUT","PATCH","DELETE"]) fetch("/write",{method}).catch(()=>{});' +
        'fetch("' + remote.url + '/preflight",{headers:{"X-Fixture":"synthetic"}}).catch(()=>{});' +
        'new WebSocket("' + remote.url.replace("http:", "ws:") + '/ws");window.open("/popup");' +
        (start === 2 ? 'fetch("/undeclared?q=private").catch(()=>{});new Image().src="/api/undeclared";' : '') + '</script>');
    } else if (req.url?.startsWith("/redirect/")) {
      res.writeHead(302, { location: remote.url + (req.url === "/redirect/style" ? "/redirected.css" : "/destination") }); res.end();
    } else if (req.url === "/favicon.ico") { res.writeHead(204); res.end(); }
    else { banned++; res.end(); }
  });
  remote.server.on("upgrade", (_req, s) => { banned++; s.destroy(); });
  try {
    for (const strict of [false, true]) {
      const s = session(), policy = join(s.ws, "policy.json");
      writeFileSync(policy, JSON.stringify({ allow_get: [{ path_template: "/redirect/{id}" }] }));
      const r = await s.cli("open", ["--url", local.url, ...(strict ? ["--strict-same-origin", "--read-policy", policy] : [])]);
      try {
        expect(r.blocked_requests).toContain("WRITE_METHOD");
        expect(r.blocked_requests).toContain("DESTRUCTIVE_GET");
        expect(r.blocked_requests).toContain("CROSS_ORIGIN");
        expect(r.blocked_requests).toContain("WEBSOCKET");
        if (strict) expect(r.blocked_requests.join(" ")).toContain("UNDECLARED_GET /undeclared");
        expect(banned).toBe(0); expect(cdn).toBe(2); expect(credentials).toBe(0);
        expect(existsSync(join(s.ws, "state.sqlite"))).toBe(false);
      } finally { await s.cli("close"); }
    }
  } finally { await local.close(); await remote.close(); }
});

function governed(ws: string) {
  const l = new WorkspaceLedger(ws), scenario = sealedScenario(), map = controlMap(), plan = runPlan(scenario, map);
  try {
    l.saveSealedScenario(scenario); l.saveControlMap(map); l.saveRunPlan(plan);
    const run = runRecord(scenario, map, "source");
    run.write_intents = [writeIntent("committed")];
    l.saveRunRecord(run); l.saveRepairProposal(repairProposal(scenario, map, run));
  } finally { l.close(); }
}
function formalBytes(ws: string) {
  const db = new DatabaseSync(join(ws, "state.sqlite"), { readOnly: true });
  const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
  try {
    return {
      tables: ["sealed_scenarios", "run_plans", "runs", "write_intents", "repair_proposals", "claimed_plans", "plan_snapshots"]
        .map(name => JSON.stringify(db.prepare("SELECT * FROM " + name + " ORDER BY rowid").all())),
      files: ["specs", "plans", "runs", "repairs"].flatMap(dir => readdirSync(join(ws, dir), { recursive: true, encoding: "utf8" })
        .filter(name => name.endsWith(".json")).sort().map(name => [name, digest(join(ws, dir, name))]))
    };
  }
  finally { db.close(); }
}

test("multi-CLI loop discovers lazy states, safely resolves live marks, freezes drafts and isolates the ledger", async () => {
  test.setTimeout(180000);
  const s = session(); governed(s.ws);
  const governanceFile = readFileSync(join(s.ws, "state.sqlite"));
  const before = formalBytes(s.ws);
  const outside = "outside-synthetic@example.test";
  let reads = 0;
  const app = await server((req, res) => {
    if (req.url?.startsWith("/api/nodes/")) { reads++; res.setHeader("content-type", "application/json"); res.end('{"private":"fixture"}'); return; }
    res.setHeader("content-type", "text/html"); res.end('<aside>' + outside + '</aside><main id="main" style="width:510px;height:330px">' +
      '<button role="tab" id="inventory" type="button">Inventory</button><section role="tabpanel" id="panel"></section>' +
      '<input type="search" aria-label="Filter" value="private-form-value"><script>' +
      'inventory.onclick=()=>{history.replaceState(null,"","#/inventory?q=private-query");inventory.setAttribute("aria-selected","true");panel.innerHTML=\'<button type="button" id="branch" aria-expanded="false">Branch</button>\';' +
      'branch.onclick=async()=>{await fetch("/api/nodes/123/children?q=private-query");branch.setAttribute("aria-expanded","true");' +
      'panel.insertAdjacentHTML("beforeend",\'<button type="button" id="details" aria-controls="drawer">Open details</button><button type="button" aria-controls="drawer" id="glyph" style="width:36px;height:24px"><svg></svg></button>\');' +
      'details.onclick=glyph.onclick=()=>{panel.innerHTML=\'<div role="dialog" id="drawer"><button id="dismiss" type="button">Close</button></div>\';dismiss.onclick=()=>inventory.click()};};};</script></main>');
  });
  try {
    let r = await s.cli("open", ["--url", app.url]);
    expect(r.snapshot.controls.some((c: { label: string }) => c.label === "Branch")).toBe(false);
    const action = async (label: string, op: string, extra: string[] = []) => {
      const ref = r.snapshot.controls.find((x: { label: string }) => x.label === label)?.ref;
      expect(ref, "missing " + label).toBeTruthy();
      const args = ["--snapshot", String(r.revision), "--action", op, "--request-id", randomUUID(), "--ref", ref, ...extra];
      r = await s.cli("act", args);
      return args;
    };
    r = await s.cli("snapshot");
    await action("Inventory", "select_tab");
    const args = await action("Branch", "expand");
    expect(reads).toBe(1); expect(r.watch_suggestions).toHaveLength(1);
    expect(await s.cli("act", args)).toEqual(r); expect(reads).toBe(1);
    expect((await s.cli("act", [...args.slice(0, -1), "e999"], 11)).reason).toBe("CONFLICTING_REQUEST_ID");
    await action("Open details", "open_panel"); await action("Close", "dismiss_panel"); await action("Branch", "expand");
    const som = await s.cli("som", ["--snapshot", String(r.revision)]);
    expect(som.image_path).toBe(join(s.dir, "som-" + r.revision + ".png"));
    const png = readFileSync(som.image_path);
    expect(png.readUInt32BE(16)).toBe(510); expect(png.readUInt32BE(20)).toBe(330);
    expect(JSON.stringify(som)).not.toContain(outside);
    expect(statSync(som.image_path).mode & 0o777).toBe(0o600);
    const icons = som.candidates.filter((c: { role: string; bbox: { width: number } }) => c.role === "button" && c.bbox.width === 36);
    expect(icons).toHaveLength(1);
    const mark = icons[0].mark_id;
    r = await s.cli("act", ["--snapshot", String(r.revision), "--action", "click", "--request-id", "mark-click", "--mark-id", String(mark)]);
    expect(r.snapshot.controls.some((c: { label: string }) => c.label === "Close")).toBe(true);
    r = await s.cli("snapshot");
    const flags = ["--snapshot", String(r.revision), "--map-id", "draft-map", "--build-id", "v0.4.0"];
    expect(readFileSync(join(s.ws, "state.sqlite")).equals(governanceFile)).toBe(true);
    const exported = await s.cli("export", [...flags, "--register"]);
    const map = JSON.parse(readFileSync(join(exported.export_dir, "map.json"), "utf8"));
    expect(validateContract("control-map", map).valid).toBe(true);
    expect(map.route).toBe("/#/inventory");
    const data = JSON.stringify(map.controls); for (const key of ["branch", "details", "dismiss"]) expect(data).toContain(key);
    expect(data).not.toContain("verified_by_run"); expect(data).not.toContain("[REDACTED]");
    expect(existsSync(join(s.ws, "maps", "draft-map-v1.map.json"))).toBe(true);
    const repeat = await s.cli("export", flags);
    expect(repeat.manifest).toEqual(exported.manifest);
    for (const [name, digest] of Object.entries(exported.manifest.files)) {
      const bytes = readFileSync(join(exported.export_dir, name));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(digest);
      expect(bytes.toString()).not.toMatch(/private-query|private-form-value|outside-synthetic/);
    }
    expect(formalBytes(s.ws)).toEqual(before);
    expect(statSync(s.dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(s.dir, "capability.key")).mode & 0o777).toBe(0o600);
  } finally { await s.cli("close"); await app.close(); }
  expect(existsSync(join(s.dir, "capability.key"))).toBe(false);
  expect((await s.cli("close")).status).toBe("closed");
});

test("bounded DOM projection folds ten thousand rows, omits private text and checks all click paths live", async ({ page }) => {
  await page.setContent('<main id="container"><div role="tablist"><button role="tab" id="one">Catalog</button></div>' +
    '<input type="search" id="filter" value="private-input"><textarea>private-body</textarea><p>private-paragraph</p>' +
    '<button id="email">synthetic@example.test</button><button id="safe" type="button">Inspect</button>' +
    '<button id="stale" type="button">Replace</button><table><tbody></tbody></table></main>');
  await page.evaluate(() => { document.querySelector("tbody")!.innerHTML = "<tr><td>private-cell</td></tr>".repeat(10000); });
  const view = new Projection(page, "https://example.test");
  const start = Date.now(), result = await view.capture(1);
  expect(Date.now() - start).toBeLessThan(5000);
  expect(result.omitted_at_least).toBeGreaterThan(9900);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(16384);
  expect(JSON.stringify(result)).not.toMatch(/private-|@example/);
  expect(JSON.stringify([...view.controls.values()])).not.toContain("[REDACTED]");
  const replace = result.controls.find(c => c.label === "Replace")!;
  await page.locator("#stale").evaluate(el => el.replaceWith(el.cloneNode(true)));
  expect(await view.current(replace.ref)).toBeUndefined();
  const strict = await new Projection(page, "https://example.test", ["Inspect"]).capture(2);
  expect(JSON.stringify(strict)).not.toContain("Catalog");
  expect(strict.controls.some(c => c.label === "Inspect")).toBe(true);
  await page.setContent('<form><button>View</button><input type="submit" value="View"></form>' +
    '<button type="submit">View</button><button>Sign out</button><button>删除</button><button>注销</button><button>Pay</button>' +
    '<a download href="/file">Download</a><a href="https://other.test">Open</a><input type="password" aria-label="Filter">' +
    '<button aria-label="Delete" role="tab">View</button>');
  for (const el of await page.locator("button,a,input").elementHandles()) {
    const r = await el.evaluate(inspectControl, { origin: "https://example.test", privateMark: true });
    expect(r.actions).toEqual([]);
  }
});

test("worker loads the selected auth profile once, redacts private output and declines an empty draft", async () => {
  const s = session();
  const secret = "synthetic-private-cookie";
  const app = await server((req,res) => {
    if (req.headers.cookie !== "member="+secret) { res.writeHead(401); res.end(); return; }
    res.setHeader("set-cookie","member=rotated; Path=/");
    res.setHeader("content-type","text/html");
    res.end("<main aria-label='Sensitive area'><p>private-body</p></main>");
  });
  mkdirSync(join(s.ws,"auth"),{mode:0o700});
  const profile = join(s.ws,"auth","fixture.json");
  const original = JSON.stringify({cookies:[{name:"member",value:secret,domain:"127.0.0.1",path:"/"}],origins:[]});
  writeFileSync(profile,original,{mode:0o600});
  try {
    const opened = await s.cli("open",["--auth-alias","fixture","--strict-redaction","--url",app.url]);
    expect(JSON.stringify(opened)).not.toMatch(/synthetic-private-cookie|Sensitive area|private-body/);
    const r = await s.cli("export",["--snapshot",String(opened.revision),"--register"],10);
    expect(r.reason).toBe("NO_EXPORTABLE_CONTROLS");
    expect(existsSync(join(s.ws,"state.sqlite"))).toBe(false);
    await s.cli("close");
    expect(readFileSync(profile,"utf8")).toBe(original);
  } finally {await app.close();}
});

function ownedTree(id: string) {
  const lines = execFileSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" }).trim().split("\n");
  const rows = lines.flatMap(line => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return m ? [{ pid: Number(m[1]), parent: Number(m[2]), command: m[3]! }] : [];
  });
  const supervisor = rows.find(p => p.command.includes("/src/explore/supervisor.js " + id));
  if (!supervisor) return [];
  const owned = [supervisor];
  for (let i = 0; i < owned.length; i++) owned.push(...rows.filter(p => p.parent === owned[i]!.pid));
  return owned;
}
test("status leaves TTL intact and worker death after dispatch revokes capability and closes the owned Chromium", async () => {
  test.setTimeout(120000);
  let observed = 0;
  const app = await server((req, res) => {
    if (req.url === "/observed") observed++;
    res.setHeader("content-type", "text/html"); res.end('<main><button id="view" type="button" onclick="fetch(\'/observed\')">View</button></main>');
  });
  try {
    const idle = session();
    const opened = await idle.cli("open", ["--url", app.url, "--idle-ttl-ms", "4000"]);
    expect((await idle.cli("status")).expires_at).toBe(opened.expires_at);
    await sleep(Math.max(0, Date.parse(opened.expires_at) - Date.now()) + 500);
    expect((await idle.cli("list")).sessions[0].status).toBe("expired");
    expect(existsSync(join(idle.dir, "capability.key"))).toBe(false);
    const s = session();
    const r = await s.cli("open", ["--url", app.url]);
    const tree = ownedTree(s.id);
    const worker = tree.find(p => p.command.includes("/src/explore/worker.js"));
    const chromium = tree.filter(p => /chrome|chromium/.test(p.command));
    expect(worker).toBeTruthy(); expect(chromium.length).toBeGreaterThan(0);
    const ref = r.snapshot.controls.find((c: { label: string }) => c.label === "View").ref;
    const args = ["--snapshot", String(r.revision), "--action", "click", "--ref", ref, "--request-id", "interrupted", "--wait-ms", "3000"];
    const pending = s.cli("act", args, 12);
    await expect.poll(() => observed, { timeout: 40000 }).toBe(1);
    process.kill(worker!.pid, "SIGKILL");
    expect((await pending).reason).toBe("OUTCOME_UNKNOWN");
    expect((await s.cli("act", args, 12)).reason).toBe("OUTCOME_UNKNOWN"); expect(observed).toBe(1);
    expect((await s.cli("status")).status).toBe("lost");
    expect(existsSync(join(s.dir, "capability.key"))).toBe(false);
    await expect.poll(() => chromium.filter(p => existsSync("/proc/" + p.pid + "/stat")).map(p => p.pid)).toEqual([]);
  } finally { await app.close(); }
});
