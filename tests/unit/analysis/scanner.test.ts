import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scanDirectoryForSanitization } from "../../../src/sanitize/scanner.js";

function fixture() {
  return mkdtempSync(join(tmpdir(), "green-proof-sanitize-"));
}

test("reports sensitive filenames without reading their contents", t => {
  const dir = fixture();
  const names = [".env", ".env.local", ".env.production", "server.pem", "server.key", "id_rsa", "cookies.json", "storage-state.json"];
  for (const name of names) writeFileSync(join(dir, name), "DO NOT READ");
  symlinkSync(join(dir, "missing"), join(dir, "linked.pem"));
  const reads = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  const report = (() => {
    try {
      return scanDirectoryForSanitization(dir, { blocklist: ["do not read"] });
    } finally {
      reads.mock.restore();
      syncBuiltinESMExports();
    }
  })();
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(report.clean, false);
  assert.equal(report.scanned_files, 0);
  assert.deepEqual(report.findings.map(finding => finding.file).sort(), [...names, "linked.pem"].sort());
  assert.ok(report.findings.every(finding => finding.line === undefined && finding.severity === "error"));
  assert.doesNotMatch(JSON.stringify(report), /DO NOT READ/i);
});

test("scans safe env examples and skips excluded directories, binaries, and symlinks", () => {
  const dir = fixture();
  for (const name of [".env.example", ".env.test"]) {
    writeFileSync(join(dir, name), "HOST=localhost\nBASE=http://127.0.0.1\nBIND=0.0.0.0\n");
  }
  for (const directory of ["node_modules", ".git", "dist", ".green-proof-ws"]) {
    mkdirSync(join(dir, directory));
    writeFileSync(join(dir, directory, ".env"), "blocked");
  }
  for (const extension of ["png", "jpg", "jpeg", "gif", "webp", "ico", "sqlite", "db", "zip", "woff", "woff2"]) {
    writeFileSync(join(dir, `sample.${extension}`), "blocked");
  }
  symlinkSync(dir, join(dir, "loop"));
  const report = scanDirectoryForSanitization(dir, { blocklist: ["blocked"] });
  assert.equal(report.clean, true);
  assert.equal(report.scanned_files, 2);
  assert.ok(report.skipped_files >= 12);
  assert.deepEqual(report.findings, []);
});

test("reports line-level violations without echoing credentials or blocked values", () => {
  const dir = fixture();
  const blocked = "Synthetic Blocked Word";
  const lines = [
    [10, 11, 12, 13].join(".") + ".",
    [172, 16, 0, 1].join("."),
    [172, 31, 255, 255].join("."),
    [192, 168, 1, 1].join("."),
    ["/Users", "fixture", "file"].join("/"),
    ["/home", "fixture", "file"].join("/"),
    ["C:", "Users", "Fixture User", "file"].join("\\"),
    ["/mnt/c/Users", "fixture", "file"].join("/"),
    "AKIA" + "S".repeat(16),
    "ghp_" + "g".repeat(20),
    "sk-" + "x".repeat(20),
    "Bearer " + "a".repeat(24),
    ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" "),
    blocked.toUpperCase(),
    "127.0.0.1, 0.0.0.0, localhost",
    [172, 32, 0, 1].join("."),
    [10, 999, 0, 1].join(".")
  ];
  writeFileSync(join(dir, "fixture.txt"), lines.join("\n"));
  const report = scanDirectoryForSanitization(dir, { blocklist: [blocked, ""] });
  assert.equal(report.clean, false);
  assert.equal(report.scanned_files, 1);
  assert.deepEqual(report.findings.map(finding => finding.line), Array.from({ length: 14 }, (_, i) => i + 1));
  assert.ok(report.findings.every(finding => finding.file === "fixture.txt" && finding.severity === "error"));
  for (const finding of report.findings) assert.ok(!finding.excerpt.includes(lines[finding.line! - 1]!));
});
