const escapeText = (value: unknown) => String(value ?? "Unavailable").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const unit = 1_000_000_000_000n;
function usd(value: string | null) {
  if (value == null) return "Unavailable";
  const raw = BigInt(value);
  const amount = raw < 0n ? -raw : raw;
  const fraction = (amount % unit).toString().padStart(12, "0").replace(/0+$/, "").padEnd(2, "0");
  return (raw < 0n ? "−" : "") + "$" + amount / unit + "." + fraction;
}

type Point = { key: string; spend: string; tokens: number | null };
type Entry = { at: string; kind: string; delta: string; agent: string | null; model: string | null; tokens: number | null };
type Customer = { owner: string; kind: string; retail: string; wholesale: string | null; margin: string | null; missing: number; pending: number; written_off: number; mismatches: number };

function chart(title: string, points: Point[]) {
  const max = points.reduce((n, p) => BigInt(p.spend) > n ? BigInt(p.spend) : n, 1n);
  return `<section><h3>${title}</h3><div class="usage-scroll">${points.map(p =>
    `<div class="usage-point"><span>${escapeText(p.key)}</span>
      <meter aria-label="Relative spend" max="10000" value="${BigInt(p.spend) * 10000n / max}"></meter>
      <span>${usd(p.spend)}<small>Tokens · ${escapeText(p.tokens)}</small></span></div>`).join("") || "No settled calls"}</div></section>`;
}

function summary(r: any) {
  const fields = ["available", "held", "monthly", "purchased", "trial", "adopted", "debt"];
  return `<p class="muted">Managed calls · USD · UTC · All time. Charts show periods with settled calls.</p>
    <div class="stats">${fields.map(k => `<div class="stat"><b>${k === "available" && r.unlimited === true ? "Unlimited" : usd(r[k])}</b><span>${k}</span></div>`).join("")}</div>
    <div class="usage-charts">${chart("Daily spend", [...r.daily].reverse())}${chart("Monthly spend", [...r.monthly_spend].reverse())}
    ${chart("By agent", r.agents)}${chart("By model", r.models)}</div><h3>Charges and adjustments</h3>`;
}

function history(rows: Entry[]) {
  return rows.map(e => `<div class="usage-line"><div><strong>${escapeText(e.kind.replaceAll("_"," "))}</strong>
    · ${escapeText(e.at.replace("T"," ").replace(/\.\d+Z$/, "Z"))}
    ${e.kind === "charge" ? `<small>${escapeText(e.agent)} · ${escapeText(e.model)} · Tokens · ${escapeText(e.tokens)}</small>` : ""}</div>
    <b>${usd(e.delta)}</b></div>`).join("") || "No entries";
}

function operatorRow(c: Customer) {
  return `<section class="usage-customer"><strong>${c.owner ? escapeText(c.kind + " · " + c.owner) : "All accounts"}</strong>
    <div class="usage-line"><span>Retail · ${usd(c.retail)}</span><span>Est. wholesale · ${usd(c.wholesale)}</span>
    <span>Est. margin · ${usd(c.margin)}</span></div>
    <small>Pending · ${escapeText(c.pending)}  /  Charge mismatches · ${escapeText(c.mismatches)}  /
    Missing costs · ${escapeText(c.missing)}  /  Written off · ${escapeText(c.written_off)}</small></section>`;
}

export function initUsage(root: HTMLElement, api: (path: string) => Promise<any>, operator = false) {
  const endpoint = operator ? "/api/admin/ai/usage" : "/api/ai/usage";
  root.classList.add("usage");
  root.innerHTML = '<h2>AI Usage &amp; Billing</h2><div class="usage-body"></div><button type="button" class="btn btn-outline">Loading…</button>';
  const body = root.querySelector<HTMLElement>(".usage-body")!;
  const button = root.querySelector("button")!;
  let before: string | null = null;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const r = await api(endpoint + (before ? "?before=" + encodeURIComponent(before) : ""));
      if (!operator && (r.owner?.kind !== "person" || !r.owner.npub ||
          r.owner.npub !== root.closest<HTMLElement>("#account-root")?.dataset.npub)) {
        body.textContent = "Account changed. Reload this page to view usage.";
        button.hidden = true;
        return;
      }
      const intro = before ? "" : operator
        ? `<p>All-time settled spend in USD. Tinfoil cost signals are estimates. Missing signals make wholesale and margin unavailable. Pending calls and write-offs are excluded.</p>${operatorRow(r.total)}`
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
