import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, unlinkSync
} from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { canonicalJson, sha256Hex } from "../contracts/validator.js";
import type { BrowserContext } from "@playwright/test";
import { atomicWriteJson, type WorkspaceLedger } from "../storage/ledger.js";
import { validateWorkspaceId } from "../storage/identifiers.js";
import { ContractError, PolicyError, type AuthProfileSummary, type CaptureAuthLoginOptions, type PlaywrightStorageState, type RunPlanContract } from "../types.js";

export function validateAuthAlias(alias: string): string {
  return validateWorkspaceId(alias, "auth alias");
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeOrigin(value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.origin === "null" || url.username || url.password ||
      url.href !== url.origin + "/") throw new ContractError("Invalid storageState origin");
  return url.origin;
}

export function validateStorageState(value: unknown): PlaywrightStorageState {
  if (!record(value) || !Array.isArray(value.cookies) || !Array.isArray(value.origins)) {
    throw new ContractError("storageState requires cookies and origins arrays");
  }
  for (const cookie of value.cookies) {
    if (!record(cookie) || ["name", "value", "domain", "path"].some(key => typeof cookie[key] !== "string") ||
        (cookie.expires !== undefined && !Number.isFinite(cookie.expires)) ||
        (cookie.httpOnly !== undefined && typeof cookie.httpOnly !== "boolean") ||
        (cookie.secure !== undefined && typeof cookie.secure !== "boolean") ||
        (cookie.sameSite !== undefined && cookie.sameSite !== "Strict" && cookie.sameSite !== "Lax" && cookie.sameSite !== "None")) {
      throw new ContractError("Invalid storageState cookie");
    }
  }
  for (const origin of value.origins) {
    if (!record(origin) || !Array.isArray(origin.localStorage) || !origin.localStorage.every(
      item => record(item) && typeof item.name === "string" && typeof item.value === "string"
    )) throw new ContractError("Invalid storageState localStorage");
    safeOrigin(origin.origin);
    if (origin.indexedDB !== undefined && !(Array.isArray(origin.indexedDB) && origin.indexedDB.every(
      db => record(db) && typeof db.name === "string" && (db.version === undefined || (Number.isSafeInteger(db.version) && Number(db.version) > 0)) &&
        Array.isArray(db.stores) && db.stores.every(
        store => record(store) && typeof store.name === "string" && typeof store.autoIncrement === "boolean" &&
          (store.keyPath === undefined || typeof store.keyPath === "string" ||
            (Array.isArray(store.keyPath) && store.keyPath.every(key => typeof key === "string"))) &&
          (store.keyPathArray === undefined || (Array.isArray(store.keyPathArray) && store.keyPathArray.every(key => typeof key === "string"))) &&
          Array.isArray(store.records) && Array.isArray(store.indexes)
      )
    ))) throw new ContractError("Invalid storageState indexedDB");
  }
  return value as unknown as PlaywrightStorageState;
}

export function summarizeAuthProfile(alias: string, state: PlaywrightStorageState, updatedAt: string): AuthProfileSummary {
  validateAuthAlias(alias);
  validateStorageState(state);
  const now = Date.now();
  return {
    alias, cookie_count: state.cookies.length,
    expired_cookie_count: state.cookies.filter(({ expires }) => typeof expires === "number" && expires > 0 && expires * 1000 <= now).length,
    origin_count: state.origins.length,
    origins: [...new Set(state.origins.map(entry => safeOrigin(entry.origin)))].sort(),
    local_storage_key_count: state.origins.reduce((count, entry) => count + entry.localStorage.length, 0),
    updated_at: updatedAt
  };
}

function readState(filePath: string) {
  const path = resolve(filePath);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink() || realpathSync(dirname(path)) !== dirname(path)) {
      throw new PolicyError("Auth storageState path must not follow a symlink");
    }
    if (!stat.isFile()) throw new ContractError("Expected a regular storageState file");
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile()) throw new ContractError("Expected a regular storageState file");
      const state = validateStorageState(JSON.parse(readFileSync(fd, "utf8")));
      return { path, state, updatedAt: opened.mtime.toISOString() };
    } finally { closeSync(fd); }
  } catch (error) {
    if (error instanceof PolicyError || error instanceof ContractError) throw error;
    // JSON and filesystem diagnostics may include fragments of session data.
    throw new ContractError("Cannot read a valid storageState JSON file");
  }
}

