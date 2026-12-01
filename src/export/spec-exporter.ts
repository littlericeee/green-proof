import { readFileSync } from "node:fs";
import { join } from "node:path";
import { usesMarkerAsRecordKey } from "../../templates/support/http-recipes.js";
import { validateExternalStorageStatePath } from "../auth/store.js";
import { computeControlMapDigest, resolveContractsDir, validateContract } from "../contracts/validator.js";
import { probeIdentityBinding } from "../runner/recipes.js";
import { ContractError, PolicyError, type AssertionSpec, type ControlBinding, type ControlMapContract,
  type LocatorSpec, type PreconditionRecipe, type ScenarioContract, type SpecExportOptions, type SpecExportResult, type SutStep } from "../types.js";
import { locatorHelpers, networkHelpers, originGuardHelpers } from "./standalone-helpers.js";

// Also safe inside single-line provenance and debt comments.
function literal(value: unknown): string {
  if (value === undefined) return "undefined";
  const json = JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  // Object-literal syntax treats this JSON key as a prototype setter.
  return typeof value === "object" && json.includes('"__proto__":') ? `JSON.parse(${JSON.stringify(json)})` : json;
}
function indent(code: string, spaces = 2): string {
  return code.split("\n").map(line => line ? " ".repeat(spaces) + line : "").join("\n");
}
function testStep(label: string, body: string): string {
  return `await test.step(${literal(label)}, async () => {\n${indent(body)}\n});`;
}
function todo(kind: string, id?: string) {
  return `throw new Error(${literal("Implement " + kind + " recipe " + (id ?? "(missing)"))});`;
}

function referencedBindings(scenario: ScenarioContract, map: ControlMapContract) {
  const ids = new Set<string>();
  const controls = new Map(map.controls.map(control => [control.control_id, control]));
  const watches = new Set(scenario.network_watches?.map(w => w.watch_id));
  function control(id?: string) {
    if (!id || !controls.has(id)) throw new ContractError("Unknown control_id: " + (id ?? "(missing)"));
    ids.add(id);
  }
  function watch(id?: string) {
    if (!id || !watches.has(id)) throw new ContractError("Unknown watch_id: " + (id ?? "(missing)"));
  }
  for (const step of scenario.sut_steps) {
    if (step.control_id !== undefined || !["navigate", "wait_for_business_signal", "press_key"].includes(step.action)) control(step.control_id);
    if (step.watch_id !== undefined) watch(step.watch_id);
    if (step.wait_signal?.control_id !== undefined) control(step.wait_signal.control_id);
    if (step.wait_signal?.watch_id !== undefined) watch(step.wait_signal.watch_id);
    if (step.wait_signal?.kind === "aria_not_busy") control(step.wait_signal.control_id ?? step.control_id);
  }
  for (const a of scenario.assertions) {
    if (a.channel === "ui") control(a.control_id);
    if (a.channel === "network") watch(a.watch_id);
  }
  return map.controls.filter(c => ids.has(c.control_id));
}

function recommendation(control: ControlBinding) {
  const fallback = control.som_fallback!;
  return `${literal(control.control_id)} requires a stable binding. Add data-testid=${literal(fallback.recommended_testid ?? control.control_id)} or aria-label=${literal(fallback.recommended_aria_label ?? control.control_id)}.`;
}

function bindingsSource(controls: ControlBinding[], map: ControlMapContract) {
  const locator = ({ audited_legacy_reason, ...binding }: LocatorSpec) => binding;
  const scopes = map.containers.filter(c => controls.some(control => control.container_id === c.container_id));
  const containers = scopes.map(c => `  [${literal(c.container_id)}, ${literal({ locator: locator(c.locator), template: c.node_locator_template })}],`);
  const bindings = controls.map(c => {
    const comment = c.strategy_tier === "tier3_som_visual" ? "  // TODO(testability-debt): " + recommendation(c) + "\n" : "";
    return comment + `  [${literal(c.control_id)}, ${literal({ locator: locator(c.locator), container: c.container_id, nodeScoped: c.node_scoped })}],`;
  });
  return ["const containers = new Map<string, Scope>([", ...containers, "]);",
    "const controls = new Map<string, Control>([", ...bindings, "]);"].join("\n");
}

