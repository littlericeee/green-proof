import fs from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page, type Request, type Response } from "@playwright/test";
import { PolicyError } from "../types.js";
import {
  canonicalJson,
  computeControlMapDigest,
  computeRunPlanDigest,
  computeScenarioDigest,
  sha256Hex,
  validateContract
} from "../contracts/validator.js";
import { evaluateRunVerdict } from "../policy/verifier.js";
import { WorkspaceLedger } from "../storage/ledger.js";
import type {
  AssertionResultRecord,
  AssertionSpec,
  CapturedNetworkEvent,
  ControlBinding,
  ControlMapContract,
  LocatorSpec,
  NetworkWatchSpec,
  RunPlanContract,
  RunRecordContract,
  ScenarioContract,
  StepExecutionRecord,
  SutStep,
  TestabilityDebtItem,
  WriteIntentRecord
} from "../types.js";
import {
  getPathValue,
  interpolateTemplate,
  recipeKind,
  requireRecipeKind,
  runRegisteredRecipe,
  type RecipeHandler
} from "./recipes.js";
import {
  captureSetOfMark,
  clickSomCandidate,
  resolveSomCandidate,
  type SomResolverFn
} from "./som.js";

export interface ExecutePlanOptions {
  ledger: WorkspaceLedger;
  plan: RunPlanContract;
  scenario: ScenarioContract;
  controlMap: ControlMapContract;
  runId: string;
  attemptId?: string;
  headless?: boolean;
  somResolver?: SomResolverFn;
  customRecipes?: Record<string, RecipeHandler>;
  simulateCrashAfterSubmit?: boolean;
  browser?: Browser;
}

function buildLocatorFromSpec(root: Page | Locator, spec: LocatorSpec): Locator {
  switch (spec.strategy) {
    case "testid":
      return root.getByTestId(spec.value!);
    case "role":
      return root.getByRole(spec.role as Parameters<Page["getByRole"]>[0], {
        ...(spec.name ? { name: spec.name } : {}),
        ...(spec.exact !== undefined ? { exact: spec.exact } : {})
      });
    case "label":
      return root.getByLabel(spec.value!, { exact: spec.exact ?? false });
    case "text":
      return root.getByText(spec.value!, { exact: spec.exact ?? false });
    case "scoped_css":
      return root.locator(spec.value!);
  }
}

function resolveScopeRoot(page: Page, control: ControlBinding, map: ControlMapContract, nodeId?: string): Page | Locator {
  const container = map.containers.find((c) => c.container_id === control.container_id);
  if (control.node_scoped && (!nodeId || !container?.node_locator_template?.includes("${node_id}"))) {
    throw new Error(`LOCATOR_FAILED: '${control.control_id}' requires a node ID and node locator template`);
  }
  if (!container) return page;
  let scope: Page | Locator = buildLocatorFromSpec(page, container.locator);
  if (control.node_scoped) {
    // CSS escapes are valid inside either a quoted or unquoted attribute selector.
    const escaped = Array.from(nodeId!, c => "\\" + c.codePointAt(0)!.toString(16) + " ").join("");
    scope = scope.locator(container.node_locator_template!.replace("${node_id}", escaped));
  }
  return scope;
}

function compareExpected(comparator: AssertionSpec["comparator"], expected: unknown, actual: unknown): boolean {
  switch (comparator) {
    case "equals":
      return actual !== undefined && expected !== undefined && canonicalJson(actual) === canonicalJson(expected);
    case "contains":
      return typeof actual === "string" && typeof expected === "string" && actual.includes(expected);
    case "not_contains":
      return typeof actual === "string" && typeof expected === "string" && !actual.includes(expected);
    case "exists":
      return expected ? actual !== undefined && actual !== null : actual === undefined || actual === null;
    case "status_ok":
      return typeof actual === "number" && (actual >= 200 && actual < 300) === Boolean(expected);
    case "subset_match": {
      if (
        expected === null ||
        typeof expected !== "object" ||
        actual === null ||
        typeof actual !== "object"
      ) {
        return false;
      }
      const expObj = expected as Record<string, unknown>;
      const actObj = actual as Record<string, unknown>;
      return Object.entries(expObj).every(
        ([k, v]) => JSON.stringify(actObj[k]) === JSON.stringify(v)
      );
    }
  }
}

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

async function installOriginGuard(context: BrowserContext, page: Page, plan: RunPlanContract, unauthorizedWrites: string[]) {
  const targetOrigin = new URL(plan.target.base_url).origin;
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
            || (preservesWrite && !isWriteAllowed(method, next.pathname, plan.allowed_writes));
          if (blocked) unauthorizedWrites.push(`Blocked redirect: ${method} ${location}`);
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
    if ((write && (url.origin !== targetOrigin || !isWriteAllowed(method, url.pathname, plan.allowed_writes)))
        || (req.isNavigationRequest() && url.origin !== targetOrigin)) {
      unauthorizedWrites.push(`${method} ${url.origin}${url.pathname}`);
      await route.abort("blockedbyclient");
      return;
    }
    if (write || req.isNavigationRequest()) {
      try { await guardRedirects(req.frame().page()); }
      catch {
        unauthorizedWrites.push(`Cannot establish origin guard for ${method} ${url.pathname}`);
        await route.abort("blockedbyclient");
        return;
      }
    }
    await route.continue();
  });
}

function matchesWatch(response: Response, watch: NetworkWatchSpec, origin: string): boolean {
  const url = new URL(response.url());
  return url.origin === origin && response.request().method() === watch.method &&
    new RegExp(watch.url_pattern).test(url.pathname + url.search);
}