export function validateExternalStorageStatePath(filePath: string): string {
  return readExternalStorageState(filePath).path;
}

export function readExternalStorageState(filePath: string): { path: string; state: PlaywrightStorageState } {
  const { path, state } = readState(filePath);
  return { path, state };
}

export function loadAuthProfileState(ledger: WorkspaceLedger, alias: string) {
  return readExternalStorageState(ledger.resolveAuthPath(alias));
}

// Older imported profiles can omit cookie defaults required by the browser API.
export function browserStorageState(state?: PlaywrightStorageState) {
  if (state === undefined) return undefined;
  validateStorageState(state);
  const origins = state.origins.map(origin => !origin.indexedDB ? origin : { ...origin,
    indexedDB: origin.indexedDB.map(db => ({ ...db, version: db.version ?? 1, stores: db.stores.map(store => {
      if (!Array.isArray(store.keyPath)) return store;
      const { keyPath, ...rest } = store;
      return { ...rest, keyPathArray: keyPath };
    }) }))
  });
  return { origins, cookies: state.cookies.map(cookie => ({
    ...cookie, expires: cookie.expires ?? -1, httpOnly: cookie.httpOnly ?? false,
    secure: cookie.secure ?? false, sameSite: cookie.sameSite ?? "Lax"
  })) };
}

export interface RunAuthOptions {
  authAlias?: string;
  storageStatePath?: string;
  storageState?: PlaywrightStorageState;
}

export function authFingerprint(target: string, state: PlaywrightStorageState): string | undefined {
  const url = new URL(target);
  const cookies = state.cookies.filter(cookie => {
    const domain = cookie.domain.toLowerCase();
    const matches = url.hostname === domain || (domain.startsWith(".") &&
      (url.hostname === domain.slice(1) || url.hostname.endsWith(domain)));
    return matches && (!cookie.secure || url.protocol === "https:") && !cookie.partitionKey &&
      (cookie.expires == null || cookie.expires === -1 || cookie.expires * 1000 > Date.now());
  }).map(c => canonicalJson([c.domain.toLowerCase(), c.path, c.name, c.value])).sort();
  const origins = state.origins.filter(o => o.origin === url.origin).flatMap(o => [
    ...o.localStorage.map(item => canonicalJson(item)), ...(o.indexedDB ?? []).map(db => canonicalJson(db))
  ]).sort();
  if (cookies.length || origins.length) return sha256Hex(canonicalJson([url.origin, cookies, origins]));
}

export function checkRunAuth(plan: RunPlanContract, options: RunAuthOptions): void {
  if (options.authAlias !== undefined && options.authAlias !== plan.account_alias) {
    throw new PolicyError("Auth alias must match the approved RunPlan.account_alias");
  }
  if (options.storageStatePath !== undefined || (options.storageState !== undefined && options.authAlias === undefined)) {
    if (!["sandbox_fixed", "readonly_session"].includes(plan.authorization.scope_mode)) {
      throw new PolicyError("External storageState requires sandbox_fixed or readonly_session; use the approved account alias");
    }
  }
}

export function resolveRunAuth(ledger: WorkspaceLedger, plan: RunPlanContract, options: RunAuthOptions) {
  checkRunAuth(plan, options);
  if (options.authAlias !== undefined) {
    const profile = loadAuthProfileState(ledger, options.authAlias).state;
    if (options.storageState !== undefined && !isDeepStrictEqual(options.storageState, profile)) {
      throw new PolicyError("Storage state does not match the approved account profile");
    }
    return browserStorageState(profile);
  }
  if (options.storageState !== undefined) return browserStorageState(structuredClone(options.storageState));
  if (options.storageStatePath !== undefined) return browserStorageState(readExternalStorageState(options.storageStatePath).state);
  return undefined;
}

