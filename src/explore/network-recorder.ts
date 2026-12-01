import type { Page, Request, Response } from "@playwright/test";
import { sha256Hex } from "../contracts/validator.js";
import type { ExploreAction } from "../types.js";
import { pathShape, queryType, safeIdentifier } from "./privacy.js";
import { readDecision, type ReadGuard } from "./read-policy.js";

type Source = { action: ExploreAction; revision: number; ref?: string };
type Shape = { pattern: string; query: { name: string; type: string }[] };
export function watchShape(url: URL): Shape | undefined {
  if (/(?:^|[/_.-])(?:telemetry|analytics|metrics|healthz?|ping|heartbeat|poll(?:ing)?|track(?:ing)?)(?:[/_.-]|$)/i.test(url.pathname) ||
    /\.[a-z0-9]{1,6}$/i.test(url.pathname) || url.href.length > 2048) return;
  const query = [];
  for (const [name, value] of url.searchParams) {
    if (!safeIdentifier(name) || query.length >= 12 || value.length > 256) return;
    query.push({ name, type: queryType(value) });
  }
  const parts = pathShape(url.pathname).split("/").map(part => part === "{id}" ? "[A-Za-z0-9_-]{1,64}" : part);
  const search = query.map(p => p.name + "=" + (p.type === "integer" ? "[0-9]{1,16}" :
    p.type === "boolean" ? "(?:true|false)" : "[^&#]{0,256}")).join("&");
  const pattern = "^" + parts.join("/") + (search ? "\\?" + search : "") + "$";
  if (!new RegExp(pattern).test(url.pathname + url.search)) return;
  return { pattern, query };
}
export class NetworkRecorder {
  source?: Source;
  private readonly pending = new WeakMap<Request, { source: Source; shape: Shape }>();
  private readonly background = new Set<string>();
  private readonly authFailures = new Set<number>();
  private readonly authRevisions = new WeakMap<Request, number>();
  private readonly seen = new Map<string, number>();
  private readonly watches = new Map<string, {
    trust: "untrusted_draft"; source_action: Source; observations: number;
    status_class: "2xx"; query_params: Shape["query"]; watch: { watch_id: string; method: "GET"; url_pattern: string }
  }>();
  constructor(page: Page, private guard: ReadGuard) {
    page.on("request", req => this.request(req));
    page.on("response", response => this.response(response));
  }
  request(req: Request) {
    if (!["fetch", "xhr"].includes(req.resourceType())) return;
    const url = URL.parse(req.url());
    if (!url || url.origin !== this.guard.origin) return;
    this.authRevisions.set(req, this.source?.revision ?? 0);
    if (req.method() !== "GET" || readDecision(this.guard, "GET", url, req.resourceType())) return;
    const shape = watchShape(url);
    if (!shape || this.background.has(shape.pattern)) return;
    // Repeated identical shapes during one interaction, or activity outside an
    // interaction, are insufficient evidence of an action-driven request.
    const key = (this.source?.revision ?? 0) + ":" + shape.pattern;
    if (!this.source && !this.seen.has(key) && !Array.from(this.watches.values()).some(w => w.watch.url_pattern === shape.pattern)) {
      if (this.seen.size < 4096) this.seen.set(key, 1);
      return;
    }
    if (!this.source || (this.seen.get(key) ?? 0) >= 2) {
      if (this.background.size < 2048) this.background.add(shape.pattern);
      for (const [id, w] of this.watches) if (w.watch.url_pattern === shape.pattern) this.watches.delete(id);
      return;
    }
    if (this.seen.size >= 4096) return;
    this.seen.set(key, (this.seen.get(key) ?? 0) + 1);
    this.pending.set(req, { source: { ...this.source }, shape });
  }
  response(response: Response) {
    const observation = this.pending.get(response.request());
    const revision = this.authRevisions.get(response.request());
    if (revision !== undefined && [401, 403].includes(response.status())) this.authFailures.add(revision);
    if (!observation || response.status() < 200 || response.status() >= 300 ||
      !/^(?:application\/json|[\w.-]+\/[\w.+-]+\+json)(?:\s*;|$)/i.test(response.headers()["content-type"] ?? "")) return;
    const { source, shape } = observation;
    if (this.background.has(shape.pattern)) return;
    const id = "get-" + sha256Hex(shape.pattern + JSON.stringify(source)).slice(0, 16);
    const old = this.watches.get(id);
    if (old) old.observations++;
    else if (this.watches.size < 1024) this.watches.set(id, {
      trust: "untrusted_draft", source_action: source,
      observations: 1, status_class: "2xx", query_params: shape.query, watch: { watch_id: id, method: "GET", url_pattern: shape.pattern }
    });
  }
  suggestions(revision?: number) {
    return Array.from(this.watches.values()).filter(w => revision === undefined || w.source_action.revision === revision)
      .sort((a, b) => a.watch.watch_id.localeCompare(b.watch.watch_id));
  }
  requiresAuth(revision: number) { return this.authFailures.has(revision); }
}
