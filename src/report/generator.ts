import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import type {
  AssertionResultRecord, OverallVerdict, ReportBundleInput, ReportBundleOutput, RunRecordContract, TriageCategory
} from "../types.js";
import { sha256Hex } from "../contracts/validator.js";
import { filterScript, reportStyles } from "./offline-assets.js";

const verdicts = ["PASS", "FAIL", "BLOCKED", "INCOMPLETE", "NOT_RUN"] satisfies OverallVerdict[];
const triages = ["none", "environment", "product", "automation", "unknown"] satisfies TriageCategory[];
const rasterTypes = new Map([
  [".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"], [".webp", "image/webp"],
  [".gif", "image/gif"], [".bmp", "image/bmp"], [".ico", "image/x-icon"], [".avif", "image/avif"]
]);

type CoverageRow = NonNullable<ReportBundleInput["all_known_scenarios"]>[number] & { run?: RunRecordContract };
type Cell = string | number | undefined;
type Table = { columns: string[]; rows: Cell[][]; empty: string; compareValues?: boolean };
type EvidenceSection = { title: string; table: Table };
type RunView = {
  run: RunRecordContract;
  evidenceDir?: string;
  locks: string[];
  eligible: boolean;
  flowIds: string[];
  sections: EvidenceSection[];
};

