import { signStripePayload } from "../src/stripe.ts";
import type { CourseCreditOffer } from "../src/course-credit.ts";
import { creditRequest } from "../src/shared/credit-request.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "@playwright/test";
import { setup, stripeKeys, Client, newNstack } from "./helpers.ts";
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { decode, npubEncode, nsecEncode } from "nostr-tools/nip19";
import { encryptNsec } from "../src/shared/backup.ts";
import { decryptBackup } from "../src/shared/credentials.ts";

/** Decrypt the account backup locally in either format (new accounts: NIP-49; legacy: PBKDF2). */
async function restoreKey(backup: any, password: string) {
  return { type: "nsec" as const, data: await decryptBackup(backup, password, backup.npub) };
}
import { decryptAgentNsec, localSigner } from "../src/shared/nostr-profile.ts";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" }); });
afterAll(async () => { await browser?.close(); });

async function fixture(run: (page: Page, origin: string, events: any[], fixtureState: Awaited<ReturnType<typeof setup>>) => Promise<void>, appKey?: Uint8Array) {
  const s = await setup(appKey ? { shared: newNstack(undefined, appKey) } : {});
  const events: any[] = [];
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch(req, server) { return server.upgrade(req) ? undefined : new Response("Relay", { status: 400 }); },
    websocket: { message(ws, raw) {
      const [type, id, event] = JSON.parse(String(raw));
      if (type === "REQ") ws.send(JSON.stringify(["EOSE", id]));
      if (type === "EVENT") { events.push(id); ws.send(JSON.stringify(["OK", id.id, true, ""])); }
    } },
  });
  s.app.config.nostrRelays = [`ws://127.0.0.1:${relay.port}`];
  await s.admin.put("/api/admin/stripe", stripeKeys);
  await s.admin.post("/api/admin/cohorts", { title: "Browser course", slug: "browser-course", priceCents: 49500, capacity: 20, status: "published" });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: s.app.fetch });
  const context = await browser.newContext();
  try {
    // Exercise the real checkout return/settlement path with isolated fake Stripe.
    await context.route("https://checkout.stripe.test/**", async route => {
      const id = new URL(route.request().url()).pathname.slice(1);
      s.stripe.pay(id);
      await route.fulfill({ status: 302, headers: { location: `${server.url.origin}/courses/browser-course/enrol/complete?session_id=${id}` } });
    });
    await context.addInitScript(() => {
      (window as any).extensionCalls = [];
      (window as any).nostr = { getPublicKey: async () => { (window as any).extensionCalls.push("getPublicKey"); throw new Error("Unrelated extension rejected"); } };
    });
    await run(await context.newPage(), server.url.origin, events, s);
  } finally { await context.close(); await server.stop(true); await relay.stop(true); }
}

async function signup(page: Page, origin: string) {
  await page.goto(`${origin}/courses/browser-course/enrol`);
  for (const [name, value] of Object.entries({ displayName: "Browser Person", identifier: "browser@example.test", password: "correct horse", passwordConfirm: "correct horse", agentName: "Atlas" })) {
    await page.locator(`[name=${name}]`).fill(value);
  }
  await page.locator("#enrol-form button[type=submit]").click();
  await page.waitForURL(/\/enrol\/complete(?:\?|$)/);
  await page.getByRole("link", { name: "Go to your account" }).click();
  await page.locator("#backup-box").waitFor({ state: "visible" });
}

async function keyStep(page: Page) {
  await page.locator("#cos-start").click();
  await page.locator("#cos-next").click();
  await page.locator("#cos-next").click();
  await page.locator("#cos-publish").uncheck();
}

test("password signup agent encryption never probes an unrelated extension", async () => {
  await fixture(async (page, origin) => {
    await signup(page, origin);
    await keyStep(page);
    expect(await page.locator("#cos-password-row").isVisible()).toBe(true);
    // Fill even when hidden so the original bug reaches getSigner, rather than
    // failing only on the missing password UI.
    await page.locator("#cos-password").evaluate((el: HTMLInputElement) => { el.value = "correct horse"; });
    await page.locator("#cos-next").click();
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#cos-next")!.disabled);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect(await page.locator('[data-pane="4"]').isVisible()).toBe(true);
  });
}, 30000);

async function accountData(page: Page, path: string) {
  return page.evaluate(async (path) => (await fetch(path)).json(), path);
}

async function assertAgentRecovery(page: Page) {
  const { backup } = await accountData(page, "/api/me/backup");
  const { chiefOfStaff } = await accountData(page, "/api/account/chief-of-staff");
  const key = await restoreKey(backup, "correct horse");
  if (key.type !== "nsec") throw new Error("Invalid backup");
  try {
    const agent = decode(await decryptAgentNsec(localSigner(key.data), chiefOfStaff.encrypted_agent_nsec));
    if (agent.type !== "nsec") throw new Error("Invalid agent backup");
    expect(npubEncode(getPublicKey(agent.data))).toBe(chiefOfStaff.agent_npub);
    agent.data.fill(0);
    expect(chiefOfStaff.encrypted_agent_nsec.startsWith("nsec")).toBe(false);
  } finally { key.data.fill(0); }
}

