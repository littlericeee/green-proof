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
        "SELECT 1 FROM write_intents WHERE status IN ('pending', 'submit_outcome_unknown') LIMIT 1"
      ).get();
    } catch {
      hasUnreconciled = true;
    } finally { db?.close(); }
  }
  return { summary: summary.slice(0, 1800), hasUnreconciled };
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
    const serialized = JSON.stringify(payload);
    // Block modifying sealed scenario contracts directly!
    if (/specs\/[^"'\s]+\.spec\.json/i.test(serialized) && /(write|edit|sed|rm|mv|overwrite)/i.test(serialized)) {
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "Green Proof guardrail: sealed scenarios (specs/*.spec.json) are immutable. Create a new version (vN+1) with review instead of editing sealed expectations."
          }
        }) + "\n"
      );
      return;
    }
    // Block starting a new run while unreconciled crash write intents remain!
    if (ctx.hasUnreconciled && /green-proof\s+run\s+exec/i.test(serialized)) {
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
