import { atomic, type WebDb } from "./web-db.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AiLedger } from "./ai-ledger.ts";
import type { Row } from "./nstack.ts";
import { num } from "./schema.ts";
import type { CheckoutSession, StripeClient, StripeInvoice } from "./stripe.ts";

export class CommerceError extends Error { constructor(public status: number, message: string, public code?: string) { super(message); } }

/** Approved offer: US$50/month Cloud (one hosted workspace, 5 GB, US$50 retail managed AI credit) and US$25/US$50 top-ups. */
export const CLOUD_MONTHLY_CENTS = 5000;
export const TOPUP_CENTS = [2500, 5000] as const;
const RETURN_TTL_MS = 5 * 60_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface Payer { id: number; npub: string; email: string | null }

/** Workspace provisioning port. The verified NStack path needs subscription funding that NStack does not offer yet. */
export interface WorkspaceProvisioner {
  provision(attempt: Row, invoice: StripeInvoice): Promise<{ state: "done"; workspace_ref: string } | { state: "blocked"; code: string; message: string }>;
}

/** Truthful default: reports the demonstrated contract gap instead of pretending to provision. */
export const nstackSubscriptionGap: WorkspaceProvisioner = {
  async provision() {
    return { state: "blocked", code: "nstack_subscription_funding_unavailable", message: "NStack onboarding provisions only after NStack-verified funding; no subscription funding contract exists yet." };
  },
};

const subscriptionOf = (inv: any): string | null => inv.subscription ?? inv.parent?.subscription_details?.subscription ?? null;

/**
 * Managed-AI commerce for the website. The configured store holds attempts, subscriptions, top-ups and per-operation
 * receipts; the Rust AI ledger holds money. Every provider object is re-retrieved from Stripe before it counts, and
 * each allocation is a separately idempotent operation keyed by the provider object.
 */
export class Commerce {
  constructor(private db: WebDb, private ledger: AiLedger | null, private mode: () => Promise<"test" | "live" | null>, private liveEnabled: boolean, private provisioner: WorkspaceProvisioner = nstackSubscriptionGap) {}

  private async ready(stripe: StripeClient | null) {
    if (!this.ledger) throw new CommerceError(503, "Managed AI credit is not configured yet.", "ai_service_unavailable");
    if (!stripe?.createProductCheckout || !stripe.retrieveInvoice || !stripe.retrieveSubscription) throw new CommerceError(503, "Payments are not set up yet.", "stripe_not_configured");
    const mode = await this.mode();
    if (mode !== "test" && !(mode === "live" && this.liveEnabled)) throw new CommerceError(503, "Cloud and credit purchases are available in test mode only until live payments are activated.", "live_payments_disabled");
    return { stripe, mode: mode! };
  }

  // ---------- Cloud subscription setup attempts ----------

  async startCloud(user: Payer, stripe: StripeClient | null, origin: string, returnTo: "web" | "app") {
    const { stripe: s } = await this.ready(stripe);
    const attempt = await atomic(this.db, `setup:${user.id}`, async db => {
      const user_id = { eq: String(user.id) };
      const [active] = await db.query("subscriptions", { where: { user_id, status: { in: ["active", "trialing", "past_due", "incomplete"] } }, limit: 1 });
      if (active) throw new CommerceError(409, "You already have a Cloud subscription.", "subscription_exists");
      const [open] = await db.query("setup_attempts", { where: { user_id, state: { in: ["created", "checkout_open"] } }, limit: 1 });
      const now = Date.now();
      return open ?? await db.insert("setup_attempts", randomUUID(), { user_id: String(user.id), npub: user.npub, kind: "cloud", state: "created", checkout_key: randomUUID(), created_at: now, updated_at: now });
    });
    if (!attempt) throw new CommerceError(409, "Setup changed concurrently. Please retry.");
    const id = attempt.id as string;
    let cs: CheckoutSession | null = attempt.checkout_session_id ? await s.retrieveCheckoutSession(attempt.checkout_session_id) : null;
    if (!cs || cs.status === "expired") {
      if (cs) await this.db.update("setup_attempts", id, { checkout_key: randomUUID(), checkout_session_id: null, updated_at: Date.now() }, { checkout_session_id: { eq: cs.id } });
      const fresh = (await this.db.get("setup_attempts", id))!;
      cs = await s.createProductCheckout!({
        mode: "subscription", productName: "Ambulando Cloud", amountCents: CLOUD_MONTHLY_CENTS, clientReferenceId: `setup:${id}`,
        metadata: { ambulando_setup_attempt: id, ambulando_npub: user.npub }, customerEmail: user.email ?? undefined, idempotencyKey: fresh.checkout_key,
        successUrl: `${origin}/setup/${id}?return=${returnTo}&session_id={CHECKOUT_SESSION_ID}`, cancelUrl: `${origin}/setup/${id}?return=${returnTo}&cancelled=1`,
      });
      const bound = await this.db.update("setup_attempts", id, { checkout_session_id: cs.id, state: "checkout_open", updated_at: Date.now() }, { checkout_key: { eq: fresh.checkout_key }, checkout_session_id: { is_null: true } });
      if (!bound && (await this.db.get("setup_attempts", id))!.checkout_session_id !== cs.id) throw new CommerceError(409, "Checkout changed concurrently. Please retry.");
    }
    return { attemptId: id, checkoutUrl: cs.url ?? null };
  }

