# Ambulando account, checkout and setup contract — v1

Contract status: **v1 consumer contract** (2026-12-10). Implementation status: implemented in source and tested with in-process NStack/Stripe doubles, real Chrome and the real AI ledger binary; **test mode only, not deployed**. Owner: ambulando-web. Consumers: the website client, Ambulando Mac/Android onboarding (WP5/WP6). Money lives only in the AI service ledger ([ai-service-v1.md](ai-service-v1.md)); this website records provider objects and asks the ledger to allocate.

## 1. Password-local credentials

The password never leaves the client, for new accounts and for migration.

- **OPAQUE** via `@serenity-kit/opaque` **1.1.0** (exact pin; built on `opaque-ke` 4.0.0, whose changelog states it is synced with RFC 9807). Suite: ristretto255 OPRF, TripleDH over ristretto255 with SHA-512, Argon2id key stretching. Messages are base64url strings. Audits of `opaque-ke` (NCC, 2021) and serenity-kit (7ASecurity, 2023) cover those libraries at their audited versions, not this integration.
- **Key stretching** is chosen by the client at registration and stored with the credential (`ksf`): `memory-constrained` (Argon2id t=3, m=64 MiB, p=4; default) or `rfc-recommended` (t=1, m≈2 GiB, p=4). Login returns the stored `ksf`; unknown users get the default.
- **Identity backup**: NIP-49 `ncryptsec` (nostr-tools `nip49`, scrypt `log_n` 16, key-security byte `0x02`), stored as `{version: 2, scheme: "nip49", npub, ncryptsec}`. The server checks structure only (162 chars, version `0x02`, `log_n` 16–22, KSB ≤ 2); the client decrypts and verifies the recovered npub.
- **OPAQUE server setup** is created once, sealed with `APP_SECRET_KEY` in app settings and never overwritten. If it cannot be opened (wrong key), OPAQUE routes return `503 credentials_unavailable`; the rest of the site keeps working.
- **Key-possession proof**: kind `22242` event signed by the account key with tags `["challenge", <single-use /api/auth/challenge nonce>]` and `["purpose", "signup" | "credentials" | "setup-return"]`, at most 5 minutes old.

| Route | Auth | Body → result |
| --- | --- | --- |
| `POST /api/auth/opaque/register/start` | none (new account) or session (own username) | `{identifier, registrationRequest}` → `{registrationResponse, identifier, serverPublicKey}` |
| `POST /api/auth/signup` | proof `signup` | `{displayName, identifier, agentName?, registrationRecord, ksf, backup, proof}` → session + `{user}` |
| `POST /api/auth/opaque/login/start` | none | `{identifier, startLoginRequest}` → `{loginId, loginResponse, ksf}` (uniform for unknown, legacy and wrong-password cases) |
| `POST /api/auth/recovery/request` | none | uniform `503 email_recovery_unavailable` until verified email + mail provider exist |
| `POST /api/auth/opaque/login/finish` | none | `{loginId, finishLoginRequest}` → session + `{user, backup, credential}`; every failure is `401 invalid_credentials` |
| `PUT /api/me/credentials` | session + proof `credentials` | `{registrationRecord, ksf, backup, proof, expectedRevision}` → `{user, credential}`; CAS on revision (`409 revision_conflict`) |
| `GET /api/me/backup` | session | `{backup, credential: {scheme: "opaque"|"legacy_password"|"none", revision}}` |

Rate limit: 10 failed attempts per identifier per 10 minutes (`429`). Pending OPAQUE login states live in memory for 2 minutes (single website instance).

### Legacy accounts

Existing accounts keep their PBKDF2/AES-GCM backup and `Bun.password` hash until they migrate:

1. Authenticate with an existing session or a Nostr challenge (`/api/auth/nostr`).
2. `GET /api/me/backup`, decrypt locally, verify the npub.
3. OPAQUE registration + NIP-49 backup + `credentials` proof → `PUT /api/me/credentials`.
4. Only after the credential is durable is the legacy hash cleared (compare-and-set). The legacy route refuses any account that has an OPAQUE credential even if the hash removal failed.

The website does this automatically after a legitimate local unlock. New password signups through the legacy route are retired (`410 legacy_signup_retired`; `LEGACY_PASSWORD_SIGNUP=true` only for compatibility tests).

**Recovery (decided 2026-12-10: verified email recovery).** The website never falls back to sending a password. Password-only legacy users with no live session and no key need recovery: an expiring, single-use token sent to a **verified** address bound to the account, then local decryption and a fresh recovered-key proof before the OPAQUE switch; an email proof alone never replaces the identity or overwrites the encrypted backup. Today there are no verified addresses (the `email` column is an unverified signup identifier) and no authorised transactional mail provider, so `POST /api/auth/recovery/request` returns a uniform `503 email_recovery_unavailable`, sends nothing and changes nothing. The legacy `/api/auth/login` route is preserved for existing clients (`LEGACY_PASSWORD_LOGIN`, default on) but the website client no longer calls it.

