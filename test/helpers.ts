import { generateSecretKey, getPublicKey } from "applesauce-core/helpers/keys";
import { npubEncode, nsecEncode } from "applesauce-core/helpers/pointers";
import { PrivateKeySigner } from "applesauce-signers";
import { createApp, AUTH_KIND } from "../src/app.ts";
import { NstackDb } from "../src/nstack.ts";
import { FakeNstack } from "./fake-nstack.ts";
import { encryptNsec } from "../src/shared/backup.ts";
import type { CheckoutParams, CheckoutSession, ProductCheckoutParams, StripeClient, StripeInvoice, StripeSubscription } from "../src/stripe.ts";

export class MockStripe {
  sessions = new Map<string, CheckoutSession & { params: any }>();
  subscriptions = new Map<string, StripeSubscription>();
  invoices = new Map<string, StripeInvoice>();
  charges = new Map<string, any>();
  disputes = new Map<string, any>();
  retrieved: string[] = [];
  keyOk = true;
  created = 0;
  checkoutByKey = new Map<string, CheckoutSession>();
  factoryKeys: string[] = [];
  factory = (key: string): StripeClient => {
    this.factoryKeys.push(key);
    return {
      createCheckoutSession: async (p) => {
        const existing = this.checkoutByKey.get(p.idempotencyKey);
        if (existing) return existing;
        const id = `cs_test_${++this.created}`;
        const s = { id, url: `https://checkout.stripe.test/${id}`, status: "open", payment_status: "unpaid", client_reference_id: p.clientReferenceId ?? String(p.enrolmentId), currency: p.currency, metadata: p.metadata, amount_total: p.amountCents, payment_intent: null, params: p };
        this.sessions.set(id, s);
        this.checkoutByKey.set(p.idempotencyKey, s);
        return s;
      },
      retrieveCheckoutSession: async (id) => {
        const s = this.sessions.get(id);
        if (!s) throw new Error("No such session");
        this.retrieved.push(id);
        return s;
      },
      createProductCheckout: async (p: ProductCheckoutParams) => {
        const existing = this.checkoutByKey.get(p.idempotencyKey);
        if (existing) return existing;
        const id = `cs_test_${++this.created}`;
        const s = { id, mode: p.mode, url: `https://checkout.stripe.test/${id}`, status: "open", payment_status: "unpaid", client_reference_id: p.clientReferenceId, currency: "usd", metadata: p.metadata, amount_total: p.amountCents, payment_intent: null, subscription: null, livemode: false, params: p };
        this.sessions.set(id, s);
        this.checkoutByKey.set(p.idempotencyKey, s);
        return s;
      },
      retrieveSubscription: async (id) => { const s = this.subscriptions.get(id); if (!s) throw new Error("No such subscription"); return s; },
      retrieveCharge: async (id) => { const c = this.charges.get(id); if (!c) throw new Error("No such charge"); return c; },
      retrieveDispute: async (id) => { const d = this.disputes.get(id); if (!d) throw new Error("No such dispute"); return d; },
      checkoutSessionsForPaymentIntent: async (pi) => [...this.sessions.values()].filter((x) => x.payment_intent === pi),
      invoicesForPaymentIntent: async (pi) => [...this.invoices.values()].filter((i: any) => i.payment_intent === pi).map((i) => i.id),
      retrieveInvoice: async (id) => { const i = this.invoices.get(id); if (!i) throw new Error("No such invoice"); this.retrieved.push(id); return i; },
      checkKey: async () => (this.keyOk ? { ok: true } : { ok: false, error: "Invalid API Key provided" }),
    };
  };
  pay(id: string) {
    const s = this.sessions.get(id)!;
    s.status = "complete"; s.payment_status = "paid"; s.payment_intent = `pi_${id}`;
  }
  expire(id: string) { this.sessions.get(id)!.status = "expired"; }
  /** Simulates a completed subscription checkout with its first paid invoice (test mode). */
  paySubscription(csId: string, amount = 5000, period = { start: Math.floor(Date.now() / 1000), end: Math.floor(Date.now() / 1000) + 30 * 86400 }) {
    const s = this.sessions.get(csId)!;
    const subId = `sub_${csId}`, invId = `in_${csId}_1`;
    this.subscriptions.set(subId, { id: subId, status: "active", customer: `cus_${csId}`, latest_invoice: invId, current_period_end: period.end, metadata: s.metadata, livemode: false });
    this.invoices.set(invId, { id: invId, status: "paid", amount_paid: amount, currency: "usd", subscription: subId, billing_reason: "subscription_create", livemode: false, lines: { data: [{ period }] } });
    s.status = "complete"; s.payment_status = "paid"; s.subscription = subId; s.customer = `cus_${csId}`;
    return { subId, invId };
  }
  /** A charge with refunds for a paid top-up session (via its PaymentIntent) or a paid invoice. */
  refund(target: { sessionId?: string; invoiceId?: string }, refunds: number[], chargeId = `ch_${Math.random().toString(36).slice(2)}`) {
    let pi: string;
    if (target.sessionId) pi = this.sessions.get(target.sessionId)!.payment_intent!;
    else { pi = `pi_${target.invoiceId}`; (this.invoices.get(target.invoiceId!) as any).payment_intent = pi; }
    const prior = this.charges.get(chargeId)?.refunds?.data ?? [];
    const data = [...prior, ...refunds.map((amount, i) => ({ id: `re_${chargeId}_${prior.length + i}`, amount, status: "succeeded", currency: "usd" }))];
    this.charges.set(chargeId, { id: chargeId, payment_intent: pi, currency: "usd", livemode: false, amount_refunded: data.reduce((n, r) => n + r.amount, 0), refunds: { data } });
    return chargeId;
  }
  renew(subId: string, n: number, amount = 5000) {
    const start = Math.floor(Date.now() / 1000) + (n - 1) * 30 * 86400;
    const invId = `in_${subId}_${n}`;
    this.invoices.set(invId, { id: invId, status: "paid", amount_paid: amount, currency: "usd", parent: { subscription_details: { subscription: subId } }, billing_reason: "subscription_cycle", livemode: false, lines: { data: [{ period: { start, end: start + 30 * 86400 } }] } } as any);
    return invId;
  }
}