export function saveAuthProfileData(ledger: WorkspaceLedger, alias: string, state: PlaywrightStorageState): AuthProfileSummary {
  const path = ledger.resolveAuthPath(alias);
  atomicWriteJson(path, validateStorageState(state));
  return summarizeAuthProfile(alias, state, lstatSync(path).mtime.toISOString());
}

export function importAuthProfile(ledger: WorkspaceLedger, alias: string, sourceFilePath: string): AuthProfileSummary {
  validateAuthAlias(alias);
  return saveAuthProfileData(ledger, alias, readState(sourceFilePath).state);
}

export function loadAuthProfilePath(ledger: WorkspaceLedger, alias: string): string {
  return validateExternalStorageStatePath(ledger.resolveAuthPath(alias));
}

export function listAuthProfiles(ledger: WorkspaceLedger): AuthProfileSummary[] {
  return readdirSync(ledger.resolveAuthDirectory())
    .filter(name => !name.startsWith(".") && name.endsWith(".json"))
    .map(name => name.slice(0, -5)).sort()
    .map(alias => {
      const { state, updatedAt } = readState(ledger.resolveAuthPath(alias));
      return summarizeAuthProfile(alias, state, updatedAt);
    });
}

export function deleteAuthProfile(ledger: WorkspaceLedger, alias: string): { deleted: boolean; alias: string } {
  const path = ledger.resolveAuthPath(alias);
  try { unlinkSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { deleted: false, alias };
    throw error;
  }
  return { deleted: true, alias };
}

export function waitForStdinEnter(timeout: number, stdin: Readable = process.stdin): Promise<void> {
  process.stderr.write("Complete the login in the browser, then press Enter.\n");
  if (stdin.readableEnded || stdin.destroyed) {
    return Promise.reject(new ContractError("Interactive login requires stdin confirmation (or pass --wait-url)"));
  }
  return new Promise((accept, reject) => {
    const input = createInterface({ input: stdin });
    const timer = setTimeout(() => {
      reject(new ContractError("Timed out waiting for login confirmation"));
      input.close();
    }, timeout);
    input.once("line", () => {
      // readline emits a final partial line when a pipe reaches EOF without Enter.
      if (!stdin.readableEnded) accept();
      input.close();
    });
    input.once("close", () => {
      clearTimeout(timer);
      reject(new ContractError("Login cancelled: stdin closed before confirmation"));
    });
  });
}

export async function captureInteractiveAuthLogin(options: CaptureAuthLoginOptions): Promise<AuthProfileSummary & { saved: true }> {
  const { ledger, alias, waitUrlPattern, timeoutMs = 120_000 } = options;
  ledger.resolveAuthPath(alias);
  const url = URL.parse(options.url);
  if (!url || !["http:", "https:"].includes(url.protocol)) throw new PolicyError("Login URL must use HTTP or HTTPS");
  let pattern: RegExp | undefined;
  try { if (waitUrlPattern !== undefined) pattern = new RegExp(waitUrlPattern); }
  catch { throw new ContractError("Invalid login URL regular expression"); }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new ContractError("Invalid login timeout in milliseconds");
  }
  const browser = options.browser ?? await (await import("@playwright/test")).chromium.launch({ headless: options.headless ?? false });
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    let state: PlaywrightStorageState;
    try {
      const page = await context.newPage();
      await page.goto(url.href, { timeout: timeoutMs, waitUntil: "domcontentloaded" });
      if (pattern !== undefined) await page.waitForURL(pattern, { timeout: timeoutMs });
      else await (options.waitForConfirm ? options.waitForConfirm() : waitForStdinEnter(timeoutMs));
      state = await context.storageState({ indexedDB: true });
    } catch (error) {
      if (error instanceof ContractError) throw error;
      throw new ContractError("Login did not complete or its storageState could not be captured");
    }
    return { saved: true, ...saveAuthProfileData(ledger, alias, state) };
  } finally {
    try { await context?.close(); }
    finally { if (!options.browser) await browser.close(); }
  }
}
