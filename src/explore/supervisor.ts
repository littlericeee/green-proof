import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { BrowserServer } from "@playwright/test";
import { expired, SessionQueue } from "./ipc.js";
import type { ExploreStart } from "../types.js";

async function supervise({ ws, id, start }: { ws: string; id: string; start: ExploreStart }) {
  // Bootstrap arrives over the one-use parent pipe. Subsequent CLI processes
  // communicate solely through the authenticated session queue.
  process.disconnect?.();
  const q = new SessionQueue(ws, id);
  let server: BrowserServer | undefined, worker: ChildProcess | undefined;
  let ending: "closed" | "expired" | "lost" | undefined;
  let launching = true;
  async function finish() {
    if (launching) return;
    clearInterval(clock);
    if (worker?.connected) worker.disconnect();
    if (server) {
      const owned = server;
      const timeout = setTimeout(() => { void owned.kill().catch(() => {}); }, 3000);
      try { await owned.close().catch(() => owned.kill()); }
      finally { clearTimeout(timeout); }
    }
    if (worker && worker.exitCode === null && worker.signalCode === null) {
      const child = worker;
      await new Promise<void>(done => {
        const timeout = setTimeout(() => { child.kill("SIGKILL"); }, 2500);
        child.once("exit", () => { clearTimeout(timeout); done(); });
        if (child.exitCode !== null || child.signalCode !== null) { clearTimeout(timeout); done(); }
      });
    }
    q.revoke(ending ?? "lost");
    q.close();
    process.exit(0);
  }
  function shutdown(status: "closed" | "expired" | "lost") {
    if (ending) return;
    ending = status;
    q.db.exec("UPDATE session_meta SET status='closing'");
    void finish().catch(() => process.exit(1));
  }
  const clock = setInterval(() => {
    const m = q.meta();
    if (ending) return;
    if (m.status === "closing") return shutdown("closed");
    if (expired(m)) return shutdown("expired");
    q.db.prepare("UPDATE session_meta SET heartbeat=?").run(Date.now());
  }, 150);
  process.on("SIGTERM", () => shutdown("closed"));
  process.on("SIGINT", () => shutdown("closed"));
  try {
    // The supervisor owns the browser process handle even if the worker is
    // killed between dispatch and commit. No PID read from disk is signalled.
    worker = fork(fileURLToPath(new URL("./worker.js", import.meta.url)), [], { stdio: ["ignore", "ignore", "ignore", "ipc"], execArgv: ["--no-warnings"] });
    worker.on("message", msg => { if (msg === "closed" || msg === "lost") shutdown(msg); });
    worker.once("exit", () => { if (!ending) shutdown(q.meta().status === "closing" ? "closed" : "lost"); });
    worker.once("error", () => shutdown("lost"));
    const { chromium } = await import("@playwright/test");
    server = await chromium.launchServer({
      host: "127.0.0.1", headless: !start.headed, timeout: 30000,
      args: ["--no-zygote", "--disable-background-networking", "--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
    });
    launching = false;
    if (ending) return await finish();
    server.on("close", () => shutdown("lost"));
    worker.send({ ws, id, start, endpoint: server.wsEndpoint() });
  } catch {
    launching = false;
    if (ending) await finish(); else shutdown("lost");
  }
}
if (process.send) process.once("message", boot => { void supervise(boot as Parameters<typeof supervise>[0]).catch(() => process.exit(1)); });
