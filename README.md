# Ambulando web

The Ambulando marketing and account website runs as a Bun service. After the commercial migration it uses the same PostgreSQL database as Ambulando AI, with a separate website schema. It is separate from the collaboration web client.

## Build and deployment

- Repository: `https://github.com/OtherStuffAI/ambulando-web.git`; source branch `main`.
- CapRover reads `captain-definition`, which selects the root Dockerfile.
- Docker installs production dependencies and starts `bun src/server.ts` on port **80**. This is a Bun application, not a static Nginx site.
- `bun run build` validates and emits the production browser bundle into ignored `tmp/build/`. The running service bundles the same entrypoint once in memory.
- `docker build -t ambulando-web:<candidate> .` prepares a deployable image. Runtime needs the NStack app key and secret-sealing passphrase described below; never bake these into an image.
- Health is `/health`; verify its source build, pages, styles and browser flows after an authorized replacement.

Build and push of tested source do not activate the website. Review the exact commit/image and current hosting configuration before deployment. The historical `deployed` branch may be used by hosting; verify the active wiring before advancing it. Shared NStack and other managed services require their own explicit restart authority.

## Approved commercial offer

Cloud is US$50/month for one hosted NStack workspace, up to 5GB storage and US$50 customer-priced monthly agent usage. Monthly allowance is spent first and expires at renewal. Purchased Overflow Credits carry forward and are a separate sale item; purchase amounts/minimums are not set. Onboarding Cohort is a separate US$200 training/event purchase using administrator-managed cohorts. Enterprise is contact-for-sizing.

The website presents these terms with unavailable Cloud and Overflow purchase controls. Current shared NStack account contracts do not implement Cloud subscription lifecycle, expiring monthly buckets or allowance-first spend ordering. No website ledger substitutes for them. Cohort booking and paid enrolment are implemented; they do not provision a personal hosted workspace. Existing cohorts, paid enrolments, encrypted identities and financial history are preserved. New empty-namespace cohort seed and new editor defaults use US$200; existing records are never repriced by startup.

## Local agents: accounts, managed AI credit and Cloud setup

