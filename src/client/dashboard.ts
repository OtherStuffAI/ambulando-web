import type { Day, Model, Report, Spend } from "../analytics.ts";
import { escapeText as esc, usd, standardPrice, paidVariance } from "./money.ts";

const columns = {
  model: "Model",
  calls: "Calls",
  cost: "Cost",
  retail: "Debits",
  margin: "Est. margin",
  input: "Input",
  output: "Output",
  paid_calls: "Paid",
  waived_calls: "Historical",
  missing: "Missing",
  pending: "Pending",
  written_off: "Written off",
  mismatches: "Mismatches",
  paid_cost: "Paid cost",
  waived_cost: "Historical cost",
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

function totals(t: Report["total"]) {
  if (unsettled(t)) return "";
  return `<div class="bill-caption">Settled · Standard price ${usd(standardPrice(t.waived_cost, t.retail ?? ""))} · Actual debit ${usd(t.retail)}</div>`;
}

function requestRows(r: Spend, i: number) {
  const status = r.status === "waived" ? "Historical · No charge" : esc(r.status?.replace("_", " "));
  const standard = usd(r.status === "waived" ? standardPrice(r.cost) : r.status === "paid" ? r.retail : null);
  const dimension = (key: "model" | "agent" | "owner") => {
    const v = r[key];
    const label = v && v.length > 20 ? v.slice(0, 10) + "…" + v.slice(-6) : v;
    return v
      ? `<button data-filter="${key}" data-index="${i}" title="${esc(v).replaceAll('"', "&quot;")}">${esc(label)}</button>`
      : "Unavailable";
  };
  return `<tr><td><button data-detail="${i}" aria-expanded="false">${esc(r.at?.slice(0,10))} <span>${esc(r.at?.slice(11,19))}</span></button></td>
  <td>${dimension("model")}</td><td>${usd(r.cost)}</td><td>${dimension("agent")}</td><td>${dimension("owner")}</td>
  <td><span class="${r.status === "paid" ? "settled" : "exception"}">${status}</span></td>
  <td>${count(r.input)}</td><td>${count(r.output)}</td>
  <td>${standard}</td><td>${usd(r.retail)}</td><td>${usd(r.margin)}</td></tr>
 <tr hidden><td colspan="11"><div class="bill-detail">
 <span>Model · ${esc(r.model)}</span><span>Agent · ${esc(r.agent)}</span><span>Customer · ${esc(r.owner)}</span>
 <span>Provider cost · ${usd(r.cost)}</span><span>Status · ${status}</span>
 <span>Request · ${esc(r.id)}</span><span>${esc(r.at)}</span>
 <span>Standard price · ${standard}</span><span>Actual debit · ${usd(r.retail)}</span><span>Est. margin · ${usd(r.margin)}</span>
 ${variance(r)}
 <span>Input · ${count(r.input)}</span><span>Output · ${count(r.output)}</span>
 <span>Cached · ${count(r.cached)}</span><span>Tariff · ${esc(r.tariff)}</span>
 </div></td></tr>`;
}

export function dashboard(
  root: HTMLElement,
  api: (path: string) => Promise<Report>,
  customers: (el: HTMLElement) => void,
) {
  root.innerHTML = `<div class="billing">
 <div class="bill-tabs">${["Calls", "Models", "Daily", "Summary"].map((v) => `<button data-view="${v}" aria-pressed="${v === "Calls"}">${v}</button>`).join("")}</div>
 <form class="bill-controls"><input type="search" aria-label="Search calls" maxlength="128" placeholder="Request ID, model, agent or customer">
 <select aria-label="Rolling period"><option value="1">24 hours</option><option value="7">7 days</option><option selected value="30">30 days</option><option value="90">90 days</option><option value="0">All time</option></select>
 <select aria-label="Status"><option value="">All statuses</option><option value="paid">Paid</option><option value="waived">Historical · No charge</option><option value="pending">Pending</option><option value="written_off">Written off</option></select>
 <label>From <input type="date"></label><label>To <input type="date"></label>
 <button type="submit">Apply</button><button type="reset">Reset</button><button type="button" data-refresh>Refresh</button></form>
 <div class="bill-filters"></div><div class="bill-results"></div><div role="status"></div>
 <details><summary>How billing works</summary><p>USD amounts cover settled calls. Calls include pending requests and write-offs. Debits are customer charges. Estimated margin deducts Tinfoil receipt costs, unverified against invoices. Missing costs make affected totals unavailable. Standard price uses twice the receipt cost for historical no-charge calls and the recorded debit for paid calls. Only actual debits count toward margin.</p><p>Off 2× counts paid calls differing from twice receipt cost. Variance is paid debits minus twice paid cost. Mismatches compare ledger and call charges. Times use completion or creation in UTC. Daily bars show reported days.</p></details></div>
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

  let view = "Calls",
    order = "at",
    direction = "desc";
  const form = ui.querySelector("form")!;
  const [search, from, to] = Array.from(form.querySelectorAll("input"));
  let pages: string[] = [];
  let query = "";
  let report: Report | undefined;
  const headers = {
    at: "Time · UTC",
    model: "Model",
    cost: "Provider cost",
    agent: "Agent",
    owner: "Customer",
    status: "Status",
    input: "Input",
    output: "Output",
    standard: "Standard price",
    retail: "Actual debit",
    margin: "Est. margin",
  };

  function draw(r: Report) {
    message.textContent = "";
    requests = r.requests;
    cursor = r.next_cursor;
    if (view === "Calls") {
      const start = pages.length * 25;
      const heading = Object.entries(headers)
        .map(([k, label]) => {
          if (["model", "agent", "owner", "status", "standard"].includes(k))
            return `<th>${label}</th>`;
          const active = order === k;
          return `<th aria-sort="${active ? (direction === "asc" ? "ascending" : "descending") : "none"}"><button data-order="${k}">${label} ${active ? (direction === "asc" ? "↑" : "↓") : "↕"}</button></th>`;
        })
        .join("");
      results.innerHTML = `${totals(r.total)}<div class="bill-nav"><span>${requests.length ? start + 1 + "–" + (start + requests.length) + " of " + count(r.total.calls) + " calls" : "No matching calls"} · USD</span>
      <button data-default>Reset sort</button><button data-prev ${pages.length ? "" : "disabled"}>Previous</button><button data-next ${cursor ? "" : "disabled"}>Next</button></div>
      <div class="bill-scroll" tabindex="0"><table aria-label="Calls" class="calls"><thead><tr>${heading}</tr></thead><tbody>${requests.map(requestRows).join("")}</tbody></table></div>`;
      return;
    }
    if (view === "Daily") {
      const fields = keys.slice(1) as (keyof Day & Column)[];
      results.innerHTML = r.daily.length
        ? `<div class="bill-scroll" tabindex="0"><table aria-label="Daily"><thead><tr><th>Day · UTC</th>${fields.map((k) => `<th>${columns[k]}</th>`).join("")}</tr></thead>
      <tbody>${[...r.daily]
        .sort((a, b) => b.day.localeCompare(a.day))
        .map(
          (d) =>
            `<tr><td>${esc(d.day)}</td>${fields.map((k) => `<td>${money.has(k) ? (unsettled(d) ? "—" : usd(String(d[k]))) : count(d[k] as number | null)}</td>`).join("")}</tr>`,
        )
        .join("")}</tbody></table></div>`
        : "No matching calls";
      return;
    }
    const t = r.total;
    models = r.models;
    if (view === "Models") {
      results.innerHTML = ` <h3>Models <small>Tap to filter</small><select aria-label="Model metric">${keys
        .slice(2)
        .map(
          (k) =>
            `<option value="${k}" ${k === metric ? "selected" : ""}>${columns[k]}</option>`,
        )
        .join("")}</select></h3>
 ${models.length ? '<div class="bill-scroll" tabindex="0"><table class="bill-models" aria-label="Models"></table></div>' : "No matching calls"}
`;
      if (models.length) drawModels();
      return;
    }
    results.innerHTML = `<div class="bill-metrics">${(["calls", "cost", "retail", "margin"] as const).map((k) => `<div>${columns[k]}<strong>${k === "calls" ? count(t.calls) : unsettled(t) ? "—" : usd(t[k])}</strong></div>`).join("")}</div>
 <div class="bill-caption">Paid ${count(t.paid_calls)} · Historical ${count(t.waived_calls)} · Missing costs ${count(t.missing)}</div>${totals(t)}
 ${unsettled(t) ? "No settled spend" : chart(r.daily.filter((d) => !unsettled(d)))}
 <details><summary>Tokens &amp; reconciliation</summary><div class="bill-detail">${keys
   .slice(5)
   .map(
     (k) =>
       `<span>${columns[k]} · ${money.has(k) ? (unsettled(t) ? "—" : usd(String(t[k as keyof typeof t]))) : count(t[k as keyof typeof t] as number | null)}</span>`,
   )
   .join("")}</div></details>
`;
    const bars = ui.querySelector(".bill-bars");
    if (bars) bars.scrollLeft = bars.scrollWidth;
  }

  async function load(history: string[] = [], focus?: string) {
    if (!form.reportValidity()) return;
    const q = new URLSearchParams({
      analytics: "true",
      days: days.value,
      sort: order,
      dir: direction,
    });
    for (const [k, v] of Object.entries({
      status: status.value,
      q: search.value,
      from: from.value,
      to: to.value,
    }))
      if (v) q.set(k, v);
    filters.forEach((v, k) => q.set(k, v));
    if (query !== q.toString()) history = [];
    query = q.toString();
    if (history.length) q.set("cursor", history.at(-1)!);
    const ticket = ++revision;
    const left = focus?.startsWith("[data-order")
      ? results.querySelector(".bill-scroll")?.scrollLeft
      : 0;
    results.replaceChildren();
    report = undefined;
    ui.querySelector(".bill-filters")!.innerHTML = [...filters]
      .map(
        ([k, v]) =>
          `<button data-clear="${k}">${k === "owner" ? "customer" : k} · ${esc(v)} ×</button>`,
      )
      .join("");
    message.textContent = "Loading…";
    try {
      const r = await api("/api/admin/ai/usage?" + q);
      if (ticket !== revision) return;
      pages = history;
      report = r;
      draw(r);
      if (focus) {
        const scroll = results.querySelector(".bill-scroll");
        if (scroll) scroll.scrollLeft = left ?? 0;
        results
          .querySelector<HTMLElement>(focus)
          ?.focus({ preventScroll: true });
      }
    } catch {
      if (ticket !== revision) return;
      message.textContent = "Report unavailable. Try Refresh.";
    }
  }
  function select(name: string) {
    view = name;
    ui.querySelectorAll<HTMLElement>("[data-view]").forEach((el) =>
      el.setAttribute("aria-pressed", String(el.dataset.view === view)),
    );
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    void load();
  };
  form.onreset = (e) => {
    e.preventDefault();
    search.value = from.value = to.value = status.value = "";
    to.min = "";
    days.value = "30";
    filters.clear();
    order = "at";
    direction = "desc";
    void load();
  };
  form.oninput = (e) => {
    if (e.target === from || e.target === to) {
      days.value = "0";
      to.min = from.value;
    }
  };
  ui.onchange = (e) => {
    const target = e.target as HTMLSelectElement;
    if (target === days) {
      from.value = to.value = to.min = "";
      void load();
    } else if (target === status) void load();
    else if (target.matches("select[aria-label='Model metric']")) {
      metric = sort = target.value as Column;
      dir = -1;
      drawModels();
    }
  };
  ui.onclick = (e) => {
    const b = (e.target as Element).closest("button");
    if (!b || (b.form && b.type !== "button")) return;
    const d = b.dataset;
    if (d.view) {
      select(d.view);
      if (report) draw(report);
      return;
    }
    if (b.parentElement?.classList.contains("bill-bars")) {
      ui.querySelector("output")!.textContent = b.title;
      return;
    }
    if (d.sort) {
      dir = sort === d.sort ? -dir : d.sort === "model" ? 1 : -1;
      sort = d.sort as Column;
      drawModels();
      ui.querySelector<HTMLElement>(`[data-sort="${sort}"]`)!.focus({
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
    if (d.order) {
      direction = order === d.order && direction === "desc" ? "asc" : "desc";
      order = d.order;
      return void load([], `[data-order="${order}"]`);
    }
    if ("default" in d) {
      order = "at";
      direction = "desc";
    }
    if ("next" in d && cursor)
      return void load([...pages, cursor], "[data-prev]");
    if ("prev" in d) return void load(pages.slice(0, -1), "[data-next]");
    if (d.clear) filters.delete(d.clear);
    if (d.model) {
      filters.set("model", models[+d.model].model);
      select("Calls");
    }
    if (d.filter)
      filters.set(
        d.filter,
        requests[Number(d.index)][d.filter as "model" | "agent" | "owner"]!,
      );
    void load();
  };
  void load();
}