  /** Resume/poll: re-derives everything from Stripe and the operation receipts. Safe to call repeatedly. */
  async refreshCloud(attemptId: string, user: Payer, stripe: StripeClient | null) {
    const a = await this.db.get("setup_attempts", attemptId);
    if (!a || a.user_id !== String(user.id)) throw new CommerceError(404, "Setup not found");
    if (a.checkout_session_id && !["ready"].includes(a.state)) {
      const { stripe: s } = await this.ready(stripe);
      const cs = await s.retrieveCheckoutSession(a.checkout_session_id);
      if (cs.client_reference_id !== `setup:${attemptId}`) throw new CommerceError(409, "Checkout does not belong to this setup.");
      if (cs.status === "complete" && cs.subscription) await this.recordSubscription(a, cs, s);
      else if (cs.status === "expired" && a.state === "checkout_open") await this.db.update("setup_attempts", attemptId, { state: "created", updated_at: Date.now() }, { state: { eq: "checkout_open" } });
    }
    return this.attemptView(attemptId);
  }

  private async recordSubscription(a: Row, cs: CheckoutSession, s: StripeClient) {
    const sub = await s.retrieveSubscription!(cs.subscription!);
    if (sub.metadata?.ambulando_setup_attempt && sub.metadata.ambulando_setup_attempt !== a.id) throw new CommerceError(409, "Subscription belongs to another setup.");
    const now = Date.now();
    await atomic(this.db, `setup:${a.user_id}`, async db => {
      await db.insert("subscriptions", sub.id, { user_id: a.user_id, npub: a.npub, attempt_id: a.id, customer_id: sub.customer ?? null, status: sub.status, current_period_end: (sub.current_period_end ?? 0) * 1000, created_at: now, updated_at: now });
      const bound = await db.get("subscriptions", sub.id);
      if (!bound || bound.user_id !== a.user_id || bound.npub !== a.npub || bound.attempt_id !== a.id) throw new CommerceError(409, "Subscription binding mismatch.");
      const latest = await db.get("setup_attempts", a.id);
      if (!latest || latest.subscription_id && latest.subscription_id !== sub.id) throw new CommerceError(409, "Setup binding mismatch.");
      await db.update("subscriptions", sub.id, { status: sub.status, updated_at: now });
      await db.update("setup_attempts", a.id, { subscription_id: sub.id, customer_id: sub.customer ?? null, state: latest.state === "checkout_open" || latest.state === "created" ? "paid_pending" : latest.state, updated_at: now });
    });
    if (sub.latest_invoice) await this.processInvoice(sub.latest_invoice, s);
  }

