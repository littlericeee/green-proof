#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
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
import { scanDirectoryForSanitization } from "./sanitize/scanner.js";
import { runGitDiffSelect } from "./select/diff-selector.js";
import { atomicWriteJson, atomicWriteText, WorkspaceLedger } from "./storage/ledger.js";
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
  const flags: Record<string, string | boolean> = {};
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
    ok: fts5Ok && chromiumInstalled,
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
  if (!cmd || cmd === "--help" || cmd === "-h") {
    out({
      name: "green-proof",
      version: "0.1.0",
      commands: [
        "doctor",
        "init <workspace>",
        "validate --kind <kind> <file>",
        "spec seal|verify-seal|list",
        "map register|list",
        "plan create|approve|show",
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
        const stored = ledger.getSealedScenario(candidate.scenario_id, candidate.version);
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
        if (raw.mode !== "sandbox" || raw.authorization.scope_mode !== "sandbox_fixed") {
          raw.authorization.approved = false;
          delete raw.authorization.approver;
          delete raw.authorization.approved_at;
        }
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

  if (cmd === "som") {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub !== "capture") throw new CliError("Usage: green-proof som capture --url <url> --output <png>", EXIT_CODES.INVALID_ARGS);
    const url = reqFlag(flags, "url");
    const outputPath = reqFlag(flags, "output");
    const containerSelector = typeof flags["container"] === "string" ? flags["container"] : undefined;
    const { chromium } = await import("@playwright/test");
    const { captureSetOfMark } = await import("./runner/som.js");
    const browser = await chromium.launch({ headless: flags["headed"] !== true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      await page.goto(url, { waitUntil: "networkidle" });
      const res = await captureSetOfMark(page, { outputPath, containerSelector });
      if (typeof flags["manifest-out"] === "string") {
        atomicWriteJson(flags["manifest-out"], res);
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
    const ws = reqFlag(flags, "workspace");
    const ledger = new WorkspaceLedger(ws);
    try {
      if (sub === "exec") {
        const planId = reqFlag(flags, "plan-id");
        const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : `RUN-${Date.now()}`;
        const plan = ledger.getRunPlan(planId);
        if (!plan) throw new CliError(`RunPlan not found: ${planId}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        if (!plan.authorization.approved) throw new PolicyError("RunPlan is not approved");
        const scenario = ledger.getSealedScenario(plan.scenario_ref.scenario_id, plan.scenario_ref.version);
        if (!scenario) throw new CliError(`Sealed Scenario not found: ${plan.scenario_ref.scenario_id} v${plan.scenario_ref.version}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);
        const candidateId = flags["proposal-id"];
        const proposal = candidateId === undefined ? undefined : ledger.getRepairProposal(reqFlag(flags, "proposal-id"));
        if (candidateId && !proposal) throw new ContractError("Repair proposal not found");
        const map = proposal ? ledger.repairCandidate(proposal) : ledger.getControlMap(plan.map_ref.map_id, plan.map_ref.version);
        if (!map) throw new CliError(`ControlMap not found: ${plan.map_ref.map_id} v${plan.map_ref.version}`, EXIT_CODES.CONTRACT_VALIDATION_FAILED);

        const { executeApprovedPlan } = await import("./runner/executor.js");
        const rec = await executeApprovedPlan({
          ledger,
          plan,
          scenario,
          controlMap: map,
          runId,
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
    if (res.fallback_to_full_suite && !allIds) {
      throw new ContractError("Cannot enumerate unmapped scenarios for full-suite fallback. Supply --workspace or --all-scenarios.");
    }
    out(res);
    return EXIT_CODES.SUCCESS;
  }

  if (cmd === "report") {
    const sub = args[1];
    const { flags } = parseFlags(args.slice(2));
    if (sub !== "generate") throw new CliError("Usage: green-proof report generate --workspace <ws>", EXIT_CODES.INVALID_ARGS);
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
        embed_screenshots_as_data_uri: flags["no-embed"] !== true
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
    return await main(args, out);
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