test("returning password login, profile signing and agent recovery preserve the enrolment and identity", async () => {
  await fixture(async (page, origin, events) => {
    await signup(page, origin);
    const before = await accountData(page, "/api/me");
    const enrolments = await accountData(page, "/api/me/enrolments");
    expect(enrolments.enrolments).toHaveLength(1);
    expect(enrolments.enrolments[0].status).toBe("paid");
    expect(enrolments.enrolments[0].amountCents).toBe(49500);
    await page.locator("[data-logout]").click();
    await page.waitForURL(origin + "/");
    await page.goto(origin + "/login");
    await page.locator("[name=identifier]").fill("browser@example.test");
    await page.locator("[name=password]").fill("correct horse");
    await page.locator("#login-form button[type=submit]").click();
    await page.waitForURL("**/account");
    await page.locator("#backup-box").waitFor({ state: "visible" });
    expect((await accountData(page, "/api/me")).user.npub).toBe(before.user.npub);
    expect(await accountData(page, "/api/me/enrolments")).toEqual(enrolments);
    expect(await page.locator("#profile-unlock").isVisible()).toBe(true);
    await page.locator('#profile-form [name=displayName]').fill("Updated Browser Person");
    await page.locator('#profile-form [name=password]').fill("correct horse");
    await page.locator('#profile-form button[type=submit]').click();
    await page.waitForFunction(() => document.querySelector('#profile-form .form-ok')?.textContent?.includes("published to 1 relay"));
    expect(events.length).toBe(1);
    expect(verifyEvent(events[0])).toBe(true);
    expect(npubEncode(events[0].pubkey)).toBe(before.user.npub);
    await keyStep(page);
    expect(await page.locator("#cos-password-row").isVisible()).toBe(false);
    await page.locator("#cos-next").click();
    await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
    await assertAgentRecovery(page);
    const saved = await accountData(page, "/api/account/chief-of-staff");
    await page.locator("#cos-edit").click();
    await page.locator("#cos-next").click();
    await page.locator("#cos-next").click();
    await page.locator("#cos-next").click();
    await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
    expect(await accountData(page, "/api/account/chief-of-staff")).toEqual(saved);
    await page.reload();
    await page.locator("#backup-box").waitFor({ state: "visible" });
    await keyStep(page);
    expect(await page.locator("#cos-password-row").isVisible()).toBe(true);
    // Editing an existing agent without opting into replacement preserves its key.
    await page.locator("#cos-next").click();
    await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
    expect(await accountData(page, "/api/account/chief-of-staff")).toEqual(saved);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect(await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length }))).toEqual({ local: 0, session: 0 });
    expect(await page.locator("#nsec-out").isVisible()).toBe(false);
    expect(await accountData(page, "/api/me/enrolments")).toEqual(enrolments);
  });
}, 30000);

test("signing waits for the backup and refuses a decrypted key from another account", async () => {
  await fixture(async (page, origin) => {
    await signup(page, origin);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/me/backup", async route => { await gate; await route.continue(); });
    await page.reload({ waitUntil: "domcontentloaded" });
    await keyStep(page);
    await page.locator("#cos-password").fill("correct horse");
    await page.locator("#cos-next").click();
    expect(await page.locator("#cos-next").isDisabled()).toBe(true);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    release();
    await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
    await assertAgentRecovery(page);

    await page.unroute("**/api/me/backup");
    const wrong = generateSecretKey();
    const { user } = await accountData(page, "/api/me");
    const backup = await encryptNsec(user.npub, nsecEncode(wrong), "correct horse");
    wrong.fill(0);
    await page.route("**/api/me/backup", route => route.fulfill({ json: { backup } }));
    await page.reload();
    await keyStep(page);
    await page.locator("#cos-regen").check();
    await page.locator("#cos-password").fill("correct horse");
    await page.locator("#cos-next").click();
    await page.locator("#cos-error").waitFor({ state: "visible" });
    expect(await page.locator("#cos-error").textContent()).toContain("does not match");
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
  });
}, 30000);

test("locked password key rejects missing and wrong passwords without probing the extension", async () => {
  await fixture(async (page, origin) => {
    await signup(page, origin);
    await keyStep(page);
    await page.locator("#cos-next").click();
    await page.locator("#cos-error").waitFor({ state: "visible" });
    expect(await page.locator("#cos-error").textContent()).toContain("Enter your password");
    await page.locator("#cos-password").fill("wrong password");
    await page.locator("#cos-next").click();
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>("#cos-next")!.disabled);
    expect((await accountData(page, "/api/account/chief-of-staff")).chiefOfStaff.agent_npub).toBe("");
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    await page.locator("#cos-password").fill("correct horse");
    await page.locator("#cos-next").click();
    await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
    await assertAgentRecovery(page);
  });
}, 30000);

