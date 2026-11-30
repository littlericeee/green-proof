export const reportStyles = `
:root {
  color-scheme: light;
  --ink: #182927;
  --muted: #4d6561;
  --border: #d5e0db;
  --paper: #fffefa;
  --accent: #164d3a;
  font: 15px/1.55 system-ui, sans-serif;
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; color: var(--ink); background: #eef3ef; }
.wrap { max-width: 82rem; margin-inline: auto; padding-inline: clamp(1rem, 3vw, 2.5rem); }
.masthead { background: #142f29; color: #f4fcf8; border-bottom: 4px solid #6ab692; padding-block: 2.6rem 2rem; }
.brand { color: #a5d6bf; letter-spacing: .18em; font: 700 .75rem/1.4 ui-monospace, monospace; margin: 0 0 .5rem; }
h1, h2, h3, p { margin-top: 0; }
h1 { margin-bottom: .2rem; font-size: clamp(1.9rem, 4vw, 3rem); line-height: 1.1; overflow-wrap: break-word; }
h2 { margin-bottom: .8rem; font-size: 1.2rem; }
h3 { margin: 1.3rem 0 .5rem; font-size: 1rem; }
.timestamp { margin: .6rem 0 0; color: #cae2d8; }
main { padding-block: 1.5rem 3rem; }
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.3rem, 1fr)); gap: .55rem; }
.kpi, .panel, .filters { background: var(--paper); border: 1px solid var(--border); border-radius: .65rem; }
.kpi { min-height: 5.4rem; padding: .7rem .85rem; display: flex; flex-direction: column; justify-content: space-between; }
.kpi span { color: var(--muted); font-size: .82rem; font-weight: 650; }
.kpi strong { color: var(--accent); font-size: 1.75rem; font-variant-numeric: tabular-nums; }
.lock { margin-block: 1rem; border: 1px solid #e3be86; border-left: 4px solid #a46724; padding: .75rem 1rem; border-radius: .5rem; background: #fff4df; color: #5e3c12; }
.lock.verified { background: #e0f3e7; border-color: #86bba0; border-left-color: #287853; color: #173e2d; }
.lock h2, .lock p { margin-bottom: 0; }
.panel, .filters { padding: clamp(.85rem, 2vw, 1.25rem); margin-bottom: .8rem; min-width: 0; }
.filter-row { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; margin-bottom: .5rem; }
.filter-row b { min-width: 3.4rem; }
button { padding: .4rem .66rem; border: 1px solid #a8bbb1; background: #fff; color: var(--ink); border-radius: .4rem; font: inherit; font-size: .8rem; cursor: pointer; }
button[aria-pressed="true"] { background: var(--accent); border-color: var(--accent); color: #fff; }
button:focus-visible, summary:focus-visible { outline: 2px solid #266cb7; outline-offset: 2px; }
#filter-status, .empty { margin: 0; color: var(--muted); font-size: .88rem; }
.table-scroll { overflow-x: auto; border: 1px solid var(--border); border-radius: .4rem; }
table { width: 100%; border-collapse: collapse; font-size: .86rem; text-align: left; }
th, td { padding: .55rem .67rem; border-bottom: 1px solid var(--border); vertical-align: top; }
th { background: #e8efe9; color: #304c43; white-space: nowrap; font-weight: 700; }
td { min-width: 5.5rem; white-space: pre-wrap; overflow-wrap: break-word; }
td:nth-child(even) { background: #f8faf7; }
tr:last-child td { border-bottom: 0; }
.compare td:nth-child(5), .compare td:nth-child(6) { min-width: 9rem; }
.run { margin: .55rem 0; border: 1px solid var(--border); border-radius: .5rem; }
.run > summary { cursor: pointer; padding: .7rem .8rem; list-style-position: inside; }
.run[open] > summary { background: #edf4ee; border-bottom: 1px solid var(--border); }
.run-name { display: inline-flex; flex-direction: column; vertical-align: middle; max-width: 100%; overflow-wrap: break-word; margin-right: .5rem; }
.run-name small, .triage { color: var(--muted); font-size: .8rem; }
.triage { margin-left: .5rem; }
.pill, .flow, .eligibility { display: inline-block; border-radius: .35rem; background: #e8efe9; padding: .2rem .5rem; font-size: .78rem; font-weight: 680; overflow-wrap: break-word; }
.pill.PASS { background: #d9efe1; color: #174f34; }
.pill.FAIL { background: #f9e0dc; color: #822e25; }
.pill.BLOCKED, .pill.INCOMPLETE { background: #f9e9ca; color: #70460e; }
.run-body { padding: .85rem; }
.badges, .screenshots { display: flex; flex-wrap: wrap; gap: .5rem; }
.flow { background: #dfeeea; color: #194a41; }
.run-alert { color: #80501b; margin: .65rem 0 0; }
figure { margin: 0; padding: .5rem; border-radius: .5rem; background: #edf4ee; max-width: min(100%, 27rem); }
img { display: block; max-width: 100%; max-height: 17rem; object-fit: contain; }
figcaption { margin-top: .35rem; color: var(--muted); font-size: .78rem; overflow-wrap: break-word; }
.ledgers { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .8rem; }
.ledger-record { border-bottom: 1px solid var(--border); padding: .5rem 0; overflow-wrap: break-word; }
.ledger-record:last-child { border-bottom: 0; }
.ledger-record summary { cursor: pointer; font-weight: 650; }
.ledger-record dl { margin: .55rem 0; display: grid; grid-template-columns: minmax(9rem, max-content) minmax(0, 1fr); gap: .25rem .65rem; font-size: .86rem; }
.ledger-record dt { color: var(--muted); font-weight: 650; }
.ledger-record dd { margin: 0; white-space: pre-wrap; }
@media (max-width: 47rem) { .ledgers { grid-template-columns: minmax(0, 1fr); gap: 0; } }
@media print {
  .filters { display: none; }
  body, .masthead { background: #fff; color: #000; }
  .brand, .timestamp { color: #333; }
  .panel { break-inside: avoid; }
}
`;

export const filterScript = `
(() => {
  const filters = document.querySelector(".filters");
  const rows = [...document.querySelectorAll("tr[data-verdict]")];
  const runs = [...document.querySelectorAll("details[data-verdict]")];
  const status = document.getElementById("filter-status");
  const selection = { verdict: "all", triage: "all" };
  function applyFilters() {
    const visible = items => {
      let count = 0;
      for (const item of items) {
        item.hidden = (selection.verdict !== "all" && selection.verdict !== item.dataset.verdict) ||
          (selection.triage !== "all" && selection.triage !== item.dataset.triage);
        if (!item.hidden) count++;
      }
      return count;
    };
    status.textContent = visible(rows) + " of " + rows.length + " scenarios · " +
      visible(runs) + " of " + runs.length + " run attempts";
  }
  for (const kind of ["verdict", "triage"]) {
    const buttons = [...filters.querySelectorAll("[data-filter-" + kind + "]")];
    for (const button of buttons) {
      button.addEventListener("click", () => {
        selection[kind] = button.getAttribute("data-filter-" + kind);
        for (const option of buttons) option.setAttribute("aria-pressed", String(option === button));
        applyFilters();
      });
    }
  }
  applyFilters();
  filters.hidden = false;
})();
`;
