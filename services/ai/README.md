# Ambulando AI service

Rust service for managed Tinfoil inference: a ciphertext-only EHBP relay and the single managed-AI credit ledger. Contract: [`docs/contracts/ai-service-v1.md`](../../docs/contracts/ai-service-v1.md).

- Language/runtime: Rust (axum, tokio, sqlx/Postgres, hyper/rustls). NIP-98 verification uses the rust-nostr `nostr` crate.
- Money: BIGINT pico-USD retail; append-only `ledger_entries` (database triggers reject UPDATE/DELETE); immutable tariffs.
- Admission: model-specific hold under an account row lock without a fixed floor, settlement from Tinfoil `X-Tinfoil-Usage-Metrics` under the call's frozen tariff; uncertainty stays `pending_reconcile`.

## Manual personal credit

Build `2026.12.15.1` disables self-credit unless the runtime setting `SELF_CREDIT_NPUBS` lists the authorized human public npub. Configure only the intended human. Reporter and allocator keys cannot overlap this list. Membership grants no general AI admin rights. Startup never issues credit. Historical release lots and ledger evidence remain intact.

After explicit confirmation, the human signs NIP-98 kind 27235 for `POST /admin/v1/self-credit` on the AI public origin. Web forwards the exact bytes of `JSON.stringify({request_id: uuid})` using a lowercase canonical UUIDv4. Sign the absolute AI URL without query parameters, POST method, SHA-256 payload digest and a fresh 32-character lowercase hex nonce. Use `Authorization: Nostr <base64 event>` within 60 seconds. The AI rejects reused events.

Each new request ID grants the signer USD 1,000 of non-expiring, non-cash trial credit in either payment mode. Debt is repaid first. The reserved source `self-credit:v1:<npub>:<request_id>` links the allocation to its actor, request and signed event ID. Allocators cannot issue or reverse these lots. No caller can specify a recipient or amount.

The response contains `request_id`, `owner` (signer npub), `amount` (string `1000000000000000` in pico-USD) and boolean `replayed`. On uncertain delivery, sign again with the same request ID and a new nonce. Concurrent retries return one allocation. Refresh the personal usage report after success. Use a new ID only for a separately confirmed grant.

## Model holds

The AI Postgres ledger reserves credit against the payer shared by all of their agents. No migration or new credit source is needed. Account and agent status use the lowest active reservation. Every new call requires a valid grant, a priced model and sufficient available credit. Personal usage includes the settled debit for each call. Account, agent and customer reports return `unlimited: false`. Historical zero holds with an immutable waiver retain their original terms through reconciliation. Use the tariff or HTTP 402 `minimum.pico_usd` for the exact model requirement.

For a single generation reserve the full context ceiling at the higher of cached and regular input rates plus the enforced output cap at the output rate. This deliberately allows for the two maxima independently. A lower requested cap reduces the reservation and the relay sets the same enforced output header for the upstream request. Unknown models, unsafe rates or limits and integer overflow prevent activation and admission.

| Model | Prompt ceiling | Output policy | Fixture hold in USD |
|---|---:|---:|---:|
| GPT-OSS 120B | 131,072 | 8,192 | 0.049152 |
| DeepSeek V4.1 Flash | 1,048,576 | 8,192 | 1.282048 |
| GLM-5.3 | 1,048,576 | 8,192 | 3.8690816 |
| Kimi K3.1 Pro | 1,048,576 | 8,192 | 8.716288 |

