// Inlined verbatim into the standalone TypeScript spec.
// This standalone guard mirrors the runner, including response-stage redirect checks.
export const originGuardHelpers = String.raw`
function isWriteAllowed(method: string, urlPath: string, allowedWrites: string[]): boolean {
  const sig = method.toUpperCase() + " " + urlPath;
  return allowedWrites.some((pattern) => {
    const parts = pattern.trim().split(/\s+/);
    if (parts.length === 2) {
      const [m, regexStr] = parts;
      if (m!.toUpperCase() !== method.toUpperCase()) return false;
      return new RegExp(regexStr!).test(urlPath);
    }
    return new RegExp(pattern).test(sig);
  });
}

async function installOriginGuard(context: BrowserContext, page: Page, targetOrigin: string, allowedWrites: string[], blockedRequests: string[], hasActiveWriteIntent: () => boolean = () => false) {
  await context.routeWebSocket("**/*", socket => {
    const url = new URL(socket.url());
    blockedRequests.push("WS " + url.origin + url.pathname);
    socket.close();
  });
  // Playwright routes only the first request in a redirect chain. Inspect
  // redirect responses before Chromium issues the next request.
  const protectedPages = new Map<Page, Promise<void>>();
  const guardRedirects = (target: Page): Promise<void> => {
    const existing = protectedPages.get(target);
    if (existing) return existing;
    const installed = (async () => {
      const session = await context.newCDPSession(target);
      session.on("Fetch.requestPaused", event => {
        const status = event.responseStatusCode ?? 0;
        const location = event.responseHeaders?.find(h => h.name.toLowerCase() === "location")?.value;
        let blocked = false;
        if (location && [301, 302, 303, 307, 308].includes(status)) {
          const next = URL.parse(location, event.request.url);
          const method = event.request.method;
          const write = !["GET", "HEAD", "OPTIONS"].includes(method);
          const preservesWrite = write && status !== 303 && !(method === "POST" && [301, 302].includes(status));
          blocked = !next || ((event.resourceType === "Document" || preservesWrite) && next.origin !== targetOrigin)
            || (preservesWrite && (!hasActiveWriteIntent() || !isWriteAllowed(method, next.pathname, allowedWrites)));
          if (blocked) blockedRequests.push(method + " " + (next ? next.origin + next.pathname : "(invalid redirect)"));
        }
        const { requestId } = event;
        const action = blocked ? session.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }) :
          session.send("Fetch.continueResponse", { requestId });
        void action.catch(() => { /* The context may already have closed. */ });
      });
      await session.send("Fetch.enable", { patterns: [{ requestStage: "Response" }] });
    })();
    protectedPages.set(target, installed);
    return installed;
  };
  await guardRedirects(page);
  // Route guard for unauthorized writes
  await context.route("**/*", async (route) => {
    const req = route.request();
    const method = req.method().toUpperCase();
    const url = new URL(req.url());
    const write = !["GET", "HEAD", "OPTIONS"].includes(method);
    if ((write && (!hasActiveWriteIntent() || url.origin !== targetOrigin || !isWriteAllowed(method, url.pathname, allowedWrites)))
        || (req.isNavigationRequest() && url.origin !== targetOrigin)) {
      blockedRequests.push(method + " " + url.origin + url.pathname);
      await route.abort("blockedbyclient");
      return;
    }
    if (write || req.isNavigationRequest()) {
      try { await guardRedirects(req.frame().page()); }
      catch {
        blockedRequests.push(method + " " + url.origin + url.pathname);
        await route.abort("blockedbyclient");
        return;
      }
    }
    if (write && !hasActiveWriteIntent()) {
      blockedRequests.push(method + " " + url.origin + url.pathname);
      await route.abort("blockedbyclient");
      return;
    }
    await route.continue();
  });
}
`.trim();