function setupSource(pre: PreconditionRecipe, cleanup: ScenarioContract["cleanup"]) {
  if (pre.recipe_id === "http.seed_json_post") {
    return `writeOutcomeUnknown = true;
const out = await runHttpWriteRecipe("POST", await recipeContext(), ${literal(pre.params)});
if (!out.ok || !out.data) throw new Error(out.error ?? "Seed failed");
const seed = out.data;
runtimeVars.seed = seed;
for (const [name, value] of Object.entries(seed._extracted_vars ?? {})) {
  if (isFlowVariable(name)) runtimeVars[name] = sameFlowVars[name] = value;
}
if (isRecordKey(seed.record_key)) runtimeVars.record_key = sameFlowVars.record_key = seed.record_key;
${cleanup.required && cleanup.recipe_id === "http.cleanup_delete" ? `rememberRecord(seed.record_key ?? getPathValue(seed._extracted_vars, ${literal(cleanup.same_flow_var ?? "record_key")}) ?? seed.id);` : ""}
writeOutcomeUnknown = false;`;
  }
  if (pre.recipe_id !== "rule_builder.seed_draft_rule") return todo("precondition", pre.recipe_id);
  const id = literal(typeof pre.params.ruleId === "string" ? pre.params.ruleId : "rule") + ' + "-" + runMarker';
  return `const response = await request.post(\`\${API_BASE_URL}/api/fixtures/seed\`, { data: { ruleId: ${id}, runMarker }, maxRedirects: 0 });
expect(response.ok(), "Seed failed").toBe(true);
const seed = await response.json();
runtimeVars.seed = seed;
runtimeVars.rule_id = sameFlowVars.rule_id = requireKey(seed.ruleId, "seed.ruleId");${cleanup.required && cleanup.recipe_id === "rule_builder.cleanup_rule" ? "\nrememberRecord(seed.ruleId);" : ""}`;
}

function tracksRecords(cleanup: ScenarioContract["cleanup"]) {
  return cleanup.required && ["http.cleanup_delete", "rule_builder.cleanup_rule"].includes(cleanup.recipe_id ?? "");
}