async function extractWatchedFields(response: Response, paths: Record<string, string>, deadline: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const body = await Promise.race([
      response.json().catch(() => undefined),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out reading watched response body")), Math.max(1, deadline - Date.now()));
      })
    ]);
    const fields: Record<string, unknown> = Object.create(null);
    for (const [name, field] of Object.entries(paths)) {
      const value = getPathValue(body, field);
      if (value != null && String(value).trim()) fields[name] = value;
    }
    return fields;
  } finally { clearTimeout(timer); }
}

export async function executeApprovedPlan(options: ExecutePlanOptions): Promise<RunRecordContract> {
  const {
    ledger,
    runId,
    attemptId = "attempt-1",
    headless = true,
    somResolver,
    customRecipes = {},
    simulateCrashAfterSubmit = false
  } = options;

  const { plan, scenario, controlMap } = structuredClone({ plan: options.plan, scenario: options.scenario, controlMap: options.controlMap });
  const startedAt = new Date().toISOString();
  const unresolved = ledger.listUnreconciledWriteIntents();

  const planValidation = validateContract("run-plan", plan);
  const scenarioValidation = validateContract("scenario", scenario);
  const mapValidation = validateContract("control-map", controlMap);
  const planDigest = plan.plan_sha256 ?? computeRunPlanDigest(plan);
  const scenarioDigest = scenario.sealed?.scenario_sha256 ?? computeScenarioDigest(scenario);
  const mapDigest = computeControlMapDigest(controlMap);

  const steps: StepExecutionRecord[] = [];
  const assertions: AssertionResultRecord[] = [];
  const writeIntents: WriteIntentRecord[] = [];
  const testabilityDebt: TestabilityDebtItem[] = [];
  const consoleErrors: string[] = [];
  const unauthorizedWrites: string[] = [];
  const capturedWatchEvents = new Map<string, CapturedNetworkEvent[]>();
  const runtimeVars: Record<string, unknown> = Object.assign(Object.create(null), { run_marker: plan.run_marker });
  const sameFlowVars: Record<string, unknown> = Object.create(null);
  let modelCallsCount = 0;

  let cleanupResult: RunRecordContract["cleanup_result"] = {
    required: scenario.cleanup?.required ?? false,
    executed: false,
    status: "SKIPPED"
  };

  // Pre-launch authorization & seal checks
  const preflightErrors: string[] = [];
  if (unresolved.length) preflightErrors.push("Unreconciled write intents block new runs");
  if (!planValidation.valid) preflightErrors.push(`Invalid RunPlan: ${planValidation.errors.join("; ")}`);
  if (!scenarioValidation.valid) preflightErrors.push(`Invalid Scenario: ${scenarioValidation.errors.join("; ")}`);
  if (!mapValidation.valid) preflightErrors.push(`Invalid ControlMap: ${mapValidation.errors.join("; ")}`);
  if (!plan.authorization.approved) preflightErrors.push("RunPlan is not approved (authorization.approved=false)");
  if (plan.scenario_ref.scenario_id !== scenario.scenario_id || plan.scenario_ref.version !== scenario.version ||
      plan.scenario_ref.scenario_sha256 !== scenarioDigest) {
    preflightErrors.push("TAMPERED_SPEC: Scenario digest does not match approved RunPlan");
  }
  if (plan.map_ref.map_id !== controlMap.map_id || plan.map_ref.version !== controlMap.version || plan.map_ref.map_sha256 !== mapDigest) {
    preflightErrors.push("ControlMap digest does not match approved RunPlan");
  }

  const sealedInLedger = scenarioValidation.valid ? ledger.getSealedScenario(scenario.scenario_id, scenario.version) : undefined;
  if (!scenario.sealed || !sealedInLedger?.sealed || sealedInLedger.sealed.scenario_sha256 !== scenarioDigest ||
      computeScenarioDigest(sealedInLedger) !== scenarioDigest) {
    preflightErrors.push("TAMPERED_SPEC: Scenario digest disagrees with sealed ledger baseline");
  }

  if (plan.authorization.expires_at && Date.parse(plan.authorization.expires_at) <= Date.now()) {
    preflightErrors.push("Plan authorization has expired");
  }
  if (scenarioValidation.valid && planValidation.valid && plan.authorization.scope_mode === "readonly_session" && (plan.allowed_writes.length ||
      scenario.sut_steps.some(step => step.is_write_action) || scenario.cleanup.required ||
      [...plan.allowed_recipes, ...scenario.preconditions.map(pre => pre.recipe_id)].some(id => recipeKind(id, customRecipes) !== "readonly_probe"))) {
    preflightErrors.push("Read-only authorization cannot execute write actions or recipes");
  }
  const recordBase = {
    contract_version: "1.0.0" as const, run_id: runId, attempt_id: attemptId, plan_id: plan.plan_id,
    plan_sha256: planDigest, scenario_id: scenario.scenario_id, scenario_version: scenario.version,
    scenario_sha256: scenarioDigest, map_id: controlMap.map_id, map_version: controlMap.version, map_sha256: mapDigest,
    coverage_mode: scenario.coverage_mode, target_url: plan.target.base_url, build_id: plan.target.build_id,
    run_marker: plan.run_marker, started_at: startedAt, cleanup_result: cleanupResult
  };
  const initial: RunRecordContract = {
    ...recordBase, phase: "executing", overall_verdict: "INCOMPLETE", release_gate_eligible: false,
    steps: [], assertions: [], console_errors: [], write_intents: [], testability_debt: [], same_flow_vars: {},
    tamper_checks: { scenario_hash_valid: scenarioValidation.valid && !!sealedInLedger?.sealed &&
      sealedInLedger.sealed.scenario_sha256 === scenarioDigest && !!scenario.sealed, ui_steps_verified: false,
      same_flow_correlation_valid: false, unauthorized_writes_detected: false },
    model_calls_count: 0, triage: { category: "unknown", summary: "Execution has started" }
  };
  let evidenceDir: string;
  try {
    if (preflightErrors.length) throw new PolicyError(preflightErrors.join(" | "));
    evidenceDir = ledger.beginRun(initial, plan);
  } catch (err) {
    if (!(err instanceof PolicyError)) throw err;
    return { ...initial, phase: "finalized", finished_at: new Date().toISOString(), overall_verdict: "BLOCKED",
      stop_reason: err.message, triage: { category: "unknown", summary: err.message } };
  }
  const targetOrigin = new URL(plan.target.base_url).origin;

  // Phase: setup preconditions
  let preflightFailure: string | undefined;

  try {
    for (const pre of scenario.preconditions) {
      const out = await runRegisteredRecipe(
        pre.recipe_id,
        { baseUrl: plan.target.base_url, runMarker: plan.run_marker, plan, vars: runtimeVars },
        pre.params,
        customRecipes
      );
      if (!out.ok) {
        preflightFailure = `Precondition '${pre.recipe_id}' failed: ${out.error ?? "unknown"}`;
        break;
      }
      if (out.data) {
        runtimeVars.seed = out.data;
        if (typeof out.data.ruleId === "string") {
          runtimeVars.rule_id = out.data.ruleId;
          sameFlowVars.rule_id = out.data.ruleId;
        }
      }
    }
  } catch (err) {
    preflightFailure = err instanceof Error ? err.message : String(err);
  }

  const ownsBrowser = !options.browser;
  let browser: Browser | null = options.browser ?? null;
  let stopReason: string | undefined = preflightFailure;
  let crashedAfterSubmit = false;
  let context: BrowserContext | undefined;

  if (!preflightFailure) {
    try {
      browser ??= await chromium.launch({ headless });
      context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        serviceWorkers: "block"
      });
      const page = await context.newPage();

      await installOriginGuard(context, page, plan, unauthorizedWrites);
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => {
        consoleErrors.push(err.message);
      });

      // Passive network watch listener
      const watches: NetworkWatchSpec[] = scenario.network_watches ?? [];
      type StepCapture = { events: CapturedNetworkEvent[]; parses: Promise<void>[]; step: SutStep; deadline: number; error?: string };
      let active: StepCapture | undefined;
      const owners = new WeakMap<Request, StepCapture>();
      page.on("request", request => { if (active) owners.set(request, active); });
      page.on("response", response => {
        if (!active) return;
        const capture = active;
        const owner = owners.get(response.request());
        const step = capture.step;
        const waitingFor = step.action === "wait_for_business_signal" &&
          (!step.wait_signal || step.wait_signal.kind === "response_watch") ? step.wait_signal?.watch_id ?? step.watch_id : undefined;
        for (const watch of watches) {
          if (owner !== capture && waitingFor !== watch.watch_id) continue;
          if (!matchesWatch(response, watch, targetOrigin)) continue;
          const extracted: Record<string, unknown> = Object.create(null);
          const url = new URL(response.url());
          const event = { watch_id: watch.watch_id, method: watch.method, url: url.pathname + url.search,
            status: response.status(), extracted_vars: extracted };
          capture.events.push(event);
          const list = capturedWatchEvents.get(watch.watch_id) ?? [];
          list.push(event);
          capturedWatchEvents.set(watch.watch_id, list);
          if (watch.extract_vars && response.ok()) {
            capture.parses.push(extractWatchedFields(response, watch.extract_vars, capture.deadline).then(
              fields => { Object.assign(extracted, fields); },
              (err: Error) => { capture.error = err.message; }
            ));
          }
        }
      });

      const controlById = new Map(controlMap.controls.map((c) => [c.control_id, c]));

      for (const step of scenario.sut_steps) {
        const stepStart = Date.now();
        const capture: StepCapture = { events: [], parses: [], step, deadline: stepStart + (step.timeout_ms ?? 8000) };
        active = capture;

        // Write-intent WAL BEFORE executing a write UI action
        let activeIntent: WriteIntentRecord | undefined;
        if (step.is_write_action) {
          activeIntent = {
            intent_id: `INT-${runId}-${step.step_id}`,
            step_id: step.step_id,
            record_key: String(runtimeVars.rule_id ?? plan.run_marker),
            status: "pending",
            created_at: new Date().toISOString()
          };
          writeIntents.push(activeIntent);
          ledger.recordWriteIntent(runId, activeIntent);
        }

        const stepRecord = await executeSingleStep({
          page,
          step,
          plan,
          controlMap,
          controlById,
          runtimeVars,
          evidenceDir,
          somResolver,
          testabilityDebt,
          watches,
          ownsRequest: request => owners.get(request) === capture,
          capturedWatchEvents
        });
        modelCallsCount += stepRecord.modelCalls;
        const shotPath = path.join(evidenceDir, `${step.step_id}.png`);
        try {
          await page.screenshot({ path: shotPath, scale: "css" });
          stepRecord.record.screenshot_path = shotPath;
          stepRecord.record.screenshot_sha256 = sha256Hex(fs.readFileSync(shotPath));
        } catch {
          // Page might be closed/unnavigated
        }
        active = undefined;
        await Promise.allSettled(capture.parses);
        if (capture.error) {
          stepRecord.record.status = "FAIL";
          stepRecord.record.error = capture.error;
        }
        stepRecord.record.duration_ms = Date.now() - stepStart;
        if (capture.events.length) stepRecord.record.network_events = capture.events;
        for (const event of capture.events) {
          Object.assign(sameFlowVars, event.extracted_vars);
          Object.assign(runtimeVars, event.extracted_vars);
        }
        steps.push(stepRecord.record);

        if (activeIntent) {
          if (simulateCrashAfterSubmit && stepRecord.record.status === "PASS") {
            // Simulate process crash right after submit before recording commit!
            activeIntent.status = "submit_outcome_unknown";
            activeIntent.updated_at = new Date().toISOString();
            activeIntent.reconciliation_note =
              "Simulated crash after UI submit before post-commit confirmation";
            ledger.recordWriteIntent(runId, activeIntent);
            crashedAfterSubmit = true;
            stopReason = "SIMULATED_CRASH_AFTER_SUBMIT";
            break;
          }
          const confirmations = capture.events.filter(event => event.watch_id === step.watch_id &&
            !["GET", "HEAD", "OPTIONS"].includes(event.method));
          const confirmed = stepRecord.record.status === "PASS" && confirmations.length > 0 &&
            confirmations.every(event => event.status >= 200 && event.status < 300);
          activeIntent.status = confirmed ? "committed" : "submit_outcome_unknown";
          activeIntent.updated_at = new Date().toISOString();
          if (!confirmed) activeIntent.reconciliation_note = "Write requires same-step 2xx write response evidence from watch_id";
          ledger.recordWriteIntent(runId, activeIntent);
          if (!confirmed) {
            stopReason = stepRecord.record.error ?? activeIntent.reconciliation_note;
            break;
          }
        }

        if (stepRecord.record.status !== "PASS") {
          stopReason = stepRecord.record.error ?? `Step ${step.step_id} failed`;
          break;
        }
      }

      // Evaluate UI + Network assertions while page is still open (unless crashed)
      if (!crashedAfterSubmit && !writeIntents.some(intent => intent.status === "submit_outcome_unknown")) {
        for (const a of scenario.assertions) {
          if (a.channel === "ui") {
            const res = await evaluateUiAssertion(page, a, controlById, controlMap);
            assertions.push(res);
          } else if (a.channel === "network") {
            const res = evaluateNetworkAssertion(a, capturedWatchEvents);
            assertions.push(res);
          }
        }
      }

    } catch (err) {
      stopReason = err instanceof Error ? err.message : String(err);
    } finally {
      await context?.close();
      if (ownsBrowser && browser) {
        await browser.close();
      }
    }
  }

  // Evaluate Backend assertions via read-only registered probes (same-flow correlated!)
  const hasUnknownWrites = writeIntents.some(intent => ["pending", "submit_outcome_unknown"].includes(intent.status));
  if (!preflightFailure && !hasUnknownWrites) {
    for (const a of scenario.assertions) {
      if (a.channel !== "backend") continue;
      const sameFlowVal = a.same_flow_var ? sameFlowVars[a.same_flow_var] : undefined;
      if (sameFlowVal === undefined || sameFlowVal === null || String(sameFlowVal).trim() === "") {
        assertions.push({
          assertion_id: a.assertion_id,
          channel: "backend",
          mandatory: a.mandatory,
          status: "UNVERIFIED",
          expected: a.expected,
          reason: `Missing same_flow_var '${a.same_flow_var ?? "unknown"}' from this run attempt; cannot prove backend truth`
        });
        continue;
      }

      try {
        requireRecipeKind(a.probe_recipe!, "readonly_probe", customRecipes);
        const probeOut = await runRegisteredRecipe(
          a.probe_recipe!,
          { baseUrl: plan.target.base_url, runMarker: plan.run_marker, plan, vars: runtimeVars, sameFlowKey: sameFlowVal },
          a.probe_params ?? {},
          customRecipes
        );
        if (!probeOut.ok || !probeOut.data) {
          assertions.push({
            assertion_id: a.assertion_id,
            channel: "backend",
            mandatory: a.mandatory,
            status: "FAIL",
            expected: a.expected,
            actual: probeOut.error,
            same_flow_key: String(sameFlowVal),
            reason: probeOut.error ?? "Backend read-only probe failed"
          });
        } else {
          const actualVal = a.field_path ? getPathValue(probeOut.data, a.field_path) : probeOut.data;
          const identityMatches = a.probe_recipe !== "rule_builder.probe_condition" || probeOut.data.conditionId === sameFlowVal;
          const ok = identityMatches && compareExpected(a.comparator, a.expected, actualVal);
          assertions.push({
            assertion_id: a.assertion_id,
            channel: "backend",
            mandatory: a.mandatory,
            status: ok ? "PASS" : "FAIL",
            expected: a.expected,
            actual: actualVal,
            same_flow_key: String(sameFlowVal),
            reason: ok
              ? `Backend readback matched for ${a.same_flow_var}=${String(sameFlowVal)}`
              : `Backend persistence mismatch for ${a.same_flow_var}=${String(sameFlowVal)}`
          });
        }
      } catch (err) {
        assertions.push({
          assertion_id: a.assertion_id,
          channel: "backend",
          mandatory: a.mandatory,
          status: "BLOCKED",
          expected: a.expected,
          same_flow_key: String(sameFlowVal),
          reason: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }

  // Preserve unconfirmed writes for the read-only reconciliation probe.
  const cleanupKey = sameFlowVars[scenario.cleanup.same_flow_var ?? "rule_id"] ?? runtimeVars.rule_id;
  if (scenario.cleanup.required && cleanupKey != null && String(cleanupKey).trim() && !hasUnknownWrites) {
    if (!plan.cleanup_authorized) {
      cleanupResult = {
        required: true,
        executed: false,
        status: "BLOCKED",
        note: "Cleanup not authorized in RunPlan"
      };
    } else if (scenario.cleanup.recipe_id) {
      try {
        requireRecipeKind(scenario.cleanup.recipe_id, "cleanup", customRecipes);
        const out = await runRegisteredRecipe(
          scenario.cleanup.recipe_id,
          { baseUrl: plan.target.base_url, runMarker: plan.run_marker, plan, vars: runtimeVars },
          { ...scenario.cleanup.params, ruleId: cleanupKey },
          customRecipes
        );
        cleanupResult = {
          required: true,
          executed: true,
          status: out.ok ? "PASS" : "FAIL",
          cleaned_records: out.ok ? [String(cleanupKey)] : [],
          ...(out.error ? { note: out.error } : {})
        };
      } catch (err) {
        cleanupResult = {
          required: true,
          executed: true,
          status: "FAIL",
          note: err instanceof Error ? err.message : String(err)
        };
      }
    }
  }

  // Final deterministic verdict from single-source-of-truth policy verifier
  const verdict = evaluateRunVerdict({
    scenario,
    scenarioSha256: plan.scenario_ref.scenario_sha256,
    steps,
    assertions,
    cleanupResult,
    writeIntents,
    sameFlowVars,
    unauthorizedWritesDetected: unauthorizedWrites.length > 0 || steps.some(step => step.error?.includes("Navigation outside target origin")),
    ...(preflightFailure || (!steps.length && stopReason) ? { preflightError: preflightFailure ?? stopReason } : {})
  });

  const record: RunRecordContract = {
    ...recordBase,
    phase: "finalized",
    finished_at: new Date().toISOString(),
    ...(stopReason ? { stop_reason: stopReason } : {}),
    model_calls_count: modelCallsCount,
    same_flow_vars: sameFlowVars,
    console_errors: consoleErrors,
    write_intents: writeIntents,
    steps,
    assertions: verdict.assertions,
    cleanup_result: cleanupResult,
    tamper_checks: verdict.tamper_checks,
    triage: verdict.triage,
    testability_debt: testabilityDebt,
    overall_verdict: verdict.overall_verdict,
    release_gate_eligible: verdict.release_gate_eligible
  };

  ledger.saveRunRecord(record);

  // Only confirmed reproducible product failures enter Bug Ledger!
  if (record.overall_verdict === "FAIL" && record.triage.category === "product") {
    ledger.upsertBugFromRun(record, `${scenario.scenario_id}: ${record.triage.summary}`);
  }

  return record;
}

async function executeSingleStep(params: {
  page: Page;
  step: SutStep;
  plan: RunPlanContract;
  controlMap: ControlMapContract;
  controlById: Map<string, ControlBinding>;
  runtimeVars: Record<string, unknown>;
  evidenceDir: string;
  somResolver?: SomResolverFn;
  testabilityDebt: TestabilityDebtItem[];
  watches: NetworkWatchSpec[];
  ownsRequest: (request: Request) => boolean;
  capturedWatchEvents: Map<string, CapturedNetworkEvent[]>;
}): Promise<{ record: StepExecutionRecord; modelCalls: number }> {
  const {
    page,
    step,
    plan,
    controlMap,
    controlById,
    runtimeVars,
    evidenceDir,
    somResolver,
    testabilityDebt,
    watches,
    capturedWatchEvents
  } = params;
  const deadline = Date.now() + (step.timeout_ms ?? 8000);
  const remaining = () => Math.max(1, deadline - Date.now());
  let modelCalls = 0;

  const baseRecord: StepExecutionRecord = {
    step_id: step.step_id,
    action: step.action,
    ...(step.control_id ? { control_id: step.control_id } : {}),
    ...(step.node_id ? { node_id: step.node_id } : {}),
    status: "PASS",
    must_use_ui_verified: false,
    duration_ms: 0
  };

  try {
    if (step.action === "navigate") {
      const targetPath = interpolateTemplate(step.url_path ?? "/", runtimeVars);
      const url = new URL(targetPath, plan.target.base_url);
      if (url.origin !== new URL(plan.target.base_url).origin || !["http:", "https:"].includes(url.protocol)) {
        throw new PolicyError("Navigation outside target origin");
      }
      try {
        await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: remaining() });
      } catch (err) {
        if (!(err instanceof Error) || !err.message.includes("ERR_NETWORK_CHANGED")) throw err;
        await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: remaining() });
      }
      baseRecord.must_use_ui_verified = true;
      baseRecord.grounding_mode = "tier1_semantic";
      return { record: baseRecord, modelCalls };
    }

    if (step.action === "wait_for_business_signal") {
      const sig = step.wait_signal;
      if (sig?.kind === "node_children_loaded" && (sig.node_id ?? step.node_id)) {
        const nodeId = sig.node_id ?? step.node_id!;
        await page.waitForFunction(
          (id) => {
            const tree = document.querySelector("[data-testid='condition-tree']");
            const node = tree?.querySelector(`[data-node-id="${CSS.escape(id)}"]`);
            const list = node?.querySelector("[data-testid='node-children']");
            const loading = list?.querySelector(".loading-hint");
            return (
              tree?.getAttribute("aria-busy") === "false" &&
              list !== null &&
              list !== undefined &&
              !(list as HTMLElement).hidden &&
              !loading
            );
          },
          nodeId,
          { timeout: remaining() }
        );
      } else if (sig?.kind === "aria_not_busy" || sig?.kind === "control_visible") {
        const ctrlId = sig.control_id ?? step.control_id;
        const ctrl = ctrlId ? controlById.get(ctrlId) : undefined;
        if (!ctrl) throw new Error(`LOCATOR_FAILED: unknown wait control '${ctrlId}'`);
        const scope = resolveScopeRoot(page, ctrl, controlMap, sig.node_id ?? step.node_id);
        const loc = buildLocatorFromSpec(scope, ctrl.locator);
        await loc.waitFor({ state: "visible", timeout: remaining() });
        if (sig.kind === "aria_not_busy") {
          await page.waitForFunction(
            el => el?.isConnected && el.getAttribute("aria-busy") === "false" && !(el as HTMLSelectElement).disabled,
            await loc.elementHandle({ timeout: remaining() }), { timeout: remaining() }
          );
        }
      } else if (!sig || sig.kind === "response_watch") {
        const id = sig?.watch_id ?? step.watch_id;
        const watch = watches.find(w => w.watch_id === id);
        if (!watch) throw new Error(`Unknown response_watch '${id}'`);
        if (!capturedWatchEvents.get(watch.watch_id)?.length) {
          await page.waitForResponse(res => matchesWatch(res, watch, new URL(plan.target.base_url).origin), { timeout: remaining() });
        }
      } else {
        throw new Error("Missing or unsupported business signal");
      }
      baseRecord.must_use_ui_verified = true;
      baseRecord.grounding_mode = "tier1_semantic";
      return { record: baseRecord, modelCalls };
    }

    // All remaining actions require a registered control_id
    const control = step.control_id ? controlById.get(step.control_id) : undefined;
    if (!control) {
      baseRecord.status = "FAIL";
      baseRecord.error = `LOCATOR_FAILED: unknown control_id '${step.control_id}'`;
      return { record: baseRecord, modelCalls };
    }

    const watchSpec = step.watch_id ? watches.find((w) => w.watch_id === step.watch_id) : undefined;
    const armResponseWaiter = () => {
      if (!watchSpec) return null;
      const p = page.waitForResponse(
        res => params.ownsRequest(res.request()) && matchesWatch(res, watchSpec, new URL(plan.target.base_url).origin),
        { timeout: remaining() }
      );
      p.catch(() => {});
      return p;
    };

    const scopeRoot = resolveScopeRoot(page, control, controlMap, step.node_id);
    const locator = buildLocatorFromSpec(scopeRoot, control.locator);

    // Check strict match count first (never silently click ambiguous matches!)
    if (step.action === "assert_visible") {
      await locator.waitFor({ state: "visible", timeout: remaining() });
      const count = await locator.count();
      if (count !== 1) {
        throw new Error(count === 0 ? `ZERO_MATCH: ${control.control_id}` : `AMBIGUOUS_MULTI_MATCH: ${control.control_id} (${count} matches)`);
      }
      baseRecord.must_use_ui_verified = true;
      baseRecord.grounding_mode = control.strategy_tier;
      return { record: baseRecord, modelCalls };
    }

    let count = await locator.count();
    if (count === 0) {
      // Brief bounded wait for dynamic DOM mount before declaring zero-match
      try {
        await locator.first().waitFor({ state: "visible", timeout: control.som_fallback?.enabled ? Math.min(1500, remaining()) : remaining() });
        count = await locator.count();
      } catch {
        count = await locator.count();
      }
    }

    if (count > 1) {
      const debtShot = path.join(evidenceDir, `debt-${step.step_id}.png`);
      await page.screenshot({ path: debtShot, scale: "css" });
      testabilityDebt.push({
        control_id: control.control_id,
        route: controlMap.route,
        ...(step.node_id ? { node_id: step.node_id } : {}),
        reason: "ambiguous_multi_match",
        candidates_count: count,
        screenshot_path: debtShot,
        recommendation: `Add unique data-testid="${control.som_fallback?.recommended_testid ?? control.control_id}" or accessible aria-label scoped inside node '${step.node_id ?? "container"}'.`
      });
      baseRecord.status = "FAIL";
      baseRecord.error = `AMBIGUOUS_MULTI_MATCH: control '${control.control_id}' matched ${count} elements`;
      return { record: baseRecord, modelCalls };
    }

    if (count === 0) {
      // Attempt Tier 3 Set-of-Mark visual fallback ONLY when explicitly enabled in map AND plan!
      const canUseSom =
        (step.action === "click_control" || step.action === "expand_node") &&
        control.som_fallback?.enabled === true &&
        plan.browser_controller === "playwright_with_som";

      if (canUseSom) {
        const somPath = path.join(evidenceDir, `som-${step.step_id}.png`);
        const somCapture = await captureSetOfMark(page, {
          outputPath: somPath,
          containerSelector: control.som_fallback!.container_selector,
          maxCandidates: control.som_fallback!.max_candidates ?? 24
        });
        const resolution = await resolveSomCandidate({
          control,
          nodeId: step.node_id,
          candidates: somCapture.candidates,
          annotatedImagePath: somPath,
          customResolver: somResolver
        });
        modelCalls += resolution.model_calls;

        if (!resolution.resolved || !resolution.candidate) {
          testabilityDebt.push({
            control_id: control.control_id,
            route: controlMap.route,
            ...(step.node_id ? { node_id: step.node_id } : {}),
            reason: resolution.reason?.includes("AMBIGUOUS") ? "ambiguous_multi_match" : "zero_locator_match",
            candidates_count: somCapture.candidates.length,
            screenshot_path: somPath,
            recommendation: `SoM fallback could not uniquely resolve '${control.control_id}'. Add data-testid="${control.som_fallback!.recommended_testid ?? control.control_id}" and aria-label="${control.som_fallback!.recommended_aria_label ?? control.control_id}".`
          });
          baseRecord.status = "FAIL";
          baseRecord.error = resolution.reason ?? `ZERO_MATCH: SoM fallback failed for '${control.control_id}'`;
          return { record: baseRecord, modelCalls };
        }

        const somResponsePromise = armResponseWaiter();
        await clickSomCandidate(page, resolution.candidate);
        if (somResponsePromise) {
          await somResponsePromise;

        }

        baseRecord.must_use_ui_verified = true;
        baseRecord.grounding_mode = "tier3_som_visual";
        baseRecord.som_trace = {
          mark_id: resolution.candidate.mark_id,
          candidates_count: somCapture.candidates.length,
          annotated_image_path: somCapture.annotated_image_path,
          annotated_image_sha256: somCapture.annotated_image_sha256,
          resolver_source: resolution.resolver_source,
          selected_bbox: resolution.candidate.bbox,
          ...(resolution.candidate.ancestor_node_id ? { selected_node_id: resolution.candidate.ancestor_node_id } : {})
        };

        // Always record Testability Debt whenever Tier 3 SoM fallback was required!
        testabilityDebt.push({
          control_id: control.control_id,
          route: controlMap.route,
          ...(step.node_id ? { node_id: step.node_id } : {}),
          reason: "som_visual_fallback_used",
          candidates_count: somCapture.candidates.length,
          dom_snippet: resolution.candidate.dom_snippet,
          screenshot_path: somPath,
          recommendation: `Control '${control.control_id}' required Tier-3 Set-of-Mark fallback (mark #${resolution.candidate.mark_id}). Add data-testid="${control.som_fallback!.recommended_testid ?? control.control_id}" and aria-label="${control.som_fallback!.recommended_aria_label ?? control.control_id}" to promote to zero-token Tier-1 regression.`
        });

        return { record: baseRecord, modelCalls };
      }

      const debtShot = path.join(evidenceDir, `debt-${step.step_id}.png`);
      await page.screenshot({ path: debtShot, scale: "css" });
      testabilityDebt.push({
        control_id: control.control_id,
        route: controlMap.route,
        ...(step.node_id ? { node_id: step.node_id } : {}),
        reason: "zero_locator_match",
        candidates_count: 0,
        screenshot_path: debtShot,
        recommendation: `Locator for '${control.control_id}' (${control.locator.strategy}=${control.locator.value ?? control.locator.role}) matched 0 elements. Verify DOM drift or add stable data-testid.`
      });
      baseRecord.status = "FAIL";
      baseRecord.error = `ZERO_MATCH: control '${control.control_id}' matched 0 elements`;
      return { record: baseRecord, modelCalls };
    }

    // Exactly 1 strict element matched — execute constrained UI action without `force: true`!
    const actionResponsePromise = armResponseWaiter();
    if (step.action === "click_control" || step.action === "expand_node") {
      await locator.click({ timeout: remaining() });
    } else if (step.action === "fill_control") {
      await locator.fill(interpolateTemplate(step.value ?? "", runtimeVars), { timeout: remaining() });
    } else if (step.action === "select_option") {
      await locator.selectOption(interpolateTemplate(step.value ?? "", runtimeVars), { timeout: remaining() });
    }

    if (actionResponsePromise) {
      await actionResponsePromise;
    }

    baseRecord.must_use_ui_verified = true;
    baseRecord.grounding_mode = control.strategy_tier;
    return { record: baseRecord, modelCalls };
  } catch (err) {
    baseRecord.status = "FAIL";
    baseRecord.error = err instanceof Error ? err.message : String(err);
    return { record: baseRecord, modelCalls };
  }
}

