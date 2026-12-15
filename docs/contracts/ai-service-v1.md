# Ambulando AI service contract — v1

Contract status: **frozen v1 consumer contract** (2026-12-10; aligned with native-ip `docs/local-agent-contracts-v1.md` §5).
Implementation status: implemented in `services/ai`, tested on disposable PostgreSQL with a loopback fake upstream. **Not yet verified live**: no deployment, no real Tinfoil key or tariff, no official-client attestation/EHBP/streaming/usage test against a real enclave. Owner: ambulando-web repository, `services/ai`. Consumers: the native agent host (Mac/Android, WP1/WP2/WP5/WP6) and ambulando-web (WP3). Breaking changes require `v2` paths; additive fields may appear in `v1` responses and clients must ignore unknown fields.

The service has two jobs:

1. **Encrypted relay.** It forwards Tinfoil EHBP ciphertext between an on-device Tinfoil client and an exact allowlisted Tinfoil upstream. It attaches the upstream Tinfoil key server-side, never decrypts bodies and never has a plaintext fallback.
2. **The single managed-AI ledger.** It is the only financial authority for managed Tinfoil credit. Hosting/storage accounting stays in NStack. BYO providers and installed CLI adapters never touch this service.

## 1. Money

- All amounts are signed 64-bit integers in **pico-USD**; JSON field names say so explicitly (`pico_usd`), never micro-USD or dollars (`1 USD = 1_000_000_000_000`), customer retail price. JSON carries them as decimal strings (`"210000000000"`) plus a display string (`"USD 0.21"`). No floating point anywhere in accounting.
- Usage charges are rounded **up** to a whole pico-USD per call.
- **Admission gate.** Account and agent status use the lowest active reservation at the default output cap. The old USD 0.21 display fallback applies only with an empty catalogue. A model needs an active tariff to start. Each safe active tariff in `GET /v1/tariffs` also reports its own `minimum` amount. Compare exact `pico_usd` strings as integers because display amounts truncate fractional cents.
- **Top-up options** offered to clients: USD 25 and USD 50 (`[2500, 5000]` cents). The service never initiates purchases; ambulando-web sells them.

### Lots and spend order

| Lot kind | Source | Expiry | Spend order |
| --- | --- | --- | --- |
| `monthly_included` | one per verified paid subscription period (ambulando-web allocation) | end of that billing period | first, earliest expiry first |
| `trial` | signed self-credit or authorized test trial | never for self-credit | after monthly |
| `purchased` | verified USD 25/50 top-up | never (carries forward) | after trial, oldest first |
| `adopted` | explicit, audited administrator adoption of pre-existing balance | as recorded | after purchased |

Expiry follows the existing website terms (monthly allowance expires at renewal; purchased credit carries forward). Recorded as Rick's implementation choice under delegated decision authority, 2026-12-10.

`available = Σ unexpired lot remaining − Σ open hold amounts − outstanding debt`.

`debt` arises only when an actual settled charge exceeds what the account's lots can cover. It is repaid first from the next allocation. A prepaid account needs zero debt and enough available credit for the exact model reservation. GPT-OSS at 300,000 pico-USD per prompt token and 1,200,000 per output token reserves USD 0.049152 at the default 8,192 output cap.

### Personal billing and manual credit

From build `2026.12.15.1`, every new personal call requires the normal model hold and incurs the ordinary per-call debit on settlement. Account, agent and personal usage responses return `unlimited: false`. Display the actual available balance. Historical waived reservations retain their settlement terms and usage statistics. No historical charges or lots change. Startup issues no credit.

An eligible human confirms each USD 1,000 non-cash grant on Web `/admin/usage`. Web accepts only a same-origin Nostr admin session at `POST /api/admin/ai/self-credit` with the session key as signer. The extension signs kind 27235 with empty content, the absolute AI origin plus `/admin/v1/self-credit` as `u`, method `POST`, SHA-256 hex `payload`, a fresh 32-character lowercase hex `nonce` and timestamp within 60 seconds. No query string. Forward the Nostr authorization and exact application/json bytes of `JSON.stringify({request_id: uuid})` with a lowercase UUIDv4. No amount or recipient is accepted.

AI independently validates the signature, replay protection and runtime `SELF_CREDIT_NPUBS` membership (disabled by default). Configure only the designated human public npub, separate from reporting and allocation identities. AI credits the signer’s personal trial balance in either payment mode, repaying debt first. The reserved source `self-credit:v1:<npub>:<request_id>` and signed event ID distinguish these allocations for audit. Allocators cannot create or reverse them.

