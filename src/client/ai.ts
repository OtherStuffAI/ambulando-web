import { usd } from "./usage.ts";
// Managed AI credit (Ambulando ledger) and Cloud setup status. Balances come from the single AI ledger via the
// website server; purchases are hosted Stripe Checkout and only count after server-side verification.
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
type Api = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;

const ADMISSION = { ok: "Managed agents can start new requests.", insufficient_credit: "Insufficient credit for managed requests. Top up to continue.", debt: "A previous request used more than your balance. Top up to continue." } as Record<string, string>;

export function initAiCredit(root: HTMLElement, api: Api) {
  const load = async () => {
    try {
      const v = await api("/api/ai/account");
      if (!v.available) { root.innerHTML = `<h2>Managed AI credit</h2><p class="muted">Online top-ups are unavailable. Bring-your-own OpenRouter keys and installed agent CLIs need no Ambulando credit.</p>`; return; }
      const p = v.projection;
      const testMode = v.mode === "test";
      const options: number[] = p.unlimited === true ? [] : p.topup_options_usd_cents ?? [2500, 5000];
      const sub = (v.subscriptions ?? []).find((x: any) => ["active", "trialing", "past_due"].includes(x.status));
      root.innerHTML = `<h2>Managed AI credit</h2>
<p class="muted small">Ambulando ledger · customer prices · as of ${esc(p.as_of)}${testMode ? " · <strong>Test payments</strong>" : ""}</p>
<div class="stats"><div class="stat"><b>${p.unlimited === true ? "Unlimited" : usd(p.available.pico_usd, "USD ")}</b><span>Available</span></div>
<div class="stat"><b>${usd(p.monthly_included.pico_usd, "USD ")}</b><span>Monthly included${p.monthly_included.expires_at ? ` · expires ${esc(new Date(p.monthly_included.expires_at).toLocaleDateString())}` : ""}</span></div>
<div class="stat"><b>${usd(p.purchased.pico_usd, "USD ")}</b><span>Purchased (carries forward)</span></div>
<div class="stat"><b>${usd(p.held.pico_usd, "USD ")}</b><span>Held for ${esc(p.held.open_calls)} in-flight request${p.held.open_calls === 1 ? "" : "s"}</span></div>
${p.debt.pico_usd !== "0" ? `<div class="stat"><b>${usd(p.debt.pico_usd, "USD ")}</b><span>Owed</span></div>` : ""}</div>
<p>${esc(ADMISSION[p.admission.state] ?? "")}</p>
<div class="cos-actions">${options.map((c) => `<button class="btn btn-outline" type="button" data-topup="${c}">Top up USD ${c / 100}</button>`).join("")}
${sub ? `<span class="pill">Cloud plan ${esc(sub.status)}</span>` : `<button class="btn btn-primary" type="button" data-cloud>Start Cloud · USD 50/month</button>`}</div>
<p class="muted small">Cloud includes one hosted workspace, 5 GB storage and USD 50 managed AI credit each paid month; monthly credit expires at the end of its billing period. Top-ups never expire.</p>
<p class="form-error" role="alert" hidden></p>
${(v.topups ?? []).length ? `<details><summary>Recent top-ups</summary>${v.topups.map((t: any) => `<p>USD ${t.amountCents / 100} · ${esc(t.state)} · ${esc(new Date(t.createdAt).toLocaleString())}</p>`).join("")}</details>` : ""}`;
      const err = root.querySelector<HTMLElement>(".form-error")!;
      const go = async (fn: () => Promise<any>) => {
        err.hidden = true;
        try { const r = await fn(); if (r.checkoutUrl) location.href = r.checkoutUrl; } catch (e: any) { err.textContent = e.message; err.hidden = false; }
      };
      root.querySelectorAll<HTMLButtonElement>("[data-topup]").forEach((b) => b.onclick = () => go(() => api("/api/ai/topups", { method: "POST", body: { amountCents: Number(b.dataset.topup) } })));
      root.querySelector<HTMLButtonElement>("[data-cloud]")?.addEventListener("click", () => go(() => api("/api/cloud/setup", { method: "POST", body: { returnTo: "web" } })));
    } catch (e: any) { root.innerHTML = `<h2>Managed AI credit</h2><p class="form-error">${esc(e.message)}</p>`; }
  };
  void load();
  // Returning from a top-up checkout: confirm with the server (verified payment), then refresh balances.
  const q = new URLSearchParams(location.search);
  const topup = q.get("topup");
  if (topup && !q.get("cancelled")) void api(`/api/ai/topups/${encodeURIComponent(topup)}`).then(load).catch(() => {});
}

const STEP_LABEL: Record<string, string> = { checkout_open: "Waiting for payment confirmation…", created: "Checkout not completed.", paid_pending: "Payment verified. Finishing setup…", credit_ready_workspace_blocked: "Payment verified and managed AI credit added. Hosted workspace provisioning is not available yet; we will finish it as soon as it is.", ready: "Your Cloud plan is ready." };

export function initSetup(root: HTMLElement, api: Api) {
  const id = root.dataset.attempt!, toApp = root.dataset.return === "app";
  const status = root.querySelector<HTMLElement>("#setup-status")!, actions = root.querySelector<HTMLElement>("#setup-actions")!, err = root.querySelector<HTMLElement>(".form-error")!;
  let tries = 0;
  const poll = async () => {
    try {
      const v = await api(`/api/cloud/setup/${encodeURIComponent(id)}`);
      status.textContent = STEP_LABEL[v.state] ?? v.state;
      const mark = (step: string, done: boolean, blocked = false) => root.querySelector(`[data-step=${step}]`)?.setAttribute("data-state", done ? "done" : blocked ? "blocked" : "pending");
      mark("payment", !["created", "checkout_open"].includes(v.state));
      mark("ai", v.ai.state === "done");
      mark("workspace", v.workspace.state === "done", v.workspace.state === "blocked");
      const settled = v.state === "ready" || v.state === "credit_ready_workspace_blocked";
      if (settled) {
        actions.innerHTML = toApp ? `<button class="btn btn-primary" type="button" data-return-app>Return to the Ambulando app</button>` : `<a class="btn btn-primary" href="/account">Go to your account</a>`;
        actions.querySelector<HTMLButtonElement>("[data-return-app]")?.addEventListener("click", async () => {
          try { location.href = (await api(`/api/cloud/setup/${encodeURIComponent(id)}/return`, { method: "POST", body: {} })).url; }
          catch (e: any) { err.textContent = e.message; err.hidden = false; }
        });
        return;
      }
      if (v.operations?.some((o: any) => o.state === "failed")) actions.innerHTML = `<button class="btn btn-outline" type="button" data-retry>Retry setup</button>`;
      actions.querySelector<HTMLButtonElement>("[data-retry]")?.addEventListener("click", () => api("/api/ai/retry", { method: "POST", body: {} }).then(poll));
      if (tries++ < 60) setTimeout(poll, Math.min(2000 + tries * 500, 10000));
    } catch (e: any) { err.textContent = e.message; err.hidden = false; }
  };
  void poll();
}
