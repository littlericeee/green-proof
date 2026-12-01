import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type HookHost = "codex" | "claude";
export type HookScope = "project" | "user";

export function resolveHookEntryScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "../../hooks/hook-entry.mjs"),
    path.resolve(here, "../../../hooks/hook-entry.mjs"),
    path.resolve(process.cwd(), "hooks/hook-entry.mjs")
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Unable to locate hooks/hook-entry.mjs");
}

type HookGroup = { matcher?: string; hooks: { type: string; command: string }[] };

export function buildHooksConfig(nodeBin: string, scriptPath: string): Record<string, HookGroup[]> {
  const cmd = (ev: string) => `${JSON.stringify(nodeBin)} ${JSON.stringify(scriptPath)} ${ev}`;
  return {
    SessionStart: [{ hooks: [{ type: "command", command: cmd("session-start") }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd("user-prompt") }] }],
    PreToolUse: [{ matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file|replace_file_content|run_command|shell|exec_command|shell_command|multi_replace_file_content|create_file", hooks: [{ type: "command", command: cmd("pre-tool-use") }] }],
    PostToolUse: [{ matcher: "Bash|Write|Edit|MultiEdit|NotebookEdit|write_file|edit_file|replace_file_content|run_command|shell|exec_command|shell_command|multi_replace_file_content|create_file", hooks: [{ type: "command", command: cmd("post-tool-use") }] }],
    PreCompact: [{ hooks: [{ type: "command", command: cmd("pre-compact") }] }],
    Stop: [{ hooks: [{ type: "command", command: cmd("stop") }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: cmd("session-end") }] }]
  };
}

export function installHooks(options: {
  host: HookHost;
  scope: HookScope;
  projectDir?: string;
  dryRun?: boolean;
  nodeBin?: string;
}) {
  const nodeBin = options.nodeBin ?? process.execPath;
  const scriptPath = resolveHookEntryScript();
  const baseDir = options.scope === "user" ? os.homedir() : path.resolve(options.projectDir ?? process.cwd());
  const targetFile =
    options.host === "codex"
      ? path.join(baseDir, ".codex", "hooks.json")
      : path.join(baseDir, ".claude", "settings.json");

  const newHooks = buildHooksConfig(nodeBin, scriptPath);
  let merged: Record<string, unknown> = {};
  if (fs.existsSync(targetFile)) {
    merged = JSON.parse(fs.readFileSync(targetFile, "utf8")) as Record<string, unknown>;
  }
  const existingHooks = (merged.hooks as Record<string, unknown> | undefined) ?? {};
  const hooks = { ...existingHooks };
  for (const [event, groups] of Object.entries(newHooks)) {
    const suffix = groups[0]!.hooks[0]!.command.slice(JSON.stringify(nodeBin).length);
    const action = suffix.slice(suffix.lastIndexOf(" "));
    const existing = hooks[event] ?? [];
    if (!Array.isArray(existing)) throw new Error(`Invalid hook handler array for ${event}`);
    const preserved = existing.flatMap(group => {
      if (!Array.isArray(group?.hooks)) return [group];
      const remaining = group.hooks.filter((handler: { command?: string; type?: string }) => {
        if (handler?.type !== "command" || typeof handler.command !== "string") return true;
        const command = handler.command;
        return !command.endsWith(suffix) && command !== "node ./hooks/hook-entry.mjs" + action;
      });
      if (remaining.length === group.hooks.length) return [group];
      return remaining.length ? [{ ...group, hooks: remaining }] : [];
    });
    hooks[event] = [...preserved, ...groups];
  }
  merged.hooks = hooks;

  const summary = { host: options.host, scope: options.scope, target_path: targetFile, events_updated: Object.keys(newHooks) };
  if (options.dryRun) {
    return { ...summary, dry_run: true, backup_path: undefined };
  }

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  let backupFile: string | undefined;
  if (fs.existsSync(targetFile)) {
    backupFile = `${targetFile}.bak`;
    if (!fs.existsSync(backupFile)) fs.copyFileSync(targetFile, backupFile, fs.constants.COPYFILE_EXCL);
  }
  fs.writeFileSync(targetFile, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  return { ...summary, backup_path: backupFile, dry_run: false };
}
