# Read-only AI reporting

Build `2026.12.14.5` identifies this release in `GET /health`. Health identifies the website build only. It does not probe the ledger.

The server uses `AI_REPORT_URL` (HTTPS origin, HTTP only for local testing) and `AI_REPORT_NSEC` (dedicated reporting identity authorized by the ledger). Keep both in server configuration. Missing configuration or failed reporting returns a generic 503 for authorized requests. No schema changes or credit writes are required.

- On `/account`, a website session can read its own personal report. The server signs a POST to `/internal/v1/usage` using the session npub. Both server and browser check the returned owner on every page.
- On `/admin`, expand **AI Usage & Billing · All customers**. Only an allowlisted Nostr login can read `/admin/v1/usage`. The Tinfoil dashboard opens separately. Recorded costs and estimated margins have no invoice verification. The 2× comparison applies only to paid calls. Older responses without the split display an unavailable notice.
- The existing personal and customer summary GET reports retain their optional `before` cursor. The browser sends the rendered identity for comparison with the current session. It cannot select another account. Reports are never cached.

Run `bun test ./test` for server coverage using test fixtures. With Chrome and `@playwright/test` available in the test environment, run `bun test ./scripts/browser-usage.test.ts` for mobile-width browser coverage. These local checks use synthetic data and do not establish production authorization or reconcile invoices.

## Admin analytics

The admin card starts with 30 rolling days. Select a period or status, tap a model to filter, or expand a request to filter by its exact customer or agent. Remove individual filters with ×. Select a metric to bring it beside calls and sort descending, or tap a column header to change order. Older requests append without changing the full-period totals. The all-time customer summary is independent of these filters.

The browser reads `GET /api/admin/ai/usage?analytics=true&days=30`. Only this mode accepts optional exact `model`, `owner`, `agent`, `status` and opaque `cursor` parameters. Days allow 0 (all time), 1, 7, 30 and 90. Status allows paid, waived, pending and written_off. The server signs the existing admin POST with a boolean analytics flag, numeric days and null for each omitted filter or cursor. The response contains total, models, daily, requests and next_cursor. The browser preserves signed integer pico-USD precision. Counts include exceptions. Amounts cover settled requests only. Unavailable costs and token counts remain unknown. Paid request variance subtracts twice recorded cost from debits.

For local Chrome checks through a synthetic ledger use `USAGE_EVIDENCE=1 bun test ./scripts/browser-usage.test.ts` to save 360px and 1280px screenshots under ignored `tmp/docs/handoffs/`.
