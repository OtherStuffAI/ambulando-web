import { escapeText, standardPrice, usd } from "./money.ts";
import { dashboard } from "./dashboard.ts";
export { usd } from "./money.ts";

type Point = { key: string; spend: string; tokens: number | null };
type Entry = { standard_price?: string | null; at: string; kind: string; delta: string; agent: string | null; model: string | null; tokens: number | null };
type Customer = { owner: string; kind: string; retail: string; wholesale: string | null; margin: string | null; missing: number; pending: number; written_off: number; mismatches: number;
  paid_calls?: number; waived_calls?: number; paid_retail?: string; waived_metered?: string | null;
  paid_cost?: string | null; waived_cost?: string | null; paid_missing?: number; waived_missing?: number;
  paid_2x_variance?: string | null; paid_off_ratio?: number | null;
};

function chart(title: string, points: Point[]) {
  const max = points.reduce((n, p) => BigInt(p.spend) > n ? BigInt(p.spend) : n, 1n);
  return `<section><h3>${title}</h3><div class="usage-scroll">${points.map(p =>
    `<div class="usage-point"><span>${escapeText(p.key)}</span>
      <meter aria-label="Relative spend" max="10000" value="${BigInt(p.spend) * 10000n / max}"></meter>
      <span>${usd(p.spend)}<small>Tokens · ${escapeText(p.tokens)}</small></span></div>`).join("") || "No settled calls"}</div></section>`;
}

function summary(r: any) {
  const fields = ["available", "held", "monthly", "purchased", "trial", "adopted", "debt"];
  return `<p class="muted">Managed calls · USD · UTC · All time. Charts show settled debits. Historical calls with no charge count toward tokens. Standard prices are for comparison only.</p>
    <div class="stats">${fields.map(k => `<div class="stat"><b>${usd(r[k])}</b><span>${k}</span></div>`).join("")}</div>
    <div class="usage-charts">${chart("Daily spend", [...r.daily].reverse())}${chart("Monthly spend", [...r.monthly_spend].reverse())}
    ${chart("By agent", r.agents)}${chart("By model", r.models)}</div><h3>Charges and adjustments</h3>`;
}

function history(rows: Entry[]) {
  return rows.map(e => `<div class="usage-line"><div><strong>${e.kind === "charge" && e.delta === "0" ? "Historical · No charge" : escapeText(e.kind.replaceAll("_"," "))}</strong>
    · ${escapeText(e.at.replace("T"," ").replace(/\.\d+Z$/, "Z"))}
    ${e.kind === "charge" ? `<small>${escapeText(e.agent)} · ${escapeText(e.model)} · Tokens · ${escapeText(e.tokens)}</small>` : ""}</div>
    ${e.kind === "charge" && /^-?\d+$/.test(e.delta) && BigInt(e.delta) <= 0n
      ? `<div>Standard price · ${usd(e.delta === "0" ? e.standard_price : e.delta.slice(1))}<br>Actual debit · ${usd(String(-BigInt(e.delta)))}<small>Balance change · ${usd(e.delta)}</small></div>`
      : `<b>${usd(e.delta)}</b>`}</div>`).join("") || "No entries";
}

function operatorRow(c: Customer) {
  const benchmark = c.paid_cost == null ? null : (BigInt(c.paid_cost) * 2n).toString();
  const breakdown = c.paid_calls == null || c.waived_calls == null
    ? "<p>Paid and historical breakdown and 2× comparison unavailable on this report version.</p>"
    : `<div class="usage-line"><span>Paid calls · ${escapeText(c.paid_calls)}</span>
       <span>Debits · ${usd(c.paid_retail)}</span><span>Receipt cost · ${usd(c.paid_cost)}</span>
       <span>Missing costs · ${escapeText(c.paid_missing)}</span></div>
       <div class="usage-line"><span>2× paid receipt cost · ${usd(benchmark)}</span>
       <span>Paid debits minus 2× cost · ${usd(c.paid_2x_variance)}</span>
       <span>Paid calls differing from 2× · ${escapeText(c.paid_off_ratio)}</span></div>
       <div class="usage-line"><span>Historical no-charge calls · ${escapeText(c.waived_calls)}</span>
       <span>Standard price · ${usd(standardPrice(c.waived_cost))}</span><span>Receipt cost · ${usd(c.waived_cost)}</span>
       <span>Missing costs · ${escapeText(c.waived_missing)}</span></div>`;
  return `<section class="usage-customer"><strong>${c.owner ? escapeText(c.kind + " · " + c.owner) : "All accounts"}</strong>
    <div class="usage-line"><span>Customer debits · ${usd(c.retail)}</span><span>Tinfoil receipt cost · ${usd(c.wholesale)}</span>
    <span>Est. margin · ${usd(c.margin)}</span></div>
    ${breakdown}
    <small>Pending · ${escapeText(c.pending)}  /  Charge mismatches · ${escapeText(c.mismatches)}  /
    Missing costs · ${escapeText(c.missing)}  /  Written off · ${escapeText(c.written_off)}</small></section>`;
}

export function initUsage(root: HTMLElement, api: (path: string) => Promise<any>, operator = false) {
  if (operator) return dashboard(root, api, target => legacyReport(target, api, true));
  legacyReport(root, api, false);
}

function legacyReport(root: HTMLElement, api: (path: string) => Promise<any>, operator: boolean) {
  const endpoint = operator ? "/api/admin/ai/usage" : "/api/ai/usage";
  root.classList.add("usage");
  root.innerHTML = (operator ? "" : "<h2>AI Usage &amp; Billing</h2>") + '<div class="usage-body"></div><button type="button" class="btn btn-outline">Loading…</button>';
  const body = root.querySelector<HTMLElement>(".usage-body")!;
  const button = root.querySelector("button")!;
  let before: string | null = null;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const r = await api(endpoint + (before ? "?before=" + encodeURIComponent(before) : ""));
      if (!operator && (r.owner?.kind !== "person" || !r.owner.npub ||
          r.owner.npub !== root.closest<HTMLElement>("#account-root, #personal-credit")?.dataset.npub)) {
        body.textContent = "Account changed. Reload this page to view usage.";
        button.hidden = true;
        return;
      }
      const intro = before ? "" : operator
        ? `<p>All-time settled calls in USD. Estimated margin subtracts recorded Tinfoil receipt costs (cost_usd) from customer debits. These costs have not been verified against invoices. Pending calls and write-offs are excluded. Missing or unsupported costs hide affected totals.</p>
          <p>The 2× benchmark covers paid calls only. Tariffs vary. Historical no-charge calls still incur provider costs. Charge mismatches compare ledger debits with call records.</p>${operatorRow(r.total)}`
        : summary(r);
      const rows = operator ? r.customers.map(operatorRow).join("") : history(r.history);
      body.insertAdjacentHTML("beforeend", intro + rows);
      before = r.next_before;
      button.hidden = !before;
      button.textContent = operator ? "More customers" : "Older entries";
    } catch {
      button.textContent = "Report unavailable · Retry";
    } finally { button.disabled = false; }
  };
  button.click();
}
