import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  canonicalJson,
  computeControlMapDigest,
  computeScenarioDigest,
  resolveContractsDir,
  sha256Hex,
  validateContract,
  type ContractKind
} from "../contracts/validator.js";
import type {
  BugRecord,
  ControlMapContract,
  ControlType,
  PitfallContract,
  RepairProposalContract,
  RunPlanContract,
  RunRecordContract,
  ScenarioContract,
  TestabilityDebtItem,
  TestabilityDebtLedgerEntry,
  WriteIntentRecord
} from "../types.js";
import {
  ContractError, PolicyError, PRD_REFERENCE, type ImportPrdOptions, type PrdDocumentSummary, type PrdReadResult,
  type PrdSearchHit, type PrdSearchResult, type PrdSectionOutline, type ReadPrdOptions, type SearchPrdOptions
} from "../types.js";
import { canPromoteRepairProposal, validateAndApplyLocatorRepair, verifyRepairEvidence } from "../policy/verifier.js";
import { parsePrdSource, validatePrdModuleId } from "../prd/store.js";
import { validateWorkspaceId } from "./identifiers.js";

const directories = ["specs", "maps", "plans", "runs", "bugs", "repairs", "reports", "testability", "auth", "prd"] as const;
type LedgerWriteIntent = WriteIntentRecord & { run_id: string };
const prdDocColumns = "prd_id, module_id, title, source_format, source_name, sha256, section_count, total_chars, stored_rel_path, imported_at";
const outlineColumns = "section_id, ordinal, heading, level, line_start, line_end, char_count";

export interface PitfallQueryOptions {
  route?: string;
  control_type?: ControlType;
  failure_signature?: string;
  build?: string;
  fts_query?: string;
  include_inactive?: boolean;
  limit?: number;
  increment_hits?: boolean;
}

export function atomicWriteText(targetPath: string, content: string): void {
  const directory = dirname(targetPath);
  mkdirSync(directory, { recursive: true });
  const temp = join(directory, `.${basename(targetPath)}.${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, targetPath);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

function jsonArtifact(data: unknown): string {
  const json = JSON.stringify(data, null, 2);
  if (json === undefined) throw new TypeError("Expected a JSON value");
  return `${json}\n`;
}

export function atomicWriteJson(targetPath: string, data: unknown): void {
  atomicWriteText(targetPath, jsonArtifact(data));
}

function validateForStorage(kind: ContractKind, contract: unknown): void {
  const result = validateContract(kind, contract);
  if (!result.valid) throw new ContractError(result.errors.join("\n"));
}

function resolveWorkspace(path: string): string {
  if (!path.trim()) throw new Error("An external workspace path is required");
  const absolute = resolve(path);
  let ancestor = absolute;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const workspace = resolve(realpathSync(ancestor), relative(ancestor, absolute));
  const repoRoot = realpathSync(dirname(resolveContractsDir()));
  const fromRepo = relative(repoRoot, workspace);
  if (fromRepo === "" || (!isAbsolute(fromRepo) && fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`))) {
    throw new Error("Workspace must be outside the Green Proof repository");
  }
  return workspace;
}

function assertPathSegment(segment: string): void {
  if (!segment || segment === "." || segment === ".." || /[\\/:\x00]/.test(segment)) {
    throw new PolicyError(`Invalid workspace path segment: ${JSON.stringify(segment)}`);
  }
}

function rejectSymlink(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new PolicyError(`Managed workspace path must not be a symlink: ${path}`);
}

function tokenizeChinese(text: string): string {
  return text.replaceAll("\0", " ").replace(/\p{Script=Han}/gu, " $& ");
}

function literalFtsQuery(query: string): string {
  return query.split(/[\s\0]+/u).filter((part) => /[\p{L}\p{N}\p{Co}]/u.test(part))
    .map((part) => `"${tokenizeChinese(part).replaceAll('"', '""')}"`)
    .join(" AND ");
}

function isUnreconciled(intent: WriteIntentRecord): boolean {
  return intent.status === "pending" || intent.status === "submit_outcome_unknown";
}

function mergeIntent(previous: WriteIntentRecord | undefined, next: WriteIntentRecord): WriteIntentRecord {
  if (!previous) return next;
  if (previous.step_id !== next.step_id || previous.record_key !== next.record_key
      || previous.created_at !== next.created_at) {
    throw new Error(`Write intent identity changed: ${next.intent_id}`);
  }
  if (previous.status === next.status) {
    const previousTime = Date.parse(previous.updated_at ?? previous.created_at);
    const nextTime = Date.parse(next.updated_at ?? next.created_at);
    return nextTime >= previousTime ? next : previous;
  }
  if (previous.status === "pending") return next;
  const previousReconciled = previous.status === "reconciled_exists" || previous.status === "reconciled_absent";
  const nextReconciled = next.status === "reconciled_exists" || next.status === "reconciled_absent";
  return !previousReconciled && nextReconciled ? next : previous;
}

type RunAuthMeta = { authMode: "none" | "account_alias" | "external_storage_state"; authAlias?: string };

