# Ambulando AI service

Rust service for managed Tinfoil inference: a ciphertext-only EHBP relay and the single managed-AI credit ledger. Contract: [`docs/contracts/ai-service-v1.md`](../../docs/contracts/ai-service-v1.md).

- Language/runtime: Rust (axum, tokio, sqlx/Postgres, hyper/rustls). NIP-98 verification uses the rust-nostr `nostr` crate.
- Money: BIGINT pico-USD retail; append-only `ledger_entries` (database triggers reject UPDATE/DELETE); immutable tariffs.
- Admission: model-specific hold under an account row lock with a USD 0.21 floor, settlement from Tinfoil `X-Tinfoil-Usage-Metrics` under the call's frozen tariff; uncertainty stays `pending_reconcile`.

## Model holds

The AI Postgres ledger reserves credit against the payer shared by all of their agents. No migration or new credit source is needed. The account and agent status checks retain the 21¢ floor. Use the tariff or HTTP 402 `minimum.pico_usd` for the exact model requirement.

For a single generation reserve the larger of 21¢ and the full context ceiling at the higher of cached and regular input rates plus the full tariff output cap at the output rate. This deliberately allows for the two maxima independently. A lower client cap only reduces the forwarded limit. Unknown models, unsafe rates or limits and integer overflow prevent activation and admission.

| Model | Prompt ceiling | Output policy | Fixture hold in USD |
|---|---:|---:|---:|
| GPT-OSS 120B | 131,072 | 8,192 | 0.21 |
| DeepSeek V4.1 Flash | 1,048,576 | 8,192 | 1.282048 |
| GLM-5.3 | 1,048,576 | 8,192 | 3.8690816 |
| Kimi K3.1 Pro | 1,048,576 | 8,192 | 8.716288 |

The three larger-model files in `tariffs/` are inactive proposals at twice [Tinfoil list prices](https://tinfoil.sh/pricing), including cached input. The [catalog](https://docs.tinfoil.sh/models/catalog) labels windows 131K and 1M. The binary ceilings above are conservative interpretations. The output cap is a local policy choice. Recheck IDs, windows, pricing and upstream controls before activation. Files have no effect on startup.

Settlement uses the original tariff and provider usage. Cached tokens count once within the prompt. Without a cache breakdown the entire prompt is billed at regular input. Conflicting metrics, inconsistent splits, unsupported fees, model mismatches and out-of-bounds usage retain the hold for evidence-backed reconciliation. Never substitute another model's tariff. Expiry and reversals during dispatch can still leave debt.

### Encrypted upstream risk

The relay cannot inspect the EHBP body. It depends on [Tinfoil proxy enforcement](https://docs.tinfoil.sh/guides/proxy-server) of the forwarded model, one choice and output cap and on accurate provider metrics. A usage mismatch is detected after potential upstream spend. Built-in search can incur separate fees and invoke multiple generations with fresh caps. The reservation cannot guarantee a provider spending ceiling. Verify enforcement for both relay paths and restrict built-in tools upstream or explicitly accept that exposure before rollout.

## Run

```sh
DATABASE_URL=postgres://… PUBLIC_BASE_URL=https://ai.example \
TINFOIL_API_KEY=… ALLOCATOR_NPUBS=npub1… ADMIN_NPUBS=npub1… PAYMENT_MODE=test \
cargo run --release
```

Optional: `TINFOIL_UPSTREAM_HOSTS` (default `inference.tinfoil.sh`), `TINFOIL_ATC_HOST` (default `atc.tinfoil.sh`), `ROUTER_HOST_TTL_SECS`, `MAX_REQUEST_BYTES`, `DRAIN_TIMEOUT_SECS`, `DRAIN_MAX_BYTES`, `CALL_TIMEOUT_SECS`, `MAX_CONCURRENT_PER_AGENT`, `MAX_CONCURRENT_GLOBAL`, `PORT`. Without `TINFOIL_API_KEY` the relay answers 503 while ledger routes keep working. Tariffs are installed and activated by an administrator (`POST /admin/v1/tariffs`, `/admin/v1/tariffs/activate`); there are no built-in prices. The proposed first tariff with its primary-source evidence is `tariffs/tinfoil-gpt-oss-120b-2026-12-10.json` (retail = 2 × Tinfoil list price; worst-case single call stays below the USD 0.21 gate). Install/activate it with `scripts/admin.ts` using the operator's administrator key.

On start the service applies migrations, releases never-dispatched holds and moves interrupted dispatched calls to `pending_reconcile`.

## Deploy (CapRover)

Separate app from the website, built from this directory (`captain-definition` → `Dockerfile`). Postgres is a separate persistent CapRover app; replacing either application keeps the ledger. Disable proxy buffering for `/v1/relay/` and keep `Ehbp-*`/`X-Tinfoil-*` headers intact.

## Test

```sh
cargo test --lib                       # unit tests
./scripts/test-with-postgres.sh        # unit + ledger + end-to-end relay tests on a disposable local PostgreSQL
```

The script creates a throwaway cluster in a temp directory and removes it on exit. The relay tests use a loopback fake upstream for HTTP plumbing (streaming, trailers, disconnects, replay); they do not prove a real Tinfoil enclave, attestation or EHBP encryption. Those require the on-device Tinfoil SDK against the deployed relay.