export class Client {
  cookie = "";
  constructor(public app: Awaited<ReturnType<typeof createApp>>) {}
  async req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = body !== undefined ? { "content-type": "application/json", ...extra } : { ...extra };
    if (this.cookie) headers.cookie = this.cookie;
    const res = await this.app.fetch(new Request("http://localhost:3000" + path, { method, headers, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }));
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0].endsWith("=") ? "" : set.split(";")[0];
    return res;
  }
  get = (p: string) => this.req("GET", p);
  post = (p: string, b: unknown = {}) => this.req("POST", p, b);
  put = (p: string, b: unknown) => this.req("PUT", p, b);
  patch = (p: string, b: unknown) => this.req("PATCH", p, b);

  async nostrLogin(sk: Uint8Array) {
    const { challenge } = await (await this.get("/api/auth/challenge")).json() as any;
    const event = await new PrivateKeySigner(sk).signEvent({ kind: AUTH_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["challenge", challenge]], content: "Sign in to Ambulando" });
    return { res: await this.post("/api/auth/nostr", { event }), event, challenge };
  }
}

export function newNstack(owner = npubEncode(getPublicKey(generateSecretKey())), appSk = generateSecretKey()) {
  const fake = new FakeNstack(owner, appSk);
  const nstack = new NstackDb({ baseUrl: "https://nstack.test", ownerNpub: owner, appSecret: nsecEncode(appSk), fetch: fake.fetch as typeof fetch });
  return { fake, nstack, owner, appSk };
}

