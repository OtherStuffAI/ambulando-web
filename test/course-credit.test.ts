import { expect, test } from "bun:test";
import { verifyEvent } from "nostr-tools";
import { npubEncode, nsecEncode } from "nostr-tools/nip19";
import { setup, signupBody, stripeKeys } from "./helpers.ts";
import { signStripePayload } from "../src/stripe.ts";
import type { CourseCreditOffer } from "../src/course-credit.ts";

export const offer: CourseCreditOffer = { version: "fixture-course-v1", gross_currency: "AUD", gross_amount_cents: 49500, allowance_usd_cents: 2600,
  credit_kind: "purchased", expiry: "never", credit_starts: "paid_settlement", hosting_intro_starts: "workspace_activation", reversal_policy: "proportional_gross_v1" };

test("course credit freezes terms, verifies issuer/owner/order bindings, retries one checkout and reuses provider refresh for return/webhook", async () => {
  const s = await setup();
  s.app.config.courseCreditEnabled = true; s.app.config.courseCreditOffers = [offer];
  const input = await signupBody();
  const orderId = "9eb91740-5ac8-4f03-8379-a2405c87b032", accountId = "synthetic-account";
  let reference = "", wrongOwner = true, refreshFails = false, refreshCalls = 0;
  const metadata = { nstack_bundle_order_id: orderId, nstack_account_id: accountId, nstack_bundle_offer_version: offer.version };
  s.app.config.nstack = { baseUrl: "https://course-credit.example", ownerNpub: s.nstack.owner, appSecret: nsecEncode(s.nstack.appSk), appNpub: s.nstack.nstack.appNpub,
    fetch: (async (_url: any, init: any) => {
      const event = JSON.parse(atob(init.headers.authorization.slice(6)));
      expect(verifyEvent(event)).toBe(true); expect(String(npubEncode(event.pubkey))).toBe(s.nstack.nstack.appNpub);
      if (init.method === "POST") {
        refreshCalls++;
        expect(event.tags).toContainEqual(["payload", new Bun.CryptoHasher("sha256").update(init.body).digest("hex")]);
        return refreshFails ? Response.json({ error: "Temporary funding failure" }, { status: 503 }) : Response.json({ credited: refreshCalls === 1, settlement_id: "verified-provider-settlement", account_id: accountId });
      }
      return Response.json({ order_id: orderId, account_id: accountId, owner_npub: wrongOwner ? "other" : input.npub, issuer_npub: s.nstack.nstack.appNpub,
        enrollment_ref: reference, offer_version: offer.version, terms: offer, checkout_metadata: metadata });
    }) as typeof fetch };
  await s.admin.put("/api/admin/stripe", stripeKeys);
  const created = await s.admin.post("/api/admin/cohorts", { title: "Bundled course", slug: "bundled-course", status: "published", priceCents: 49500 });
  const historical = (await (await s.admin.get("/api/admin/cohorts")).json()).cohorts.find((c: any) => c.slug === "bundled-course");
  if (historical) await s.app.store.db.update("course_credit_offers", String(historical.id), { offer_version: offer.version });
  expect(created.status).toBe(201);
  expect((await s.admin.put(`/api/admin/cohorts/${historical.id}`, { tagline: "Preserved legacy terms" })).status).toBe(200);
  expect((await s.admin.put(`/api/admin/cohorts/${historical.id}`, { creditOfferVersion: "" })).status).toBe(400);
  const client = s.anon();
  const prepared = await (await client.post("/api/courses/bundled-course/enrol", input.body)).json();
  expect(prepared.status).toBe("credit_prepare"); expect(s.stripe.created).toBe(0);
  expect(prepared.credit.terms).toEqual(offer); reference = prepared.credit.enrollment_ref;
  const path = `/api/enrolments/${prepared.enrolmentId}/credit-checkout`;
  expect((await client.post(path, { order_id: orderId })).status).toBe(409); expect(s.stripe.created).toBe(0);
  wrongOwner = false;
  expect((await client.post(path, { order_id: orderId })).status).toBe(200);
  expect((await client.post(path, { order_id: orderId })).status).toBe(200);
  expect(s.stripe.created).toBe(1);
  const original = [...s.stripe.sessions.values()][0];
  s.stripe.expire(original.id);
  expect((await (await client.get(`/api/enrolments/confirm?session_id=${original.id}`)).json()).status).toBe("failed");
  expect((await client.post(path, { order_id: orderId })).status).toBe(200);
  expect(s.stripe.created).toBe(2);
  const session = [...s.stripe.sessions.values()].at(-1)!;
  expect(session.params.idempotencyKey).not.toBe(original.params.idempotencyKey);
  expect(session.params).toMatchObject({ amountCents: 49500, currency: "aud", clientReferenceId: reference, metadata });
  s.stripe.pay(session.id);
  refreshFails = true;
  const pending = await (await client.get(`/api/enrolments/confirm?session_id=${session.id}`)).json();
  expect(pending.status).toBe("paid"); expect(pending.courseCredit.status).toBe("pending");
  expect((await s.app.store.enrolmentById(prepared.enrolmentId))!.status).toBe("paid");
  refreshFails = false;
  const confirmed = await (await client.get(`/api/enrolments/confirm?session_id=${session.id}`)).json();
  expect(confirmed.courseCredit).toMatchObject({ status: "verified", terms: offer });
  const raw = JSON.stringify({ id: "evt_bundle_fixture", type: "checkout.session.completed", data: { object: session } });
  const webhook = await s.anon().req("POST", "/api/stripe/webhook", raw, { "stripe-signature": signStripePayload(raw, stripeKeys.webhookSecret) });
  expect(webhook.status).toBe(200); expect(refreshCalls).toBe(3);
  const row = await s.app.store.db.get("course_credit_enrolments", String(prepared.enrolmentId));
  expect(JSON.parse(row!.terms_json)).toEqual(offer); expect(row!.funding_state).toBe("verified");
  expect((await s.app.store.listCohorts()).find(c=>c.slug === "bundled-course")!.price_cents).toBe(49500);
});

