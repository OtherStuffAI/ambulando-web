// Operator tool for AI service administrator routes. Usage (from the ambulando-web repo root):
//   AI_ADMIN_NSEC=nsec1… bun services/ai/scripts/admin.ts <base-url> install-tariff services/ai/tariffs/<file>.json
//   AI_ADMIN_NSEC=nsec1… bun services/ai/scripts/admin.ts <base-url> activate <model> <tariff-id>
//   AI_ADMIN_NSEC=nsec1… bun services/ai/scripts/admin.ts <base-url> pending|audit
// The key is read from the environment of the operator's own shell and never written anywhere.
import { createHash, randomBytes } from "node:crypto";
import { decode } from "nostr-tools/nip19";
import { finalizeEvent } from "nostr-tools/pure";

const [base, cmd, ...args] = process.argv.slice(2);
const nsec = process.env.AI_ADMIN_NSEC;
if (!base || !cmd || !nsec) { console.error("usage: AI_ADMIN_NSEC=… bun services/ai/scripts/admin.ts <base-url> <install-tariff|activate|pending|audit> …"); process.exit(2); }
const key = decode(nsec).data as Uint8Array;

async function call(method: string, path: string, body?: unknown) {
  const url = `${base.replace(/\/$/, "")}${path}`;
  const raw = body === undefined ? undefined : JSON.stringify(body);
  const tags = [["u", url], ["method", method], ["nonce", randomBytes(16).toString("hex")]];
  if (raw) tags.push(["payload", createHash("sha256").update(raw).digest("hex")]);
  const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, key);
  const res = await fetch(url, { method, body: raw, headers: { authorization: `Nostr ${Buffer.from(JSON.stringify(ev)).toString("base64")}`, ...(raw ? { "content-type": "application/json" } : {}) } });
  console.log(res.status, await res.text());
  if (!res.ok) process.exit(1);
}

if (cmd === "install-tariff") {
  const { tariff } = JSON.parse(await Bun.file(args[0]).text());
  await call("POST", "/admin/v1/tariffs", tariff);
} else if (cmd === "activate") await call("POST", "/admin/v1/tariffs/activate", { model: args[0], tariff_id: args[1] });
else if (cmd === "pending") await call("GET", "/admin/v1/pending");
else if (cmd === "audit") await call("GET", "/admin/v1/audit");
else { console.error(`unknown command ${cmd}`); process.exit(2); }
key.fill(0);