export async function setup(opts: { stripeFactory?: (k: string) => StripeClient; shared?: ReturnType<typeof newNstack>; config?: Record<string, unknown>; aiLedger?: any } = {}) {
  const adminSk = generateSecretKey();
  const adminNpub = npubEncode(getPublicKey(adminSk));
  const stripe = new MockStripe();
  const ns = opts.shared ?? newNstack();
  // Legacy password signup stays enabled here only so the compatibility suites keep covering existing accounts.
  const app = await createApp({ nstack: ns.nstack, config: { adminNpubs: [adminNpub], secretKey: "test-secret", legacyPasswordSignup: true, ...opts.config }, stripeFactory: opts.stripeFactory ?? stripe.factory, ...(opts.aiLedger !== undefined ? { aiLedger: opts.aiLedger } : {}) });
  const admin = new Client(app);
  await admin.nostrLogin(adminSk);
  return { app, stripe, admin, adminSk, adminNpub, fake: ns.fake, nstack: ns, anon: () => new Client(app) };
}

export async function signupBody(overrides: Record<string, unknown> = {}, password = "correct horse") {
  const sk = generateSecretKey();
  const npub = npubEncode(getPublicKey(sk));
  const nsec = nsecEncode(sk);
  const backup = await encryptNsec(npub, nsec, password, 100_000);
  return { body: { displayName: "Sam Walker", identifier: "sam@example.com", password, passwordConfirm: password, agentName: "Atlas", backup, ...overrides }, npub, nsec };
}

export const stripeKeys = { publishableKey: "pk_test_abcdefgh12345678", secretKey: "sk_test_SECRETSECRET9876", webhookSecret: "whsec_abcdefgh12345678" };

/** In-memory stand-in for the AI service allocator routes: idempotent by source_ref, conflicts on changed params. */
export class FakeLedger {
  accounts = new Map<string, string>();
  lots = new Map<string, any>();
  calls: string[] = [];
  failNext = 0;
  private maybeFail(op: string) { this.calls.push(op); if (this.failNext > 0) { this.failNext--; throw Object.assign(new Error("AI service unreachable"), { status: 503 }); } }
  async ensureAccount(npub: string) { this.maybeFail("account"); if (!this.accounts.has(npub)) this.accounts.set(npub, crypto.randomUUID()); return { account_id: this.accounts.get(npub)! }; }
  async allocate(a: any) {
    this.maybeFail("allocate");
    const prior = this.lots.get(a.source_ref);
    if (prior && JSON.stringify({ ...prior, evidence: undefined }) !== JSON.stringify({ ...a, evidence: undefined })) throw Object.assign(new Error("allocation_conflict"), { status: 409 });
    if (!prior) this.lots.set(a.source_ref, a);
    return { lot_id: a.source_ref, replayed: !!prior };
  }
  /** Same shape as the real §6 projection (amounts as pico_usd strings), computed from the recorded lots. */
  async projection(npub: string) {
    const acct = this.accounts.get(npub);
    const lots = [...this.lots.values()].filter((l) => l.account_id === acct);
    const sum = (kind: string) => lots.filter((l) => l.kind === kind).reduce((n, l) => n + l.amount_cents, 0);
    const amt = (cents: number) => ({ pico_usd: String(BigInt(cents) * 10_000_000_000n), display: `USD ${(cents / 100).toFixed(2)}` });
    const monthly = sum("monthly_included"), purchased = sum("purchased"), total = monthly + purchased;
    const monthlyLot = lots.find((l) => l.kind === "monthly_included");
    return { version: 1, account_id: acct ?? null, owner: { kind: "person", npub }, currency: "USD", available: amt(total), monthly_included: { ...amt(monthly), expires_at: monthlyLot?.period_end ?? null },
      purchased: amt(purchased), adopted: amt(0), held: { ...amt(0), open_calls: 0 }, pending_reconcile: { count: 0 }, debt: amt(0),
      admission: { state: total >= 21 ? "ok" : "insufficient_credit", minimum: amt(21) }, topup_options_usd_cents: [2500, 5000], as_of: new Date().toISOString() };
  }
  reversals = new Map<string, any>();
  async reverse(r: any) { this.maybeFail("reverse"); if (!this.reversals.has(r.source_ref)) this.reversals.set(r.source_ref, r); return { source_ref: r.source_ref, replayed: false }; }
}

