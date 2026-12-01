import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { runCli } from "../../../src/cli.js";
import { computeControlMapDigest, computeRunPlanDigest } from "../../../src/contracts/validator.js";
import { WorkspaceLedger } from "../../../src/storage/ledger.js";
import { controlMap, repairProposal, runPlan, runRecord, sealedScenario } from "./fixtures.js";

function workspace() {
  const ws = mkdtempSync(join(tmpdir(), "green-proof-cli-"));
  const json = (name: string, data: unknown) => {
    const file = join(ws, name + ".json");
    writeFileSync(file, JSON.stringify(data));
    return file;
  };
  const cli = async (status: number, ...args: string[]) => {
    let output = "";
    const code = await runCli([...args, "--workspace", ws], payload => { output = JSON.stringify(payload); });
    assert.equal(code, status, output.slice(0, 500));
    return JSON.parse(output);
  };
  return { ws, json, cli };
}

test("discovery rejects conflicting auth, missing workspaces, invalid protocols and crawl limits before launch", async () => {
  for (const [status, args] of [
    [2, ["--auth-alias", "fixture", "--storage-state", "unused"]],
    [2, ["--register"]], [2, ["--auth-alias", "fixture"]],
    [11, ["--url", "file:///synthetic"]], [11, ["--url", "invalid"]],
    [10, ["--max-pages", "0"]], [10, ["--max-pages", "21"]], [10, ["--max-pages", "1.5"]],
    [10, ["--max-controls", "0"]], [10, ["--max-controls", "201"]], [10, ["--max-controls", "invalid"]]
  ] as const) {
    assert.equal(await runCli(["map", "discover", "--url", "https://example.test", ...args], () => {}), status);
  }
});

test("som capture rejects ledger files, managed directories and aliased outputs before browser launch", async () => {
  const { ws, cli } = workspace();
  new WorkspaceLedger(ws).close();
  const db = join(ws, "state.sqlite"), original = readFileSync(db), modified = statSync(db).mtimeMs;
  const png = join(ws, "capture.png"), json = join(ws, "manifest.json");
  const capture = (output: string, manifest = json) => cli(11, "som", "capture", "--url", "https://example.test",
    "--output", output, "--manifest-out", manifest);
  await capture(db);
  await capture(png, db);
  assert.equal(statSync(db).mtimeMs, modified);
  assert.deepEqual(readFileSync(db), original);
  for (const root of ["auth", "specs", "maps", "plans", "runs", "prd", "explore", "repairs", "reports", "bugs", "testability"]) {
    await capture(join(ws, root, "shot.png"));
    await capture(png, join(ws, root, "manifest.json"));
  }
  await capture(join(ws, "state.sqlite-old.png"));
  await capture(join(ws, "wrong.jpg"));
  await capture(png, join(ws, "wrong.txt"));
  writeFileSync(png, "fixture"); linkSync(png, json);
  await capture(png, json);
  assert.equal(readFileSync(png, "utf8"), "fixture");
});

test("CLI strips real plan approvals, binds approval to the current digest, and exits with contract codes", async () => {
  const { ws, json, cli } = workspace();
  const plan = runPlan();
  plan.authorization = { approved: true, scope_mode: "per_run", approved_at: "2025-02-01T00:00:00Z", approver: "input" };
  const created = await cli(0, "plan", "create", json("plan", plan));
  assert.equal(created.approved, false);
  const stored = await cli(0, "plan", "show", "--plan-id", plan.plan_id);
  assert.deepEqual(stored.authorization, { approved: false, scope_mode: "per_run" });
  assert.equal(stored.plan_sha256, computeRunPlanDigest(stored));
  await cli(11, "run", "exec", "--plan-id", plan.plan_id);
  await cli(11, "plan", "approve", "--plan-id", plan.plan_id, "--approver", "reviewer", "--plan-sha256", "bad");
  await cli(0, "plan", "approve", "--plan-id", plan.plan_id, "--approver", "reviewer", "--plan-sha256", stored.plan_sha256);
  const invalid = json("invalid", {});
  for (const [group, action] of [["map", "register"], ["spec", "seal"], ["plan", "create"], ["pitfall", "add"]]) {
    await cli(10, group!, action!, invalid);
  }
  const map = controlMap();
  map.source_file_hints = ["x".repeat(256 * 1024)];
  await cli(0, "map", "register", json("map", map));
  const piped = spawnSync(process.execPath, ["--no-warnings", resolve("dist/src/cli.js"), "map", "list", "--workspace", ws],
    { encoding: "utf8", maxBuffer: 1024 * 1024 });
  assert.ifError(piped.error);
  assert.equal(piped.status, 0, piped.stderr);
  assert.deepEqual(JSON.parse(piped.stdout).maps, [map]);
});

