import type { BrowserContext, Page } from "@playwright/test";

function isWriteAllowed(method: string, urlPath: string, allowedWrites: string[]): boolean {
  const sig = `${method.toUpperCase()} ${urlPath}`;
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

export async function installOriginGuard(context: BrowserContext, page: Page, targetOrigin: string, allowedWrites: string[], blockedRequests: string[], hasActiveWriteIntent: () => boolean = () => false) {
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
