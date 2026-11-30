const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
type Request = (path: string, init?: { method?: string; body?: unknown }, password?: string) => Promise<any>;
const usd = (value: unknown) => {
  if ((typeof value !== "string" && typeof value !== "number") || !/^-?\d+(?:\.\d+)?$/.test(String(value))) return "Unavailable";
  const [whole, fraction = ""] = String(value).split(".");
  return `USD ${esc(whole)}.${fraction.replace(/0+$/, "").padEnd(2, "0")}`;
};
const reasonLabel = (reason: string) => ({ storage_coverage_incomplete: "storage coverage is incomplete", storage_measurement_unavailable: "storage measurements are unavailable", agent_holds_unavailable: "agent holds are unavailable", reversal_debt: "a payment reversal needs resolution", storage_reserve_not_covered: "hosting protection needs more credit" }[reason] ?? "availability could not be established");
function units(value: unknown, scale: unknown) {
  try {
    if (typeof value !== "string" || typeof scale !== "string" || !/^\d+$/.test(scale)) return "Unavailable";
    const n = BigInt(value), d = BigInt(scale);
    if (d <= 0n) return "Unsupported units";
    const a = n < 0n ? -n : n;
    // Display-only decimal projection, identical to NStack unitsUsd; never spending arithmetic.
    return usd(`${n < 0n ? "-" : ""}${a / d}.${((a % d) * 1_000_000_000_000n / d).toString().padStart(12, "0")}`);
  } catch { return "Unavailable"; }
}
export function summaryHTML(s: any) {
  if (s.version !== 1 || s.currency !== "USD" || s.storage?.currency !== "USD" || !s.storage.balances) throw new Error("Unsupported shared credit projection.");
  const b = s.storage.balances;
  const amounts = [["Total shared credit", usd(s.balance_usd)], ["Purchased credit", usd(b.purchased_usd)], ["Promotional credit", units(b.promo_units, s.storage.units_per_usd)], ["Eligible purchased + promotional credit", usd(b.spendable_usd)], ["Protected hosting", usd(b.protected_storage_usd)], ["Agent holds", b.agent_holds?.registered ? units(b.agent_holds.units, s.storage.units_per_usd) : "Unavailable"], ["Available for agents", usd(b.agent_available_usd)], ["Reversal debt", usd(b.reversal_debt_usd)]];
  return `<p class="small muted">Shared NStack account · USD · as of ${esc(s.as_of)}</p><div class="stats">${amounts.map(([label, amount]) => `<div class="stat"><b>${amount}</b><span>${label}</span></div>`).join("")}</div>
<p>${b.protected_is_lower_bound ? "Hosting protection is a lower bound: coverage is incomplete. " : ""}${s.storage.admission?.agent_spend_allowed ? "Agent spending available." : `Agent spending restricted: ${esc(reasonLabel(s.storage.admission?.reason))}.`}</p>
<details><summary>Hosting coverage</summary><p>${s.storage.coverage?.complete ? "All required storage is measured." : "Some storage measurements are unavailable. Agent spending may be restricted."}</p><p>Hosting runway: ${esc(s.storage.runway?.state ?? "unavailable")}${s.storage.runway?.funded_until ? ` · funded until ${esc(s.storage.runway.funded_until)}` : ""}.</p>${(s.storage.workspaces ?? []).map((w: any) => `<p>Workspace <code>${esc(w.workspace_id)}</code> · ${w.activated ? "Active" : "Not activated"} · ${w.reserve_policy === "current_next_720h_v1" ? "Current + next service month (30-day periods)" : "Next 30 days"} · reserved ${units(w.reserved_units, s.storage.units_per_usd)}${w.intro_ends_at ? ` · introductory period ends ${esc(w.intro_ends_at)}` : ""}</p>`).join("")}</details>`;
}
async function history(root: HTMLElement, request: Request, path: string) {
  let cursor: string | null = null;
  root.innerHTML = `<h3>Transaction history</h3><div class="table-wrap"><table><thead><tr><th>Date</th><th>Transaction</th><th>Amount</th><th>Details</th></tr></thead><tbody data-entries></tbody></table></div><p data-error role="alert"></p><button class="btn btn-outline" data-more>Load history</button>`;
  const button = root.querySelector<HTMLButtonElement>("[data-more]")!;
  const load = async () => {
    button.disabled = true;
    root.querySelector("[data-error]")!.textContent = "";
    try {
      const page = await request(`${path}?limit=25${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`);
      if (page.version !== 1 || page.currency !== "USD" || !Array.isArray(page.entries) || page.has_more && (!page.next_cursor || page.next_cursor === cursor)) throw new Error("Unsupported history projection.");
      root.querySelector("[data-entries]")!.insertAdjacentHTML("beforeend", page.entries.length ? page.entries.map((e: any) => `<tr><td>${esc(e.created_at)}</td><td>${esc(e.kind)}</td><td>${usd(e.amount_usd)}</td><td>${esc(e.reason)}<details><summary>Transaction details</summary><p>Reference: ${esc(e.id)}</p><p>Workspace: ${esc(e.workspace_id ?? "Account")}</p><p>Recorded by: ${esc(e.actor_npub ?? "Service")}</p></details></td></tr>`).join("") : `<tr><td colspan="4">No transactions recorded.</td></tr>`);
      cursor = page.next_cursor;
      button.hidden = !page.has_more;
      button.textContent = "Load older transactions";
    } catch (e: any) { root.querySelector("[data-error]")!.textContent = e.message; button.textContent = "Retry history"; }
    finally { button.disabled = false; }
  };
  button.onclick = load;
  await load();
}