Success returns `{request_id, owner, amount: "1000000000000000", replayed: boolean}` with the signer npub as owner. Refresh personal usage after success. On uncertain delivery retry the same actor and UUID with a fresh signed event. A committed allocation returns `replayed: true` without another credit. Only a separately confirmed grant uses a new UUID.

### Entries

Every balance change is an append-only `ledger_entries` row (`UPDATE`/`DELETE` are rejected by database triggers). Kinds: `allocation`, `hold`, `hold_release`, `charge`, `expiry`, `reversal`, `adjustment`, `debt`, `debt_repayment`. Every entry names its account, lot (when applicable), call (when applicable), idempotency key and actor. Balances shown to customers are projections derived from lots, holds and entries; `GET /admin/v1/audit` re-derives them.

## 2. Identities and authentication

Every authenticated request carries `Authorization: Nostr <base64(event)>`, a NIP-98 kind `27235` event:

- `u` tag: the exact absolute request URL (scheme, host, path and query) as configured in `PUBLIC_BASE_URL`.
- `method` tag: the exact HTTP method.
- `payload` tag: lowercase hex SHA-256 of the exact request body bytes. Required whenever a body is present. For relay calls this is the SHA-256 of the **ciphertext** body.
- `created_at` within ±60 s of server time. Each event id is accepted once (replay cache, 10 minutes). For self-credit a fresh nonce is mandatory. Event ids are deterministic, so clients SHOULD add a random `nonce` tag; without it a same-second retry of an identical request is refused as a replay (`401`), and the client simply re-signs.

| Caller | Key | Routes |
| --- | --- | --- |
| Agent host | agent Nostr key in native host custody | `/v1/relay/*`, `GET /v1/calls/:id`, `GET /v1/agent/status` |
| Payer (human) | human key (client vault) | `/v1/account*`, `/v1/grants*`, `GET /v1/calls*` for own account |
| ambulando-web | registered website app key (`ALLOCATOR_NPUBS`) | `/internal/v1/*` except usage |
| Administrator | `ADMIN_NPUBS` | `/admin/v1/*` except usage and self-credit |
| Eligible human | `SELF_CREDIT_NPUBS` | POST `/admin/v1/self-credit` only |
| Web reporting server | dedicated `REPORTER_NPUBS` | POST `/internal/v1/usage` and `/admin/v1/usage` only |

The Tinfoil SDK inside the worker sends `Authorization: Bearer <anything>` to the native bridge. The native host removes it, verifies the outbound URL is this service's relay, and signs NIP-98 itself. The worker never holds the agent key. The signing helper only signs requests to the configured relay origin and fixed route set.

## 3. Payer grants

A payer authorises one agent to spend from one billing account.

`POST /v1/grants` (payer-signed)

```json
{
  "grant_id": "uuid (client-generated, idempotency key)",
  "account_id": "uuid (payer's personal account or a workspace account the payer administers)",
  "agent_npub": "npub1...",
  "workspace_id": "optional NStack workspace id the agent works for",
  "expires_at": "optional RFC3339"
}
```

The request's NIP-98 event (which commits to the exact body hash) is stored as the grant's signed evidence. Replaying the same `grant_id` with identical terms returns the original grant; different terms return `409 grant_conflict`.

- `GET /v1/grants?account_id=` lists grants for accounts the caller owns/administers.
- `DELETE /v1/grants/:grant_id` (payer-signed) revokes immediately. Revocation is checked atomically at admission. Calls already admitted complete and settle normally.
- `GET /v1/agent/status` (agent-signed) returns the agent's active grants and, for each, `admission: "ok" | "insufficient_credit" | "debt" | "revoked" | "expired"`. Agents receive `available_at_least_gate: bool` and `unlimited: false` without the payer balance.

A personal account is opened implicitly for the payer npub on first `GET /v1/account`. Workspace accounts are created by ambulando-web provisioning (`/internal/v1/accounts`) with listed administrator npubs.

## 4. Relay

Base: `{PUBLIC_BASE_URL}/v1/relay/`. Configure the official Tinfoil JS SDK (`tinfoil` 2.x) inside the worker as:

```ts
const router = await RouterHTTPClient.create({
  transport: { kind: "ehbp", proxyURL: `${bridgeBase}/v1/relay/` },
  fetchAttestation: attestationRelay(`${bridgeBase}/v1/relay`),
  fetchRouterAttestation: routerAttestationRelay(`${bridgeBase}/v1/relay`),
});
const client = new OpenAIClient(router, { bearerToken: "bridge" });
```

