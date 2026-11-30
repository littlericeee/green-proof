import { PolicyError, type RunPlanContract } from "../types.js";

export interface RecipeContext {
  baseUrl: string;
  runMarker: string;
  plan: RunPlanContract;
  vars: Record<string, unknown>;
  sameFlowKey?: unknown;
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
) => Promise<RecipeOutput>) & { kind?: RecipeKind };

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

const builtinRecipes: Record<keyof typeof builtinKinds, RecipeHandler> = {
  "rule_builder.seed_draft_rule": async (ctx, params) => {
    const ruleId = typeof params.ruleId === "string" ? params.ruleId : `rule-${ctx.runMarker}`;
    const res = await fetch(`${ctx.baseUrl}/api/fixtures/seed`, {
      method: "POST",
      redirect: "error",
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
    const res = await fetch(`${ctx.baseUrl}/api/rules/${encodeURIComponent(ruleId)}`, {
      method: "GET", redirect: "error"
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
    if (!cond) {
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
    const marker = String(params.runMarker ?? ctx.runMarker);
    if (!ruleId) {
      return { ok: false, error: "Missing ruleId for crash reconciliation probe" };
    }
    const res = await fetch(`${ctx.baseUrl}/api/rules/${encodeURIComponent(ruleId)}`, {
      method: "GET", redirect: "error"
    });
    if (res.status === 404) {
      return { ok: true, data: { exists: false, matched_conditions: [] } };
    }
    if (!res.ok) {
      return { ok: false, error: `Reconciliation probe failed with HTTP ${res.status}` };
    }
    const rule = (await res.json()) as {
      ruleId: string;
      version: number;
      conditions: Array<Record<string, unknown>>;
    };
    const matched = rule.conditions.filter(
      (c) => c.runMarker === marker && !String(c.conditionId ?? "").startsWith("cond-seed-")
    );
    return {
      ok: true,
      data: {
        exists: matched.length > 0,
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
    const res = await fetch(
      `${ctx.baseUrl}/api/rules/${encodeURIComponent(ruleId)}?runMarker=${encodeURIComponent(ctx.runMarker)}`,
      { method: "DELETE", redirect: "error" }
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
    const resolvedPath = interpolateTemplate(rawPath, ctx.vars);
    const url = new URL(resolvedPath, ctx.baseUrl);
    if (url.origin !== new URL(ctx.baseUrl).origin) throw new PolicyError("Probe URL outside target origin");
    const res = await fetch(url, { method: "GET", redirect: "error" });
    if (!res.ok) {
      return { ok: false, error: `Read-only HTTP probe failed with HTTP ${res.status}` };
    }
    const data = (await res.json()) as Record<string, unknown>;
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
