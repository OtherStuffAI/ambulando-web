import { publicAnalytics, type analyticsQuery } from "./analytics.ts";
import { randomBytes } from "node:crypto";
import { finalizeEvent } from "nostr-tools/pure";
import { decodeSecret, sha256Hex } from "./nstack.ts";

export class AiLedgerError extends Error { constructor(public status: number, message: string, public code?: string, public body?: any) { super(message); } }

/**
 * Website client for the Ambulando AI service internal routes (docs/contracts/ai-service-v1.md §7).
 * Every request is NIP-98 signed by the website's registered app key, which the AI service lists in ALLOCATOR_NPUBS.
 * The website never computes balances: it records payments and asks the single ledger to allocate.
 */
export class AiLedger {
  constructor(private base: string, private appSecret: string, private doFetch: typeof fetch = fetch) {
    const u = new URL(base);
    if (u.username || u.password || !(u.protocol === "https:" || (u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)))) throw new Error("AI_SERVICE_URL must be https (or loopback http)");
    this.base = u.origin;
  }

  private async call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const url = `${this.base}${path}`;
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const tags = [["u", url], ["method", method], ["nonce", randomBytes(16).toString("hex")]];
    if (raw !== undefined) tags.push(["payload", sha256Hex(raw)]);
    const key = decodeSecret(this.appSecret);
    let auth: string;
    try { auth = `Nostr ${Buffer.from(JSON.stringify(finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, key))).toString("base64")}`; }
    finally { key.fill(0); }
    let res: Response;
    try {
      res = await this.doFetch(url, { method, body: raw, headers: { authorization: auth, ...(raw !== undefined ? { "content-type": "application/json" } : {}) }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch (e: any) { throw new AiLedgerError(503, `AI service unreachable: ${e?.message ?? e}`, "ai_service_unreachable"); }
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new AiLedgerError(res.status, data.message ?? data.error ?? `AI service error ${res.status}`, data.error, data);
    return data as T;
  }

  usage(owner: string, before: string | null) { return this.call("POST", "/internal/v1/usage", { owner, before }); }
  async analytics(query: NonNullable<ReturnType<typeof analyticsQuery>>) {
    return publicAnalytics(await this.call("POST", "/admin/v1/usage", query));
  }
  operatorUsage(before: string | null) { return this.call("POST", "/admin/v1/usage", { before }); }
  projection(npub: string) { return this.call("POST", "/internal/v1/accounts/projection", { owner_kind: "person", owner_ref: npub }); }
  ensureAccount(npub: string) { return this.call<{ account_id: string }>("POST", "/internal/v1/accounts", { owner_kind: "person", owner_ref: npub, admin_npubs: [] }); }
  allocate(a: { source_ref: string; account_id: string; kind: "monthly_included" | "purchased" | "trial"; amount_cents: number; period_start?: string; period_end?: string; evidence: Record<string, unknown> }) {
    return this.call("POST", "/internal/v1/allocations", a);
  }
  reverse(r: { source_ref: string; allocation_source_ref: string; amount_cents: number }) { return this.call("POST", "/internal/v1/reversals", r); }
}
