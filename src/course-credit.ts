import type { WebDb } from "./web-db.ts";
import { npubEncode } from "nostr-tools/nip19";
import { randomUUID } from "node:crypto";
import { decodeSecret } from "./nstack.ts";
import { localSigner } from "./shared/nostr-profile.ts";
import { creditRequest } from "./shared/credit-request.ts";
import type { Config } from "./config.ts";
import type { Cohort, Enrolment } from "./store.ts";
import type { CheckoutSession, StripeClient } from "./stripe.ts";

/** Contingent terms: no offer is installed or activated by default. */
export interface CourseCreditOffer {
  version: string; gross_currency: string; gross_amount_cents: number; allowance_usd_cents: number;
  credit_kind: "purchased"; expiry: "never"; credit_starts: "paid_settlement";
  hosting_intro_starts: "workspace_activation"; reversal_policy: "proportional_gross_v1";
}
export class CourseCreditError extends Error { constructor(public status: number, message: string) { super(message); } }
export function validateCreditOffers(value: unknown): CourseCreditOffer[] {
  if (!Array.isArray(value)) throw new Error("COURSE_CREDIT_OFFERS must be an array");
  const versions = new Set();
  return value.map(o => {
    if (!o || !/^[A-Za-z0-9_.:-]{1,128}$/.test(o.version) || versions.has(o.version) || !/^[A-Z]{3}$/.test(o.gross_currency)
      || !Number.isSafeInteger(o.gross_amount_cents) || o.gross_amount_cents < 1 || o.gross_amount_cents > 100_000_000
      || o.allowance_usd_cents !== 2600 || o.credit_kind !== "purchased" || o.expiry !== "never" || o.credit_starts !== "paid_settlement"
      || o.hosting_intro_starts !== "workspace_activation" || o.reversal_policy !== "proportional_gross_v1") throw new Error("Invalid contingent course credit offer");
    versions.add(o.version);
    return Object.freeze({ version: o.version, gross_currency: o.gross_currency, gross_amount_cents: o.gross_amount_cents, allowance_usd_cents: o.allowance_usd_cents,
      credit_kind: o.credit_kind, expiry: o.expiry, credit_starts: o.credit_starts, hosting_intro_starts: o.hosting_intro_starts, reversal_policy: o.reversal_policy });
  });
}
export const enrollmentRef = (id: number) => `enrolment:${id}:${randomUUID()}`;
export const enrollmentId = (ref: string | null | undefined) => Number(ref?.match(/^enrolment:(\d+):[0-9a-f-]{36}$/)?.[1] ?? ref);
const sameTerms = (a: CourseCreditOffer, b: CourseCreditOffer) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k as keyof CourseCreditOffer] === b[k as keyof CourseCreditOffer]);

