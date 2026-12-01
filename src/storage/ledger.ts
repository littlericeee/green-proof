import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { assertPathSegment, atomicWriteText, jsonArtifact, managedPath, resolveWorkspace } from "./workspace-fs.js";
export { atomicWriteFile, atomicWriteText, atomicWriteJson } from "./workspace-fs.js";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  canonicalJson,
  computeControlMapDigest,
  computeRunPlanDigest,
  computeScenarioDigest,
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
  ContractError, PolicyError, PRD_REFERENCE, unresolvedIntentStatuses, type ImportPrdOptions, type PrdDocumentSummary, type PrdReadResult,
  type PrdSearchHit, type PrdSearchResult, type PrdSectionOutline, type ReadPrdOptions, type SearchPrdOptions
} from "../types.js";
import { canPromoteRepairProposal, evaluateRunVerdict, validateAndApplyLocatorRepair, verifyRepairEvidence } from "../policy/verifier.js";
import { parsePrdSource, validatePrdModuleId } from "../prd/store.js";
import { validateWorkspaceId } from "./identifiers.js";
import { seedResourcePaths } from "../runner/recipes.js";

const directories = ["specs", "maps", "plans", "runs", "bugs", "repairs", "reports", "testability", "auth", "prd"] as const;
export function reservedWorkspaceRoot(name: string) {
  const root = name.toLowerCase();
  return root.startsWith("state.sqlite") || root === "workspace-summary.md" || root === "explore" || directories.some(dir => dir === root);
}
const mapRegistration = Symbol("map registration only");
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


function validateForStorage(kind: ContractKind, contract: unknown): void {
  const result = validateContract(kind, contract);
  if (!result.valid) throw new ContractError(result.errors.join("\n"));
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
  return unresolvedIntentStatuses.includes(intent.status);
}

function mergeIntent(previous: WriteIntentRecord | undefined, next: WriteIntentRecord): WriteIntentRecord {
  if (!previous) return next;
  if (previous.step_id !== next.step_id || (previous.record_key != null && next.record_key != null && previous.record_key !== next.record_key)
      || previous.run_marker !== next.run_marker
      || previous.created_at !== next.created_at) {
    throw new Error(`Write intent identity changed: ${next.intent_id}`);
  }
  if (previous.record_key != null && next.record_key == null) next = { ...next, record_key: previous.record_key };
  if (previous.cleanup_status === "cleaned") return previous;
  if (previous.status === next.status) {
    const previousTime = Date.parse(previous.updated_at ?? previous.created_at);
    const nextTime = Date.parse(next.updated_at ?? next.created_at);
    return nextTime >= previousTime ? next : previous;
  }
  if (previous.status === "pending" || (previous.status === "submit_outcome_unknown" && next.status.startsWith("reconciled_"))) return next;
  if (previous.status === "committed_pending_cleanup" && ((next.status === "committed" && next.cleanup_status === "cleaned") ||
      ["submit_outcome_unknown", "reconciled_absent", "reconciled_cleaned", "reconciled_exists_pending_cleanup"].includes(next.status))) return next;
  if (["reconciled_exists", "reconciled_exists_pending_cleanup", "committed"].includes(previous.status) &&
      ["reconciled_cleaned", "reconciled_exists_pending_cleanup", "committed_pending_cleanup"].includes(next.status)) return next;
  return previous;
}

type RunAuthMeta = { authMode: "none" | "account_alias" | "external_storage_state"; authAlias?: string; fingerprint?: string };

