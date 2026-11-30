import { afterAll, beforeAll, expect, test } from "bun:test";
import { chromium, type Browser, type Page } from "@playwright/test";
import { setup, stripeKeys } from "./helpers.ts";
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from "nostr-tools/pure";
import { decode, npubEncode, nsecEncode } from "nostr-tools/nip19";
import { decryptNsec, encryptNsec } from "../src/shared/backup.ts";
import { decryptAgentNsec, localSigner } from "../src/shared/nostr-profile.ts";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" }); });
afterAll(async () => { await browser?.close(); });

async function fixture(run: (page: Page, origin: string, events: any[]) => Promise<void>) {
  const s = await setup();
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
    await run(await context.newPage(), server.url.origin, events);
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
  const key = decode(await decryptNsec(backup, "correct horse"));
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
    const restored = decode(await decryptNsec(backup, "correct horse"));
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
