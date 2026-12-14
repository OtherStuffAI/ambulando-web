import { publicAnalytics, type analyticsQuery } from "./analytics.ts";
import { randomBytes } from "node:crypto";
import { finalizeEvent } from "nostr-tools/pure";
import { decodeSecret, sha256Hex } from "./nstack.ts";

/** Read-only ledger routes signed with the dedicated reporting identity. */
export class AiReporter {
  constructor(private base: string, private secret: string) {}

  private async report(path: string, body: unknown) {
    const base = new URL(this.base);
    const local = base.protocol === "http:" && ["localhost", "127.0.0.1"].includes(base.hostname);
    if (base.username || base.password || (base.protocol !== "https:" && !local)) throw new Error("Invalid reporting origin");
    const url = base.origin + path;
    const raw = JSON.stringify(body);
    const tags = [["u", url], ["method", "POST"], ["nonce", randomBytes(16).toString("hex")], ["payload", sha256Hex(raw)]];
    const key = decodeSecret(this.secret);
    let authorization: string;
    try {
      const event = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, key);
      authorization = "Nostr " + Buffer.from(JSON.stringify(event)).toString("base64");
    } finally { key.fill(0); }
    const response = await fetch(url, {
      method: "POST", body: raw, headers: { authorization, "content-type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error("Reporting unavailable");
    return response.json() as Promise<any>;
  }

  usage(owner: string, before: string | null) { return this.report("/internal/v1/usage", { owner, before }); }
  async analytics(query: NonNullable<ReturnType<typeof analyticsQuery>>) {
    return publicAnalytics(await this.report("/admin/v1/usage", query));
  }
  operatorUsage(before: string | null) { return this.report("/admin/v1/usage", { before }); }
}