export function initCredits(root: HTMLElement, request: Request, needsPassword: () => boolean) {
  root.innerHTML = `<h2>Shared service credit</h2><p>Credit is shared with NStack hosting and Cloud agents. Top up independently of a course or workspace.</p><form id="credit-connect" class="form"><label data-unlock ${needsPassword() ? "" : "hidden"}>Unlock account key<input name="password" type="password" autocomplete="current-password"></label><p data-credit-error role="alert">${needsPassword() ? "Key locked. Unlock to open or link your shared account." : ""}</p><button class="btn btn-primary">Connect / refresh shared account</button></form><div data-summary></div><div data-topup></div><div data-history></div>`;
  const form = root.querySelector<HTMLFormElement>("form")!;
  let loading = false;
  const load = async (password?: string) => {
    if (loading) return;
    loading = true;
    const button = form.querySelector<HTMLButtonElement>("button")!;
    button.disabled = true;
    const error = root.querySelector("[data-credit-error]")!;
    error.textContent = "";
    root.querySelector("[data-summary]")!.innerHTML = "";
    root.querySelector("[data-topup]")!.innerHTML = "";
    root.querySelector("[data-history]")!.innerHTML = "";
    try {
      // A supported owner-signed open is idempotent and creates no workspace or credit.
      await request("/api/v4/onboarding/account", { method: "POST", body: {} }, password);
      const s = await request("/api/v4/onboarding/account/summary");
      const summary = root.querySelector<HTMLElement>("[data-summary]")!;
      summary.innerHTML = summaryHTML(s);
      reserveControls(summary, s, request, () => load());
      await Promise.all([history(root.querySelector("[data-history]")!, request, "/api/v4/onboarding/account/ledger"), topup(root.querySelector("[data-topup]")!, request)]);
    } catch (e: any) { error.textContent = e.message; }
    finally { form.reset(); button.disabled = false; loading = false; }
  };
  form.onsubmit = e => { e.preventDefault(); void load(String(new FormData(form).get("password") ?? "")); };
  if (!needsPassword()) void load();
  // A legitimate profile/agent unlock can also link the shared account.
  document.addEventListener("account-key-unlocked", () => { if (!loading) void load(); });
}

function reserveControls(root: HTMLElement, summary: any, request: Request, refresh: () => Promise<void>) {
  for (const w of summary.storage.workspaces ?? []) {
    if (!w.activated || w.reserve_policy === "current_next_720h_v1") continue;
    const panel = document.createElement("div");
    panel.innerHTML = `<p>Workspace <code>${esc(w.workspace_id)}</code>: protect the current + next service month (30-day periods). Your hourly storage rate and introductory period still apply.</p><button class="btn btn-outline">Protect current + next service month</button><p role="status"></p>`;
    root.append(panel);
    const key = crypto.randomUUID();
    const button = panel.querySelector<HTMLButtonElement>("button")!;
    button.onclick = async () => {
      button.disabled = true;
      try {
        await request(`/api/v4/hosting-billing/workspaces/${encodeURIComponent(w.workspace_id)}/reserve-policy`, { method: "POST", body: { policy: "current_next_720h_v1", idempotency_key: key } });
        await refresh();
      } catch (e: any) { panel.querySelector("[role=status]")!.textContent = e.message; button.disabled = false; }
    };
  }
}

