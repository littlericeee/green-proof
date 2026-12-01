import { sha256Hex } from "../../../src/contracts/validator.js";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { escapeHtml, generateReportBundle } from "../../../src/report/generator.js";
import type { ReportBundleInput } from "../../../src/types.js";
import { makeRun, scenarioHash } from "./fixtures.js";

function input(overrides: Partial<ReportBundleInput> = {}): ReportBundleInput {
  return { workspace_label: "Fixture", runs: [], bugs: [], testability_debt: [], ...overrides };
}

test("retains known versions as NOT_RUN and keeps prior attempts in the evidence", () => {
  const prior = makeRun();
  const latest = makeRun({
    run_id: "run-2", attempt_id: "attempt-2", started_at: "2026-01-01T01:00:00Z",
    overall_verdict: "BLOCKED", release_gate_eligible: false,
    tamper_checks: { ...prior.tamper_checks, same_flow_correlation_valid: false },
    triage: { category: "environment", summary: "Correlation unavailable" }
  });
  const data = input({
    runs: [latest, prior],
    all_known_scenarios: [
      { scenario_id: "update-rule", version: 1 },
      { scenario_id: "update-rule", version: 2 },
      { scenario_id: "list-rules", version: 1, title: "List rules" }
    ]
  });
  const report = generateReportBundle(data);
  assert.equal(report.summary.total_runs, 2);
  assert.equal(report.summary.not_run, 2);
  assert.equal(report.summary.blocked, 1);
  assert.equal(report.summary.passed, 0);
  assert.equal(report.summary.release_gate_eligible_count, 0);
  assert.match(report.markdown, /list-rules.*NOT_RUN/);
  assert.match(report.markdown, /run-1/);
  assert.match(report.markdown, /run-2/);
  assert.match(report.html, /data-verdict="NOT_RUN"/);
  assert.match(report.html, /data-triage="environment"/);
  assert.match(report.html, /Same-Flow ID/);
  assert.match(report.html, /rule-51/);
  assert.deepEqual(report, generateReportBundle({ ...data, runs: [prior, latest] }));
});