function uiStepSource(step: SutStep, cleanup: ScenarioContract["cleanup"]) {
  const signal = step.action === "wait_for_business_signal" ? step.wait_signal : undefined;
  const loc = `const locator = resolveControlLocator(page, ${literal(signal?.control_id ?? step.control_id)}, ${literal(signal?.node_id ?? step.node_id)});`;
  const value = `interpolateTemplate(${literal(step.value)}, runtimeVars)`;
  let action: string;
  let waitFor: string | undefined;
  switch (step.action) {
    case "navigate":
      action = `const target = sameOrigin(interpolateTemplate(${literal(step.url_path)}, runtimeVars));
await page.goto(target.href, { waitUntil: "domcontentloaded", timeout: remaining() });`;
      break;
    case "expand_node":
    case "click_control": action = loc + "\nawait locator.click({ timeout: remaining() });"; break;
    case "fill_control": action = loc + `\nawait locator.fill(${value}, { timeout: remaining() });`; break;
    case "press_key":
      action = step.control_id === undefined ? `await page.keyboard.press(${literal(step.value)});` :
        loc + `\nawait locator.press(${literal(step.value)}, { timeout: remaining() });`;
      break;
    case "check_control": action = loc + "\nawait locator.check({ timeout: remaining() });"; break;
    case "uncheck_control": action = loc + "\nawait locator.uncheck({ timeout: remaining() });"; break;
    case "select_option": action = loc + `\nawait locator.selectOption(${value}, { timeout: remaining() });`; break;
    case "assert_visible": action = loc + "\nawait expect(locator).toBeVisible({ timeout: remaining() });"; break;
    case "wait_for_business_signal":
      if (!signal || signal.kind === "response_watch") {
        waitFor = signal?.watch_id ?? step.watch_id;
        action = "// network.step waits for the specified response watch.";
      } else if (signal.kind === "node_children_loaded") {
        action = `await page.waitForFunction(id => {
  const tree = document.querySelector('[data-testid="condition-tree"]');
  const node = tree?.querySelector('[data-node-id="' + CSS.escape(id) + '"]');
  const children = node?.querySelector<HTMLElement>('[data-testid="node-children"]');
  return tree?.getAttribute("aria-busy") === "false" && children && !children.hidden && !children.querySelector(".loading-hint");
}, ${literal(signal.node_id ?? step.node_id)}, { timeout: remaining() });`;
      } else {
        action = loc + "\nawait expect(locator).toBeVisible({ timeout: remaining() });";
        if (signal.kind === "aria_not_busy") action += `
await page.waitForFunction(el => el.isConnected && el.getAttribute("aria-busy") === "false" && !(el as HTMLSelectElement).disabled,
  await locator.elementHandle({ timeout: remaining() }), { timeout: remaining() });`;
      }
      if (signal?.expected_text !== undefined) {
        action += `\n{ ${loc}\nawait expect(locator).toContainText(${literal(signal.expected_text)}, { timeout: remaining() }); }`;
      }
      break;
  }
  const name = literal(cleanup.same_flow_var ?? (cleanup.recipe_id === "rule_builder.cleanup_rule" ? "rule_id" : "record_key"));
  const remember = step.is_write_action && tracksRecords(cleanup) ? `, (fields, watch) => {
  const reuse = ![${name}, "record_key", "id"].some(k => Object.hasOwn(watch.extract_vars ?? {}, k));
  if (watch.watch_id !== ${literal(step.watch_id)} && reuse) return;
  rememberRecord(fields[${name}] ?? fields.record_key ?? fields.id, reuse, { ...runtimeVars, ...fields });
}` : "";
  const execute = `await network.step(${step.timeout_ms ?? 8000}, ${literal(step.watch_id)}, ${!!step.is_write_action}, ${literal(waitFor)}, async (remaining) => {\n${indent(action)}\n}${remember});`;
  return testStep(step.step_id + " " + step.action, step.is_write_action ?
    "writeOutcomeUnknown = true;\ninWriteStep = true;\ntry {\n" + indent(execute) +
    "\n} finally { inWriteStep = false; }\nwriteOutcomeUnknown = false;" : execute);
}