export function escapeHtml(text: string): string {
  const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return text.replace(/[&<>"']/g, char => entities[char]!);
}

function markdownText(value: Cell): string {
  return escapeHtml(String(value ?? "—"))
    .replace(/[\\|*~[\]\x60]/g, "\\$&")
    .replace(/\r\n|\n|\r/g, "<br>");
}

function formatValue(value: unknown): string | undefined {
  return JSON.stringify(value);
}

function markdownTable({ columns, rows, empty }: Table): string {
  if (rows.length === 0) return markdownText(empty);
  const line = (cells: Cell[]) => `| ${cells.map(markdownText).join(" | ")} |`;
  return [line(columns), line(columns.map(() => "---")), ...rows.map(line)].join("\n");
}

function htmlTable({ columns, rows, empty, compareValues }: Table, attributes?: (index: number) => string): string {
  if (rows.length === 0) return `<p class="empty">${escapeHtml(empty)}</p>`;
  const headings = columns.map(column => `<th scope="col">${escapeHtml(column)}</th>`).join("");
  const body = rows.map((row, index) => `<tr${attributes ? " " + attributes(index) : ""}>${
    row.map(cell => `<td>${escapeHtml(String(cell ?? "—"))}</td>`).join("")
  }</tr>`).join("\n");
  return `<div class="table-scroll"><table${compareValues ? ' class="compare"' : ""}><thead><tr>${headings}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function htmlLedger({ columns, rows, empty }: Table): string {
  if (rows.length === 0) return `<p class="empty">${escapeHtml(empty)}</p>`;
  return rows.map(([id, status, ...fields]) => `<details class="ledger-record">
    <summary>${escapeHtml(`${id} · ${status}`)}</summary>
    <dl>${fields.map((field, index) => field === undefined || field === "" ? "" :
    `<dt>${escapeHtml(columns[index + 2]!)}</dt><dd>${escapeHtml(String(field))}</dd>`).join("")}</dl></details>`).join("\n");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function newestFirst(left: RunRecordContract, right: RunRecordContract): number {
  return Date.parse(right.started_at) - Date.parse(left.started_at) ||
    (Date.parse(right.finished_at ?? right.started_at) - Date.parse(left.finished_at ?? left.started_at)) ||
    compareText(right.run_id, left.run_id) || compareText(right.attempt_id, left.attempt_id);
}

function collectCoverage(known: ReportBundleInput["all_known_scenarios"], runs: RunRecordContract[]): CoverageRow[] {
  const key = (id: string, version: number) => JSON.stringify([id, version]);
  const records = new Map<string, CoverageRow>();
  for (const scenario of known ?? []) records.set(key(scenario.scenario_id, scenario.version), { ...scenario });
  for (const run of runs) {
    const id = key(run.scenario_id, run.scenario_version);
    const scenario = records.get(id) ?? { scenario_id: run.scenario_id, version: run.scenario_version };
    if (!scenario.run) records.set(id, { ...scenario, run });
  }
  return [...records.values()].sort((a, b) => compareText(a.scenario_id, b.scenario_id) || a.version - b.version);
}

function assertionTable(assertions: AssertionResultRecord[]): Table {
  return {
    columns: ["Assertion", "Channel", "Mandatory", "Status", "Expected", "Actual", "Same-Flow ID", "Reason", "Evidence"],
    rows: assertions.map(a => [
      a.assertion_id, a.channel, a.mandatory ? "Yes" : "No", a.status, formatValue(a.expected), formatValue(a.actual),
      a.same_flow_key, a.reason, a.evidence_refs?.join("\n")
    ]),
    empty: "No assertion results recorded.",
    compareValues: true
  };
}

function runView(run: RunRecordContract, evidenceDir?: string): RunView {
  const { steps, cleanup_result: cleanup, tamper_checks: checks, triage } = run;
  const flowIds = [...new Set(run.assertions.flatMap(assertion => assertion.same_flow_key ? [assertion.same_flow_key] : []))].sort();
  const backend = run.assertions.filter(assertion => assertion.channel === "backend" && assertion.mandatory);
  const requiredAssertionFailed = run.assertions.some(assertion => assertion.mandatory && assertion.status !== "PASS");
  const locks = [
    requiredAssertionFailed && "Mandatory assertion failed or unverified",
    (run.phase !== "finalized" || !run.assertions.length) && "Run evidence incomplete",
    (run.overall_verdict !== "PASS" || !run.release_gate_eligible) && "Run ineligible for release",
    !checks.scenario_hash_valid && "Scenario seal invalid",
    (!checks.ui_steps_verified || steps.length === 0 || steps.some(step => !step.must_use_ui_verified)) && "UI execution unverified",
    checks.unauthorized_writes_detected && "Unauthorized writes detected",
    run.coverage_mode === "fullstack" && (!checks.same_flow_correlation_valid || flowIds.length === 0) && "Same-flow correlation unverified",
    run.coverage_mode === "fullstack" && (backend.length === 0 || backend.some(assertion => assertion.status !== "PASS")) && "Mandatory backend probe missing or failed",
    cleanup.required && (!cleanup.executed || cleanup.status !== "PASS") && "Required cleanup incomplete"
  ].filter((message): message is string => typeof message === "string");
  const eligible = run.release_gate_eligible && run.overall_verdict === "PASS" && locks.length === 0 && !requiredAssertionFailed;
  const sections: EvidenceSection[] = [
    { title: "Run and gate evidence", table: {
      columns: ["Field", "Recorded value"],
      empty: "",
      rows: [
        ["Attempt", run.attempt_id], ["Plan / hash", `${run.plan_id} · ${run.plan_sha256}`],
        ["Scenario seal", run.scenario_sha256], ["Control map / version / hash", `${run.map_id} · v${run.map_version} · ${run.map_sha256}`],
        ["Coverage", run.coverage_mode], ["Phase", run.phase], ["Started", run.started_at], ["Finished", run.finished_at],
        ["Target", run.target_url], ["Build", run.build_id], ["Run marker", run.run_marker], ["Stop reason", run.stop_reason],
        ["Scenario hash valid", String(checks.scenario_hash_valid)], ["UI steps verified", String(checks.ui_steps_verified)],
        ["Same-flow correlation valid", String(checks.same_flow_correlation_valid)],
        ["Unauthorized writes detected", String(checks.unauthorized_writes_detected)], ["Tamper details", checks.details?.join("\n")],
        ["Green lock", locks.join("\n") || "Checks verified"], ["Recorded release gate eligibility", String(run.release_gate_eligible)],
        ["Same-flow variables", formatValue(run.same_flow_vars)], ["Model calls", run.model_calls_count],
        ["Cleanup status", cleanup.status], ["Cleanup required", String(cleanup.required)], ["Cleanup executed", String(cleanup.executed)],
        ["Cleaned records", cleanup.cleaned_records?.join("\n")], ["Cleanup note", cleanup.note],
        ["Triage", triage.category], ["Triage summary", triage.summary], ["Triage signals", triage.signals?.join("\n")],
        ["Console errors", run.console_errors?.join("\n")]
      ].filter(([, value]) => value !== undefined && value !== "")
    } },
    { title: "UI steps", table: {
      columns: ["Step", "Action", "Control", "Node", "Status", "UI verified", "Grounding", "ms", "SoM evidence", "Screenshot", "Error"],
      rows: steps.map(step => [
        step.step_id, step.action, step.control_id, step.node_id, step.status, String(step.must_use_ui_verified), step.grounding_mode,
        step.duration_ms, formatValue(step.som_trace), step.screenshot_path, step.error
      ]),
      empty: "No UI steps recorded."
    } },
    { title: "Network events", table: {
      columns: ["Step", "Watch", "Method", "URL", "Status", "Extracted variables"],
      rows: steps.flatMap(step => (step.network_events ?? []).map(event => [
        step.step_id, event.watch_id, event.method, event.url, event.status, formatValue(event.extracted_vars)
      ])),
      empty: "No network events recorded."
    } },
    { title: "UI, network and backend assertions", table: assertionTable(run.assertions) },
    ...(run.write_intents.length ? [{ title: "Write intents", table: {
      columns: ["Intent", "Step", "Record", "State", "Created", "Updated", "Reconciliation"],
      rows: run.write_intents.map(intent => [
        intent.intent_id, intent.step_id, intent.record_key ?? undefined, intent.status,
        intent.created_at, intent.updated_at, intent.reconciliation_note
      ]),
      empty: ""
    } }] : [])
  ];
  return { run, evidenceDir, locks, eligible, flowIds, sections };
}

function coverageTable(coverage: CoverageRow[], byRun: Map<RunRecordContract, RunView>): Table {
  return {
    columns: ["Scenario", "Version", "Title", "Verdict", "Triage", "Latest run", "Release gate eligible"],
    rows: coverage.map(({ scenario_id, version, title, run }) => [
      scenario_id, version, title, run?.overall_verdict ?? "NOT_RUN", run?.triage.category, run?.run_id,
      run ? byRun.get(run)?.eligible ? "Yes" : "No" : undefined
    ]),
    empty: "No scenarios recorded."
  };
}

function bugTable(bugs: ReportBundleInput["bugs"]): Table {
  return {
    columns: ["Bug", "Status", "Title", "Scenario", "Triage", "Failed assertions", "First run", "Last run", "Runs"],
    rows: bugs.map(bug => [
      bug.bug_id, bug.status, bug.title, `${bug.scenario_id} v${bug.scenario_version}`,
      [bug.triage.category, bug.triage.summary, ...(bug.triage.signals ?? [])].filter(Boolean).join("\n"),
      bug.failed_assertions.map(a =>
        `${a.assertion_id} · ${a.channel} · ${a.status}\nExpected: ${formatValue(a.expected) ?? "—"}\nActual: ${formatValue(a.actual) ?? "—"}`
      ).join("\n"),
      bug.first_run_id, bug.last_run_id, bug.runs.join(", ")
    ]),
    empty: "No bugs recorded."
  };
}

function debtTable(debt: ReportBundleInput["testability_debt"]): Table {
  return {
    columns: ["Debt", "Occurrences", "Route", "Control ID", "Node", "Reason", "DOM snippet", "Screenshot", "Recommendation", "First run", "Last run"],
    rows: debt.map(({ debt_id, occurrences, first_run_id, last_run_id, item }) => [
      debt_id, occurrences, item.route, item.control_id, item.node_id, item.reason, item.dom_snippet,
      item.screenshot_path, item.recommendation, first_run_id, last_run_id
    ]),
    empty: "No testability debt recorded."
  };
}

function repairTable(repairs: NonNullable<ReportBundleInput["repair_proposals"]>): Table {
  return {
    columns: ["Proposal", "Status", "Source run", "Scenario", "Control", "Before locator", "After locator", "Rationale", "Same-node proof", "Verification", "Review"],
    rows: repairs.map(repair => [
      repair.proposal_id, repair.approval.status, repair.source_run_id, `${repair.scenario_id} v${repair.scenario_version}`, repair.target_control_id,
      formatValue(repair.before_locator), formatValue(repair.after_locator), repair.rationale, repair.same_node_proof,
      formatValue(repair.verification), [repair.approval.reviewer, repair.approval.reviewed_at].filter(Boolean).join(" · ")
    ]),
    empty: "No repair proposals recorded."
  };
}

function screenshotData(path: string, digest?: string, directory?: string): string | undefined {
  const mime = rasterTypes.get(extname(path).toLowerCase());
  if (!mime || !digest || !directory) return undefined;
  try {
    const root = realpathSync(directory);
    const file = resolve(root, path);
    const local = relative(root, file);
    if (root !== resolve(directory) || !local || isAbsolute(local) || local === ".." || local.startsWith(".." + sep) ||
        lstatSync(file).isSymbolicLink() || realpathSync(file) !== file) return undefined;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile() || realpathSync(file) !== file) return undefined;
      const bytes = readFileSync(fd);
      if (sha256Hex(bytes) === digest) return `data:${mime};base64,${bytes.toString("base64")}`;
    } finally { closeSync(fd); }
  } catch {
    // The evidence path remains visible when a screenshot cannot be embedded.
  }
  return undefined;
}

function screenshotFigures(run: RunRecordContract, embed: boolean, directory?: string): string {
  if (!embed) return "";
  return run.steps.flatMap(step => {
    const images: Array<[string, string | undefined, string | undefined]> = [
      [`SoM mark ${step.som_trace?.mark_id ?? ""}`, step.som_trace?.annotated_image_path, step.som_trace?.annotated_image_sha256],
      ["Screenshot", step.screenshot_path, step.screenshot_sha256]
    ];
    return images.flatMap(([label, path, digest]) => {
      if (!path) return [];
      const uri = screenshotData(path, digest, directory);
      if (!uri) return [];
      const caption = escapeHtml(`${label} · ${step.step_id}`);
      return [`<figure><img src="${escapeHtml(uri)}" alt="${caption}" loading="lazy"><figcaption>${caption}<br>${escapeHtml(path)}</figcaption></figure>`];
    });
  }).join("");
}

function filterAttributes(verdict: OverallVerdict, triage: TriageCategory): string {
  return `data-verdict="${escapeHtml(verdict)}" data-triage="${escapeHtml(triage)}"`;
}

function renderRunHtml(view: RunView, embed: boolean): string {
  const { run, locks, eligible, flowIds, sections } = view;
  const { overall_verdict: verdict, triage } = run;
  const badges = flowIds.map(id => `<span class="flow">Same-Flow ID <b>${escapeHtml(id)}</b></span>`).join("");
  const figures = screenshotFigures(run, embed, view.evidenceDir);
  return `<details class="run" ${filterAttributes(verdict, triage.category)}>
  <summary><span class="run-name"><b>${escapeHtml(run.scenario_id)} · v${escapeHtml(String(run.scenario_version))}</b><small>${escapeHtml(run.run_id)} · ${escapeHtml(run.attempt_id)}</small></span>
  <span class="pill ${escapeHtml(verdict)}">${escapeHtml(verdict)}</span><span class="triage">${escapeHtml(triage.category)}</span></summary>
  <div class="run-body"><div class="badges"><span class="eligibility">${eligible ? "Release gate eligible" : "Release gate ineligible"}</span>${badges}</div>
  ${locks.length ? `<p class="run-alert">${escapeHtml(locks.join(" · "))}</p>` : ""}
  ${sections.map(({ title, table }) => `<h3>${escapeHtml(title)}</h3>${htmlTable(table)}`).join("\n")}
  ${figures ? `<h3>Screenshots</h3><div class="screenshots">${figures}</div>` : ""}</div></details>`;
}

function renderReportHtml(params: {
  label: string; generatedAt?: string; lockStatus: string; lockDetail: string; kpis: [string, number][];
  coverage: CoverageRow[]; coverageData: Table; runs: RunView[]; bugs: Table; debt: Table; repairs: Table; embed: boolean;
}): string {
  const { label, generatedAt, lockStatus, lockDetail, kpis, coverage, coverageData, runs, bugs, debt, repairs, embed } = params;
  const buttons = (kind: "verdict" | "triage", values: readonly string[]) =>
    ["all", ...values].map(value =>
      `<button type="button" data-filter-${kind}="${escapeHtml(value)}" aria-pressed="${value === "all"}">${escapeHtml(value === "all" ? "All" : value)}</button>`
    ).join("");
  const coverageHtml = htmlTable(coverageData, index => {
    const run = coverage[index]?.run;
    return filterAttributes(run?.overall_verdict ?? "NOT_RUN", run?.triage.category ?? "none");
  });
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Green Proof report · ${escapeHtml(label)}</title><style>${reportStyles}</style></head>
<body><header class="masthead"><div class="wrap"><p class="brand">GREEN PROOF</p><h1>${escapeHtml(label)}</h1>
${generatedAt ? `<p class="timestamp">Generated <time>${escapeHtml(generatedAt)}</time></p>` : ""}
</div></header><main class="wrap">
<section class="kpis" aria-label="Report totals">${kpis.map(([title, number]) =>
    `<div class="kpi"><span>${escapeHtml(title)}</span><strong>${escapeHtml(String(number))}</strong></div>`).join("")}</section>
<section class="lock ${lockStatus === "Checks verified" ? "verified" : ""}" aria-label="Green lock">
<h2>Green lock · ${escapeHtml(lockStatus)}</h2><p>${escapeHtml(lockDetail)}</p></section>
<section class="filters" aria-label="Filter scenarios and runs" hidden>
<div class="filter-row" role="group" aria-label="Verdict"><b>Verdict</b>${buttons("verdict", verdicts)}</div>
<div class="filter-row" role="group" aria-label="Triage"><b>Triage</b>${buttons("triage", triages)}</div>
<p id="filter-status" aria-live="polite"></p></section>
<section class="panel"><h2>Scenario coverage</h2>${coverageHtml}</section>
<section class="panel"><h2>Run evidence</h2>${runs.map(run => renderRunHtml(run, embed)).join("\n") || '<p class="empty">No runs recorded.</p>'}</section>
<div class="ledgers"><section class="panel"><h2>Bug ledger</h2>${htmlLedger(bugs)}</section>
<section class="panel"><h2>Testability debt</h2>${htmlLedger(debt)}</section></div>
<section class="panel"><h2>Repair proposals</h2>${htmlTable(repairs)}</section>
</main><script>${filterScript}</script></body></html>`;
}

export function generateReportBundle(input: ReportBundleInput): ReportBundleOutput {
  const orderedRuns = [...input.runs].sort(newestFirst);
  const runs = orderedRuns.map(run => runView(run, input.embed_screenshots_as_data_uri ? input.evidenceDirectory?.(run) : undefined));
  const byRun = new Map(runs.map(view => [view.run, view]));
  const coverage = collectCoverage(input.all_known_scenarios, orderedRuns);
  const coverageData = coverageTable(coverage, byRun);
  const bugs = [...input.bugs].sort((a, b) => compareText(a.bug_id, b.bug_id));
  const debt = [...input.testability_debt].sort((a, b) => b.occurrences - a.occurrences || compareText(a.debt_id, b.debt_id));
  const repairs = [...(input.repair_proposals ?? [])].sort((a, b) => compareText(a.proposal_id, b.proposal_id));
  const currentRuns = coverage.flatMap(row => row.run ? [byRun.get(row.run)!] : []);
  const counts = { PASS: 0, FAIL: 0, BLOCKED: 0, INCOMPLETE: 0, NOT_RUN: 0 };
  for (const row of coverage) counts[row.run?.overall_verdict ?? "NOT_RUN"]++;
  const summary: ReportBundleOutput["summary"] = {
    total_runs: runs.length, passed: counts.PASS, failed: counts.FAIL, blocked: counts.BLOCKED,
    incomplete: counts.INCOMPLETE, not_run: counts.NOT_RUN,
    release_gate_eligible_count: currentRuns.filter(view => view.eligible).length,
    open_bugs: bugs.filter(bug => bug.status === "Open").length,
    testability_debt_count: debt.length
  };
  const kpis: [string, number][] = [
    ["Run attempts", summary.total_runs], ["Passed", summary.passed], ["Failed", summary.failed], ["Blocked", summary.blocked],
    ["Incomplete", summary.incomplete], ["Not run", summary.not_run], ["Release gate eligible", summary.release_gate_eligible_count],
    ["Open bugs", summary.open_bugs], ["Testability debt", summary.testability_debt_count]
  ];
  const lockFailures = currentRuns.filter(view => !view.eligible).length;
  const lockStatus = lockFailures ? "Attention required" : currentRuns.length ? "Checks verified" : "No run evidence";
  const lockDetail = `${lockFailures} of ${currentRuns.length} latest recorded attempts have incomplete or inconsistent gate evidence. ${summary.not_run} scenario versions are NOT_RUN.`;
  const generatedAt = input.generated_at ?? orderedRuns[0]?.finished_at ?? orderedRuns[0]?.started_at;
  const ledgers = { bugs: bugTable(bugs), debt: debtTable(debt), repairs: repairTable(repairs) };
  const markdown = [
    `# Green Proof report · ${markdownText(input.workspace_label)}`, "",
    ...(generatedAt ? [`Generated ${markdownText(generatedAt)}`, ""] : []),
    "## Overview", "", markdownTable({ columns: ["Metric", "Count"], rows: kpis, empty: "" }), "",
    `## Green lock · ${lockStatus}`, "", lockDetail, "",
    "## Scenario coverage", "", markdownTable(coverageData), "",
    "## Run evidence", "", ...(runs.length ? runs.flatMap(({ run, eligible, flowIds, sections }) => [
      `### ${markdownText(run.run_id)} · ${markdownText(run.scenario_id)} v${run.scenario_version}`, "",
      `**Verdict** ${markdownText(run.overall_verdict)} · **Release gate eligible** ${eligible ? "Yes" : "No"}`, "",
      ...(flowIds.length ? [`**Same-Flow ID** ${markdownText(flowIds.join(", "))}`, ""] : []),
      ...sections.flatMap(({ title, table }) => [`#### ${title}`, "", markdownTable(table), ""])
    ]) : ["No runs recorded.", ""]),
    "## Repair proposals", "", markdownTable(ledgers.repairs), ""
  ].join("\n");
  return {
    summary, markdown,
    html: renderReportHtml({
      label: input.workspace_label, generatedAt, lockStatus, lockDetail, kpis, coverage, coverageData,
      runs, ...ledgers, embed: input.embed_screenshots_as_data_uri === true
    }),
    bugs_index_markdown: `# Bug ledger\n\n${markdownTable(ledgers.bugs)}\n`,
    testability_debt_markdown: `# Testability debt\n\n${markdownTable(ledgers.debt)}\n`
  };
}
