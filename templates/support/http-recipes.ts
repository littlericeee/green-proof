// Compiled for the runner and embedded verbatim in exported standalone specs.
type ErrorConstructorForRecipe = new (message: string) => Error;
type RecipeCookie = { name: string; value: string; domain: string; path: string;
  partitionKey?: unknown; secure?: boolean; expires?: number };
interface HttpRecipeContext {
  baseUrl: string;
  plan: { target: { base_url: string }; allowed_writes: string[]; allowed_recipes: string[]; cleanup_authorized: boolean };
  runMarker: string;
  vars: Record<string, unknown>;
  sameFlowKey?: unknown;
  sameFlowVarName?: string;
  authCookies?: RecipeCookie[];
}

export function isWriteAllowed(method: string, urlPath: string, allowedWrites: string[]): boolean {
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

export function interpolateTemplate(value: string, vars: Record<string, unknown>): string {
  return value.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_m, key: string) => {
    const resolved = getPathValue(vars, key);
    return resolved === undefined || resolved === null ? "" : String(resolved);
  });
}

export function getPathValue(obj: unknown, dotPath: string): unknown {
  if (!dotPath) return obj;
  let current: unknown = obj;
  for (const part of dotPath.split(".")) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, part)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function buildCookieHeaderForUrl(cookies: RecipeCookie[], target: URL | string): string {
  const targetUrl = new URL(target);
  return cookies.filter(cookie => {
    if (cookie.partitionKey) return false;
    const domain = cookie.domain.toLowerCase();
    const hostMatches = domain.startsWith(".")
      ? targetUrl.hostname === domain.slice(1) || targetUrl.hostname.endsWith(domain)
      : targetUrl.hostname === domain;
    const path = cookie.path;
    const pathMatches = path.startsWith("/") && (targetUrl.pathname === path ||
      targetUrl.pathname.startsWith(path.endsWith("/") ? path : path + "/"));
    return hostMatches && pathMatches && (!cookie.secure || targetUrl.protocol === "https:") &&
      (cookie.expires === undefined || cookie.expires === -1 || cookie.expires * 1000 > Date.now()) &&
      /^[!#$%&'*+.^_`|~\w-]+$/.test(cookie.name) && !/[;\x00-\x1f\x7f]/.test(cookie.value);
  }).sort((left, right) => right.path.length - left.path.length)
    .map(cookie => cookie.name + "=" + cookie.value).join("; ");
}

export function fetchForRecipe(ctx: HttpRecipeContext, target: URL | string, init: RequestInit, PolicyError: ErrorConstructorForRecipe = Error) {
  const url = new URL(target);
  if (url.origin !== new URL(ctx.plan.target.base_url).origin) throw new PolicyError("Recipe URL outside target origin");
  const headers = new Headers(init.headers);
  const cookie = buildCookieHeaderForUrl(ctx.authCookies ?? [], url);
  if (cookie) headers.set("cookie", cookie);
  return fetch(url, { ...init, headers, redirect: "error" });
}

export function isFlowVariable(name: string): boolean {
  return !["run_marker", "__proto__", "constructor", "prototype"].includes(name);
}

export function isRecordKey(value: unknown): value is string | number {
  return (typeof value === "string" && !!value.trim()) || (typeof value === "number" && Number.isFinite(value));
}

// A marker-only endpoint can retire a confirmed write even when the API supplies no record ID.
export function usesMarkerAsRecordKey(path: unknown, sameFlowVar: string | undefined): boolean {
  if (sameFlowVar === "run_marker") return true;
  if (typeof path !== "string") return false;
  const slots = Array.from(path.split("?", 1)[0]!.matchAll(/\$\{([A-Za-z0-9_.-]+)\}/g), match => match[1]);
  return slots.includes("run_marker") && !slots.some(key => key === "record_key" || key === "same_flow_key" || key === sameFlowVar);
}

export function cleanupBindings(path: unknown, sameFlowVar: string | undefined, vars: Record<string, unknown>) {
  const entries: Record<string, string> = Object.create(null);
  const names = typeof path === "string" ? Array.from(path.matchAll(/\$\{([A-Za-z0-9_.-]+)\}/g), m => m[1]!) : [];
  if (sameFlowVar) names.push(sameFlowVar);
  for (const name of names) {
    if (!isFlowVariable(name) || name === "record_key" || name === "same_flow_key") continue;
    const value = getPathValue(vars, name);
    if (isRecordKey(value)) entries[name] = String(value);
  }
  return entries;
}

export function priorCleanupKey(targets: Iterable<{ record_key?: string | null; cleanup_vars?: Record<string, string> }>,
  bindings: Record<string, string>): string | undefined {
  const names = Object.keys(bindings);
  if (!names.length) return undefined;
  return Array.from(targets).findLast(t => t.record_key && names.every(name => t.cleanup_vars?.[name] === bindings[name]))?.record_key ?? undefined;
}

function jsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function interpolateBody(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === "string") return interpolateTemplate(value, vars);
  if (Array.isArray(value)) return value.map(item => interpolateBody(item, vars));
  if (jsonObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateBody(v, vars)]));
  return value;
}