test("explicit extension login supports matching identity and rejects changed or rejected signers", async () => {
  await fixture(async (page, origin, events) => {
    await signup(page, origin);
    const { backup } = await accountData(page, "/api/me/backup");
    const restored = await restoreKey(backup, "correct horse");
    if (restored.type !== "nsec") throw new Error("Invalid test backup");
    const sk = restored.data;
    await page.locator("[data-logout]").click();
    await page.waitForURL(origin + "/");
    const other = generateSecretKey();
    let mode = "match";
    const calls: string[] = [];
    const signer = localSigner(sk);
    await page.exposeBinding("extensionOperation", async (_source, op: string, args: any[]) => {
      calls.push(op);
      if (mode === "reject") throw new Error("Extension request rejected");
      if (op === "getPublicKey") return getPublicKey(mode === "mismatch" ? other : sk);
      if (op === "signEvent") return finalizeEvent(args[0], sk);
      if (op === "encrypt") return signer.nip44Encrypt(args[0], args[1]);
      if (op === "decrypt") return signer.nip44Decrypt(args[0], args[1]);
    });
    await page.addInitScript(() => {
      const call = (op: string, ...args: any[]) => (window as any).extensionOperation(op, args);
      (window as any).nostr = { getPublicKey: () => call("getPublicKey"), signEvent: (t: any) => call("signEvent", t), nip44: { encrypt: (pk: string, s: string) => call("encrypt", pk, s), decrypt: (pk: string, s: string) => call("decrypt", pk, s) } };
    });
    try {
      await page.goto(origin + "/login");
      mode = "reject";
      await page.locator("[data-nostr-login]").click();
      await page.locator("#nostr-error").waitFor({ state: "visible" });
      expect((await accountData(page, "/api/me")).user).toBe(null);
      mode = "match";
      await page.locator("[data-nostr-login]").click();
      await page.waitForURL("**/account");
      expect((await accountData(page, "/api/me")).user.npub).toBe(npubEncode(getPublicKey(sk)));
      expect(await page.locator("#profile-unlock").isVisible()).toBe(false);
      await page.locator("#cos-name").evaluate((el: HTMLInputElement) => { el.value = "Extension agent"; });
      await keyStep(page);
      expect(await page.locator("#cos-password-row").isVisible()).toBe(false);
      for (const failure of ["mismatch", "reject"]) {
        mode = failure;
        calls.length = 0;
        await page.locator("#cos-next").click();
        await page.locator("#cos-error").waitFor({ state: "visible" });
        expect(await page.locator("#cos-error").textContent()).toContain(failure === "mismatch" ? "does not match" : "rejected");
        expect(calls).toEqual(["getPublicKey"]);
        expect((await accountData(page, "/api/account/chief-of-staff")).chiefOfStaff.agent_npub).toBe("");
      }
      mode = "match";
      await page.locator("#cos-next").click();
      await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
      const { chiefOfStaff } = await accountData(page, "/api/account/chief-of-staff");
      const agent = decode(await decryptAgentNsec(signer, chiefOfStaff.encrypted_agent_nsec));
      if (agent.type !== "nsec") throw new Error("Invalid recovered agent");
      expect(npubEncode(getPublicKey(agent.data))).toBe(chiefOfStaff.agent_npub);
      agent.data.fill(0);
      await page.locator('#profile-form [name=displayName]').fill("Extension Person");
      await page.locator('#profile-form button[type=submit]').click();
      await page.waitForFunction(() => document.querySelector('#profile-form .form-ok')?.textContent?.includes("published to 1 relay"));
      expect(events.some(e => e.pubkey === getPublicKey(sk) && verifyEvent(e))).toBe(true);
    } finally { sk.fill(0); other.fill(0); }
  });
}, 30000);


