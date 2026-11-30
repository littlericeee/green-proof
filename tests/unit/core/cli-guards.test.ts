import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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
    ledger.saveRunRecord(neg);
    ledger.saveRunRecord({ ...neg, run_id: "old-map", map_sha256: computeControlMapDigest(map) });
    ledger.saveRunRecord({ ...neg, run_id: "other-spec", scenario_sha256: "a".repeat(64) });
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

test("CLI full-suite fallback requires an authoritative list including unmapped scenarios", async () => {
  const { ws, json, cli } = workspace();
  const map = json("impact", { contract_version: "1.0.0", always_run_smoke: [], mappings: [], shared_core_prefixes: [] });
  const args = ["select", "--repo", process.cwd(), "--base", "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
    "--head", "HEAD", "--impact-map", map];
  let output = "";
  assert.equal(await runCli(args, payload => { output = JSON.stringify(payload); }), 10);
  assert.match(output, /Cannot enumerate unmapped scenarios/);
  const ledger = new WorkspaceLedger(ws);
  ledger.saveSealedScenario(sealedScenario());
  ledger.close();
  assert.deepEqual((await cli(0, ...args)).selected_scenarios.map((s: { scenario_id: string }) => s.scenario_id), ["RULE_CREATE"]);
  assert.equal((await cli(0, ...args, "--all-scenarios", "EXPLICIT")).selected_scenarios[0].scenario_id, "EXPLICIT");
});
