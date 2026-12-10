// Real Chrome: a legacy password account signs in with its saved key (never sent) and chooses a device-local password.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser } from "@playwright/test";
import { opaqueLogin } from "../src/shared/credentials.ts";
import { Client, setup, signupBody } from "./helpers.ts";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" }); });
afterAll(async () => { await browser?.close(); });

test("saved-key sign-in moves a legacy account to OPAQUE without any password or key reaching the server", async () => {
  const s = await setup({ config: { legacyPasswordSignup: true } });
  const cohort = ((await (await s.admin.post("/api/admin/cohorts", { title: "Legacy", priceCents: 0, capacity: 5, status: "published" })).json()) as any).cohort;
  const { body, npub, nsec } = await signupBody({}, "old legacy password");
  expect((await s.anon().post(`/api/courses/${cohort.slug}/enrol`, body)).status).toBe(200);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: s.app.fetch });
  const context = await browser.newContext();
  const leaks: string[] = [];
  try {
    const page = await context.newPage();
    page.on("request", (r) => { const b = r.postData() ?? ""; if (b.includes(nsec) || b.includes("old legacy password") || b.includes("new device password")) leaks.push(r.url()); });
    await page.goto(`${server.url.origin}/login`);
    await page.locator("#key-signin summary").click();
    await page.locator("#key-signin-form [name=nsec]").fill(nsec);
    await page.locator("#key-signin-form button[type=submit]").click();
    await page.locator("#key-password-form").waitFor({ state: "visible" });
    await page.locator("#key-password-form [name=newPassword]").fill("new device password");
    await page.locator("#key-password-form [name=newPasswordConfirm]").fill("new device password");
    await page.locator("#key-password-form button[type=submit]").click();
    await page.waitForURL(/\/account$/);
    expect(leaks).toEqual([]);
    const row = s.fake.rows("users").find((u) => u.npub === npub)!;
    expect(row.password_hash).toBeNull();
    expect(row.backup_json).toBeTruthy(); // legacy encrypted backup preserved
    // The new password works through OPAQUE; the old one no longer works anywhere.
    const c = new Client(s.app);
    const post = async (p: string, b: unknown) => { const r = await c.post(p, b); const j: any = await r.json(); if (!r.ok) throw new Error(j.error); return j; };
    expect((await opaqueLogin(post, "sam@example.com", "new device password")).user.npub).toBe(npub);
    expect((await s.anon().post("/api/auth/login", { identifier: "sam@example.com", password: "old legacy password" })).status).toBe(401);
  } finally { await context.close(); await server.stop(true); }
}, 60000);
