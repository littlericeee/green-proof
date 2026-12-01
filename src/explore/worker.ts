import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { setTimeout as delay } from "node:timers/promises";
import { validateContract } from "../contracts/validator.js";
import { browserStorageState, readExternalStorageState, validateAuthAlias } from "../auth/store.js";
import { installOriginGuard } from "../runner/origin-guard.js";
import { captureSetOfMark } from "../runner/som.js";
import { atomicWriteJson, managedPath } from "../storage/workspace-fs.js";
import { ContractError, PolicyError, type ExploreOptions, type ExploreResult, type ExploreStart } from "../types.js";
import { inspectControl } from "./action-guard.js";
import { DraftExport } from "./export.js";
import { outcome, SessionQueue, sessionPath, summary, type Ticket } from "./ipc.js";
import { NetworkRecorder } from "./network-recorder.js";
import { routeShape } from "./privacy.js";
import { Projection } from "./snapshot.js";

interface Boot { ws: string; id: string; endpoint: string; start: ExploreStart }
async function run({ ws, id, endpoint, start }: Boot) {
  let browser: Browser | undefined, context: BrowserContext | undefined, stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    try { await context?.close(); } finally { await browser?.close(); }
  };
  process.once("disconnect", () => {
    void stop().finally(() => {
      try {
        if (!["closing", "closed", "lost", "expired"].includes(q.meta().status)) q.revoke("lost");
      } finally { process.exit(0); }
    });
  });
  process.once("SIGTERM", () => { void stop().finally(() => process.exit(0)); });
  const q = new SessionQueue(ws, id);
  // Compile schemas before entering the first SQLite claim transaction.
  validateContract("explore-protocol", {});
  let revision = 0;
  const origin = new URL(start.url).origin;
  const guard = { mode: "explore_readonly" as const, origin, entry: start.url, strict: start.strictSameOrigin, policy: start.policy };
  const blocked: string[] = [];
  let recorder: NetworkRecorder, view!: Projection, page: Page;
  const drafts = new DraftExport();
  const marks = new Map<number, { ref: string; x: number; y: number; revision: number; scope: import("@playwright/test").ElementHandle<Element> }>();
  let captured: { revision: number; scope?: string; result: ExploreResult } | undefined;
  async function operate(ticket: Ticket): Promise<ExploreResult> {
    const { op } = ticket.env, opts = ticket.env.payload as ExploreOptions;
    const fields = () => ({ revision, snapshot_id: revision });
    if (op === "open") {
      if (revision !== 0) return outcome("SESSION_ALREADY_OPEN");
      const auth = start.authAlias ? managedPath(ws, "auth", validateAuthAlias(start.authAlias) + ".json") : start.storageState;
      const state = auth ? browserStorageState(readExternalStorageState(auth).state) : undefined;
      browser = await chromium.connect(endpoint);
      context = await browser.newContext({ storageState: state, serviceWorkers: "block", acceptDownloads: false, viewport: { width: 1280, height: 800 } });
      page = await context.newPage();
      await installOriginGuard(context, page, origin, [], blocked, undefined, guard);
      recorder = new NetworkRecorder(page, guard);
      const res = await page.goto(start.url, { waitUntil: "domcontentloaded", timeout: 15000 });
      if (res?.status() === 401 || res?.status() === 403) return outcome("AUTH_REQUIRED");
      await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => { });
      if (recorder.requiresAuth(0)) return outcome("AUTH_REQUIRED");
      view = new Projection(page, origin, start.strictRedaction ? start.policy?.static_terms ?? [] : undefined);
      const snapshot = await view.capture(++revision);
      return { code: 0, data: { ...summary(q.meta()), status: "ready", ...fields(), snapshot, blocked_requests: blocked.splice(0) } };
    }
    if (op === "close") return { code: 0, data: { session_id: id, status: "closed" } };
    if (op === "snapshot") {
      const next = opts.cursor ? revision : revision + 1;
      const snapshot = await view.capture(next, opts);
      if (!opts.cursor) marks.clear();
      revision = next;
      return { code: 0, data: { ...fields(), snapshot } };
    }
    if (op === "export") return { code: 0, data: { ...fields(), ...drafts.write(ws, id, revision, opts, view, recorder, routeShape(new URL(page.url()))) } };
    if (op === "som") {
      if (captured?.revision === revision) return captured.scope === opts.scope ? captured.result : outcome("FROZEN_SCOPE_CONFLICT");
      const main = page.locator("main:visible,[role=main]:visible");
      const scope = opts.scope ? (await view.current(opts.scope))?.element :
        await main.count() === 1 ? await main.elementHandle() : undefined;
      if (!scope || !await scope.evaluate(el => el.matches('main,nav,dialog,section,[role=main],[role=dialog],[role=tabpanel],[role=region],[role=tree]')))
        return outcome("SCOPE_REQUIRED");
      const image = sessionPath(ws, id, "som-" + revision + ".png");
      const result = await captureSetOfMark(page, {
        privateScope: scope as import("@playwright/test").ElementHandle<HTMLElement>,
        privateLabels: view.privateLabels(), outputPath: image, validateOutputPath: () => sessionPath(ws, id, "som-" + revision + ".png")
      });
      marks.clear();
      const candidates = [];
      const offset = result.offset!;
      for (const c of result.candidates) {
        const x = c.bbox.x + c.bbox.width / 2, y = c.bbox.y + c.bbox.height / 2;
        for (const [ref, item] of view.refs) {
          const hit = await item.element.evaluate((el, { x, y, scope }) => scope.contains(el) && el.contains(document.elementFromPoint(x, y)), { x, y, scope });
          if (hit && ["link", "button", "tab", "treeitem", "textbox", "searchbox"].includes(item.info.role)) {
            marks.set(c.mark_id, { ref, x, y, revision, scope });
            candidates.push({ mark_id: c.mark_id, role: item.info.role, bbox: { ...c.bbox, x: c.bbox.x - offset.x, y: c.bbox.y - offset.y } });
            break;
          }
        }
      }
      const manifest = { revision, coordinate_space: "cropped_css_pixels", image_sha256: result.annotated_image_sha256, candidates };
      const path = sessionPath(ws, id, "som-" + revision + ".json");
      atomicWriteJson(path, manifest);
      const response = { code: 0, data: { ...fields(), image_path: image, manifest_path: path, ...manifest } };
      captured = { revision, scope: opts.scope, result: response };
      return response;
    }
    const mark = opts.mark_id === undefined ? undefined : marks.get(opts.mark_id);
    if (opts.mark_id !== undefined && mark?.revision !== revision) return outcome("STALE_REF");
    if (!opts.action || opts.ref && opts.mark_id !== undefined || (opts.action === "filter") !== (opts.value !== undefined)) return outcome("ACTION_DENIED");
    const ref = mark?.ref ?? opts.ref;
    if (!ref && opts.action !== "scroll") return outcome("ACTION_DENIED");
    const item = ref ? await view.current(ref, !!mark) : undefined;
    if (ref && !item) return { code: 11, data: { ...fields(), reason: "STALE_REF" } };
    const activeRevision = revision + 1;
    blocked.length = 0;
    recorder.source = { action: opts.action, revision: activeRevision, ref };
    let result: string;
    try {
      if (!item) {
        await page.evaluate(() => window.scrollBy({ top: Math.min(600, innerHeight), behavior: "instant" }));
        result = "OK";
      } else {
        const args = {
          origin, action: opts.action, expected: item.info.identity, expectedElement: item.element,
          scope: item.scope, node: item.node, value: opts.value, mark, privateMark: !!mark
        };
        // Locator.evaluate enforces strict uniqueness at dispatch. A new unique
        // replacement must still match the original pinned DOM object.
        try {
          const check = mark ? await item.element.evaluate(inspectControl, args) :
            await item.locator!.evaluate(inspectControl, args, { timeout: 300 });
          result = check.result;
        } catch (error) {
          if (error instanceof Error && /strict mode violation|Timeout .* exceeded/.test(error.message)) result = "STALE_REF";
          else throw error;
        }
      }
      if (result === "OK") {
        if (item && opts.action === "select_tab") view.selectTab(item.info.identity);
        revision = activeRevision;
        marks.clear();
        await delay(opts.wait_ms ?? 250);
        await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => { });
      }
    } finally { recorder.source = undefined; }
    const snapshot = result === "OK" ? await view.capture(revision) : view.snapshotPage(revision);
    if (result === "OK" && recorder.requiresAuth(activeRevision)) result = "AUTH_REQUIRED";
    return {
      code: result === "OK" ? 0 : 11, data: {
        ...fields(), reason: result, snapshot,
        watch_suggestions: recorder.suggestions(activeRevision), blocked_requests: blocked.splice(0)
      }
    };
  }
  try {
    while (process.connected && !stopped) {
      const ticket = q.claim(revision, () => view?.snapshotPage(revision));
      if (!ticket) { await delay(30); continue; }
      let result: ExploreResult;
      try { result = await operate(ticket); }
      catch (error) {
        const known = ["STALE_REF", "NO_EXPORTABLE_CONTROLS", "FROZEN_EXPORT_CONFLICT", "EXPORT_INTEGRITY_ERROR"];
        const reason = error instanceof Error && known.includes(error.message) ? error.message :
          ticket.env.op === "act" ? "OUTCOME_UNKNOWN" : "OPERATION_FAILED";
        result = outcome(reason, error instanceof ContractError ? 10 : error instanceof PolicyError || reason === "STALE_REF" ? 11 : 12);
      }
      if (ticket.env.op === "act") {
        result.data = {
          revision, snapshot_id: revision, snapshot: view.snapshotPage(revision),
          blocked_requests: [], watch_suggestions: [], ...result.data
        };
      }
      if (!q.finish(ticket, result, revision)) break;
      if (ticket.env.op === "close" || ticket.env.op === "open" && result.code !== 0 || result.data.reason === "OUTCOME_UNKNOWN") {
        process.send?.(ticket.env.op === "close" ? "closed" : "lost");
        break;
      }
    }
  } finally { await stop(); q.close(); }
}
if (process.send) process.once("message", (boot: Boot) => { void run(boot).then(() => process.exit(0), () => process.exit(1)); });
