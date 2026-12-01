import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Browser } from "@playwright/test";
import {
  captureInteractiveAuthLogin, deleteAuthProfile, importAuthProfile, listAuthProfiles, loadAuthProfilePath,
  saveAuthProfileData, validateAuthAlias, validateExternalStorageStatePath, validateStorageState, waitForStdinEnter,
  readExternalStorageState, loadAuthProfileState
} from "../../../src/auth/store.js";
import { scanDirectoryForSanitization } from "../../../src/sanitize/scanner.js";
import { WorkspaceLedger } from "../../../src/storage/ledger.js";
import { ContractError, PolicyError } from "../../../src/types.js";

const cookie = { name: "session", value: "synthetic-cookie-value", domain: "example.test", path: "/" };
const entry = { name: "demo", value: "synthetic-local-value" };
const state = {
  cookies: [{ ...cookie, expires: 1 }, { ...cookie, expires: -1 }, cookie],
  origins: ["https://z.example.test", "https://a.example.test", "https://a.example.test"]
    .map(origin => ({ origin, localStorage: [entry] }))
};

function open(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "green-proof-auth-"));
  const ledger = new WorkspaceLedger(root);
  t.after(() => ledger.close());
  return { root, ledger };
}

test("auth aliases are bounded single path segments", t => {
  const { ledger } = open(t);
  for (const alias of ["", ".", "..", "../bad", "sub/file", "sub\\file", "C:alias", "nul\0", "a".repeat(65), "a\n"]) {
    assert.throws(() => validateAuthAlias(alias), ContractError);
    assert.throws(() => ledger.resolveAuthPath(alias), ContractError);
  }
  for (const alias of [".hidden", "A_0.z-9", "x".repeat(64)]) assert.equal(validateAuthAlias(alias), alias);
});

test("auth import atomically replaces private files and exposes only sorted metadata", t => {
  const { root, ledger } = open(t);
  const file = join(root, "supplied.json");
  writeFileSync(file, JSON.stringify(state));
  const saved = importAuthProfile(ledger, "reviewer", file);
  const path = loadAuthProfilePath(ledger, "reviewer");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), state);
  assert.deepEqual(saved, { alias: "reviewer", cookie_count: 3, expired_cookie_count: 1, origin_count: 3,
    origins: ["https://a.example.test", "https://z.example.test"], local_storage_key_count: 3,
    updated_at: statSync(path).mtime.toISOString() });
  chmodSync(path, 0o644);
  saveAuthProfileData(ledger, "reviewer", state);
  if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
  saveAuthProfileData(ledger, "admin", { cookies: [], origins: [] });
  saveAuthProfileData(ledger, ".hidden", state);
  const profiles = listAuthProfiles(ledger);
  assert.deepEqual(profiles.map(p => p.alias), ["admin", "reviewer"]);
  assert.doesNotMatch(JSON.stringify([saved, profiles]), /synthetic-(?:cookie|local)-value/);
  assert.deepEqual(deleteAuthProfile(ledger, "reviewer"), { deleted: true, alias: "reviewer" });
  assert.deepEqual(deleteAuthProfile(ledger, "reviewer"), { deleted: false, alias: "reviewer" });
  assert.throws(() => loadAuthProfilePath(ledger, "reviewer"), ContractError);
});

test("rejects malformed state and invalid JSON without echoing raw values or overwriting a profile", t => {
  const { root, ledger } = open(t);
  for (const value of [null, {}, { cookies: [], origins: {} },
    { cookies: [{ ...cookie, domain: false }], origins: [] }, { cookies: [{ ...cookie, expires: "1" }], origins: [] },
    { cookies: [], origins: [{ origin: "https://example.test", localStorage: [{}] }] },
    { cookies: [], origins: [{ origin: "https://example.test/?key=" + entry.value, localStorage: [] }] }]) {
    assert.throws(() => validateStorageState(value), error => error instanceof ContractError && !error.message.includes(entry.value));
  }
  saveAuthProfileData(ledger, "valid", state);
  const bad = join(root, "broken.json");
  writeFileSync(bad, entry.value);
  assert.throws(() => importAuthProfile(ledger, "valid", bad), error => error instanceof ContractError && !error.message.includes(entry.value));
  assert.deepEqual(JSON.parse(readFileSync(loadAuthProfilePath(ledger, "valid"), "utf8")), state);
});

test("auth access rejects directory, external and dangling target symlinks", t => {
  const { root, ledger } = open(t);
  const other = mkdtempSync(join(tmpdir(), "green-proof-separate-"));
  const file = join(other, "outside.json");
  symlinkSync(file, ledger.resolveAuthPath("link"));
  assert.throws(() => saveAuthProfileData(ledger, "link", state), PolicyError);
  assert.equal(existsSync(file), false);
  writeFileSync(file, JSON.stringify(state));
  assert.throws(() => deleteAuthProfile(ledger, "link"), PolicyError);
  assert.throws(() => loadAuthProfilePath(ledger, "link"), PolicyError);
  assert.throws(() => listAuthProfiles(ledger), PolicyError);
  assert.throws(() => validateExternalStorageStatePath(join(root, "auth", "link.json")), PolicyError);
  renameSync(join(root, "auth"), join(root, "old-auth"));
  symlinkSync(other, join(root, "auth"), "dir");
  assert.throws(() => listAuthProfiles(ledger), PolicyError);
  assert.throws(() => importAuthProfile(ledger, "outside", file), PolicyError);
  assert.throws(() => validateExternalStorageStatePath(join(root, "auth", "outside.json")), PolicyError);
  assert.throws(() => new WorkspaceLedger(root), PolicyError);
});

