import type { Day, Model, Report, Spend } from "../analytics.ts";
import { escapeText as esc, usd, paidVariance } from "./money.ts";

const columns = {
  model: "Model",
  calls: "Calls",
  cost: "Cost",
  retail: "Debits",
  margin: "Est. margin",
  input: "Input",
  output: "Output",
  paid_calls: "Paid",
  waived_calls: "Waived",
  missing: "Missing",
  pending: "Pending",
  written_off: "Written off",
  mismatches: "Mismatches",
  paid_cost: "Paid cost",
  waived_cost: "Waived cost",
  paid_off_ratio: "Off 2×",
  paid_2x_variance: "2× variance",
};
type Column = keyof typeof columns;
const keys = Object.keys(columns) as Column[];
const money = new Set([
  "retail",
  "margin",
  "cost",
  "paid_cost",
  "waived_cost",
  "paid_2x_variance",
]);
const count = (v: number | null) => v?.toLocaleString("en-US") ?? "Unavailable";
function compare(a: Model, b: Model, k: Column, dir: number) {
  const x = a[k],
    y = b[k];
  if (x == null || y == null) return Number(x == null) - Number(y == null);
  if (k === "model") return dir * String(x).localeCompare(String(y));
  return dir * Math.sign(Number(BigInt(x) - BigInt(y)));
}

function unsettled(row: Report["total"]) {
  return row.calls !== 0 && row.paid_calls === 0 && row.waived_calls === 0;
}

function chart(rows: Day[]) {
  if (!rows.length) return "";
  const days = [...rows].sort((a, b) => a.day.localeCompare(b.day));
  const peak = days.reduce(
    (v, d) => (d.cost != null && BigInt(d.cost) > v ? BigInt(d.cost) : v),
    1n,
  );
  return `<div class="bill-caption">Daily receipt cost · UTC <output>Tap a day</output></div>
 <div class="bill-bars">${days
   .map((d) => {
     const amount = d.cost == null ? null : BigInt(d.cost);
     const label = esc(d.day).replaceAll('"', "&quot;") + " · " + usd(d.cost);
     return `<button aria-label="${label}" title="${label}"><span style="height:${amount == null ? 0 : Number((amount * 10000n) / peak) / 100}%">${amount == null ? "?" : ""}</span></button>`;
   })
   .join(
     "",
   )}</div><div class="bill-caption"><span>${esc(days[0].day)}</span><span>${esc(days.at(-1)!.day)}</span></div>`;
}

function variance(r: Spend) {
  if (r.status !== "paid") return "";
  const delta = paidVariance(r.retail, r.cost);
  return `<span>Debits minus 2× cost · ${usd(delta)}</span>`;
}

function requestRows(r: Spend, i: number) {
  return `<tr><td><button data-detail="${i}" aria-expanded="false">${esc(r.model)} <small>${esc(r.at?.slice(5, 16).replace("T", " "))} UTC</small></button></td>
 <td>${usd(r.cost)}<small>${esc(r.status?.replace("_", " "))}</small></td>
 <td>${usd(r.retail)}</td><td>${usd(r.margin)}</td><td>${count(r.input)}</td><td>${count(r.output)}</td></tr>
 <tr hidden><td colspan="6"><div class="bill-detail">
 <span>Request · ${esc(r.id)}</span><span>${esc(r.at)}</span>
 <span>Debits · ${usd(r.retail)}</span><span>Est. margin · ${usd(r.margin)}</span>
 ${variance(r)}
 <span>Input · ${count(r.input)}</span><span>Output · ${count(r.output)}</span>
 <span>Cached · ${count(r.cached)}</span><span>Tariff · ${esc(r.tariff)}</span>
 ${(["owner", "agent"] as const).map((k) => `<button data-${k}="${i}" ${r[k] ? "" : "disabled"}>Filter ${k === "owner" ? "customer" : "agent"} · ${esc(r[k])}</button>`).join("")}</div></td></tr>`;
}