/** Stores offer selection and frozen checkout bindings only. All money lives in NStack's shared ledger. */
export class CourseCredits {
  constructor(private db: WebDb, private config: Config) {}
  async selection(cohortId: number) { return (await this.db.get("course_credit_offers", String(cohortId)))?.offer_version as string | undefined; }
  offer(version: string | undefined) { return this.config.courseCreditOffers.find(o => o.version === version); }
  validateSelection(cohort: Pick<Cohort, "price_cents" | "currency">, version: string) {
    if (version) {
      const offer = this.offer(version);
      if (!offer || offer.gross_amount_cents !== cohort.price_cents || offer.gross_currency !== cohort.currency.toUpperCase()) throw new CourseCreditError(400, "Course price and currency must match the configured credit offer.");
    }
  }
  async setSelection(cohort: Cohort, version: string) {
    this.validateSelection(cohort, version);
    if (await this.db.insert("course_credit_offers", String(cohort.id), { offer_version: version })) return;
    await this.db.update("course_credit_offers", String(cohort.id), { offer_version: version });
  }
  async view(cohort: Cohort) {
    const version = await this.selection(cohort.id), offer = this.offer(version);
    return version ? { version, enabled: this.config.courseCreditEnabled && !!offer && offer.gross_amount_cents === cohort.price_cents && offer.gross_currency === cohort.currency.toUpperCase(), allowanceUsdCents: offer?.allowance_usd_cents ?? null } : null;
  }
  async record(id: number) { return this.db.get("course_credit_enrolments", String(id)); }
  async prepare(enr: Enrolment, cohort: Cohort, npub: string) {
    const prior = await this.record(enr.id);
    const version = prior?.offer_version ?? await this.selection(cohort.id);
    if (!version) return null;
    if (!this.config.courseCreditEnabled || !this.config.nstack) throw new CourseCreditError(503, "Course service credit is not activated. Checkout is unavailable for this offer.");
    const offer = this.offer(version);
    if (!offer || offer.gross_amount_cents !== enr.amount_cents || offer.gross_currency !== enr.currency.toUpperCase()) throw new CourseCreditError(409, "Course credit offer has changed. Please contact support.");
    await this.db.insert("course_credit_enrolments", String(enr.id), { owner_npub: npub, offer_version: offer.version, terms_json: JSON.stringify(offer), enrollment_ref: enrollmentRef(enr.id), checkout_key: randomUUID(), created_at: Date.now() });
    const row = (await this.record(enr.id))!;
    if (row.owner_npub !== npub || !sameTerms(JSON.parse(row.terms_json), offer)) throw new CourseCreditError(409, "Frozen course credit terms cannot be replaced.");
    return { issuer_npub: this.db.appNpub, offer_version: offer.version, enrollment_ref: row.enrollment_ref, idempotency_key: `course_bundle_${row.enrollment_ref.replace(/:/g, "_")}`, terms: offer };
  }
  private async issuerRequest(path: string, init = {}) {
    if (!this.config.nstack) throw new CourseCreditError(503, "Course funding service unavailable.");
    const key = decodeSecret(this.config.nstack.appSecret);
    try {
      const signer = localSigner(key);
      if (npubEncode(await signer.getPublicKey()) !== this.db.appNpub || this.config.nstack.appNpub && this.config.nstack.appNpub !== this.db.appNpub) throw new CourseCreditError(503, "Course funding issuer mismatch.");
      // Issuer-only routes: this signature asserts the app issuer, never a human identity.
      return await creditRequest(this.config.nstack.baseUrl, path, signer, init, this.config.nstack.fetch ?? fetch);
    } finally { key.fill(0); }
  }
  async bind(id: number, npub: string, orderId: string) {
    const row = await this.record(id);
    if (!this.config.courseCreditEnabled || !row || row.owner_npub !== npub) throw new CourseCreditError(403, "Course credit checkout unavailable.");
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new CourseCreditError(400, "Invalid course credit order.");
    const binding = await this.issuerRequest(`/api/v4/onboarding/bundles/${orderId}`);
    const terms = JSON.parse(row.terms_json);
    if (binding.order_id !== orderId || binding.owner_npub !== npub || binding.issuer_npub !== this.db.appNpub || binding.enrollment_ref !== row.enrollment_ref
      || binding.offer_version !== row.offer_version || !binding.terms || !sameTerms(terms, binding.terms)
      || binding.checkout_metadata?.nstack_bundle_order_id !== orderId || binding.checkout_metadata?.nstack_account_id !== binding.account_id || binding.checkout_metadata?.nstack_bundle_offer_version !== row.offer_version) throw new CourseCreditError(409, "Course credit order does not match this enrolment.");
    if (row.order_id && row.order_id !== orderId) throw new CourseCreditError(409, "Course credit order is already bound.");
    const updated = await this.db.update("course_credit_enrolments", String(id), { order_id: orderId, account_id: binding.account_id, metadata_json: JSON.stringify(binding.checkout_metadata) }, { order_id: { is_null: true } });
    const current = updated ?? (await this.record(id))!;
    if (current.order_id !== orderId) throw new CourseCreditError(409, "Course credit order changed concurrently.");
    return current;
  }
  async checkoutAttempt(id: number, stripe: StripeClient) {
    let row = (await this.record(id))!;
    if (row.checkout_session_id) {
      const previous = await stripe.retrieveCheckoutSession(row.checkout_session_id);
      if (previous.status !== "expired" || previous.payment_status === "paid") return { row, existing: previous };
      const updated = await this.db.update("course_credit_enrolments", String(id), { checkout_key: randomUUID(), checkout_session_id: null },
        { checkout_key: { eq: row.checkout_key }, checkout_session_id: { eq: row.checkout_session_id } });
      row = updated ?? (await this.record(id))!;
    }
    return { row, existing: null };
  }
  async attachCheckout(id: number, key: string, sessionId: string) {
    const updated = await this.db.update("course_credit_enrolments", String(id), { checkout_session_id: sessionId },
      { checkout_key: { eq: key }, checkout_session_id: { is_null: true } });
    const row = updated ?? (await this.record(id))!;
    if (row.checkout_key !== key || row.checkout_session_id !== sessionId) throw new CourseCreditError(409, "Course checkout changed concurrently. Please retry.");
  }
  async validatePayment(id: number, session: CheckoutSession) {
    const row = await this.record(id);
    if (!row) return null; // Existing enrolments have no retroactive allowance.
    const terms: CourseCreditOffer = JSON.parse(row.terms_json);
    const metadata = JSON.parse(row.metadata_json ?? "{}");
    if (!row.order_id || session.client_reference_id !== row.enrollment_ref || session.amount_total !== terms.gross_amount_cents || session.currency?.toUpperCase() !== terms.gross_currency
      || session.payment_status !== "paid" || Object.keys(metadata).some(k => session.metadata?.[k] !== metadata[k])) throw new CourseCreditError(409, "Course payment does not match its frozen credit offer.");
    return { row, terms };
  }
  async refresh(id: number, session: CheckoutSession) {
    const binding = await this.validatePayment(id, session);
    if (!binding) return null;
    const { row, terms } = binding;
    const result = await this.issuerRequest(`/api/v4/onboarding/bundles/${row.order_id}/refresh`, { method: "POST", body: { session_id: session.id } });
    if (!result.settlement_id || result.account_id !== row.account_id) throw new CourseCreditError(503, "Course service credit is awaiting provider confirmation. Please retry.");
    await this.db.update("course_credit_enrolments", String(id), { funding_state: "verified" });
    return { status: "verified", allowanceUsdCents: terms.allowance_usd_cents, terms };
  }
  async receipt(id: number) {
    const row = await this.record(id);
    if (!row) return null;
    return { status: row.funding_state, terms: JSON.parse(row.terms_json) as CourseCreditOffer };
  }
}
