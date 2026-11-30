import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { installHooks, resolveHookEntryScript } from "../../src/hooks/lifecycle.js";

test("hook-entry denies editing sealed scenario specs in PreToolUse", () => {
  const script = resolveHookEntryScript();
  const payload = JSON.stringify({
    tool_name: "Edit",
    tool_input: { path: "/tmp/ws/specs/RULE_ADD_CONDITION-v1.spec.json" }
  });
  const res = spawnSync(process.execPath, [script, "pre-tool-use"], {
    input: payload,
    encoding: "utf8"
  });
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
});

test("hook-entry blocks Stop when unreconciled write intents exist unless stop_hook_active", () => {
  const script = resolveHookEntryScript();
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "green-proof-hook-ws-"));
  try {
    fs.writeFileSync(
      path.join(ws, "workspace-summary.md"),
      "# Summary\n**Reconciliation required before relying on these runs.**\nsubmit_outcome_unknown\n",
      "utf8"
    );

    const blocked = spawnSync(process.execPath, [script, "stop", "--workspace", ws], {
      input: JSON.stringify({ stop_hook_active: false }),
      encoding: "utf8"
    });
    assert.equal(blocked.status, 0);
    assert.equal(JSON.parse(blocked.stdout).decision, "block");

    const escaped = spawnSync(process.execPath, [script, "stop", "--workspace", ws], {
      input: JSON.stringify({ stop_hook_active: true }),
      encoding: "utf8"
    });
    assert.equal(escaped.status, 0);
    assert.equal(JSON.parse(escaped.stdout).continue, true);
    fs.writeFileSync(path.join(ws, "workspace-summary.md"), "None.\n");
    const db = new DatabaseSync(path.join(ws, "state.sqlite"));
    db.exec("CREATE TABLE write_intents(status TEXT); INSERT INTO write_intents VALUES ('pending')");
    db.close();
    const preTool = spawnSync(process.execPath, [script, "pre-tool-use", "--workspace", ws], {
      input: JSON.stringify({ tool_input: { command: "green-proof run exec" } }), encoding: "utf8"
    });
    assert.equal(JSON.parse(preTool.stdout).hookSpecificOutput.permissionDecision, "deny");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("installHooks merges absolute-path Codex and Claude configs and preserves .bak backups", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "green-proof-install-hooks-"));
  try {
    const dry = installHooks({ host: "codex", scope: "project", projectDir: dir, dryRun: true });
    assert.equal(dry.dry_run, true);
    assert.equal(fs.existsSync(dry.target_file), false);

    const first = installHooks({ host: "claude", scope: "project", projectDir: dir });
    assert.equal(fs.existsSync(first.target_file), true);
    assert.equal(first.backup_file, undefined);

    const config = JSON.parse(fs.readFileSync(first.target_file, "utf8"));
    const user = { type: "command", command: "custom-review" };
    config.hooks.PreToolUse[0].hooks.push(user);
    config.hooks.PreToolUse.push({ matcher: "Other", hooks: [user] });
    const original = JSON.stringify(config);
    fs.writeFileSync(first.target_file, original);

    const second = installHooks({ host: "claude", scope: "project", projectDir: dir });
    assert.ok(second.backup_file && fs.existsSync(second.backup_file));
    const third = installHooks({ host: "claude", scope: "project", projectDir: dir });
    assert.deepEqual(second.config, third.config);
    assert.equal(fs.readFileSync(third.backup_file!, "utf8"), original);
    const groups = JSON.parse(fs.readFileSync(first.target_file, "utf8")).hooks.PreToolUse;
    assert.deepEqual(groups.slice(0, 2), [
      { matcher: "Bash|Write|Edit", hooks: [user] }, { matcher: "Other", hooks: [user] }
    ]);
    assert.equal(groups.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
