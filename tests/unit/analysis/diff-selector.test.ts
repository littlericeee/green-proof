import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseGitNameStatus, runGitDiffSelect, selectScenariosForChanges } from "../../../src/select/diff-selector.js";
import type { ImpactMapConfig } from "../../../src/types.js";

const impact_map: ImpactMapConfig = {
  contract_version: "1.0.0",
  always_run_smoke: ["smoke", "smoke"],
  shared_core_prefixes: ["src/core/"],
  mappings: [
    { path_prefix: "src/ui/", layer: "ui_component", scenario_ids: ["ui", "ui"] },
    { path_prefix: "src/api/", layer: "api_route", scenario_ids: ["api"] }
  ]
};
const all_scenario_ids = ["ui", "unrelated", "smoke", "api"];

function select(output: string) {
  return selectScenariosForChanges({
    base_ref: "base", head_ref: "head", changed_files: parseGitNameStatus(output),
    impact_map, all_scenario_ids
  });
}

test("parses all supported statuses, score fields, and quoted Git paths", () => {
  const output = [
    "A\tsrc/new file.ts", "M\tsrc/mod.ts", "D\tsrc/deleted.ts",
    'R100\t"src/orig\\tfile.ts"\t"src/\\303\\251.ts"',
    "C090\tsrc/from.ts\tsrc/to.ts", "T\tsrc/type.ts", "U\tsrc/conflict.ts"
  ].join("\r\n") + "\r\n";
  assert.deepEqual(parseGitNameStatus(output), [
    { status: "A", path: "src/new file.ts" }, { status: "M", path: "src/mod.ts" },
    { status: "D", path: "src/deleted.ts" },
    { status: "R", old_path: "src/orig\tfile.ts", path: "src/é.ts" },
    { status: "C", old_path: "src/from.ts", path: "src/to.ts" },
    { status: "T", path: "src/type.ts" }, { status: "U", path: "src/conflict.ts" }
  ]);
  assert.throws(() => parseGitNameStatus("R100\tsrc/orphan.ts"), /name-status/);
});

test("selects precisely with smoke, sorted scenario IDs, and deduplicated reasons", () => {
  const result = select("M\tsrc/ui/card.tsx\nM\tsrc/ui/card.tsx\n");
  assert.deepEqual(result.selected_scenarios.map(entry => entry.scenario_id), ["smoke", "ui"]);
  assert.match(result.selected_scenarios[0]!.reasons[0]!, /always_run_smoke/);
  assert.equal(result.selected_scenarios[1]!.reasons.length, 1);
  assert.match(result.selected_scenarios[1]!.reasons[0]!, /src\/ui\/card\.tsx/);
  assert.deepEqual(result.uncovered_files, []);
  assert.equal(result.fallback_to_full_suite, false);
});

test("checks both sides of renames and copies and matches deleted paths", () => {
  const result = select("R100\tsrc/ui/card.tsx\tsrc/api/card.tsx\nC100\tsrc/api/from.ts\tsrc/ui/to.ts\nD\tsrc/api/stale.ts");
  assert.deepEqual(result.selected_scenarios.map(entry => entry.scenario_id), ["api", "smoke", "ui"]);
  assert.equal(result.fallback_to_full_suite, false);
  assert.match(result.selected_scenarios[0]!.reasons.join("\n"), /src\/api\/stale\.ts/);
  assert.match(result.selected_scenarios[2]!.reasons.join("\n"), /src\/ui\/card\.tsx/);
  assert.match(result.selected_scenarios[2]!.reasons.join("\n"), /src\/ui\/to\.ts/);
});

test("falls back on shared core paths and separately identifies unmapped code paths", () => {
  const result = select("M\tsrc/core/state.ts\nR100\tsrc/ui/card.tsx\tsrc/new/card.tsx\n");
  assert.equal(result.fallback_to_full_suite, true);
  assert.deepEqual(result.uncovered_files, ["src/core/state.ts", "src/new/card.tsx"]);
  assert.match(result.fallback_reasons.join("\n"), /shared core.*src\/core\/state\.ts/i);
  assert.match(result.fallback_reasons.join("\n"), /unmapped.*src\/new\/card\.tsx/i);
  assert.deepEqual(result.selected_scenarios.map(entry => entry.scenario_id), ["api", "smoke", "ui", "unrelated"]);
  const unmapped = select("D\tsrc/unknown.sql");
  assert.equal(unmapped.fallback_to_full_suite, true);
  assert.deepEqual(unmapped.uncovered_files, ["src/unknown.sql"]);
});

test("reports uncovered documentation without falling back and handles an empty diff", () => {
  const result = select("M\tdocs/example.js\nM\tREADME.md\nD\tLICENSE");
  assert.deepEqual(result.uncovered_files, ["LICENSE", "README.md", "docs/example.js"]);
  assert.equal(result.fallback_to_full_suite, false);
  assert.deepEqual(result.selected_scenarios.map(entry => entry.scenario_id), ["smoke"]);
  assert.deepEqual(select("").changed_files, []);
});

test("selects from real Git tree refs in a repository with whitespace in its path", () => {
  const repo_dir = mkdtempSync(join(tmpdir(), "green-proof diff "));
  const git = (args: string[], input?: string) => {
    let fd: number | undefined;
    if (input !== undefined) {
      const path = join(repo_dir, "object-input");
      writeFileSync(path, input);
      fd = openSync(path, "r");
    }
    try {
      return execFileSync("git", ["-C", repo_dir, ...args], {
        encoding: "utf8", stdio: [fd ?? "ignore", "pipe", "pipe"]
      }).trim();
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  };
  git(["init", "--quiet"]);
  const blob = git(["hash-object", "-w", "--stdin"], "synthetic evidence\n");
  const tree = (file: string, folder = "ui") => {
    const ui = git(["mktree", "-z"], `100644 blob ${blob}\t${file}\0`);
    const src = git(["mktree"], `040000 tree ${ui}\t${folder}\n`);
    return git(["mktree"], `040000 tree ${src}\tsrc\n`);
  };
  const base_ref = tree("old\tname.ts");
  const head_ref = tree("new\nname.ts");
  const result = runGitDiffSelect({ repo_dir, base_ref, head_ref, impact_map, all_scenario_ids });
  assert.equal(result.base_ref, base_ref);
  assert.equal(result.head_ref, head_ref);
  assert.deepEqual(result.changed_files, [{ status: "R", old_path: "src/ui/old\tname.ts", path: "src/ui/new\nname.ts" }]);
  assert.deepEqual(result.selected_scenarios.map(entry => entry.scenario_id), ["smoke", "ui"]);
  const starter: ImpactMapConfig = JSON.parse(readFileSync("templates/impact-map.template.json", "utf8"));
  const checklist = runGitDiffSelect({ repo_dir, base_ref: tree("list.ts", "checklist"), head_ref: tree("items.ts", "checklist"),
    impact_map: starter, all_scenario_ids: ["CHECKLIST_OPEN"] });
  assert.equal(checklist.fallback_to_full_suite, false);
  assert.deepEqual(checklist.selected_scenarios.map(entry => entry.scenario_id), ["CHECKLIST_OPEN"]);
  assert.match(checklist.selected_scenarios[0]!.reasons.join(" "), /matched ui_component/);
});
