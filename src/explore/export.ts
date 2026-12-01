import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { sha256Hex, validateContract } from "../contracts/validator.js";
import { WorkspaceLedger } from "../storage/ledger.js";
import { atomicWriteFile, jsonArtifact } from "../storage/workspace-fs.js";
import { ContractError, PolicyError, type ControlMapContract, type ExploreOptions } from "../types.js";
import { sessionPath } from "./ipc.js";
import type { NetworkRecorder } from "./network-recorder.js";
import type { Projection } from "./snapshot.js";

export class DraftExport {
  private frozen?: { revision: number; map: ControlMapContract; files: Record<string, string> };
  write(ws: string, id: string, revision: number, options: ExploreOptions, inventory: Projection, recorder: NetworkRecorder, route: string) {
    const file = (...parts: string[]) => sessionPath(ws, id, ...parts);
    const dir = "export-r" + revision;
    const map_id = options.map_id ?? "explore-" + sha256Hex(id).slice(0, 16);
    const version = options.version ?? 1, build_id = options.build_id ?? "explored";
    if (this.frozen?.revision !== revision) {
      const controls = Array.from(inventory.controls.values()).sort((a, b) => a.control_id.localeCompare(b.control_id));
      if (!controls.length) throw new ContractError("NO_EXPORTABLE_CONTROLS");
      const map: ControlMapContract = {
        contract_version: "1.0.0", map_id, version, route, build_id,
        containers: Array.from(inventory.containers.values()).sort((a, b) => a.container_id.localeCompare(b.container_id)), controls
      };
      if (!validateContract("control-map", map).valid) throw new ContractError("INVALID_CONTROL_MAP");
      this.frozen = {
        revision, map, files: {
          "map.json": jsonArtifact(map), "watch-suggestions.json": jsonArtifact(recorder.suggestions()),
          "debt-candidates.json": jsonArtifact(Array.from(inventory.debt.values()).sort((a, b) => a.control_id.localeCompare(b.control_id)))
        }
      };
    }
    const { map, files } = this.frozen;
    if (map_id !== map.map_id || version !== map.version || build_id !== map.build_id) throw new PolicyError("FROZEN_EXPORT_CONFLICT");
    const manifest = { session_id: id, revision, files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256Hex(bytes)])) };
    const draft = { ...Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, JSON.parse(bytes)])), "manifest.json": manifest };
    if (!validateContract("explore-export", draft).valid) throw new ContractError("INVALID_EXPORT");
    const bundle = { ...files, "manifest.json": jsonArtifact(manifest) };
    if (existsSync(file(dir))) {
      for (const [name, bytes] of Object.entries(bundle)) {
        if (readFileSync(file(dir, name), "utf8") !== bytes) throw new PolicyError("EXPORT_INTEGRITY_ERROR");
      }
    } else {
      const stage = ".export-" + randomUUID();
      mkdirSync(file(stage), { mode: 0o700 });
      for (const [name, bytes] of Object.entries(bundle)) atomicWriteFile(file(stage, name), bytes);
      renameSync(file(stage), file(dir));
    }
    if (options.register) WorkspaceLedger.registerControlMap(ws, map);
    return { export_dir: file(dir), manifest, map_id, version, registered: !!options.register };
  }
}