async function evaluateUiAssertion(
  page: Page,
  a: AssertionSpec,
  controlById: Map<string, ControlBinding>,
  map: ControlMapContract
): Promise<AssertionResultRecord> {
  try {
    const ctrl = a.control_id ? controlById.get(a.control_id) : undefined;
    if (!ctrl) {
      return {
        assertion_id: a.assertion_id,
        channel: "ui",
        mandatory: a.mandatory,
        status: "FAIL",
        expected: a.expected,
        reason: `Unknown UI assertion control_id '${a.control_id}'`
      };
    }
    const scope = resolveScopeRoot(page, ctrl, map, a.node_id);
    const loc = buildLocatorFromSpec(scope, ctrl.locator);
    if (a.comparator === "exists") {
      const present = (await loc.count()) > 0 && await loc.first().isVisible().catch(() => false);
      return { assertion_id: a.assertion_id, channel: "ui", mandatory: a.mandatory, expected: a.expected,
        actual: present, status: present === Boolean(a.expected) ? "PASS" : "FAIL" };
    }
    const visible = await loc.isVisible().catch(() => false);
    if (!visible) {
      return {
        assertion_id: a.assertion_id,
        channel: "ui",
        mandatory: a.mandatory,
        status: "FAIL",
        expected: a.expected,
        actual: null,
        reason: `UI control '${ctrl.control_id}' is not visible`
      };
    }
    const text = (await loc.innerText()).trim();
    const ok = compareExpected(a.comparator, a.expected, text);
    return {
      assertion_id: a.assertion_id,
      channel: "ui",
      mandatory: a.mandatory,
      status: ok ? "PASS" : "FAIL",
      expected: a.expected,
      actual: text,
      reason: ok ? "UI expectation matched" : `UI text mismatch on '${ctrl.control_id}'`
    };
  } catch (err) {
    return {
      assertion_id: a.assertion_id,
      channel: "ui",
      mandatory: a.mandatory,
      status: "FAIL",
      expected: a.expected,
      reason: err instanceof Error ? err.message : String(err)
    };
  }
}