test("every default avatar saves against server validation and reopens without changing identity or paid enrolment", async () => {
  await fixture(async (page, origin) => {
    await signup(page, origin);
    const before = await accountData(page, "/api/me");
    const enrolments = await accountData(page, "/api/me/enrolments");
    let identity: any;
    for (let i = 0; i < 6; i++) {
      await page.locator("#cos-start").click();
      await page.locator("#cos-next").click();
      await page.locator("#cos-section [data-preset]").nth(i).click();
      const avatar = await page.locator("#cos-preview").getAttribute("src");
      await page.locator("#cos-next").click();
      await page.locator("#cos-publish").uncheck();
      if (i === 0) await page.locator("#cos-password").fill("correct horse");
      const response = page.waitForResponse(r => r.url().endsWith("/api/account/chief-of-staff") && r.request().method() === "POST");
      await page.locator("#cos-next").click();
      const saved = await response;
      expect({ status: saved.status(), body: await saved.json() }).toMatchObject({ status: 200 });
      await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
      const { chiefOfStaff } = await accountData(page, "/api/account/chief-of-staff");
      const { agent_avatar, ...key } = chiefOfStaff;
      if (!identity) identity = key;
      expect(key).toEqual(identity);
      expect(agent_avatar).toBe(avatar);
      await page.reload();
      await page.locator("#backup-box").waitFor({ state: "visible" });
      expect(await page.locator("#cos-preview").getAttribute("src")).toBe(avatar);
      expect(await page.locator("#cos-preview").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
      expect((await accountData(page, "/api/me")).user.npub).toBe(before.user.npub);
      expect(await accountData(page, "/api/me/enrolments")).toEqual(enrolments);
    }
    await assertAgentRecovery(page);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
  });
}, 30000);


test("existing profile URL input normalizes presets; account and agent publish absolute URLs in verified events", async () => {
  await fixture(async (page, origin, events) => {
    await signup(page, origin);
    const before = await accountData(page, "/api/me");
    const enrolments = await accountData(page, "/api/me/enrolments");
    expect(await page.locator("#profile-form [data-preset]").count()).toBe(0);
    for (let i = 0; i < 6; i++) {
      const path = `/assets/avatars/preset-${i + 1}.svg`;
      await page.locator('#profile-form [name=avatarUrl]').fill(path);
      await page.locator('#profile-form [name=password]').fill("correct horse");
      await page.locator('#profile-form button[type=submit]').click();
      await page.waitForFunction(() => document.querySelector('#profile-form .form-ok')?.textContent?.includes("published to 1 relay"));
      const event = events.at(-1);
      expect(verifyEvent(event)).toBe(true);
      expect(event.kind).toBe(0);
      expect(npubEncode(event.pubkey)).toBe(before.user.npub);
      expect(JSON.parse(event.content).picture).toBe(origin + path);
      expect(event.content).not.toContain("nsec");
      await page.reload();
      await page.locator("#backup-box").waitFor({ state: "visible" });
      expect(await page.locator("#profile-avatar").getAttribute("src")).toBe(origin + path);
      await page.locator("#profile-avatar").evaluate((img: HTMLImageElement) => img.decode());
      expect((await accountData(page, "/api/me")).user.npub).toBe(before.user.npub);
      expect(await accountData(page, "/api/me/enrolments")).toEqual(enrolments);
    }
    await page.locator("#cos-start").click();
    await page.locator("#cos-next").click();
    await page.locator("#cos-section [data-preset]").nth(0).click();
    await page.locator("#cos-next").click();
    await page.locator("#cos-password").fill("correct horse");
    await page.locator("#cos-next").click();
    await page.locator('[data-pane="4"]').waitFor({ state: "visible" });
    const event = events.at(-1);
    const saved = await accountData(page, "/api/account/chief-of-staff");
    expect(verifyEvent(event)).toBe(true);
    expect(event.kind).toBe(0);
    expect(npubEncode(event.pubkey)).toBe(saved.chiefOfStaff.agent_npub);
    expect(JSON.parse(event.content).picture).toBe(origin + "/assets/avatars/preset-1.svg");
    expect(event.content).not.toContain("nsec");
    await assertAgentRecovery(page);
    await page.reload();
    await page.locator("#backup-box").waitFor({ state: "visible" });
    await page.locator("#cos-preview").evaluate((img: HTMLImageElement) => img.decode());
    expect(await accountData(page, "/api/account/chief-of-staff")).toEqual(saved);
    expect(await accountData(page, "/api/me/enrolments")).toEqual(enrolments);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
  });
}, 30000);

function financialSummary(npub: string, amount = "26.000000000000") {
  return { version: 1, account_id: "account-fixture", owner_npub: npub, currency: "USD", as_of: "2026-11-30T00:00:00Z", balance_usd: amount, storage: { currency: "USD", units_per_usd: "1000", balances: { purchased_usd: amount, promo_units: "0", protected_storage_usd: "5", agent_available_usd: "21", reversal_debt_usd: "0", agent_holds: { registered: true, units: "0" } }, admission: { agent_spend_allowed: true }, coverage: { complete: true }, workspaces: [] } };
}

test("credit browser flow: locked password, exact human proof, history retry/pagination and unavailable provider", async () => {
  await fixture(async (page, origin, _events, s) => {
    await signup(page, origin);
    const { user } = await accountData(page, "/api/me");
    const paid = await accountData(page, "/api/me/enrolments");
    s.app.config.nstack = { baseUrl: "https://credit-fixture.example", ownerNpub: user.npub, appSecret: "never-used" };
    const proofs: any[] = [];
    let failed = false;
    let unavailable = false;
    await page.route("https://credit-fixture.example/**", async route => {
      const req = route.request();
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST" } });
      const event = JSON.parse(atob(req.headers().authorization.slice(6)));
      proofs.push(event);
      expect(verifyEvent(event)).toBe(true);
      expect(npubEncode(event.pubkey)).toBe(user.npub);
      expect(event.tags).toContainEqual(["u", req.url()]);
      expect(event.tags).toContainEqual(["method", req.method()]);
      if (req.postData()) expect(event.tags).toContainEqual(["payload", new Bun.CryptoHasher("sha256").update(req.postData()!).digest("hex")]);
      const url = new URL(req.url());
      let body: any = {};
      let status = 200;
      if (unavailable) { status = 503; body = { error: "Synthetic authority down" }; }
      else if (url.pathname.endsWith("/summary")) body = financialSummary(user.npub);
      else if (url.pathname.endsWith("/ledger")) {
        if (url.searchParams.has("after") && !failed) { failed = true; status = 503; body = { error: "Retry fixture" }; }
        else body = { version: 1, currency: "USD", entries: [{ id: url.searchParams.has("after") ? "older" : "newer", amount_usd: "26", created_at: "2026-11-30", kind: "grant", reason: "Fixture event" }], has_more: !url.searchParams.has("after"), next_cursor: url.searchParams.has("after") ? null : "opaque-fixture-cursor" };
      } else if (url.pathname.endsWith("/config")) body = { onboarding_enabled: false, card: { available: false }, lightning: { available: false } };
      else if (url.pathname.endsWith("/topups")) body = { credited: [], pending_checkout: [] };
      else body = { account: { account_id: "account-fixture" } };
      await route.fulfill({ status, json: body, headers: { "access-control-allow-origin": origin } });
    });
    await page.reload();
    await page.locator("#credit-connect").waitFor();
    expect(await page.locator("#credits-root").textContent()).toContain("Key locked");
    expect(proofs).toHaveLength(0);
    await page.locator('#credit-connect [name=password]').fill("correct horse");
    await page.locator("#credit-connect button").click();
    await page.getByRole("button", { name: "Load older transactions" }).waitFor();
    expect(await page.locator("#credits-root").textContent()).toContain("USD 26.00");
    expect(await page.getByRole("button", { name: "Top-up unavailable", exact: true }).isDisabled()).toBe(true);
    await page.getByRole("button", { name: "Load older transactions" }).click();
    await page.getByRole("button", { name: "Retry history" }).click();
    await page.waitForFunction(() => document.querySelectorAll('[data-entries] tr').length === 2);
    expect(await page.locator('#credit-connect [name=password]').inputValue()).toBe("");
    unavailable = true;
    await page.locator("#credit-connect button").click();
    await page.waitForFunction(() => document.querySelector('[data-credit-error]')?.textContent?.includes("Synthetic authority down"));
    expect(await page.locator("[data-summary]").textContent()).toBe("");
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
    expect(await page.locator("#nsec-out").isVisible()).toBe(false);
    expect(await accountData(page, "/api/me/enrolments")).toEqual(paid);
  });
}, 30000);

test("admin browser joins every website user by exact npub across backend pages; distinguishes missing account versus unavailable", async () => {
  await fixture(async (page, origin, _events, s) => {
    for (const [id, name] of [["opened", "Opened User"], ["unopened", "Unopened User"]]) await s.app.store.createUser({ npub: id, pubkey: id, display_name: name });
    s.app.config.nstack = { baseUrl: "https://credit-fixture.example", ownerNpub: s.adminNpub, appSecret: "never-used" };
    await page.context().addCookies([{ name: "amb_session", value: s.admin.cookie.split("=")[1].split(";")[0], url: origin }]);
    let deny = false;
    await page.exposeBinding("adminSign", (_source, t) => finalizeEvent(t, s.adminSk));
    await page.addInitScript(({ pubkey }) => { (window as any).nostr = { getPublicKey: async () => pubkey, signEvent: (t: any) => (window as any).adminSign(t) }; }, { pubkey: getPublicKey(s.adminSk) });
    await page.route("https://credit-fixture.example/**", async route => {
      const req = route.request(), url = new URL(req.url());
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST" } });
      const event = JSON.parse(atob(req.headers().authorization.slice(6)));
      expect(verifyEvent(event)).toBe(true); expect(npubEncode(event.pubkey)).toBe(s.adminNpub);
      const body = url.pathname.endsWith("/ledger") ? { version: 1, currency: "USD", entries: [], has_more: false, next_cursor: null }
        : url.pathname.endsWith("/opened-account") ? financialSummary("opened", "0")
        : { version: 1, offset: Number(url.searchParams.get("offset")), has_more: url.searchParams.get("offset") === "0", accounts: url.searchParams.get("offset") === "0" ? [{ owner_npub: "platform-only", account_id: "foreign", balance_usd: "99" }] : [{ owner_npub: "opened", account_id: "opened-account", balance_usd: "0" }] };
      await route.fulfill({ status: deny ? 403 : 200, json: deny ? { error: "Backend admin denied" } : body, headers: { "access-control-allow-origin": origin } });
    });
    await page.goto(origin + "/admin");
    await page.getByRole("tab", { name: "Account balances" }).click();
    await page.waitForFunction(() => document.querySelector('[data-users]')?.textContent?.includes("No credit account found at last refresh"));
    const opened = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Opened User", exact: true }) });
    expect(await opened.textContent()).toContain("USD 0"); expect(await opened.textContent()).not.toContain("unopened");
    expect(await page.locator("tr", { hasText: "Unopened User" }).textContent()).toContain("No credit account found at last refresh");
    await opened.getByRole("button").click();
    await page.waitForFunction(() => document.querySelector('[data-detail]')?.textContent?.includes("No transactions recorded"));
    deny = true;
    await page.getByRole("button", { name: "Refresh balances" }).click();
    await page.waitForFunction(() => document.querySelector('[data-error]')?.textContent?.includes("Backend admin denied"));
    expect(await page.locator("[data-users]").textContent()).not.toContain("USD 0");
    expect(await page.locator("[data-users]").textContent()).toContain("Balance unavailable");
  });
}, 30000);

// Run only against Tower's disposable tests/fixtures/hosting-account-http.ts.
const realCreditFixture = process.env.CREDIT_HTTP_FIXTURE;
test.skipIf(!realCreditFixture)("real shared-ledger browser: password owner, zero open, admin, history and funding gates", async () => {
  const base = new URL(realCreditFixture!);
  if (base.hostname !== "127.0.0.1" || base.protocol !== "http:" || !base.port) throw new Error("Disposable loopback HTTP fixture required");
  const ownerKey = new Uint8Array(32).fill(171), adminKey = new Uint8Array(32).fill(170);
  const ownerNpub = npubEncode(getPublicKey(ownerKey)), adminNpub = npubEncode(getPublicKey(adminKey));
  const request = (path: string, key: Uint8Array = ownerKey, init = {}) => creditRequest(base.origin, path, localSigner(key), init);
  expect((await fetch(base.origin + "/api/v4/onboarding/account/summary")).status).toBe(401);
  await expect(request("/api/v4/admin/hosting-accounts")).rejects.toMatchObject({ status: 403 });
  await expect(request("/api/v4/onboarding/topups/checkout", ownerKey, { method: "POST", body: { amount_cents: 2100, return_url: "http://localhost/account", idempotency_key: "fixture-disabled" } })).rejects.toMatchObject({ status: 503 });
  const newKey = generateSecretKey();
  await request("/api/v4/onboarding/account", newKey, { method: "POST", body: {} });
  const zero = await request("/api/v4/onboarding/account/summary", newKey);
  expect(zero.balance_units).toBe("0"); expect(zero.storage.workspaces).toEqual([]);
  await fixture(async (page, origin, _events, s) => {
    s.app.config.nstack = { baseUrl: base.origin, ownerNpub, appSecret: "unused" };
    s.app.config.adminPubkeys.add(getPublicKey(adminKey));
    const backup = await encryptNsec(ownerNpub, nsecEncode(ownerKey), "fixture password", 100_000);
    await s.app.store.createUser({ npub: ownerNpub, pubkey: getPublicKey(ownerKey), username: "real-owner", display_name: "Real Owner", password_hash: await Bun.password.hash("fixture password"), backup_json: JSON.stringify(backup) });
    await page.goto(origin + "/login");
    await page.locator('[name=identifier]').fill("real-owner");
    await page.locator('[name=password]').fill("fixture password");
    await page.locator('#login-form button[type=submit]').click();
    await page.waitForURL("**/account");
    await page.locator('#credit-connect [name=password]').fill("fixture password");
    await page.locator('#credit-connect button').click();
    await page.waitForFunction(() => document.querySelector('[data-summary]')?.textContent?.includes("USD 26"));
    await page.waitForFunction(() => document.querySelector('[data-entries]')?.textContent?.includes("Synthetic browser fixture credit"));
    expect(await page.locator('[data-summary]').textContent()).toContain("storage coverage is incomplete");
    expect(await page.getByRole("button", { name: "Top-up unavailable", exact: true }).isDisabled()).toBe(true);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
    expect(await page.locator("#nsec-out").isVisible()).toBe(false);
    if (process.env.CREDIT_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.CREDIT_SCREENSHOT_DIR}/credit-customer.png`, fullPage: true });
    const admin = new Client(s.app); await admin.nostrLogin(adminKey);
    await page.context().addCookies([{ name: "amb_session", value: admin.cookie.split("=")[1].split(";")[0], url: origin }]);
    await page.exposeBinding("fixtureAdminSign", (_source, t) => finalizeEvent(t, adminKey));
    await page.addInitScript(({ pubkey }) => { (window as any).nostr = { getPublicKey: async () => pubkey, signEvent: (t: any) => (window as any).fixtureAdminSign(t) }; }, { pubkey: getPublicKey(adminKey) });
    await page.goto(origin + "/admin");
    await page.getByRole("tab", { name: "Account balances" }).click();
    const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "Real Owner", exact: true }) });
    await row.getByRole("button", { name: "Account details / history" }).waitFor();
    expect(await row.textContent()).toContain("USD 26");
    await row.getByRole("button").click();
    await page.waitForFunction(() => document.querySelector('[data-detail]')?.textContent?.includes("Synthetic browser fixture credit"));
    expect(await page.locator('[data-detail]').textContent()).toContain("Purchased credit");
    if (process.env.CREDIT_SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.CREDIT_SCREENSHOT_DIR}/credit-admin.png`, fullPage: true });
    const zeroRow = page.getByRole("row").filter({ has: page.getByRole("cell", { name: adminNpub, exact: true }) });
    expect(await zeroRow.textContent()).toContain("USD 0");
    await zeroRow.getByRole("button").click();
    await page.waitForFunction(() => document.querySelector('[data-detail]')?.textContent?.includes("No transactions recorded"));
  });
}, 30000);