test("CLI only advances a repair with ledger evidence for the actual patched map", async () => {
  const { ws, json, cli } = workspace();
  const ledger = new WorkspaceLedger(ws);
  try {
    const scenario = sealedScenario(), map = controlMap();
    ledger.saveSealedScenario(scenario);
    ledger.saveControlMap(map);
    const source = runRecord(scenario, map, "source");
    source.overall_verdict = "FAIL";
    source.release_gate_eligible = false;
    source.triage.category = "automation";
    ledger.saveRunRecord(source);
    const proposal = repairProposal(scenario, map, source);
    const id = ["--proposal-id", proposal.proposal_id];
    const input = json("proposal", { ...proposal, approval: { status: "approved" },
      verification: { benign_drift_pass: true, drift_plus_bug_fail: true, evidence_runs: ["p", "n"] } });
    for (const field of ["approval", "verification"]) {
      await cli(11, "repair", "propose", json("raw-repair", { ...proposal, [field]: { skip: true } }));
    }
    await cli(0, "repair", "propose", input);
    assert.deepEqual(ledger.getRepairProposal(proposal.proposal_id), proposal);
    await cli(11, "repair", "approve", ...id, "--reviewer", "test");
    await cli(11, "repair", "promote", ...id);
    const verify = (expected: number, p: string, n: string) =>
      cli(expected, "repair", "verify", ...id, "--positive-run", p, "--negative-run", n);
    await verify(11, "p", "n");
    const candidate = ledger.repairCandidate(proposal);
    const pos = runRecord(scenario, candidate, "p");
    const neg = { ...pos, run_id: "n", overall_verdict: "FAIL" as const, release_gate_eligible: false,
      triage: { category: "product" as const, summary: "Wrong persisted parent" } };
    ledger.saveRunRecord(pos);
    neg.assertions = neg.assertions.map(a => a.channel === "backend" ? { ...a, status: "FAIL" } : a);
    ledger.saveRunRecord(neg);
    ledger.saveRunRecord({ ...neg, run_id: "old-map", map_sha256: computeControlMapDigest(map) });
    assert.throws(() => ledger.saveRunRecord({ ...neg, run_id: "other-spec", scenario_sha256: "a".repeat(64) }), /sealed scenario/);
    ledger.saveRunRecord({ ...neg, run_id: "automation", triage: source.triage });
    for (const key of ["old-map", "other-spec", "automation"]) await verify(11, "p", key);
    await verify(0, "p", "n");
    await cli(11, "repair", "promote", ...id);
    await cli(0, "repair", "approve", ...id, "--reviewer", "reviewer");
    const approved = ledger.getRepairProposal(proposal.proposal_id)!;
    ledger.saveRepairProposal({ ...approved, verification: { ...approved.verification!, evidence_runs: ["p", "old-map"] } });
    await cli(11, "repair", "promote", ...id);
    assert.equal(ledger.getControlMap(map.map_id, 2), undefined);
    ledger.saveRepairProposal(approved);
    await cli(0, "repair", "promote", ...id);
    assert.deepEqual(ledger.getControlMap(map.map_id, 2), candidate);
  } finally { ledger.close(); }
});

test("sandbox imports discard approval metadata and CLI options are command-specific", async () => {
  const { cli, json, ws } = workspace();
  const plan = runPlan();
  const created = await cli(0, "plan", "create", json("sandbox", { ...plan, mode: "sandbox",
    authorization: { scope_mode: "sandbox_fixed", approved: true, approved_by: "external", approver: "external", approved_at: "unused" } }));
  assert.equal(created.approved, false);
  assert.deepEqual((await cli(0, "plan", "show", "--plan-id", plan.plan_id)).authorization, { scope_mode: "sandbox_fixed", approved: false });
  for (const args of [["--help"], ["run", "exec", "-h"], ["report", "generate", "--help"]]) {
    assert.equal(await runCli(args, () => {}), 0);
  }
  for (const args of [["doctor", "--unused"], ["plan", "list", "--bogus"], ["run", "exec", "--embed-images"],
    ["report", "generate", "--workspace", ws, "--embed-images", "--no-embed"]]) {
    assert.equal(await runCli(args, () => {}), 2);
  }
  await cli(0, "report", "generate", "--embed-images");
});

test("SoM rejects escaped screenshot and manifest paths before loading credentials or a browser", async () => {
  const { ws, cli } = workspace();
  const outside = mkdtempSync(join(tmpdir(), "gp-other-output-"));
  symlinkSync(outside, join(ws, "escape"), "dir");
  const args = ["som", "capture", "--url", "https://example.test", "--storage-state", "unused.json"];
  assert.equal(await runCli([...args, "--output", join(ws, "ok.png")], () => {}), 2);
  await cli(11, ...args, "--output", join(outside, "bad.png"));
  await cli(11, ...args, "--output", join(ws, "ok.png"), "--manifest-out", join(ws, "escape", "manifest.json"));
});