function writeUrl(method: string, path: unknown, ctx: HttpRecipeContext, vars: Record<string, unknown>,
                  PolicyError: ErrorConstructorForRecipe): URL {
  const absolute = /^(?:[a-z][a-z\d+.-]*:|\/\/|\?)/i;
  if (typeof path !== "string" || !path.trim() || path !== path.trim() ||
      absolute.test(path) || /[\\#\x00-\x1f\x7f]/.test(path)) {
    throw new PolicyError("Recipe requires a relative path on the target origin");
  }
  const query = path.indexOf("?");
  let identified = false;
  const resolved = path.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_, key: string, offset: number) => {
    const value = Object.hasOwn(vars, key) ? vars[key] : getPathValue(vars, key);
    if (!isRecordKey(value)) throw new PolicyError("Missing recipe path value for " + key);
    if ((query < 0 || offset < query) && (["record_key", "same_flow_key", "run_marker"].includes(key) || key === ctx.sameFlowVarName)) {
      if (!String(value).split("/").some(segment => segment.trim())) throw new PolicyError("Empty cleanup identifier");
      identified = true;
    }
    return encodeURIComponent(String(value));
  });
  if (absolute.test(resolved)) throw new PolicyError("Resolved recipe path must be relative");
  if (resolved.includes("${") || (method === "DELETE" && !identified)) {
    throw new PolicyError("Recipe path requires a resolved per-record identifier");
  }
  // Check before URL normalization, including segments decoded by a reverse proxy.
  let pathname = resolved.split("?", 1)[0]!;
  while (true) {
    if (pathname.split("/").some(part => part === "." || part === "..") || /[\\\x00-\x1f\x7f]/.test(pathname)) {
      throw new PolicyError("Recipe path traversal is forbidden");
    }
    if (!/%[\da-f]{2}/i.test(pathname)) break;
    try { pathname = decodeURIComponent(pathname); }
    catch { throw new PolicyError("Invalid recipe path encoding"); }
  }
  const base = new URL(ctx.plan.target.base_url);
  const prefix = base.pathname.replace(/\/+$/, "");
  const supplied = new URL(ctx.baseUrl);
  if (supplied.origin !== base.origin || supplied.pathname.replace(/\/+$/, "") !== prefix) {
    throw new PolicyError("Recipe base URL differs from approved origin or base path");
  }
  const url = new URL(resolved, base.origin + prefix + "/");
  if (!["https:", "http:"].includes(url.protocol) || url.origin !== base.origin ||
      (url.pathname !== prefix && !url.pathname.startsWith(prefix + "/"))) {
    throw new PolicyError("Recipe URL outside approved origin or base path");
  }
  if (!isWriteAllowed(method, url.pathname, ctx.plan.allowed_writes)) {
    throw new PolicyError(method + " recipe path is not in allowed_writes");
  }
  return url;
}

