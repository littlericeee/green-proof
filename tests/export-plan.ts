import { createSandboxRunPlan } from "../examples/rule-builder/fixtures.js";
import { computeRunPlanDigest } from "../src/contracts/validator.js";
import type { WorkspaceLedger } from "../src/storage/ledger.js";
import type { ScenarioContract, ControlMapContract } from "../src/types.js";

export function approveExport(ledger: WorkspaceLedger, scenario: ScenarioContract, map: ControlMapContract,
  baseUrl = "https://example.test", planId = "PLAN-EXPORT") {
  const plan = createSandboxRunPlan({ planId, baseUrl, buildId: map.build_id, scenario, map,
    evidenceDir: "evidence", runMarker: "export-fixture" });
  plan.allowed_recipes = [...new Set([...scenario.preconditions.map(p => p.recipe_id),
    ...scenario.assertions.flatMap(a => a.probe_recipe ?? []), ...(scenario.cleanup.recipe_id ? [scenario.cleanup.recipe_id] : [])])];
  plan.plan_sha256 = computeRunPlanDigest(plan);
  ledger.saveRunPlan(plan);
  return plan;
}
