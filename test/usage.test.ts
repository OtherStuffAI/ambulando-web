import { paidVariance } from "../src/client/money.ts";
import { fixture } from "./analytics-fixture.ts";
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
  const historical = { at:"2026-12-14T08:45:14.000001Z", agent:"agent", model:"Kimi", tokens:1229, kind:"charge", delta:"0" };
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
      if (body.analytics) {
        if (body.owner === npub && body.status === "waived") return Response.json({ ...fixture(body), next_cursor:null,
          requests:[{ ...historical, owner:npub, status:"waived", input:1182, output:47, cost:"5668000000", retail:"0", margin:"-5668000000" }] });
        const report = fixture(body);
        return Response.json({ ...report, requests: report.requests.map(row => ({ ...row, private_field: "redacted" })) });
      }
      if (!body.owner) return Response.json({ customers: [] });
      if (body.before === "4") return Response.json({ owner:{ kind:"person", npub }, history:[historical] });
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
    for (const actor of [new Client(app), password, client]) {
      const page = await actor.get("/admin/usage");
      expect(await page.text()).toContain("Admin sign in");
    }
    const page = await admin.get("/admin/usage");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain('id="operator-usage"');
    for (const url of [personal+"?owner=x", personal+"?before=1&before=2", personal+"?before=-1", all+"?before=1"]) {
      expect((await admin.get(url)).status).toBe(400);
    }
    for (const path of [personal+"?before=1", all+"?before="+crypto.randomUUID()]) {
      expect((await admin.req("GET", path, undefined, { "x-report-viewer": npub })).status).toBe(403);
    }
    const analytics = all+"?analytics=true";
    for (const [actor,code] of [[new Client(app),401],[client,403],[password,403]] as const)
      expect((await actor.get(analytics)).status).toBe(code);
    expect((await admin.req("GET", analytics, undefined, {"x-report-viewer":npub})).status).toBe(403);
    expect((await admin.get(personal+"?analytics=true")).status).toBe(400);
    for (const extra of ["before=1","days=8","status=other","agent=x&agent=y","owner=","analytics=true","extra=x",
      "sort=owner","dir=down","sort=cost&sort=at","q="+"x".repeat(129),"from=2026-01-01",
      "days=0&to=2026-02-29","days=0&from=2026-1-01","days=0&from=2026-01-02&to=2026-01-01"])
      expect((await admin.get(analytics+"&"+extra)).status).toBe(400);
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
    const report = await admin.get(analytics);
    expect(report.headers.get("cache-control")).toBe("no-store");
    expect(await report.json()).toEqual(fixture({days:30}));
    expect(calls.at(-1)).toEqual(["/admin/v1/usage", { analytics:true, days:30, owner:null, agent:null, model:null, status:null, cursor:null }]);
    expect((await admin.get(analytics+"&days=0&status=written_off&owner=a&agent=b&model=c&cursor=25%2B%2F%3D")).status).toBe(200);
    expect(calls.at(-1)).toEqual(["/admin/v1/usage", { analytics:true, days:0, owner:"a",agent:"b",model:"c",status:"written_off",cursor:"25+/=" }]);
    for (const sort of ["cost","at","margin","input","output","retail"]) {
      const query = new URLSearchParams({sort, dir:"asc", days:"0", from:"2024-02-29", q:"a%_&+".padEnd(128,"x")});
      expect((await admin.get(analytics+"&"+query)).status).toBe(200);
      expect(calls.at(-1)).toEqual(["/admin/v1/usage", expect.objectContaining({...Object.fromEntries(query), days:0})]);
    }
    const personalPage = await client.get(personal+"?before=4");
    expect(await personalPage.json()).toEqual({ owner:{ kind:"person", npub }, history:[{ ...historical, standard_price:"11336000000" }] });
    for (const path of ["/account", "/admin", "/admin/usage", "/_app/client.js", personal, all]) {
      expect(await (await admin.get(path)).text()).not.toContain(secret);
    }
  } finally { ledger.stop(true); }
});

test("paid variance preserves pico-USD differences and missing receipts", () => {
  expect(paidVariance("18014398509481985", "9007199254740993")).toBe("-1");
  expect(paidVariance("7", "3")).toBe("1");
  expect(paidVariance("0", null)).toBeNull();
  expect(paidVariance(null, "0")).toBeNull();
});
