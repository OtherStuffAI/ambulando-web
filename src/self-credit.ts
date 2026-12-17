import { verifyEvent } from "nostr-tools/pure";
import { sha256Hex } from "./nstack.ts";

export function creditUrl(base?: string) {
  if (!base) return "";
  try {
    const url = new URL(base);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if (url.username || url.password || (!local && url.protocol !== "https:")) return "";
    return url.origin + "/admin/v1/self-credit";
  } catch { return ""; }
}

export function signedBy(authorization: string, pubkey: string, url: string, raw: string) {
  if (authorization.length > 4096 || !/^Nostr [A-Za-z0-9+/]+={0,2}$/.test(authorization)) return false;
  try {
    const bytes = Buffer.from(authorization.slice(6), "base64");
    if (bytes.toString("base64") !== authorization.slice(6)) return false;
    const event = JSON.parse(bytes.toString());
    if (event.pubkey !== pubkey || event.kind !== 27235 || event.content !== "" ||
        !Number.isSafeInteger(event.created_at) || Math.abs(Math.floor(Date.now()/1000) - event.created_at) > 60 ||
        !Array.isArray(event.tags) || event.tags.length !== 4 ||
        !event.tags.every((t: unknown) => Array.isArray(t) && t.length === 2 && t.every(v => typeof v === "string"))) return false;
    const tags = Object.fromEntries(event.tags);
    return tags.u === url && tags.method === "POST" && tags.payload === sha256Hex(raw) &&
      /^[a-f0-9]{32}$/.test(tags.nonce) && verifyEvent(event);
  } catch { return false; }
}

// This path has no server signing capability. Forward only the human's signed bytes.
export async function selfCredit(req: Request, url: string, pubkey: string, npub: string, historical = false) {
  const error = (status: number) => Response.json({ error: "Self-credit unavailable" }, { status, headers: { "cache-control": "no-store" } });
  if (!url) return error(503);
  if (historical) url = url.replace(/self-credit$/, "historical");
  if (new URL(req.url).search || req.headers.get("content-type") !== "application/json" || !req.body) return error(400);
  // Bound the canonical ASCII body even for chunked requests.
  let raw = "";
  for await (const chunk of req.body) {
    if (raw.length + chunk.length > (historical ? 76 : 53)) return error(400);
    raw += Buffer.from(chunk).toString("latin1");
  }
  const match = historical ? /^\{"batch":"(preview|[0-9a-f]{64})"\}$/.exec(raw) : /^\{"request_id":"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})"\}$/.exec(raw);
  if (!match) return error(400);
  const authorization = req.headers.get("authorization") ?? "";
  if (!signedBy(authorization, pubkey, url, raw)) return error(403);
  try {
    const response = await fetch(url, { method: "POST", body: raw, redirect: "error",
      headers: { authorization, "content-type": "application/json" }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) return error(response.status === 403 ? 403 : 503);
    if (historical) {
      const { owner, batch, cutoff, count, cost, debit, available, missing, ambiguous, applied, replayed } = await response.json() as any;
      if (owner !== npub || typeof batch !== "string" || !/^[a-f0-9]{64}$/.test(batch) ||
          cutoff !== "2026-12-15T05:26:58Z" || applied !== (match[1] !== "preview") ||
          (applied && match[1] !== batch) || typeof replayed !== "boolean" ||
          ![count, missing, ambiguous].every(n => Number.isSafeInteger(n) && n >= 0) ||
          ![cost, debit, available].every(n => typeof n === "string" && /^-?\d{1,19}$/.test(n)) ||
          BigInt(cost) < 0n || BigInt(cost)*2n !== BigInt(debit)) return error(503);
      return Response.json({ owner, batch, cutoff, count, cost, debit, available, missing, ambiguous, applied, replayed },
        { headers: { "cache-control": "no-store" } });
    }
    const { request_id, owner, amount, replayed } = await response.json() as any;
    if (request_id !== match[1] || owner !== npub || amount !== "1000000000000000" || typeof replayed !== "boolean") return error(503);
    return Response.json({ request_id, owner, amount, replayed }, { headers: { "cache-control": "no-store" } });
  } catch { return error(503); }
}
