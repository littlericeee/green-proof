import type { BrowserContext, Page } from "@playwright/test";
import { readDecision, type ReadGuard } from "../explore/read-policy.js";

import { isWriteAllowed } from "../../templates/support/http-recipes.js";

// A separate CDP session sees redirect hops which Playwright's route handler
// does not receive. Intercept the response as well, before a Location is used.
async function installReadGuard(context: BrowserContext, page: Page, guard: ReadGuard, blocked: string[]) {
  const report = (reason: string) => { if (blocked.length < 1024) blocked.push(reason); };
  await context.routeWebSocket(/.*/, socket => { report("WEBSOCKET"); socket.close(); });
  context.on("page", other => { if (other !== page) void other.close().catch(() => { }); });
  await context.route("**/*", async route => {
    const request = route.request();
    let owned = false;
    try { owned = request.frame().page() === page; } catch { /* new target */ }
    const url = URL.parse(request.url());
    const reason = !owned ? "NEW_TARGET" : !url ? "UNSAFE_URL" : readDecision(guard, request.method(), url, request.resourceType());
    if (reason) { report(reason); await route.abort().catch(() => { }); return; }
    await route.continue().catch(() => { });
  });
  await context.addInitScript(() => {
    Object.defineProperty(window, "open", { value: () => null, writable: false, configurable: false });
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  cdp.on("Fetch.requestPaused", event => {
    const { requestId, resourceType, request, responseStatusCode, responseHeaders } = event;
    const fail = async (reason: string) => {
      report(reason);
      await cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
    };
    const handle = async () => {
      const url = URL.parse(request.url);
      if (!url) return fail("UNSAFE_URL");
      const reason = readDecision(guard, request.method, url, resourceType);
      if (reason) return fail(reason);
      if (responseStatusCode !== undefined || event.responseErrorReason) {
        const location = responseHeaders?.find(h => h.name.toLowerCase() === "location");
        if (location && [301, 302, 303, 307, 308].includes(responseStatusCode ?? 0)) {
          const next = URL.parse(location.value, url);
          const denied = next ? readDecision(guard, request.method, next, resourceType) : "UNSAFE_URL";
          if (denied) return fail(denied);
        }
        if (resourceType === "Document" && responseHeaders && responseStatusCode) {
          // Sandbox also covers implicit target=_blank, form submissions and workers.
          const headers = [...responseHeaders, {
            name: "Content-Security-Policy",
            value: "sandbox allow-scripts allow-same-origin; worker-src 'none'; object-src 'none'; frame-src 'self'; form-action 'none'"
          }];
          await cdp.send("Fetch.continueResponse", { requestId, responseCode: responseStatusCode, responseHeaders: headers });
        } else await cdp.send("Fetch.continueResponse", { requestId });
        return;
      }
      if (url.origin !== guard.origin) {
        // Chromium can regenerate Cookie on continueRequest. A fresh fetch uses
        // no browser cookie jar, referrer, authorization or client certificate.
        const response = await fetch(url, { redirect: "manual", credentials: "omit", signal: AbortSignal.timeout(8000) });
        const location = response.headers.get("location");
        if (location && response.status >= 300 && response.status < 400) {
          const next = URL.parse(location, url);
          if (!next || readDecision(guard, "GET", next, resourceType)) {
            await response.body?.cancel();
            return fail("ASSET_REDIRECT");
          }
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = response.body?.getReader();
        while (reader) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > 8 * 1024 * 1024) { await reader.cancel(); return fail("ASSET_LIMIT"); }
          chunks.push(part.value);
        }
        const headers = ["content-type", "access-control-allow-origin", "cross-origin-resource-policy", "location"]
          .flatMap(name => response.headers.has(name) ? [{ name, value: response.headers.get(name)! }] : []);
        await cdp.send("Fetch.fulfillRequest", {
          requestId, responseCode: response.status, responseHeaders: headers,
          body: Buffer.concat(chunks).toString("base64")
        });
      } else await cdp.send("Fetch.continueRequest", { requestId });
    };
    void handle().catch(() => fail("GUARD_FAILURE").catch(() => { }));
  });
  await cdp.send("Fetch.enable", { patterns: [{ requestStage: "Request" }, { requestStage: "Response" }] });
}

export async function installOriginGuard(context: BrowserContext, page: Page, targetOrigin: string, allowedWrites: string[], blockedRequests: string[], hasActiveWriteIntent: () => boolean = () => false, mode?: ReadGuard) {
  if (mode?.mode === "explore_readonly") return installReadGuard(context, page, mode, blockedRequests);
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
          if (blocked) blockedRequests.push(`${method} ${next ? next.origin + next.pathname : "(invalid redirect)"}`);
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
      blockedRequests.push(`${method} ${url.origin}${url.pathname}`);
      await route.abort("blockedbyclient");
      return;
    }
    if (write || req.isNavigationRequest()) {
      try { await guardRedirects(req.frame().page()); }
      catch {
        blockedRequests.push(`${method} ${url.origin}${url.pathname}`);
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