export function dashboard(
  root: HTMLElement,
  api: (path: string) => Promise<Report>,
  customers: (el: HTMLElement) => void,
) {
  root.innerHTML = `<div class="billing">
 <div class="bill-controls"><select aria-label="Rolling period"><option value="1">24 hours</option><option value="7">7 days</option><option selected value="30">30 days</option><option value="90">90 days</option><option value="0">All time</option></select>
 <select aria-label="Status"><option value="">All statuses</option><option value="paid">Paid</option><option value="waived">Waived</option><option value="pending">Pending</option><option value="written_off">Written off</option></select>
 <button data-refresh>Refresh</button></div>
 <div class="bill-filters"></div><div class="bill-results"></div><div role="status"></div>
 <details><summary>How billing works</summary><p>USD amounts cover settled calls. Calls include pending requests and write-offs. Debits are customer charges. Estimated margin deducts Tinfoil receipt costs, unverified against invoices. Missing costs make affected totals unavailable. Waived calls still incur costs.</p><p>Off 2× counts paid calls differing from twice receipt cost. Variance is paid debits minus twice paid cost. Mismatches compare ledger and call charges. Times use completion or creation in UTC. Daily bars show reported days.</p></details></div>
 <details class="bill-customers"><summary>Customer summary · All time</summary><div></div></details>`;
  const legacy = root.querySelector<HTMLDetailsElement>(".bill-customers")!;
  legacy.addEventListener(
    "toggle",
    () => customers(legacy.querySelector("div")!),
    { once: true },
  );
  const ui = root.querySelector<HTMLElement>(".billing")!;
  const [days, status] = Array.from(ui.querySelectorAll("select"));
  const results = ui.querySelector<HTMLElement>(".bill-results")!;
  const message = ui.querySelector<HTMLElement>("[role=status]")!;
  const filters = new Map<string, string>();
  let sort: Column = "cost",
    dir = -1,
    revision = 0;
  let metric: Column = "cost";
  let models: Model[] = [],
    requests: Spend[] = [],
    cursor: string | null = null;

  function drawModels() {
    const visible = keys.filter((k) => k !== metric);
    visible.splice(2, 0, metric);
    const sorted = [...models].sort((a, b) => compare(a, b, sort, dir));
    ui.querySelector(".bill-models")!.innerHTML =
      `<thead><tr>${visible.map((k) => `<th aria-sort="${sort === k ? (dir === 1 ? "ascending" : "descending") : "none"}"><button data-sort="${k}">${columns[k]}${sort === k ? (dir === 1 ? " ↑" : " ↓") : ""}</button></th>`).join("")}</tr></thead>
 <tbody>${sorted.map((m) => `<tr>${visible.map((k) => `<td>${k === "model" ? `<button data-model="${models.indexOf(m)}">${esc(m.model)}</button>` : money.has(k) ? (unsettled(m) ? "—" : usd(String(m[k]))) : count(m[k] as number | null)}</td>`).join("")}</tr>`).join("")}</tbody>`;
  }

  function draw(r: Report) {
    const t = r.total;
    models = r.models;
    results.innerHTML = `<div class="bill-metrics">${(["calls", "cost", "retail", "margin"] as const).map((k) => `<div>${columns[k]}<strong>${k === "calls" ? count(t.calls) : unsettled(t) ? "—" : usd(t[k])}</strong></div>`).join("")}</div>
 <div class="bill-caption">Paid ${count(t.paid_calls)} · Waived ${count(t.waived_calls)} · Missing costs ${count(t.missing)}</div>
 ${unsettled(t) ? "No settled spend" : chart(r.daily.filter((d) => !unsettled(d)))}
 <h3>Models <small>Tap to filter</small><select aria-label="Model metric">${keys
   .slice(2)
   .map(
     (k) =>
       `<option value="${k}" ${k === metric ? "selected" : ""}>${columns[k]}</option>`,
   )
   .join("")}</select></h3>
 ${models.length ? '<div class="bill-scroll"><table class="bill-models" aria-label="Models"></table></div>' : "No matching calls"}
 <details><summary>Tokens &amp; reconciliation</summary><div class="bill-detail">${keys
   .slice(5)
   .map(
     (k) =>
       `<span>${columns[k]} · ${money.has(k) ? (unsettled(t) ? "—" : usd(String(t[k as keyof typeof t]))) : count(t[k as keyof typeof t] as number | null)}</span>`,
   )
   .join("")}</div></details>
 <h3>Requests <small>Newest first · USD</small></h3>
 <table class="bill-requests"><thead><tr><th>Model / time</th><th>Cost / status</th><th>Debits</th><th>Est. margin</th><th>Input</th><th>Output</th></tr></thead><tbody></tbody></table>
 <button data-more>Older requests</button>`;
    if (models.length) drawModels();
    const bars = ui.querySelector(".bill-bars");
    if (bars) bars.scrollLeft = bars.scrollWidth;
  }

  async function load(more = false) {
    const ticket = ++revision;
    const q = new URLSearchParams({ analytics: "true", days: days.value });
    if (status.value) q.set("status", status.value);
    filters.forEach((v, k) => q.set(k, v));
    if (more && cursor) q.set("cursor", cursor);
    if (!more) {
      results.replaceChildren();
      requests = [];
      cursor = null;
      ui.querySelector(".bill-filters")!.innerHTML = [...filters]
        .map(
          ([k, v]) =>
            `<button data-clear="${k}">${k === "owner" ? "customer" : k} · ${esc(v)} ×</button>`,
        )
        .join("");
    } else ui.querySelector<HTMLButtonElement>("[data-more]")!.disabled = true;
    message.textContent = "Loading…";
    try {
      const r = await api("/api/admin/ai/usage?" + q);
      if (ticket !== revision) return;
      if (!more) draw(r);
      const body = ui.querySelector(".bill-requests tbody")!;
      body.insertAdjacentHTML(
        "beforeend",
        r.requests.map((v, i) => requestRows(v, requests.length + i)).join(""),
      );
      requests.push(...r.requests);
      cursor = r.next_cursor;
      const btn = ui.querySelector<HTMLButtonElement>("[data-more]")!;
      btn.hidden = !cursor;
      btn.disabled = false;
      message.textContent = requests.length ? "" : "No requests";
    } catch {
      if (ticket !== revision) return;
      if (!more) results.replaceChildren();
      else ui.querySelector<HTMLButtonElement>("[data-more]")!.disabled = false;
      message.textContent =
        "Report unavailable. " +
        (more ? "Try older requests again." : "Try Refresh.");
    }
  }
  ui.onchange = (event) => {
    const target = event.target as HTMLSelectElement;
    if (target === days || target === status) return void load();
    metric = sort = target.value as Column;
    dir = -1;
    drawModels();
  };
  ui.onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    const d = b.dataset;
    if (b.parentElement?.classList.contains("bill-bars")) {
      ui.querySelector("output")!.textContent = b.title;
      return;
    }
    if (d.sort) {
      dir = sort === d.sort ? -dir : d.sort === "model" ? 1 : -1;
      sort = d.sort as Column;
      drawModels();
      ui.querySelector<HTMLButtonElement>(`[data-sort="${sort}"]`)!.focus({
        preventScroll: true,
      });
      return;
    }
    if (d.detail) {
      const row = b.closest("tr")!.nextElementSibling as HTMLElement;
      row.hidden = !row.hidden;
      b.setAttribute("aria-expanded", String(!row.hidden));
      return;
    }
    if (d.more !== undefined) return void load(true);
    if (d.clear) filters.delete(d.clear);
    if (d.model) filters.set("model", models[+d.model].model);
    for (const k of ["owner", "agent"] as const)
      if (d[k]) filters.set(k, requests[+d[k]!][k]!);
    if (d.model || d.owner || d.agent || d.clear)
      ui.scrollIntoView({ block: "start" });
    void load();
  };
  void load();
}