function backendSource(a: AssertionSpec): string {
  const params = a.probe_params ?? {};
  const compare = `expect(compareExpected(${literal(a.comparator)}, ${literal(a.expected)}, ${a.field_path ? `getPathValue(data, ${literal(a.field_path)})` : "data"})).toBe(true);`;
  let read: string;
  switch (a.probe_recipe) {
    case "rule_builder.probe_condition":
      read = `const ruleId = requireKey(runtimeVars.rule_id ?? ${literal(params.ruleId)}, "rule_id");
const response = await request.get(\`\${API_BASE_URL}/api/rules/\${encodeURIComponent(ruleId)}\`, { maxRedirects: 0 });
expect(response.ok(), "Rule readback failed").toBe(true);
const rule = await response.json();
const condition = rule.conditions.find((c: Vars) => c.conditionId === sameFlowKey);
expect(condition, "Same-flow condition missing in backend readback").toBeDefined();
expect(rule.ruleId).toBe(ruleId);
if (condition.runMarker !== undefined) expect(condition.runMarker).toBe(runMarker);
const data = { ...condition, ruleId: rule.ruleId, ruleVersion: rule.version };`;
      break;
    case "rule_builder.probe_by_marker":
      read = (params.runMarker == null ? "" : `expect(runMarker, "Marker probe must identify this run").toBe(${literal(String(params.runMarker))});\n`)
        + `const ruleId = requireKey(${params.ruleId != null ? literal(params.ruleId) : "getPathValue(runtimeVars, \"seed.ruleId\") ?? runtimeVars.rule_id"}, "rule_id");
const response = await request.get(\`\${API_BASE_URL}/api/rules/\${encodeURIComponent(ruleId)}\`, { maxRedirects: 0 });
let data: Vars = { exists: false, matched_conditions: [] };
expect(response.ok(), "No same-flow marker record").toBe(true);
if (response.ok()) {
  expect(response.ok(), "Marker probe failed").toBe(true);
  const rule = await response.json();
  const matched = rule.conditions.filter((c: Vars) => c.runMarker === runMarker && !String(c.conditionId ?? "").startsWith("cond-seed-") &&
    (c.conditionId === sameFlowKey || sameFlowKey === runMarker || sameFlowKey === ruleId));
  expect(rule.ruleId).toBe(ruleId);
  if (rule.runMarker !== undefined) expect(rule.runMarker).toBe(runMarker);
  expect(matched.length).toBeGreaterThan(0);
  data = { exists: matched.length > 0, matched_conditions: matched, ruleVersion: rule.version };
}`;
      break;
    case "http.readonly_json_probe": {
      const path = String(params.path ?? "");
      const error = probeIdentityBinding(path, a.same_flow_var, params.identity_field);
      if (error) return `throw new Error(${literal(error)});`;
      read = `const path = ${literal(path)}.replace(/\\$\\{([A-Za-z0-9_.-]+)\\}/g, (_, key: string) =>
  key === "same_flow_key" || key === ${literal(a.same_flow_var)} ? encodeURIComponent(String(sameFlowKey)) : String((Object.hasOwn(runtimeVars, key) ? runtimeVars[key] : getPathValue(runtimeVars, key)) ?? ""));
expect(path, "HTTP probe requires params.path").not.toBe("");
const response = await request.get(sameOrigin(path).href, { maxRedirects: 0 });
expect(response.ok(), "Read-only probe failed").toBe(true);
const data = await response.json();`;
      if (typeof params.identity_field === "string") read += `
expect(String(getPathValue(data, ${literal(params.identity_field)}) ?? ""), "Read-only probe identity_field mismatch").toBe(String(sameFlowKey));`;
      break;
    }
    default: return todo("backend probe", a.probe_recipe);
  }
  return `const sameFlowKey = sameFlowVars[${literal(a.same_flow_var ?? "")}];
requireKey(sameFlowKey, ${literal(a.same_flow_var ?? "(missing)")});
${read}
${compare}`;
}

function assertionSource(a: AssertionSpec): string {
  let body: string;
  if (a.channel === "backend") body = backendSource(a);
  else if (a.channel === "ui") {
    const loc = `const locator = resolveControlLocator(page, ${literal(a.control_id)}, ${literal(a.node_id)});`;
    body = a.comparator === "exists" ? loc + `\nexpect((await locator.filter({ visible: true }).count()) > 0).toBe(${Boolean(a.expected)});` :
      loc + `\nawait expect(locator).toBeVisible();
await expect.poll(async () => compareExpected(${literal(a.comparator)}, ${literal(a.expected)}, (await locator.innerText()).trim())).toBe(true);`;
  } else {
    const actual = a.comparator === "status_ok" || !a.field_path ? "event.status" : `getPathValue(await event.fields, ${literal(a.field_path)})`;
    body = `const event = network.history.get(${literal(a.watch_id)});
if (!event) throw new Error(${literal("No captured response for " + a.watch_id)});
expect(compareExpected(${literal(a.comparator)}, ${literal(a.expected)}, ${actual})).toBe(true);`;
  }
  if (!a.mandatory) body = `try {\n${indent(body)}\n} catch (err) {
  test.info().annotations.push({ type: "optional-assertion-failed", description: ${literal(a.assertion_id + ": ")} + String(err) });
}`;
  return testStep(a.assertion_id + " " + a.channel, body);
}