## 2. Native authentication

Commerce and setup routes accept either the website session cookie or an exact-request NIP-98 signature by the account key: kind `27235`, `u` = the website's public origin + path + query, `method`, `payload` (SHA-256 of the body) when a body is present, at most 60 s old. Event ids are single-use.

## 3. Offer

| Product | Price | Effect |
| --- | --- | --- |
| Ambulando Cloud | USD 50/month (Stripe subscription) | per verified paid invoice: `monthly_included` USD 50 allocation for that invoice's period (expires at period end); one hosted workspace with 5 GB (see §6) |
| Managed AI top-up | USD 25 or USD 50 (one-time) | `purchased` allocation, carries forward |

Purchases require Stripe **test** mode unless `COMMERCE_LIVE_ENABLED=true`, and a configured `AI_SERVICE_URL`. No automatic purchases.

## 4. Routes

| Route | Result |
| --- | --- |
| `POST /api/cloud/setup` `{returnTo: "web"|"app"}` | durable setup attempt + hosted Checkout → `{attemptId, checkoutUrl}`; `409 subscription_exists` |
| `GET /api/cloud/setup/:id` | re-derives state from Stripe and operation receipts (safe to poll; resumes after restart) |
| `POST /api/cloud/setup/:id/return` | one-use return token (5 minutes) → `{token, url: "ambulando://setup-complete?attempt=…&token=…"}` |
| `POST /api/cloud/return/redeem` `{attemptId, proof}` | proof `setup-return` with `challenge` = token, signed by the attempt owner; consumes the token once → `{ready: <attempt view>}` |
| `POST /api/ai/topups` `{amountCents: 2500|5000}` | hosted Checkout → `{topupId, checkoutUrl}` |
| `GET /api/ai/topups/:id` | verifies the session with Stripe; credits once → `{state: checkout_open|paid_pending|credited|expired}` |
| `GET /api/ai/account` | ledger projection (§6 of ai-service-v1) + subscriptions + recent top-ups + payment mode |
| `POST /api/ai/retry` | re-runs failed operations |

Attempt states: `created → checkout_open → paid_pending → credit_ready_workspace_blocked | ready`. Attempt view: `{attemptId, state, subscriptionId, ai: {state}, workspace: {state, ref}, operations: [{id, kind, state, attempts, lastError}], lastError}`.

## 5. Payment verification and idempotency

- Redirects and webhook payloads only select which Stripe object to **re-retrieve**. A subscription invoice counts only when Stripe reports `status: paid`, `amount_paid: 5000`, `currency: usd`, matching `livemode`, a known subscription and a billing period. A top-up counts only when its Checkout Session is `complete`/`paid` for the exact amount, currency, mode and `client_reference_id`.
- Each provider object has separately idempotent operations (`payment_ops`): `<invoice>:ai`, `<invoice>:workspace`, `<checkout_session>:ai`. A done operation never runs again; the ledger also deduplicates by `source_ref` (`stripe:invoice:<id>:ai`, `stripe:checkout:<id>:ai`).
- A webhook event is marked processed only when no operation is left `failed`; otherwise it answers 500 so Stripe redelivers. `blocked` (a known external gap) does not hold the event.
- Monthly credit goes to the subscriber's **personal** ledger account; payer grants decide which agents spend it.
- **Refunds and lost disputes** (`charge.refunded`, `charge.refund.updated`, `charge.dispute.closed` with status `lost`): the charge/dispute is re-retrieved, mapped through its PaymentIntent to exactly one of our allocations (top-up Checkout Session or subscription invoice), and each succeeded refund (`stripe:refund:<id>`) or lost dispute (`stripe:dispute:<id>`) is reversed once for its amount; unspent credit is removed first and any spent portion becomes ledger debt. Unknown or ambiguous charges reverse nothing. This is an implementation choice pending defined commercial refund rules: refunded money never leaves spendable credit behind.

## 6. Workspace provisioning gap

The verified NStack path (Tower `docs/contract/onboarding-v1.md`) provisions a workspace only after **NStack-verified funding** into the NStack hosting ledger; there is no subscription funding contract and no credit-mint API. The `workspace` operation therefore reports `blocked: nstack_subscription_funding_unavailable` instead of pretending. Proposed resolution (needs Tower authority): an issuer-verified `cloud_monthly_v1` order, like existing course bundle orders, so NStack verifies each invoice itself and funds/provisions; ambulando-web then drives owner-signed `POST /api/v4/onboarding/intents/{id}/provision`. The `WorkspaceProvisioner` port in `src/commerce.ts` is where that adapter plugs in.

## 7. Balances shown to customers

The account page shows **Managed AI credit** (Ambulando ledger: available, monthly included with expiry, purchased, held, owed, admission state, USD 25/50 top-ups) separately from the **NStack hosting account** (hosting/storage balances; its agent fields are labelled as legacy NStack agent holds).