- Contracts: [`docs/contracts/account-v1.md`](docs/contracts/account-v1.md) (OPAQUE + NIP-49 credentials, Cloud subscription, top-ups, setup attempts, return to app) and [`docs/contracts/ai-service-v1.md`](docs/contracts/ai-service-v1.md) (Rust relay and single managed-AI ledger in [`services/ai`](services/ai)).
- Passwords stay on the device: OPAQUE (`@serenity-kit/opaque` 1.1.0) proves them and the NIP-49 identity backup is returned only after authentication. Existing password accounts migrate after a local unlock; legacy password signup is retired.
- Cloud (USD 50/month) and USD 25/50 top-ups use hosted Stripe Checkout in **test mode** (`COMMERCE_LIVE_ENABLED=true` is required for live). Verified invoices and sessions allocate once each in the AI ledger. Hosted workspace provisioning is blocked on a demonstrated NStack funding-contract gap and reported as such.
- Env: `AI_SERVICE_URL` (AI service origin; its `ALLOCATOR_NPUBS` must list this website's app npub), `COMMERCE_LIVE_ENABLED`, `LEGACY_PASSWORD_LOGIN` (default on, pending decision), `LEGACY_PASSWORD_SIGNUP` (default off).
- Real cross-service test: `services/ai/scripts/website-integration.sh` (disposable PostgreSQL + actual `ambulando-ai` binary; synthetic keys; removed on exit).

## Commercial storage and signup

The website stores users, credentials, sessions, enrolments, seats, subscriptions, checkout and Stripe receipts in the `ambulando_web` schema. The Rust AI service remains the only writer of managed AI balances and usage history. The website calls its signed API using stable payment references. NStack still owns shared workspaces, hosted storage and collaboration records.

Follow [the commercial migration runbook](docs/commerce-migration.md) before changing the active store. Deployment alone does not copy data.

- `AMBULANDO_WEB_MAINTENANCE=true` starts only a maintenance responder. Health reports `maintenance`. Every other route including Stripe webhooks returns HTTP 503. Drain previous containers before copying data.
- `AMBULANDO_WEB_STORE=postgres` requires `AMBULANDO_WEB_DATABASE_URL` for a restricted website role in the AI database. Startup checks the migration checksums, source app and owner binding, and the ability to unlock OPAQUE and Stripe settings. It never switches to NStack on database failure. Health reports `store: postgres` and checks the reconciliation marker.
- `AMBULANDO_WEB_STORE=nstack` selects the legacy namespace. Existing installations with neither setting nor database URL retain this behavior until cutover. Never point traffic back to stale records after new writes.
- For integration tests set `PG_BIN` to the directory containing `initdb` and `pg_ctl`, or put them on PATH. Tests create and remove a temporary PostgreSQL cluster.

- Run: `bun install && bun src/server.ts` (PORT, default 3000). Tests: `bun test ./test`.
- Required env: `NSTACK_APP_NSEC` (the app's signing key; server-side only, never sent to browsers), `APP_SECRET_KEY` (passphrase that seals Stripe secrets and OPAQUE setup at rest; losing it makes saved Stripe keys unreadable, so back it up), `NSTACK_OWNER_NPUB` (defaults to Pete's npub), `NSTACK_URL` (defaults to `https://nstack.otherstuff.ai`), optional `NSTACK_APP_NPUB` (asserted against the key), `NSTACK_APP_SLUG`.
- Other env: `ADMIN_NPUBS` (comma-separated, defaults to Pete's npub), `NOSTR_RELAYS` (relays the browser uses for kind 0 profile sync), `BASE_URL` (public origin for Stripe return URLs), `PORT`.
- In legacy mode the app idempotently provisions its namespace and applies migrations. The app npub must already be registered (enabled) as a workspace app for the owner on NStack.
- Admin: sign in at `/admin` with a NIP-07 extension using an npub in `ADMIN_NPUBS`; set Stripe keys, create cohorts, view signups.
- Stripe webhook (optional, recommended): `POST /api/stripe/webhook` with `checkout.session.completed`. Payments are also confirmed when the buyer returns from Stripe Checkout.

### Correctness under concurrency

PostgreSQL serializes seat changes by cohort, checkout creation by user and payment processing by operation ID. Payment receipts persist before remote work. A crash after allocation can be retried against the same AI ledger source reference. The two services commit independently. Both storage modes use unique indexes and conditional updates.

- **Capacity**: each seat is a row with id `<cohort>:<n>`; one insert wins a seat, and a lapsed reservation is taken over with a conditional update on its current holder. Concurrent signups can never oversell. A payment that completes after its reservation lapsed is honoured (paid seats may exceed capacity rather than lose a payer's seat).
- **Accounts**: unique indexes on npub, pubkey and lower-cased username decide concurrent signups; a signup that cannot get a seat removes the account it just created.
- **Payments**: settlement is a conditional update (`status != paid`), so webhook retries and the buyer's return race safely; Stripe events are recorded and only skipped once fully processed.
- **Ids**: integer ids come from a compare-and-set counter (gaps possible, no duplicates).

### Moving data from the legacy SQLite database

`scripts/import-sqlite.ts` copies the old database into NStack, preserving every id, session, password hash, encrypted backup and agent ciphertext, re-sealing Stripe secrets under `APP_SECRET_KEY`, and verifying row counts plus a SHA-256 per table by reading everything back. It is repeatable (identical rows are skipped, differing rows stop the run), never modifies the SQLite file, and writes a manifest that `--rollback` uses to delete only the rows that run created.

```sh
bun scripts/import-sqlite.ts --source ./ambulando.sqlite --manifest ./import-manifest.json --source-key-file ./secret.key --dry-run
bun scripts/import-sqlite.ts --source ./ambulando.sqlite --manifest ./import-manifest.json --source-key-file ./secret.key
bun scripts/import-sqlite.ts --rollback ./import-manifest.json
```

### Testing against the real NStack code

`bun test ./test` uses an in-process fake of the NStack contract. `TOWER_SRC=/path/to/tower scripts/real-nstack-test.sh` additionally runs `test/nstack-real.test.ts` against Tower's actual app-db implementation on a throwaway local PostgreSQL (started and removed by the script).

### Browser signer regression tests

`bun test ./test/browser.test.ts` runs the real bundled client in headless Chrome with an isolated browser context, in-memory NStack and Stripe fixtures, and a local WebSocket relay. Install Google Chrome, or run `bunx playwright install chromium` and use `BROWSER_CHANNEL=chromium bun test ./test`. No production credentials, network relays or paid accounts are used. Browser contexts, HTTP servers and relays close after each test.

The authenticated session method selects the signer. Password sessions unlock the encrypted account backup locally, verify its public key and keep the secret only in page memory; returning from checkout or reloading requires unlocking again. They never probe an installed NIP-07 extension. Explicit extension sessions check the selected extension identity before signing or encryption, and fail if it changes or is rejected. Editing a Chief of Staff preserves its existing encrypted identity unless key replacement is selected.

The tests cover signup and simulated paid-checkout return, returning login, visible password unlock with an unrelated extension installed, profile publication, locked/wrong/mismatched local keys, delayed backup loading, extension matching/mismatch/rejection, NIP-44 agent recovery, and existing key/enrolment preservation. `/health` retains marketing `artifactVersion: v7` and includes the source `build` from `src/version.ts`; deployment version is verified separately in the hosting platform.

### Chief of Staff preset pictures

The six built-in pictures use bounded same-origin `/assets/avatars/preset-1.svg` through `preset-6.svg` routes. The server serves only product-owned SVG markup and accepts only those exact paths for Chief of Staff presets. Exact legacy built-in SVG data URLs normalize to these paths on save; arbitrary SVG data remains rejected. Remote HTTP(S) pictures retain the 500-character limit, and raster data uploads retain the 120,000-character limit. Preset paths stay out of the editable remote URL field when setup reopens.

`bun test ./test/browser.test.ts` exercises all six preset selections through the bundled browser client and actual server validation, reloads each saved image, and checks that the account, paid enrolment and encrypted agent identity survive. `bun test ./test/app.test.ts` covers preset assets, legacy normalization, unknown presets, unsafe URLs and size limits.
