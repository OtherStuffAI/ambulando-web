# Moving Web commerce into the AI PostgreSQL database

Use the same database as the existing AI service. Web owns the isolated `ambulando_web` schema. The CLI checks for the existing `public.billing_accounts` and `public.ledger_entries` relations before initializing Web tables. Confirm the exact environment and database independently, since another installation can have the same tables. The migration never allocates credits, replays payments or writes to AI tables. NStack continues to own shared workspace services.

## Prepare

- Verify restorable backups of both stores, the Web image and its application configuration. Retain the original application identity, sealing key, credential setup and payment settings. Encrypted data copies verbatim.
- Use a private one-shot process from the tested Web release. Supply explicit `NSTACK_URL`, `NSTACK_OWNER_NPUB`, `NSTACK_APP_NPUB` and the existing Web signing credential through the managed application environment. Use TLS or a protected internal transport. Supply `AMBULANDO_WEB_DATABASE_URL` for a migration role that owns the Web schema and can create it. Keep credentials out of command arguments, logs and saved reports.
- Use a separate Web runtime role. Grant database connection, schema usage, read access to `_schema_migrations` and `_cutover`, and select, insert, update and delete on the Web application tables only. Keep schema changes and cutover writes restricted to the migration role. Check inherited and public grants. Web should have no direct ledger write privileges.
- Run `bun scripts/migrate-commerce.ts --dry-run`. This installs Web DDL and migration metadata, then rolls back the data transaction. Compare per-table counts to the expected deployment. Allow memory for the largest table and time for two complete NStack reads. Rehearse with production-sized data before scheduling downtime.

## Cut over

1. Drain in-flight checkout, credential and payment writes. Put every Web replica into `AMBULANDO_WEB_MAINTENANCE=true` using a build supporting maintenance. Verify the maintenance health response and HTTP 503 on normal routes and webhook paths. Stop any other namespace writers, including cleanup jobs and old replicas. Check pending payments and arrange for webhook retries. The CLI cannot enforce this external barrier.
2. Run `bun scripts/migrate-commerce.ts --apply --source-frozen` under the barrier. The flag declares the verified freeze. Keep both stores closed to application writes. The importer reads all pages of every table in a checksummed source schema, including older prefixes. Tables introduced in later versions must be empty on the target. It preserves IDs, counters, sessions, credentials, encrypted settings, setup attempts, subscriptions, top-ups, Stripe history and pending payment operations. It rejects unsafe next IDs.
3. Check the exit code and counts. Run `bun scripts/migrate-commerce.ts --verify` with the migration role before reopening writes. This check takes table locks but changes no rows. Reconciliation compares all fields by canonical SHA-256 digest, including nulls and exact serialized text, and reads the source twice to detect drift. Only a successful apply commits imported rows and an owner/app-bound marker together. A repeated apply on a marked database checks equality without restoring missing rows.
4. Configure the runtime role URL and `AMBULANDO_WEB_STORE=postgres`. Keep all other required application credentials unchanged. Disable maintenance only after reconciliation succeeds. Verify build, health, existing account access, historical purchases and payment state. Check AI ledger audit independently. Reconcile delayed webhooks by their original IDs and verify that repeated events have no duplicate effect. Keep the NStack source protected and inactive.

## Recovery

An interrupted apply can have an uncertain commit result. Keep the freeze in place and verify before retrying. A mismatch rolls back imported rows. Existing unmarked data blocks imports. Investigate any mismatch under maintenance without clearing tables or editing the marker. Do not use the old source as a fallback after PostgreSQL accepts writes.

Before the first PostgreSQL application write, the original Web release and NStack configuration can resume against the unchanged source. Include startup jobs and seeding in this write boundary. Once NStack advances again, a previous target snapshot is stale and needs separate reconciliation before any future cutover. After PostgreSQL writes, recover on PostgreSQL or perform a separately reviewed reverse migration under a new barrier.

## Local validation

Run `bun test ./test/migrate-commerce.test.ts` as a non-root user with PostgreSQL utilities on PATH or `PG_BIN` set. Check that no tests were skipped. The tests use disposable loopback PostgreSQL clusters, a simulated signed NStack API and synthetic records.
