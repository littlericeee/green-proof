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

test("hook inspects only editing paths and shell commands that target protected files", () => {
  const spec = "specs/FORM-v1.spec.json";
  const payloads: Array<[string, object, boolean]> = [
    ["Edit", { file_path: "sample.ts", new_string: "write specs/FORM-v1.spec.json" }, false],
    ["NotebookEdit", { notebook_path: "specs\\FORM-v1.spec.json" }, true],
    ["replace_file_content", { TargetFile: "ws/state.sqlite" }, true],
    ["Read", { path: spec, command: "rm " + spec }, false],
    ...["cat " + spec, "head " + spec, "jq . " + spec, "grep write " + spec, "green-proof spec verify-seal " + spec,
      "cat " + spec + " > copy.json"].map(command => ["Bash", { command }, false] as [string, object, boolean]),
    ...["sed -i 's/a/b/g' " + spec, "mv " + spec + " backup", "cp backup " + spec, "echo x >> state.sqlite",
      "tee " + spec, "node -e \"require('fs').writeFileSync('state.sqlite', 'x')\""].map(command => ["run_command", { command }, true] as [string, object, boolean])
  ];
  for (const [tool_name, tool_input, deny] of payloads) {
    const res = spawnSync(process.execPath, [resolveHookEntryScript(), "pre-tool-use"], {
      input: JSON.stringify({ tool_name, tool_input, description: "edit " + spec }), encoding: "utf8" });
    assert.equal(JSON.parse(res.stdout).hookSpecificOutput?.permissionDecision === "deny", deny, JSON.stringify(tool_input));
  }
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
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "green-proof run exec" } }), encoding: "utf8"
    });
    assert.equal(JSON.parse(preTool.stdout).hookSpecificOutput.permissionDecision, "deny");
    for (const status of ["reconciled_exists_pending_cleanup", "committed_pending_cleanup"]) {
      const session = new DatabaseSync(path.join(ws, "state.sqlite"));
      session.prepare("UPDATE write_intents SET status=?").run(status);
      session.close();
      for (const command of ["node dist/src/cli.js run exec", "npm run cli -- run exec", "npx --no-install green-proof run exec",
        "green-proof --workspace workspace run exec"]) {
        const result = spawnSync(process.execPath, [script, "pre-tool-use", "--workspace", ws], {
          input: JSON.stringify({ tool_name: "shell", tool_input: { command } }), encoding: "utf8" });
        assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, "deny", command);
      }
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("installHooks merges absolute-path Codex and Claude configs and preserves .bak backups", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "green-proof-install-hooks-"));
  try {
    const dry = installHooks({ host: "codex", scope: "project", projectDir: dir, dryRun: true });
    assert.equal(dry.dry_run, true);
    assert.equal(fs.existsSync(dry.target_path), false);

    const first = installHooks({ host: "claude", scope: "project", projectDir: dir });
    assert.equal(fs.existsSync(first.target_path), true);
    assert.equal(first.backup_path, undefined);

    const config = JSON.parse(fs.readFileSync(first.target_path, "utf8"));
    const user = { type: "command", command: "custom-review" };
    config.hooks.PreToolUse[0].hooks.push(user);
    config.hooks.PreToolUse.push({ matcher: "Other", hooks: [user] });
    config.privateSetting = "synthetic-private-value";
    const original = JSON.stringify(config);
    fs.writeFileSync(first.target_path, original);

    const second = installHooks({ host: "claude", scope: "project", projectDir: dir });
    assert.ok(second.backup_path && fs.existsSync(second.backup_path));
    const third = installHooks({ host: "claude", scope: "project", projectDir: dir });
    assert.deepEqual(second, third);
    for (const result of [second, installHooks({ host: "claude", scope: "project", projectDir: dir, dryRun: true })]) {
      assert.doesNotMatch(JSON.stringify(result), /synthetic-private-value|custom-review/);
      assert.deepEqual(Object.keys(result).sort(), ["backup_path", "dry_run", "events_updated", "host", "scope", "target_path"]);
    }
    assert.equal(fs.readFileSync(third.backup_path!, "utf8"), original);
    const groups = JSON.parse(fs.readFileSync(first.target_path, "utf8")).hooks.PreToolUse;
    assert.deepEqual(groups.slice(0, 2), [
      { matcher: config.hooks.PreToolUse[0].matcher, hooks: [user] }, { matcher: "Other", hooks: [user] }
    ]);
    assert.equal(groups.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
