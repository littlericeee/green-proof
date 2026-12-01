import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson, sha256Hex, validateContract } from "../contracts/validator.js";
import { atomicWriteFile, managedPath, resolveWorkspace } from "../storage/workspace-fs.js";
import { ContractError, PolicyError, type ExploreEnvelope, type ExploreOptions, type ExploreOp, type ExploreResult, type ExploreStatus } from "../types.js";

export const terminal = (status: ExploreStatus) => ["expired", "closed", "lost"].includes(status);
export const startupTimeout = 120_000;
export const outcome = (reason: string, code = 11): ExploreResult => ({ code, data: { reason } });
export function identifier(id: string) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(id)) throw new ContractError("INVALID_IDENTIFIER");
  return id;
}
export function privateEntry(path: string, directory: boolean) {
  const s = lstatSync(path);
  if (!(directory ? s.isDirectory() : s.isFile() && s.nlink === 1) || (process.platform !== "win32" &&
    (s.uid !== process.getuid?.() || (s.mode & 0o077) !== 0))) throw new PolicyError("INSECURE_SESSION_PATH");
}
export function exploreWorkspace(path: string, create = false) {
  const ws = resolveWorkspace(path);
  if (resolve(path) !== ws) throw new PolicyError("SYMLINK_WORKSPACE");
  for (let p = ws; ; p = dirname(p)) {
    const git = join(p, ".git");
    if (lstatSync(git, { throwIfNoEntry: false })?.isFile() || existsSync(join(git, "HEAD")) ||
      existsSync(join(p, "HEAD")) && existsSync(join(p, "objects"))) throw new PolicyError("GIT_WORKSPACE");
    if (dirname(p) === p) break;
  }
  if (create) mkdirSync(ws, { recursive: true, mode: 0o700 });
  if (existsSync(ws) && process.platform !== "win32") {
    const s = lstatSync(ws);
    if (s.uid !== process.getuid?.() || (s.mode & 0o022)) throw new PolicyError("INSECURE_WORKSPACE");
  }
  if (existsSync(ws)) {
    const root = managedPath(ws, "explore");
    if (create && !existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
    if (existsSync(root)) privateEntry(root, true);
  }
  return ws;
}
export function sessionPath(ws: string, id: string, ...parts: string[]) {
  const dir = managedPath(ws, "explore", identifier(id));
  if (!existsSync(dir)) throw new ContractError("UNKNOWN_SESSION");
  privateEntry(dir, true);
  return managedPath(ws, "explore", id, ...parts);
}

export function signature(key: Buffer, envelope: ExploreEnvelope, requestTag = ""): string {
  return createHmac("sha256", key).update(canonicalJson([envelope, requestTag])).digest("hex");
}
export function authentic(key: Buffer, env: ExploreEnvelope, tag: string, direction: ExploreEnvelope["direction"], session: string, generation: string, requestTag = "") {
  return env.direction === direction && env.session_id === session && env.generation === generation &&
    /^[a-f0-9]{64}$/.test(tag) && timingSafeEqual(Buffer.from(tag, "hex"), Buffer.from(signature(key, env, requestTag), "hex")) &&
    validateContract("explore-protocol", env).valid;
}

interface Meta {
  session_id: string; generation: string; revision: number; status: ExploreStatus; target_origin: string;
  idle_ttl_ms: number; expires: number; hard: number; heartbeat: number;
}
export function expired(m: Meta, now = Date.now()) {
  return now >= m.hard || (m.status !== "acting" && now >= m.expires);
}
export function summary(m: Meta) {
  return {
    session_id: m.session_id, revision: m.revision, status: m.status, target_origin: m.target_origin, idle_ttl_ms: m.idle_ttl_ms,
    expires_at: new Date(Math.min(m.expires, m.hard)).toISOString(), hard_expires_at: new Date(m.hard).toISOString()
  };
}
export interface Ticket { env: ExploreEnvelope; tag: string }
export class SessionQueue {
  readonly db: DatabaseSync;
  readonly key?: Buffer;
  private readonly consumed = new Set<string>();
  constructor(readonly ws: string, readonly id: string, create?: { origin: string; ttl: number }) {
    const file = sessionPath(ws, id, "session.sqlite");
    for (const suffix of ["-journal", "-shm", "-wal"]) sessionPath(ws, id, "session.sqlite" + suffix);
    const token = sessionPath(ws, id, "capability.key");
    if (create) {
      if (existsSync(file) || existsSync(token)) throw new PolicyError("SESSION_EXISTS");
      atomicWriteFile(token, randomBytes(32));
      atomicWriteFile(file, Buffer.alloc(0));
    }
    privateEntry(file, false);
    try {
      privateEntry(token, false);
      this.key = readFileSync(token);
      if (this.key.length !== 32) throw new PolicyError("INVALID_CAPABILITY");
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    this.db = new DatabaseSync(file, { enableDoubleQuotedStringLiterals: false });
    this.db.exec("PRAGMA busy_timeout=4000; PRAGMA trusted_schema=OFF;");
    if (create) {
      this.db.exec(`CREATE TABLE session_meta(session_id TEXT PRIMARY KEY,generation TEXT,revision INTEGER,status TEXT,target_origin TEXT,
        idle_ttl_ms INTEGER,expires INTEGER,hard INTEGER,heartbeat INTEGER);
        CREATE TABLE commands(id TEXT PRIMARY KEY, fingerprint TEXT, envelope TEXT, tag TEXT, state TEXT);
        CREATE TABLE responses(id TEXT PRIMARY KEY, envelope TEXT, tag TEXT);`);
      const now = Date.now();
      this.db.prepare("INSERT INTO session_meta VALUES(?,?,0,'starting',?,?,?,?,?)")
        .run(id, randomUUID(), create.origin, create.ttl, now + startupTimeout, now + 3600000, now);
    }
  }
  meta(): Meta { return this.db.prepare("SELECT * FROM session_meta").get() as unknown as Meta; }
  transaction<T>(f: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = f(); this.db.exec("COMMIT"); return value; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  submit(op: ExploreOp, payload: ExploreOptions, revision: number | null, id: string): Ticket | ExploreResult {
    const env: ExploreEnvelope = {
      protocol_version: 1, session_id: this.id, generation: this.meta().generation, request_id: identifier(id),
      expected_revision: revision, op, direction: "command", payload
    };
    if (!validateContract("explore-protocol", env).valid) return outcome("INVALID_COMMAND", 2);
    return this.transaction(() => {
      const m = this.meta();
      if (m.generation !== env.generation) return outcome("SESSION_UNAVAILABLE");
      const fingerprint = sha256Hex(canonicalJson([op, revision, payload]));
      const old = this.db.prepare("SELECT * FROM commands WHERE id=?").get(id);
      if (old && old.fingerprint !== fingerprint) return outcome("CONFLICTING_REQUEST_ID");
      if (old?.state === "unknown") return outcome("OUTCOME_UNKNOWN", 12);
      if (!this.key || terminal(m.status) || m.status === "closing") return outcome("SESSION_UNAVAILABLE");
      if (old) return { env, tag: signature(this.key, env) };
      if (op !== "close" && (Number(this.db.prepare("SELECT count(*) AS n FROM commands").get()!.n) >= 2048 ||
        Number(this.db.prepare("SELECT count(*) AS n FROM commands WHERE state IN ('pending','claimed')").get()!.n) >= 32)) return outcome("QUEUE_FULL");
      const tag = signature(this.key, env);
      this.db.prepare("INSERT INTO commands VALUES(?,?,?,?, 'pending')").run(id, fingerprint, canonicalJson(env), tag);
      return { env, tag };
    });
  }
  claim(liveRevision: number, snapshot?: () => unknown): Ticket | undefined {
    return this.transaction(() => {
      const m = this.meta();
      if (!this.key || terminal(m.status) || m.status === "closing" || expired(m)) return;
      const row = this.db.prepare("SELECT * FROM commands WHERE state='pending' ORDER BY rowid LIMIT 1").get();
      if (!row) return;
      let env: ExploreEnvelope | undefined;
      try { env = JSON.parse(String(row.envelope)); } catch { /* reject */ }
      if (!env || row.id !== env.request_id || this.consumed.has(env.request_id) ||
        !authentic(this.key, env, String(row.tag), "command", this.id, m.generation) ||
        this.db.prepare("SELECT 1 FROM responses WHERE id=?").get(String(row.id))) {
        this.db.prepare("UPDATE commands SET state='rejected' WHERE id=?").run(row.id!); return;
      }
      const ticket = { env, tag: String(row.tag) };
      this.consumed.add(env.request_id);
      this.db.prepare("UPDATE commands SET state='claimed' WHERE id=?").run(env.request_id);
      if (env.expected_revision !== null && (env.expected_revision !== m.revision || m.revision !== liveRevision)) {
        this.store(ticket, {
          code: 11, data: {
            reason: "STALE_REF", revision: liveRevision, snapshot_id: liveRevision,
            snapshot: snapshot?.(), blocked_requests: [], watch_suggestions: []
          }
        }); return;
      }
      if (env.op !== "open" && env.op !== "close") {
        this.db.prepare("UPDATE session_meta SET status='acting',expires=min(hard,?)").run(Date.now() + m.idle_ttl_ms);
      }
      return ticket;
    });
  }
  private store(ticket: Ticket, result: ExploreResult) {
    const env: ExploreEnvelope = { ...ticket.env, direction: "response", payload: result };
    this.db.prepare("INSERT INTO responses VALUES(?,?,?)").run(env.request_id, canonicalJson(env), signature(this.key!, env, ticket.tag));
    this.db.prepare("UPDATE commands SET state='done' WHERE id=?").run(env.request_id);
  }
  finish(ticket: Ticket, result: ExploreResult, revision: number) {
    return this.transaction(() => {
      const m = this.meta();
      if (ticket.env.generation !== m.generation || terminal(m.status) || m.status === "closing") return false;
      this.store(ticket, result);
      const closing = ticket.env.op === "close";
      this.db.prepare("UPDATE session_meta SET revision=?,status=?,expires=min(hard,?)").run(revision,
        closing ? "closing" : "ready", closing ? m.expires : Date.now() + m.idle_ttl_ms);
      return true;
    });
  }
  read(ticket: Ticket): ExploreResult | undefined {
    const row = this.db.prepare("SELECT * FROM responses WHERE id=?").get(ticket.env.request_id);
    if (row && this.key) {
      let env: ExploreEnvelope;
      try { env = JSON.parse(String(row.envelope)); } catch { return outcome("INVALID_RESPONSE"); }
      if (!env || typeof env !== "object") return outcome("INVALID_RESPONSE");
      if (env.request_id !== ticket.env.request_id || env.op !== ticket.env.op || env.expected_revision !== ticket.env.expected_revision ||
        !authentic(this.key, env, String(row.tag), "response", this.id, ticket.env.generation, ticket.tag)) return outcome("INVALID_RESPONSE");
      return env.payload as ExploreResult;
    }
    const state = this.db.prepare("SELECT state FROM commands WHERE id=?").get(ticket.env.request_id)?.state;
    if (state === "cancelled") return outcome("COMMAND_TIMEOUT", 12);
    if (state === "unknown") return outcome("OUTCOME_UNKNOWN", 12);
    if (state === "rejected") return outcome("UNAUTHENTICATED_COMMAND");
    if (terminal(this.meta().status)) return outcome("SESSION_UNAVAILABLE", 12);
  }
  cancelPendingOrRead(ticket: Ticket): ExploreResult {
    return this.transaction(() => {
      const id = ticket.env.request_id;
      if (this.db.prepare("SELECT 1 FROM responses WHERE id=?").get(id)) return this.read(ticket) ?? outcome("INVALID_RESPONSE");
      const { changes } = this.db.prepare("UPDATE commands SET state='cancelled' WHERE id=? AND tag=? AND state='pending'")
        .run(id, ticket.tag);
      if (changes) return outcome("COMMAND_TIMEOUT", 12);
      const row = this.db.prepare("SELECT state FROM commands WHERE id=? AND tag=?").get(id, ticket.tag);
      return row?.state === "claimed" ? outcome("OUTCOME_UNKNOWN", 12) : this.read(ticket) ?? outcome("SESSION_UNAVAILABLE", 12);
    });
  }
  revoke(status: "closed" | "lost" | "expired") {
    this.transaction(() => {
      if (!terminal(this.meta().status)) {
        const claimed = this.db.prepare("SELECT * FROM commands WHERE state='claimed'").all();
        for (const row of claimed) {
          let env: ExploreEnvelope;
          try { env = JSON.parse(String(row.envelope)); } catch { continue; }
          if (this.key && authentic(this.key, env, String(row.tag), "command", this.id, this.meta().generation))
            this.store({ env, tag: String(row.tag) }, outcome("OUTCOME_UNKNOWN", 12));
          this.db.prepare("UPDATE commands SET state='unknown' WHERE id=?").run(row.id!);
        }
        this.db.prepare("UPDATE session_meta SET status=?,generation=?").run(status, randomUUID());
      }
      const token = sessionPath(this.ws, this.id, "capability.key");
      try { unlinkSync(token); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    });
  }
  close() { this.db.close(); }
}
