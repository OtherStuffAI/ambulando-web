# Shared service credit on the website

The account page reads the owner's authoritative NStack USD account, storage protection and agent holds. It opens or links an account using the existing owner-signed onboarding account endpoint; opening grants no credit and creates no workspace. New password accounts link while their newly generated key is available, returning password users link after legitimate decryption, and locked accounts show an explicit unlock action.

Cloud monthly usage remaining and dedicated Overflow balance projections are unavailable in the current backend contract. The website labels those gaps and retains the authoritative purchased/promotional/reserve breakdown rather than renaming historical money. Monthly expiry, allowance-first spending, subscription renewal and workspace provisioning require separately scoped NStack work.

The website does not store balances or grant credit from course enrolment/payment flags. Course allowance activation remains gated on commercial acceptance and configured trusted provider verification; the contingent source integration is described below.

## Authentication and transport

`src/shared/credit-request.ts` signs the exact configured NStack URL, method and serialized-body SHA-256 as a direct human NIP-98 event. It verifies the returned event, permits only the narrow financial routes, omits website cookies, refuses redirects and bounds network requests to 15 seconds. Only HTTPS or explicit loopback HTTP is supported. The deployment must allow the website origin through NStack CORS.

The session's login method selects the signer. Password sessions use a decrypted, identity-checked key in memory; they never probe an unrelated extension. Explicit extension sessions continue to use their extension even if a backup exists. No human operations are signed by the website app identity.

## Admin accounts

The session-authorized, read-only `GET /api/admin/users?after=<cursor>` returns up to 50 website users and an opaque next cursor. It selects only roster fields, including users without enrolments. NStack app-db remains the website's durable storage.

The browser reads all pages of `/api/v4/admin/hosting-accounts` under the administrator's own signature and joins by exact owner npub. NStack independently applies its platform-admin ACL. A website administrator who lacks that ACL sees balances unavailable. A missing account after a complete successful listing is labelled “No credit account found at last refresh”; offset pagination is not an atomic proof of absence and does not establish a monetary zero. An opened account reporting zero is displayed as USD zero. Per-account details and keyset transaction history come from NStack's admin financial routes.

## Top-ups and hosting protection

Historical funding contract: card top-up readiness comes from `/api/v4/onboarding/config`, including onboarding enablement, provider availability, test mode and the exact approved website `/account` return URL. The approved Overflow offer has no set purchase amounts or minimums, so this website version disables new top-up checkout and exposes no amount input. The legacy backend supports test-mode funding with bounds 2,100 to 1,000,000 cents; these are not approved Overflow terms. Existing payment status/history remains readable. An uncertain retry retains its amount and idempotency key; provider verification controls settlement. The page shows recent credited and pending top-ups separately from balances.

The owner may explicitly enable `current_next_720h_v1` per active paid workspace. This preserves the backend hourly tariff and introductory waiver. The website shows backend protection, coverage restrictions and available agent credit without calculating a replacement reserve or spendable ledger.

## Validation

Run `bun test ./test` and `bunx --no-install tsc --noEmit`. Browser tests launch installed Chrome and close their own browser contexts, local HTTP servers and relay fixtures.

For real cross-service browser coverage, start Tower's `tests/fixtures/hosting-account-http.ts` against a disposable PostgreSQL instance, then set `CREDIT_HTTP_FIXTURE=http://127.0.0.1:<fixture-port>` while running the website tests. This optional fixture uses public deterministic test identities and synthetic credit. Never point it at production. The fixture owner must stop it and remove its disposable database after the test run. Real integration verifies owner/password NIP-98, zero-account opening without a workspace, actual ledger entries, NStack admin ACLs and disabled funding gates; isolated browser fixtures exercise pagination, retries and provider failures.

## Historical contingent course funding

The historical US$26 allowance is not part of the new Onboarding Cohort offer and must not be selected for new commercial offers. Frozen existing receipts and settlement retries remain supported without backfill. Cloud allowance expiry/ordering must be implemented in the authoritative NStack ledger in separate scoped work.

Course service credit is implemented behind `COURSE_CREDIT_ENABLED` (default `false`) and `COURSE_CREDIT_OFFERS` (default `[]`). The latter is a JSON array of immutable versioned terms matching Tower's registered bundle offers. The supported contingent allowance is USD 26 purchased credit, with proposed nonexpiry, credit beginning at paid settlement, hosting introduction beginning at workspace activation and proportional gross-payment reversal. These source options are **not approved commercial activation**. Leave both deployments unconfigured until the terms, provider account and issuer are explicitly accepted.

Each configured offer supplies `version`, `gross_currency`, `gross_amount_cents`, `allowance_usd_cents: 2600`, `credit_kind: "purchased"`, `expiry: "never"`, `credit_starts: "paid_settlement"`, `hosting_intro_starts: "workspace_activation"`, and `reversal_policy: "proportional_gross_v1"`. Course price/currency must match the registered gross terms exactly; there is no exchange-rate conversion from a course fee to service credit.

New cohort creation rejects historical service-credit selections, and the editor offers none. Existing selected versions remain frozen and visible; the admin API rejects replacing or clearing them. A selected but disabled offer displays that credit checkout is unavailable. Existing non-bundled courses keep their existing checkout path. Before bundled checkout, the website freezes terms and a unique enrolment reference in additive app-db records. The browser signs owner preparation through `/api/v4/onboarding/account/bundles` using its newly created key or its session-selected, identity-checked signer. The server reads `/api/v4/onboarding/bundles/:id` with the registered website issuer identity and validates owner, account, enrolment, immutable offer and checkout metadata. Only then does it create Stripe Checkout with a stable idempotency key and those bindings.

Both browser return and webhook call the issuer refresh route. NStack independently retrieves provider session and refund/dispute evidence, performs the exactly-once shared ledger settlement and applies reversals. The website stores only checkout bindings and confirmation state, never spendable funds. A temporary credit-service failure keeps the legitimately paid seat confirmed and shows service credit pending; webhook processing remains retryable. Existing paid enrolments without an allowance record are never backfilled.

Additive migration `0002_course_credit_bindings` creates offer-selection and enrolment-binding tables; it does not change prior migration checksums or create a financial ledger. For the real course/browser integration, set `CREDIT_BUNDLE_HTTP_FIXTURE` to the enabled disposable Tower fixture. It uses a test-only provider adapter to verify actual website checkout, owner preparation, issuer binding, duplicate return/webhook handling and proportional refunds against shared PostgreSQL ledger state.

## Explicit administrator initialization

“Initialize missing credit accounts” enumerates every website roster page and sends missing exact npubs to `POST /api/v4/admin/hosting-accounts/ensure` in batches of at most 50. The actual session-selected platform administrator signs each request directly, including its body hash. The backend independently enforces its administrator ACL, opens zero accounts without promotions, memberships, workspaces or funding, preserves existing balances, and records durable idempotent audit receipts. The website preserves each batch's exact request and key through an uncertain response and rereads authoritative balances afterward. It never infers a monetary zero from a missing list entry or a failed request.

Use `CREDIT_ADMIN_HTTP_FIXTURE` for the optional real-browser initialization test. It covers users beyond the first roster page, a response lost after the backend commits, exact retry replay, ordinary-user denial and funded-account preservation. The action remains an explicit administrator operation; no production initialization is performed by source implementation or tests.
