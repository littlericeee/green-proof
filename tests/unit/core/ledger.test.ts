import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, symlinkSync, unlinkSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { resolveContractsDir, sealScenario } from "../../../src/contracts/validator.js";
import { atomicWriteJson, atomicWriteText, WorkspaceLedger } from "../../../src/storage/ledger.js";
import type { TestabilityDebtItem } from "../../../src/types.js";
import { controlMap, fixtureTime, pitfall, repairProposal, runPlan, runRecord, scenarioDraft, sealedScenario, writeIntent } from "./fixtures.js";

const workspaceDirectories = ["specs", "maps", "plans", "runs", "bugs", "repairs", "reports", "testability", "auth", "prd"];

function testWorkspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "green-proof-core-"));
  const files = ["state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal", "state.sqlite", "workspace-summary.md"]
    .map((name) => join(root, name));
  const directories = [root, ...workspaceDirectories.map((name) => join(root, name))];
  const opened = new Set<WorkspaceLedger>();
  t.after(() => {
    for (const ledger of opened) ledger.close();
    for (const file of files) {
      if (existsSync(file)) unlinkSync(file);
    }
    for (const directory of directories.toReversed()) {
      if (existsSync(directory)) rmdirSync(directory);
    }
  });
  return {
    root,
    open() {
      const ledger = new WorkspaceLedger(root);
      opened.add(ledger);
      return ledger;
    },
    close(ledger: WorkspaceLedger) {
      ledger.close();
      opened.delete(ledger);
    },
    file(...segments: string[]) {
      const path = join(root, ...segments);
      files.push(path);
      return path;
    },
    runArtifact(runId: string) {
      directories.push(join(root, "runs", runId));
      return this.file("runs", runId, "run.json");
    }
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

test("opening a pre-auth workspace preserves old plan snapshots and adds nullable provenance once", t => {
  const ws = testWorkspace(t);
  const db = new DatabaseSync(join(ws.root, "state.sqlite"));
  const record = runRecord();
  const plan = runPlan();
  try {
    db.exec("CREATE TABLE plan_snapshots (run_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, digest TEXT NOT NULL, json TEXT NOT NULL)");
    db.prepare("INSERT INTO plan_snapshots VALUES (?, ?, ?, ?)").run(record.run_id, record.plan_id, record.plan_sha256, JSON.stringify(plan));
  } finally { db.close(); }
  for (let i = 0; i < 2; i++) {
    const ledger = ws.open();
    assert.deepEqual(ledger.getRunSnapshot(record), { plan, authMode: null, authAlias: null, fingerprint: null, effectiveMarker: null, cleanupRequired: undefined });
    ws.close(ledger);
  }
});

test("atomic text and JSON writers create parents and replace artifacts in place", (t) => {
  const workspace = testWorkspace(t);
  const artifact = workspace.file("reports", "summary.json");
  atomicWriteText(artifact, "old data");
  assert.equal(readFileSync(artifact, "utf8"), "old data");
  atomicWriteJson(artifact, { ok: true });
  assert.deepEqual(readJson(artifact), { ok: true });
  assert.throws(() => atomicWriteJson(artifact, undefined), /Expected a JSON value/);
  assert.deepEqual(readJson(artifact), { ok: true });
  assert.deepEqual(readdirSync(dirname(artifact)), ["summary.json"]);
});

test("ledger initializes the external workspace with WAL and the required FTS5 tables", (t) => {
  const workspace = testWorkspace(t);
  workspace.open();
  assert.ok(workspaceDirectories.every((name) => existsSync(join(workspace.root, name))));
  const sqlite = new DatabaseSync(join(workspace.root, "state.sqlite"), { readOnly: true });
  try {
    assert.equal(sqlite.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const tables = sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
    for (const name of ["sealed_scenarios", "control_maps", "run_plans", "runs", "write_intents",
      "repair_proposals", "bugs", "testability_debt", "pitfalls", "prd_docs", "prd_sections"]) {
      assert.ok(tables.some((row) => row.name === name), name);
    }
    for (const name of ["pitfalls_fts", "prd_sections_fts"]) {
      const fts = tables.find(row => row.name === name);
      assert.match(String(fts?.sql), /CREATE VIRTUAL TABLE.*USING fts5/i);
    }
  } finally {
    sqlite.close();
  }
});

test("the ledger rejects workspace paths inside the source tree, including through symlinks", (t) => {
  const workspace = testWorkspace(t);
  const repository = dirname(resolveContractsDir());
  assert.throws(() => new WorkspaceLedger(repository), /outside/);
  const link = workspace.file("repo-alias");
  symlinkSync(repository, link, "dir");
  assert.throws(() => new WorkspaceLedger(join(link, "runtime")), /outside/);
});

test("sealed scenarios reject tampering and conflicting writes but accept idempotent saves and new versions", (t) => {
  const workspace = testWorkspace(t);
  const firstPath = workspace.file("specs", "RULE_CREATE-v1.spec.json");
  const secondPath = workspace.file("specs", "RULE_CREATE-v2.spec.json");
  const ledger = workspace.open();
  const original = sealedScenario();
  assert.equal(ledger.getSealedScenario("MISSING", 1), undefined);
  assert.throws(() => ledger.saveSealedScenario(scenarioDraft()), /sealed scenario is required/);
  ledger.saveSealedScenario(original);
  ledger.saveSealedScenario(sealScenario(scenarioDraft(), "2026-02-01T00:00:00Z"));
  assert.deepEqual(ledger.getSealedScenario(original.scenario_id, 1), original);
  assert.deepEqual(readJson(firstPath), original);
  atomicWriteJson(firstPath, { corrupted: true });
  ledger.saveSealedScenario(original);
  assert.deepEqual(readJson(firstPath), original);

  const tampered = { ...original, title: "Changed after sealing" };
  assert.throws(() => ledger.saveSealedScenario(tampered), /TAMPERED_SPEC/);
  const conflictingSeal = sealScenario({ ...scenarioDraft(), title: tampered.title }, fixtureTime);
  assert.throws(() => ledger.saveSealedScenario(conflictingSeal), /Immutable version conflict/);
  assert.deepEqual(readJson(firstPath), original);

  const next = sealScenario({ ...scenarioDraft(), version: 2, title: tampered.title }, fixtureTime);
  ledger.saveSealedScenario(next);
  assert.deepEqual(ledger.listSealedScenarios(), [original, next]);
  assert.deepEqual(readJson(secondPath), next);
});

test("map version protection works across two open ledger handles", (t) => {
  const workspace = testWorkspace(t);
  const path = workspace.file("maps", "rules_map-v1.map.json");
  workspace.file("maps", "rules_map-v2.map.json");
  const writer = workspace.open();
  const reader = workspace.open();
  const map = controlMap();
  writer.saveControlMap(map);
  reader.saveControlMap({ ...map, source_file_hints: undefined });
  assert.throws(() => reader.saveControlMap({ ...map, build_id: "build-2" }), /Immutable version conflict/);
  assert.deepEqual(reader.getControlMap(map.map_id, 1), map);
  assert.deepEqual(readJson(path), map);
  const next = { ...map, version: 2, build_id: "build-2" };
  reader.saveControlMap(next);
  assert.deepEqual(writer.listControlMaps(), [map, next]);
  assert.equal(writer.getControlMap(map.map_id, 3), undefined);
});

test("a failed file projection survives reopening and leaves no partial artifact or temporary file", (t) => {
  const workspace = testWorkspace(t);
  const path = workspace.file("specs", "RULE_CREATE-v1.spec.json");
  const ledger = workspace.open();
  const scenario = sealedScenario();
  mkdirSync(path);
  try {
    assert.throws(() => ledger.saveSealedScenario(scenario), { code: "EISDIR" });
    assert.deepEqual(readdirSync(dirname(path)), ["RULE_CREATE-v1.spec.json"]);
    assert.deepEqual(ledger.getSealedScenario(scenario.scenario_id, 1), scenario);
  } finally {
    rmdirSync(path);
  }
  workspace.close(ledger);
  const recovered = workspace.open();
  assert.deepEqual(readJson(path), scenario);
  assert.deepEqual(recovered.listSealedScenarios(), [scenario]);
});

test("plans and repair proposals persist through approval updates and reopen", (t) => {
  const workspace = testWorkspace(t);
  const planPath = workspace.file("plans", "PLAN-RULE.plan.json");
  const repairPath = workspace.file("repairs", "REP-DRIFT.repair.json");
  const ledger = workspace.open();
  const plan = runPlan();
  assert.equal(ledger.getRunPlan(plan.plan_id), undefined);
  ledger.saveRunPlan(plan);
  const approved = { ...plan, authorization: { ...plan.authorization, approved: true, approver: "reviewer" } };
  ledger.saveRunPlan(approved);
  assert.throws(() => ledger.saveRunPlan({ ...approved, allowed_writes: [] }), /TAMPERED_PLAN/);
  assert.deepEqual(readJson(planPath), approved);
  const proposal = repairProposal();
  ledger.saveRepairProposal(proposal);
  proposal.approval = { status: "approved", reviewer: "reviewer" };
  ledger.saveRepairProposal(proposal);
  assert.deepEqual(readJson(repairPath), proposal);
  workspace.close(ledger);
  const recovered = workspace.open();
  assert.deepEqual(recovered.getRunPlan(plan.plan_id), approved);
  assert.deepEqual(recovered.getRepairProposal(proposal.proposal_id), proposal);
  assert.deepEqual(recovered.listRepairProposals(), [proposal]);
  assert.equal(recovered.getRepairProposal("REP-MISSING"), undefined);
});

test("write intents survive crashes before run creation and reconcile independently", (t) => {
  const workspace = testWorkspace(t);
  const summaryPath = workspace.file("workspace-summary.md");
  const runPath = workspace.runArtifact("run-01");
  const ledger = workspace.open();
  const run = runRecord();
  const pending = writeIntent();
  const unknown = writeIntent("submit_outcome_unknown");
  ledger.recordWriteIntent(run.run_id, pending);
  ledger.recordWriteIntent(run.run_id, unknown);
  assert.equal(ledger.getRunRecord(run.run_id), undefined);
  assert.equal(existsSync(runPath), false);
  workspace.close(ledger);

  const recovered = workspace.open();
  workspace.file("specs", "RULE_CREATE-v1.spec.json");
  recovered.saveSealedScenario(sealedScenario());
  assert.deepEqual(recovered.getWriteIntents(run.run_id), [unknown]);
  assert.deepEqual(recovered.listUnreconciledWriteIntents(), [{ ...unknown, run_id: run.run_id }]);
  recovered.refreshWorkspaceSummary();
  assert.match(readFileSync(summaryPath, "utf8"), /\*\*Reconciliation required.*\*\*/);
  assert.match(readFileSync(summaryPath, "utf8"), /submit_outcome_unknown.*run-01.*intent-01/);
  assert.throws(() => recovered.saveRunRecord(run), /unreconciled write intent/);
  assert.equal(recovered.getRunRecord(run.run_id), undefined);

  const blocked = { ...run, overall_verdict: "BLOCKED" as const, release_gate_eligible: false };
  recovered.saveRunRecord(blocked);
  assert.deepEqual(readJson(runPath), { ...blocked, write_intents: [unknown] });
  recovered.recordWriteIntent(run.run_id, pending);
  assert.deepEqual(recovered.getWriteIntents(run.run_id), [unknown]);
  const reconciled = { ...writeIntent("reconciled_absent"), reconciliation_note: "Record was not created" };
  recovered.recordWriteIntent(run.run_id, reconciled);
  recovered.recordWriteIntent(run.run_id, unknown);
  assert.deepEqual(recovered.getWriteIntents(run.run_id), [reconciled]);
  assert.deepEqual(recovered.listUnreconciledWriteIntents(), []);
  assert.deepEqual(readJson(runPath), { ...blocked, write_intents: [reconciled] });
  recovered.refreshWorkspaceSummary();
  assert.match(readFileSync(summaryPath, "utf8"), /None\./);
  assert.doesNotMatch(readFileSync(summaryPath, "utf8"), /submit_outcome_unknown/);
});

test("run records mirror intents and accumulate debt once per run and debt identity", (t) => {
  const workspace = testWorkspace(t);
  const firstPath = workspace.runArtifact("run-01");
  const secondPath = workspace.runArtifact("run-02");
  const ledger = workspace.open();
  workspace.file("specs", "RULE_CREATE-v1.spec.json");
  ledger.saveSealedScenario(sealedScenario());
  const run = runRecord();
  const debt: TestabilityDebtItem = {
    control_id: "submit-rule", route: "/rules", node_id: "parent-01", reason: "missing_accessible_name",
    recommendation: "Add an accessible name"
  };
  run.testability_debt = [debt, debt];
  run.write_intents = [writeIntent("committed")];
  ledger.saveRunRecord(run);
  ledger.saveRunRecord(run);
  assert.deepEqual(readJson(firstPath), run);
  assert.deepEqual(ledger.getWriteIntents(run.run_id), run.write_intents);
  const next = runRecord(sealedScenario(), controlMap(), "run-02");
  next.testability_debt = [
    { ...debt, recommendation: "Add an explicit label" }, { ...debt, node_id: "parent-02" }
  ];
  ledger.saveRunRecord(next);
  assert.deepEqual(ledger.listRuns(), [run, next]);
  assert.deepEqual(readJson(secondPath), next);
  const [accumulated, separate] = ledger.listTestabilityDebt();
  assert.deepEqual(accumulated, {
    debt_id: accumulated!.debt_id, occurrences: 2, first_run_id: run.run_id, last_run_id: next.run_id,
    item: next.testability_debt[0]
  });
  assert.equal(separate?.occurrences, 1);
  assert.equal(separate?.item.node_id, "parent-02");
});

test("a conflicting intent rolls back all run writes and leaves the previous intent intact", (t) => {
  const workspace = testWorkspace(t);
  const runPath = workspace.runArtifact("run-01");
  const ledger = workspace.open();
  const run = runRecord();
  const committed = writeIntent("committed");
  ledger.recordWriteIntent(run.run_id, committed);
  run.write_intents = [
    { ...committed, intent_id: "other-intent" }, { ...committed, record_key: "wrong-record" }
  ];
  assert.throws(() => ledger.saveRunRecord(run), /identity changed/);
  assert.deepEqual(ledger.getWriteIntents(run.run_id), [committed]);
  assert.deepEqual(ledger.listRuns(), []);
  assert.deepEqual(ledger.listTestabilityDebt(), []);
  assert.equal(existsSync(runPath), false);
});

test("persisting an unresolved intent after an earlier PASS withdraws the passing snapshot", (t) => {
  const workspace = testWorkspace(t);
  const path = workspace.runArtifact("run-01");
  const ledger = workspace.open();
  workspace.file("specs", "RULE_CREATE-v1.spec.json");
  ledger.saveSealedScenario(sealedScenario());
  const run = runRecord();
  ledger.saveRunRecord(run);
  ledger.recordWriteIntent(run.run_id, writeIntent("submit_outcome_unknown"));
  const updated = ledger.getRunRecord(run.run_id);
  assert.equal(updated?.overall_verdict, "BLOCKED");
  assert.equal(updated.release_gate_eligible, false);
  assert.equal(updated.triage.category, "unknown");
  assert.deepEqual(readJson(path), updated);
});

test("run IDs cannot traverse workspace paths or use a managed symlink", (t) => {
  const workspace = testWorkspace(t);
  const ledger = workspace.open();
  const run = runRecord();
  for (const runId of ["..", "../reports", "bad\\name", "/absolute"]) {
    assert.throws(() => ledger.saveRunRecord({ ...run, run_id: runId }), /Invalid workspace path segment/);
  }
  const alias = workspace.file("runs", run.run_id);
  symlinkSync(join(workspace.root, "reports"), alias, "dir");
  assert.throws(() => ledger.saveRunRecord(run), /symlink/);
  assert.equal(ledger.getRunRecord(run.run_id), undefined);
  assert.equal(existsSync(join(workspace.root, "reports", "run.json")), false);
});

test("bug history aggregates by scenario seal and title and deduplicates the same run", (t) => {
  const workspace = testWorkspace(t);
  const ledger = workspace.open();
  const first = runRecord();
  first.assertions[1]!.status = "FAIL";
  first.triage = { category: "product", summary: "Rule attached to the wrong parent" };
  first.release_gate_eligible = false;
  first.overall_verdict = "FAIL";
  const title = "Rule attached to the wrong parent";
  const bug = ledger.upsertBugFromRun(first, title);
  const bugPath = workspace.file("bugs", `${bug.bug_id}.bug.json`);
  ledger.upsertBugFromRun(first, title);
  const second = { ...first, run_id: "run-02" };
  const updated = ledger.upsertBugFromRun(second, title);
  assert.equal(updated.bug_id, bug.bug_id);
  assert.equal(updated.status, "Open");
  assert.equal(updated.first_run_id, first.run_id);
  assert.equal(updated.last_run_id, second.run_id);
  assert.deepEqual(updated.runs, [first.run_id, second.run_id]);
  assert.deepEqual(updated.failed_assertions, [first.assertions[1]]);
  assert.deepEqual(ledger.listBugs(), [updated]);
  assert.deepEqual(readJson(bugPath), updated);
});

test("FTS5 recalls English and Chinese terms and treats query syntax as literal text", (t) => {
  const workspace = testWorkspace(t);
  const ledger = workspace.open();
  const entry = pitfall();
  ledger.upsertPitfall(entry);
  for (const fts_query of ["tree", "accessible", "条件树", "展开按钮", "钮", "条件树 accessible", '"tree-toggle"', 'tree"toggle', "tree\0"]) {
    assert.deepEqual(ledger.queryPitfalls({ fts_query }), [entry], fts_query);
  }
  for (const fts_query of ['"*)', '") OR symptom:*', "NEAR(tree, x)", "条件 FTSNOTFOUND", "not-found"]) {
    assert.deepEqual(ledger.queryPitfalls({ fts_query }), [], fts_query);
  }
  assert.deepEqual(ledger.queryPitfalls({ route: "/rules' OR 1=1 --" }), []);
  const changed = { ...entry, symptom: "Updated checkbox", root_cause: "New description", guard_rule: "Check state" };
  ledger.upsertPitfall(changed);
  assert.deepEqual(ledger.queryPitfalls({ fts_query: "条件树" }), []);
  assert.deepEqual(ledger.queryPitfalls({ fts_query: "checkbox" }), [changed]);
});

test("pitfall exact filters, ranking, hit updates and retirement stay consistent across handles", (t) => {
  const workspace = testWorkspace(t);
  const ledger = workspace.open();
  const reader = workspace.open();
  const entry = pitfall();
  const rival = { ...entry, pitfall_id: "PIT-RIVAL", hit_count: 2 };
  const draft = { ...entry, pitfall_id: "PIT-DRAFT", status: "draft" as const, verified_run_id: undefined };
  const other = { ...entry, pitfall_id: "PIT-OTHER", route: "/other", applicable_build: "build-2",
    control_type: "button" as const, failure_signature: "LOCATOR_FAILED", symptom: "Another symptom" };
  for (const item of [entry, rival, draft, other]) ledger.upsertPitfall(item);
  const opts = { route: entry.route, build: entry.applicable_build, control_type: entry.control_type,
    failure_signature: entry.failure_signature, fts_query: "accessible" };
  assert.deepEqual(reader.queryPitfalls(opts).map((item) => item.pitfall_id), [rival.pitfall_id, entry.pitfall_id]);
  assert.deepEqual(ledger.queryPitfalls({ ...opts, limit: 1, increment_hits: true }), [{ ...rival, hit_count: 3 }]);
  assert.equal(reader.queryPitfalls({ ...opts, limit: 1, increment_hits: true })[0]?.hit_count, 4);
  ledger.upsertPitfall(rival);
  assert.deepEqual(ledger.queryPitfalls({ ...opts, limit: 1 }), [{ ...rival, hit_count: 4 }]);
  assert.deepEqual(ledger.queryPitfalls({ ...opts, limit: 0 }), []);
  assert.throws(() => ledger.queryPitfalls({ limit: -1 }), /Invalid pitfall query limit/);
  assert.deepEqual(ledger.queryPitfalls({ build: "build-2" }), [other]);
  assert.deepEqual(ledger.queryPitfalls({ control_type: "button", failure_signature: "LOCATOR_FAILED" }), [other]);
  assert.throws(() => ledger.retirePitfall("PIT-MISSING", "Fixed"), /Unknown pitfall/);
  assert.throws(() => ledger.retirePitfall(rival.pitfall_id, " "), /retired_reason/);
  ledger.retirePitfall(rival.pitfall_id, "Resolved by a stable test ID", entry.pitfall_id);
  assert.deepEqual(reader.queryPitfalls(opts), [entry]);
  const all = reader.queryPitfalls({ ...opts, include_inactive: true });
  const retired = all.find((item) => item.pitfall_id === rival.pitfall_id);
  assert.equal(retired?.status, "retired");
  assert.equal(retired.superseded_by, entry.pitfall_id);
  assert.equal(retired.retired_reason, "Resolved by a stable test ID");
  assert.equal(all.find((item) => item.pitfall_id === draft.pitfall_id)?.status, "draft");
});

test("FTS5 relevance precedes accumulated hit count", (t) => {
  const workspace = testWorkspace(t);
  const ledger = workspace.open();
  const entry = pitfall();
  ledger.upsertPitfall({ ...entry, symptom: "selector selector selector", root_cause: "unknown", guard_rule: "review" });
  ledger.upsertPitfall({ ...entry, pitfall_id: "PIT-FREQ", symptom: "A long unrelated sentence with selector near its end",
    root_cause: "unknown", guard_rule: "review", hit_count: 100 });
  const result = ledger.queryPitfalls({ fts_query: "selector", limit: 1 });
  assert.equal(result[0]?.pitfall_id, entry.pitfall_id);
});