test("interactive capture validates before launch, waits before saving and releases only the owned context", async t => {
  const { ledger } = open(t);
  const events: string[] = [];
  const page = {
    goto: async () => events.push("goto"),
    waitForURL: async (pattern: RegExp, options: { timeout: number }) => {
      assert.ok(pattern.test("/done")); assert.equal(options.timeout, 250); events.push("matched");
    }
  };
  const browser = { newContext: async (options: object) => {
    assert.deepEqual(options, { viewport: { width: 1280, height: 800 } });
    return { newPage: async () => page, storageState: async (args: object) => {
      assert.deepEqual(args, { indexedDB: true }); events.push("capture"); return state; },
      close: async () => events.push("closed") };
  } } as unknown as Browser;
  const options = { ledger, alias: "login", url: "https://example.test", browser, timeoutMs: 250 };
  await assert.rejects(captureInteractiveAuthLogin({ ...options, url: "file:///example" }), PolicyError);
  await assert.rejects(captureInteractiveAuthLogin({ ...options, waitUrlPattern: "[" }), ContractError);
  await assert.rejects(captureInteractiveAuthLogin({ ...options, timeoutMs: 0 }), ContractError);
  const saved = await captureInteractiveAuthLogin({ ...options, waitUrlPattern: "/done$" });
  assert.equal(saved.saved, true);
  assert.deepEqual(events.splice(0), ["goto", "matched", "capture", "closed"]);
  await captureInteractiveAuthLogin({ ...options, waitForConfirm: async () => { events.push("confirm"); } });
  assert.deepEqual(events.splice(0), ["goto", "confirm", "capture", "closed"]);
  await assert.rejects(captureInteractiveAuthLogin({ ...options, waitForConfirm: async () => { throw new Error(entry.value); } }),
    error => error instanceof ContractError && !error.message.includes(entry.value));
  assert.deepEqual(events, ["goto", "closed"]);
});

test("EOF cannot confirm an interactive login or overwrite a profile", async t => {
  const { ledger } = open(t);
  const previous = saveAuthProfileData(ledger, "member", state);
  const stream = new PassThrough();
  const wait = () => { const result = waitForStdinEnter(1000, stream); stream.end(); return result; };
  const browser = { newContext: async () => ({ newPage: async () => ({ goto: async () => {} }),
    storageState: async () => ({ cookies: [], origins: [] }), close: async () => {} }) } as unknown as Browser;
  await assert.rejects(captureInteractiveAuthLogin({ ledger, alias: "member", browser, url: "https://example.test",
    waitForConfirm: wait }), /stdin closed before confirmation/);
  assert.deepEqual(listAuthProfiles(ledger), [previous]);
  await assert.rejects(waitForStdinEnter(100, stream), /Interactive login requires stdin confirmation/);
  const partial = new PassThrough();
  const incomplete = waitForStdinEnter(1000, partial);
  partial.end("unfinished line");
  await assert.rejects(incomplete, /stdin closed before confirmation/);
  const confirmed = new PassThrough();
  const pending = waitForStdinEnter(1000, confirmed);
  confirmed.end("\n");
  await pending;
});

test("validated snapshots retain IndexedDB after the source changes and keep record values out of summaries", t => {
  const { root, ledger } = open(t);
  const store = { name: "settings", keyPath: ["id"], autoIncrement: false, records: [{ value: "private-record" }], indexes: [] };
  const origin = { origin: "https://example.test", localStorage: [], indexedDB: [{ name: "app", stores: [store] }] };
  const supplied = { cookies: [], origins: [origin] };
  const path = join(root, "supplied.json");
  writeFileSync(path, JSON.stringify(supplied));
  const external = readExternalStorageState(path);
  const summary = importAuthProfile(ledger, "member", path);
  const loaded = loadAuthProfileState(ledger, "member");
  for (const snapshot of [external, loaded]) {
    writeFileSync(snapshot.path, "{}");
    assert.deepEqual(snapshot.state, supplied);
  }
  assert.doesNotMatch(JSON.stringify(summary), /private-record|settings/);
  for (const bad of [{ name: 1 }, { autoIncrement: 1 }, { keyPath: [1] }, { records: {} }, { indexes: null }]) {
    assert.throws(() => validateStorageState({ cookies: [], origins: [{ ...origin,
      indexedDB: [{ name: "app", stores: [{ ...store, ...bad }] }] }] }), ContractError);
  }
});

test("sanitization recognizes session filename variants and the repository stays clean", () => {
  const root = mkdtempSync(join(tmpdir(), "green-proof-session-scan-"));
  const names = ["storage-state.json", "storage-state-prod.json", "auth-state.json", "cookies.json", "cookies-staging.json"];
  mkdirSync(join(root, "nested", "Auth"), { recursive: true });
  names.push("nested/Auth/member.JSON");
  for (const name of names) writeFileSync(join(root, name), "{}");
  const report = scanDirectoryForSanitization(root);
  assert.equal(report.scanned_files, 0);
  assert.deepEqual(report.findings.map(f => [f.file, f.rule]), names.sort().map(n => [n, "sensitive_filename"]));
  assert.deepEqual(scanDirectoryForSanitization(process.cwd()).findings, []);
});