`bridgeBase` is the native host's ciphertext-only stdio/loopback bridge; the host forwards to `PUBLIC_BASE_URL`. Attestation is **verified in the SDK on the device**; the relay only moves bytes.

### 4.1 Attestation passthrough (no billing, no upstream key)

- `GET /v1/relay/.well-known/tinfoil-attestation?nonce=<hex>&enclave=<host>` → `https://<host>/.well-known/tinfoil-attestation?nonce=<hex>`. `<host>` must be an allowed upstream host (§4.3).
- `GET /v1/relay/router-attestation?nonce=<hex>[&exclude=<hosts>]` → `https://atc.tinfoil.sh/router-attestation?...`. Status, body and `Tinfoil-Router-Host` are returned unchanged. A returned `Tinfoil-Router-Host` that is a `*.tinfoil.sh` HTTPS host is added to the relay's announced-router set for `ROUTER_HOST_TTL` (default 1 h).

Agent-signed (NIP-98, no body). Rate-limited per agent.

### 4.2 Inference

`POST /v1/relay/v1/chat/completions` (also `/v1/relay/v1/responses`). Agent-signed; `payload` = SHA-256 of the ciphertext body.

Required request headers:

| Header | Meaning |
| --- | --- |
| `X-Tinfoil-Enclave-Url` | upstream router/enclave origin chosen by the SDK; must be an allowed host |
| `Ehbp-Encapsulated-Key` | forwarded unchanged; exactly one instance |
| `X-Ambulando-Call-Id` | client-generated UUID; idempotency key for this call |
| `X-Ambulando-Grant-Id` | payer grant to charge |
| `X-Tinfoil-Model` | model; must equal the plaintext body's model (the enclave enforces this) and have an active retail tariff |
| `X-Tinfoil-Max-Output-Tokens` | optional; the relay clamps it to the tariff's `max_output_tokens` and always sets it upstream |

The relay sets upstream: `Authorization: Bearer <TINFOIL_API_KEY>`, `X-Tinfoil-Request-Usage-Metrics: true`, `X-Tinfoil-Completion-Count: 1`, `X-Tinfoil-Model`, `X-Tinfoil-Max-Output-Tokens`, `Ehbp-Encapsulated-Key`, `Content-Type`, `Accept`. It strips every other client header. It forwards to `https://<allowed host><path>` with redirects disabled, TLS verification on, and the resolved IP checked to be public.

The response status, `Ehbp-Response-Nonce`, `Content-Type` and the ciphertext body are streamed back unchanged as they arrive (no buffering, no compression, no `Content-Length` rewrite). `X-Ambulando-Call-Id` is echoed. The usage header/trailer `X-Tinfoil-Usage-Metrics` is consumed by the relay and not forwarded.

### 4.3 Allowed upstream hosts

`TINFOIL_UPSTREAM_HOSTS` (exact hostnames, e.g. `inference.tinfoil.sh`) plus hosts announced by `Tinfoil-Router-Host` through §4.1 within their TTL. Every host must be HTTPS on port 443 and end in `.tinfoil.sh`. Anything else is `400 upstream_not_allowed` before admission.

## 5. Call lifecycle

```
admitted(held) -> dispatched -> settled
                             -> pending_reconcile -> settled | resolved_released | resolved_written_off
held -> released   (only when no dispatch was ever recorded)
```

