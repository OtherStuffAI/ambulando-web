import { createHmac, timingSafeEqual } from "node:crypto";

export interface CheckoutParams {
  enrolmentId: number;
  clientReferenceId?: string;
  metadata?: Record<string, string>;
  cohortTitle: string;
  amountCents: number;
  currency: string;
  customerEmail?: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
}

export interface CheckoutSession {
  id: string;
  mode?: string | null; // payment | subscription
  subscription?: string | null;
  customer?: string | null;
  livemode?: boolean;
  currency?: string;
  metadata?: Record<string, string>;
  url?: string | null;
  status?: string | null; // open | complete | expired
  payment_status?: string | null; // paid | unpaid | no_payment_required
  payment_intent?: string | null;
  client_reference_id?: string | null;
  amount_total?: number | null;
}

/** Hosted Checkout for a fixed USD product: a monthly subscription or a one-time payment. */
export interface ProductCheckoutParams {
  mode: "subscription" | "payment";
  productName: string;
  amountCents: number;
  clientReferenceId: string;
  metadata: Record<string, string>;
  customerEmail?: string;
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
}

export interface StripeSubscription { id: string; status: string; customer?: string | null; latest_invoice?: string | null; current_period_end?: number | null; metadata?: Record<string, string>; livemode?: boolean }
export interface StripeInvoice {
  id: string; status?: string | null; amount_paid?: number | null; currency?: string | null; subscription?: string | null; billing_reason?: string | null; livemode?: boolean;
  lines?: { data?: { period?: { start: number; end: number } }[] };
}

export interface StripeCharge {
  id: string; payment_intent?: string | null; invoice?: string | null; amount?: number; amount_refunded?: number; currency?: string; livemode?: boolean;
  refunds?: { data?: { id: string; amount: number; status?: string; currency?: string }[] };
}
export interface StripeDispute { id: string; charge?: string | null; amount?: number; currency?: string; status?: string; livemode?: boolean }

export interface StripeClient {
  retrieveCharge?(id: string): Promise<StripeCharge>;
  retrieveDispute?(id: string): Promise<StripeDispute>;
  /** Checkout Sessions created for one PaymentIntent (provider lookup; used to map refunds to top-ups). */
  checkoutSessionsForPaymentIntent?(paymentIntent: string): Promise<CheckoutSession[]>;
  /** Invoices paid by one PaymentIntent (newer API versions no longer put `invoice` on charges). */
  invoicesForPaymentIntent?(paymentIntent: string): Promise<string[]>;
  createProductCheckout?(p: ProductCheckoutParams): Promise<CheckoutSession>;
  retrieveSubscription?(id: string): Promise<StripeSubscription>;
  retrieveInvoice?(id: string): Promise<StripeInvoice>;
  createCheckoutSession(p: CheckoutParams): Promise<CheckoutSession>;
  retrieveCheckoutSession(id: string): Promise<CheckoutSession>;
  /** Cheap authenticated call used to validate the secret key. */
  checkKey(): Promise<{ ok: boolean; error?: string }>;
}

export type StripeFactory = (secretKey: string) => StripeClient;

function form(obj: Record<string, string | number | undefined>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) p.set(k, String(v));
  return p.toString();
}

export const realStripe: StripeFactory = (secretKey) => {
  const call = async (method: string, path: string, body?: string, idem?: string) => {
    const res = await fetch(`https://api.stripe.com/v1${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${secretKey}`,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(idem ? { "Idempotency-Key": idem } : {}),
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.error?.message ?? `Stripe error ${res.status}`);
    return json;
  };
  return {
    createCheckoutSession: (p) =>
      call(
        "POST",
        "/checkout/sessions",
        form({
          mode: "payment",
          "payment_method_types[0]": "card",
          "line_items[0][quantity]": 1,
          "line_items[0][price_data][currency]": p.currency,
          "line_items[0][price_data][unit_amount]": p.amountCents,
          "line_items[0][price_data][product_data][name]": p.cohortTitle,
          client_reference_id: p.clientReferenceId ?? String(p.enrolmentId),
          customer_email: p.customerEmail,
          success_url: p.successUrl,
          cancel_url: p.cancelUrl,
          expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
          "metadata[enrolment_id]": String(p.enrolmentId),
          ...Object.fromEntries(Object.entries(p.metadata ?? {}).map(([k, v]) => [`metadata[${k}]`, v])),
        }),
        p.idempotencyKey,
      ),
    retrieveCheckoutSession: (id) => call("GET", `/checkout/sessions/${encodeURIComponent(id)}`),
    createProductCheckout: (p) =>
      call(
        "POST",
        "/checkout/sessions",
        form({
          mode: p.mode,
          "line_items[0][quantity]": 1,
          "line_items[0][price_data][currency]": "usd",
          "line_items[0][price_data][unit_amount]": p.amountCents,
          "line_items[0][price_data][product_data][name]": p.productName,
          ...(p.mode === "subscription" ? { "line_items[0][price_data][recurring][interval]": "month" } : {}),
          client_reference_id: p.clientReferenceId,
          customer_email: p.customerEmail,
          success_url: p.successUrl,
          cancel_url: p.cancelUrl,
          expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
          ...Object.fromEntries(Object.entries(p.metadata).map(([k, v]) => [`metadata[${k}]`, v])),
          ...(p.mode === "subscription" ? Object.fromEntries(Object.entries(p.metadata).map(([k, v]) => [`subscription_data[metadata][${k}]`, v])) : {}),
        }),
        p.idempotencyKey,
      ),
    retrieveSubscription: (id) => call("GET", `/subscriptions/${encodeURIComponent(id)}`),
    retrieveCharge: (id) => call("GET", `/charges/${encodeURIComponent(id)}?expand[]=refunds`),
    retrieveDispute: (id) => call("GET", `/disputes/${encodeURIComponent(id)}`),
    checkoutSessionsForPaymentIntent: async (pi) => (await call("GET", `/checkout/sessions?payment_intent=${encodeURIComponent(pi)}&limit=10`)).data ?? [],
    invoicesForPaymentIntent: async (pi) => ((await call("GET", `/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=${encodeURIComponent(pi)}&limit=10`).catch(() => ({ data: [] }))).data ?? []).map((p: any) => (typeof p.invoice === "string" ? p.invoice : p.invoice?.id)).filter(Boolean),
    retrieveInvoice: (id) => call("GET", `/invoices/${encodeURIComponent(id)}`),
    checkKey: async () => {
      try {
        await call("GET", "/balance");
        return { ok: true };
      } catch (e: any) {
        return { ok: false, error: e?.message ?? "request failed" };
      }
    },
  };
};

/** Verify a Stripe-Signature header (t=...,v1=...) over the raw body. */
export function verifyStripeSignature(payload: string, header: string | null, secret: string, toleranceSec = 300, now = Date.now()): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((kv) => kv.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || Math.abs(now / 1000 - t) > toleranceSec) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex");
  const candidates = header.split(",").filter((kv) => kv.startsWith("v1=")).map((kv) => kv.slice(3));
  return candidates.some((c) => c.length === expected.length && timingSafeEqual(Buffer.from(c), Buffer.from(expected)));
}

export function signStripePayload(payload: string, secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex")}`;
}
