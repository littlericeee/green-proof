import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Page, Request, Response } from "@playwright/test";
import { authentic, exploreWorkspace, SessionQueue, signature, type Ticket } from "../../../src/explore/ipc.js";
import { budgetRows } from "../../../src/explore/snapshot.js";
import { NetworkRecorder, watchShape } from "../../../src/explore/network-recorder.js";
import { staticLabel } from "../../../src/explore/privacy.js";
import { inspectControl } from "../../../src/explore/action-guard.js";
import { scanDirectoryForSanitization } from "../../../src/sanitize/scanner.js";
import type { ExploreEnvelope } from "../../../src/types.js";

function queue() {
  const ws = exploreWorkspace(mkdtempSync(join(tmpdir(), "gp-queue-")), true);
  mkdirSync(join(ws, "explore", "synthetic"), { mode: 0o700 });
  return new SessionQueue(ws, "synthetic", { origin: "https://example.test", ttl: 600000 });
}

test("live action policy classifies reveal controls, safe clicks and filters and rejects mutation targets", () => {
  const origin = "https://example.test";
  const document = { getElementById: () => null, createTreeWalker: () => ({ nextNode: () => null }) };
  Object.assign(globalThis, { document, NodeFilter: { SHOW_TEXT: 4 }, location: { href: origin } });
  const actions = (tag: string, attrs: Record<string, string>, inForm = false) => {
    const element = {
      localName: tag, id: "", title: "", isConnected: true, childElementCount: 0, parentElement: null,
      type: attrs.type ?? (inForm ? "submit" : "button"), form: inForm ? { getAttribute: () => null } : null,
      getAttribute: (key: string) => attrs[key] ?? null, hasAttribute: (key: string) => Object.hasOwn(attrs, key),
      getBoundingClientRect: () => ({ width: 30, height: 30 }), checkVisibility: () => true, matches: () => false,
      closest: (selector: string): unknown => {
        if (selector === "form") return element.form;
        if (selector === tag || selector === "a,button,input,form,[role=button],[role=link]") return element;
        if (selector.startsWith("a[download]") && Object.hasOwn(attrs, "download")) return element;
        return null;
      }
    };
    return inspectControl(element as unknown as HTMLElement, { origin }).actions;
  };
  try {
    assert.ok(actions("button", { role: "tab", "aria-label": "Inventory" }).includes("select_tab"));
    assert.ok(actions("button", { "aria-expanded": "false", "aria-label": "Group" }).includes("expand"));
    assert.ok(actions("button", { "aria-controls": "drawer", "aria-label": "Details" }).includes("open_panel"));
    assert.ok(actions("button", { "aria-label": "Close" }).includes("dismiss_panel"));
    assert.ok(actions("main", {}).includes("scroll"));
    assert.deepEqual(actions("button", { type: "button", "aria-label": "Inspect" }), ["click"]);
    assert.deepEqual(actions("input", { type: "search", "aria-label": "Filter" }), ["filter"]);
    for (const label of ["Logout", "Sign out", "Delete", "保存", "删除", "确认", "转账"]) assert.deepEqual(actions("button", { "aria-label": label }), []);
    assert.deepEqual(actions("button", { "aria-label": "View" }, true), []);
    assert.deepEqual(actions("button", { type: "submit", "aria-label": "View" }), []);
    assert.deepEqual(actions("input", { type: "password", "aria-label": "Filter" }), []);
    assert.deepEqual(actions("a", { href: "https://other.test", "aria-label": "View" }), []);
    assert.deepEqual(actions("a", { href: "/file", download: "", "aria-label": "View" }), []);
  } finally {
    for (const name of ["document", "NodeFilter", "location"]) Reflect.deleteProperty(globalThis, name);
  }
});
test("command and response MACs bind protocol, direction, session, generation, payload, revision and request", () => {
  const key = randomBytes(32);
  const env: ExploreEnvelope = {
    protocol_version: 1, direction: "command", session_id: "session", generation: "g", request_id: "i",
    expected_revision: 1, op: "act", payload: { action: "select_tab", ref: "e1" }
  };
  const tag = signature(key, env);
  assert.ok(authentic(key, env, tag, "command", "session", "g"));
  for (const patch of [{ request_id: "j" }, { direction: "response" }, { op: "export" }, { generation: "b" }, { expected_revision: 2 },
  { payload: { action: "click", ref: "e2" } }, { protocol_version: 2 }, { session_id: "other" }]) {
    assert.equal(authentic(key, { ...env, ...patch } as ExploreEnvelope, tag, "command", "session", "g"), false);
  }
  assert.equal(authentic(key, env, tag, "response", "session", "g"), false);
  assert.equal(authentic(key, env, tag, "command", "session", "h"), false);
});
test("claim serializes idempotency, stale revisions, replay, tampering and unknown outcomes", () => {
  const q = queue();
  try {
    q.db.exec("UPDATE session_meta SET revision=1,status='ready'");
    const submit = (id: string, r = 1) => q.submit("act", { action: "click", ref: "e1" }, r, id) as Ticket;
    const first = submit("first");
    assert.deepEqual(q.claim(1), first);
    assert.equal(q.claim(1), undefined);
    const result = { code: 0, data: { reason: "OK", revision: 2 } };
    q.finish(first, result, 2);
    assert.deepEqual(q.read(submit("first")), result);
    assert.deepEqual(q.submit("act", { action: "expand", ref: "e1" }, 1, "first"), { code: 11, data: { reason: "CONFLICTING_REQUEST_ID" } });
    q.db.exec("UPDATE commands SET state='pending' WHERE id='first'");
    assert.equal(q.claim(2), undefined);
    const stale = submit("stale");
    assert.equal(q.claim(2), undefined);
    assert.equal(q.read(stale)?.data.reason, "STALE_REF");
    const tamper = submit("tamper", 2);
    q.db.exec("UPDATE commands SET tag='bad' WHERE id='tamper'");
    assert.equal(q.claim(2), undefined);
    assert.equal(q.read(tamper)?.data.reason, "UNAUTHENTICATED_COMMAND");
    const interrupted = submit("crash", 2);
    assert.ok(q.claim(2));
    q.revoke("lost");
    assert.equal(q.read(interrupted)?.data.reason, "OUTCOME_UNKNOWN");
    assert.deepEqual(q.submit("act", { action: "click", ref: "e1" }, 2, "crash"), { code: 12, data: { reason: "OUTCOME_UNKNOWN" } });
  } finally { q.close(); }
});
test("budget counts UTF-8 bytes, reports a revision cursor and never exposes secret labels", () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({ ref: "e" + (i + 1), role: "button", label: "目录".repeat(20), enabled: true, allowed_actions: [] }));
  const r = budgetRows(rows, 0, 4, 0, { max_controls: 160 });
  assert.ok(Buffer.byteLength(JSON.stringify(r)) <= 16384);
  assert.equal(r.next_cursor, "4." + r.controls.length);
  assert.equal(r.omitted_at_least, 10000 - r.controls.length);
  for (const s of ["synthetic@example.test", "555-123-4567", "https://example.test/?private=a", "eyJ" + "x".repeat(20) + ".abc.def",
    "Bearer " + "x".repeat(30), "a".repeat(40), "[REDACTED]"]) assert.equal(staticLabel(s), undefined);
  assert.equal(staticLabel("Inventory"), "Inventory");
  assert.equal(staticLabel("Inventory", ["Search"]), undefined);
});

