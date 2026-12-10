// Read-only rollout gate for the password-local credential release. Run by the operator against the production namespace:
//   NSTACK_APP_NSEC=… NSTACK_OWNER_NPUB=… [NSTACK_URL=…] bun scripts/credential-readiness.ts
// It only reads users/credentials/sessions counts (no ids, names or secrets are printed) and changes nothing. Before the
// credential migration (schema 0003) is installed, the credentials table does not exist and every password account counts as legacy.
import { NstackDb } from "../src/nstack.ts";
import { Store } from "../src/store.ts";

const appSecret = process.env.NSTACK_APP_NSEC, ownerNpub = process.env.NSTACK_OWNER_NPUB;
if (!appSecret || !ownerNpub) { console.error("NSTACK_APP_NSEC and NSTACK_OWNER_NPUB are required (read in your own shell, never stored)"); process.exit(2); }
const db = new NstackDb({ baseUrl: process.env.NSTACK_URL ?? "https://nstack.otherstuff.ai", ownerNpub, appSecret, appSlug: process.env.NSTACK_APP_SLUG });
const store = new Store(db);
const hasCredentials = (await db.migrations()).migrations.some((m) => m.version === "0003_local_agent_accounts");
if (!hasCredentials) {
  // Count without the missing table.
  const users = await db.queryAll("users", { select: ["id", "password_hash"], order: [{ field: "id" }] });
  const live = new Set((await db.queryAll("sessions", { where: { expires_at: { gt: Date.now() } }, select: ["user_id"], order: [{ field: "id" }] })).map((r) => String(r.user_id)));
  const legacy = users.filter((u) => u.password_hash);
  console.log(JSON.stringify({ schema_0003_installed: false, total: users.length, opaque: 0, legacy_password_only: legacy.length, legacy_with_live_session: legacy.filter((u) => live.has(String(u.id))).length, key_only: users.length - legacy.length }, null, 2));
} else console.log(JSON.stringify({ schema_0003_installed: true, ...(await store.credentialReadiness()) }, null, 2));