function exportAuthorization(options: SpecExportOptions, scenario: ScenarioContract, map: ControlMapContract, sideEffects: boolean) {
  if (options.planId === undefined) {
    if (sideEffects) throw new PolicyError("Export with side effects requires --plan-id");
    return;
  }
  let plan;
  try { plan = options.ledger.getRunPlan(options.planId); }
  catch (error) {
    if (error instanceof SyntaxError) throw new PolicyError("Invalid RunPlan JSON");
    throw error;
  }
  if (!plan || !validateContract("run-plan", plan).valid || plan.plan_id !== options.planId ||
      !plan.plan_sha256 || !plan.authorization.approved ||
      (plan.authorization.expires_at && !(Date.parse(plan.authorization.expires_at) > Date.now()))) {
    throw new PolicyError("Export requires a valid, digest-bound, approved and unexpired RunPlan");
  }
  if (plan.scenario_ref.scenario_id !== scenario.scenario_id || plan.scenario_ref.version !== scenario.version ||
      plan.scenario_ref.scenario_sha256 !== scenario.sealed!.scenario_sha256 || plan.map_ref.map_id !== map.map_id ||
      plan.map_ref.version !== map.version || plan.map_ref.map_sha256 !== computeControlMapDigest(map)) {
    throw new PolicyError("RunPlan does not match the exported scenario and map");
  }
  const recipes = [...scenario.preconditions.map(p => p.recipe_id), ...scenario.assertions.filter(a => a.channel === "backend").map(a => a.probe_recipe),
    ...(scenario.cleanup.recipe_id ? [scenario.cleanup.recipe_id] : [])];
  if (sideEffects && plan.authorization.scope_mode !== "sandbox_fixed") {
    throw new PolicyError("Repeatable standalone write exports require a sandbox_fixed plan. Execute single-use per_run plans via green-proof run exec for atomic ledger claiming.");
  }
  if ((scenario.cleanup.required && !plan.cleanup_authorized) || recipes.some(id => !id || !plan.allowed_recipes.includes(id))) {
    throw new PolicyError("RunPlan does not authorize exported side effects or recipes");
  }
  return plan;
}

function httpUrl(base: string) {
  const url = URL.parse(base);
  if (!url || !["http:", "https:"].includes(url.protocol)) throw new PolicyError("Export target must use HTTP or HTTPS");
  return url;
}

function cleanupSource(cleanup: ScenarioContract["cleanup"]) {
  if (!tracksRecords(cleanup)) return todo("cleanup", cleanup.recipe_id);
  const remove = cleanup.recipe_id === "http.cleanup_delete" ? `const out = await runHttpWriteRecipe("DELETE", { ...await recipeContext(), vars: cleanup_vars, sameFlowKey: record_key,
    sameFlowVarName: ${literal(cleanup.same_flow_var)} }, ${literal(cleanup.params ?? {})});
if (!out.ok) throw new Error(out.error ?? "Cleanup failed");` :
    `const response = await request.delete(\`\${API_BASE_URL}/api/rules/\${encodeURIComponent(record_key)}?runMarker=\${encodeURIComponent(runMarker)}\`, { maxRedirects: 0 });
expect(response.ok() || response.status() === 404, "Per-record cleanup failed").toBe(true);`;
  return `if (!records.size) rememberRecord(undefined, true);
const failures: string[] = [];
for (const { record_key, cleanup_vars } of records.values()) {
  try {
${indent(remove, 4)}
  } catch (error) { failures.push(record_key + ": " + String(error)); }
}
if (failures.length) throw new Error(failures.join("\\n"));`;
}

