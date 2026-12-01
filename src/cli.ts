#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { ExploreAction, ExploreOptions, ExploreReadPolicy } from "./types.js";
import {
  captureInteractiveAuthLogin, deleteAuthProfile, importAuthProfile, listAuthProfiles,
  browserStorageState, checkRunAuth, loadAuthProfileState, readExternalStorageState
} from "./auth/store.js";
import {
  computeControlMapDigest,
  computeRunPlanDigest,
  resolveContractsDir,
  sealScenario,
  validateContract,
  type ContractKind
} from "./contracts/validator.js";
import { installHooks, resolveHookEntryScript, type HookHost, type HookScope } from "./hooks/lifecycle.js";
import { generateReportBundle } from "./report/generator.js";
import { findForbiddenKey } from "./policy/verifier.js";
import { installOriginGuard } from "./runner/origin-guard.js";
import { scanDirectoryForSanitization } from "./sanitize/scanner.js";
import { runGitDiffSelect } from "./select/diff-selector.js";
import { atomicWriteJson, atomicWriteText, reservedWorkspaceRoot, WorkspaceLedger } from "./storage/ledger.js";
import { resolveWorkspace } from "./storage/workspace-fs.js";
import {
  ContractError,
  EXIT_CODES,
  PolicyError,
  type ControlMapContract,
  type ImpactMapConfig,
  type PitfallContract,
  type RepairProposalContract,
  type RunPlanContract,
  type ScenarioContract
} from "./types.js";

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
}

function reqFlag(flags: Record<string, string | boolean>, name: string): string {
  const val = flags[name];
  if (typeof val !== "string" || !val.trim()) {
    throw new CliError(`Missing required option --${name}`, EXIT_CODES.INVALID_ARGS);
  }
  return val;
}

type Flags = Record<string, string | boolean>;

function optionalFlag(flags: Flags, name: string): string | undefined {
  return flags[name] === undefined ? undefined : reqFlag(flags, name);
}

function numericFlag(flags: Flags, name: string): number | undefined {
  const value = optionalFlag(flags, name);
  return value === undefined ? undefined : Number(value);
}

function switchFlag(flags: Flags, name: string): boolean {
  if (flags[name] === undefined) return false;
  if (flags[name] !== true) throw new CliError(`--${name} takes no value`, EXIT_CODES.INVALID_ARGS);
  return true;
}

function checkAuthFlags(flags: Flags, accountAllowed: boolean): void {
  const choices = ["auth-alias", "storage-state", "use-account-auth"].filter(name => flags[name] !== undefined);
  if (choices.length > 1) throw new CliError("Choose only one authentication option", EXIT_CODES.INVALID_ARGS);
  if (flags["use-account-auth"] !== undefined && (!accountAllowed || flags["use-account-auth"] !== true)) {
    throw new CliError("--use-account-auth is a run exec/reconcile switch", EXIT_CODES.INVALID_ARGS);
  }
}

function loadSelectedState(alias: string | undefined, path: string | undefined, ledger?: WorkspaceLedger) {
  if (alias !== undefined && ledger) return loadAuthProfileState(ledger, alias).state;
  if (path !== undefined) return readExternalStorageState(path).state;
}

function readJsonFile<T>(filePath: string): T {
  const json = fs.readFileSync(filePath, "utf8");
  try { return JSON.parse(json) as T; }
  catch { throw new ContractError(`Invalid JSON in ${filePath}`); }
}

function writeOutput(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly details?: unknown
  ) {
    super(message);
  }
}

async function cmdDoctor(out: typeof writeOutput): Promise<number> {
  const nodeVersion = process.version;
  const [major, minor] = process.versions.node.split(".").map(Number);
  const nodeSupported = major! > 22 || (major === 22 && minor! >= 13);
  let fts5Ok = false;
  try {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x);");
    db.close();
    fts5Ok = true;
  } catch {
    fts5Ok = false;
  }

  let chromiumExecutable = "";
  let chromiumInstalled = false;
  try {
    const { chromium } = await import("@playwright/test");
    chromiumExecutable = chromium.executablePath();
    chromiumInstalled = Boolean(chromiumExecutable && fs.existsSync(chromiumExecutable));
  } catch {
    chromiumInstalled = false;
  }

  const contractsDir = resolveContractsDir();
  const payload = {
    ok: nodeSupported && fts5Ok && chromiumInstalled,
    node_supported: nodeSupported,
    node_version: nodeVersion,
    node_sqlite_fts5: fts5Ok,
    playwright_chromium_installed: chromiumInstalled,
    playwright_chromium_path: chromiumInstalled ? chromiumExecutable : null,
    contracts_dir: contractsDir
  };
  out(payload);
  return payload.ok ? EXIT_CODES.SUCCESS : EXIT_CODES.CAPABILITY_MISSING;
}