test("CLI full-suite fallback requires an authoritative list including unmapped scenarios", async () => {
  const { ws, json, cli } = workspace();
  const map = json("impact", { contract_version: "1.0.0", always_run_smoke: [], mappings: [], shared_core_prefixes: [] });
  const args = ["select", "--repo", process.cwd(), "--base", "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    "--head", "HEAD", "--impact-map", map];
  let output = "";
  assert.equal(await runCli(args, payload => { output = JSON.stringify(payload); }), 10);
  assert.match(output, /Cannot enumerate unmapped scenarios/);
  const ledger = new WorkspaceLedger(ws);
  await cli(10, ...args);
  ledger.saveSealedScenario(sealedScenario());
  ledger.close();
  assert.deepEqual((await cli(0, ...args)).selected_scenarios.map((s: { scenario_id: string }) => s.scenario_id), ["RULE_CREATE"]);
  assert.equal((await cli(0, ...args, "--all-scenarios", "EXPLICIT")).selected_scenarios[0].scenario_id, "EXPLICIT");
});

test("auth CLI returns only metadata, deletes individual aliases and rejects conflicting selectors", async () => {
  const { ws, cli, json } = workspace();
  const secret = "fixture-cookie-private", local = "fixture-storage-private";
  const file = json("session", {
    cookies: [{ name: "demo", value: secret, domain: "example.test", path: "/" }],
    origins: [{ origin: "https://example.test", localStorage: [{ name: "item", value: local }] }]
  });
  const imported = await cli(0, "auth", "import", "--alias", "acct", file);
  assert.equal(imported.cookie_count, 1);
  assert.equal(imported.local_storage_key_count, 1);
  const listing = await cli(0, "auth", "list");
  assert.deepEqual(listing.profiles, [imported]);
  for (const result of [imported, listing]) {
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(!JSON.stringify(result).includes(local));
  }
  for (const args of [
    ["run", "exec", "--auth-alias", "acct", "--storage-state", file],
    ["run", "exec", "--use-account-auth", "--storage-state", file],
    ["run", "exec", "--auth-alias", "acct", "--use-account-auth"],
    ["som", "capture", "--auth-alias", "acct", "--storage-state", file]
  ]) await cli(2, ...args);
  await cli(11, "auth", "login", "--alias", "acct", "--url", "file:///example");
  await cli(10, "auth", "login", "--alias", "acct", "--url", "https://example.test", "--wait-url", "[");
  writeFileSync(join(ws, "broken.json"), secret);
  const failure = await cli(10, "auth", "import", "--alias", "acct", join(ws, "broken.json"));
  assert.ok(!JSON.stringify(failure).includes(secret));
  assert.deepEqual(await cli(0, "auth", "delete", "--alias", "acct"), { deleted: true, alias: "acct" });
  assert.deepEqual((await cli(0, "auth", "list")).profiles, []);
});

test("PRD CLI lists outlines, reads bounded sections, and searches within a module", async () => {
  const { ws, cli } = workspace();
  const file = join(ws, "spec.md");
  writeFileSync(file, "# 主流程\nbody-only item\n## 条件树\n" + "workflow ".repeat(100));
  const doc = await cli(0, "prd", "import", "--module", "review", "--title", "审批", file);
  assert.equal(doc.prd_id, "PRD-000001");
  assert.equal(doc.title, "审批");
  const list = await cli(0, "prd", "list", "--module", "review");
  assert.equal(list.docs[0].outline.length, 2);
  assert.doesNotMatch(JSON.stringify(list), /body-only item|"content"/);
  const read = await cli(0, "prd", "read", "--id", doc.prd_id, "--section", "sec-002", "--max-chars", "100");
  assert.equal(read.excerpt.length, 100);
  assert.equal(read.truncated, true);
  const search = await cli(0, "prd", "search", "--query", "条件树 workflow", "--limit", "1", "--module", "review");
  assert.deepEqual(search.hits.map((hit: { section_id: string }) => hit.section_id), ["SEC-002"]);
  for (const result of [read, search]) {
    assert.equal(result.trust_level, "untrusted_reference");
    assert.match(result.reference_notice, /never modify or weaken sealed Scenario assertions/);
  }
  assert.equal((await cli(0, "prd", "search", "--query", "workflow", "--module", "other")).count, 0);
  await cli(10, "prd", "read", "--id", doc.prd_id, "--max-chars", "bad");
  await cli(10, "prd", "search", "--query", "workflow", "--limit", "51");
});
