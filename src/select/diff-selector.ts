import { execFileSync } from "node:child_process";
import { basename, extname } from "node:path/posix";
import type { ChangedFileEntry, DiffSelectResult, ImpactMapConfig } from "../types.js";

const codeExtensions = new Set([
  ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".sql",
  ".json", ".jsonc", ".html", ".css", ".scss", ".sass", ".less", ".vue", ".svelte",
  ".sh", ".go", ".rb", ".rs", ".java", ".kt", ".cs", ".php", ".graphql", ".yaml", ".yml", ".toml"
]);

function decodeGitPath(path: string): string {
  if (!path.startsWith('"')) return path;
  if (!path.endsWith('"')) throw new Error("Malformed quoted path in git name-status output");

  const escapes = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", '"': '"', "\\": "\\" };
  const chunks: Buffer[] = [];
  for (const chunk of path.slice(1, -1).matchAll(/([^\\"]+)|\\([0-3][0-7]{2}|[abtnvfr"\\])|([\s\S])/g)) {
    const [, literal, escaped, invalid] = chunk;
    if (invalid !== undefined) throw new Error("Invalid quoted path in git name-status output");
    if (literal !== undefined) chunks.push(Buffer.from(literal));
    else if (escaped && escaped.length === 3) chunks.push(Buffer.from([Number.parseInt(escaped, 8)]));
    else if (escaped) chunks.push(Buffer.from(escapes[escaped as keyof typeof escapes]));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseStatus(token: string): ChangedFileEntry["status"] {
  if (!/^(?:[ADTU]|M\d{0,3}|[RC]\d{0,3})$/.test(token)) {
    throw new Error("Unsupported status in git name-status output");
  }
  return token[0] as ChangedFileEntry["status"];
}

function changedFile(status: ChangedFileEntry["status"], path?: string, destination?: string): ChangedFileEntry {
  if (status === "R" || status === "C") {
    if (path && destination) return { status, old_path: path, path: destination };
  } else if (path && destination === undefined) {
    return { status, path };
  }
  throw new Error("Missing or unexpected path in git name-status output");
}

export function parseGitNameStatus(output: string): ChangedFileEntry[] {
  if (output.includes("\0")) {
    if (!output.endsWith("\0")) throw new Error("Truncated git name-status output");
    const fields = output.slice(0, -1).split("\0");
    const entries: ChangedFileEntry[] = [];
    for (let index = 0; index < fields.length;) {
      const status = parseStatus(fields[index++]!);
      const path = fields[index++];
      const destination = status === "R" || status === "C" ? fields[index++] : undefined;
      entries.push(changedFile(status, path, destination));
    }
    return entries;
  }

  return output.split(/\r?\n/).filter(line => line.length > 0).map(line => {
    const [token, ...paths] = line.split("\t");
    if (paths.length > 2) throw new Error("Unexpected paths in git name-status output");
    const [path, destination] = paths.map(decodeGitPath);
    return changedFile(parseStatus(token!), path, destination);
  });
}

function isCodePath(path: string): boolean {
  const normalized = path.toLowerCase();
  return !normalized.startsWith("docs/") && !/^licen[cs]e(?:\.|$)/.test(basename(normalized)) &&
    codeExtensions.has(extname(normalized));
}

export function selectScenariosForChanges(params: {
  base_ref: string;
  head_ref: string;
  changed_files: ChangedFileEntry[];
  impact_map: ImpactMapConfig;
  all_scenario_ids: string[];
}): DiffSelectResult {
  const { base_ref, head_ref, changed_files, impact_map, all_scenario_ids } = params;
  const selected = new Map<string, Set<string>>();
  const uncovered = new Set<string>();
  const fallback = new Set<string>();

  function addReason(id: string, reason: string) {
    const reasons = selected.get(id) ?? new Set<string>();
    reasons.add(reason);
    selected.set(id, reasons);
  }

  for (const id of impact_map.always_run_smoke) addReason(id, "Configured in always_run_smoke");

  for (const change of changed_files) {
    const paths = change.old_path === undefined ? [change.path] : [change.old_path, change.path];
    for (const path of paths) {
      let covered = false;
      for (const mapping of impact_map.mappings) {
        if (!path.startsWith(mapping.path_prefix) || mapping.scenario_ids.length === 0) continue;
        covered = true;
        for (const id of mapping.scenario_ids) {
          addReason(id, `${change.status} ${path} matched ${mapping.layer} prefix ${mapping.path_prefix}`);
        }
      }
      if (impact_map.shared_core_prefixes.some(prefix => path.startsWith(prefix))) {
        fallback.add(`Shared core changed: ${path}`);
      }
      if (!covered) {
        uncovered.add(path);
        if (isCodePath(path)) fallback.add(`Unmapped code path: ${path}`);
      }
    }
  }

  if (fallback.size > 0) {
    for (const id of all_scenario_ids) addReason(id, "Full-suite fallback (see fallback_reasons)");
  }

  return {
    base_ref, head_ref, changed_files,
    selected_scenarios: [...selected.keys()].sort().map(scenario_id => ({
      scenario_id, reasons: [...selected.get(scenario_id)!].sort()
    })),
    uncovered_files: [...uncovered].sort(),
    fallback_to_full_suite: fallback.size > 0,
    fallback_reasons: [...fallback].sort()
  };
}

export function runGitDiffSelect(params: {
  repo_dir: string;
  base_ref: string;
  head_ref: string;
  impact_map: ImpactMapConfig;
  all_scenario_ids: string[];
}): DiffSelectResult {
  const { repo_dir, base_ref, head_ref } = params;
  const output = execFileSync(
    "git", ["-C", repo_dir, "diff", "--name-status", "-M", "-z", "--no-ext-diff", "--no-textconv", "--end-of-options", base_ref, head_ref, "--"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  return selectScenariosForChanges({ ...params, changed_files: parseGitNameStatus(output) });
}