1. **Admission** (one Postgres transaction, `SELECT … FOR UPDATE` on the billing account): grant exists for this agent, not revoked/expired; prepaid account has no debt and `available >= model_hold`; tariff active for the model. Inserts the call (unique `call_id`, bound to the authenticated agent, the grant's payer account, the model, the upstream host/path and the SHA-256 of the exact ciphertext body that the NIP-98 `payload` tag committed to) and a prepaid hold of `context_ceiling × highest_input_rate + effective_output_cap × output_rate`. The relay freezes the tariff and the smaller of the tariff cap and any explicit positive output cap. It forwards the same cap for [enclave enforcement](https://docs.tinfoil.sh/guides/proxy-server). This applies per generation. Prompt estimates and expected cache hits never reduce the hold. Concurrent calls require the sum of their holds. Unknown context ceilings and arithmetic overflow prevent admission.
2. **Dispatch** is committed before the upstream request starts.
3. **Settlement** from `X-Tinfoil-Usage-Metrics`: `charge = ceil(prompt_uncached × input + cached × cached_input + completion × output)` using the call's frozen tariff. Matching complete usage maps across headers or trailers count once. Conflicts require review. The hold is released and the prepaid charge debited across lots in spend order in one transaction. If lots cannot cover the charge, the shortfall becomes `debt` (for example after an in-flight reversal or expiry).
4. **Uncertainty**: missing, ambiguous or unparseable usage, usage beyond the prompt or output bound, usage above the frozen output cap, automatic prepaid charge above the recorded hold, model mismatch in usage, unpriced dimensions (`web_search_calls > 0`, `other_cost_usd > 0`, cached tokens without a cached tariff unless verified under the historical exception below), upstream reset, relay crash after dispatch → `pending_reconcile`. The hold stays; nothing is charged from a guess and nothing is released on a timeout. If the client disconnects, the relay keeps reading upstream (bounded by `DRAIN_TIMEOUT`, default 120 s, and `DRAIN_MAX_BYTES`) to obtain the trailer.
5. **Release** only when the upstream request was never sent (admission succeeded, dispatch never committed, or the connection to upstream failed before any byte was written), or when upstream refused without usage: 401/402/403 (the relay's own key/account was refused; observed live, Tinfoil's enclave-hosted router seals its `invalid_api_key` 401 with a response nonce), or another client error (400, 404, 405, 413, 415, 422) **without** an `Ehbp-Response-Nonce` (produced before the enclave opened the request, EHBP §5.3). Tinfoil documents that "failed or rejected requests are not billed" (tinfoil.sh/pricing, read 2026-12-10). Reason `upstream_rejected_unbilled_<status>`. 5xx, 429, rejections carrying a nonce and anything with usage follow step 3/4.
6. **Duplicate `call_id`**: never re-dispatches, whatever headers or body accompany it. For the agent that made the call it returns `409 call_replayed` with the original receipt (including `ciphertext_sha256`), so a tampered header or reused id cannot move billing to another payer, grant or model. Any other authenticated agent gets `409 call_id_unavailable` with no receipt, account or digest data.
7. **Startup recovery**: calls left `held` without dispatch are released; calls left `dispatched` become `pending_reconcile`.
8. **Reviewed resolution** (`POST /admin/v1/calls/:id/resolve`, admin-signed): `{"resolution":"settle","usage":"prompt=10,completion=1,model=gpt-oss-120b","evidence":"..."}`, `{"resolution":"release","evidence":"..."}` or `{"resolution":"write_off","evidence":"..."}`. Every resolution is an audited entry naming the administrator.

The GPT-OSS tariff dated 2026-12-14 prices cached and uncached input at the same rate. For the exact legacy GPT-OSS tariff dated 2026-12-10, cached tokens can use the frozen input rate only when the independent provider cost matches full-prompt list pricing exactly. The provider signal never sets the retail price. A signed administrator may omit `usage` when settling this legacy tariff’s HTTP 200 calls pending specifically for missing cache pricing. The service reuses the stored receipt and verifies the cost. Ambiguous receipts require separate evidence.

## 6. Account projection

`GET /v1/account` (payer-signed; also `?account_id=` for workspace accounts the caller administers):

```json
{
  "version": 1,
  "account_id": "uuid",
  "owner": {"kind": "person", "npub": "npub1..."},
  "currency": "USD",
  "available": {"pico_usd": "0", "display": "USD 0.00"},
  "monthly_included": {"pico_usd": "...", "display": "...", "expires_at": "RFC3339|null"},
  "purchased": {"pico_usd": "...", "display": "..."},
  "trial": {"pico_usd": "...", "display": "..."},
  "held": {"pico_usd": "...", "display": "...", "open_calls": 0},
  "pending_reconcile": {"count": 0},
  "debt": {"pico_usd": "0", "display": "USD 0.00"},
  "unlimited": false,
  "admission": {"state": "ok|insufficient_credit|debt", "minimum": {"pico_usd": "49152000000", "display": "USD 0.04"}},
  "topup_options_usd_cents": [2500, 5000],
  "as_of": "RFC3339"
}
```

`GET /v1/account/entries?account_id=&after=<cursor>&limit=` — keyset-paginated append-only history.
`GET /v1/calls/:call_id` — receipt: state, model, tariff version, `ciphertext_sha256`, usage observation, charge, hold, timestamps. This is the retrieval path for streaming or interrupted calls: settlement happens after the stream ends, so the host polls the receipt until it leaves `dispatched`. Visible to the agent that made it and to the payer account's owners.

## 7. Internal allocation API (ambulando-web → ledger)

Signed by an `ALLOCATOR_NPUBS` key. Every operation is idempotent by `source_ref`; same `source_ref` with identical parameters replays the original result, different parameters return `409 allocation_conflict`.

- `POST /internal/v1/accounts` `{ "owner_kind": "person"|"workspace", "owner_ref": "npub1…|workspace-id", "admin_npubs": ["npub1…"] }` → account (idempotent on owner).
- `POST /internal/v1/accounts/projection` `{ "owner_kind": "person", "owner_ref": "npub1…" }` → the §6 account projection (opens a zero account if missing). Read-only for the website, which cannot sign as a locked password user.
- `POST /internal/v1/allocations`

```json
{
  "source_ref": "stripe:invoice:in_123:ai",
  "account_id": "uuid",
  "kind": "monthly_included|purchased",
  "amount_cents": 5000,
  "period_start": "RFC3339 (monthly only)",
  "period_end": "RFC3339 (monthly only; lot expiry)",
  "evidence": {"provider": "stripe", "mode": "test|live", "object": "in_123", "amount_paid": 5000, "currency": "usd"}
}
```

Allowed amounts: `monthly_included` 5000 cents once per `(account, period_start)`; `purchased` 2500 or 5000 cents. `evidence.mode` must match the service's `PAYMENT_MODE` (default `test`), so test-mode payments can never mint live credit.

The existing allocator can also submit `kind: "trial"` for exactly 2100 USD cents on an existing account when `PAYMENT_MODE=test`. Omit both period fields and send `evidence: {"mode":"test","authorization_id":"<non-nil authorization UUID>"}` with `source_ref: "test:trial:<authorization UUID>:<account UUID>"` (canonical lowercase UUIDs in the source reference). Use the same authorization UUID on retry. Each account has its own source reference for that authorization. The allocation is recorded as a trial lot and contributes to `available`. Settlement spends expiring monthly credit first, then trial, purchased and adopted credit.

- `POST /internal/v1/reversals` `{ "source_ref": "stripe:refund:re_123", "allocation_source_ref": "stripe:invoice:in_123:ai", "amount_cents": 5000 }` removes unspent remaining credit from that lot; any already-spent portion becomes debt.

## 8. Errors

JSON `{"error": "<code>", "message": "…", …}`. Relay errors before upstream are plaintext JSON without `Ehbp-Response-Nonce` (the SDK surfaces them as unauthenticated errors, per EHBP §5.3).

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `bad_request`, `upstream_not_allowed`, `missing_header`, `model_not_priced` | malformed or disallowed request |
| 401 | `unauthenticated` | missing/invalid NIP-98, wrong URL/method/payload, stale, replayed |
| 402 | `insufficient_credit` | below the model hold. Body includes `minimum`, `available` and `topup_options_usd_cents` |
| 402 | `account_debt` | outstanding debt must be repaid by allocation |
| 403 | `grant_invalid` | grant missing, not for this agent, revoked or expired |
| 403 | `forbidden` | caller lacks the role |
| 409 | `call_replayed` | duplicate call id from the same agent; body includes the receipt |
| 409 | `call_id_unavailable` | call id already used by another agent; no data returned |
| 409 | `grant_conflict`, `allocation_conflict` | idempotency key reused with different terms |
| 413 | `body_too_large` | `MAX_REQUEST_BYTES` exceeded |
| 429 | `rate_limited` | per-agent/global concurrency or rate limits |
| 502 | `upstream_unavailable` | upstream connect failure before dispatch (hold released) |
| 503 | `service_unavailable` | database unavailable or relay disabled |

## 9. Deployment

Separate CapRover app (`services/ai/captain-definition`), port 80, `GET /health` (database reachable, migrations applied, build id, relay enabled flag). Persistent state lives only in Postgres (`DATABASE_URL`), a separate CapRover app/volume that survives replacement of either application. Required env: `DATABASE_URL`, `PUBLIC_BASE_URL`, `TINFOIL_API_KEY` (relay only), `TINFOIL_UPSTREAM_HOSTS`, `ALLOCATOR_NPUBS`, `ADMIN_NPUBS`, `PAYMENT_MODE` (`test`|`live`). The reverse proxy must not buffer responses (`proxy_buffering off` for `/v1/relay/`) and must pass `Ehbp-*` and `X-Tinfoil-*` headers.

## 10. Not claimed

- The relay sees identity, timing, sizes and billing metadata.
- A modified client can send other content shapes; admission does not depend on inspecting bodies.
- The [model hold](../../services/ai/README.md#model-holds) covers one bounded generation. Encrypted built-in tool loops, provider enforcement failures and unpriced fees can exceed it.

## Read-only AI Usage & Billing

Sign GET `/v1/account/usage?limit=25` with a fresh personal NIP-98 event for the exact URL. Append `&before=<next_before>` for older history. The optional limit is 1–100. Reject a page unless `owner.kind` is person and `owner.npub` matches the current personal signer. No owner selector is accepted. An unknown signer with a valid signature gets an empty report without account creation. Authentication still records replay protection.

Example response with a one-dollar purchase and one charge

```json
{
  "owner":{"kind":"person","npub":"npub1…"},
  "available":"999946000000","held":"0","monthly":"0","purchased":"999946000000",
  "trial":"0","adopted":"0","debt":"0",
  "daily":[{"key":"2026-12-12","spend":"54000000","tokens":120}],
  "monthly_spend":[{"key":"2026-12","spend":"54000000","tokens":120}],
  "agents":[{"key":"npub1…","spend":"54000000","tokens":120}],
  "models":[{"key":"gpt-oss-120b","spend":"54000000","tokens":120}],
  "history":[
    {"id":"4","at":"2026-12-12T12:00:00.000000Z","kind":"charge","delta":"-54000000","agent":"npub1…","model":"gpt-oss-120b","tokens":120},
    {"id":"1","at":"2026-12-12T11:00:00.000000Z","kind":"allocation","delta":"1000000000000","agent":null,"model":null,"tokens":null}
  ],
  "next_before":null
}
```

Money is a signed decimal integer string in pico-USD. Available equals unexpired monthly, purchased, trial and adopted balances less holds and debt. A charge combines lot debits and new call debt. Holds affect availability only. Other entries show net lot movement less debt movement. Breakdown totals cover settled calls by UTC settlement date, excluding adjustments. Tokens count prompt plus completion once and are null if incomplete. History descends by ledger ID. Null cursor ends pagination. Each request takes a new database snapshot and repeats all-time aggregates, so never add totals across pages. Large ledgers may need aggregate indexes or rollups after load testing.

### Web binding and release checks

1. Provision a dedicated server-only Nostr signing pair. On the AI service set `REPORTER_NPUBS` to its public npub (comma-separated during rotation). Keep it separate from allocator, administrator and NStack credentials. The service refuses overlap with its write roles. This signer can read all customer reports, so restrict it to the trusted Web backend.
2. Build the AI app from `services/ai` with `AMBULANDO_AI_BUILD` identifying the revision. Keep the existing ledger database, payment mode and public origin. Preserve Authorization, raw query strings and request bodies at the HTTPS proxy. Forward GET `/v1/account/usage` and allow the Web backend to reach both signed reporting POST routes and the human-signed self-credit POST. No new migration. Follow existing relay drain and restart procedures because startup handles interrupted calls.
3. Set Web `AI_REPORT_URL` to that exact AI `PUBLIC_BASE_URL` origin and inject the matching `AI_REPORT_NSEC` through the server secret store. Confirm Web `ADMIN_NPUBS` contains only intended human admins. Preserve the current Web store, existing NStack bindings and payment settings. Reporting works independently of commerce and `AI_SERVICE_URL`.
4. Verify both health builds. Web GET `/api/ai/usage` derives the personal owner from the verified session or payer signature and signs POST `/internal/v1/usage` with {owner, before}. Web GET `/api/admin/ai/usage` requires a Nostr admin session and signs POST `/admin/v1/usage` with {before}. Cursors are strings or null. Admin pages contain 25 accounts ordered by descending UUID, plus global totals. Compare two existing owners and a denied non-admin. Compare native and Web balances at the same activity point. Use read-only checks without generating spend.
5. Admin reporting compares settled ledger debits with call charges. Wholesale sums recorded Tinfoil usage cost signals and margin subtracts that estimate from retail. Any missing or unsupported signal makes both unavailable for that group. Pending, write-off, mismatch and missing-cost counts flag investigation needs. This is not invoice reconciliation. No provider credit management is included.

Run `bash services/ai/scripts/test-with-postgres.sh --locked`, `bash services/ai/scripts/website-integration.sh`, `bun test ./test/browser-ai.test.ts ./test/app.test.ts` and `bun run build` locally with PostgreSQL tools and Chrome.