export const locatorHelpers = String.raw`
type Vars = Record<string, unknown>;
type Binding = {
  strategy: "testid" | "role" | "label" | "text" | "scoped_css";
  role?: string; name?: string; exact?: boolean; value?: string;
};
type Scope = { locator: Binding; template?: string };
type Control = { locator: Binding; container?: string; nodeScoped?: boolean };

function cssEscapeAttr(value: string): string {
  return Array.from(value, c => "\\" + c.codePointAt(0)!.toString(16) + " ").join("");
}

function getPathValue(object: unknown, path: string): unknown {
  if (!path) return object;
  let value = object;
  for (const part of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
    value = (value as Vars)[part];
  }
  return value;
}

function interpolateTemplate(template: string, vars: Vars): string {
  return template.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_, key: string) => String(getPathValue(vars, key) ?? ""));
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical((value as Vars)[k])).join(",") + "}";
}

function compareExpected(comparator: string, expected: unknown, actual: unknown): boolean {
  switch (comparator) {
    case "equals": return expected !== undefined && actual !== undefined && canonical(actual) === canonical(expected);
    case "contains": return typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
    case "not_contains": return typeof actual === "string" && typeof expected === "string" && !actual.includes(expected);
    case "status_ok": return typeof actual === "number" && (actual >= 200 && actual < 300) === Boolean(expected);
    case "exists": return expected ? actual != null : actual == null;
    case "subset_match": return !!actual && typeof actual === "object" && !!expected && typeof expected === "object"
      && Object.entries(expected).every(([k, v]) => JSON.stringify((actual as Vars)[k]) === JSON.stringify(v));
    default: throw new Error("Unknown comparator " + comparator);
  }
}

function buildLocator(root: Locator | Page, spec: Binding): Locator {
  switch (spec.strategy) {
    case "testid": return root.getByTestId(spec.value!);
    case "role": return root.getByRole(spec.role as Parameters<Page["getByRole"]>[0], { name: spec.name, exact: spec.exact });
    case "label": return root.getByLabel(spec.value!, { exact: spec.exact ?? false });
    case "text": return root.getByText(spec.value!, { exact: spec.exact ?? false });
    case "scoped_css": return root.locator(spec.value!);
  }
}

function resolveControlLocator(page: Page, id: string, nodeId?: string): Locator {
  const binding = controls.get(id)!;
  const container = binding.container === undefined ? undefined : containers.get(binding.container);
  let root: Locator | Page = container ? buildLocator(page, container.locator) : page;
  if (binding.nodeScoped) {
    const slot = "$" + "{node_id}";
    if (!nodeId || !container?.template?.includes(slot)) throw new Error("Missing node scope for " + id);
    root = root.locator(container.template.replace(slot, cssEscapeAttr(nodeId)));
  }
  return buildLocator(root, binding.locator);
}

function sameOrigin(path: string): URL {
  const url = new URL(path, BASE_URL);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== new URL(BASE_URL).origin) {
    throw new Error("URL outside target origin");
  }
  return url;
}

function requireKey(value: unknown, label: string): string {
  if ((typeof value !== "string" && typeof value !== "number") || !String(value).trim()) {
    throw new Error("Missing same-flow value for " + label);
  }
  return String(value);
}
`.trim();

export const networkHelpers = String.raw`
type Watch = { watch_id: string; method: string; url_pattern: string; extract_vars?: Record<string, string> };
type Captured = { watch: Watch; status: number; sameStep: boolean; fields: Promise<Vars> };
type Capture = { waitFor?: string; events: Captured[] };

function observeNetwork(page: Page, watches: Watch[], runtimeVars: Vars, sameFlowVars: Vars) {
  const origin = new URL(BASE_URL).origin;
  const owners = new WeakMap<object, Capture>();
  const history = new Map<string, Captured>();
  let active: Capture | undefined;
  page.on("request", req => { if (active) owners.set(req, active); });
  page.on("response", response => {
    if (!active) return;
    const url = new URL(response.url());
    if (url.origin !== origin) return;
    const req = response.request();
    for (const watch of watches) {
      if (owners.get(req) !== active && active.waitFor !== watch.watch_id) continue;
      if (req.method() !== watch.method || !new RegExp(watch.url_pattern).test(url.pathname + url.search)) continue;
      const fields: Vars = Object.create(null);
      const parsed = watch.extract_vars && response.ok() ? response.json().catch(() => undefined).then(body => {
        for (const [name, path] of Object.entries(watch.extract_vars!)) {
          const value = getPathValue(body, path);
          if (value != null && String(value).trim()) fields[name] = value;
        }
        return fields;
      }) : Promise.resolve(fields);
      const event = { watch, status: response.status(), sameStep: owners.get(req) === active, fields: parsed };
      history.set(watch.watch_id, event);
      active.events.push(event);
    }
  });
  async function step(timeout: number, watchId: string | undefined, write: boolean, waitFor: string | undefined,
                      action: (remaining: () => number) => Promise<void>) {
    const capture: Capture = { events: [], waitFor };
    const deadline = performance.now() + timeout;
    const remaining = () => Math.max(1, Math.ceil(deadline - performance.now()));
    active = capture;
    try {
      await action(remaining);
      if (waitFor) await expect.poll(() => history.has(waitFor), { timeout: remaining() }).toBe(true);
      else if (watchId) await expect.poll(() => capture.events.some(e => e.watch.watch_id === watchId), { timeout: remaining() }).toBe(true);
      if (capture.events.some(event => [502, 503, 504].includes(event.status))) throw new Error("Environment failure in watched response");
      if (write) {
        const evidence = capture.events.filter(e => e.sameStep && e.watch.watch_id === watchId && !["GET", "HEAD", "OPTIONS"].includes(e.watch.method));
        expect(evidence.length, "Write requires a same-step write response").toBeGreaterThan(0);
        expect(evidence.every(e => e.status >= 200 && e.status < 300)).toBe(true);
      }
    } finally { active = undefined; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const fields = await Promise.race([
        Promise.all(capture.events.map(e => e.fields)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Watched response body timed out")), remaining()); })
      ]);
      for (const values of fields) {
        const marker = runtimeVars.run_marker;
        Object.assign(runtimeVars, values);
        runtimeVars.run_marker = marker;
        Object.assign(sameFlowVars, values);
      }
    } finally { clearTimeout(timer); }
  }
  return { history, step };
}
`.trim();