export function exportSealedScenarioToPlaywright(options: SpecExportOptions): SpecExportResult {
  const { ledger, scenarioId, mapId } = options;
  const scenario = ledger.getVerifiedSealedScenario(scenarioId, options.scenarioVersion);
  if (!scenario) throw new ContractError("Sealed scenario not found: " + scenarioId);
  const check = validateContract("scenario", scenario);
  if (!check.valid || !scenario.sealed) {
    throw new PolicyError("TAMPERED_SPEC: invalid or missing scenario seal. " + check.errors.join("\n"));
  }
  const map = ledger.getVerifiedControlMap(mapId, options.mapVersion);
  if (!map) throw new ContractError("Control map not found: " + mapId);
  const mapCheck = validateContract("control-map", map);
  if (!mapCheck.valid) throw new ContractError(mapCheck.errors.join("\n"));
  const sideEffects = scenario.preconditions.length > 0 || scenario.sut_steps.some(s => s.is_write_action) || scenario.cleanup.required;
  const plan = exportAuthorization(options, scenario, map, sideEffects);
  const controls = referencedBindings(scenario, map);
  const baseUrl = options.baseUrl ?? plan?.target.base_url ?? "http://127.0.0.1:8788";
  const target = httpUrl(baseUrl);
  const approved = plan && httpUrl(plan.target.base_url);
  if (approved && target.origin !== approved.origin) throw new PolicyError("Export base URL outside approved origin");
  const approvedPath = approved?.pathname.replace(/\/+$/, "") || "/";
  if (sideEffects && (target.pathname.replace(/\/+$/, "") || "/") !== approvedPath) {
    throw new PolicyError("Export base URL outside approved base path");
  }
  const debt = controls.filter(c => c.strategy_tier === "tier3_som_visual");
  const warnings = debt.map(recommendation);
  if (warnings.length && options.strictDeterministic) throw new PolicyError("Strict deterministic export blocked: " + warnings.join(" "));
  const storage = options.storageStatePath === undefined ? undefined : validateExternalStorageStatePath(options.storageStatePath);
  const provenance = { scenario_id: scenario.scenario_id, scenario_version: scenario.version, scenario_sha256: scenario.sealed.scenario_sha256,
    map_id: map.map_id, map_version: map.version, map_sha256: computeControlMapDigest(map) };
  const actions = [
    ...scenario.preconditions.map(p => testStep(p.recipe_id, setupSource(p, scenario.cleanup))),
    ...scenario.sut_steps.map(step => uiStepSource(step, scenario.cleanup)), ...scenario.assertions.map(assertionSource)
  ].join("\n\n");
  const cleanup = `if (writeOutcomeUnknown) {
  const recordKey = ${tracksRecords(scenario.cleanup) ? 'Array.from(records.values(), r => r.record_key).join(", ") || ' : ""}(sameFlowVars[${literal(scenario.cleanup.same_flow_var ?? "record_key")}] ?? runtimeVars.rule_id ?? "(unknown)");
  const message = "Reconciliation required; record preserved. runMarker=" + runMarker + ${literal(scenario.cleanup.recipe_id === "http.cleanup_delete" ? " recordKey=" : " ruleId=")} + recordKey;
  test.info().annotations.push({ type: "reconciliation-required", description: message });
  console.warn(message);
  if (!actionFailed) throw new Error(message);
} else {
${indent(testStep("cleanup", cleanupSource(scenario.cleanup)))}
}`;
  const body = scenario.cleanup.required ? `let actionFailed = false;
try {\n${indent(actions)}\n} catch (err) {
  actionFailed = true;
  throw err;
} finally {\n${indent(cleanup)}\n}` : actions;
  const totalTimeoutMs = Math.max(30_000, scenario.sut_steps.reduce((sum, step) => sum + (step.timeout_ms ?? 8000), 20_000)
    + 5000 * (scenario.preconditions.length + scenario.assertions.length + Number(scenario.cleanup.required)));
  const spec = [
    "// Generated from a sealed Scenario. Editing this file invalidates its correspondence to the seal.",
    ...Object.entries(provenance).map(([key, value]) => `// ${key}: ${value}`),
    'import { randomUUID } from "node:crypto";',
    'import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";', "",
    `const configuredBaseUrl = process.env.BASE_URL ?? ${literal(baseUrl)};`,
    `const BASE_URL = ${sideEffects ? literal(plan!.target.base_url) : "configuredBaseUrl"};`,
    `const APPROVED_ORIGIN = ${approved ? literal(approved.origin) : "new URL(BASE_URL).origin"};`,
    ...(sideEffects ? [
      `const APPROVED_BASE_PATH = ${literal(approvedPath)};`,
      `const API_BASE_URL = APPROVED_ORIGIN${approvedPath === "/" ? "" : " + APPROVED_BASE_PATH"};`
    ] : ['const API_BASE_URL = BASE_URL;']),
    'test.use({ serviceWorkers: "block" });',
    ...(storage ? [`test.use({ storageState: ${sideEffects ? "" : "process.env.GREEN_PROOF_STORAGE_STATE ?? "}${literal(storage)} });`] : []),
    "", readFileSync(join(resolveContractsDir(), "../templates/support/http-recipes.ts"), "utf8"),
    "", locatorHelpers, "", bindingsSource(controls, map), "", networkHelpers, "", originGuardHelpers, "",
    `test(${literal(scenario.title)}, async ({ page }) => {`,
    `  test.setTimeout(${totalTimeoutMs});`,
    '  const targetUrl = new URL(configuredBaseUrl);',
    '  if (!["http:", "https:"].includes(targetUrl.protocol) || targetUrl.origin !== APPROVED_ORIGIN) throw new Error("BASE_URL outside approved origin");',
    ...(sideEffects ? [String.raw`  if ((targetUrl.pathname.replace(/\/+$/, "") || "/") !== APPROVED_BASE_PATH) throw new Error("BASE_URL outside approved base path");`] : []),
    ...(plan?.authorization.expires_at ? [`  if (Date.now() >= ${Date.parse(plan.authorization.expires_at)}) throw new Error("RunPlan authorization expired");`] : []),
    '  const request = page.context().request;',
    '  const blockedRequests: string[] = [];',
    '  let writeOutcomeUnknown = false;',
    '  let inWriteStep = false;',
    `  await installOriginGuard(page.context(), page, APPROVED_ORIGIN, ${literal(sideEffects ? plan!.allowed_writes : [])}, blockedRequests, () => inWriteStep);`,
    '  const prefix = (process.env.GREEN_PROOF_RUN_MARKER ?? "gp-export").replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 51) || "gp-export";',
    '  const runMarker = prefix + "-" + randomUUID().slice(0, 12);',
    '  const runtimeVars: Vars = Object.assign(Object.create(null), { run_marker: runMarker });',
    '  const sameFlowVars: Vars = Object.create(null);',
    ...(scenario.preconditions.some(pre => pre.recipe_id === "http.seed_json_post") || scenario.cleanup.required && scenario.cleanup.recipe_id === "http.cleanup_delete" ? [
      `  const recipeContext = async () => ({ baseUrl: BASE_URL, vars: runtimeVars, runMarker, authCookies: await page.context().cookies(), plan: ${literal({
        target: { base_url: plan!.target.base_url }, allowed_writes: plan!.allowed_writes,
        allowed_recipes: plan!.allowed_recipes, cleanup_authorized: plan!.cleanup_authorized
      })} });`
    ] : []),
    ...(tracksRecords(scenario.cleanup) ? [
      '  const records = new Map<string, { record_key: string; cleanup_vars: Record<string, string> }>();',
      '  function rememberRecord(key: unknown, reuse = false, vars = runtimeVars) {',
      `    const cleanup_vars = cleanupBindings(${literal(scenario.cleanup.params?.path)}, ${literal(scenario.cleanup.same_flow_var)}, vars);`,
      `    if (reuse) key ??= priorCleanupKey(records.values(), cleanup_vars) ?? vars[${literal(scenario.cleanup.same_flow_var ?? (scenario.cleanup.recipe_id === "rule_builder.cleanup_rule" ? "rule_id" : "record_key"))}];`,
      `    const record_key = requireKey(${usesMarkerAsRecordKey(scenario.cleanup.params?.path, scenario.cleanup.same_flow_var) ? "key ?? runMarker" : "key"}, "cleanup record_key");`,
      '    records.set(canonical([record_key, cleanup_vars]), { record_key, cleanup_vars });',
      '  }'
    ] : []),
    `  const network = observeNetwork(page, ${literal(scenario.network_watches ?? [])}, runtimeVars, sameFlowVars);`,
    "", indent(body),
    '  expect(blockedRequests, "Unauthorized writes or cross-origin navigations blocked: " + blockedRequests.join(", ")).toEqual([]);',
    "});", ""
  ].join("\n");
  return { spec, ...provenance, testability_debt_controls: debt.map(c => c.control_id), warnings };
}