test("timeout atomically cancels pending work, preserves claimed uncertainty and returns a completed response", () => {
  const q = queue();
  try {
    q.db.exec("UPDATE session_meta SET revision=1,status='ready'");
    const submit = (id: string) => q.submit("act", { action: "scroll" }, 1, id) as Ticket;
    const late = submit("late");
    assert.equal(q.cancelPendingOrRead(late).data.reason, "COMMAND_TIMEOUT");
    assert.equal(q.db.prepare("SELECT state FROM commands WHERE id='late'").get()?.state, "cancelled");
    assert.equal(q.claim(1), undefined);
    assert.equal(q.read(submit("late"))?.data.reason, "COMMAND_TIMEOUT");
    const claimed = submit("on-time");
    assert.deepEqual(q.claim(1), claimed);
    assert.equal(q.cancelPendingOrRead(claimed).data.reason, "OUTCOME_UNKNOWN");
    const ok = { code: 0, data: { reason: "OK" } };
    q.finish(claimed, ok, 1);
    assert.deepEqual(q.cancelPendingOrRead(claimed), ok);
  } finally { q.close(); }
});
test("GET recorder correlates at initiation, removes background noise and exports only anchored query shapes", () => {
  const origin = "https://example.test", page = { on() { } } as unknown as Page;
  const r = new NetworkRecorder(page, { mode: "explore_readonly", origin, entry: origin, strict: false });
  const request = (path: string) => ({ resourceType: () => "xhr", method: () => "GET", url: () => origin + path }) as Request;
  const response = (req: Request) => ({ request: () => req, ok: () => true, status: () => 200, headers: () => ({ "content-type": "application/vnd.fixture+json" }) }) as unknown as Response;
  const a = request("/api/nodes/123/children?q=private-synthetic"), b = request("/api/tree/456");
  r.source = { action: "select_tab", revision: 2, ref: "e1" }; r.request(a);
  r.source = { action: "expand", revision: 3, ref: "e2" }; r.request(b);
  r.response(response(b)); r.response(response(a));
  assert.equal(r.suggestions(2)[0]?.source_action.action, "select_tab");
  assert.equal(r.suggestions(3)[0]?.source_action.action, "expand");
  assert.match("/api/nodes/123/children?q=private-synthetic", new RegExp(r.suggestions(2)[0]!.watch.url_pattern));
  assert.doesNotMatch(JSON.stringify(r.suggestions()), /private-synthetic|123|456|extract_vars|assertions|same_flow_var/);
  assert.equal(watchShape(new URL(origin + "/api/metrics")), undefined);
  r.source = undefined; r.request(b);
  assert.equal(r.suggestions(3).length, 0);
  const poll = request("/api/updates");
  r.source = { action: "expand", revision: 4 }; for (let i = 0; i < 4; i++) { r.request(poll); r.response(response(poll)); }
  assert.equal(r.suggestions(4).length, 0);
});
test("sanitize flags leaked explore queue and capability before reading them", () => {
  const ws = mkdtempSync(join(tmpdir(), "gp-scanner-")), dir = join(ws, "explore", "session");
  mkdirSync(dir, { recursive: true });
  for (const name of ["session.sqlite", "capability.key"]) writeFileSync(join(dir, name), "unread synthetic content");
  const result = scanDirectoryForSanitization(ws);
  assert.equal(result.scanned_files, 0); assert.equal(result.findings.length, 2); assert.equal(result.clean, false);
});
