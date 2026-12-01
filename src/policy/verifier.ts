import {
  canonicalJson,
  computeControlMapDigest,
  validateContract
} from "../contracts/validator.js";
import { EXIT_CODES, PolicyError, unresolvedIntentStatuses } from "../types.js";
import type {
  AssertionResultRecord,
  AssertionSpec,
  ControlMapContract,
  OverallVerdict,
  RepairProposalContract,
  RunRecordContract,
  ScenarioContract,
  StepExecutionRecord,
  TriageCategory,
  WriteIntentRecord
} from "../types.js";

export interface EvaluateRunVerdictParams {
  scenario: ScenarioContract;
  scenarioSha256?: string;
  steps: readonly StepExecutionRecord[];
  assertions: readonly AssertionResultRecord[];
  cleanupResult: RunRecordContract["cleanup_result"];
  writeIntents?: readonly WriteIntentRecord[];
  sameFlowVars?: RunRecordContract["same_flow_vars"];
  unauthorizedWritesDetected?: boolean;
  preflightError?: string | Error;
}

export type RunVerdict = Pick<RunRecordContract,
  "overall_verdict" | "triage" | "release_gate_eligible" | "tamper_checks" | "assertions">;

const locatorFailure = /ZERO_MATCH|AMBIGUOUS_MULTI_MATCH|strict mode violation|LOCATOR_FAILED/i;
const environmentFailures = [
  /^\s*(?:502|503|504)\s*$/,
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|network(?: response)?|response)\s*[:=]?\s*(?:502|503|504)\b/i,
  /\b(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i,
  /ECONN(?:RESET|REFUSED|ABORTED)|EHOSTUNREACH|ENETUNREACH|ERR_(?:CONNECTION_\w+|INTERNET_DISCONNECTED|NETWORK_CHANGED)/i,
  /\bdisconnect(?:ed|ion)?\b|socket hang up|断连/i
];

function indexEvidence<T>(
  records: readonly T[],
  getId: (record: T) => string,
  expectedIds: Set<string>,
  details: string[]
): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const record of records) {
    const id = getId(record);
    if (indexed.has(id)) details.push(`Duplicate execution evidence for ${id}`);
    if (!expectedIds.has(id)) details.push(`Unexpected execution evidence for ${id}`);
    indexed.set(id, record);
  }
  return indexed;
}

