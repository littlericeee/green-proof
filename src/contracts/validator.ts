import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import type { ValidateFunction } from "ajv/dist/2020.js";
import { ContractError, unresolvedIntentStatuses } from "../types.js";
import type {
  ControlMapContract,
  LocatorSpec,
  PitfallContract,
  RepairProposalContract,
  RunPlanContract,
  RunRecordContract,
  ScenarioContract,
  SutStep
} from "../types.js";

const contractKinds = [
  "scenario", "control-map", "run-plan", "run-record", "repair-proposal", "pitfall",
  "explore-protocol", "explore-read-policy", "explore-export"
] as const;
export type ContractKind = (typeof contractKinds)[number];

export function resolveContractsDir(): string {
  for (const relativePath of ["../../contracts", "../../../contracts"]) {
    const directory = fileURLToPath(new URL(relativePath, import.meta.url));
    if (existsSync(join(directory, "common.schema.json"))) return directory;
  }
  throw new Error("Unable to locate Green Proof contracts");
}

function serializeSorted(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(serializeSorted).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  const entries = Object.keys(object).sort().map(
    (key) => `${JSON.stringify(key)}:${serializeSorted(object[key])}`
  );
  return `{${entries.join(",")}}`;
}

export function canonicalJson(value: unknown): string {
  // Keep JSON's treatment of optional properties and array positions before sorting.
  const json = JSON.stringify(value);
  if (json === undefined) throw new TypeError("Expected a JSON value");
  return serializeSorted(JSON.parse(json));
}

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export function computeScenarioDigest(scenario: ScenarioContract): string {
  const { sealed, ...body } = scenario;
  return sha256Hex(canonicalJson(body));
}

export function computeControlMapDigest(map: ControlMapContract): string {
  return sha256Hex(canonicalJson(map));
}

export function computeRunPlanDigest(plan: RunPlanContract): string {
  const { plan_sha256, authorization, ...body } = plan;
  const { approved, approver, approved_by, approved_at, ...policy } = authorization as typeof authorization & { approved_by?: string };
  return sha256Hex(canonicalJson({ ...body, authorization: policy }));
}

export function sealScenario(scenario: ScenarioContract, sealedAt = new Date().toISOString()): ScenarioContract {
  const sealed = structuredClone(scenario);
  // An existing seal must verify, even when a new timestamp was supplied.
  sealed.sealed ??= { scenario_sha256: computeScenarioDigest(sealed), sealed_at: sealedAt };
  const result = validateContract("scenario", sealed);
  if (!result.valid) throw new ContractError(result.errors.join("\n"));
  return sealed;
}

function loadSchemas(): Map<ContractKind, ValidateFunction> {
  const require = createRequire(import.meta.url);
  const { Ajv2020 } = require("ajv/dist/2020.js") as typeof import("ajv/dist/2020.js");
  const addFormats = require("ajv-formats") as typeof import("ajv-formats");
  const directory = resolveContractsDir();
  const readSchema = (kind: string) => JSON.parse(readFileSync(join(directory, `${kind}.schema.json`), "utf8"));
  const ajv = new Ajv2020({ allErrors: true, ownProperties: true });
  addFormats.default(ajv);
  ajv.addSchema(readSchema("common"));
  return new Map(contractKinds.map((kind) => [kind, ajv.compile(readSchema(kind))]));
}

let schemas: Map<ContractKind, ValidateFunction> | undefined;

