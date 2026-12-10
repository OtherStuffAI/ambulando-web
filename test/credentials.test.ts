import { describe, expect, test } from "bun:test";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { createApp } from "../src/app.ts";
import { DEFAULT_KSF, decryptBackup, keyProof, nip49Backup, opaqueLogin, opaqueRegister } from "../src/shared/credentials.ts";
import { Client, setup, signupBody } from "./helpers.ts";

const PASSWORD = "local only horse battery";

/** Wraps a Client so every request body is recorded; tests assert the password never appears on the wire. */
function recording(c: Client) {
  const bodies: string[] = [];
  const post = async (path: string, body: unknown) => {
    bodies.push(JSON.stringify(body));
    const res = await c.post(path, body);
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), { status: res.status, data });
    return data;
  };
  return { post, bodies };
}

async function challenge(c: Client) {
  return ((await (await c.get("/api/auth/challenge")).json()) as any).challenge as string;
}

async function opaqueSignup(c: Client, identifier = "pat@example.com", password = PASSWORD) {
  const sk = generateSecretKey();
  const r = recording(c);
  const reg = await opaqueRegister(r.post, identifier, password);
  const backup = nip49Backup(sk, password);
  const proof = keyProof(sk, await challenge(c), "signup");
  const res = await r.post("/api/auth/signup", { displayName: "Pat", identifier, ...reg, backup, proof });
  return { sk, npub: npubEncode(getPublicKey(sk)), res, bodies: r.bodies };
}

describe("password-local accounts (OPAQUE + NIP-49)", () => {
  test("signup and login never send the password and restore the key locally", async () => {
    const s = await setup({ config: { legacyPasswordSignup: false } });
    const a = await opaqueSignup(s.anon());
    expect(a.res.user.credentialScheme).toBe("opaque");
    expect(a.res.user.hasPassword).toBe(false);
    const other = s.anon();
    const r = recording(other);
    const login = await opaqueLogin(r.post, "PAT@example.com".toLowerCase(), PASSWORD);
    expect(login.user.npub).toBe(a.npub);
    expect(login.backup.scheme).toBe("nip49");
    const sk = await decryptBackup(login.backup, PASSWORD, a.npub);
    expect(Buffer.from(sk).equals(Buffer.from(a.sk))).toBe(true);
    await expect(decryptBackup(login.backup, "wrong", a.npub)).rejects.toThrow();
    // Session works and the authenticated backup route returns the same ciphertext.
    expect(((await (await other.get("/api/me/backup")).json()) as any).backup.ncryptsec).toBe(login.backup.ncryptsec);
    for (const b of [...a.bodies, ...r.bodies]) expect(b).not.toContain(PASSWORD);
    // Stored rows hold no password material or plaintext key.
    const rows = JSON.stringify([...s.fake.rows("users"), ...s.fake.rows("credentials")]);
    expect(rows).not.toContain(PASSWORD);
    expect(s.fake.rows("users").find((u) => u.npub === a.npub)!.password_hash).toBeNull();
  });

  test("wrong password and unknown user fail identically", async () => {
    const s = await setup({ config: { legacyPasswordSignup: false } });
    await opaqueSignup(s.anon());
    const starts: any[] = [];
    for (const [id, pw] of [["pat@example.com", "wrong password"], ["nobody@example.com", PASSWORD]]) {
      const c = s.anon();
      const post = async (path: string, body: unknown) => {
        const res = await c.post(path, body);
        const data: any = await res.json();
        if (path.endsWith("/start")) starts.push(data);
        if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
        return data;
      };
      await expect(opaqueLogin(post, id, pw)).rejects.toThrow("Incorrect username or password");
    }
    expect(Object.keys(starts[0]).sort()).toEqual(Object.keys(starts[1]).sort());
    expect(starts[0].loginResponse.length).toBe(starts[1].loginResponse.length);
    expect(starts[0].ksf).toBe(starts[1].ksf);
    // A forged finish for an unknown login id is the same 401.
    const res = await s.anon().post("/api/auth/opaque/login/finish", { loginId: "nope", finishLoginRequest: "x".repeat(100) });
    expect(res.status).toBe(401);
  });

  test("key possession proof must be fresh, single-use, purpose-bound and from the account key", async () => {
    const s = await setup({ config: { legacyPasswordSignup: false } });
    const c = s.anon();
    const r = recording(c);
    const sk = generateSecretKey();
    const reg = await opaqueRegister(r.post, "kim@example.com", PASSWORD);
    const backup = nip49Backup(sk, PASSWORD);
    const other = generateSecretKey();
    const ch = await challenge(c);
    expect((await c.post("/api/auth/signup", { displayName: "Kim", identifier: "kim@example.com", ...reg, backup, proof: keyProof(other, ch, "signup") })).status).toBe(401);
    expect((await c.post("/api/auth/signup", { displayName: "Kim", identifier: "kim@example.com", ...reg, backup, proof: keyProof(sk, await challenge(c), "credentials") })).status).toBe(401);
    const good = keyProof(sk, await challenge(c), "signup");
    expect((await c.post("/api/auth/signup", { displayName: "Kim", identifier: "kim@example.com", ...reg, backup, proof: good })).status).toBe(200);
    expect((await s.anon().post("/api/auth/signup", { displayName: "Kim", identifier: "kim2@example.com", ...reg, backup, proof: good })).status).toBe(401);
    // Malformed backups are refused before anything is stored.
    expect((await s.anon().post("/api/auth/signup", { displayName: "X", identifier: "x@example.com", ...reg, backup: { ...backup, ncryptsec: "ncryptsec1abc" }, proof: keyProof(sk, await challenge(c), "signup") })).status).toBe(400);
  });

  test("retired legacy password signup returns 410 and sends nothing to Stripe", async () => {
    const s = await setup({ config: { legacyPasswordSignup: false } });
    const cohort = ((await (await s.admin.post("/api/admin/cohorts", { title: "C", priceCents: 0, capacity: 5, status: "published" })).json()) as any).cohort;
    const res = await s.anon().post(`/api/courses/${cohort.slug}/enrol`, (await signupBody()).body);
    expect(res.status).toBe(410);
    expect(s.stripe.created).toBe(0);
  });
});

