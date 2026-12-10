# Ambulando AI service

Rust service for managed Tinfoil inference: a ciphertext-only EHBP relay and the single managed-AI credit ledger. Contract: [`docs/contracts/ai-service-v1.md`](../../docs/contracts/ai-service-v1.md).

- Language/runtime: Rust (axum, tokio, sqlx/Postgres, hyper/rustls). NIP-98 verification uses the rust-nostr `nostr` crate.
- Money: BIGINT pico-USD retail; append-only `ledger_entries` (database triggers reject UPDATE/DELETE); immutable tariffs.
- Admission: USD 0.21 available credit per call under an account row lock; a 21c hold per in-flight call; settlement from Tinfoil `X-Tinfoil-Usage-Metrics` under the call's frozen tariff; uncertainty stays `pending_reconcile`.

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
