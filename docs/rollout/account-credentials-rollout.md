# Staged rollout: password-local accounts (OPAQUE + NIP-49)

Status: **proposal for manager review (2026-12-10). Nothing here is deployed.** Source: ambulando-web main (see [account-v1](../contracts/account-v1.md)).

## Constraint

From source revision `7e58f88` on, the website never sends a password to the server: OPAQUE proves it and the NIP-49 backup is decrypted locally. A legacy account (PBKDF2 backup + `Bun.password` hash) can move to OPAQUE without a server-checked password only if the person has one of:

1. a live website session (cookie, up to 14 days);
2. their Nostr key in an extension (`/api/auth/nostr` challenge);
3. their saved private key (`nsec`) — new "Sign in with your saved private key" on `/login`: the key signs the challenge in the page and is never sent; the person then chooses a new device-local password.

A legacy account with **none** of these needs verified-email recovery, which does not exist yet (no verified addresses, no authorised mail provider). Deploying the new login to such a person removes their website sign-in. Their account, backups, enrolments and Nostr identity are never deleted, and native apps (key-based) are unaffected. There is no server-password fallback in any stage.

## Stages

| Stage | What runs in production | Exit gate |
| --- | --- | --- |
| **0 — measure (now)** | Current production revision unchanged. Operator runs `bun scripts/credential-readiness.ts` with the production app key in their own shell (read-only counts only). | Counts reviewed: `legacy_password_only`, `legacy_with_live_session`, `key_only`. |
| **1 — deploy when no one is stranded** | New revision (OPAQUE signup/login, saved-key sign-in, automatic migration on local unlock, recovery reports unavailable, commerce off unless `AI_SERVICE_URL` is set). | Allowed only if `legacy_password_only == 0`, **or** every remaining legacy account is confirmed reachable by a live session, Nostr extension or saved key (e.g. the owner contacts them), **or** the manager explicitly accepts the named residual. |
| **2 — verified email** | Signed-in users verify an address (single-use, expiring token through an authorised transactional mail provider; anti-enumeration responses). | Mail provider authorised; isolated test recipient only for tests; no automatic sends to existing users without approval. |
| **3 — recovery** | Recovery for password-only legacy users: emailed single-use token bound to the account → authenticated retrieval of the legacy encrypted backup → **local** decryption with the old password → fresh recovered-key proof → OPAQUE registration + NIP-49. Email proof alone never replaces the identity or overwrites a backup. | Recovery tested end-to-end; then the legacy `/api/auth/login` route is retired (`LEGACY_PASSWORD_LOGIN=false`). |

While Stage 1 is gated, existing production keeps working exactly as today; the new revision is not deployed. Measuring needs no deploy: the readiness script reads the production namespace directly with the operator's key.

## What preserves access and data in every stage

- Nostr extension sign-in and any existing session continue to work.
- Legacy password hashes and PBKDF2 backups stay stored until that account has a durable OPAQUE credential; the legacy backup is kept even after migration.
- No account, enrolment, payment or key material is deleted or rewritten by the rollout.
- Admin view `GET /api/admin/credential-readiness` (after Stage 1) repeats the Stage 0 counts so progress is visible.

## Evidence in source

`test/credentials.test.ts` (migration via session/Nostr, CAS, partial-failure safety, readiness counts, uniform recovery-unavailable) and `test/browser-keysignin.test.ts` (real Chrome: saved-key sign-in → new device password; no key or password in any request; legacy route refused afterwards; legacy backup preserved).