function evaluateNetworkAssertion(
  a: AssertionSpec,
  capturedWatchEvents: Map<string, CapturedNetworkEvent[]>
): AssertionResultRecord {
  const events = a.watch_id ? capturedWatchEvents.get(a.watch_id) ?? [] : [];
  if (events.length === 0) {
    return {
      assertion_id: a.assertion_id,
      channel: "network",
      mandatory: a.mandatory,
      status: "FAIL",
      expected: a.expected,
      actual: null,
      reason: `No captured network event for watch_id '${a.watch_id}'`
    };
  }
  const last = events[events.length - 1]!;
  const actual = a.comparator === "status_ok" ? last.status : a.field_path ? getPathValue(last.extracted_vars, a.field_path) : last.status;
  const ok = compareExpected(a.comparator, a.expected, actual);
  return {
    assertion_id: a.assertion_id,
    channel: "network",
    mandatory: a.mandatory,
    status: ok ? "PASS" : "FAIL",
    expected: a.expected,
    actual,
    reason: ok ? `Network watch '${a.watch_id}' returned HTTP ${last.status}` : `Network assertion failed for '${a.watch_id}'`
  };
}

/**
 * Reconciles unreconciled crash write intents using an approved read-only probe
 * BEFORE any retry or cleanup is allowed.
 */
