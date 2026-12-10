// Real cross-service test: website commerce -> actual ambulando-ai binary -> disposable PostgreSQL.
// Run via services/ai/scripts/website-integration.sh (skipped otherwise). Synthetic keys, test-mode Stripe doubles.
import { describe, expect, test } from "bun:test";
import { decode } from "nostr-tools/nip19";
import { AiLedger } from "../src/ai-ledger.ts";
import { keyProof, nip49Backup, opaqueRegister } from "../src/shared/credentials.ts";
import { signStripePayload } from "../src/stripe.ts";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { npubEncode, nsecEncode } from "nostr-tools/nip19";
import { newNstack, setup } from "./helpers.ts";

const base = process.env.AI_SERVICE_FIXTURE, appNsec = process.env.AI_FIXTURE_APP_NSEC;

describe.skipIf(!base || !appNsec)("website commerce against the real AI ledger", () => {
  test("subscription and top-up allocate once each in the real ledger; replays and redelivery do not", async () => {
    const appSk = decode(appNsec!).data as Uint8Array;
    const ns = newNstack(undefined, appSk);
    const ledger = new AiLedger(base!, appNsec!);
    const s = await setup({ shared: ns, aiLedger: ledger });
    await s.admin.put("/api/admin/stripe", { secretKey: "sk_test_abcdefgh123", publishableKey: "pk_test_abcdefgh123", webhookSecret: "whsec_testsecret1" });
    const c = s.anon();
    const sk = generateSecretKey();
    const npub = npubEncode(getPublicKey(sk));
    const post = async (p: string, b: unknown) => (await c.post(p, b)).json() as any;
    const reg = await opaqueRegister(post, "real@example.com", "pw local only");
    const { challenge } = (await (await c.get("/api/auth/challenge")).json()) as any;
    expect((await c.post("/api/auth/signup", { displayName: "Real", identifier: "real@example.com", ...reg, backup: nip49Backup(sk, "pw local only"), proof: keyProof(sk, challenge, "signup") })).status).toBe(200);

    const before: any = await (await c.get("/api/ai/account")).json();
    expect(before.projection.available.display).toBe("USD 0.00");
    expect(before.projection.admission.state).toBe("insufficient_credit");

    const { attemptId } = (await (await c.post("/api/cloud/setup", {})).json()) as any;
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `setup:${attemptId}`)!;
    const { invId } = s.stripe.paySubscription(cs.id);
    const v: any = await (await c.get(`/api/cloud/setup/${attemptId}`)).json();
    expect(v.ai.state).toBe("done");
    expect(v.workspace.state).toBe("blocked");
    for (let i = 0; i < 3; i++) {
      const raw = JSON.stringify({ id: `evt_${i}`, type: "invoice.paid", data: { object: { id: invId } } });
      expect((await s.anon().req("POST", "/api/stripe/webhook", raw, { "content-type": "application/json", "stripe-signature": signStripePayload(raw, "whsec_testsecret1") })).status).toBe(200);
    }
    const { topupId } = (await (await c.post("/api/ai/topups", { amountCents: 2500 })).json()) as any;
    const tcs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `topup:${topupId}`)!;
    s.stripe.pay(tcs.id);
    expect(((await (await c.get(`/api/ai/topups/${topupId}`)).json()) as any).state).toBe("credited");
    await c.get(`/api/ai/topups/${topupId}`);

    const after: any = await (await c.get("/api/ai/account")).json();
    expect(after.projection.available.display).toBe("USD 75.00");
    expect(after.projection.monthly_included.display).toBe("USD 50.00");
    expect(after.projection.purchased.display).toBe("USD 25.00");
    expect(after.projection.admission.state).toBe("ok");
    expect(after.projection.owner.npub).toBe(npub);

    // A refunded top-up is reversed once in the real ledger (unspent credit removed); redelivery changes nothing.
    const ch = s.stripe.refund({ sessionId: tcs.id }, [2500]);
    for (let i = 0; i < 2; i++) {
      const raw = JSON.stringify({ id: `evt_refund_${i}`, type: "charge.refunded", data: { object: { id: ch } } });
      expect((await s.anon().req("POST", "/api/stripe/webhook", raw, { "content-type": "application/json", "stripe-signature": signStripePayload(raw, "whsec_testsecret1") })).status).toBe(200);
    }
    const refunded: any = await (await c.get("/api/ai/account")).json();
    expect(refunded.projection.purchased.display).toBe("USD 0.00");
    expect(refunded.projection.available.display).toBe("USD 50.00");

    // Directly replaying an allocation with different terms is refused by the real ledger.
    const acct = await ledger.ensureAccount(npub);
    await expect(ledger.allocate({ source_ref: `stripe:checkout:${tcs.id}:ai`, account_id: acct.account_id, kind: "purchased", amount_cents: 5000, evidence: { mode: "test" } })).rejects.toThrow();
    // Live evidence cannot mint credit in a test-mode ledger.
    await expect(ledger.allocate({ source_ref: "forged", account_id: acct.account_id, kind: "purchased", amount_cents: 2500, evidence: { mode: "live" } })).rejects.toThrow();
    // A non-allocator key is refused.
    await expect(new AiLedger(base!, nsecEncode(generateSecretKey())).projection(npub)).rejects.toMatchObject({ status: 403 });
  }, 30000);
});