export class WorkspaceLedger {
  readonly workspacePath: string;
  private readonly db: DatabaseSync;

  constructor(workspacePath: string) {
    this.workspacePath = resolveWorkspace(workspacePath);
    mkdirSync(this.workspacePath, { recursive: true });
    for (const directory of directories) mkdirSync(this.managedPath(directory), { recursive: true });
    for (const file of ["state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal"]) this.managedPath(file);
    this.db = new DatabaseSync(this.managedPath("state.sqlite"));
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      this.transaction(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS sealed_scenarios (
          id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, json TEXT NOT NULL,
          PRIMARY KEY (id, version)
        );
        CREATE TABLE IF NOT EXISTS control_maps (
          id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, json TEXT NOT NULL,
          PRIMARY KEY (id, version)
        );
        CREATE TABLE IF NOT EXISTS run_plans (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS plan_snapshots (
          run_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, digest TEXT NOT NULL, json TEXT NOT NULL,
          auth_mode TEXT, auth_alias TEXT
        );
        CREATE TABLE IF NOT EXISTS claimed_plans (plan_id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS write_intents (
          run_id TEXT NOT NULL, intent_id TEXT NOT NULL, status TEXT NOT NULL, json TEXT NOT NULL,
          PRIMARY KEY (run_id, intent_id)
        );
        CREATE TABLE IF NOT EXISTS repair_proposals (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS bugs (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS testability_debt (
          ordinal INTEGER PRIMARY KEY, debt_id TEXT NOT NULL, run_id TEXT NOT NULL, json TEXT NOT NULL,
          UNIQUE (debt_id, run_id)
        );
        CREATE TABLE IF NOT EXISTS pitfalls (id TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS pitfalls_fts USING fts5(
          pitfall_id UNINDEXED, route, failure_signature, symptom, root_cause, guard_rule, tokenize='unicode61'
        );
        CREATE TABLE IF NOT EXISTS pending_artifacts (path TEXT PRIMARY KEY, content TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS prd_docs (
          prd_id TEXT PRIMARY KEY, module_id TEXT NOT NULL, title TEXT NOT NULL, source_format TEXT NOT NULL,
          source_name TEXT NOT NULL, sha256 TEXT NOT NULL, section_count INTEGER NOT NULL, total_chars INTEGER NOT NULL,
          stored_rel_path TEXT NOT NULL, imported_at TEXT NOT NULL, meta_json TEXT NOT NULL, UNIQUE(module_id, sha256)
        );
        CREATE TABLE IF NOT EXISTS prd_sections (
          prd_id TEXT NOT NULL, section_id TEXT NOT NULL, ordinal INTEGER NOT NULL, heading TEXT NOT NULL,
          level INTEGER NOT NULL, line_start INTEGER NOT NULL, line_end INTEGER NOT NULL, char_count INTEGER NOT NULL,
          content TEXT NOT NULL, PRIMARY KEY(prd_id, section_id), UNIQUE(prd_id, ordinal)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS prd_sections_fts USING fts5(
          prd_id UNINDEXED, module_id UNINDEXED, section_id UNINDEXED, heading, content, tokenize='unicode61'
        );
      `));
      this.transaction(() => {
        const columns = this.db.prepare("PRAGMA table_info(plan_snapshots)").all().map(column => column.name);
        for (const name of ["auth_mode", "auth_alias"]) {
          if (!columns.includes(name)) this.db.exec(`ALTER TABLE plan_snapshots ADD COLUMN ${name} TEXT`);
        }
      });
      this.flushArtifacts();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private managedPath(...segments: string[]): string {
    let current = this.workspacePath;
    if (realpathSync(current) !== current) throw new PolicyError("Managed workspace path changed to a symlink");
    for (const segment of segments) {
      assertPathSegment(segment);
      current = join(current, segment);
      rejectSymlink(current);
    }
    return current;
  }

  resolveAuthDirectory(): string {
    return this.managedPath("auth");
  }

  resolveAuthPath(alias: string): string {
    return this.managedPath("auth", `${validateWorkspaceId(alias, "auth alias")}.json`);
  }

  resolvePrdFilePath(moduleId: string, prdId: string): string {
    return this.managedPath("prd", validateWorkspaceId(moduleId, "PRD module ID"), `${validateWorkspaceId(prdId, "PRD ID")}.md`);
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch (rollbackError) {
        if (!(rollbackError instanceof Error) || !rollbackError.message.includes("no transaction is active")) {
          throw new AggregateError([error, rollbackError], "Workspace ledger transaction failed to roll back");
        }
      }
      throw error;
    }
  }

  private getJson<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...args);
    return row ? JSON.parse(row.json as string) as T : undefined;
  }

  private allJson<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map((row) => JSON.parse(row.json as string) as T);
  }

  private queueArtifact(path: string, data: unknown): void {
    this.queueArtifactText(path, jsonArtifact(data));
  }

  private queueArtifactText(path: string, content: string): void {
    this.db.prepare(`
      INSERT INTO pending_artifacts (path, content) VALUES (?, ?)
      ON CONFLICT (path) DO UPDATE SET content = excluded.content
    `).run(path, content);
  }

  // SQLite commits the records and the projection work together. Reopening the ledger
  // retries a projection interrupted before the file rename or before clearing its row.
  private flushArtifacts(path?: string): void {
    this.transaction(() => {
      const rows = path === undefined
        ? this.db.prepare("SELECT path, content FROM pending_artifacts ORDER BY path").all()
        : this.db.prepare("SELECT path, content FROM pending_artifacts WHERE path = ?").all(path);
      const remove = this.db.prepare("DELETE FROM pending_artifacts WHERE path = ?");
      for (const row of rows) {
        const artifactPath = row.path as string;
        atomicWriteText(this.managedPath(...artifactPath.split("/")), row.content as string);
        remove.run(artifactPath);
      }
    });
  }

  private saveVersioned(
    table: "sealed_scenarios" | "control_maps",
    id: string,
    version: number,
    digest: string,
    data: ScenarioContract | ControlMapContract,
    artifactPath: string
  ): void {
    this.managedPath(...artifactPath.split("/"));
    this.transaction(() => {
      const previous = this.db.prepare(`SELECT digest, json FROM ${table} WHERE id = ? AND version = ?`).get(id, version);
      if (previous && previous.digest !== digest) throw new ContractError(`Immutable version conflict for ${id} v${version}`);
      if (previous) {
        this.queueArtifact(artifactPath, JSON.parse(previous.json as string));
        return;
      }
      this.db.prepare(`INSERT INTO ${table} (id, version, digest, json) VALUES (?, ?, ?, ?)`)
        .run(id, version, digest, JSON.stringify(data));
      this.queueArtifact(artifactPath, data);
    });
    this.flushArtifacts(artifactPath);
  }

  saveSealedScenario(scenario: ScenarioContract): void {
    validateForStorage("scenario", scenario);
    if (!scenario.sealed) throw new Error("A sealed scenario is required");
    this.saveVersioned(
      "sealed_scenarios", scenario.scenario_id, scenario.version, scenario.sealed.scenario_sha256,
      scenario, `specs/${scenario.scenario_id}-v${scenario.version}.spec.json`
    );
  }

  getSealedScenario(scenarioId: string, version: number): ScenarioContract | undefined {
    return this.getJson("SELECT json FROM sealed_scenarios WHERE id = ? AND version = ?", scenarioId, version);
  }

  private versionedRow(table: "sealed_scenarios" | "control_maps", id: string, version?: number) {
    const row = this.db.prepare(`SELECT version, digest, json FROM ${table} WHERE id = ?
      AND (? IS NULL OR version = ?) ORDER BY version DESC LIMIT 1`).get(id, version ?? null, version ?? null);
    if (!row) return undefined;
    try { return { version: row.version, digest: row.digest, data: JSON.parse(row.json as string) }; }
    catch { throw new PolicyError("TAMPERED_SPEC: invalid versioned JSON"); }
  }

  getVerifiedSealedScenario(id: string, version?: number): ScenarioContract | undefined {
    const row = this.versionedRow("sealed_scenarios", id, version);
    if (!row) return undefined;
    const s: ScenarioContract = row.data;
    if (s?.scenario_id !== id || s.version !== row.version || s.sealed?.scenario_sha256 !== row.digest ||
        computeScenarioDigest(s) !== row.digest) throw new PolicyError("TAMPERED_SPEC: sealed scenario ledger mismatch");
    return s;
  }

  listSealedScenarios(): ScenarioContract[] {
    return this.allJson("SELECT json FROM sealed_scenarios ORDER BY id, version");
  }

  saveControlMap(map: ControlMapContract): void {
    validateForStorage("control-map", map);
    this.saveVersioned(
      "control_maps", map.map_id, map.version, computeControlMapDigest(map), map,
      `maps/${map.map_id}-v${map.version}.map.json`
    );
  }

  getControlMap(mapId: string, version: number): ControlMapContract | undefined {
    return this.getJson("SELECT json FROM control_maps WHERE id = ? AND version = ?", mapId, version);
  }

  getVerifiedControlMap(id: string, version?: number): ControlMapContract | undefined {
    const row = this.versionedRow("control_maps", id, version);
    if (!row) return undefined;
    const m: ControlMapContract = row.data;
    if (m?.map_id !== id || m.version !== row.version || computeControlMapDigest(m) !== row.digest) {
      throw new PolicyError("TAMPERED_SPEC: control map ledger mismatch");
    }
    return m;
  }

  listControlMaps(): ControlMapContract[] {
    return this.allJson("SELECT json FROM control_maps ORDER BY id, version");
  }

  saveRunPlan(plan: RunPlanContract, previous?: RunPlanContract): void {
    validateForStorage("run-plan", plan);
    this.saveMutable("run_plans", plan.plan_id, plan, `plans/${plan.plan_id}.plan.json`, previous);
  }

  getRunPlan(planId: string): RunPlanContract | undefined {
    return this.getJson("SELECT json FROM run_plans WHERE id = ?", planId);
  }

  getPlanSnapshot(run: RunRecordContract): RunPlanContract | undefined {
    return this.getRunSnapshot(run)?.plan;
  }

  getRunSnapshot(run: RunRecordContract) {
    const row = this.db.prepare("SELECT json, auth_mode, auth_alias FROM plan_snapshots WHERE run_id = ? AND plan_id = ? AND digest = ?")
      .get(run.run_id, run.plan_id, run.plan_sha256);
    if (!row) return undefined;
    return { plan: JSON.parse(row.json as string) as RunPlanContract, authMode: row.auth_mode, authAlias: row.auth_alias };
  }

  private newEvidencePath(directory: string, runId: string): string {
    assertPathSegment(runId);
    if (runId.includes("..")) throw new PolicyError("Invalid run ID");
    const subpath = relative(this.workspacePath, resolve(this.workspacePath, directory));
    if (!subpath || subpath === ".." || subpath.startsWith(`..${sep}`) || isAbsolute(subpath)
        || realpathSync(this.workspacePath) !== this.workspacePath) {
      throw new PolicyError("Evidence directory must be inside the workspace");
    }
    const evidence = this.managedPath(...subpath.split(sep), runId);
    let ancestor = dirname(evidence);
    while (!existsSync(ancestor)) ancestor = dirname(ancestor);
    if (realpathSync(ancestor) !== ancestor) throw new PolicyError("Evidence directory resolves outside the approved path");
    if (this.getRunRecord(runId) || existsSync(evidence) || existsSync(this.managedPath("runs", runId))) {
      throw new PolicyError(`Run ID or evidence already exists: ${runId}`);
    }
    return evidence;
  }

  beginRun(record: RunRecordContract, plan: RunPlanContract, authMeta: RunAuthMeta = { authMode: "none" }): string {
    validateForStorage("run-record", record);
    const evidence = this.transaction(() => {
      if (this.listUnreconciledWriteIntents().length) throw new PolicyError("Unreconciled write intents block new runs");
      const directory = this.newEvidencePath(plan.evidence_dir, record.run_id);
      const sandbox = plan.mode === "sandbox" && plan.authorization.scope_mode === "sandbox_fixed";
      const stored = this.getRunPlan(plan.plan_id);
      if ((!sandbox || stored) && (!stored || canonicalJson(stored) !== canonicalJson(plan))) {
        throw new PolicyError("Approved plan does not match the current ledger authorization");
      }
      if (plan.authorization.expires_at && Date.parse(plan.authorization.expires_at) <= Date.now()) {
        throw new PolicyError("Plan authorization has expired");
      }
      if (plan.authorization.scope_mode === "per_run") {
        const claim = this.db.prepare("INSERT OR IGNORE INTO claimed_plans (plan_id, run_id) VALUES (?, ?)")
          .run(plan.plan_id, record.run_id);
        if (!claim.changes) throw new PolicyError("Per-run plan already claimed");
      }
      this.db.prepare("INSERT INTO plan_snapshots (run_id, plan_id, digest, json, auth_mode, auth_alias) VALUES (?, ?, ?, ?, ?, ?)")
        .run(record.run_id, plan.plan_id, record.plan_sha256, JSON.stringify(plan), authMeta.authMode,
          authMeta.authMode === "account_alias" ? authMeta.authAlias ?? plan.account_alias : null);
      this.storeRun(record);
      mkdirSync(dirname(directory), { recursive: true });
      if (realpathSync(dirname(directory)) !== dirname(directory)) throw new PolicyError("Evidence directory changed");
      mkdirSync(directory);
      return directory;
    });
    this.flushArtifacts(`runs/${record.run_id}/run.json`);
    this.refreshWorkspaceSummary();
    return evidence;
  }

  private saveMutable(
    table: "run_plans" | "repair_proposals",
    id: string,
    data: RunPlanContract | RepairProposalContract,
    artifactPath: string,
    previous?: RunPlanContract
  ): void {
    this.managedPath(...artifactPath.split("/"));
    this.transaction(() => {
      if (previous && canonicalJson(this.getRunPlan(id) ?? null) !== canonicalJson(previous)) {
        throw new PolicyError("Plan changed during approval");
      }
      this.db.prepare(`
        INSERT INTO ${table} (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json
      `).run(id, JSON.stringify(data));
      this.queueArtifact(artifactPath, data);
    });
    this.flushArtifacts(artifactPath);
  }

  private upsertWriteIntent(runId: string, intent: WriteIntentRecord): void {
    const previous = this.getJson<WriteIntentRecord>(
      "SELECT json FROM write_intents WHERE run_id = ? AND intent_id = ?", runId, intent.intent_id
    );
    const merged = mergeIntent(previous, intent);
    this.db.prepare(`
      INSERT INTO write_intents (run_id, intent_id, status, json) VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id, intent_id) DO UPDATE SET status = excluded.status, json = excluded.json
    `).run(runId, merged.intent_id, merged.status, JSON.stringify(merged));
  }

  recordWriteIntent(runId: string, intent: WriteIntentRecord): void {
    this.managedPath("runs", runId, "run.json");
    this.transaction(() => {
      this.upsertWriteIntent(runId, intent);
      const record = this.getRunRecord(runId);
      if (!record) return;
      record.write_intents = this.getWriteIntents(runId);
      if (record.overall_verdict === "PASS" && record.write_intents.some(isUnreconciled)) {
        record.overall_verdict = "BLOCKED";
        record.release_gate_eligible = false;
        record.triage = { category: "unknown", summary: "A write outcome requires reconciliation" };
      }
      this.storeRun(record);
    });
    this.flushArtifacts(`runs/${runId}/run.json`);
    this.refreshWorkspaceSummary();
  }

  getWriteIntents(runId: string): WriteIntentRecord[] {
    return this.allJson("SELECT json FROM write_intents WHERE run_id = ? ORDER BY rowid", runId);
  }

  listUnreconciledWriteIntents(): LedgerWriteIntent[] {
    const rows = this.db.prepare(`
      SELECT run_id, json FROM write_intents WHERE status IN ('pending', 'submit_outcome_unknown')
      ORDER BY run_id, rowid
    `).all();
    return rows.map((row) => ({ ...JSON.parse(row.json as string) as WriteIntentRecord, run_id: row.run_id as string }));
  }

  private storeRun(record: RunRecordContract): void {
    this.db.prepare(`
      INSERT INTO runs (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json
    `).run(record.run_id, JSON.stringify(record));
    this.queueArtifact(`runs/${record.run_id}/run.json`, record);
  }

  saveRunRecord(record: RunRecordContract): void {
    validateForStorage("run-record", record);
    this.managedPath("runs", record.run_id, "run.json");
    this.transaction(() => {
      for (const intent of record.write_intents) this.upsertWriteIntent(record.run_id, intent);
      const writeIntents = this.getWriteIntents(record.run_id);
      if (record.overall_verdict === "PASS" && writeIntents.some(isUnreconciled)) {
        throw new Error("PASS cannot be stored with an unreconciled write intent");
      }
      const next = { ...record, write_intents: writeIntents };
      const prior = this.getRunRecord(record.run_id);
      if (prior && (prior.plan_sha256 !== record.plan_sha256 || prior.attempt_id !== record.attempt_id ||
          prior.started_at !== record.started_at || (prior.phase === "finalized" && canonicalJson(prior) !== canonicalJson(next)))) {
        throw new PolicyError(`Cannot overwrite run history: ${record.run_id}`);
      }
      this.storeRun(next);
      const storeDebt = this.db.prepare(`
        INSERT INTO testability_debt (debt_id, run_id, json) VALUES (?, ?, ?)
        ON CONFLICT (debt_id, run_id) DO UPDATE SET json = excluded.json
      `);
      for (const item of record.testability_debt) {
        const key = canonicalJson([item.route, item.control_id, item.node_id, item.reason]);
        storeDebt.run(`DEBT-${sha256Hex(key)}`, record.run_id, JSON.stringify(item));
      }
    });
    this.flushArtifacts(`runs/${record.run_id}/run.json`);
    this.refreshWorkspaceSummary();
  }

  getRunRecord(runId: string): RunRecordContract | undefined {
    return this.getJson("SELECT json FROM runs WHERE id = ?", runId);
  }

  listRuns(): RunRecordContract[] {
    return this.allJson("SELECT json FROM runs ORDER BY id");
  }

  saveRepairProposal(proposal: RepairProposalContract): void {
    validateForStorage("repair-proposal", proposal);
    this.saveMutable("repair_proposals", proposal.proposal_id, proposal, `repairs/${proposal.proposal_id}.repair.json`);
  }

  getRepairProposal(proposalId: string): RepairProposalContract | undefined {
    return this.getJson("SELECT json FROM repair_proposals WHERE id = ?", proposalId);
  }

  repairCandidate(proposal: RepairProposalContract): ControlMapContract {
    const validation = validateContract("repair-proposal", proposal);
    if (!validation.valid) throw new PolicyError(validation.errors.join("; "));
    const sourceRun = this.getRunRecord(proposal.source_run_id);
    const scenario = this.getVerifiedSealedScenario(proposal.scenario_id, proposal.scenario_version);
    const controlMap = this.getVerifiedControlMap(proposal.map_id, proposal.base_map_version);
    if (!sourceRun || !scenario || !controlMap) throw new PolicyError("Missing repair source run, scenario or map");
    const result = validateAndApplyLocatorRepair({ sourceRun, scenario, controlMap, proposal });
    if (!result.allowed) throw new PolicyError(result.reasons.join("; "));
    return result.controlMap;
  }

  transitionRepair(id: string, action: { kind: "verify"; positive: string; negative: string }
    | { kind: "approve"; reviewer: string } | { kind: "promote" }): RepairProposalContract {
    const updated = this.transaction(() => {
      const proposal = this.getRepairProposal(id);
      if (!proposal) throw new ContractError(`Unknown proposal: ${id}`);
      const map = this.repairCandidate(proposal);
      const ids = action.kind === "verify" ? [action.positive, action.negative] : proposal.verification?.evidence_runs;
      if (ids?.length !== 2) throw new PolicyError("Two verified evidence runs are required");
      const verification = verifyRepairEvidence(proposal, map, this.getRunRecord(ids[0]!), this.getRunRecord(ids[1]!));
      if (action.kind === "promote") {
        const gate = canPromoteRepairProposal(proposal);
        if (!gate.allowed) throw new PolicyError(gate.reasons.join("; "));
        const existing = this.getControlMap(map.map_id, map.version);
        if (existing && canonicalJson(existing) !== canonicalJson(map)) throw new PolicyError("Patched map version conflict");
        this.db.prepare("INSERT OR IGNORE INTO control_maps (id, version, digest, json) VALUES (?, ?, ?, ?)")
          .run(map.map_id, map.version, computeControlMapDigest(map), JSON.stringify(map));
        this.queueArtifact(`maps/${map.map_id}-v${map.version}.map.json`, map);
        proposal.approval = { ...proposal.approval, status: "promoted", promoted_map_version: map.version };
      } else {
        if (proposal.approval.status !== "proposed") throw new PolicyError("Expected a proposed repair");
        if (action.kind === "approve") {
          proposal.approval = { status: "approved", reviewer: action.reviewer, reviewed_at: new Date().toISOString() };
        }
      }
      proposal.verification = verification;
      validateForStorage("repair-proposal", proposal);
      this.db.prepare("UPDATE repair_proposals SET json = ? WHERE id = ?").run(JSON.stringify(proposal), id);
      this.queueArtifact(`repairs/${id}.repair.json`, proposal);
      return proposal;
    });
    this.flushArtifacts();
    return updated;
  }

  listRepairProposals(): RepairProposalContract[] {
    return this.allJson("SELECT json FROM repair_proposals ORDER BY id");
  }

  upsertBugFromRun(run: RunRecordContract, title: string): BugRecord {
    const key = canonicalJson([run.scenario_id, run.scenario_version, run.scenario_sha256, title]);
    const id = `BUG-${sha256Hex(key)}`;
    const artifactPath = `bugs/${id}.bug.json`;
    this.managedPath(...artifactPath.split("/"));
    const bug = this.transaction(() => {
      const prior = this.getJson<BugRecord>("SELECT json FROM bugs WHERE id = ?", id);
      const updated: BugRecord = {
        bug_id: id,
        scenario_id: run.scenario_id,
        scenario_version: run.scenario_version,
        scenario_sha256: run.scenario_sha256,
        status: prior?.status ?? "Open",
        title,
        first_run_id: prior?.first_run_id ?? run.run_id,
        last_run_id: run.run_id,
        runs: [...new Set([...(prior?.runs ?? []), run.run_id])],
        triage: run.triage,
        failed_assertions: run.assertions.filter((assertion) => assertion.status === "FAIL")
      };
      this.db.prepare(`
        INSERT INTO bugs (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json
      `).run(id, JSON.stringify(updated));
      this.queueArtifact(artifactPath, updated);
      return updated;
    });
    this.flushArtifacts(artifactPath);
    return bug;
  }

  listBugs(): BugRecord[] {
    return this.allJson("SELECT json FROM bugs ORDER BY id");
  }

  listTestabilityDebt(): TestabilityDebtLedgerEntry[] {
    const rows = this.db.prepare("SELECT debt_id, run_id, json FROM testability_debt ORDER BY ordinal").all();
    const entries = new Map<string, TestabilityDebtLedgerEntry>();
    for (const row of rows) {
      const id = row.debt_id as string;
      const runId = row.run_id as string;
      const prior = entries.get(id);
      entries.set(id, {
        debt_id: id,
        occurrences: (prior?.occurrences ?? 0) + 1,
        first_run_id: prior?.first_run_id ?? runId,
        last_run_id: runId,
        item: JSON.parse(row.json as string) as TestabilityDebtItem
      });
    }
    return [...entries.values()];
  }

  upsertPitfall(pitfall: PitfallContract): void {
    validateForStorage("pitfall", pitfall);
    this.transaction(() => {
      const previous = this.getJson<PitfallContract>("SELECT json FROM pitfalls WHERE id = ?", pitfall.pitfall_id);
      const hitCount = Math.max(previous?.hit_count ?? 0, pitfall.hit_count ?? 0);
      const updated = hitCount ? { ...pitfall, hit_count: hitCount } : pitfall;
      this.storePitfall(updated);
      this.db.prepare("DELETE FROM pitfalls_fts WHERE pitfall_id = ?").run(pitfall.pitfall_id);
      this.db.prepare(`
        INSERT INTO pitfalls_fts (pitfall_id, route, failure_signature, symptom, root_cause, guard_rule)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(pitfall.pitfall_id, ...[
        pitfall.route, pitfall.failure_signature, pitfall.symptom, pitfall.root_cause, pitfall.guard_rule
      ].map(tokenizeChinese));
    });
  }

  private storePitfall(pitfall: PitfallContract): void {
    this.db.prepare(`
      INSERT INTO pitfalls (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json
    `).run(pitfall.pitfall_id, JSON.stringify(pitfall));
  }

  queryPitfalls(options: PitfallQueryOptions = {}): PitfallContract[] {
    const { route, control_type, failure_signature, build, fts_query, limit = 20 } = options;
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid pitfall query limit");
    const match = fts_query?.trim() ? literalFtsQuery(fts_query) : undefined;
    if (match === "" || limit === 0) return [];
    const filters: string[] = [];
    const args: SQLInputValue[] = [];
    if (!options.include_inactive) filters.push("json_extract(p.json, '$.status') = 'active'");
    for (const [field, value] of Object.entries({ route, control_type, failure_signature, applicable_build: build })) {
      if (value === undefined) continue;
      filters.push(`json_extract(p.json, '$.${field}') = ?`);
      args.push(value);
    }
    if (match !== undefined) {
      filters.push("pitfalls_fts MATCH ?");
      args.push(match);
    }
    const joinFts = match === undefined ? "" : "JOIN pitfalls_fts ON pitfalls_fts.pitfall_id = p.id";
    const where = filters.length ? `WHERE ${filters.join(" AND ")}` : "";
    const rank = match === undefined ? "" : "bm25(pitfalls_fts),";
    const select = () => this.allJson<PitfallContract>(`
      SELECT p.json FROM pitfalls AS p ${joinFts} ${where}
      ORDER BY ${rank} coalesce(json_extract(p.json, '$.hit_count'), 0) DESC, p.id LIMIT ?
    `, ...args, limit);
    if (!options.increment_hits) return select();
    return this.transaction(() => select().map((pitfall) => {
      const hit = { ...pitfall, hit_count: (pitfall.hit_count ?? 0) + 1 };
      this.storePitfall(hit);
      return hit;
    }));
  }

  retirePitfall(pitfallId: string, reason: string, supersededBy?: string): void {
    this.transaction(() => {
      const pitfall = this.getJson<PitfallContract>("SELECT json FROM pitfalls WHERE id = ?", pitfallId);
      if (!pitfall) throw new Error(`Unknown pitfall: ${pitfallId}`);
      const retired: PitfallContract = { ...pitfall, status: "retired", retired_reason: reason };
      if (supersededBy !== undefined) retired.superseded_by = supersededBy;
      validateForStorage("pitfall", retired);
      this.storePitfall(retired);
    });
  }

  importPrdDocument(options: ImportPrdOptions): PrdDocumentSummary & { deduplicated: boolean } {
    const { moduleId } = options;
    const source = parsePrdSource(options);
    const result = this.transaction(() => {
      const existing = this.db.prepare("SELECT prd_id FROM prd_docs WHERE module_id = ? AND sha256 = ?")
        .get(moduleId, source.sha256);
      const last = existing ? undefined : this.db.prepare("SELECT prd_id FROM prd_docs ORDER BY rowid DESC LIMIT 1").get();
      const next = last ? Number(String(last.prd_id).slice(4)) + 1 : 1;
      const id = existing ? String(existing.prd_id) : `PRD-${String(next).padStart(6, "0")}`;
      this.resolvePrdFilePath(moduleId, id);
      const relPath = `prd/${moduleId}/${id}.md`;
      if (!existing) {
        this.db.prepare(`INSERT INTO prd_docs (${prdDocColumns}, meta_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}')`).run(
          id, moduleId, source.title, source.source_format, source.source_name, source.sha256, source.sections.length,
          source.markdown.length, relPath, new Date().toISOString()
        );
        const insert = this.db.prepare(`INSERT INTO prd_sections (prd_id, ${outlineColumns}, content)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const index = this.db.prepare("INSERT INTO prd_sections_fts (prd_id, module_id, section_id, heading, content) VALUES (?, ?, ?, ?, ?)");
        for (const s of source.sections) {
          insert.run(id, s.section_id, s.ordinal, s.heading, s.level, s.line_start, s.line_end, s.char_count, s.content);
          index.run(id, moduleId, s.section_id, tokenizeChinese(s.heading), tokenizeChinese(s.content));
        }
        this.queueArtifactText(relPath, source.markdown);
      }
      return { id, relPath, deduplicated: Boolean(existing) };
    });
    this.flushArtifacts(result.relPath);
    return { ...this.prdSummary(result.id), deduplicated: result.deduplicated };
  }

  private prdOutline(prdId: string): PrdSectionOutline[] {
    return this.db.prepare(`SELECT ${outlineColumns} FROM prd_sections WHERE prd_id = ? ORDER BY ordinal`)
      .all(prdId) as unknown as PrdSectionOutline[];
  }

  private prdSummary(id: string): PrdDocumentSummary {
    const row = this.db.prepare(`SELECT ${prdDocColumns} FROM prd_docs WHERE prd_id = ?`).get(id);
    if (!row) throw new ContractError("PRD document not found");
    return { ...row as unknown as Omit<PrdDocumentSummary, "outline">, outline: this.prdOutline(id) };
  }

  listPrdDocuments(moduleId?: string): PrdDocumentSummary[] {
    const filter = moduleId === undefined ? [] : [validatePrdModuleId(moduleId)];
    const rows = this.db.prepare(`SELECT ${prdDocColumns} FROM prd_docs ${filter.length ? "WHERE module_id = ?" : ""} ORDER BY rowid`)
      .all(...filter) as unknown as Array<Omit<PrdDocumentSummary, "outline">>;
    return rows.map(row => ({ ...row, outline: this.prdOutline(row.prd_id) }));
  }

  readPrdDocument({ prdId, section, maxChars = 4000 }: ReadPrdOptions): PrdReadResult {
    if (!Number.isSafeInteger(maxChars) || maxChars < 100 || maxChars > 50000) {
      throw new ContractError("PRD maxChars must be an integer from 100 to 50000");
    }
    const doc = this.prdSummary(validateWorkspaceId(prdId, "PRD ID"));
    this.resolvePrdFilePath(doc.module_id, prdId);
    let selected: PrdSectionOutline | undefined;
    if (section !== undefined) {
      const key = section.trim().toLowerCase();
      selected = doc.outline.find(s => s.section_id.toLowerCase() === key) ??
        (key ? doc.outline.find(s => s.heading.toLowerCase().includes(key)) : undefined);
      if (!selected) throw new ContractError(`Unknown PRD section. Available: ${doc.outline.map(s => s.section_id).join(", ")}`);
    }
    const read = this.db.prepare("SELECT substr(content, 1, ?) AS part FROM prd_sections WHERE prd_id = ? AND section_id = ?");
    let excerpt = "";
    for (const entry of selected ? [selected] : doc.outline) {
      if (!selected && entry.ordinal > 1) excerpt += "\n";
      const remaining = maxChars - excerpt.length;
      if (remaining <= 0) break;
      const row = read.get(remaining, prdId, entry.section_id)!;
      excerpt += String(row.part).slice(0, remaining);
      if (excerpt.length === maxChars) break;
    }
    return { ...PRD_REFERENCE, ...doc, ...(selected && { section: selected }), excerpt,
      truncated: excerpt.length < (selected?.char_count ?? doc.total_chars) };
  }

  searchPrdSections({ query, moduleId, limit = 10 }: SearchPrdOptions): PrdSearchResult {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new ContractError("PRD limit must be an integer from 1 to 50");
    if (typeof query !== "string" || !query.trim()) throw new ContractError("A PRD search query is required");
    const match = literalFtsQuery(query);
    const module = moduleId === undefined ? [] : [validatePrdModuleId(moduleId)];
    const hits = match ? this.db.prepare(`
      SELECT d.prd_id, d.module_id, d.title, s.section_id, s.heading, s.line_start, s.line_end,
        substr(s.content, max(1, instr(lower(s.content), lower(?)) - 60), 240) AS excerpt
      FROM prd_sections_fts f JOIN prd_docs d ON d.prd_id = f.prd_id
        JOIN prd_sections s ON s.prd_id = f.prd_id AND s.section_id = f.section_id
      WHERE prd_sections_fts MATCH ? ${module.length ? "AND d.module_id = ?" : ""}
      ORDER BY bm25(prd_sections_fts), d.prd_id, s.ordinal LIMIT ?`)
      .all(query.trim().split(/\s+/u)[0]!, match, ...module, limit) as unknown as PrdSearchHit[] : [];
    return { ...PRD_REFERENCE, query, count: hits.length, hits: hits.map(hit => ({ ...hit, excerpt: hit.excerpt.slice(0, 240) })) };
  }

  refreshWorkspaceSummary(): void {
    this.transaction(() => {
      const unreconciled = this.listUnreconciledWriteIntents();
      const lines = [
        "# Green Proof workspace", "",
        `- Sealed scenarios: ${this.listSealedScenarios().length}`,
        `- Control maps: ${this.listControlMaps().length}`,
        `- Runs: ${this.listRuns().length}`,
        `- Repair proposals: ${this.listRepairProposals().length}`,
        `- Bugs: ${this.listBugs().length}`,
        `- Testability debt entries: ${this.listTestabilityDebt().length}`, "",
        "## Unreconciled write intents", "",
        ...(unreconciled.length ? [
          "**Reconciliation required before relying on these runs.**", "",
          ...unreconciled.map((intent) =>
            `- **${intent.status}** in run ${JSON.stringify(intent.run_id)} (intent ${JSON.stringify(intent.intent_id)})`)
        ] : ["None."]), ""
      ];
      atomicWriteText(this.managedPath("workspace-summary.md"), lines.join("\n"));
    });
  }

  close(): void {
    this.db.close();
  }
}