export async function reconcileRunWriteIntents(params: {
  ledger: WorkspaceLedger;
  runId: string;
  probeRecipeId: string;
  cleanupRecipeId?: string;
  customRecipes?: Record<string, RecipeHandler>;
}): Promise<{
  run_id: string;
  reconciled: WriteIntentRecord[];
  cleanup_executed: boolean;
  cleanup_ok: boolean;
}> {
  const run = params.ledger.getRunRecord(params.runId);
  if (!run) throw new Error(`Run not found: ${params.runId}`);
  const plan = params.ledger.getPlanSnapshot(run);
  if (!plan || plan.plan_id !== run.plan_id || computeRunPlanDigest(plan) !== run.plan_sha256
      || (plan.plan_sha256 !== undefined && plan.plan_sha256 !== run.plan_sha256)) {
    throw new PolicyError("Missing or mismatched immutable run plan snapshot");
  }
  const { ledger, runId, probeRecipeId, cleanupRecipeId, customRecipes } = params;
  requireRecipeKind(probeRecipeId, "readonly_probe", customRecipes);
  if (cleanupRecipeId) {
    requireRecipeKind(cleanupRecipeId, "cleanup", customRecipes);
    if (!plan.cleanup_authorized || !plan.allowed_recipes.includes(cleanupRecipeId)) {
      throw new PolicyError("Cleanup not authorized by original plan");
    }
  }
  const cleanup = new Map<string, WriteIntentRecord[]>();
  const context = (key: string) => ({ baseUrl: plan.target.base_url, runMarker: plan.run_marker, plan,
    vars: { rule_id: key, run_marker: plan.run_marker } });
  for (const intent of ledger.getWriteIntents(runId)) {
    if (intent.status === "pending" || intent.status === "submit_outcome_unknown") {
      const probe = await runRegisteredRecipe(probeRecipeId, context(intent.record_key),
        { ruleId: intent.record_key, runMarker: plan.run_marker }, customRecipes);
      if (!probe.ok || typeof probe.data?.exists !== "boolean") {
        throw new Error(`Read-only probe must return a boolean exists for ${intent.intent_id}: ${probe.error ?? "invalid response"}`);
      }
      intent.status = probe.data.exists ? "reconciled_exists" : "reconciled_absent";
      intent.updated_at = new Date().toISOString();
      intent.reconciliation_note = `Read-only probe returned exists=${probe.data.exists}`;
      ledger.recordWriteIntent(runId, intent);
    }
    if (intent.status === "reconciled_exists" && intent.cleanup_status !== "cleaned") {
      const group = cleanup.get(intent.record_key) ?? [];
      group.push(intent);
      cleanup.set(intent.record_key, group);
    }
  }

  let cleanupOk = true;
  if (cleanupRecipeId) {
    for (const [key, group] of cleanup) {
      let ok = false;
      try {
        const result = await runRegisteredRecipe(cleanupRecipeId, context(key), { ruleId: key }, customRecipes);
        ok = result.ok;
      } catch { /* Persist failure so this record can be retried. */ }
      if (!ok) cleanupOk = false;
      for (const intent of group) {
        ledger.recordWriteIntent(runId, { ...intent, updated_at: new Date().toISOString(), cleanup_status: ok ? "cleaned" : "failed" });
      }
    }
  }

  return { run_id: runId, reconciled: ledger.getWriteIntents(runId),
    cleanup_executed: !!cleanupRecipeId && cleanup.size > 0, cleanup_ok: cleanupOk };
}