  /** Verified invoice → separately idempotent AI allocation and workspace operations. Returns true when nothing is left retryable. */
  async processInvoice(invoiceId: string, stripe: StripeClient | null): Promise<boolean> {
    const { stripe: s, mode } = await this.ready(stripe);
    const inv = await s.retrieveInvoice!(invoiceId);
    const subId = subscriptionOf(inv);
    const sub = subId ? await this.db.get("subscriptions", subId) : null;
    if (!sub) return true; // not ours (or checkout not yet recorded; the setup refresh will reprocess)
    if (inv.status !== "paid" || inv.amount_paid !== CLOUD_MONTHLY_CENTS || inv.currency?.toLowerCase() !== "usd" || (inv.livemode ?? false) !== (mode === "live")) return true;
    const period = inv.lines?.data?.[0]?.period;
    if (!period?.start || !period?.end || period.end <= period.start) throw new CommerceError(409, "Invoice has no billing period.");
    const evidence = { provider: "stripe", mode, object: inv.id, amount_paid: inv.amount_paid, currency: "usd", subscription: subId };
    const ai = await this.runOp(`${inv.id}:ai`, "ai_monthly", sub, `stripe:invoice:${inv.id}:ai`, evidence, async () => {
      const acct = await this.ledger!.ensureAccount(sub.npub);
      return this.ledger!.allocate({ source_ref: `stripe:invoice:${inv.id}:ai`, account_id: acct.account_id, kind: "monthly_included", amount_cents: CLOUD_MONTHLY_CENTS,
        period_start: new Date(period.start * 1000).toISOString(), period_end: new Date(period.end * 1000).toISOString(), evidence });
    });
    const attempt = await this.db.get("setup_attempts", sub.attempt_id);
    let ws = { state: "not_applicable" } as Row;
    if (attempt && (attempt.workspace_state !== "done")) {
      ws = await this.runOp(`${inv.id}:workspace`, "workspace", sub, `stripe:invoice:${inv.id}:workspace`, evidence, async () => {
        const r = await this.provisioner.provision(attempt, inv);
        if (r.state === "blocked") throw Object.assign(new Error(r.message), { blocked: r.code });
        return r;
      });
    }
    if (attempt) {
      const aiState = ai.state === "done" ? "done" : ai.state;
      const wsState = attempt.workspace_state === "done" ? "done" : ws.state;
      const state = aiState === "done" && wsState === "done" ? "ready" : aiState === "done" && wsState === "blocked" ? "credit_ready_workspace_blocked" : "paid_pending";
      await this.db.update("setup_attempts", attempt.id, { ai_state: aiState, workspace_state: wsState, workspace_ref: ws.result?.workspace_ref ?? attempt.workspace_ref ?? null, state, last_error: ai.last_error ?? ws.last_error ?? null, updated_at: Date.now() });
    }
    return ai.state === "done" && ws.state !== "failed";
  }

  /** One receipt row per provider object + operation; a done operation never runs again. */
  private async runOp(id: string, kind: string, owner: Row, sourceRef: string, params: Record<string, unknown>, fn: () => Promise<any>): Promise<Row> {
    const now = Date.now();
    await this.db.insert("payment_ops", id, { kind, user_id: owner.user_id, npub: owner.npub, source_ref: sourceRef, state: "pending", attempts: 0, params_json: JSON.stringify(params), created_at: now, updated_at: now });
    // Commit the receipt before contacting the remote service. A lost response is
    // retried with the same ledger source_ref, even after a process crash.
    return atomic(this.db, `payment:${id}`, async db => {
      const row = (await db.get("payment_ops", id))!;
      if (row.kind !== kind || row.source_ref !== sourceRef || row.npub !== owner.npub || row.user_id !== owner.user_id) throw new CommerceError(409, "Operation binding mismatch.");
      if (row.state === "done") return { ...row, result: row.result_json ? JSON.parse(row.result_json) : null };
      const attempts = num(row.attempts) + 1;
      let result;
      try {
        result = await fn();
      } catch (e: any) {
        const state = e.blocked ? "blocked" : "failed";
        const last_error = e.blocked ? `${e.blocked}: ${e.message}` : String(e.message ?? e).slice(0, 500);
        await db.update("payment_ops", id, { state, attempts, last_error, updated_at: Date.now() }, { state: { neq: "done" } });
        return { ...row, state, last_error };
      }
      await db.update("payment_ops", id, { state: "done", attempts, result_json: JSON.stringify(result), last_error: null, updated_at: Date.now() });
      return { ...row, state: "done", result };
    });
  }