function liveOwner(row: Record<string, unknown>) {
  if (row.host !== hostname()) return Date.now() - Date.parse(String(row.heartbeat_at)) < 120_000;
  try { process.kill(Number(row.pid), 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export class WorkspaceLedger {
  readonly workspacePath: string;
  private readonly db: DatabaseSync;
  private readonly owner = randomUUID();

  static registerControlMap(workspacePath: string, map: ControlMapContract): void {
    const ledger = new WorkspaceLedger(workspacePath, mapRegistration);
    try { ledger.saveControlMap(map); }
    finally { ledger.close(); }
  }

  constructor(workspacePath: string, purpose?: typeof mapRegistration) {
    this.workspacePath = resolveWorkspace(workspacePath);
    mkdirSync(this.workspacePath, { recursive: true });
    for (const directory of purpose === mapRegistration ? ["maps"] : directories) mkdirSync(this.managedPath(directory), { recursive: true });
    for (const file of ["state.sqlite-wal", "state.sqlite-shm", "state.sqlite-journal"]) this.managedPath(file);
    this.db = new DatabaseSync(this.managedPath("state.sqlite"));
    try {
      this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      if (purpose === mapRegistration) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS control_maps (
          id TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY(id, version));
          CREATE TABLE IF NOT EXISTS pending_artifacts (path TEXT PRIMARY KEY, content TEXT NOT NULL)`);
        return;
      }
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
        CREATE TABLE IF NOT EXISTS active_runs (
          run_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, target_origin TEXT NOT NULL, run_marker TEXT NOT NULL,
          pid INTEGER NOT NULL, host TEXT NOT NULL, owner TEXT NOT NULL, started_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL,
          activity TEXT NOT NULL, write_capable INTEGER NOT NULL
        );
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
        for (const name of ["auth_mode", "auth_alias", "auth_fingerprint", "effective_run_marker"]) {
          if (!columns.includes(name)) this.db.exec(`ALTER TABLE plan_snapshots ADD COLUMN ${name} TEXT`);
        }
        if (!columns.includes("cleanup_required")) {
          this.db.exec("ALTER TABLE plan_snapshots ADD COLUMN cleanup_required INTEGER");
          this.migrateCleanupObligations();
        }
      });
      this.flushArtifacts();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private migrateCleanupObligations(): void {
    for (const run of this.listRuns()) {
      const snapshot = this.getRunSnapshot(run);
      if (!snapshot) continue;
      const sealed = this.getVerifiedSealedScenario(run.scenario_id, run.scenario_version);
      const required = sealed?.cleanup.required ?? run.cleanup_result.required;
      this.db.prepare("UPDATE plan_snapshots SET cleanup_required = ? WHERE run_id = ?").run(Number(required), run.run_id);
      const intents = this.getWriteIntents(run.run_id);
      for (const intent of intents) {
        intent.run_marker = snapshot.plan.run_marker;
        // Older writers used the marker as a placeholder even for server-assigned keys.
        if (intent.record_key === intent.run_marker) {
          delete intent.record_key;
          if (intent.status === "reconciled_absent") {
            intent.status = "submit_outcome_unknown";
            intent.reconciliation_note = "Legacy absence used a marker as a business key";
          }
        }
        if (required && intent.cleanup_status !== "cleaned" && !(run.cleanup_result.executed && run.cleanup_result.status === "PASS")) {
          if (intent.status === "committed") intent.status = "committed_pending_cleanup";
          if (intent.status === "reconciled_exists") intent.status = "reconciled_exists_pending_cleanup";
        }
        this.db.prepare("UPDATE write_intents SET status = ?, json = ? WHERE run_id = ? AND intent_id = ?")
          .run(intent.status, JSON.stringify(intent), run.run_id, intent.intent_id);
      }
      if (intents.length) {
        if (run.overall_verdict === "PASS" && intents.some(isUnreconciled)) {
          run.overall_verdict = "BLOCKED";
          run.release_gate_eligible = false;
        }
        this.storeRun({ ...run, write_intents: intents });
      }
    }
  }

  private managedPath(...segments: string[]): string {
    return managedPath(this.workspacePath, ...segments);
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
    const row = this.db.prepare("SELECT * FROM plan_snapshots WHERE run_id = ? AND plan_id = ? AND digest = ?")
      .get(run.run_id, run.plan_id, run.plan_sha256);
    if (!row) return undefined;
    return { plan: JSON.parse(row.json as string) as RunPlanContract, authMode: row.auth_mode, authAlias: row.auth_alias,
      fingerprint: row.auth_fingerprint, effectiveMarker: row.effective_run_marker as string | null,
      cleanupRequired: row.cleanup_required == null ? undefined : !!row.cleanup_required };
  }

  bindLegacyExternalAuth(run: RunRecordContract, fingerprint: string) {
    const changed = this.db.prepare(`UPDATE plan_snapshots SET auth_fingerprint = ?
      WHERE run_id = ? AND digest = ? AND auth_mode = 'external_storage_state' AND auth_fingerprint IS NULL`)
      .run(fingerprint, run.run_id, run.plan_sha256);
    if (!changed.changes && this.getRunSnapshot(run)?.fingerprint !== fingerprint) {
      throw new PolicyError("Reconciliation requires the original target-origin session identity");
    }
  }

  workspaceFile(file: string): string {
    const subpath = relative(this.workspacePath, resolve(file));
    if (!subpath || isAbsolute(subpath) || subpath === ".." || subpath.startsWith(".." + sep)) {
      throw new PolicyError("Output must be inside the external workspace");
    }
    return this.managedPath(...subpath.split(sep));
  }

  evidenceDirectory(run: RunRecordContract): string | undefined {
    const plan = this.getPlanSnapshot(run);
    if (plan && computeRunPlanDigest(plan) === run.plan_sha256) {
      assertPathSegment(run.run_id);
      return this.workspaceFile(resolve(this.workspacePath, plan.evidence_dir, run.run_id));
    }
  }

  private acquireOwnership(runId: string, plan: RunPlanContract, marker: string, activity: "execute" | "reconcile") {
    const origin = new URL(plan.target.base_url).origin;
    const writeCapable = Number(activity === "reconcile" || plan.authorization.scope_mode !== "readonly_session");
    const resources = (p: RunPlanContract, m: string) => {
      const scenario = this.getVerifiedSealedScenario(p.scenario_ref.scenario_id, p.scenario_ref.version);
      if (!scenario || scenario.sealed?.scenario_sha256 !== p.scenario_ref.scenario_sha256) throw new PolicyError("Missing sealed resource ownership scenario");
      return seedResourcePaths(p, m, scenario);
    };
    const paths = resources(plan, marker);
    const locks = this.db.prepare(`SELECT * FROM active_runs WHERE run_id = ?
      OR (? = 1 AND write_capable = 1 AND target_origin = ?)`).all(runId, writeCapable, origin);
    for (const lock of locks) {
      if (liveOwner(lock)) {
        if (lock.run_id === runId || lock.run_marker === marker) throw new PolicyError("Active run already owns this run or target marker");
        if (paths.size) {
          const run = this.getRunRecord(String(lock.run_id));
          const other = run && this.getPlanSnapshot(run);
          if (!other || [...resources(other, String(lock.run_marker))].some(key => paths.has(key))) {
            throw new PolicyError("Active run already owns this target resource");
          }
        }
        continue;
      }
      this.db.prepare("DELETE FROM active_runs WHERE run_id = ?").run(lock.run_id!);
    }
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO active_runs
      (run_id, plan_id, target_origin, run_marker, pid, host, owner, started_at, heartbeat_at, activity, write_capable)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(runId, plan.plan_id, origin, marker, process.pid, hostname(), this.owner, now, now, activity, writeCapable);
  }

  beginReconciliation(runId: string, plan: RunPlanContract, marker: string): void {
    this.transaction(() => this.acquireOwnership(runId, plan, marker, "reconcile"));
  }

  heartbeat(runId: string): void {
    this.db.prepare("UPDATE active_runs SET heartbeat_at = ? WHERE run_id = ? AND owner = ?")
      .run(new Date().toISOString(), runId, this.owner);
  }

  releaseRun(runId: string): void {
    this.db.prepare("DELETE FROM active_runs WHERE run_id = ? AND owner = ?").run(runId, this.owner);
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
    if (authMeta.authMode !== "none" && !authMeta.fingerprint) throw new PolicyError("Missing target-origin session identity");
    validateForStorage("run-record", record);
    validateForStorage("run-plan", plan);
    if (record.phase !== "executing" || record.release_gate_eligible || record.overall_verdict !== "INCOMPLETE" ||
        record.scenario_id !== plan.scenario_ref.scenario_id || record.scenario_version !== plan.scenario_ref.version ||
        record.scenario_sha256 !== plan.scenario_ref.scenario_sha256 || record.map_id !== plan.map_ref.map_id ||
        record.map_version !== plan.map_ref.version || record.map_sha256 !== plan.map_ref.map_sha256) {
      throw new PolicyError("Initial run record disagrees with the admitted plan");
    }
    const evidence = this.transaction(() => {
      const directory = this.newEvidencePath(plan.evidence_dir, record.run_id);
      const target = new URL(plan.target.base_url);
      const sandbox = plan.mode === "sandbox" && plan.authorization.scope_mode === "sandbox_fixed" &&
        /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(plan.target.base_url) &&
        ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
      const stored = this.getRunPlan(plan.plan_id);
      if (!plan.authorization.approved || record.plan_id !== plan.plan_id || record.plan_sha256 !== computeRunPlanDigest(plan) ||
          ((!sandbox || stored) && (!stored?.authorization.approved || canonicalJson(stored) !== canonicalJson(plan)))) {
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
      const scenario = this.getVerifiedSealedScenario(plan.scenario_ref.scenario_id, plan.scenario_ref.version);
      if (!scenario?.sealed || scenario.sealed.scenario_sha256 !== plan.scenario_ref.scenario_sha256) throw new PolicyError("Missing sealed scenario");
      if (record.cleanup_result.required !== scenario.cleanup.required || record.coverage_mode !== scenario.coverage_mode) {
        throw new PolicyError("Initial run record disagrees with sealed scenario policy");
      }
      const marker = plan.authorization.scope_mode === "sandbox_fixed" ? plan.run_marker.slice(0, 27) + "-" + randomUUID() : plan.run_marker;
      for (const intent of this.listUnreconciledWriteIntents()) {
        const lock = this.db.prepare("SELECT * FROM active_runs WHERE run_id = ?").get(intent.run_id);
        if (!lock || lock.activity !== "execute" || !liveOwner(lock) || intent.status === "submit_outcome_unknown" || intent.status === "reconciled_exists_pending_cleanup" ||
            intent.cleanup_status === "failed") throw new PolicyError("Unreconciled write intents block new runs");
      }
      this.acquireOwnership(record.run_id, plan, marker, "execute");
      record.run_marker = marker;
      this.db.prepare(`INSERT INTO plan_snapshots
        (run_id, plan_id, digest, json, auth_mode, auth_alias, auth_fingerprint, effective_run_marker, cleanup_required)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(record.run_id, plan.plan_id, record.plan_sha256, JSON.stringify(plan), authMeta.authMode,
          authMeta.authMode === "account_alias" ? authMeta.authAlias ?? plan.account_alias : null,
          authMeta.fingerprint ?? null, marker, Number(scenario.cleanup.required));
      this.storeRun(record);
      mkdirSync(dirname(directory), { recursive: true });
      if (realpathSync(dirname(directory)) !== dirname(directory)) throw new PolicyError("Evidence directory changed");
      mkdirSync(directory);
      return directory;
    });
    try {
      this.flushArtifacts(`runs/${record.run_id}/run.json`);
      this.refreshWorkspaceSummary();
    } catch (error) { this.releaseRun(record.run_id); throw error; }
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
    this.recordWriteIntents(runId, [intent]);
  }

  recordWriteIntents(runId: string, intents: WriteIntentRecord[]): void {
    this.managedPath("runs", runId, "run.json");
    this.transaction(() => {
      for (const intent of intents) this.upsertWriteIntent(runId, intent);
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
      SELECT run_id, json FROM write_intents WHERE status IN (?, ?, ?, ?)
      ORDER BY run_id, rowid
    `).all(...unresolvedIntentStatuses);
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
      this.checkScenarioEvidence(next);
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

  private checkScenarioEvidence(run: RunRecordContract, repairEvidence = false): void {
    const scenario = this.getVerifiedSealedScenario(run.scenario_id, run.scenario_version);
    if (!scenario?.sealed || scenario.sealed.scenario_sha256 !== run.scenario_sha256 ||
        scenario.coverage_mode !== run.coverage_mode || scenario.cleanup.required !== run.cleanup_result.required) {
      throw new PolicyError("Run evidence disagrees with the sealed scenario");
    }
    if (run.overall_verdict !== "PASS" && !repairEvidence) return;
    const verdict = evaluateRunVerdict({ scenario, steps: run.steps, assertions: run.assertions,
      cleanupResult: run.cleanup_result, writeIntents: run.write_intents, sameFlowVars: run.same_flow_vars,
      unauthorizedWritesDetected: run.tamper_checks.unauthorized_writes_detected });
    if (verdict.overall_verdict !== run.overall_verdict ||
        (repairEvidence && verdict.triage.category !== run.triage.category)) {
      throw new PolicyError("Run verdict disagrees with sealed scenario evidence");
    }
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
      const positive = this.getRunRecord(ids[0]!);
      const negative = this.getRunRecord(ids[1]!);
      const verification = verifyRepairEvidence(proposal, map, positive, negative);
      for (const run of [positive!, negative!]) {
        if (!validateContract("run-record", run).valid) throw new PolicyError("Invalid repair evidence record");
        this.checkScenarioEvidence(run, true);
      }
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