test("Overflow purchases stay unavailable even when legacy test funding is configured", async () => {
  await fixture(async (page, origin, _events, s) => {
    await signup(page, origin);
    const { user } = await accountData(page, "/api/me");
    s.app.config.nstack = { baseUrl: "https://credit-fixture.example", ownerNpub: user.npub, appSecret: "unused" };
    const attempts: any[] = [];
    await page.route("https://credit-fixture.example/**", async route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "access-control-allow-origin": origin, "access-control-allow-headers": "authorization,content-type", "access-control-allow-methods": "GET,POST" } });
      let status = 200, body: any = {};
      if (path.endsWith("/summary")) body = financialSummary(user.npub);
      else if (path.endsWith("/ledger")) body = { version: 1, currency: "USD", entries: [], has_more: false, next_cursor: null };
      else if (path.endsWith("/config")) body = { onboarding_enabled: true, card: { available: true, mode: "test", return_urls: [origin + "/account"] } };
      else if (path.endsWith("/checkout")) { attempts.push(req.postDataJSON()); status = 503; body = { error: "Temporary provider error" }; }
      await route.fulfill({ status, json: body, headers: { "access-control-allow-origin": origin } });
    });
    await page.reload();
    await page.locator('#credit-connect [name=password]').fill("correct horse");
    await page.locator('#credit-connect button').click();
    const button = page.getByRole("button", { name: "Top-up unavailable", exact: true });
    await button.waitFor();
    expect(await button.isDisabled()).toBe(true);
    expect(await page.locator('[data-topup] [name=amount]').count()).toBe(0);
    expect(await page.locator('[data-topup]').textContent()).toContain("We are not accepting Overflow payments yet");
    expect(attempts).toHaveLength(0);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
  });
}, 30000);