async function main(args: string[], out: typeof writeOutput): Promise<number> {
  const cmd = args[0];
  type Command = { summary: string; subcommands?: string[]; options: string[] | Record<string, string[]> };
  const { commands } = readJsonFile<{commands: Record<string, Command>}>(path.join(resolveContractsDir(), "cli.json"));
  const command = cmd && Object.hasOwn(commands, cmd) ? commands[cmd] : undefined;
  const sub = command?.subcommands?.includes(args[1] ?? "") ? args[1] : undefined;
  const options = Array.isArray(command?.options) ? command.options : sub ? command?.options[sub] ?? [] : [];
  for (const flag of args.filter(arg => arg.startsWith("--") && arg !== "--help")) {
    if (!options.includes(flag.slice(2))) throw new CliError(`Unknown option ${flag}`, EXIT_CODES.INVALID_ARGS);
  }
  if (command && args.some(arg => arg === "--help" || arg === "-h")) {
    out({ command: [cmd, sub].filter(Boolean).join(" "), summary: command.summary,
      ...(command.subcommands && !sub ? { subcommands: command.subcommands } : { options: options.map(name => "--" + name) }) });
    return EXIT_CODES.SUCCESS;
  }
  if (!cmd || cmd === "--help" || cmd === "-h") {
    out({
      name: "green-proof",
      version: "0.4.0",
      commands: [
        "doctor",
        "explore open|snapshot|act|som|export|status|list|close",
        "init <workspace>",
        "validate --kind <kind> <file>",
        "spec seal|verify-seal|list",
        "spec export --workspace <ws> --scenario-id <id> --map-id <id> [--plan-id <PLAN-ID>] [--scenario-version <n>] [--map-version <n>] [--base-url <url>] [--storage-state <path>] [--strict-deterministic] --out <file.spec.ts>",
        "map register|list",
        "map discover --url <url> [--workspace <ws>] [--auth-alias <alias> | --storage-state <path>] [--map-id <id>] [--version <n>] [--build-id <id>] [--max-pages <n>] [--max-controls <n>] [--out <file>] [--register] [--headed]",
        "plan create|approve|show",
        "auth login|import|list|delete",
        "prd import|list|read|search",
        "som capture",
        "run exec|reconcile|show",
        "repair propose|verify|approve|promote|list",
        "pitfall add|query|retire",
        "select",
        "report generate",
        "eval run",
        "hook <event>",
        "install-hooks",
        "sanitize-check <dir>"
      ]
    });
    return EXIT_CODES.SUCCESS;
  }

  if (cmd === "doctor") return cmdDoctor(out);

  if (cmd === "explore") {
    if (!sub) throw new CliError("Unknown explore subcommand", 2);
    const { flags, positional } = parseFlags(args.slice(2));
    if (positional.length || args.filter(arg => arg.startsWith("--")).length !== Object.keys(flags).length)
      throw new CliError("Unexpected or duplicate explore argument", 2);
    const ws = reqFlag(flags, "workspace");
    const { listSessions, openSession, sessionCommand } = await import("./explore/daemon.js");
    if (sub === "list") { out({ sessions: listSessions(ws) }); return 0; }
    if (sub === "open") {
      checkAuthFlags(flags, false);
      const file = optionalFlag(flags, "read-policy");
      let policy: ExploreReadPolicy | undefined;
      if (file) {
        try { policy = JSON.parse(fs.readFileSync(file, "utf8")); }
        catch { throw new ContractError("INVALID_READ_POLICY"); }
        if (!validateContract("explore-read-policy", policy).valid) throw new ContractError("INVALID_READ_POLICY");
      }
      const storage = optionalFlag(flags, "storage-state");
      const result = await openSession(ws, optionalFlag(flags, "session-id") ?? randomUUID(), numericFlag(flags, "idle-ttl-ms") ?? 600000, {
        url: reqFlag(flags, "url"), headed: switchFlag(flags, "headed"), strictSameOrigin: switchFlag(flags, "strict-same-origin"),
        strictRedaction: switchFlag(flags, "strict-redaction"), authAlias: optionalFlag(flags, "auth-alias"),
        storageState: storage && path.resolve(storage), policy
      });
      out(result.data); return result.code;
    }
    const id = reqFlag(flags, "session");
    const opts: ExploreOptions = {};
    if (sub === "act") {
      opts.action = reqFlag(flags, "action") as ExploreAction;
      opts.ref = optionalFlag(flags, "ref");
      opts.mark_id = numericFlag(flags, "mark-id");
      if (flags.value !== undefined && typeof flags.value !== "string") throw new CliError("Missing --value", 2);
      opts.value = flags.value as string | undefined;
      opts.wait_ms = numericFlag(flags, "wait-ms");
    }
    if (sub === "som" || sub === "snapshot") opts.scope = optionalFlag(flags, "scope");
    if (sub === "snapshot") {
      opts.depth = numericFlag(flags, "depth"); opts.max_controls = numericFlag(flags, "max-controls");
      opts.max_chars = numericFlag(flags, "max-chars"); opts.cursor = optionalFlag(flags, "cursor");
    }
    if (sub === "export") {
      opts.map_id = optionalFlag(flags, "map-id"); opts.version = numericFlag(flags, "version");
      opts.build_id = optionalFlag(flags, "build-id"); opts.register = switchFlag(flags, "register");
    }
    const revision = ["act", "som", "export"].includes(sub) ? Number(reqFlag(flags, "snapshot")) : null;
    const result = await sessionCommand(ws, id, sub as "act" | "som" | "export" | "snapshot" | "status" | "close", opts,
      revision, sub === "act" ? reqFlag(flags, "request-id") : undefined);
    out(result.data); return result.code;
  }

  if (cmd === "init") {
    const { positional } = parseFlags(args.slice(1));
    const ws = positional[0];
    if (!ws) throw new CliError("Usage: green-proof init <workspace>", EXIT_CODES.INVALID_ARGS);
    const ledger = new WorkspaceLedger(ws);
    ledger.refreshWorkspaceSummary();
    const resolved = ledger.workspacePath;
    ledger.close();
    out({ initialized: true, workspace: resolved });
    return EXIT_CODES.SUCCESS;
  }

  if (cmd === "validate") {
    const { positional, flags } = parseFlags(args.slice(1));
    const kind = reqFlag(flags, "kind") as ContractKind;
    const filePath = positional[0];
    if (!filePath) throw new CliError("Usage: green-proof validate --kind <kind> <file>", EXIT_CODES.INVALID_ARGS);
    const data = readJsonFile<unknown>(filePath);
    const res = validateContract(kind, data);
    out({ kind, file: filePath, ...res });
    return res.valid ? EXIT_CODES.SUCCESS : EXIT_CODES.CONTRACT_VALIDATION_FAILED;
  }

  if (cmd === "spec") {
    const sub = args[1];
    const { positional, flags } = parseFlags(args.slice(2));
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "export") {
        const outputPath = path.resolve(reqFlag(flags, "out"));
        if (!outputPath.endsWith(".spec.ts")) throw new CliError("--out must name a .spec.ts file", EXIT_CODES.INVALID_ARGS);
        const { exportSealedScenarioToPlaywright } = await import("./export/spec-exporter.js");
        const { spec, ...summary } = exportSealedScenarioToPlaywright({
          ledger, scenarioId: reqFlag(flags, "scenario-id"), mapId: reqFlag(flags, "map-id"), planId: optionalFlag(flags, "plan-id"),
          scenarioVersion: numericFlag(flags, "scenario-version"), mapVersion: numericFlag(flags, "map-version"),
          baseUrl: optionalFlag(flags, "base-url"), storageStatePath: optionalFlag(flags, "storage-state"),
          strictDeterministic: switchFlag(flags, "strict-deterministic")
        });
        atomicWriteText(outputPath, spec);
        out({ exported: true, output_path: outputPath, ...summary });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "seal") {
        const filePath = positional[0];
        if (!filePath) throw new CliError("Usage: green-proof spec seal --workspace <ws> <scenario.json>", EXIT_CODES.INVALID_ARGS);
        const draft = readJsonFile<ScenarioContract>(filePath);
        const validation = validateContract("scenario", draft);
        if (!validation.valid) throw new ContractError(validation.errors.join("\n"));
        const sealed = sealScenario(draft);
        ledger.saveSealedScenario(sealed);
        out({
          sealed: true,
          scenario_id: sealed.scenario_id,
          version: sealed.version,
          scenario_sha256: sealed.sealed!.scenario_sha256
        });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "verify-seal") {
        const filePath = positional[0];
        if (!filePath) throw new CliError("Usage: green-proof spec verify-seal --workspace <ws> <scenario.json>", EXIT_CODES.INVALID_ARGS);
        const candidate = readJsonFile<ScenarioContract>(filePath);
        const check = validateContract("scenario", candidate);
        const stored = ledger.getVerifiedSealedScenario(candidate.scenario_id, candidate.version);
        const matchesLedger = Boolean(
          stored?.sealed && candidate.sealed && stored.sealed.scenario_sha256 === candidate.sealed.scenario_sha256
        );
        const ok = check.valid && matchesLedger;
        out({ valid: ok, schema_errors: check.errors, matches_ledger: matchesLedger });
        return ok ? EXIT_CODES.SUCCESS : EXIT_CODES.POLICY_OR_TAMPER_BLOCKED;
      }
      if (sub === "list") {
        out({ scenarios: ledger.listSealedScenarios() });
        return EXIT_CODES.SUCCESS;
      }
      throw new CliError(`Unknown spec subcommand: ${sub ?? ""}`, EXIT_CODES.INVALID_ARGS);
    } finally {
      ledger.close();
    }
  }

  if (cmd === "map") {
    const sub = args[1];
    const { positional, flags } = parseFlags(args.slice(2));
    if (sub === "discover") {
      checkAuthFlags(flags, false);
      const register = switchFlag(flags, "register");
      const alias = optionalFlag(flags, "auth-alias");
      const workspace = register || alias ? reqFlag(flags, "workspace") : optionalFlag(flags, "workspace");
      const file = optionalFlag(flags, "out");
      const outputPath = file && path.resolve(file);
      const ledger = workspace ? new WorkspaceLedger(workspace) : undefined;
      try {
        const { discoverControlMap } = await import("./discover/mapper.js");
        const result = await discoverControlMap({
          url: reqFlag(flags, "url"), mapId: optionalFlag(flags, "map-id"), buildId: optionalFlag(flags, "build-id"),
          version: numericFlag(flags, "version"), maxPages: numericFlag(flags, "max-pages"), maxControls: numericFlag(flags, "max-controls"),
          storageState: loadSelectedState(alias, optionalFlag(flags, "storage-state"), ledger),
          headless: !switchFlag(flags, "headed")
        });
        const map = result.control_map;
        if (register) ledger!.saveControlMap(map);
        if (outputPath) atomicWriteJson(outputPath, map);
        out({ map_id: map.map_id, version: map.version, map_sha256: computeControlMapDigest(map),
          registered: register, ...(outputPath && { output_path: outputPath }), ...result });
        return EXIT_CODES.SUCCESS;
      } finally { ledger?.close(); }
    }
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "register") {
        const filePath = positional[0];
        if (!filePath) throw new CliError("Usage: green-proof map register --workspace <ws> <map.json>", EXIT_CODES.INVALID_ARGS);
        const map = readJsonFile<ControlMapContract>(filePath);
        ledger.saveControlMap(map);
        out({
          registered: true,
          map_id: map.map_id,
          version: map.version,
          map_sha256: computeControlMapDigest(map)
        });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "list") {
        out({ maps: ledger.listControlMaps() });
        return EXIT_CODES.SUCCESS;
      }
      throw new CliError(`Unknown map subcommand: ${sub ?? ""}`, EXIT_CODES.INVALID_ARGS);
    } finally {
      ledger.close();
    }
  }

  if (cmd === "plan") {
    const sub = args[1];
    const { positional, flags } = parseFlags(args.slice(2));
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "create") {
        const filePath = positional[0];
        if (!filePath) throw new CliError("Usage: green-proof plan create --workspace <ws> <plan.json>", EXIT_CODES.INVALID_ARGS);
        const raw = readJsonFile<RunPlanContract>(filePath);
        if (!raw?.authorization || typeof raw.authorization !== "object") throw new ContractError("Missing plan authorization");
        raw.authorization.approved = false;
        delete raw.authorization.approver;
        delete (raw.authorization as Record<string, unknown>).approved_by;
        delete raw.authorization.approved_at;
        const plan: RunPlanContract = { ...raw, plan_sha256: computeRunPlanDigest(raw) };
        ledger.saveRunPlan(plan);
        out({ created: true, plan_id: plan.plan_id, plan_sha256: plan.plan_sha256, approved: plan.authorization.approved });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "approve") {
        const planId = reqFlag(flags, "plan-id");
        const approver = reqFlag(flags, "approver");
        const plan = ledger.getRunPlan(planId);
        if (!plan) throw new CliError(`Plan not found: ${planId}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        if (flags["plan-sha256"] !== undefined && flags["plan-sha256"] !== plan.plan_sha256) {
          throw new PolicyError("Requested plan digest does not match the current plan");
        }
        const approved: RunPlanContract = {
          ...plan,
          authorization: {
            ...plan.authorization,
            approved: true,
            approver,
            approved_at: new Date().toISOString()
          }
        };
        ledger.saveRunPlan(approved, plan);
        out({ approved: true, plan_id: planId, plan_sha256: approved.plan_sha256, approver });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "show") {
        const planId = reqFlag(flags, "plan-id");
        const plan = ledger.getRunPlan(planId);
        if (!plan) throw new CliError(`Plan not found: ${planId}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        out(plan);
        return EXIT_CODES.SUCCESS;
      }
      throw new CliError(`Unknown plan subcommand: ${sub ?? ""}`, EXIT_CODES.INVALID_ARGS);
    } finally {
      ledger.close();
    }
  }

  if (cmd === "auth" || cmd === "prd") {
    const sub = args[1];
    const { positional, flags } = parseFlags(args.slice(2));
    const ledger = new WorkspaceLedger(reqFlag(flags, "workspace"));
    try {
      if (cmd === "auth") {
        if (sub === "list") out({ profiles: listAuthProfiles(ledger) });
        else if (sub === "delete") out(deleteAuthProfile(ledger, reqFlag(flags, "alias")));
        else if (sub === "import") {
          if (positional.length !== 1) throw new CliError("auth import requires one storageState file", EXIT_CODES.INVALID_ARGS);
          out(importAuthProfile(ledger, reqFlag(flags, "alias"), positional[0]!));
        } else if (sub === "login") {
          out(await captureInteractiveAuthLogin({ ledger, alias: reqFlag(flags, "alias"), url: reqFlag(flags, "url"),
            waitUrlPattern: optionalFlag(flags, "wait-url"), headless: flags.headless === true, timeoutMs: numericFlag(flags, "timeout-ms") }));
        } else throw new CliError("Expected auth login, import, list or delete", EXIT_CODES.INVALID_ARGS);
      } else if (sub === "import") {
        if (positional.length !== 1) throw new CliError("prd import requires one source file", EXIT_CODES.INVALID_ARGS);
        out(ledger.importPrdDocument({ moduleId: reqFlag(flags, "module"), filePath: positional[0]!, title: optionalFlag(flags, "title") }));
      } else if (sub === "list") {
        out({ docs: ledger.listPrdDocuments(optionalFlag(flags, "module")) });
      } else if (sub === "read") {
        out(ledger.readPrdDocument({ prdId: reqFlag(flags, "id"), section: optionalFlag(flags, "section"), maxChars: numericFlag(flags, "max-chars") }));
      } else if (sub === "search") {
        out(ledger.searchPrdSections({ query: reqFlag(flags, "query"), moduleId: optionalFlag(flags, "module"), limit: numericFlag(flags, "limit") }));
      } else throw new CliError("Expected prd import, list, read or search", EXIT_CODES.INVALID_ARGS);
      return EXIT_CODES.SUCCESS;
    } finally { ledger.close(); }
  }

  if (cmd === "som") {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub !== "capture") throw new CliError("Usage: green-proof som capture --url <url> --output <png>", EXIT_CODES.INVALID_ARGS);
    checkAuthFlags(flags, false);
    const url = URL.parse(reqFlag(flags, "url"));
    if (!url || !["http:", "https:"].includes(url.protocol)) throw new PolicyError("Capture URL must use HTTP or HTTPS");
    const output = reqFlag(flags, "output");
    const manifest = optionalFlag(flags, "manifest-out");
    const containerSelector = typeof flags["container"] === "string" ? flags["container"] : undefined;
    const alias = optionalFlag(flags, "auth-alias");
    const workspace = resolveWorkspace(reqFlag(flags, "workspace"));
    for (const [file, ext] of [[output, ".png"], [manifest, ".json"]] as const) {
      if (file === undefined) continue;
      const root = path.relative(workspace, path.resolve(file)).split(path.sep)[0]!;
      if (reservedWorkspaceRoot(root) || path.extname(file).toLowerCase() !== ext) {
        throw new PolicyError("Capture requires an unmanaged workspace output with extension " + ext);
      }
    }
    const ledger = new WorkspaceLedger(workspace);
    let storageState;
    const capturePath = (file: string) => {
      const safe = ledger.workspaceFile(file);
      for (let dir = path.dirname(safe); dir !== path.dirname(dir); dir = path.dirname(dir)) {
        const git = path.join(dir, ".git");
        if (fs.statSync(git, { throwIfNoEntry: false })?.isFile() || fs.existsSync(path.join(git, "HEAD"))) {
          throw new PolicyError("Capture output must be outside Git repositories");
        }
      }
      return safe;
    };
    try {
      const image = capturePath(output);
      if (manifest) {
        const json = capturePath(manifest);
        const a = fs.statSync(image, { throwIfNoEntry: false }), b = fs.statSync(json, { throwIfNoEntry: false });
        if (image === json || (a && b && a.dev === b.dev && a.ino === b.ino)) throw new PolicyError("Capture outputs must be distinct");
      }
      storageState = browserStorageState(loadSelectedState(alias, optionalFlag(flags, "storage-state"), ledger));
    } finally { ledger.close(); }
    const { chromium } = await import("@playwright/test");
    const { captureSetOfMark } = await import("./runner/som.js");
    const browser = await chromium.launch({ headless: flags["headed"] !== true });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, storageState, serviceWorkers: "block" }).catch(error => {
        if (storageState) throw new Error("Could not initialize browser context with storageState");
        throw error;
      });
      const page = await context.newPage();
      const blockedRequests: string[] = [];
      await installOriginGuard(context, page, url.origin, [], blockedRequests);
      await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20_000 });
      await page.waitForLoadState("networkidle", { timeout: 1_500 }).catch(() => {});
      const res = { ...await captureSetOfMark(page, { outputPath: capturePath(output), validateOutputPath: capturePath, containerSelector }), blocked_requests: blockedRequests };
      if (manifest) {
        atomicWriteJson(capturePath(manifest), res);
      }
      out(res);
      return EXIT_CODES.SUCCESS;
    } finally {
      await browser.close();
    }
  }

  if (cmd === "run") {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub === "exec" || sub === "reconcile") checkAuthFlags(flags, true);
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "exec") {
        const planId = reqFlag(flags, "plan-id");
        const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : `RUN-${Date.now()}`;
        const plan = ledger.getRunPlan(planId);
        if (!plan) throw new CliError(`RunPlan not found: ${planId}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        if (!plan.authorization.approved) throw new PolicyError("RunPlan is not approved");
        const authAlias = flags["use-account-auth"] ? plan.account_alias : optionalFlag(flags, "auth-alias");
        const storageStatePath = optionalFlag(flags, "storage-state");
        checkRunAuth(plan, { authAlias, storageStatePath });
        const scenario = ledger.getVerifiedSealedScenario(plan.scenario_ref.scenario_id, plan.scenario_ref.version);
        if (!scenario) throw new CliError(`Sealed Scenario not found: ${plan.scenario_ref.scenario_id} v${plan.scenario_ref.version}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        const candidateId = flags["proposal-id"];
        const proposal = candidateId === undefined ? undefined : ledger.getRepairProposal(reqFlag(flags, "proposal-id"));
        if (candidateId && !proposal) throw new ContractError("Repair proposal not found");
        const map = proposal ? ledger.repairCandidate(proposal) : ledger.getVerifiedControlMap(plan.map_ref.map_id, plan.map_ref.version);
        if (!map) throw new CliError(`ControlMap not found: ${plan.map_ref.map_id} v${plan.map_ref.version}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);

        const { executeApprovedPlan } = await import("./runner/executor.js");
        const rec = await executeApprovedPlan({
          ledger,
          plan,
          scenario,
          controlMap: map,
          proposalId: proposal?.proposal_id,
          runId,
          authAlias, storageState: loadSelectedState(undefined, storageStatePath),
          headless: flags["headed"] !== true,
          simulateCrashAfterSubmit: flags["simulate-crash-after-submit"] === true
        });
        out({
          run_id: rec.run_id,
          overall_verdict: rec.overall_verdict,
          triage: rec.triage,
          release_gate_eligible: rec.release_gate_eligible,
          testability_debt_count: rec.testability_debt.length
        });
        if (rec.overall_verdict === "PASS" && rec.release_gate_eligible) return EXIT_CODES.SUCCESS;
        if (rec.overall_verdict === "BLOCKED" || rec.overall_verdict === "NOT_RUN") return EXIT_CODES.POLICY_OR_TAMPER_BLOCKED;
        return EXIT_CODES.EXECUTION_OR_CORRELATION_FAILED;
      }
      if (sub === "reconcile") {
        const runId = reqFlag(flags, "run-id");
        const probe = reqFlag(flags, "probe-recipe");
        const cleanup = typeof flags["cleanup-recipe"] === "string" ? flags["cleanup-recipe"] : undefined;
        const { reconcileRunWriteIntents } = await import("./runner/executor.js");
        const result = await reconcileRunWriteIntents({
          ledger,
          runId,
          probeRecipeId: probe,
          authAlias: optionalFlag(flags, "auth-alias"), storageStatePath: optionalFlag(flags, "storage-state"),
          useAccountAuth: switchFlag(flags, "use-account-auth"),
          rebindLegacyAuth: switchFlag(flags, "rebind-legacy-auth"),
          ...(cleanup ? { cleanupRecipeId: cleanup } : {})
        });
        out(result);
        return result.cleanup_ok ? EXIT_CODES.SUCCESS : EXIT_CODES.EXECUTION_OR_CORRELATION_FAILED;
      }
      if (sub === "show") {
        const runId = reqFlag(flags, "run-id");
        const rec = ledger.getRunRecord(runId);
        if (!rec) throw new CliError(`Run not found: ${runId}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        out(rec);
        return EXIT_CODES.SUCCESS;
      }
      throw new CliError(`Unknown run subcommand: ${sub ?? ""}`, EXIT_CODES.INVALID_ARGS);
    } finally {
      ledger.close();
    }
  }

  if (cmd === "repair") {
    const sub = args[1];
    const { positional, flags } = parseFlags(args.slice(2));
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "propose") {
        const filePath = positional[0];
        if (!filePath) throw new CliError("Usage: green-proof repair propose --workspace <ws> <proposal.json>", EXIT_CODES.INVALID_ARGS);
        const raw = readJsonFile<Record<string, unknown>>(filePath);
        const forbidden = findForbiddenKey(raw);
        if (forbidden) throw new PolicyError("Forbidden locator repair key: " + forbidden);
        const { verification: _verification, ...draft } = raw;
        const proposal = { ...draft, approval: { status: "proposed" } } as unknown as RepairProposalContract;
        const candidate = ledger.repairCandidate(proposal);
        ledger.saveRepairProposal(proposal);
        out({ allowed: true, proposal_id: proposal.proposal_id, status: proposal.approval.status,
          candidate_map_ref: { map_id: candidate.map_id, version: candidate.version, map_sha256: computeControlMapDigest(candidate) } });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "verify" || sub === "approve" || sub === "promote") {
        const id = reqFlag(flags, "proposal-id");
        const action = sub === "verify" ? { kind: sub, positive: reqFlag(flags, "positive-run"), negative: reqFlag(flags, "negative-run") } as const :
          sub === "approve" ? { kind: sub, reviewer: reqFlag(flags, "reviewer") } as const : { kind: sub } as const;
        const proposal = ledger.transitionRepair(id, action);
        out({ proposal_id: id, status: proposal.approval.status, verification: proposal.verification,
          ...(sub === "promote" ? { promoted: true, map_id: proposal.map_id, new_version: proposal.approval.promoted_map_version } : {}) });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "list") {
        out({ proposals: ledger.listRepairProposals() });
        return EXIT_CODES.SUCCESS;
      }
      throw new CliError(`Unknown repair subcommand: ${sub ?? ""}`, EXIT_CODES.INVALID_ARGS);
    } finally {
      ledger.close();
    }
  }

  if (cmd === "pitfall") {
    const sub = args[1];
    const { positional, flags } = parseFlags(args.slice(2));
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "add") {
        const filePath = positional[0];
        if (!filePath) throw new CliError("Usage: green-proof pitfall add --workspace <ws> <pitfall.json>", EXIT_CODES.INVALID_ARGS);
        const pitfall = readJsonFile<PitfallContract>(filePath);
        ledger.upsertPitfall(pitfall);
        out({ saved: true, pitfall_id: pitfall.pitfall_id, status: pitfall.status });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "query") {
        const results = ledger.queryPitfalls({
          ...(typeof flags["route"] === "string" ? { route: flags["route"] } : {}),
          ...(typeof flags["control-type"] === "string" ? { control_type: flags["control-type"] as PitfallContract["control_type"] } : {}),
          ...(typeof flags["signature"] === "string" ? { failure_signature: flags["signature"] } : {}),
          ...(typeof flags["build"] === "string" ? { build: flags["build"] } : {}),
          ...(typeof flags["q"] === "string" ? { fts_query: flags["q"] } : {}),
          include_inactive: flags["include-inactive"] === true,
          increment_hits: flags["increment-hits"] === true
        });
        out({ count: results.length, pitfalls: results });
        return EXIT_CODES.SUCCESS;
      }
      if (sub === "retire") {
        const id = reqFlag(flags, "pitfall-id");
        const reason = reqFlag(flags, "reason");
        const supersededBy = typeof flags["superseded-by"] === "string" ? flags["superseded-by"] : undefined;
        ledger.retirePitfall(id, reason, supersededBy);
        out({ retired: true, pitfall_id: id, reason });
        return EXIT_CODES.SUCCESS;
      }
      throw new CliError(`Unknown pitfall subcommand: ${sub ?? ""}`, EXIT_CODES.INVALID_ARGS);
    } finally {
      ledger.close();
    }
  }

  if (cmd === "select") {
    const { flags } = parseFlags(args.slice(1));
    const repoDir = typeof flags["repo"] === "string" ? flags["repo"] : process.cwd();
    const baseRef = typeof flags["base"] === "string" ? flags["base"] : "HEAD~1";
    const headRef = typeof flags["head"] === "string" ? flags["head"] : "HEAD";
    const mapFile = reqFlag(flags, "impact-map");
    const impactMap = readJsonFile<ImpactMapConfig>(mapFile);
    let allIds: string[] | undefined;
    if (flags["all-scenarios"] !== undefined) {
      allIds = reqFlag(flags, "all-scenarios").split(",").map(s => s.trim()).filter(Boolean);
      if (!allIds.length) throw new ContractError("--all-scenarios requires scenario IDs");
    } else if (flags.workspace !== undefined) {
      const workspace = reqFlag(flags, "workspace");
      if (!fs.existsSync(path.join(workspace, "state.sqlite"))) throw new ContractError("Scenario workspace does not exist");
      const ledger = new WorkspaceLedger(workspace);
      try { allIds = ledger.listSealedScenarios().map(s => s.scenario_id); }
      finally { ledger.close(); }
    }
    const res = runGitDiffSelect({
      repo_dir: repoDir,
      base_ref: baseRef,
      head_ref: headRef,
      impact_map: impactMap,
      all_scenario_ids: allIds ?? []
    });
    if (res.fallback_to_full_suite && !allIds?.length) {
      throw new ContractError("Cannot enumerate unmapped scenarios for full-suite fallback. Supply --workspace or --all-scenarios.");
    }
    out(res);
    return EXIT_CODES.SUCCESS;
  }

  if (cmd === "report") {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub !== "generate") throw new CliError("Usage: green-proof report generate --workspace <ws>", EXIT_CODES.INVALID_ARGS);
    const embed = switchFlag(flags, "embed-images");
    const noEmbed = switchFlag(flags, "no-embed");
    if (embed && noEmbed) throw new CliError("Choose one screenshot embedding option", EXIT_CODES.INVALID_ARGS);
    const ws = reqFlag(flags, "workspace");
    const label = typeof flags["label"] === "string" ? flags["label"] : path.basename(path.resolve(ws));
    const ledger = new WorkspaceLedger(ws);
    try {
      const bundle = generateReportBundle({
        workspace_label: label,
        runs: ledger.listRuns(),
        all_known_scenarios: ledger.listSealedScenarios().map((s) => ({
          scenario_id: s.scenario_id,
          version: s.version,
          title: s.title
        })),
        bugs: ledger.listBugs(),
        testability_debt: ledger.listTestabilityDebt(),
        repair_proposals: ledger.listRepairProposals(),
        evidenceDirectory: run => ledger.evidenceDirectory(run),
        embed_screenshots_as_data_uri: !noEmbed
      });
      const mdPath = path.join(ledger.workspacePath, "reports", "report.md");
      const htmlPath = path.join(ledger.workspacePath, "reports", "report.html");
      const bugPath = path.join(ledger.workspacePath, "bugs", "index.md");
      const debtPath = path.join(ledger.workspacePath, "testability", "debt.md");
      atomicWriteText(mdPath, bundle.markdown);
      atomicWriteText(htmlPath, bundle.html);
      atomicWriteText(bugPath, bundle.bugs_index_markdown);
      atomicWriteText(debtPath, bundle.testability_debt_markdown);
      out({
        generated: true,
        summary: bundle.summary,
        files: { markdown: mdPath, html: htmlPath, bugs: bugPath, testability_debt: debtPath }
      });
      return EXIT_CODES.SUCCESS;
    } finally {
      ledger.close();
    }
  }

  if (cmd === "eval") {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub !== "run") throw new CliError("Usage: green-proof eval run --workspace <ws>", EXIT_CODES.INVALID_ARGS);
    const ws = reqFlag(flags, "workspace");
    const { runOfflineBenchmark } = await import("./eval/benchmark-runner.js");
    const res = await runOfflineBenchmark({ workspaceDir: ws, headless: flags["headed"] !== true });
    out({
      release_gate: res.report.release_gate,
      splits: res.report.splits,
      artifacts: {
        eval_json: res.eval_json_path,
        eval_md: res.eval_md_path,
        report_html: res.report_html_path
      }
    });
    return res.report.release_gate.passed ? EXIT_CODES.SUCCESS : EXIT_CODES.EXECUTION_OR_CORRELATION_FAILED;
  }

  if (cmd === "hook") {
    const script = resolveHookEntryScript();
    const res = spawnSync(process.execPath, [script, ...args.slice(1)], { stdio: "inherit" });
    return res.status ?? 1;
  }

  if (cmd === "install-hooks") {
    const { flags } = parseFlags(args.slice(1));
    const host = reqFlag(flags, "host") as HookHost;
    if (host !== "codex" && host !== "claude") {
      throw new CliError("--host must be 'codex' or 'claude'", EXIT_CODES.INVALID_ARGS);
    }
    const scope = (typeof flags["scope"] === "string" ? flags["scope"] : "project") as HookScope;
    const res = installHooks({
      host,
      scope,
      ...(typeof flags["project-dir"] === "string" ? { projectDir: flags["project-dir"] } : {}),
      dryRun: flags["dry-run"] === true,
      ...(typeof flags["node"] === "string" ? { nodeBin: flags["node"] } : {})
    });
    out(res);
    return EXIT_CODES.SUCCESS;
  }

  if (cmd === "sanitize-check") {
    const { positional, flags } = parseFlags(args.slice(1));
    const targetDir = positional[0] ?? ".";
    const blocklist =
      typeof flags["blocklist-file"] === "string"
        ? fs.readFileSync(flags["blocklist-file"], "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        : undefined;
    const report = scanDirectoryForSanitization(path.resolve(targetDir), { blocklist });
    out(report);
    return report.clean ? EXIT_CODES.SUCCESS : EXIT_CODES.SANITIZATION_VIOLATION;
  }

  throw new CliError(`Unknown command: ${cmd}`, EXIT_CODES.INVALID_ARGS);
}

export async function runCli(args: string[], out = writeOutput): Promise<number> {
  try {
    return await main(args, args[0] === "explore" && out === writeOutput ?
      payload => { process.stdout.write(JSON.stringify(payload)+"\n"); } : out);
  } catch (err) {
    out({ error: err instanceof Error ? err.message : String(err),
      ...(err instanceof CliError && err.details ? { details: err.details } : {}) });
    return err instanceof CliError || err instanceof PolicyError || err instanceof ContractError ?
      err.exitCode : EXIT_CODES.EXECUTION_OR_CORRELATION_FAILED;
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = await runCli(process.argv.slice(2));
}
