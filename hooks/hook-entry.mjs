#!/usr/bin/env node
/**
 * Stdlib-only 7-event lifecycle hook entrypoint for Codex & Claude Code.
 * Uses ONLY Node.js built-in modules so it runs even outside project node_modules.
 */
import fs from "node:fs";
import path from "node:path";

const VALID_EVENTS = new Set([
  "session-start",
  "user-prompt",
  "pre-tool-use",
  "post-tool-use",
  "pre-compact",
  "stop",
  "session-end"
]);

function readStdinSync() {
  try {
    if (process.stdin.isTTY) return "";
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function parseArgs(argv) {
  const out = { event: "", workspace: process.env.GREEN_PROOF_WORKSPACE || "" };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--workspace" && argv[i + 1]) {
      out.workspace = argv[++i];
    } else if (!out.event && !a.startsWith("-")) {
      out.event = a;
    }
  }
  return out;
}

function readWorkspaceContext(wsDir) {
  if (!wsDir) return { summary: "", hasUnreconciled: false };
  const summaryPath = path.join(wsDir, "workspace-summary.md");
  let summary = "";
  try {
    if (fs.existsSync(summaryPath)) {
      summary = fs.readFileSync(summaryPath, "utf8");
    }
  } catch {
    summary = "";
  }
  let hasUnreconciled = summary.includes("Reconciliation required") || summary.includes("submit_outcome_unknown");
  const dbPath = path.join(wsDir, "state.sqlite");
  if (fs.existsSync(dbPath)) {
    // A killed executor may have committed the intent before projecting the summary.
    let db;
    try {
      const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
      db = new DatabaseSync(dbPath, { readOnly: true });
      hasUnreconciled = !!db.prepare(
        "SELECT 1 FROM write_intents WHERE status IN ('pending', 'submit_outcome_unknown', 'reconciled_exists_pending_cleanup', 'committed_pending_cleanup') LIMIT 1"
      ).get();
    } catch {
      hasUnreconciled = true;
    } finally { db?.close(); }
  }
  return { summary: summary.slice(0, 1800), hasUnreconciled };
}