const realBundleFixture = process.env.CREDIT_BUNDLE_HTTP_FIXTURE;
test.skipIf(!realBundleFixture)("real course purchase: owner prepare, issuer binding, provider proof, browser/webhook once and proportional refund", async () => {
  const base = new URL(realBundleFixture!);
  if (base.hostname !== "127.0.0.1" || base.protocol !== "http:" || !base.port) throw new Error("Disposable loopback bundle fixture required");
  const info = await (await fetch(base.origin + "/__fixture/info")).json();
  if (!info.bundle_fixture || info.test_key_bytes?.issuer !== 181) throw new Error("Enabled synthetic bundle fixture required");
  await fixture(async (page, origin, _events, s) => {
    const terms: CourseCreditOffer = { version: "fixture-course-v1", gross_currency: "AUD", gross_amount_cents: 25600, allowance_usd_cents: 2600,
      credit_kind: "purchased", expiry: "never", credit_starts: "paid_settlement", hosting_intro_starts: "workspace_activation", reversal_policy: "proportional_gross_v1" };
    s.app.config.courseCreditEnabled = true; s.app.config.courseCreditOffers = [terms];
    s.app.config.nstack = { baseUrl: base.origin, ownerNpub: s.nstack.owner, appNpub: s.nstack.nstack.appNpub, appSecret: nsecEncode(s.nstack.appSk) };
    const { cohorts } = await (await s.admin.get("/api/admin/cohorts")).json();
    const course = cohorts.find((c: any) => c.slug === "browser-course");
    await s.app.store.db.update("course_credit_offers", String(course.id), { offer_version: terms.version });
    expect((await s.admin.put(`/api/admin/cohorts/${course.id}`, { priceCents: 25600 })).status).toBe(200);
    s.stripe.created = Date.now();
    let session: any, webhook: Promise<Response> | undefined;
    await page.route("https://checkout.stripe.test/**", async route => {
      const id = new URL(route.request().url()).pathname.slice(1);
      s.stripe.pay(id); session = s.stripe.sessions.get(id)!;
      const providerSession = { ...session, mode: "payment", livemode: false };
      expect((await fetch(base.origin + "/__fixture/stripe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: providerSession }) })).status).toBe(200);
      const raw = JSON.stringify({ id: "evt_real_course_" + crypto.randomUUID(), type: "checkout.session.completed", data: { object: session } });
      webhook = s.anon().req("POST", "/api/stripe/webhook", raw, { "stripe-signature": signStripePayload(raw, stripeKeys.webhookSecret) });
      await route.fulfill({ status: 302, headers: { location: session.params.successUrl.replace("{CHECKOUT_SESSION_ID}", id) } });
    });
    await signup(page, origin);
    expect((await webhook!).status).toBe(200);
    const { user } = await accountData(page, "/api/me");
    const { enrolments } = await accountData(page, "/api/me/enrolments");
    expect(enrolments[0]).toMatchObject({ status: "paid", amountCents: 25600, currency: "aud", courseCredit: { status: "verified", terms } });
    expect(session.params).toMatchObject({ amountCents: 25600, currency: "aud", metadata: { nstack_bundle_offer_version: terms.version } });
    await page.locator('#credit-connect [name=password]').fill("correct horse");
    await page.locator('#credit-connect button').click();
    await page.waitForFunction(() => document.querySelector('[data-summary]')?.textContent?.includes("USD 26"));
    await page.waitForFunction(() => document.querySelector('[data-entries]')?.textContent?.includes("Verified paid product service-credit allowance"));
    const { backup } = await accountData(page, "/api/me/backup");
    const restored = await restoreKey(backup, "correct horse");
    if (restored.type !== "nsec") throw new Error("Invalid fixture backup");
    try {
      const ownerRequest = (path: string) => creditRequest(base.origin, path, localSigner(restored.data));
      const ledger = await ownerRequest("/api/v4/onboarding/account/ledger?limit=100");
      expect(ledger.entries).toHaveLength(1); expect(ledger.entries[0].amount_usd).toBe("26.000000000000");
      await page.evaluate(async sid => { await Promise.all(Array.from({ length: 3 }, () => fetch(`/api/enrolments/confirm?session_id=${sid}`))); }, session.id);
      expect((await ownerRequest("/api/v4/onboarding/account/ledger?limit=100")).entries).toHaveLength(1);
      const providerSession = { ...session, mode: "payment", livemode: false };
      const refund = { id: "re_fixture", amount: 12800, currency: "aud", status: "succeeded" };
      await fetch(base.origin + "/__fixture/stripe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session: providerSession, refunds: [refund] }) });
      await page.evaluate(async sid => { await fetch(`/api/enrolments/confirm?session_id=${sid}`); }, session.id);
      const summary = await ownerRequest("/api/v4/onboarding/account/summary");
      expect(summary.balance_usd).toBe("13.000000000000"); expect(summary.storage.workspaces).toEqual([]);
      expect((await ownerRequest("/api/v4/onboarding/account/ledger?limit=100")).entries).toHaveLength(2);
    } finally { restored.data.fill(0); }
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
    // A returning password member prepares another course with the same owner key.
    const member = await (await s.admin.post("/api/admin/cohorts", { title: "Member course", slug: "member-course", status: "published", priceCents: 25600 })).json();
    await s.app.store.db.update("course_credit_offers", String(member.cohort.id), { offer_version: terms.version });
    await page.goto(origin + "/courses/member-course/enrol");
    await page.locator('[name=creditPassword]').fill("correct horse");
    await page.locator('#enrol-form button[type=submit]').click();
    await page.getByRole("link", { name: "Go to your account" }).click();
    await page.waitForURL("**/account");
    expect((await accountData(page, "/api/me/enrolments")).enrolments.filter((e: any) => e.courseCredit?.status === "verified")).toHaveLength(2);
    expect(await page.evaluate(() => (window as any).extensionCalls)).toEqual([]);
    expect((await accountData(page, "/api/me")).user.npub).toBe(user.npub);
  }, new Uint8Array(32).fill(181));
}, 30000);

const realAdminFixture = process.env.CREDIT_ADMIN_HTTP_FIXTURE;
test.skipIf(!realAdminFixture)("real admin initializes all missing website users with stable retries and preserves funded accounts", async () => {
  const base = new URL(realAdminFixture!);
  if (base.hostname !== "127.0.0.1" || base.protocol !== "http:" || !base.port) throw new Error("Disposable loopback admin fixture required");
  const adminKey = new Uint8Array(32).fill(170), ownerKey = new Uint8Array(32).fill(171);
  const ownerNpub = npubEncode(getPublicKey(ownerKey));
  const adminRequest = (path: string, init = {}) => creditRequest(base.origin, path, localSigner(adminKey), init);
  await expect(creditRequest(base.origin, "/api/v4/admin/hosting-accounts/ensure", localSigner(ownerKey), { method: "POST", body: { owner_npubs: [ownerNpub], idempotency_key: crypto.randomUUID() } })).rejects.toMatchObject({ status: 403 });
  const before = await creditRequest(base.origin, "/api/v4/onboarding/account/summary", localSigner(ownerKey));
  await fixture(async (page, origin, _events, s) => {
    s.app.config.nstack = { baseUrl: base.origin, ownerNpub, appSecret: "unused" };
    s.app.config.adminPubkeys.add(getPublicKey(adminKey));
    await s.app.store.createUser({ npub: ownerNpub, pubkey: getPublicKey(ownerKey), display_name: "Funded fixture" });
    const npubs: string[] = [];
    for (let i = 0; i < 53; i++) {
      const pubkey = getPublicKey(generateSecretKey()), npub = npubEncode(pubkey); npubs.push(npub);
      await s.app.store.createUser({ npub, pubkey, display_name: `Old website user ${i}` });
    }
    const admin = new Client(s.app); await admin.nostrLogin(adminKey);
    await page.context().addCookies([{ name: "amb_session", value: admin.cookie.split("=")[1].split(";")[0], url: origin }]);
    await page.exposeBinding("initializeSign", (_source, t) => finalizeEvent(t, adminKey));
    await page.addInitScript(({ pubkey }) => { (window as any).nostr = { getPublicKey: async () => pubkey, signEvent: (t: any) => (window as any).initializeSign(t) }; }, { pubkey: getPublicKey(adminKey) });
    const attempts: any[] = [];
    let dropped = false;
    await page.route(base.origin + "/api/v4/admin/hosting-accounts/ensure", async route => {
      if (route.request().method() !== "POST") return route.continue();
      attempts.push(route.request().postDataJSON());
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      if (!dropped) { dropped = true; return route.abort("failed"); }
      await route.fulfill({ response });
    });
    await page.goto(origin + "/admin");
    await page.getByRole("tab", { name: "Account balances" }).click();
    const initialize = page.getByRole("button", { name: "Initialize missing credit accounts", exact: true });
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-initialize]')!.disabled);
    await initialize.click();
    await page.waitForFunction(() => document.querySelector('[data-init-status]')?.textContent?.includes("initialization unavailable"));
    await initialize.click();
    await page.waitForFunction(() => document.querySelector('[data-init-status]')?.textContent?.includes("opened or linked"));
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-refresh]')!.disabled);
    expect(attempts.length).toBe(3); expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[0].owner_npubs.length).toBe(50);
    const pageOfAccounts = await adminRequest("/api/v4/admin/hosting-accounts?limit=100&offset=0");
    for (const npub of npubs) expect(pageOfAccounts.accounts.find((a: any) => a.owner_npub === npub)).toMatchObject({ balance_units: "0" });
    const after = await creditRequest(base.origin, "/api/v4/onboarding/account/summary", localSigner(ownerKey));
    expect(after.balance_units).toBe(before.balance_units); expect(after.balance_usd).toBe(before.balance_usd);
    expect(await page.locator('[data-users]').textContent()).not.toContain("No credit account found");
  });
}, 30000);


test("approved offers and capability states remain readable on desktop and mobile", async () => {
  await fixture(async (page, origin, _events, s) => {
    for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      await page.goto(origin);
      const offers = page.locator("#offers");
      expect(await offers.textContent()).toContain("US$50");
      expect(await offers.textContent()).toContain("US$200");
      expect(await offers.textContent()).toContain("up to 5GB");
      expect(await offers.getByRole("button", { name: "Cloud purchase unavailable" }).isDisabled()).toBe(true);
      expect(await offers.getByRole("button", { name: "Overflow purchase unavailable" }).isDisabled()).toBe(true);
      expect(await offers.getByRole("link", { name: "Contact Pete on Nostr" }).getAttribute("href")).toMatch(/^nostr:npub1/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await offers.getByRole("link", { name: "Browse cohorts" }).click();
      expect(new URL(page.url()).pathname).toBe("/courses");
      expect(await page.locator("main").textContent()).toContain("Cloud hosting and agent usage are separate");
    }
    await page.context().addCookies([{ name: "amb_session", value: s.admin.cookie.split("=")[1], url: origin }]);
    await page.goto(origin + "/admin");
    await page.locator("#new-cohort").waitFor();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.locator("#new-cohort").click();
    expect(await page.locator('[name="priceDollars"]').inputValue()).toBe("200.00");
    expect(await page.locator('[name="currency"]').inputValue()).toBe("usd");
    expect(await page.locator('[name="creditOfferVersion"]').count()).toBe(0);
  });
}, 30000);