async function topup(root: HTMLElement, request: Request) {
  try {
    const c = await request("/api/v4/onboarding/config");
    const returnUrl = new URL("/account", location.origin).href;
    const ready = c.onboarding_enabled && c.card?.available && c.card.mode === "test" && c.card.return_urls?.includes(returnUrl);
    root.innerHTML = `<h3>Top up shared USD credit</h3><p>${ready ? "Card checkout is in test mode. No live funding is offered." : "Card top-up unavailable: provider or approved return URL is not configured."}</p><form class="form"><label>Amount in USD<input name="amount" type="number" min="21" max="10000" step="0.01" value="21" required></label><button class="btn btn-primary" ${ready ? "" : "disabled"}>${ready ? "Continue to test checkout" : "Top-up unavailable"}</button><p data-error role="alert"></p></form><div data-pending></div>`;
    const form = root.querySelector<HTMLFormElement>("form")!;
    let attempt: { amount: number; key: string } | null = null;
    form.onsubmit = async e => {
      e.preventDefault();
      const button = form.querySelector<HTMLButtonElement>("button")!;
      button.disabled = true;
      try {
        if (!ready) throw new Error("Top-up unavailable.");
        const raw = String(new FormData(form).get("amount"));
        const cents = Math.round(Number(raw) * 100);
        if (!/^\d+(?:\.\d{1,2})?$/.test(raw) || !Number.isSafeInteger(cents) || cents < 2100 || cents > 1000000) throw new Error("Enter USD 21.00–10,000.00.");
        if (attempt && attempt.amount !== cents) throw new Error("An earlier checkout may be pending. Refresh and review pending top-ups before changing the amount.");
        attempt ??= { amount: cents, key: crypto.randomUUID() };
        const result = await request("/api/v4/onboarding/topups/checkout", { method: "POST", body: { amount_cents: cents, return_url: returnUrl, idempotency_key: attempt.key } });
        const url = new URL(result.checkout_url);
        if (url.protocol !== "https:" || url.hostname !== "checkout.stripe.com" || result.mode !== "test") throw new Error("Unsupported checkout destination.");
        location.assign(url.href);
      } catch (e: any) { form.querySelector("[data-error]")!.textContent = e.message; }
      finally { button.disabled = !ready; }
    };
    try {
      const p = await request("/api/v4/onboarding/topups");
      root.querySelector("[data-pending]")!.innerHTML = `<h4>Recent top-ups</h4>${(p.credited ?? []).map((x: any) => `<p>${usd(x.amount_usd)} · credited ${esc(x.settled_at)} · ${esc(x.method)}</p>`).join("")}${(p.pending_checkout ?? []).map((x: any) => `<p>${usd((x.amount_cents / 100).toFixed(2))} · card payment awaiting confirmation</p>`).join("")}${(p.pending_lightning ?? []).map((x: any) => `<p>${usd((x.amount_cents / 100).toFixed(2))} · Lightning ${esc(x.state)} · expires ${esc(x.expires_at)}</p>`).join("")}${!(p.credited?.length || p.pending_checkout?.length || p.pending_lightning?.length) ? "<p>No recent top-ups.</p>" : ""}${p.pending_checkout_complete === false ? "<p>More pending card payments exist. Refresh after payment confirmation.</p>" : ""}`;
    } catch (e: any) { root.querySelector("[data-pending]")!.textContent = `Top-up status unavailable: ${e.message}`; }
  } catch (e: any) { root.textContent = `Top-up unavailable: ${e.message}`; }
}