describe("legacy password account migration (password stays on the device)", () => {
  async function legacyAccount() {
    const s = await setup({ config: { legacyPasswordSignup: true } });
    const cohort = ((await (await s.admin.post("/api/admin/cohorts", { title: "Free", priceCents: 0, capacity: 5, status: "published" })).json()) as any).cohort;
    const { body, npub, nsec } = await signupBody({}, PASSWORD);
    const c = s.anon();
    expect((await c.post(`/api/courses/${cohort.slug}/enrol`, body)).status).toBe(200);
    return { s, c, npub, nsec };
  }

  async function migrate(c: Client, npub: string, expectedRevision = 0) {
    const r = recording(c);
    const { backup } = (await (await c.get("/api/me/backup")).json()) as any;
    const sk = await decryptBackup(backup, PASSWORD, npub);
    const reg = await opaqueRegister(r.post, "sam@example.com", PASSWORD);
    const res = await c.put("/api/me/credentials", { ...reg, backup: nip49Backup(sk, PASSWORD), proof: keyProof(sk, await challenge(c), "credentials"), expectedRevision });
    return { res, bodies: r.bodies, sk };
  }

  test("an existing session migrates without sending the password; legacy login then stops working", async () => {
    const { s, c, npub } = await legacyAccount();
    const { res, bodies } = await migrate(c, npub);
    expect(res.status).toBe(200);
    const j: any = await res.json();
    expect(j.user.credentialScheme).toBe("opaque");
    expect(j.credential.revision).toBe(1);
    for (const b of bodies) expect(b).not.toContain(PASSWORD);
    expect((await s.anon().post("/api/auth/login", { identifier: "sam@example.com", password: PASSWORD })).status).toBe(401);
    const login = await opaqueLogin(recording(s.anon()).post, "sam@example.com", PASSWORD);
    expect(login.user.npub).toBe(npub);
    expect(login.backup.scheme).toBe("nip49");
    // Replaying the same expected revision conflicts instead of silently overwriting.
    expect((await migrate(c, npub, 0)).res.status).toBe(409);
  });

  test("a Nostr challenge sign-in (key possession) can migrate too", async () => {
    const { s, npub, nsec } = await legacyAccount();
    const { decode } = await import("nostr-tools/nip19");
    const sk = decode(nsec).data as Uint8Array;
    const fresh = s.anon();
    expect((await fresh.nostrLogin(sk)).res.status).toBe(200);
    expect((await migrate(fresh, npub)).res.status).toBe(200);
  });

  test("if hash removal fails after the credential is stored, the legacy route is still refused", async () => {
    const { s, c, npub } = await legacyAccount();
    s.fake.beforeMutation = (what) => { if (what === "update:users") throw new Error("injected users update failure"); };
    const { res } = await migrate(c, npub);
    s.fake.beforeMutation = undefined;
    // The credential row exists, so OPAQUE works and legacy is refused, even though the hash remains.
    expect(s.fake.rows("credentials").length).toBe(1);
    expect([200, 500, 503]).toContain(res.status);
    expect((await s.anon().post("/api/auth/login", { identifier: "sam@example.com", password: PASSWORD })).status).toBe(401);
    expect((await opaqueLogin(recording(s.anon()).post, "sam@example.com", PASSWORD)).user.npub).toBe(npub);
  });

  test("admin credential readiness counts accounts that still depend on a server-checked password", async () => {
    const { s, c, npub } = await legacyAccount();
    const before: any = await (await s.admin.get("/api/admin/credential-readiness")).json();
    expect(before).toMatchObject({ legacy_password_only: 1, legacy_with_live_session: 1, opaque: 0 });
    expect((await s.anon().get("/api/admin/credential-readiness")).status).toBe(401);
    expect((await c.get("/api/admin/credential-readiness")).status).toBe(403);
    await migrate(c, npub);
    const after: any = await (await s.admin.get("/api/admin/credential-readiness")).json();
    expect(after).toMatchObject({ legacy_password_only: 0, opaque: 1 });
  });

  test("unmigrated legacy accounts get no password fallback hint; email recovery is truthfully unavailable", async () => {
    const { s } = await legacyAccount();
    const start: any = await (await s.anon().post("/api/auth/opaque/login/start", { identifier: "sam@example.com", startLoginRequest: (await import("@serenity-kit/opaque")).client.startLogin({ password: PASSWORD }).startLoginRequest })).json();
    expect(start.legacyFallback).toBeUndefined();
    expect(Object.keys(start).sort()).toEqual(["ksf", "loginId", "loginResponse"]);
    for (const identifier of ["sam@example.com", "nobody@example.com"]) {
      const r = await s.anon().post("/api/auth/recovery/request", { identifier });
      expect(r.status).toBe(503);
      expect(((await r.json()) as any).code).toBe("email_recovery_unavailable");
    }
    // Nothing about the legacy account changed.
    expect(s.fake.rows("users").find((u) => u.username === "sam@example.com")!.password_hash).toBeTruthy();
  });

  test("a wrong APP_SECRET_KEY disables OPAQUE routes without taking the site down or replacing the setup", async () => {
    const { s } = await legacyAccount();
    const before = s.fake.rows("settings").find((r) => r.id === "opaque_server_setup")!.value;
    const wrong = await createApp({ nstack: s.nstack.nstack, config: { adminNpubs: [], secretKey: "other" }, stripeFactory: s.stripe.factory });
    const c = new Client(wrong);
    expect((await c.get("/health")).status).toBe(200);
    expect((await c.post("/api/auth/opaque/login/start", { identifier: "sam@example.com", startLoginRequest: "x" })).status).toBe(503);
    expect(s.fake.rows("settings").find((r) => r.id === "opaque_server_setup")!.value).toBe(before);
    expect(DEFAULT_KSF).toBe("memory-constrained");
  });
});
