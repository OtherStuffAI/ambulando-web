// Real Chrome: managed AI credit section, verified top-up, Cloud setup page and one-use return to the app.
// Isolated Stripe and AI-ledger doubles; no network, relays or paid accounts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "@playwright/test";
import { FakeLedger, setup, stripeKeys } from "./helpers.ts";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" }); });
afterAll(async () => { await browser?.close(); });

test("managed AI credit: separate from NStack hosting, verified top-up, Cloud setup with app return", async () => {
  const ledger = new FakeLedger();
  const s = await setup({ aiLedger: ledger });
  await s.admin.put("/api/admin/stripe", stripeKeys);
  await s.admin.post("/api/admin/cohorts", { title: "Free intro", slug: "free-intro", priceCents: 0, capacity: 20, status: "published" });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: s.app.fetch });
  const context = await browser.newContext();
  const passwordsOnWire: string[] = [];
  try {
    await context.route("https://checkout.stripe.test/**", async (route) => {
      const id = new URL(route.request().url()).pathname.slice(1);
      const cs = s.stripe.sessions.get(id)!;
      if (cs.mode === "subscription") s.stripe.paySubscription(id); else s.stripe.pay(id);
      const success = String(cs.params.successUrl).replace("{CHECKOUT_SESSION_ID}", id);
      await route.fulfill({ status: 302, headers: { location: success } });
    });
    const page = await context.newPage();
    page.on("request", (r) => { if (r.postData()?.includes("local only horse")) passwordsOnWire.push(r.url()); });
    await page.goto(`${server.url.origin}/courses/free-intro/enrol`);
    for (const [name, value] of Object.entries({ displayName: "AI Buyer", identifier: "ai-buyer@example.test", password: "local only horse", passwordConfirm: "local only horse", agentName: "Atlas" })) await page.locator(`[name=${name}]`).fill(value);
    await page.locator("#enrol-form button[type=submit]").click();
    await page.waitForURL(/\/enrol\/complete/);
    await page.goto(`${server.url.origin}/account`);

    const ai = page.locator("#ai-root");
    await ai.getByText(/Insufficient credit for managed requests/).waitFor();
    expect(await ai.textContent()).toContain("USD 0.00");
    expect(await page.locator("#credits-root h2").textContent()).toBe("NStack hosting account");
    expect(await page.content()).not.toContain("Available for agents");

    await ai.getByRole("button", { name: "Top up USD 25" }).click();
    await page.waitForURL(/\/account\?topup=/);
    await page.locator("#ai-root").getByText("USD 25.00").first().waitFor();
    expect([...ledger.lots.values()].filter((l) => l.kind === "purchased")).toHaveLength(1);

    await page.locator("#ai-root").getByRole("button", { name: /Start Cloud/ }).click();
    await page.waitForURL(/\/setup\/[0-9a-f-]{36}\?return=web/);
    await page.locator("#setup-status").getByText("managed AI credit added").waitFor();
    expect(await page.locator("[data-step=workspace]").getAttribute("data-state")).toBe("blocked");
    expect(await page.locator("[data-step=ai]").getAttribute("data-state")).toBe("done");

    // The same attempt opened for the native app offers the one-use return.
    const setupUrl = new URL(page.url());
    await page.goto(`${server.url.origin}${setupUrl.pathname}?return=app`);
    const button = page.getByRole("button", { name: "Return to the Ambulando app" });
    await button.waitFor();
    const returned = page.waitForResponse((r) => r.url().endsWith("/return") && r.request().method() === "POST");
    await button.click();
    const body = await (await returned).json();
    expect(body.url).toStartWith("ambulando://setup-complete?attempt=");
    expect([...ledger.lots.values()].map((l) => l.kind).sort()).toEqual(["monthly_included", "purchased"]);
    expect(passwordsOnWire).toEqual([]);
  } finally { await context.close(); await server.stop(true); }
}, 60000);

