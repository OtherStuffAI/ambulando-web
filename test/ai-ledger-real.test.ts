// Real cross-service test: website commerce -> actual ambulando-ai binary -> disposable PostgreSQL.
// Run via services/ai/scripts/website-integration.sh (skipped otherwise). Synthetic keys, test-mode Stripe doubles.
import { afterEach, describe, expect, test } from "bun:test";
import { decode } from "nostr-tools/nip19";
import { PostgresDb } from "../src/postgres.ts";
import { AiLedger } from "../src/ai-ledger.ts";
import { keyProof, nip49Backup, opaqueRegister } from "../src/shared/credentials.ts";
import { signStripePayload } from "../src/stripe.ts";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { npubEncode, nsecEncode } from "nostr-tools/nip19";
import { newNstack, setup } from "./helpers.ts";

const base = process.env.AI_SERVICE_FIXTURE, appNsec = process.env.AI_FIXTURE_APP_NSEC;

const pgPort = process.env.AI_FIXTURE_PG_PORT;

describe.skipIf(!base || !appNsec || !pgPort)("website commerce against the real AI ledger", () => {
  let admin: PostgresDb | undefined;
  let closeWeb: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeWeb?.();
    await admin?.close();
  });
  test("NStack store supports signed usage without enabling commerce", async () => {
    const secret = process.env.AI_FIXTURE_REPORT_NSEC!;
    const s = await setup({ aiLedger: null, config: { webStore: "nstack", aiReportUrl: base, aiReportSecret: secret } });
    closeWeb = s.app.close;
    const report: any = await (await s.admin.get("/api/ai/usage")).json();
    expect(report.owner).toEqual({ kind: "person", npub: s.adminNpub });
    expect(report.available).toBe("0");
    expect((await s.admin.get("/api/admin/ai/usage")).status).toBe(200);
    const analytics = await s.admin.get("/api/admin/ai/usage?analytics=true&days=30");
    expect(analytics.status).toBe(200);
    expect(analytics.headers.get("cache-control")).toBe("no-store");
    expect(await analytics.json()).toEqual({
      total: {
        calls: 0, input: null, output: null, retail: "0", cost: "0", margin: "0",
        paid_calls: 0, waived_calls: 0, pending: 0, written_off: 0, missing: 0,
        paid_cost: "0", waived_cost: "0", paid_off_ratio: 0, paid_2x_variance: "0", mismatches: 0,
      },
      models: [], daily: [], requests: [], next_cursor: null,
    });
    const filters = new URLSearchParams({
      analytics: "true", days: "0", from: "2024-02-29", to: "2024-02-29",
      sort: "margin", dir: "asc", q: "Test%_&+", status: "paid",
    });
    const filtered = await s.admin.get("/api/admin/ai/usage?" + filters);
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toMatchObject({ total: { calls: 0 }, requests: [], next_cursor: null });
    await expect(new AiLedger(base!, secret).ensureAccount(s.adminNpub)).rejects.toMatchObject({ status: 403 });
    await expect(new AiLedger(base!, appNsec!).operatorUsage(null)).rejects.toMatchObject({ status: 403 });
  });
  test("subscription and top-up allocate once each in the real ledger; replays and redelivery do not", async () => {
    const appSk = decode(appNsec!).data as Uint8Array;
    const ns = newNstack(undefined, appSk);
    const ledger = new AiLedger(base!, appNsec!);
    if (!/^\d+$/.test(pgPort!)) throw new Error("Invalid test cluster port");
    const db = admin = new PostgresDb(`postgres://postgres@127.0.0.1:${pgPort}/web_ai_fixture`);
    await db.initialize();
    await db.transaction(tx => tx.markReady(ns.nstack.appNpub, ns.owner));
    // Web has its own schema. Ledger writes must still use the signed service API.
    await db.sql`CREATE ROLE web_fixture LOGIN`;
    await db.sql`GRANT USAGE ON SCHEMA ambulando_web TO web_fixture`;
    await db.sql`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ambulando_web TO web_fixture`;
    await db.sql`REVOKE INSERT, UPDATE, DELETE ON ambulando_web._cutover, ambulando_web._schema_migrations FROM web_fixture`;
    const s = await setup({ shared: ns, aiLedger: ledger, config: {
      aiReportUrl: base, aiReportSecret: process.env.AI_FIXTURE_REPORT_NSEC,
      webStore: "postgres", webDatabaseUrl: `postgres://web_fixture@127.0.0.1:${pgPort}/web_ai_fixture`,
    } });
    closeWeb = s.app.close;
    expect(s.app.store.db).toBeInstanceOf(PostgresDb);
    const [permissions] = await db.sql`SELECT has_table_privilege('web_fixture', 'public.lots', 'UPDATE') AS can_update`;
    expect(permissions.can_update).toBe(false);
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

    // Join actual Web receipts and ledger history across schemas in the same disposable database.
    const allocations = await db.sql`
      SELECT o.id, l.kind, l.remaining::text AS remaining
      FROM ambulando_web.payment_ops o JOIN public.lots l USING (source_ref)
      WHERE o.state = 'done' AND o.kind IN ('ai_monthly','ai_topup') ORDER BY l.kind`;
    expect([...allocations]).toEqual([
      { id: invId + ":ai", kind: "monthly_included", remaining: "50000000000000" },
      { id: tcs.id + ":ai", kind: "purchased", remaining: "0" },
    ]);
    const reversals = await db.sql`
      SELECT r.amount::text AS amount FROM ambulando_web.payment_ops o
      JOIN public.reversals r ON o.id = r.source_ref
      JOIN public.lots l ON r.lot_id = l.id AND o.source_ref = l.source_ref
      WHERE o.kind = 'ai_reversal' AND o.state = 'done'`;
    expect([...reversals]).toEqual([{ amount: "25000000000000" }]);
    expect(await db.query("stripe_events", { where: { state: { eq: "done" } } })).toHaveLength(5);

    const report: any = await (await c.get("/api/ai/usage")).json();
    expect(report.monthly).toBe("50000000000000");
    expect(report.available).toBe(report.monthly);
    expect(report.history.some((row: any) => row.kind === "reversal" && row.delta === "-25000000000000")).toBe(true);
    expect((await c.get("/api/ai/usage?owner=other")).status).toBe(400);
    expect((await c.get("/api/admin/ai/usage")).status).toBe(403);
    expect((await s.anon().get("/api/ai/usage")).status).toBe(401);
    const operator: any = await (await s.admin.get("/api/admin/ai/usage")).json();
    expect(operator.customers.some((row: any) => row.owner === npub)).toBe(true);
    expect(operator.total.retail).toBe("0");

    // Directly replaying an allocation with different terms is refused by the real ledger.
    const acct = await ledger.ensureAccount(npub);
    await expect(ledger.allocate({ source_ref: `stripe:checkout:${tcs.id}:ai`, account_id: acct.account_id, kind: "purchased", amount_cents: 5000, evidence: { mode: "test" } })).rejects.toThrow();
    // Live evidence cannot mint credit in a test-mode ledger.
    await expect(ledger.allocate({ source_ref: "forged", account_id: acct.account_id, kind: "purchased", amount_cents: 2500, evidence: { mode: "live" } })).rejects.toThrow();
    // A non-allocator key is refused.
    await expect(new AiLedger(base!, nsecEncode(generateSecretKey())).projection(npub)).rejects.toMatchObject({ status: 403 });
  }, 30000);
});