function nonempty(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

function checkStep(step: SutStep, errors: string[]): void {
  const requireField = (field: string, present: boolean) => {
    if (!present) errors.push(`${step.step_id} (${step.action}) requires ${field}`);
  };
  requireField("must_use_ui: true", step.must_use_ui === true);
  switch (step.action) {
    case "navigate":
      requireField("url_path", nonempty(step.url_path));
      break;
    case "expand_node":
      requireField("control_id", nonempty(step.control_id));
      requireField("node_id", nonempty(step.node_id));
      break;
    case "fill_control":
    case "select_option":
      requireField("value", typeof step.value === "string");
      requireField("control_id", nonempty(step.control_id));
      break;
    case "press_key":
      requireField("value", nonempty(step.value));
      if (step.control_id !== undefined) requireField("control_id", nonempty(step.control_id));
      break;
    case "check_control":
    case "uncheck_control":
    case "click_control":
    case "assert_visible":
      requireField("control_id", nonempty(step.control_id));
      break;
    case "wait_for_business_signal": {
      const signal = step.wait_signal;
      if (signal?.expected_text !== undefined) requireField("control_id for expected_text", nonempty(signal.control_id ?? step.control_id));
      switch (signal?.kind) {
        case undefined:
        case "response_watch":
          requireField("watch_id", nonempty(signal?.watch_id ?? step.watch_id));
          break;
        case "control_visible":
          requireField("control_id", nonempty(signal.control_id ?? step.control_id));
          break;
        case "node_children_loaded":
          requireField("node_id", nonempty(signal.node_id ?? step.node_id));
          break;
        case "aria_not_busy":
          requireField("control_id", nonempty(signal.control_id ?? step.control_id));
          break;
      }
      break;
    }
  }
}

function checkUnique(ids: string[], field: string, errors: string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) errors.push(`Duplicate ${field}: ${id}`);
    seen.add(id);
  }
}

function checkScenario(scenario: ScenarioContract, errors: string[]): void {
  checkUnique(scenario.sut_steps.map((step) => step.step_id), "step_id", errors);
  checkUnique(scenario.assertions.map((assertion) => assertion.assertion_id), "assertion_id", errors);
  const watches = scenario.network_watches ?? [];
  checkUnique(watches.map(watch => watch.watch_id), "watch_id", errors);
  for (const watch of watches) {
    try { new RegExp(watch.url_pattern); }
    catch { errors.push(`Invalid URL pattern for watch '${watch.watch_id}'`); }
  }
  for (const step of scenario.sut_steps) checkStep(step, errors);
  if (scenario.coverage_mode === "fullstack" && !scenario.assertions.some((assertion) =>
    assertion.channel === "backend" && assertion.mandatory
    && nonempty(assertion.probe_recipe) && nonempty(assertion.same_flow_var))) {
    errors.push("Fullstack scenarios require a mandatory backend assertion with probe_recipe and same_flow_var");
  }
  if (scenario.cleanup.required && !nonempty(scenario.cleanup.recipe_id)) {
    errors.push("Required cleanup must specify cleanup.recipe_id");
  }
  if (scenario.sealed && scenario.sealed.scenario_sha256 !== computeScenarioDigest(scenario)) {
    errors.push("TAMPERED_SPEC: sealed scenario digest does not match its contents");
  }
}