const protectedPath = /(?:^|[\\/])(?:specs[\\/].+\.spec\.json|state\.sqlite(?:-wal|-shm|-journal)?)$/i;
const protectedInScript = /(?:\bspecs[\\/][^'"\n]+\.spec\.json|\bstate\.sqlite\b)/i;
const editTools = /^(?:write|edit|multiedit|notebookedit|write_file|edit_file|replace_file_content|multi_replace_file_content|create_file)$/i;
const shellTools = /^(?:bash|shell|run_command|shell_command|exec_command)$/i;

function commands(command) {
  // Keep quoted arguments together. Operators delimit separate shell commands.
  const tokens = command.match(/(?:[^\s;&|<>"']+|"[^"]*"|'[^']*')+|>>?|<<?|&&|\|\||[;\n|&]/g) ?? [];
  const groups = [[]];
  for (const token of tokens) {
    if (/^(?:&&|\|\||[;\n|&])$/.test(token)) groups.push([]);
    else groups.at(-1).push(token.replace(/["']/g, ""));
  }
  return groups.filter(words => words.length);
}

function changesProtectedFile(words) {
  const [program, ...args] = words;
  if (!program) return false;
  const name = path.basename(program).toLowerCase();
  if (words.some((word, i) => /^>>?$/.test(word) && protectedPath.test(words[i + 1] ?? ""))) return true;
  if (!args.some(arg => protectedPath.test(arg) || protectedInScript.test(arg))) return false;
  if (name === "cp") return protectedPath.test(args.at(-1) ?? "") || args.some(arg => /^(?:-t|--target-directory)/.test(arg));
  if (["rm", "mv", "tee", "truncate", "unlink", "del", "remove-item", "set-content", "out-file"].includes(name)) return true;
  if (name === "sed") return args.some(arg => /^-(?:[^-]*i|-in-place)/.test(arg));
  if (["sudo", "env", "command"].includes(name) && args.length) return changesProtectedFile(args.filter(arg => !arg.startsWith("-") && !/^\w+=/.test(arg)));
  if (/^(?:node|python[\d.]*|ruby|perl|sqlite3|sh|bash|pwsh|powershell)$/.test(name)) {
    return /write|append|unlink|rename|truncate|remove|open\s*\(.*['"]?[wax]\b|insert|update|delete|drop|alter|replace|\b(?:rm|mv|cp|tee)\b|>/i.test(args.join(" "));
  }
  return false;
}

function startsRun(words) {
  const [program, ...args] = words;
  const name = path.basename(program ?? "").toLowerCase();
  const entry = name === "green-proof" ? -1 :
    name === "node" ? args.findIndex(arg => /(?:^|[\\/])cli\.js$/.test(arg)) :
    name === "npx" ? args.findIndex(arg => /(?:^|[\\/])green-proof(?:@[^\s]+)?$/.test(arg)) :
    name === "npm" && args[0] === "run" && args[1] === "cli" ? 1 : -2;
  if (entry < 0 && name !== "green-proof") return false;
  return args.some((arg, i) => i > entry && arg === "run" && args[i + 1] === "exec");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!VALID_EVENTS.has(args.event)) {
    process.stderr.write(`Unknown hook event: ${args.event}\n`);
    process.exit(2);
  }

  const rawInput = readStdinSync();
  let payload = {};
  try {
    if (rawInput.trim()) payload = JSON.parse(rawInput);
  } catch {
    payload = {};
  }

  const wsDir = args.workspace || payload.workspace || "";
  const ctx = readWorkspaceContext(wsDir);

  if (args.event === "pre-tool-use") {
    const tool = payload.tool_name ?? "";
    const input = payload.tool_input ?? {};
    const shell = shellTools.test(tool) && typeof input.command === "string" ? commands(input.command) : [];
    const editing = editTools.test(tool) && [input.file_path, input.path, input.notebook_path, input.TargetFile, input.target_file, input.filename, input.filePath, input.targetPath, input.target_file_path]
      .some(file => typeof file === "string" && protectedPath.test(file));
    if (editing || shell.some(changesProtectedFile)) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "Green Proof guardrail: sealed scenarios and the SQLite ledger are protected. Create a new version (vN+1) with review instead of editing sealed expectations."
          }
        }) + "\n"
      );
      return;
    }
    // Block starting a new run while unreconciled crash write intents remain!
    if (ctx.hasUnreconciled && shell.some(startsRun)) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "Green Proof guardrail: unreconciled crash write intents exist in workspace. Run `green-proof run reconcile` before executing a new run."
          }
        }) + "\n"
      );
      return;
    }
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
    return;
  }

  if (args.event === "stop") {
    if (payload.stop_hook_active === true) {
      process.stdout.write(JSON.stringify({ continue: true }) + "\n");
      return;
    }
    if (ctx.hasUnreconciled) {
      process.stdout.write(
        JSON.stringify({
          decision: "block",
          reason:
            "Green Proof guardrail: unreconciled submit_outcome_unknown write intents remain. Reconcile via approved read-only probe before stopping."
        }) + "\n"
      );
      return;
    }
    process.stdout.write(JSON.stringify({ continue: true }) + "\n");
    return;
  }

  if (args.event === "post-tool-use") {
    process.stdout.write(
      JSON.stringify({
        additionalContext:
          "Green Proof reminder: never alter sealed Scenario assertions during repair; emit a locator-only RepairProposal and verify both benign drift and drift+bug before promotion."
      }) + "\n"
    );
    return;
  }

  const baseReminder =
    "Green Proof active rules: (1) Sealed Scenario contracts are immutable; (2) Only locator-only RepairProposals are permitted and never for product bugs; (3) Fullstack PASS requires verified UI steps, same-flow backend evidence, and completed cleanup.";
  const extra = ctx.summary ? `\n\n${ctx.summary}` : "";

  process.stdout.write(
    JSON.stringify({
      additionalContext: `${baseReminder}${extra}`
    }) + "\n"
  );
}

main();
