import { summaryHTML } from "../src/client/credits.ts";
import { expect, test } from "bun:test";
import { creditRequest } from "../src/shared/credit-request.ts";
import { localSigner } from "../src/shared/nostr-profile.ts";
import { generateSecretKey, verifyEvent } from "nostr-tools";
import { setup, Client } from "./helpers.ts";

test("credit signing binds exact URL, method, body and human; transport omits cookies and redirects", async () => {
  const signer = localSigner(generateSecretKey());
  const transport = async (url: any, init: any) => {
    expect(url).toBe("https://nstack.example/api/v4/onboarding/account");
    const event = JSON.parse(atob(init.headers.authorization.slice(6)));
    expect(verifyEvent(event)).toBe(true);
    expect(event.pubkey).toBe(await signer.getPublicKey());
    expect(event.tags).toContainEqual(["u", url]);
    expect(event.tags).toContainEqual(["method", "POST"]);
    expect(event.tags).toContainEqual(["payload", new Bun.CryptoHasher("sha256").update(init.body).digest("hex")]);
    expect(init.credentials).toBe("omit"); expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    return Response.json({ account: {} });
  };
  await creditRequest("https://nstack.example", "/api/v4/onboarding/account", signer, { method: "POST", body: {} }, transport as any);
  await expect(creditRequest("https://nstack.example", "https://other.example/api/v4/onboarding/account", signer)).rejects.toThrow("Unsupported credit route");
  await expect(creditRequest("http://other.example", "/api/v4/onboarding/account", signer)).rejects.toThrow("Unsupported NStack host");
  const unrelated = localSigner(generateSecretKey());
  await expect(creditRequest("https://nstack.example", "/api/v4/onboarding/account", { getPublicKey: signer.getPublicKey, signEvent: unrelated.signEvent })).rejects.toThrow("invalid credit authorization");
});

test("admin roster includes users without purchases, pages all records, excludes secrets and denies ordinary sessions", async () => {
  const s = await setup();
  for (let i = 0; i < 54; i++) {
    await s.app.store.createUser({ npub: `npub-test-${i}`, pubkey: `key-${i}`, display_name: `User ${i}`, password_hash: "secret-hash", backup_json: "secret-backup" });
  }
  const first = await (await s.admin.get("/api/admin/users")).json();
  expect(first.users.length).toBe(50); expect(first.has_more).toBe(true);
  const next = await (await s.admin.get(`/api/admin/users?after=${first.next_cursor}`)).json();
  expect(next.has_more).toBe(false);
  expect(new Set([...first.users, ...next.users].map((u: any) => u.id)).size).toBe(55);
  expect(JSON.stringify(first)).not.toContain("secret-");
  expect((await s.anon().get("/api/admin/users")).status).toBe(401);
  const ordinary = new Client(s.app); await ordinary.nostrLogin(generateSecretKey());
  expect((await ordinary.get("/api/admin/users")).status).toBe(403);
  expect((await s.admin.get("/api/admin/users?after=bad")).status).toBe(400);
});


test("balance presentation uses the backend's actual nondecimal tariff scale and preserves tiny USD projections", () => {
  const html = summaryHTML({ version: 1, currency: "USD", balance_usd: "26.000000000000", storage: { currency: "USD", units_per_usd: "144000000000", balances: {
    purchased_usd: "26.000000000000", promo_units: "144000000000", protected_storage_usd: "5.000000000000", agent_available_usd: "0.000000000006", agent_holds: { registered: true, units: "720000000000" },
  } } });
  expect(html).toContain("USD 26.00"); expect(html).toContain("USD 1.00"); expect(html).toContain("USD 5.00"); expect(html).toContain("USD 0.000000000006"); expect(html).not.toContain("Unsupported units");
});