  async attemptView(id: string) {
    const a = (await this.db.get("setup_attempts", id))!;
    const ops = a.subscription_id ? (await this.db.query("payment_ops", { where: { user_id: { eq: a.user_id } }, limit: 100 })).filter((o) => o.source_ref.includes("stripe:invoice:")) : [];
    return {
      attemptId: a.id, kind: a.kind, state: a.state, subscriptionId: a.subscription_id ?? null,
      ai: { state: a.ai_state }, workspace: { state: a.workspace_state, ref: a.workspace_ref ?? null },
      lastError: a.last_error ?? null,
      operations: ops.map((o) => ({ id: o.id, kind: o.kind, state: o.state, attempts: num(o.attempts), lastError: o.last_error ?? null })),
      updatedAt: num(a.updated_at),
    };
  }

  // ---------- one-use, identity-bound return to the native app ----------

  async issueReturn(attemptId: string, user: Payer) {
    const a = await this.db.get("setup_attempts", attemptId);
    if (!a || a.user_id !== String(user.id)) throw new CommerceError(404, "Setup not found");
    if (!["ready", "credit_ready_workspace_blocked"].includes(a.state)) throw new CommerceError(409, "Setup is not ready to return yet.", "setup_not_ready");
    const token = randomBytes(24).toString("base64url");
    await this.db.update("setup_attempts", attemptId, { return_hash: sha(token), return_expires_at: Date.now() + RETURN_TTL_MS, updated_at: Date.now() });
    return { token, expiresInSeconds: RETURN_TTL_MS / 1000, url: `ambulando://setup-complete?attempt=${encodeURIComponent(attemptId)}&token=${encodeURIComponent(token)}` };
  }

  /** Consumes the token exactly once (compare-and-set on its hash) for the attempt owner's key. */
  async consumeReturn(attemptId: string, token: string, npub: string): Promise<boolean> {
    const a = await this.db.get("setup_attempts", attemptId);
    if (!a || a.npub !== npub || !a.return_hash || num(a.return_expires_at) < Date.now() || a.return_hash !== sha(String(token))) return false;
    return !!(await this.db.update("setup_attempts", attemptId, { return_hash: null, return_expires_at: 0, updated_at: Date.now() }, { return_hash: { eq: a.return_hash } }));
  }

  // ---------- top-ups ----------

  async startTopup(user: Payer, amountCents: number, stripe: StripeClient | null, origin: string, returnTo: "web" | "app") {
    if (!TOPUP_CENTS.includes(amountCents as any)) throw new CommerceError(400, "Top-ups are USD 25 or USD 50.");
    const { stripe: s } = await this.ready(stripe);
    const id = randomUUID(), now = Date.now(), key = randomUUID();
    await this.db.insert("topups", id, { user_id: String(user.id), npub: user.npub, amount_cents: amountCents, checkout_key: key, state: "created", created_at: now, updated_at: now });
    const cs = await s.createProductCheckout!({
      mode: "payment", productName: `Ambulando managed AI credit USD ${amountCents / 100}`, amountCents, clientReferenceId: `topup:${id}`,
      metadata: { ambulando_topup: id, ambulando_npub: user.npub }, customerEmail: user.email ?? undefined, idempotencyKey: key,
      successUrl: `${origin}/account?topup=${id}&return=${returnTo}`, cancelUrl: `${origin}/account?topup=${id}&cancelled=1`,
    });
    await this.db.update("topups", id, { checkout_session_id: cs.id, state: "checkout_open", updated_at: Date.now() }, { checkout_session_id: { is_null: true } });
    return { topupId: id, checkoutUrl: cs.url ?? null };
  }

