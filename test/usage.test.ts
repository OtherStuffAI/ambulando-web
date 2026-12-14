import { expect, test } from "bun:test";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { npubEncode, nsecEncode } from "nostr-tools/nip19";
import { createApp } from "../src/app.ts";
import { sha256Hex } from "../src/nstack.ts";
import { Client, newNstack } from "./helpers.ts";

test("signed usage is session-bound on every page and restricted to Nostr admins for all accounts", async () => {
  const key = generateSecretKey(), adminKey = generateSecretKey(), person = generateSecretKey();
  const secret = nsecEncode(key);
  const adminNpub = npubEncode(getPublicKey(adminKey)), npub = npubEncode(getPublicKey(person));
  const calls: unknown[] = [];
  const ledger = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const raw = await req.text();
      const event = JSON.parse(Buffer.from(req.headers.get("authorization")!.slice(6), "base64").toString());
      const tags = Object.fromEntries(event.tags);
      if (!verifyEvent(event) || event.kind !== 27235 || event.pubkey !== getPublicKey(key) ||
          tags.u !== req.url || tags.method !== "POST" || req.method !== "POST" || tags.payload !== sha256Hex(raw)) {
        return new Response(null, { status: 403 });
      }
      const body = JSON.parse(raw);
      calls.push([new URL(req.url).pathname, body]);
      if (!body.owner) return Response.json({ customers: [] });
      const kind = body.before === "2" ? "workspace" : "person";
      return Response.json({ owner: { kind, npub: body.before === "3" ? adminNpub : body.owner } });
    },
  });
  try {
    const app = await createApp({ nstack: newNstack().nstack, config: {
      adminNpubs: [adminNpub], aiReportUrl: ledger.url.origin, aiReportSecret: secret, secretKey: "test",
    } });
    const personal = "/api/ai/usage", all = "/api/admin/ai/usage";
    const client = new Client(app), admin = new Client(app);
    for (const path of [personal, all]) expect((await client.get(path)).status).toBe(401);
    await client.nostrLogin(person);
    await admin.nostrLogin(adminKey);
    expect((await client.get(all)).status).toBe(403);
    const { user } = await (await admin.get("/api/me")).json() as any;
    await app.store.createSession(sha256Hex("test-token"), user.id, "password", Date.now() + 60000);
    const password = new Client(app);
    password.cookie = "amb_session=test-token";
    expect((await password.get(all)).status).toBe(403);
    expect(await (await password.get("/admin")).text()).not.toContain("operator-usage");
    for (const url of [personal+"?owner=x", personal+"?before=1&before=2", personal+"?before=-1", all+"?before=1"]) {
      expect((await admin.get(url)).status).toBe(400);
    }
    for (const path of [personal+"?before=1", all+"?before="+crypto.randomUUID()]) {
      expect((await admin.req("GET", path, undefined, { "x-report-viewer": npub })).status).toBe(403);
    }
    expect(calls).toHaveLength(0);
    expect((await password.get(personal)).status).toBe(200);
    for (const before of ["", "?before=1", "?before=2", "?before=3"]) {
      const result = await client.get(personal + before);
      expect(result.headers.get("cache-control")).toBe("no-store");
      expect(result.status).toBe(before.endsWith("2") || before.endsWith("3") ? 503 : 200);
      expect(await result.text()).not.toContain(adminNpub);
    }
    expect(calls[2]).toEqual(["/internal/v1/usage", { owner: npub, before: "1" }]);
    const cursor = crypto.randomUUID();
    const response = await admin.get(all+"?before="+cursor);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(calls.at(-1)).toEqual(["/admin/v1/usage", { before: cursor }]);
    for (const path of ["/account", "/admin", "/_app/client.js", personal, all]) {
      expect(await (await admin.get(path)).text()).not.toContain(secret);
    }
  } finally { ledger.stop(true); }
});