export function validateHttpWriteRecipeParams(method: "POST" | "DELETE", ctx: HttpRecipeContext,
  params: Record<string, unknown>, PolicyError: ErrorConstructorForRecipe = Error
) {
  const cleanup = method === "DELETE";
  const id = cleanup ? "http.cleanup_delete" : "http.seed_json_post";
  if (!ctx.plan.allowed_recipes.includes(id) || (cleanup && ctx.plan.cleanup_authorized !== true)) {
    throw new PolicyError("RunPlan does not authorize " + id);
  }
  const vars = { ...ctx.vars, run_marker: ctx.runMarker };
  if (cleanup) {
    const name = ctx.sameFlowVarName;
    const record = ctx.sameFlowKey ?? (name && getPathValue(vars, name)) ?? getPathValue(vars, "record_key") ?? getPathValue(vars, "same_flow_key");
    if (name && isFlowVariable(name) && getPathValue(vars, name) == null && !Object.hasOwn(vars, name)) {
      Object.assign(vars, { [name]: record });
    }
    Object.assign(vars, { record_key: record, same_flow_key: record });
  }
  const url = writeUrl(method, params.path, ctx, vars, PolicyError);
  if (cleanup) {
    if (params.allow_404 !== undefined && typeof params.allow_404 !== "boolean") throw new PolicyError("allow_404 must be boolean");
    return { method: "DELETE" as const, url };
  }
  const dotPath = (v: unknown): v is string => typeof v === "string" && v.split(".").every(part => !!part.trim());
  if (!jsonObject(params.body)) throw new PolicyError("Seed requires a JSON object body");
  const field = params.record_key_field, extracts = params.extract_vars;
  if (field !== undefined && !dotPath(field)) throw new PolicyError("record_key_field must be a non-empty dot path");
  if (extracts !== undefined && (!jsonObject(extracts) || !Object.values(extracts).every(dotPath))) {
    throw new PolicyError("extract_vars must map variable names to dot paths");
  }
  return { method: "POST" as const, url, body: JSON.stringify(interpolateBody(params.body, vars)), field, extracts };
}

export async function runHttpWriteRecipe(method: "POST" | "DELETE", ctx: HttpRecipeContext,
  params: Record<string, unknown>, PolicyError: ErrorConstructorForRecipe = Error
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const request = validateHttpWriteRecipeParams(method, ctx, params, PolicyError);
  if (request.method === "DELETE") {
    const res = await fetchForRecipe(ctx, request.url, { method }, PolicyError);
    if (res.status === 200 || res.status === 204 || (params.allow_404 === true && res.status === 404)) return { ok: true };
    return { ok: false, error: "Cleanup DELETE returned HTTP " + res.status + (res.ok ? " (asynchronous deletion not confirmed)" : "") };
  }
  const { url, field, extracts, body } = request;
  const res = await fetchForRecipe(ctx, url, { method, headers: { "content-type": "application/json" },
    body }, PolicyError);
  if (!res.ok) return { ok: false, error: "Seed POST failed with HTTP " + res.status };
  const json: unknown = await res.json();
  if (!jsonObject(json)) return { ok: false, error: "Seed response must be a JSON object" };
  // Only the sealed recipe may declare extracted variables.
  const { _extracted_vars: ignored, ...data } = json;
  if (field !== undefined) {
    const key = getPathValue(json, field);
    if (!isRecordKey(key)) return { ok: false, error: "Seed response has no record key at " + field };
    data.record_key = key;
  }
  if (jsonObject(extracts)) {
    const fields = Object.create(null) as Record<string, unknown>;
    for (const [name, path] of Object.entries(extracts)) {
      const value = getPathValue(json, path as string);
      if (isFlowVariable(name) && value != null) fields[name] = value;
    }
    data._extracted_vars = fields;
  }
  return { ok: true, data };
}