  async refreshTopup(id: string, user: Payer | null, stripe: StripeClient | null) {
    const t = await this.db.get("topups", id);
    if (!t || (user && t.user_id !== String(user.id))) throw new CommerceError(404, "Top-up not found");
    if (t.state !== "credited" && t.checkout_session_id) {
      const { stripe: s, mode } = await this.ready(stripe);
      const cs = await s.retrieveCheckoutSession(t.checkout_session_id);
      const ok = cs.client_reference_id === `topup:${id}` && cs.status === "complete" && cs.payment_status === "paid" && cs.amount_total === num(t.amount_cents) && cs.currency?.toLowerCase() === "usd" && (cs.livemode ?? false) === (mode === "live");
      if (ok) {
        const evidence = { provider: "stripe", mode, object: cs.id, amount_paid: cs.amount_total, currency: "usd", payment_intent: cs.payment_intent ?? null };
        const op = await this.runOp(`${cs.id}:ai`, "ai_topup", t, `stripe:checkout:${cs.id}:ai`, evidence, async () => {
          const acct = await this.ledger!.ensureAccount(t.npub);
          return this.ledger!.allocate({ source_ref: `stripe:checkout:${cs.id}:ai`, account_id: acct.account_id, kind: "purchased", amount_cents: num(t.amount_cents), evidence });
        });
        await this.db.update("topups", id, { state: op.state === "done" ? "credited" : "paid_pending", updated_at: Date.now() }, { state: { neq: "credited" } });
      } else if (cs.status === "expired") await this.db.update("topups", id, { state: "expired", updated_at: Date.now() }, { state: { neq: "credited" } });
    }
    const row = (await this.db.get("topups", id))!;
    return { topupId: id, amountCents: num(row.amount_cents), state: row.state };
  }

  /**
   * Refunds and lost disputes remove the matching credit from the ledger (unspent first; a spent portion becomes debt).
   * Implementation choice pending defined commercial refund rules: refunded money never leaves spendable credit behind.
   */
  private async allocationRefsForCharge(charge: { invoice?: string | null; payment_intent?: string | null }, s: StripeClient): Promise<string[]> {
    const refs: string[] = [];
    const invoices = charge.invoice ? [charge.invoice] : charge.payment_intent && s.invoicesForPaymentIntent ? await s.invoicesForPaymentIntent(charge.payment_intent) : [];
    for (const inv of invoices) if (await this.db.get("payment_ops", `${inv}:ai`)) refs.push(`stripe:invoice:${inv}:ai`);
    if (charge.payment_intent && s.checkoutSessionsForPaymentIntent) {
      for (const cs of await s.checkoutSessionsForPaymentIntent(charge.payment_intent)) if (await this.db.get("payment_ops", `${cs.id}:ai`)) refs.push(`stripe:checkout:${cs.id}:ai`);
    }
    return refs;
  }

  private async reverseOnce(id: string, owner: Row, allocationRef: string, amountCents: number, evidence: Record<string, unknown>) {
    return this.runOp(id, "ai_reversal", owner, allocationRef, evidence, () => this.ledger!.reverse({ source_ref: id, allocation_source_ref: allocationRef, amount_cents: amountCents }));
  }

  async processRefunds(chargeId: string, stripe: StripeClient | null): Promise<boolean> {
    const { stripe: s, mode } = await this.ready(stripe);
    if (!s.retrieveCharge) return true;
    const ch = await s.retrieveCharge(chargeId);
    if ((ch.livemode ?? false) !== (mode === "live") || ch.currency?.toLowerCase() !== "usd") return true;
    const refs = await this.allocationRefsForCharge(ch, s);
    if (refs.length !== 1) return true; // not ours, or ambiguous: nothing is reversed by guess
    const op = (await this.db.get("payment_ops", refs[0].replace(/^stripe:(?:invoice|checkout):/, "")))!;
    let ok = true;
    for (const r of ch.refunds?.data ?? []) {
      if (r.status !== "succeeded" || !(r.amount > 0)) continue;
      const res = await this.reverseOnce(`stripe:refund:${r.id}`, op, refs[0], r.amount, { provider: "stripe", mode, object: r.id, charge: ch.id, amount: r.amount });
      if (res.state === "failed") ok = false;
    }
    return ok;
  }