The retail tariff files in `tariffs/` use twice [Tinfoil list prices](https://tinfoil.sh/pricing), including cached input. The [catalog](https://docs.tinfoil.sh/models/catalog) labels windows 131K and 1M. The binary ceilings above are conservative interpretations. The output cap is a local policy choice. Recheck IDs, windows, pricing and upstream controls before activation. Files have no effect on startup.

Settlement uses the original tariff and provider usage. Cached tokens count once within the prompt. Without a cache breakdown the entire prompt is billed at regular input. Conflicting metrics, inconsistent splits, unsupported fees, model mismatches and out-of-bounds usage retain the hold for evidence-backed reconciliation. Never substitute another model's tariff. Expiry and reversals during dispatch can still leave debt.

### Repeated observations and cached inputs

The relay consumes the [provider usage metadata](https://docs.tinfoil.sh/guides/proxy-server) in headers and trailers. Matching copies settle once, even when a proxy folds repeated lines together. All fields including unknown ones must agree after trimming whitespace and ignoring field order. A partial copy, conflict, invalid count or missing observation leaves a reason on the receipt for operator review. Streaming and downstream backpressure are bounded by the call deadline. A successful settlement releases the hold and records the charge atomically.

Install and activate `tariffs/tinfoil-gpt-oss-120b-2026-12-14.json` for GPT-OSS. The [price list](https://tinfoil.sh/pricing) has one GPT-OSS input rate and [prompt caching](https://docs.tinfoil.sh/sdk/prompt-caching) describes a cache count within that input. Provider cost signals corroborate billing the entire prompt once. The new tariff makes equal retail rates explicit. For the exact 2026-12-10 GPT-OSS tariff only, flat pricing of a cached prompt requires the reported USD cost to match the list-rate input and output calculation exactly. Keep all other missing cache rates unresolved.

For an administrator-reviewed pending HTTP 200 from that historical GPT-OSS tariff with reason `cached_tokens_without_cached_tariff`, submitting `settle` with evidence and no usage string reuses the stored original metrics. A conflicting header/trailer case cannot use this recovery path. Review the provider records before resolving each exception. Never reconstruct individual charges from a bucket total.

The 2× retail multiplier applies independently of the reservation. It implies a 50% gross margin on list-rate tokens before hosting, fees, discounts and unpriced exceptions. It does not establish realized margin. Compare reconciled charges and supplier invoices before changing prices.

### Encrypted upstream risk

The relay cannot inspect the EHBP body. It depends on [Tinfoil proxy enforcement](https://docs.tinfoil.sh/guides/proxy-server) of the forwarded model, one choice and output cap and on accurate provider metrics. A usage mismatch is detected after potential upstream spend. Built-in search can incur separate fees and invoke multiple generations with fresh caps. The reservation cannot guarantee a provider spending ceiling. Verify enforcement for both relay paths and restrict built-in tools upstream or explicitly accept that exposure before rollout.

## Reading the operator report

Compare the same account scope and time range before drawing conclusions from Tinfoil totals. The report covers all settled calls. Pending calls and write-offs appear as counts only. The receipt field `cost_usd` provides an estimate of provider cost. Invoice verification requires separate provider records.

* Customer debits sum lot consumption and new debt once per call. Charge mismatches flag differences from settlement records, including unexpected entries on unsettled calls. A missing or malformed waiver meter also flags the call.
* The original reservation determines the split. A zero hold indicates a historical waived call. Its stored meter shows tariff value without a customer debit. Earlier paid calls remain in the paid group. Estimated margin subtracts both groups’ receipt costs from total debits.
* `paid_2x_variance` subtracts twice the paid group's receipt cost from its debits in pico-USD. `paid_off_ratio` counts individual paid calls that differ from that benchmark, even if differences cancel. Frozen tariffs can legitimately differ from 2×.
* A missing or unsupported receipt cost makes the affected group's cost and overall margin unavailable. A missing paid cost also makes both paid comparisons unavailable. A missing waived cost leaves the paid comparison intact.

## Run

```sh
DATABASE_URL=postgres://… PUBLIC_BASE_URL=https://ai.example \
TINFOIL_API_KEY=… ALLOCATOR_NPUBS=npub1… ADMIN_NPUBS=npub1… PAYMENT_MODE=test \
cargo run --release
```

Optional: `TINFOIL_UPSTREAM_HOSTS` (default `inference.tinfoil.sh`), `TINFOIL_ATC_HOST` (default `atc.tinfoil.sh`), `ROUTER_HOST_TTL_SECS`, `MAX_REQUEST_BYTES`, `DRAIN_TIMEOUT_SECS`, `DRAIN_MAX_BYTES`, `CALL_TIMEOUT_SECS`, `MAX_CONCURRENT_PER_AGENT`, `MAX_CONCURRENT_GLOBAL`, `PORT`. Without `TINFOIL_API_KEY` the relay answers 503 while ledger routes keep working. Tariffs are installed and activated by an administrator (`POST /admin/v1/tariffs`, `/admin/v1/tariffs/activate`); there are no built-in prices. Use an authorized administrator signer and verify the active tariff ID and prices in `GET /v1/tariffs`.

On start the service applies migrations, releases never-dispatched holds and moves interrupted dispatched calls to `pending_reconcile`.

## Deploy (CapRover)

Separate app from the website, built from this directory (`captain-definition` → `Dockerfile`). Postgres is a separate persistent CapRover app; replacing either application keeps the ledger. Disable proxy buffering for `/v1/relay/` and keep `Ehbp-*`/`X-Tinfoil-*` headers intact.

## Test

```sh
cargo test --lib                       # unit tests
./scripts/test-with-postgres.sh        # unit + ledger + end-to-end relay tests on a disposable local PostgreSQL
```

The script creates a throwaway cluster in a temp directory and removes it on exit. The relay tests use a loopback fake upstream for HTTP plumbing (streaming, trailers, disconnects, replay); they do not prove a real Tinfoil enclave, attestation or EHBP encryption. Those require the on-device Tinfoil SDK against the deployed relay.

### Operator analytics

The existing reporter-only signed `POST /admin/v1/usage` retains the customer report for
`{}` and `{"before":"<uuid>"}`. To query analytics, sign the exact request body, for example

```json
{"analytics":true,"days":30,"model":null,"owner":null,"agent":null,"status":null,"cursor":null}
```

Days defaults to 30. Use 1, 7, 30 or 90 rolling 24-hour periods, or 0 for all time.
Model, owner reference, agent npub and status are optional exact filters. Status accepts
`paid`, `waived`, `pending` or `written_off`. Optional `q` searches request UUID, model,
agent or owner for a case-insensitive literal substring of up to 128 characters.
With `days: 0`, `from` and `to` independently bound the inclusive UTC date range
(`YYYY-MM-DD`). All filters combine with AND.

Use `sort` (`at` by default, `cost`, `retail`, `margin`, `input` or `output`) and
`dir` (`desc` by default or `asc`). Null options act like omitted options.
Keep filters and ordering unchanged when passing the opaque
`next_cursor` back as `cursor`. A null cursor in the response ends pagination.

Each response computes `total`, `models` (keyed by model) and `daily` (UTC day) over the
full selection. The `requests` array contains up to 25 calls from the sorted selection.
Time uses completion time with creation time as fallback. Missing values sort last
in either direction and ties use descending request UUID. Each query reads a fresh snapshot.
Input includes cached tokens. Unknown token counts propagate to the corresponding total.
Only settlements contribute money. Read amounts as signed integer pico-USD strings and
preserve nulls for unavailable amounts. Missing provider receipts invalidate the affected
cost and margin. Paid comparisons exclude waivers. The signed binary test runs with
`bash scripts/test-with-postgres.sh --test analytics`.

### Historical settlement (2026.12.15.2)

POST /admin/v1/historical uses the self-credit NIP-98 checks and requires exactly one configured signer. Verify the sole owner before activation. Send canonical JSON {"batch":"preview"} for that signer's personal account. The signed confirmation replaces preview with the returned SHA-256 digest of the owner, account, cutoff, available credit, ordered call IDs and amounts and exclusion counts. Every request requires a fresh nonce and signature.

The account lock serializes confirmation with spend. The transaction rechecks credit net of holds and debt, rejects stale batches and appends charge entries per call in lot order. Receipt and event ID remain in the memo for replay. Original meters and call receipts remain unchanged. Reports use original service dates and the new debits. No migration or reporting credential changes are required.