test("escapes dynamic content throughout the offline HTML and Markdown tables", () => {
  const payload = '<img src="https://fixture.invalid/a" onerror="alert(1)">&\'';
  assert.equal(escapeHtml(payload), "&lt;img src=&quot;https://fixture.invalid/a&quot; onerror=&quot;alert(1)&quot;&gt;&amp;&#39;");
  const run = makeRun({
    run_id: payload,
    triage: { category: "product", summary: payload },
    assertions: [{ assertion_id: payload, channel: "ui", status: "FAIL", mandatory: true, expected: payload, actual: payload }]
  });
  const report = generateReportBundle(input({
    workspace_label: payload, runs: [run],
    all_known_scenarios: [{ scenario_id: payload, version: 1, title: payload }]
  }));
  assert.doesNotMatch(report.html, /<img src="https:/);
  assert.doesNotMatch(report.html, /<(?:script|link)\b[^>]*(?:src|href)\s*=/i);
  assert.doesNotMatch(report.html, /@import|url\(https?:/i);
  assert.ok(report.html.includes(escapeHtml(payload)));
  assert.match(report.html, /<style>/);
  assert.match(report.html, /<script>/);
  assert.match(report.html, /<details/);
  assert.match(report.html, /Expected<\/th><th[^>]*>Actual/);
  assert.match(report.html, /data-filter-verdict/);
  assert.match(report.html, /data-filter-triage/);
  assert.doesNotMatch(report.markdown, /<img src=/);
});

test("embeds raster screenshots and SoM annotations as offline data URIs on request", () => {
  const dir = mkdtempSync(join(tmpdir(), "green-proof-report-"));
  const plain = join(dir, "plain.png");
  const annotated = join(dir, "som.png");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aIfsAAAAASUVORK5CYII=", "base64");
  writeFileSync(plain, bytes);
  writeFileSync(annotated, bytes);
  try {
    const run = makeRun();
    const data = input({
      runs: [makeRun({
        steps: [
          {
            ...run.steps[0]!, screenshot_sha256: sha256Hex(bytes), screenshot_path: plain, grounding_mode: "tier3_som_visual",
            som_trace: {
              mark_id: 4, candidates_count: 7, annotated_image_path: annotated,
              annotated_image_sha256: sha256Hex(bytes), resolver_source: "fixture"
            }
          },
          { ...run.steps[0]!, step_id: "missing", screenshot_path: join(dir, "missing.png") }
        ]
      })]
    });
    const html = generateReportBundle({ ...data, evidenceDirectory: () => dir, embed_screenshots_as_data_uri: true }).html;
    assert.equal(html.split(`data:image/png;base64,${bytes.toString("base64")}`).length - 1, 2);
    assert.ok(html.includes(plain) && html.includes(annotated) && html.includes("missing.png"));
    assert.doesNotMatch(generateReportBundle(data).html, /<img\b/);
    const outside = mkdtempSync(join(tmpdir(), "green-proof-other-run-"));
    const link = join(dir, "link.png");
    symlinkSync(plain, link);
    for (const [file, root, digest] of [[plain, outside, sha256Hex(bytes)], [link, dir, sha256Hex(bytes)], [plain, dir, scenarioHash]] as const) {
      const unsafe = makeRun({ steps: [{ ...run.steps[0]!, screenshot_path: file, screenshot_sha256: digest }] });
      assert.doesNotMatch(generateReportBundle({ ...data, runs: [unsafe], evidenceDirectory: () => root,
        embed_screenshots_as_data_uri: true }).html, /<img\b/);
    }
    unlinkSync(link);
  } finally {
    unlinkSync(annotated);
    unlinkSync(plain);
  }
});

test("a failed latest run and a failed mandatory UI assertion both close the report gate", () => {
  for (const run of [makeRun({ overall_verdict: "FAIL", release_gate_eligible: false }),
    makeRun({ assertions: [{ assertion_id: "check", mandatory: true, channel: "ui", status: "FAIL" }] })]) {
    const report = generateReportBundle(input({ runs: [run] }));
    assert.doesNotMatch(report.html, /Green lock · Checks verified/);
    assert.match(report.html, /Green lock · Attention required/);
  }
});

test("sets the lock status from run evidence and renders bug, debt, and repair details", () => {
  const run = makeRun();
  const report = generateReportBundle(input({
    runs: [makeRun({
      coverage_mode: "fullstack",
      assertions: [],
      cleanup_result: { required: true, executed: false, status: "SKIPPED" },
      steps: [{
        ...run.steps[0]!,
        network_events: [{ watch_id: "save-watch", method: "POST", url: "/api/rules", status: 201, extracted_vars: { rule_id: "rule-51" } }]
      }]
    })],
    bugs: [{
      bug_id: "BUG-1", scenario_id: run.scenario_id, scenario_version: 1, scenario_sha256: scenarioHash,
      status: "Open", title: "Wrong | parent", first_run_id: "run-1", last_run_id: "run-2",
      runs: ["run-1", "run-2"], triage: { category: "product", summary: "Parent mismatch" },
      failed_assertions: [{ assertion_id: "parent-check", channel: "backend", mandatory: true, status: "FAIL", expected: "left", actual: "right" }]
    }],
    testability_debt: [
      {
        debt_id: "debt-low", occurrences: 1, first_run_id: "run-1", last_run_id: "run-1",
        item: { route: "/list", control_id: "filter", reason: "zero_locator_match", recommendation: "Restore the label." }
      },
      {
        debt_id: "debt-high", occurrences: 9, first_run_id: "run-1", last_run_id: "run-2",
        item: {
          route: "/rules", control_id: "save", node_id: "group-1", reason: "missing_accessible_name",
          dom_snippet: "<button></button>", screenshot_path: "evidence/step.png", recommendation: 'Add aria-label="Save".'
        }
      }
    ],
    repair_proposals: [{
      contract_version: "1.0.0", proposal_id: "repair-1", source_run_id: "run-1", scenario_id: run.scenario_id,
      scenario_version: 1, scenario_sha256: scenarioHash, map_id: "map-1", base_map_version: 1,
      target_control_id: "save", patch_kind: "locator_binding_replace",
      before_locator: { strategy: "label", value: "old" }, after_locator: { strategy: "testid", value: "save" },
      rationale: "Label changed", same_node_proof: "Matched group-1", approval: { status: "proposed" }
    }]
  }));
  assert.equal(report.summary.open_bugs, 1);
  assert.equal(report.summary.testability_debt_count, 2);
  assert.equal(report.summary.release_gate_eligible_count, 0);
  assert.match(report.markdown, /save-watch/);
  assert.match(report.markdown, /cleanup.*SKIPPED/i);
  assert.match(report.markdown, /repair-1/);
  assert.match(report.html, /Green lock.*Attention/i);
  assert.match(report.html, /BUG-1/);
  assert.match(report.bugs_index_markdown, /Wrong \\\| parent/);
  assert.match(report.bugs_index_markdown, /parent-check/);
  const debt = report.testability_debt_markdown;
  assert.ok(debt.indexOf("debt-high") >= 0 && debt.indexOf("debt-high") < debt.indexOf("debt-low"));
  for (const field of ["/rules", "group-1", "missing", "button", "evidence/step.png", "aria-label"]) {
    assert.ok(debt.includes(field), field);
  }
});