test("course credit is off by default, does not fund existing payments and rejects unregistered or price-mismatched offers", async () => {
  const s = await setup();
  s.app.config.courseCreditOffers = [offer];
  expect((await s.admin.post("/api/admin/cohorts", { title: "New", slug: "new", priceCents: 49500, creditOfferVersion: offer.version })).status).toBe(400);
  expect(s.app.config.courseCreditEnabled).toBe(false);
  expect((await s.admin.post("/api/admin/cohorts", { title: "Bad", slug: "bad", priceCents: 2100, creditOfferVersion: offer.version })).status).toBe(400);
  expect((await s.admin.post("/api/admin/cohorts", { title: "Bad", slug: "bad", priceCents: 49500, creditOfferVersion: "unregistered" })).status).toBe(400);
  await s.admin.put("/api/admin/stripe", stripeKeys);
  const gated = await (await s.admin.post("/api/admin/cohorts", { title: "Gated", slug: "gated", status: "published", priceCents: 49500 })).json();
  await s.app.store.db.update("course_credit_offers", String(gated.cohort.id), { offer_version: offer.version });
  const input = await signupBody();
  const result = await s.anon().post("/api/courses/gated/enrol", input.body);
  expect(result.status).toBe(503); expect(s.stripe.created).toBe(0);
  expect(await s.app.store.db.query("course_credit_enrolments")).toEqual([]);
});

test("new cohorts reject historical allowances and existing paid enrolments remain unchanged", async () => {
  const s = await setup(); await s.admin.put("/api/admin/stripe", stripeKeys);
  const course = await (await s.admin.post("/api/admin/cohorts", { title: "Original", slug: "original", status: "published", priceCents: 49500 })).json();
  const input = await signupBody(), client = s.anon();
  const checkout = await (await client.post("/api/courses/original/enrol", input.body)).json();
  const id = new URL(checkout.checkoutUrl).pathname.slice(1); s.stripe.pay(id);
  expect((await client.get(`/api/enrolments/confirm?session_id=${id}`)).status).toBe(200);
  s.app.config.courseCreditEnabled = true; s.app.config.courseCreditOffers = [offer];
  expect((await s.admin.put(`/api/admin/cohorts/${course.cohort.id}`, { creditOfferVersion: offer.version })).status).toBe(400);
  const confirmed = await (await client.get(`/api/enrolments/confirm?session_id=${id}`)).json();
  expect(confirmed.courseCredit).toBeNull(); expect(confirmed.status).toBe("paid");
  expect(await s.app.store.db.query("course_credit_enrolments")).toEqual([]);
});
