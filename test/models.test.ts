import { expect, test } from "bun:test";
import { chromium } from "@playwright/test";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { createApp } from "../src/app.ts";
import { sha256Hex } from "../src/nstack.ts";
import { Client, newNstack } from "./helpers.ts";

const path = "/api/admin/ai/tariffs";
const draft = { id: "example-1214", model: "deepseek-v4-1-flash-1214", input_pico_per_token: 1200000,
  cached_input_pico_per_token: 20000, output_pico_per_token: 2900000, max_output_tokens: 8192, notes: "2x list" };

test("Models binds both signed steps to the website admin and AI service", async () => {
  const key = generateSecretKey(), pubkey = getPublicKey(key);
  const calls: any[] = [];
  let denied = true, live = false;
  const ledger = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method === "GET" && new URL(req.url).pathname === "/v1/tariffs")
      return Response.json({ version: 1, currency: "USD", unit: "pico_usd_per_token",
        tariffs: live ? [{ ...draft, minimum: { pico_usd: "1282048000000" } }] : [] });
    const raw = await req.text();
    const event = JSON.parse(atob(req.headers.get("authorization")!.slice(6)));
    const tags = Object.fromEntries(event.tags);
    if (!verifyEvent(event) || event.pubkey !== pubkey || tags.u !== req.url ||
        tags.method !== req.method || tags.payload !== sha256Hex(raw)) return new Response(null, { status: 400 });
    calls.push(JSON.parse(raw));
    if (denied) return new Response("private", { status: 403 });
    if (req.url.endsWith("/admin/v1/tariffs")) return Response.json({ id: draft.id, created: true });
    live = req.url.endsWith("/admin/v1/tariffs/activate");
    return Response.json(calls.at(-1));
  } });
  const app = await createApp({ nstack: newNstack().nstack, config: {
    adminNpubs: [npubEncode(pubkey)], aiReportUrl: ledger.url.origin, aiReportSecret: "", secretKey: "test",
  } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch });
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" });
  try {
    const admin = new Client(app), other = new Client(app), password = new Client(app);
    await admin.nostrLogin(key);
    await other.nostrLogin(generateSecretKey());
    const { user } = await (await admin.get("/api/me")).json() as any;
    await app.store.createSession(sha256Hex("models"), user.id, "password", Date.now()+60000);
    password.cookie = "amb_session=models";
    const headers = { origin: "http://localhost:3000" };
    for (const [actor, code] of [[new Client(app),401],[other,403],[password,403]] as const) {
      expect(await (await actor.get("/admin/models")).text()).not.toContain('id="models"');
      expect((await actor.get(path)).status).toBe(code);
      expect((await actor.req("POST", path, draft, headers)).status).toBe(code);
    }
    expect((await admin.post(path, draft)).status).toBe(403);
    expect((await admin.req("POST", path, draft, headers)).status).toBe(403);
    for (const patch of [{ model: draft.model+"x" }, { input_pico_per_token: 0 }, { cached_input_pico_per_token: null },
      { output_pico_per_token: 1.5 }, { max_output_tokens: 1048577 }, { input_pico_per_token: 1e14 }, { extra: true }])
      expect((await admin.req("POST", path, { ...draft, ...patch }, headers)).status).toBe(400);
    expect((await admin.req("POST", path+"/activate", { model: draft.model, tariff_id: null }, headers)).status).toBe(400);
    expect(calls).toHaveLength(0);

    const page = await browser.newPage();
    await page.context().addCookies([{ name: "amb_session", value: admin.cookie.split("=")[1], url: server.url.origin }]);
    await page.exposeFunction("signTest", (event: any) => finalizeEvent(event, key));
    await page.addInitScript(pk => {
      (window as any).nostr = { getPublicKey: async () => pk, signEvent: (window as any).signTest };
    }, pubkey);
    page.on("dialog", dialog => dialog.accept());
    await page.goto(server.url.origin + "/admin");
    await page.locator('[href="/admin/models"]').click();
    await page.locator("select[name=model]").selectOption(draft.model);
    for (const [name, value] of Object.entries(draft))
      if (name !== "model") await page.locator('[name="'+name+'"]').fill(String(value));
    const install = page.getByText("Review and install"), activate = page.locator("[data-activate]");
    await install.click();
    await page.getByText(/Access denied/).waitFor();
    expect(await activate.isVisible()).toBeFalse();
    denied = false;
    await install.click();
    await activate.waitFor();
    expect(live).toBeFalse();
    await page.locator("[name=notes]").fill("changed");
    expect(await activate.isVisible()).toBeFalse();
    await page.locator("[name=notes]").fill(draft.notes);
    await install.click();
    await activate.click();
    await page.getByText(/Active tariff verified/).waitFor();
    expect(await page.locator("[data-active]").textContent()).toContain(draft.model);
    expect(calls).toEqual([draft, draft, draft, { model: draft.model, tariff_id: draft.id }]);
  } finally { await browser.close(); server.stop(true); ledger.stop(true); }
}, 45000);
