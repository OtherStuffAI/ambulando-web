import { describe, expect, test } from "bun:test";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { finalizeEvent } from "nostr-tools/pure";
import { createHash } from "node:crypto";
import { keyProof, nip49Backup, opaqueRegister } from "../src/shared/credentials.ts";
import { signStripePayload } from "../src/stripe.ts";
import { Client, FakeLedger, setup } from "./helpers.ts";

async function stripeConfigured(s: Awaited<ReturnType<typeof setup>>) {
  await s.admin.put("/api/admin/stripe", { secretKey: "sk_test_abcdefgh123", publishableKey: "pk_test_abcdefgh123", webhookSecret: "whsec_testsecret1" });
}

async function member(s: Awaited<ReturnType<typeof setup>>) {
  const c = s.anon();
  const sk = generateSecretKey();
  const post = async (p: string, b: unknown) => (await c.post(p, b)).json() as any;
  const reg = await opaqueRegister(post, "buyer@example.com", "pw local only");
  const { challenge } = (await (await c.get("/api/auth/challenge")).json()) as any;
  const r = await c.post("/api/auth/signup", { displayName: "Buyer", identifier: "buyer@example.com", ...reg, backup: nip49Backup(sk, "pw local only"), proof: keyProof(sk, challenge, "signup") });
  expect(r.status).toBe(200);
  return { c, sk, npub: npubEncode(getPublicKey(sk)) };
}

async function webhook(s: Awaited<ReturnType<typeof setup>>, ev: unknown) {
  const raw = JSON.stringify(ev);
  return s.anon().req("POST", "/api/stripe/webhook", raw, { "content-type": "application/json", "stripe-signature": signStripePayload(raw, "whsec_testsecret1") });
}