export async function adminCredits(root: HTMLElement, request: Request, roster: (path: string) => Promise<any>) {
  root.innerHTML = `<h2>All website users · shared USD credit</h2><p>Balances and transaction history come from NStack. Accounts are matched to website users by their Nostr identity.</p><button class="btn btn-outline" data-refresh>Refresh balances</button> <button class="btn btn-outline" data-initialize disabled>Initialize missing credit accounts</button><p data-init-status role="status"></p><p data-error role="alert"></p><div data-users></div><button class="btn btn-outline" data-users-more hidden>More website users</button><div data-detail></div>`;
  const error = root.querySelector("[data-error]")!;
  const button = root.querySelector<HTMLButtonElement>("[data-refresh]")!;
  const more = root.querySelector<HTMLButtonElement>("[data-users-more]")!;
  const initialize = root.querySelector<HTMLButtonElement>("[data-initialize]")!;
  let initialization: { owners: string[]; key: string }[] | null = null;
  let cursor: string | null = null;
  let accounts = new Map<string, any>();
  let users: any[] = [];
  let authoritative = false;
  const render = () => {
    root.querySelector("[data-users]")!.innerHTML = `<div class="table-wrap"><table><thead><tr><th>Website user</th><th>Exact npub</th><th>Shared balance</th><th>Purchased</th><th>Promotional</th><th></th></tr></thead><tbody>${users.map((u, i) => { const a = accounts.get(u.npub); return `<tr><td>${esc(u.display_name || u.username || u.id)}</td><td style="overflow-wrap:anywhere">${esc(u.npub)}</td><td>${a ? usd(a.balance_usd) : authoritative ? "No credit account found at last refresh" : "Balance unavailable"}</td><td>${a ? usd(a.purchased_usd) : "—"}</td><td>${a ? usd(a.promo_usd) : "—"}</td><td>${a ? `<button class="btn btn-outline" data-account="${i}">Account details / history</button>` : ""}</td></tr>`; }).join("")}</tbody></table></div>`;
    root.querySelectorAll<HTMLButtonElement>("[data-account]").forEach(b => b.onclick = async () => {
      b.disabled = true;
      const detail = root.querySelector<HTMLElement>("[data-detail]")!;
      detail.textContent = "Loading account…";
      try {
        const a = accounts.get(users[Number(b.dataset.account)].npub);
        const s = await request(`/api/v4/admin/hosting-accounts/${encodeURIComponent(a.account_id)}`);
        if (s.owner_npub !== a.owner_npub) throw new Error("Shared account owner mismatch.");
        detail.innerHTML = `<h3>Account ${esc(s.owner_npub)}</h3>${summaryHTML(s)}<div data-account-history></div>`;
        await history(detail.querySelector("[data-account-history]")!, request, `/api/v4/admin/hosting-accounts/${encodeURIComponent(a.account_id)}/ledger`);
      } catch (e: any) { detail.textContent = `Account details unavailable: ${e.message}`; }
      finally { b.disabled = false; }
    });
  };
  const loadUsers = async () => {
    const p = await roster(`/api/admin/users${cursor ? `?after=${encodeURIComponent(cursor)}` : ""}`);
    if (p.has_more && (!p.next_cursor || p.next_cursor === cursor)) throw new Error("Invalid website user cursor.");
    users.push(...p.users); cursor = p.next_cursor; more.hidden = !p.has_more; render();
  };
  more.onclick = async () => { more.disabled = true; try { await loadUsers(); } catch (e: any) { error.textContent = e.message; } finally { more.disabled = false; } };
  button.onclick = async () => {
    button.disabled = true; initialize.disabled = true; error.textContent = ""; accounts = new Map(); authoritative = false; root.querySelector("[data-detail]")!.innerHTML = ""; render();
    try {
      let offset = 0;
      for (;;) {
        const p = await request(`/api/v4/admin/hosting-accounts?limit=100&offset=${offset}`);
        if (p.version !== 1 || !Array.isArray(p.accounts) || p.offset !== offset || p.has_more && !p.accounts.length) throw new Error("Unsupported admin account projection.");
        for (const a of p.accounts) accounts.set(a.owner_npub, a);
        if (!p.has_more) break;
        offset += p.accounts.length;
        if (offset > 100000) throw new Error("Shared account listing exceeds supported pagination.");
      }
      authoritative = true;
    } catch (e: any) { accounts.clear(); error.textContent = `Balances unavailable: ${e.message}`; }
    finally { render(); button.disabled = false; initialize.disabled = !authoritative; }
  };
  initialize.onclick = async () => {
    initialize.disabled = true; button.disabled = true; more.disabled = true;
    const status = root.querySelector("[data-init-status]")!;
    status.textContent = "Opening missing shared credit accounts…";
    try {
      if (!authoritative && !initialization) throw new Error("Refresh authoritative balances before initializing accounts.");
      if (!initialization) {
        const all: any[] = []; let after: string | null = null;
        for (;;) {
          const p = await roster(`/api/admin/users${after ? `?after=${encodeURIComponent(after)}` : ""}`);
          all.push(...p.users);
          if (!p.has_more) break;
          if (!p.next_cursor || p.next_cursor === after) throw new Error("Invalid website user cursor.");
          after = p.next_cursor;
        }
        const missing = [...new Set<string>(all.filter(u => !accounts.has(u.npub)).map(u => u.npub))];
        initialization = [];
        for (let i = 0; i < missing.length; i += 50) initialization.push({ owners: missing.slice(i, i + 50), key: crypto.randomUUID() });
      }
      let count = 0;
      for (const batch of initialization) {
        const result = await request("/api/v4/admin/hosting-accounts/ensure", { method: "POST", body: { owner_npubs: batch.owners, idempotency_key: batch.key } });
        if (result.version !== 1 || !Array.isArray(result.accounts) || result.accounts.length !== batch.owners.length || result.accounts.some((a: any) => !batch.owners.includes(a.owner_npub) || a.currency !== "USD" || !a.account_id)) throw new Error("Unsupported account initialization response. Retry to verify the same request.");
        count += result.accounts.length;
      }
      initialization = null;
      status.textContent = count ? `${count} missing website credit accounts opened or linked. Refreshing balances…` : "All website users already have shared credit accounts at this refresh.";
      await button.onclick!(new PointerEvent("click"));
    } catch (e: any) { status.textContent = `Account initialization unavailable: ${e.message}. Retry uses the same request.`; }
    finally { initialize.disabled = !authoritative && !initialization; button.disabled = false; more.disabled = false; }
  };
  try { await loadUsers(); await button.onclick(new PointerEvent("click")); } catch (e: any) { error.textContent = e.message; }
}
