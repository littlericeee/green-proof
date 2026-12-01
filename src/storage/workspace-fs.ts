import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveContractsDir } from "../contracts/validator.js";
import { PolicyError } from "../types.js";

export function atomicWriteFile(targetPath: string, content: string | Buffer): void {
  const directory = dirname(targetPath);
  mkdirSync(directory, { recursive: true });
  const temp = join(directory, `.${basename(targetPath)}.${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, targetPath);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
}

export function atomicWriteText(targetPath: string, content: string): void {
  atomicWriteFile(targetPath, content);
}

export function jsonArtifact(data: unknown): string {
  const json = JSON.stringify(data, null, 2);
  if (json === undefined) throw new TypeError("Expected a JSON value");
  return `${json}\n`;
}

export function atomicWriteJson(targetPath: string, data: unknown): void {
  atomicWriteText(targetPath, jsonArtifact(data));
}

export function resolveWorkspace(path: string): string {
  if (!path.trim()) throw new Error("An external workspace path is required");
  const absolute = resolve(path);
  let ancestor = absolute;
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const workspace = resolve(realpathSync(ancestor), relative(ancestor, absolute));
  const repoRoot = realpathSync(dirname(resolveContractsDir()));
  const fromRepo = relative(repoRoot, workspace);
  if (fromRepo === "" || (!isAbsolute(fromRepo) && fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`))) {
    throw new Error("Workspace must be outside the Green Proof repository");
  }
  return workspace;
}

export function assertPathSegment(segment: string): void {
  if (!segment || segment === "." || segment === ".." || /[\\/:\x00]/.test(segment)) {
    throw new PolicyError(`Invalid workspace path segment: ${JSON.stringify(segment)}`);
  }
}

function rejectSymlink(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new PolicyError(`Managed workspace path must not be a symlink: ${path}`);
}

export function managedPath(workspace: string, ...segments: string[]): string {
  let current = workspace;
  if (realpathSync(current) !== current) throw new PolicyError("Managed workspace path changed to a symlink");
  for (const segment of segments) {
    assertPathSegment(segment);
    current = join(current, segment);
    rejectSymlink(current);
  }
  return current;
}
