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
    await ai.getByText("Below USD 0.21").waitFor();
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
