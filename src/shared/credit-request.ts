import { verifyEvent } from "nostr-tools";
import type { UserSigner } from "./nostr-profile.ts";

/** NIP-98 scoped to configured NStack financial routes. Owner/admin callers use the selected human signer; CourseCredits uses its registered issuer only on issuer bundle routes. */
export async function creditRequest(base: string, path: string, signer: Pick<UserSigner, "getPublicKey" | "signEvent">, init: { method?: string; body?: unknown } = {}, transport: typeof fetch = fetch) {
  if (!base) throw new Error("Shared credit unavailable: NStack is not configured.");
  const configured = new URL(base);
  if (configured.username || configured.password || (configured.protocol !== "https:" && !(configured.protocol === "http:" && ["localhost", "127.0.0.1"].includes(configured.hostname)))) throw new Error("Unsupported NStack host.");
  const allowed = /^\/api\/v4\/(?:onboarding\/(?:config|account(?:\/(?:summary|ledger|bundles))?|topups(?:\/checkout|\/lightning\/(?:quote|quotes\/[a-zA-Z0-9-]+\/refresh))?)|onboarding\/bundles\/[a-zA-Z0-9-]+(?:\/refresh)?|admin\/hosting-accounts(?:\/ensure|\/[a-zA-Z0-9-]+(?:\/ledger)?)?|hosting-billing\/workspaces\/[a-zA-Z0-9-]+\/reserve-policy)(?:\?[^#]*)?$/;
  if (!allowed.test(path)) throw new Error("Unsupported credit route.");
  const url = new URL(path, configured.origin);
  const method = init.method ?? "GET";
  const body = init.body === undefined ? undefined : JSON.stringify(init.body);
  const tags = [["u", url.href], ["method", method]];
  if (body !== undefined) tags.push(["payload", Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))), b => b.toString(16).padStart(2, "0")).join("")]);
  const template = { kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" };
  const pubkey = await signer.getPublicKey();
  const event = await signer.signEvent(template);
  if (event.pubkey !== pubkey || !verifyEvent(event) || event.kind !== template.kind || event.created_at !== template.created_at || event.content !== "" || JSON.stringify(event.tags) !== JSON.stringify(tags)) throw new Error("Signer returned an invalid credit authorization.");
  const res = await transport(url.href, { method, body, headers: { authorization: `Nostr ${btoa(JSON.stringify(event))}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000) }).catch(() => { throw new Error("Shared credit unavailable: NStack did not respond. Please retry."); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${res.status === 404 ? "Unsupported or unopened shared account" : "Shared credit unavailable"}: ${data.error ?? data.code ?? res.status}`), { status: res.status, code: data.code });
  return data;
}