function flowKey(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function hasSameFlowKey(
  spec: AssertionSpec,
  result: AssertionResultRecord,
  flowVars: Record<string, unknown>,
  captured: Map<string, Set<string>>
): boolean {
  const name = spec.same_flow_var;
  const key = flowKey(result.same_flow_key);
  if (!name || !key) return false;
  const networkKeys = captured.get(name);
  if (Object.hasOwn(flowVars, name)) {
    return flowKey(flowVars[name]) === key && (!networkKeys || networkKeys.has(key));
  }
  return networkKeys?.size === 1 && networkKeys.has(key);
}

function chooseVerdict(flags: {
  policyBlocked: boolean;
  unreconciled: boolean;
  environment: boolean;
  statuses: Array<StepExecutionRecord["status"] | undefined>;
  noEvidence: boolean;
  prerequisitesMet: boolean;
}): OverallVerdict {
  if (flags.policyBlocked || flags.unreconciled || flags.environment || flags.statuses.includes("BLOCKED")) {
    return "BLOCKED";
  }
  if (flags.statuses.includes("FAIL")) return "FAIL";
  if (flags.noEvidence) return "NOT_RUN";
  return flags.prerequisitesMet && flags.statuses.every((status) => status === "PASS") ? "PASS" : "INCOMPLETE";
}

export function evaluateRunVerdict(params: EvaluateRunVerdictParams): RunVerdict {
  const { scenario, steps, assertions, cleanupResult, sameFlowVars = {}, writeIntents = [] } = params;
  const validation = validateContract("scenario", scenario);
  const scenarioHashValid = validation.valid && scenario.sealed !== undefined
    && (params.scenarioSha256 === undefined || scenario.sealed.scenario_sha256 === params.scenarioSha256);
  const unauthorizedWrites = params.unauthorizedWritesDetected === true;
  if (!scenarioHashValid) {
    const summary = "TAMPERED_SPEC: missing, invalid, or mismatched scenario seal";
    return {
      overall_verdict: "BLOCKED",
      triage: { category: "unknown", summary },
      release_gate_eligible: false,
      tamper_checks: {
        scenario_hash_valid: false,
        ui_steps_verified: false,
        same_flow_correlation_valid: false,
        unauthorized_writes_detected: unauthorizedWrites,
        details: [summary, ...validation.errors]
      },
      assertions: [...assertions]
    };
  }
  const policyDetails: string[] = [];
  if (unauthorizedWrites) policyDetails.push("Unauthorized writes detected");

  const stepById = indexEvidence(steps, (step) => step.step_id,
    new Set(scenario.sut_steps.map((step) => step.step_id)), policyDetails);
  const assertionById = indexEvidence(assertions, (assertion) => assertion.assertion_id,
    new Set(scenario.assertions.map((assertion) => assertion.assertion_id)), policyDetails);
  const statuses: Array<StepExecutionRecord["status"] | undefined> = [];
  const captured = new Map<string, Set<string>>();
  let uiStepsVerified = scenario.sut_steps.length > 0;
  for (const spec of scenario.sut_steps) {
    const step = stepById.get(spec.step_id);
    statuses.push(step?.status);
    const identityMatches = step?.action === spec.action
      && (spec.control_id === undefined || spec.control_id === step.control_id)
      && (spec.node_id === undefined || spec.node_id === step.node_id);
    if (step && !identityMatches) policyDetails.push(`${spec.step_id} does not match the sealed UI action`);
    if (!step || step.must_use_ui_verified !== true || !identityMatches) {
      uiStepsVerified = false;
      if (step?.status === "PASS") {
        policyDetails.push(`${spec.step_id} reports PASS without verified browser interaction`);
      }
      continue;
    }
    if (step.status !== "PASS") continue;
    for (const event of step.network_events ?? []) {
      for (const [name, value] of Object.entries(event.extracted_vars ?? {})) {
        const key = flowKey(value);
        if (key === undefined) continue;
        const keys = captured.get(name) ?? new Set<string>();
        keys.add(key);
        captured.set(name, keys);
      }
    }
  }
  const uiGreen = uiStepsVerified && statuses.every((status) => status === "PASS");

  const details: string[] = [];
  const unverifiedAssertions = new Map<string, AssertionResultRecord>();
  let sameFlowCorrelationValid = true;
  let missingPassedKey = false;
  let mandatoryFailure = false;

  for (const spec of scenario.assertions) {
    const result = assertionById.get(spec.assertion_id);
    if (result && (result.channel !== spec.channel || result.mandatory !== spec.mandatory
        || (result.expected !== undefined && canonicalJson(result.expected) !== canonicalJson(spec.expected)))) {
      policyDetails.push(`${spec.assertion_id} does not match the sealed assertion`);
    }

    let status = result?.status;
    if (spec.mandatory && spec.channel === "backend") {
      if (status === "PASS" && result && !hasSameFlowKey(spec, result, sameFlowVars, captured)) {
        const reason = `${spec.assertion_id} lacks a matching same_flow_key from this attempt`;
        unverifiedAssertions.set(spec.assertion_id, { ...result, status: "UNVERIFIED", reason });
        details.push(reason);
        status = "UNVERIFIED";
        missingPassedKey = true;
      }
      if (!result || ["NOT_RUN", "UNVERIFIED", "BLOCKED"].includes(status ?? "")) {
        sameFlowCorrelationValid = false;
      }
    }
    if (spec.mandatory) {
      statuses.push(status);
      if (status === "FAIL") mandatoryFailure = true;
    }
  }

  const unresolvedIntents = writeIntents.filter((intent) =>
    unresolvedIntentStatuses.includes(intent.status));
  for (const intent of unresolvedIntents) {
    details.push(`Unreconciled write intent ${intent.intent_id} (${intent.status})`);
  }
  const cleanupRequired = scenario.cleanup.required || cleanupResult.required;
  const cleanupPassed = !cleanupRequired || (cleanupResult.executed && cleanupResult.status === "PASS");
  if (!cleanupPassed) {
    if (cleanupResult.status === "FAIL" || cleanupResult.status === "BLOCKED") {
      statuses.push(cleanupResult.status);
    }
    details.push("Required cleanup did not execute successfully");
  }

  const signals = [
    ...steps.flatMap((step) => step.error ? [step.error] : []),
    ...scenario.assertions.flatMap((spec) => {
      const result = assertionById.get(spec.assertion_id);
      return spec.mandatory && result?.status !== "PASS" && result?.reason ? [result.reason] : [];
    })
  ];
  const networkFailures = steps.flatMap((step) => (step.network_events ?? [])
    .filter((event) => [502, 503, 504].includes(event.status))
    .map((event) => `${step.step_id}: network response ${event.status}`));
  if (params.preflightError !== undefined) {
    signals.push(params.preflightError instanceof Error ? params.preflightError.message : params.preflightError);
  }
  const environment = params.preflightError !== undefined || networkFailures.length > 0
    || signals.some((signal) => environmentFailures.some((failure) => failure.test(signal)));
  const automation = steps.some((step) => step.error && locatorFailure.test(step.error));
  const policyBlocked = policyDetails.length > 0;
  const overallVerdict = chooseVerdict({
    policyBlocked,
    unreconciled: unresolvedIntents.length > 0,
    environment,
    statuses,
    noEvidence: steps.every((step) => step.status === "NOT_RUN")
      && assertions.every((assertion) => assertion.status === "NOT_RUN") && !cleanupResult.executed,
    prerequisitesMet: uiGreen && sameFlowCorrelationValid && cleanupPassed
  });

  let category: TriageCategory = "unknown";
  let summary = "Required execution evidence is incomplete";
  if (policyBlocked) {
    summary = "Execution violated the sealed scenario or write policy";
  } else if (unresolvedIntents.length > 0) {
    summary = "A write outcome requires reconciliation";
  } else if (environment) {
    category = "environment";
    summary = "Execution was blocked by preflight or network failure";
  } else if (automation) {
    category = "automation";
    summary = "A UI locator could not be resolved";
  } else if (uiGreen && mandatoryFailure) {
    category = "product";
    summary = "UI execution succeeded and a mandatory assertion failed";
  } else if (missingPassedKey) {
    summary = "Backend evidence lacks same-flow correlation";
  } else if (overallVerdict === "PASS" || overallVerdict === "NOT_RUN") {
    category = "none";
    summary = overallVerdict === "PASS" ? "All required checks passed" : "Execution has not started";
  }

  return {
    overall_verdict: overallVerdict,
    triage: { category, summary, signals: [...signals, ...networkFailures] },
    release_gate_eligible: overallVerdict === "PASS",
    tamper_checks: {
      scenario_hash_valid: scenarioHashValid,
      ui_steps_verified: uiStepsVerified,
      same_flow_correlation_valid: sameFlowCorrelationValid,
      unauthorized_writes_detected: unauthorizedWrites,
      details: [...policyDetails, ...details]
    },
    assertions: assertions.map((result) => unverifiedAssertions.get(result.assertion_id) ?? result)
  };
}

export interface ValidateAndApplyLocatorRepairParams {
  scenario: ScenarioContract;
  controlMap: ControlMapContract;
  sourceRun: RunRecordContract;
  proposal: RepairProposalContract;
  rawProposalPayload?: unknown;
}

export type LocatorRepairResult =
  | { allowed: true; reasons: string[]; controlMap: ControlMapContract }
  | { allowed: false; reasons: string[]; exitCode: typeof EXIT_CODES.POLICY_OR_TAMPER_BLOCKED };

const forbiddenRepairKeys = new Set([
  "assertions", "expected", "sut_steps", "skip", "force", "probe_recipe", "timeout_ms",
  "cleanup", "scenario_patch", "must_use_ui"
]);

export function findForbiddenKey(payload: unknown, seen = new WeakSet<object>()): string | undefined {
  if (payload === null || typeof payload !== "object" || seen.has(payload)) return undefined;
  seen.add(payload);
  for (const [key, value] of Object.entries(payload)) {
    if (forbiddenRepairKeys.has(key)) return key;
    const nested = findForbiddenKey(value, seen);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

export function validateAndApplyLocatorRepair(params: ValidateAndApplyLocatorRepairParams): LocatorRepairResult {
  const { scenario, controlMap, sourceRun, proposal, rawProposalPayload } = params;
  const reject = (...reasons: string[]): LocatorRepairResult => ({
    allowed: false, reasons, exitCode: EXIT_CODES.POLICY_OR_TAMPER_BLOCKED
  });

  const forbidden = findForbiddenKey(rawProposalPayload) ?? findForbiddenKey(proposal);
  if (forbidden !== undefined) return reject(`Forbidden locator repair key: ${forbidden}`);
  if (sourceRun.triage.category === "product") return reject("Product failures cannot be repaired through locators");

  const validation = validateContract("repair-proposal", proposal);
  if (!validation.valid) return reject(...validation.errors);
  if (rawProposalPayload !== undefined) {
    const rawValidation = validateContract("repair-proposal", rawProposalPayload);
    if (!rawValidation.valid) return reject(...rawValidation.errors);
    if (canonicalJson(rawProposalPayload) !== canonicalJson(proposal)) {
      return reject("Raw repair payload differs from the parsed proposal");
    }
  }

  if (!validateContract("scenario", scenario).valid || !scenario.sealed
      || proposal.scenario_sha256 !== scenario.sealed.scenario_sha256
      || sourceRun.scenario_sha256 !== proposal.scenario_sha256
      || proposal.scenario_id !== scenario.scenario_id || sourceRun.scenario_id !== scenario.scenario_id
      || proposal.scenario_version !== scenario.version || sourceRun.scenario_version !== scenario.version) {
    return reject("TAMPERED_SPEC: repair and source run must match the sealed scenario");
  }
  if (proposal.source_run_id !== sourceRun.run_id) return reject("Unexpected repair source_run_id");

  const mapValidation = validateContract("control-map", controlMap);
  if (!mapValidation.valid) return reject(...mapValidation.errors);
  if (proposal.map_id !== controlMap.map_id || sourceRun.map_id !== controlMap.map_id
      || proposal.base_map_version !== controlMap.version || sourceRun.map_version !== controlMap.version
      || sourceRun.map_sha256 !== computeControlMapDigest(controlMap)) {
    return reject("Repair and source run must match the base control map");
  }
  const repaired = structuredClone(controlMap);
  const target = repaired.controls.find((control) => control.control_id === proposal.target_control_id);
  if (!target) return reject("Unknown target_control_id");
  if (canonicalJson(target.locator) !== canonicalJson(proposal.before_locator)) {
    return reject("before_locator does not match the current locator");
  }

  repaired.version += 1;
  target.locator = structuredClone(proposal.after_locator);
  return { allowed: true, reasons: [], controlMap: repaired };
}

export function canPromoteRepairProposal(proposal: RepairProposalContract): { allowed: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (proposal.approval.status !== "approved") reasons.push("Repair requires approval");
  if (proposal.verification?.benign_drift_pass !== true) reasons.push("Benign drift verification must pass");
  if (proposal.verification?.drift_plus_bug_fail !== true) {
    reasons.push("Drift plus product bug verification must fail");
  }
  return { allowed: reasons.length === 0, reasons };
}

export function verifyRepairEvidence(proposal: RepairProposalContract, candidate: ControlMapContract,
  positive?: RunRecordContract, negative?: RunRecordContract): NonNullable<RepairProposalContract["verification"]> {
  const digest = computeControlMapDigest(candidate);
  for (const run of [positive, negative]) {
    if (!run || run.phase !== "finalized" || run.scenario_id !== proposal.scenario_id
        || run.scenario_version !== proposal.scenario_version || run.scenario_sha256 !== proposal.scenario_sha256
        || run.map_id !== candidate.map_id || run.map_version !== candidate.version || run.map_sha256 !== digest) {
      throw new PolicyError("Repair evidence must reference finalized runs of the sealed scenario and patched map");
    }
  }
  if (!positive?.release_gate_eligible || positive.overall_verdict !== "PASS"
      || negative?.overall_verdict !== "FAIL" || negative.triage.category !== "product") {
    throw new PolicyError("Repair verification requires a passing positive run and a product failure");
  }
  return { benign_drift_pass: true, drift_plus_bug_fail: true, evidence_runs: [positive.run_id, negative.run_id] };
}
