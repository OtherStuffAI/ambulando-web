# AI reporting and manual personal credit

Build `2026.12.15.3` identifies this release in `GET /health`. Health identifies the website build only. It does not probe the ledger.

The server uses `AI_REPORT_URL` (HTTPS origin, HTTP only for local testing) and `AI_REPORT_NSEC` (dedicated reporting identity authorized by the ledger). Only the public AI origin is exposed to signed-in admins for extension signing. Missing configuration or failed reporting returns a generic 503 for authorized requests. Reporting routes remain read-only.

- On `/account`, a website session can read its own personal report. The server signs a POST to `/internal/v1/usage` using the session npub. Both server and browser check the returned owner on every page.
- On `/admin`, open **AI Usage & Billing · All customers** at `/admin/usage`. Only an allowlisted Nostr login can read `/admin/v1/usage`. The Tinfoil dashboard opens separately. Recorded costs and estimated margins have no invoice verification. The 2× comparison applies only to paid calls. Older responses without the split display an unavailable notice.
- The existing personal and customer summary GET reports retain their optional `before` cursor. The browser sends the rendered identity for comparison with the current session. It cannot select another account. Reports are never cached.

## Manual personal credit

Web keeps its existing administrator login policy. AI self-credit has no fallback to Web administrators, AI administrators or any default owner. An unset or empty `SELF_CREDIT_NPUBS` disables all grants. Only the intended human public npub belongs in this AI setting. Membership gives no general admin rights.

On `/admin/usage`, expand **My AI balance, history and USD 1,000 self-grant**. Check the personal npub and confirm each non-cash grant before signing with that account’s Nostr extension. A successful receipt refreshes personal balance and history. Grants appear as allocations. Trial includes their unspent credit, and available reflects all lots less holds and debt. Each new settled call appears as a debit. Historical waivers remain unchanged unless separately settled. If the response is uncertain, use **Retry** in the same browser profile. The pending UUID is stored per npub across reloads. Clearing site storage or changing browsers loses this protection. Check the ledger before starting another grant.

Set `BASE_URL` to the public Web origin behind a reverse proxy. Web requires a matching Origin and a Nostr admin session for `POST /api/admin/ai/self-credit`. The only body is `JSON.stringify({request_id: uuid})` with a lowercase UUID v4. The extension signs kind 27235 for POST to the `AI_REPORT_URL` origin at `/admin/v1/self-credit`, with a SHA-256 payload tag, fresh 32-character lowercase hex nonce and timestamp within 60 seconds. Web verifies and forwards the human’s Nostr authorization without redirecting or signing. AI independently enforces `SELF_CREDIT_NPUBS`, replay checks, the fixed amount and durable idempotency by actor and request ID. Each retry signs again. Reporting and allocation credentials have no new permissions.

Run `bun test ./test` for server coverage using test fixtures. With Chrome and `@playwright/test` available in the test environment, run `bun test ./scripts/browser-usage.test.ts` for mobile-width browser coverage. These local checks use synthetic data and do not establish production authorization or reconcile invoices.

## Admin analytics

Calls opens on the last 30 rolling days. Click a timestamp for full request details, or a model, agent or customer for an exact filter. Apply searches and date ranges together. Click a sortable header to reverse its order. Previous and Next move through 25-row pages. Models, Daily and Summary share the applied filters. The all-time customer summary is independent.

The signed analytics request also accepts optional `sort` (at, cost, retail, input, output or margin), `dir` (desc or asc), `q` (up to 128 characters, literal case-insensitive substring of request UUID, model, agent or owner), and inclusive UTC `from` and `to` dates (YYYY-MM-DD, either requires days=0). Omitted options use ledger defaults. The ledger sorts the full filtered set before pagination, newest first by default, with nulls last and stable ties. The browser returns each cursor unchanged for the same query.

The browser reads `GET /api/admin/ai/usage?analytics=true&days=30`. Only this mode accepts optional exact `model`, `owner`, `agent`, `status` and opaque `cursor` parameters. Days allow 0 (all time), 1, 7, 30 and 90. Status allows paid, waived, pending and written_off. The server signs the existing admin POST with a boolean analytics flag, numeric days and null for omitted exact filters and cursor. The response contains total, models, daily, requests and next_cursor. The browser preserves signed integer pico-USD precision. Counts include exceptions. Amounts cover settled requests only. Unavailable costs and token counts remain unknown. Paid request variance subtracts twice recorded cost from debits.

For local Chrome checks through a synthetic ledger use `USAGE_EVIDENCE=1 bun test ./scripts/browser-usage.test.ts` to save 360px and 1280px screenshots under ignored `tmp/docs/handoffs/`.

### Historical prices in Web 2026.12.15.2

Standard price adds twice the historical receipt cost to recorded paid debits.
Only actual debits enter revenue, balances and estimated margin. Missing historical
cost makes the affected standard total unavailable. The status filter retains
the ledger wire value. The personal report lacks request IDs, so Web checks
the verified owner and scans all historical receipt pages for the UTC date
range of zero-debit charges on that history page. Exact microsecond timestamp,
agent, model and total tokens must match uniquely. Only the derived price
is added to personal history. Incomplete matches leave the price unavailable.

### Historical settlement in Web 2026.12.15.3

In the personal credit panel on /admin/usage choose **Preview historical debits** and sign with the configured owner's extension. Share the count, receipt cost, 2× debit, available credit and exclusions with the manager for review before confirming. The preview considers settled personal waivers finished strictly before 2026-12-15T05:26:58Z. Missing, zero, fractional-pico or unsupported costs, manual resolutions and ambiguous waiver or receipt evidence are excluded. Other accounts, paid, pending and written-off calls are outside the preview.

After review, verify a current preview, choose **Confirm historical debit**, check the account and amounts and sign again. Web forwards the exact signed body to AI through /api/admin/ai/historical. A changed batch or available credit requires a new preview. If the result is uncertain, reload and check personal history and the preview. Confirmed calls appear once on their original dates as paid. The actual ledger posting records the confirmation time.