function checkSelector(value: string | undefined, field: string, errors: string[]): void {
  if (value && /(?:javascript\s*:|\beval\s*\(|::\s*force\b)/i.test(value)) {
    errors.push(`${field} contains an unsafe locator pattern`);
  }
}

function checkLocator(locator: LocatorSpec, field: string, errors: string[]): void {
  const required = locator.strategy === "role" ? "role" : "value";
  if (!nonempty(locator[required])) errors.push(`${field} requires ${required}`);
  for (const key of ["value", "role", "name"] as const) {
    checkSelector(locator[key], `${field}.${key}`, errors);
  }
}

function checkControlMap(map: ControlMapContract, errors: string[]): void {
  const containerIds = map.containers.map((binding) => binding.container_id);
  const containers = new Set(containerIds);
  checkUnique(containerIds, "container_id", errors);
  checkUnique(map.controls.map((binding) => binding.control_id), "control_id", errors);
  for (const container of map.containers) {
    checkLocator(container.locator, `${container.container_id}.locator`, errors);
    checkSelector(container.node_locator_template, `${container.container_id}.node_locator_template`, errors);
  }
  for (const control of map.controls) {
    const id = control.control_id;
    if (control.container_id !== undefined && !containers.has(control.container_id)) {
      errors.push(`${id} references an unknown container_id: ${control.container_id}`);
    }
    checkLocator(control.locator, `${id}.locator`, errors);
    checkSelector(control.som_fallback?.container_selector, `${id}.som_fallback.container_selector`, errors);
    if (control.strategy_tier === "tier3_som_visual" && control.som_fallback?.enabled !== true) {
      errors.push(`${id} requires som_fallback.enabled: true`);
    }
  }
}

function checkRunPlan(plan: RunPlanContract, errors: string[]): void {
  for (const pattern of plan.allowed_writes) {
    const parts = pattern.trim().split(/\s+/);
    try { new RegExp(parts.length === 2 ? parts[1]! : pattern); }
    catch { errors.push(`Invalid write allowlist pattern: ${pattern}`); }
  }
  if (plan.plan_sha256 !== undefined && plan.plan_sha256 !== computeRunPlanDigest(plan)) {
    errors.push("TAMPERED_PLAN: plan_sha256 does not match its contents");
  }
  if (plan.authorization.approved && !nonempty(plan.authorization.approver)) {
    errors.push("An approved run plan requires authorization.approver");
  }
}

function checkRepair(proposal: RepairProposalContract, errors: string[]): void {
  // The frozen schema also enforces the locator-only patch kind.
  checkLocator(proposal.before_locator, "before_locator", errors);
  checkLocator(proposal.after_locator, "after_locator", errors);
  if (canonicalJson(proposal.before_locator) === canonicalJson(proposal.after_locator)) {
    errors.push("before_locator and after_locator must differ");
  }
}

function checkPitfall(pitfall: PitfallContract, errors: string[]): void {
  if (pitfall.status === "active" && !nonempty(pitfall.verified_run_id)) {
    errors.push("An active pitfall requires verified_run_id");
  }
  if (pitfall.status === "retired" && !nonempty(pitfall.retired_reason)) {
    errors.push("A retired pitfall requires retired_reason");
  }
}

function checkRunRecord(record: RunRecordContract, errors: string[]): void {
  if (!record.release_gate_eligible && record.overall_verdict !== "PASS") return;
  if (record.phase !== "finalized" || !record.steps.length || !record.assertions.length ||
      record.steps.some(step => !step.must_use_ui_verified || step.status !== "PASS") ||
      record.assertions.some(a => a.mandatory && a.status !== "PASS")) {
    errors.push("PASS requires finalized, verified steps and passing mandatory assertions");
  }
  const mandatoryBackend = record.assertions.filter(a => a.mandatory && a.channel === "backend");
  if (record.coverage_mode === "fullstack" && (!mandatoryBackend.length || mandatoryBackend.some(a =>
      a.status !== "PASS" || !a.same_flow_key?.trim()))) {
    errors.push("Fullstack PASS requires a passing mandatory backend assertion and same_flow_key");
  }
  if (record.overall_verdict !== "PASS") errors.push("Release gate requires overall_verdict PASS");
  const cleanup = record.cleanup_result;
  if (cleanup.required && (!cleanup.executed || cleanup.status !== "PASS")) {
    errors.push("Release gate requires executed, passing cleanup_result");
  }
  const checks = record.tamper_checks;
  if (!checks.scenario_hash_valid || !checks.ui_steps_verified || !checks.same_flow_correlation_valid
      || checks.unauthorized_writes_detected) {
    errors.push("Release gate requires all tamper_checks to pass and no unauthorized writes");
  }
  if (record.write_intents.some((intent) =>
    unresolvedIntentStatuses.includes(intent.status))) {
    errors.push("Release gate requires all write_intents to be reconciled");
  }
}

export function validateContract(kind: ContractKind, data: unknown): { valid: boolean; errors: string[] } {
  schemas ??= loadSchemas();
  const validate = schemas.get(kind);
  if (!validate) throw new Error(`Unknown contract kind: ${kind}`);
  if (!validate(data)) {
    const errors = (validate.errors ?? []).map((error) => {
      const prefix = kind === "scenario" && error.instancePath === "/sealed/scenario_sha256"
        ? "TAMPERED_SPEC: " : "";
      const property = error.params.additionalProperty ?? error.params.missingProperty;
      const path = property ? `${error.instancePath}/${property}` : error.instancePath;
      return `${prefix}${path || "/"} ${error.message}`;
    });
    return { valid: false, errors };
  }
  const errors: string[] = [];
  try {
    switch (kind) {
      case "scenario": checkScenario(data as ScenarioContract, errors); break;
      case "control-map": checkControlMap(data as ControlMapContract, errors); break;
      case "run-plan": checkRunPlan(data as RunPlanContract, errors); break;
      case "run-record": checkRunRecord(data as RunRecordContract, errors); break;
      case "repair-proposal": checkRepair(data as RepairProposalContract, errors); break;
      case "pitfall": checkPitfall(data as PitfallContract, errors); break;
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  return { valid: errors.length === 0, errors };
}