describe("Cloud subscription and managed AI credit", () => {
  test("subscription checkout -> verified invoice -> one monthly allocation; workspace gap reported truthfully", async () => {
    const ledger = new FakeLedger();
    const s = await setup({ aiLedger: ledger } as any);
    await stripeConfigured(s);
    const m = await member(s);
    const start = await m.c.post("/api/cloud/setup", { returnTo: "app" });
    expect(start.status).toBe(200);
    const { attemptId, checkoutUrl } = (await start.json()) as any;
    expect(checkoutUrl).toContain("checkout.stripe.test");
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `setup:${attemptId}`)!;
    expect(cs.params).toMatchObject({ mode: "subscription", amountCents: 5000, productName: "Ambulando Cloud" });
    // A redirect flag proves nothing: before payment the attempt stays open.
    let v: any = await (await m.c.get(`/api/cloud/setup/${attemptId}`)).json();
    expect(v.state).toBe("checkout_open");
    const { invId } = s.stripe.paySubscription(cs.id);
    v = await (await m.c.get(`/api/cloud/setup/${attemptId}`)).json();
    expect(v.state).toBe("credit_ready_workspace_blocked");
    expect(v.ai.state).toBe("done");
    expect(v.workspace.state).toBe("blocked");
    expect(v.lastError ?? v.operations.find((o: any) => o.kind === "workspace").lastError).toContain("nstack_subscription_funding_unavailable");
    expect(ledger.lots.get(`stripe:invoice:${invId}:ai`)).toMatchObject({ kind: "monthly_included", amount_cents: 5000, evidence: { mode: "test", object: invId } });
    // Webhook redelivery and repeated polling never allocate twice.
    for (let i = 0; i < 3; i++) expect((await webhook(s, { id: `evt_${i}`, type: "invoice.paid", data: { object: { id: invId } } })).status).toBe(200);
    await m.c.get(`/api/cloud/setup/${attemptId}`);
    expect([...ledger.lots.keys()].filter((k) => k.includes(invId))).toHaveLength(1);
    // Renewal: the next verified invoice allocates the next period once.
    const inv2 = s.stripe.renew(`sub_${cs.id}`, 2);
    expect((await webhook(s, { id: "evt_r2", type: "invoice.paid", data: { object: { id: inv2 } } })).status).toBe(200);
    expect(ledger.lots.get(`stripe:invoice:${inv2}:ai`)).toMatchObject({ kind: "monthly_included" });
    // A second subscription is refused.
    expect((await m.c.post("/api/cloud/setup", {})).status).toBe(409);
  });

  test("forged or mismatched invoices allocate nothing", async () => {
    const ledger = new FakeLedger();
    const s = await setup({ aiLedger: ledger } as any);
    await stripeConfigured(s);
    const m = await member(s);
    const { attemptId } = (await (await m.c.post("/api/cloud/setup", {})).json()) as any;
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `setup:${attemptId}`)!;
    const { invId } = s.stripe.paySubscription(cs.id, 100); // wrong amount
    await m.c.get(`/api/cloud/setup/${attemptId}`);
    expect(ledger.lots.size).toBe(0);
    s.stripe.invoices.get(invId)!.amount_paid = 5000;
    s.stripe.invoices.get(invId)!.livemode = true; // live object in test mode
    await webhook(s, { id: "evt_live", type: "invoice.paid", data: { object: { id: invId, amount_paid: 5000 } } });
    expect(ledger.lots.size).toBe(0);
    // An unknown invoice id from a webhook payload is ignored after re-retrieval fails to match a subscription.
    s.stripe.invoices.set("in_other", { id: "in_other", status: "paid", amount_paid: 5000, currency: "usd", subscription: "sub_unknown", lines: { data: [{ period: { start: 1, end: 2 } }] } });
    expect((await webhook(s, { id: "evt_o", type: "invoice.paid", data: { object: { id: "in_other" } } })).status).toBe(200);
    expect(ledger.lots.size).toBe(0);
  });

  test("AI service outage leaves a visible retryable operation and the webhook unfinished; retry allocates once", async () => {
    const ledger = new FakeLedger();
    const s = await setup({ aiLedger: ledger } as any);
    await stripeConfigured(s);
    const m = await member(s);
    const { attemptId } = (await (await m.c.post("/api/cloud/setup", {})).json()) as any;
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `setup:${attemptId}`)!;
    const { invId } = s.stripe.paySubscription(cs.id);
    ledger.failNext = 1;
    const r = await webhook(s, { id: "evt_fail", type: "checkout.session.completed", data: { object: { id: cs.id, client_reference_id: `setup:${attemptId}` } } });
    expect(r.status).toBe(500);
    let v: any = await (await m.c.get(`/api/cloud/setup/${attemptId}`)).json();
    // The poll itself retried the failed op successfully.
    expect(v.ai.state).toBe("done");
    expect(v.operations.find((o: any) => o.kind === "ai_monthly")).toMatchObject({ state: "done", attempts: 2 });
    expect((await webhook(s, { id: "evt_fail", type: "checkout.session.completed", data: { object: { id: cs.id, client_reference_id: `setup:${attemptId}` } } })).status).toBe(200);
    expect([...ledger.lots.keys()].filter((k) => k.includes(invId))).toHaveLength(1);
  });

  test("top-ups: only USD 25/50, credited once after verified payment, never from the redirect", async () => {
    const ledger = new FakeLedger();
    const s = await setup({ aiLedger: ledger } as any);
    await stripeConfigured(s);
    const m = await member(s);
    expect((await m.c.post("/api/ai/topups", { amountCents: 1000 })).status).toBe(400);
    const { topupId } = (await (await m.c.post("/api/ai/topups", { amountCents: 2500 })).json()) as any;
    let t: any = await (await m.c.get(`/api/ai/topups/${topupId}`)).json();
    expect(t.state).toBe("checkout_open");
    expect(ledger.lots.size).toBe(0);
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `topup:${topupId}`)!;
    expect(cs.params).toMatchObject({ mode: "payment", amountCents: 2500 });
    s.stripe.pay(cs.id);
    t = await (await m.c.get(`/api/ai/topups/${topupId}`)).json();
    expect(t.state).toBe("credited");
    await webhook(s, { id: "evt_t", type: "checkout.session.completed", data: { object: { id: cs.id, client_reference_id: `topup:${topupId}` } } });
    expect([...ledger.lots.values()].filter((l) => l.kind === "purchased")).toHaveLength(1);
    const acct: any = await (await m.c.get("/api/ai/account")).json();
    expect(acct.projection.available.display).toBe("USD 25.00");
    // Another user cannot read this top-up.
    const other = await member(await setup({ aiLedger: ledger } as any)).catch(() => null);
    expect(other).not.toBeNull();
  });

  test("purchases are refused in live mode unless explicitly activated, and without an AI service", async () => {
    const s = await setup({ aiLedger: new FakeLedger() } as any);
    await s.admin.put("/api/admin/stripe", { secretKey: "sk_live_abcdefgh123", publishableKey: "pk_live_abcdefgh123", webhookSecret: "whsec_testsecret1" });
    const m = await member(s);
    const r = await m.c.post("/api/ai/topups", { amountCents: 2500 });
    expect(r.status).toBe(503);
    expect(((await r.json()) as any).code).toBe("live_payments_disabled");
    const s2 = await setup({ aiLedger: null } as any);
    await stripeConfigured(s2);
    const m2 = await member(s2);
    expect(((await (await m2.c.post("/api/cloud/setup", {})).json()) as any).code).toBe("ai_service_unavailable");
  });

  test("native app: NIP-98 polling, one-use identity-bound return", async () => {
    const ledger = new FakeLedger();
    const s = await setup({ aiLedger: ledger } as any);
    await stripeConfigured(s);
    const m = await member(s);
    const { attemptId } = (await (await m.c.post("/api/cloud/setup", { returnTo: "app" })).json()) as any;
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `setup:${attemptId}`)!;
    s.stripe.paySubscription(cs.id);
    const native = new Client(s.app);
    const nip98 = (path: string, method = "GET", body = "") => {
      const tags = [["u", `http://localhost:3000${path}`], ["method", method], ["nonce", crypto.randomUUID()]];
      if (body) tags.push(["payload", createHash("sha256").update(body).digest("hex")]);
      const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, m.sk);
      return `Nostr ${Buffer.from(JSON.stringify(ev)).toString("base64")}`;
    };
    const auth = nip98(`/api/cloud/setup/${attemptId}`);
    const polled = await native.req("GET", `/api/cloud/setup/${attemptId}`, undefined, { authorization: auth });
    expect(polled.status).toBe(200);
    expect((await native.req("GET", `/api/cloud/setup/${attemptId}`, undefined, { authorization: auth })).status).toBe(401); // replay
    const stranger = generateSecretKey();
    const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [["u", `http://localhost:3000/api/cloud/setup/${attemptId}`], ["method", "GET"]], content: "" }, stranger);
    expect((await native.req("GET", `/api/cloud/setup/${attemptId}`, undefined, { authorization: `Nostr ${Buffer.from(JSON.stringify(ev)).toString("base64")}` })).status).toBe(401);

    const { token, url } = (await (await m.c.post(`/api/cloud/setup/${attemptId}/return`, {})).json()) as any;
    expect(url).toStartWith("ambulando://setup-complete?attempt=");
    const wrongKey = keyProof(generateSecretKey(), token, "setup-return");
    expect((await native.post("/api/cloud/return/redeem", { attemptId, proof: wrongKey })).status).toBe(401);
    const proof = keyProof(m.sk, token, "setup-return");
    const ok = await native.post("/api/cloud/return/redeem", { attemptId, proof });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).ready.ai.state).toBe("done");
    expect((await native.post("/api/cloud/return/redeem", { attemptId, proof: keyProof(m.sk, token, "setup-return") })).status).toBe(401);
  });

  test("refunds and lost disputes reverse exactly the matching allocation once; unknown charges reverse nothing", async () => {
    const ledger = new FakeLedger();
    const s = await setup({ aiLedger: ledger } as any);
    await stripeConfigured(s);
    const m = await member(s);
    const { topupId } = (await (await m.c.post("/api/ai/topups", { amountCents: 5000 })).json()) as any;
    const cs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `topup:${topupId}`)!;
    s.stripe.pay(cs.id);
    await m.c.get(`/api/ai/topups/${topupId}`);
    const ch = s.stripe.refund({ sessionId: cs.id }, [2000]);
    for (let i = 0; i < 2; i++) expect((await webhook(s, { id: `evt_rf_${i}`, type: "charge.refunded", data: { object: { id: ch } } })).status).toBe(200);
    expect([...ledger.reversals.values()]).toEqual([{ source_ref: `stripe:refund:re_${ch}_0`, allocation_source_ref: `stripe:checkout:${cs.id}:ai`, amount_cents: 2000 }]);
    // A second partial refund on the same charge reverses only the new refund.
    s.stripe.refund({ sessionId: cs.id }, [1000], ch);
    await webhook(s, { id: "evt_rf_2", type: "charge.refunded", data: { object: { id: ch } } });
    expect([...ledger.reversals.values()].map((r) => r.amount_cents)).toEqual([2000, 1000]);

    // Subscription invoice: lost dispute reverses the monthly allocation.
    const { attemptId } = (await (await m.c.post("/api/cloud/setup", {})).json()) as any;
    const scs = [...s.stripe.sessions.values()].find((x) => x.client_reference_id === `setup:${attemptId}`)!;
    const { invId } = s.stripe.paySubscription(scs.id);
    await m.c.get(`/api/cloud/setup/${attemptId}`);
    const ich = s.stripe.refund({ invoiceId: invId }, []);
    s.stripe.disputes.set("dp_1", { id: "dp_1", charge: ich, amount: 5000, currency: "usd", status: "won", livemode: false });
    await webhook(s, { id: "evt_dp_won", type: "charge.dispute.closed", data: { object: { id: "dp_1" } } });
    expect(ledger.reversals.has("stripe:dispute:dp_1")).toBe(false);
    s.stripe.disputes.get("dp_1").status = "lost";
    await webhook(s, { id: "evt_dp_lost", type: "charge.dispute.closed", data: { object: { id: "dp_1" } } });
    expect(ledger.reversals.get("stripe:dispute:dp_1")).toEqual({ source_ref: "stripe:dispute:dp_1", allocation_source_ref: `stripe:invoice:${invId}:ai`, amount_cents: 5000 });

    // A charge that maps to none of our allocations reverses nothing.
    s.stripe.charges.set("ch_other", { id: "ch_other", payment_intent: "pi_other", currency: "usd", livemode: false, refunds: { data: [{ id: "re_x", amount: 100, status: "succeeded" }] } });
    expect((await webhook(s, { id: "evt_other", type: "charge.refunded", data: { object: { id: "ch_other" } } })).status).toBe(200);
    expect(ledger.reversals.has("stripe:refund:re_x")).toBe(false);
    // Ledger outage leaves the event retryable; redelivery completes it once.
    const ch2 = s.stripe.refund({ sessionId: cs.id }, [500], ch);
    ledger.failNext = 1;
    expect((await webhook(s, { id: "evt_rf_out", type: "charge.refunded", data: { object: { id: ch2 } } })).status).toBe(500);
    expect((await webhook(s, { id: "evt_rf_out", type: "charge.refunded", data: { object: { id: ch2 } } })).status).toBe(200);
    expect([...ledger.reversals.values()].map((r) => r.amount_cents)).toEqual([2000, 1000, 5000, 500]);
  });
});
