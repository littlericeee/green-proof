import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { managedPath } from "../storage/workspace-fs.js";
import { PolicyError, type ExploreOptions, type ExploreOp, type ExploreResult, type ExploreStart } from "../types.js";
import { exploreWorkspace, identifier, outcome, privateEntry, SessionQueue, startupTimeout, summary, terminal, type Ticket } from "./ipc.js";
import { destructiveUrl } from "./read-policy.js";

function inspect(q: SessionQueue) {
  const m = q.meta();
  // An unresponsive supervisor cannot own a live session indefinitely. Its
  // worker also exits on IPC disconnect. Never signal a persisted PID.
  if (!terminal(m.status) && Date.now() - m.heartbeat > (m.status === "starting" ? startupTimeout : 30000)) q.revoke("lost");
  return summary(q.meta());
}
export function listSessions(workspace: string) {
  const ws = exploreWorkspace(workspace);
  if (!existsSync(join(ws, "explore"))) return [];
  const sessions = [];
  for (const entry of readdirSync(managedPath(ws, "explore"), { withFileTypes: true })) {
    if (!entry.isDirectory() || !existsSync(join(ws, "explore", entry.name, "session.sqlite"))) continue;
    const q = new SessionQueue(ws, entry.name);
    try { sessions.push(inspect(q)); } finally { q.close(); }
  }
  return sessions.sort((a, b) => a.session_id.localeCompare(b.session_id));
}
async function wait(q: SessionQueue, ticket: Ticket) {
  const end = Date.now() + (ticket.env.op === "open" ? startupTimeout : 30000);
  do {
    const result = q.read(ticket);
    if (result) return result;
    await delay(35);
  } while (Date.now() < end);
  return q.cancelPendingOrRead(ticket);
}

export async function openSession(workspace: string, id: string, ttl: number, start: ExploreStart): Promise<ExploreResult> {
  const url = URL.parse(start.url);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || destructiveUrl(url)) return outcome("UNSAFE_URL");
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 1800000) return outcome("INVALID_IDLE_TTL", 2);
  identifier(id);
  const ws = exploreWorkspace(workspace, true);
  // Serialize capacity reservations across independent CLI invocations. This
  // database contains no formal ledger records or session capabilities.
  const lock = managedPath(ws, "explore", ".capacity.sqlite");
  try { closeSync(openSync(lock, "wx", 0o600)); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  privateEntry(lock, false);
  for (const suffix of ["-journal", "-wal", "-shm"]) managedPath(ws, "explore", ".capacity.sqlite" + suffix);
  const registry = new DatabaseSync(lock);
  let q: SessionQueue;
  try {
    registry.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const cap = process.env.GREEN_PROOF_EXPLORE_MAX_SESSIONS === "2" ? 2 : 1;
    if (listSessions(ws).filter(s => !terminal(s.status)).length >= cap) throw new PolicyError("SESSION_CAPACITY");
    const dir = managedPath(ws, "explore", id);
    if (existsSync(dir)) throw new PolicyError("SESSION_EXISTS");
    mkdirSync(dir, { mode: 0o700 });
    q = new SessionQueue(ws, id, { ttl, origin: url.origin });
    registry.exec("COMMIT");
  } finally { registry.close(); }
  try {
    const ticket = q.submit("open", {}, null, randomUUID());
    if ("code" in ticket) return ticket;
    const supervisor = fork(fileURLToPath(new URL("./supervisor.js", import.meta.url)), [id], {
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: ["--no-warnings"]
    });
    supervisor.once("error", () => { });
    await new Promise<void>((done, reject) => supervisor.send({ ws, id, start }, e => e ? reject(e) : done()));
    supervisor.unref();
    supervisor.channel?.unref();
    const result = await wait(q, ticket);
    if (result.code === 0) Object.assign(result.data, inspect(q));
    return result;
  } finally { q.close(); }
}

export async function sessionCommand(workspace: string, id: string, op: Exclude<ExploreOp, "open"> | "status", opts: ExploreOptions = {}, revision: number | null = null, requestId: string = randomUUID()) {
  const ws = exploreWorkspace(workspace);
  const q = new SessionQueue(ws, identifier(id));
  try {
    const meta = inspect(q);
    if (op === "status" || op === "close" && terminal(meta.status)) return { code: 0, data: meta };
    if (op === "close" && meta.status === "closing") return await awaitClose(q);
    const ticket = q.submit(op, opts, revision, requestId);
    if ("code" in ticket) return op === "close" && ticket.data.reason === "SESSION_UNAVAILABLE" ? await awaitClose(q) : ticket;
    const result = await wait(q, ticket);
    if (op === "close" && (result.code === 0 || result.data.reason === "SESSION_UNAVAILABLE")) return await awaitClose(q);
    return result;
  } finally { q.close(); }
}
async function awaitClose(q: SessionQueue) {
  const end = Date.now() + 10000;
  while (!terminal(q.meta().status) && Date.now() < end) await delay(25);
  return terminal(q.meta().status) ? { code: 0, data: inspect(q) } : outcome("CLOSE_TIMEOUT", 12);
}
