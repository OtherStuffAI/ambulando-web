# Read-only AI reporting

Build `2026.12.14.3` identifies this release in `GET /health`. Health identifies the website build only. It does not probe the ledger.

The server uses `AI_REPORT_URL` (HTTPS origin, HTTP only for local testing) and `AI_REPORT_NSEC` (dedicated reporting identity authorized by the ledger). Keep both in server configuration. Missing configuration or failed reporting returns a generic 503 for authorized requests. No schema changes or credit writes are required.

- On `/account`, a website session can read its own personal report. The server signs a POST to `/internal/v1/usage` using the session npub. Both server and browser check the returned owner on every page.
- On `/admin`, expand **AI Usage & Billing · All customers**. Only an allowlisted Nostr login can read `/admin/v1/usage`. The Tinfoil dashboard opens separately. Recorded costs and estimated margins have no invoice verification. The 2× comparison applies only to paid calls. Older responses without the split display an unavailable notice.
- Both website GET endpoints accept only an optional `before` cursor. The browser sends the rendered identity for comparison with the current session. It cannot select another account. Reports are never cached.

Run `bun test ./test` for server coverage using test fixtures. With Chrome and `@playwright/test` available in the test environment, run `bun test scripts/browser-usage.test.ts` for mobile-width browser coverage. These local checks use synthetic data and do not establish production authorization or reconcile invoices.