  async processDispute(disputeId: string, stripe: StripeClient | null): Promise<boolean> {
    const { stripe: s, mode } = await this.ready(stripe);
    if (!s.retrieveDispute || !s.retrieveCharge) return true;
    const d = await s.retrieveDispute(disputeId);
    if (d.status !== "lost" || !d.charge || (d.livemode ?? false) !== (mode === "live") || !(d.amount! > 0)) return true;
    const ch = await s.retrieveCharge(d.charge);
    const refs = await this.allocationRefsForCharge(ch, s);
    if (refs.length !== 1) return true;
    const op = (await this.db.get("payment_ops", refs[0].replace(/^stripe:(?:invoice|checkout):/, "")))!;
    const res = await this.reverseOnce(`stripe:dispute:${d.id}`, op, refs[0], d.amount!, { provider: "stripe", mode, object: d.id, charge: ch.id, amount: d.amount });
    return res.state !== "failed";
  }

  /** Webhook entry: provider payloads only select which object to re-retrieve. Returns false when work remains retryable. */
  async handleEvent(ev: any, stripe: StripeClient | null): Promise<boolean> {
    const obj = ev.data?.object ?? {};
    if (/^checkout\.session\./.test(ev.type) && typeof obj.client_reference_id === "string") {
      const [kind, id] = obj.client_reference_id.split(":");
      if (kind === "topup" && id) return (await this.refreshTopup(id, null, stripe)).state !== "paid_pending";
      if (kind === "setup" && id) {
        const a = await this.db.get("setup_attempts", id);
        if (!a) return true;
        const v = await this.refreshCloud(id, { id: num(a.user_id), npub: a.npub, email: null }, stripe);
        return !v.operations.some((o) => o.state === "failed");
      }
    }
    if ((ev.type === "invoice.paid" || ev.type === "invoice.payment_succeeded") && typeof obj.id === "string") return this.processInvoice(obj.id, stripe);
    if ((ev.type === "charge.refunded" || ev.type === "charge.refund.updated") && typeof (obj.object === "refund" ? obj.charge : obj.id) === "string") return this.processRefunds(obj.object === "refund" ? obj.charge : obj.id, stripe);
    if (ev.type === "charge.dispute.closed" && typeof obj.id === "string") return this.processDispute(obj.id, stripe);
    if (ev.type === "customer.subscription.updated" || ev.type === "customer.subscription.deleted") {
      if (typeof obj.id === "string" && await this.db.get("subscriptions", obj.id)) {
        const { stripe: s } = await this.ready(stripe);
        const sub = await s.retrieveSubscription!(obj.id);
        await this.db.update("subscriptions", sub.id, { status: sub.status, updated_at: Date.now() });
      }
    }
    return true;
  }

  async retryFailed(user: Payer, stripe: StripeClient | null) {
    const ops = (await this.db.query("payment_ops", { where: { user_id: { eq: String(user.id) } }, limit: 200 })).filter((o) => o.state === "failed");
    for (const o of ops) {
      const m = o.source_ref.match(/^stripe:invoice:([^:]+):/);
      if (m) await this.processInvoice(m[1], stripe);
      const t = o.source_ref.match(/^stripe:checkout:([^:]+):ai$/);
      if (t) {
        const row = (await this.db.query("topups", { where: { checkout_session_id: { eq: t[1] } }, limit: 1 }))[0];
        if (row) await this.refreshTopup(row.id, user, stripe);
      }
    }
    return { retried: ops.length };
  }

  async accountView(user: Payer) {
    if (!this.ledger) return { available: false, reason: "ai_service_unavailable" };
    const projection = await this.ledger.projection(user.npub);
    const subs = await this.db.query("subscriptions", { where: { user_id: { eq: String(user.id) } }, limit: 20 });
    const topups = await this.db.query("topups", { where: { user_id: { eq: String(user.id) } }, limit: 50 });
    return {
      available: true, projection,
      subscriptions: subs.map((r) => ({ id: r.id, status: r.status, attemptId: r.attempt_id })),
      topups: topups.sort((a, b) => num(b.created_at) - num(a.created_at)).slice(0, 10).map((r) => ({ id: r.id, amountCents: num(r.amount_cents), state: r.state, createdAt: num(r.created_at) })),
      mode: await this.mode(),
    };
  }
}
