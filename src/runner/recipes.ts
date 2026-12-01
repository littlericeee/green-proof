import { PolicyError, type PlaywrightStorageState, type RunPlanContract } from "../types.js";

export interface RecipeContext {
  baseUrl: string;
  runMarker: string;
  plan: RunPlanContract;
  vars: Record<string, unknown>;
  sameFlowKey?: unknown;
  sameFlowVarName?: string;
  authCookies?: PlaywrightStorageState["cookies"];
}

export interface RecipeOutput {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

type RecipeKind = "seed" | "readonly_probe" | "cleanup";
export type RecipeHandler = ((
  ctx: RecipeContext,
  params: Record<string, unknown>
) => Promise<RecipeOutput>) & { kind?: RecipeKind; supportsMarkerLookup?: boolean };

const builtinKinds = {
  "rule_builder.seed_draft_rule": "seed",
  "rule_builder.probe_condition": "readonly_probe",
  "rule_builder.probe_by_marker": "readonly_probe",
  "rule_builder.cleanup_rule": "cleanup",
  "http.readonly_json_probe": "readonly_probe"
} as const satisfies Record<string, RecipeKind>;

export function recipeKind(id: string, custom: Record<string, RecipeHandler>): RecipeKind | undefined {
  if (Object.hasOwn(builtinKinds, id)) return builtinKinds[id as keyof typeof builtinKinds];
  return Object.hasOwn(custom, id) ? custom[id]?.kind : undefined;
}

export function supportsMarkerLookup(id: string, custom: Record<string, RecipeHandler> = {}) {
  return Object.hasOwn(custom, id) ? custom[id]?.supportsMarkerLookup === true : id === "rule_builder.probe_by_marker";
}

export function requireRecipeKind(id: string, kind: RecipeKind, custom: Record<string, RecipeHandler> = {}): void {
  if (recipeKind(id, custom) !== kind) throw new PolicyError(`Recipe '${id}' must be a registered ${kind}`);
}

function assertRecipeAllowed(plan: RunPlanContract, recipeId: string): void {
  if (!plan.allowed_recipes.includes(recipeId)) {
    throw new PolicyError(`POLICY_BLOCKED: recipe '${recipeId}' is not listed in RunPlan.allowed_recipes`);
  }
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

export function buildCookieHeaderForUrl(cookies: PlaywrightStorageState["cookies"], target: URL | string): string {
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

function fetchForRecipe(ctx: RecipeContext, target: URL | string, init: RequestInit) {
  const url = new URL(target);
  if (url.origin !== new URL(ctx.plan.target.base_url).origin) throw new PolicyError("Recipe URL outside target origin");
  const headers = new Headers(init.headers);
  const cookie = buildCookieHeaderForUrl(ctx.authCookies ?? [], url);
  if (cookie) headers.set("cookie", cookie);
  return fetch(url, { ...init, headers, redirect: "error" });
}

export function probeIdentityBinding(path: string, sameFlowVarName: string | undefined, identityField: unknown) {
  const slots = path.split("#", 1)[0]!.matchAll(/\$\{([A-Za-z0-9_.-]+)\}/g);
  const bound = Array.from(slots).some(([, name]) => name === "same_flow_key" || name === sameFlowVarName);
  if (!bound && !(typeof identityField === "string" && identityField.trim())) {
    return "http.readonly_json_probe requires path interpolation of same_flow_var or a matching identity_field";
  }
  if (identityField !== undefined && !(typeof identityField === "string" && identityField.trim())) {
    return "http.readonly_json_probe requires a non-empty identity_field";
  }
}

const builtinRecipes: Record<keyof typeof builtinKinds, RecipeHandler> = {
  "rule_builder.seed_draft_rule": async (ctx, params) => {
    const prefix = typeof params.ruleId === "string" ? params.ruleId : "rule";
    const ruleId = params.ruleId && ctx.plan.authorization.scope_mode !== "sandbox_fixed" ? prefix : `${prefix}-${ctx.runMarker}`;
    const res = await fetchForRecipe(ctx, `${ctx.baseUrl}/api/fixtures/seed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ruleId, runMarker: ctx.runMarker })
    });
    if (!res.ok) {
      return { ok: false, error: `Seed failed with HTTP ${res.status}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    return { ok: true, data };
  },

  "rule_builder.probe_condition": async (ctx, params) => {
    const ruleId = String(ctx.vars.rule_id ?? getPathValue(ctx.vars, "seed.ruleId") ?? params.ruleId ?? "");
    const conditionId = String(ctx.sameFlowKey ?? ctx.vars.condition_id ?? "");
    if (!ruleId || !conditionId) {
      return { ok: false, error: "Missing ruleId or same-flow conditionId for read-only backend probe" };
    }
    const res = await fetchForRecipe(ctx, `${ctx.baseUrl}/api/rules/${encodeURIComponent(ruleId)}`, {
      method: "GET"
    });
    if (!res.ok) {
      return { ok: false, error: `Backend probe failed with HTTP ${res.status}` };
    }
    const rule = (await res.json()) as {
      ruleId: string;
      version: number;
      conditions: Array<Record<string, unknown>>;
    };
    const cond = rule.conditions.find((c) => c.conditionId === conditionId);
    if (rule.ruleId !== ruleId || !cond || (cond.runMarker !== undefined && cond.runMarker !== ctx.runMarker)) {
      return { ok: false, error: `Condition '${conditionId}' not found in rule '${ruleId}'` };
    }
    return {
      ok: true,
      data: {
        ...cond,
        ruleId: rule.ruleId,
        ruleVersion: rule.version
      }
    };
  },

  "rule_builder.probe_by_marker": async (ctx, params) => {
    const ruleId = String(params.ruleId ?? getPathValue(ctx.vars, "seed.ruleId") ?? ctx.vars.rule_id ?? "");
    const marker = ctx.runMarker;
    if (params.runMarker !== undefined && params.runMarker !== marker) return { ok: false, error: "Marker does not match this run" };
    if (!ruleId) {
      const response = await fetchForRecipe(ctx, ctx.baseUrl + "/api/rules?runMarker=" + encodeURIComponent(marker), { method: "GET" });
      if (!response.ok) return { ok: false, error: "Marker lookup unavailable" };
      const result = await response.json();
      if (result?.runMarker !== marker || !Array.isArray(result.records) || result.records.length > 1 ||
          result.records.some((r: Record<string, unknown>) => r?.runMarker !== marker || typeof r.ruleId !== "string" || !r.ruleId)) {
        return { ok: false, error: "Marker lookup did not return an authoritative unique record" };
      }
      if (ctx.sameFlowKey !== undefined) return { ok: false, error: "Backend assertion requires a correlated record key" };
      return { ok: true, data: { exists: result.records.length === 1, record_key: result.records[0]?.ruleId } };
    }
    const res = await fetchForRecipe(ctx, `${ctx.baseUrl}/api/rules/${encodeURIComponent(ruleId)}`, {
      method: "GET"
    });
    if (res.status === 404) {
      if (ctx.sameFlowKey !== undefined) return { ok: false, error: "No record matches the same-flow key" };
      return { ok: true, data: { exists: false, matched_conditions: [] } };
    }
    if (!res.ok) {
      return { ok: false, error: `Reconciliation probe failed with HTTP ${res.status}` };
    }
    const rule = (await res.json()) as {
      ruleId: string;
      runMarker?: string;
      version: number;
      conditions: Array<Record<string, unknown>>;
    };
    let matched = rule.conditions.filter(
      (c) => c.runMarker === marker && !String(c.conditionId ?? "").startsWith("cond-seed-")
    );
    if (rule.ruleId !== ruleId || (rule.runMarker !== undefined && rule.runMarker !== marker)) {
      return { ok: false, error: "Rule identity does not match this run" };
    }
    if (ctx.sameFlowKey !== undefined) {
      matched = matched.filter(c => c.conditionId === ctx.sameFlowKey || marker === ctx.sameFlowKey || ruleId === ctx.sameFlowKey);
      if (!matched.length) return { ok: false, error: "No marker match for the same-flow key" };
    }
    if (params.setup === true && rule.runMarker !== marker) return { ok: false, error: "Setup marker is unverified" };
    return {
      ok: true,
      data: {
        exists: params.setup === true || matched.length > 0,
        matched_conditions: matched,
        ruleVersion: rule.version
      }
    };
  },

  "rule_builder.cleanup_rule": async (ctx, params) => {
    if (!ctx.plan.cleanup_authorized) {
      return { ok: false, error: "POLICY_BLOCKED: cleanup_authorized is false in RunPlan" };
    }
    const ruleId = String(params.ruleId ?? getPathValue(ctx.vars, "seed.ruleId") ?? ctx.vars.rule_id ?? "");
    if (!ruleId) {
      return { ok: false, error: "No ruleId available for per-record cleanup" };
    }
    const res = await fetchForRecipe(ctx,
      `${ctx.baseUrl}/api/rules/${encodeURIComponent(ruleId)}?runMarker=${encodeURIComponent(ctx.runMarker)}`,
      { method: "DELETE" }
    );
    if (res.status === 404) {
      return { ok: true, data: { deleted: false, already_absent: true, ruleId } };
    }
    if (!res.ok) {
      return { ok: false, error: `Cleanup DELETE failed with HTTP ${res.status}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    return { ok: true, data };
  },

  "http.readonly_json_probe": async (ctx, params) => {
    const rawPath = String(params.path ?? "");
    if (!rawPath) {
      return { ok: false, error: "http.readonly_json_probe requires params.path" };
    }
    if (!["string", "number"].includes(typeof ctx.sameFlowKey) || !String(ctx.sameFlowKey).trim()) {
      return { ok: false, error: "http.readonly_json_probe requires a non-empty same-flow key" };
    }
    const error = probeIdentityBinding(rawPath, ctx.sameFlowVarName, params.identity_field);
    if (error) return { ok: false, error };
    const resolvedPath = rawPath.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (_, key: string) =>
      key === "same_flow_key" || key === ctx.sameFlowVarName ? encodeURIComponent(String(ctx.sameFlowKey)) :
        String(getPathValue(ctx.vars, key) ?? ""));
    const url = new URL(resolvedPath, ctx.baseUrl);
    if (url.origin !== new URL(ctx.baseUrl).origin) throw new PolicyError("Probe URL outside target origin");
    const res = await fetchForRecipe(ctx, url, { method: "GET" });
    if (!res.ok) {
      return { ok: false, error: `Read-only HTTP probe failed with HTTP ${res.status}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
    if (typeof params.identity_field === "string" && String(getPathValue(data, params.identity_field) ?? "") !== String(ctx.sameFlowKey)) {
      return { ok: false, error: "Read-only HTTP probe identity_field does not match the same-flow key" };
    }
    return { ok: true, data };
  }
};

export async function runRegisteredRecipe(
  recipeId: string,
  ctx: RecipeContext,
  params: Record<string, unknown> = {},
  customRecipes: Record<string, RecipeHandler> = {}
): Promise<RecipeOutput> {
  assertRecipeAllowed(ctx.plan, recipeId);
  if (!recipeKind(recipeId, customRecipes)) throw new PolicyError(`Missing registered recipe kind for '${recipeId}'`);
  const handler = Object.hasOwn(customRecipes, recipeId) ? customRecipes[recipeId] :
    Object.hasOwn(builtinRecipes, recipeId) ? builtinRecipes[recipeId as keyof typeof builtinKinds] : undefined;
  if (!handler) {
    throw new Error(`Unknown recipe_id: '${recipeId}'`);
  }
  return handler(ctx, params);
}