test("usage renders exact amounts, older entries and incomplete operator costs", async () => {
  const s = await setup();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: s.app.fetch });
  const context = await browser.newContext({ viewport: { width: 390, height: 830 } });
  try {
    const [name, value] = s.admin.cookie.split("=");
    await context.addCookies([{ name, value, url: server.url.origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    const point = { key: "2026-12-12", spend: "1", tokens: 12 };
    await page.route("**/api/ai/account", route => route.fulfill({ json: {
      available: true, projection: { unlimited: false, available: { pico_usd: "0", display: "USD 0.00" },
        monthly_included: {}, purchased: { pico_usd: "9007199254740993", display: "USD 9007.19" }, held: {}, debt: { pico_usd: "0" }, admission: { state: "ok" } },
    } }));
    await page.route("**/api/ai/usage*", route => {
      const older = route.request().url().includes("before=45");
      return route.fulfill({ json: {
        owner: { kind: "person", npub: s.adminNpub },
        unlimited: false, available: "9007199254740993", held: "0", monthly: "0", purchased: "9007199254740993",
        trial: "0", adopted: "0", debt: "0", daily: [point], monthly_spend: [point], agents: [point], models: [point],
        history: [{ at: "2026-12-12T12:00:00Z", kind: older ? "adjustment" : "charge", delta: "-1", agent: "<i>test</i>", model: "Model", tokens: 12 }],
        next_before: older ? null : "45",
      } });
    });
    await page.goto(server.url.origin + "/account");
    const usage = page.locator("#ai-usage");
    await page.locator("#ai-root").getByText("USD 0.00", { exact: true }).waitFor();
    expect(await page.locator("#ai-root [data-topup]").count()).toBe(2);
    await page.locator("#ai-root").getByText("USD 9007.199254740993", { exact: true }).waitFor();
    expect(await usage.getByText("Unlimited").count()).toBe(0);
    await usage.getByText("Older entries").click();
    await usage.getByText("adjustment", { exact: true }).waitFor();
    expect(await usage.textContent()).toContain("$9007.199254740993");
    expect(await usage.textContent()).toContain("−$0.000000000001");
    expect(await usage.textContent()).not.toContain("Tinfoil");
    expect(await usage.locator("i").count()).toBe(0);
    expect(await usage.locator("meter").count()).toBe(4);
    await page.route("**/api/ai/usage*", route => route.fulfill({ json: { owner: { kind: "person", npub: "other" } } }));
    await page.reload();
    await usage.getByText(/Account changed/).waitFor();
    expect(await usage.locator("meter").count()).toBe(0);
    const paid = { retail: "54000000", wholesale: "40000000", margin: "14000000", pending: 1, missing: 0,
      written_off: 1, mismatches: 0, paid_calls: 1, paid_cost: "40000000", paid_retail: "54000000",
      paid_2x_variance: "-26000000", paid_off_ratio: 1, paid_missing: 0,
      waived_calls: 0, waived_cost: "0", waived_metered: "0", waived_missing: 0 };
    const total = { ...paid, wholesale: null, margin: null, missing: 1, waived_calls: 1,
      waived_cost: null, waived_metered: "54000000", waived_missing: 1 };
    await page.route("**/api/admin/ai/usage", route => route.fulfill({ json: { total, customers: [
      { ...paid, kind: "person", owner: "Customer A" },
      { ...total, kind: "person", owner: "Missing", paid_cost: null, paid_2x_variance: null, paid_off_ratio: null },
      { kind: "person", owner: "Legacy", retail: "0", wholesale: "27000001", margin: "-27000001",
        pending: 0, missing: 0, written_off: 0, mismatches: 0 },
    ] } }));
    await page.goto(server.url.origin + "/admin");
    await page.getByRole("link", { name: /All customers/ }).click();
    const admin = page.locator("#operator-usage");
    await admin.getByText("Customer summary · All time").click();
    await admin.getByText("person · Customer A").waitFor();
    const report = await admin.textContent();
    expect(report).toContain("Est. margin · Unavailable");
    expect(report).toContain("2× paid receipt cost · Unavailable");
    expect(report).toContain("Est. margin · −$0.000027000001");
    expect(report).toContain("comparison unavailable on this report version");
    expect(report).toContain("Standard price · Unavailable");
    expect(report).toContain("Paid calls differing from 2× · Unavailable");
    expect(report).toContain("2× paid receipt cost · $0.00008");
    expect(report).toContain("Paid debits minus 2× cost · −$0.000026");
    expect(report).toContain("not been verified against invoices");
  } finally {
    await context.close();
    server.stop(true);
    await s.app.close();
  }
}, 40000);
