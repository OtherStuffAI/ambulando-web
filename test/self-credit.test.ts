import { expect, test } from "bun:test";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { npubEncode } from "nostr-tools/nip19";
import { createApp } from "../src/app.ts";
import { sha256Hex } from "../src/nstack.ts";
import { Client, newNstack } from "./helpers.ts";

test("self-credit binds canonical bytes, AI target and human signature to Nostr admin session", async () => {
  const key = generateSecretKey(), other = generateSecretKey(), owner = npubEncode(getPublicKey(key));
  const request_id = crypto.randomUUID(), raw = JSON.stringify({ request_id });
  const origin = "http://localhost:3000", path = "/api/admin/ai/self-credit";
  const received: string[] = [];
  let mode = "ok";
  const ledger = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const auth = req.headers.get("authorization")!;
    const event = JSON.parse(atob(auth.slice(6)));
    const tags = Object.fromEntries(event.tags);
    received.push(auth);
    if (!verifyEvent(event) || event.pubkey !== getPublicKey(key) || tags.u !== req.url ||
        req.method !== "POST" || await req.text() !== raw || tags.payload !== sha256Hex(raw)) return new Response(null,{status:400});
    if (mode === "denied") return new Response("private", {status:403});
    if (mode === "redirect") return Response.redirect(req.url);
    return Response.json({ request_id, owner: mode === "wrong" ? "other" : owner, amount: "1000000000000000",
      replayed: received.length > 1, private: true });
  } });
  try {
    const app = await createApp({ nstack: newNstack().nstack, config: {
      adminNpubs: [owner], baseUrl: origin, aiReportUrl: ledger.url.origin, aiReportSecret: "", secretKey: "test",
    } });
    const admin = new Client(app), ordinary = new Client(app), password = new Client(app);
    await admin.nostrLogin(key);
    await ordinary.nostrLogin(other);
    const { user } = await (await admin.get("/api/me")).json() as any;
    await app.store.createSession(sha256Hex("token"), user.id, "password", Date.now()+60000);
    password.cookie = "amb_session=token";
    const sign = (sk = key, overrides = {}) => "Nostr " + btoa(JSON.stringify(finalizeEvent({
      kind: 27235, content: "", created_at: Math.floor(Date.now()/1000),
      tags: [["u", ledger.url.origin+"/admin/v1/self-credit"], ["method","POST"],
        ["nonce",crypto.randomUUID().replaceAll("-","")], ["payload",sha256Hex(raw)]], ...overrides,
    }, sk)));
    const authorization = sign(), headers = { origin, authorization };
    for (const [actor, code] of [[new Client(app),401],[ordinary,403],[password,403]] as const)
      expect((await actor.req("POST",path,raw,headers)).status).toBe(code);
    for (const h of [{ authorization }, { ...headers, origin:"https://localhost:3000" }, {origin},
      {origin, authorization:sign(other)}, {origin, authorization:sign(key,{created_at:1})},
      {origin, authorization:sign(key,{tags:[]})}, {origin, authorization:sign(key,{kind:1})},
      {origin, authorization:authorization.slice(0,-5)+"AAAA="}])
      expect((await admin.req("POST",path,raw,h)).status).toBe(403);
    for (const invalid of [raw+" ", {request_id,owner}, {request_id,amount:1}, {request_id:"bad"}])
      expect((await admin.req("POST",path,invalid,headers)).status).toBe(400);
    expect((await admin.req("POST",path, {request_id:crypto.randomUUID()},headers)).status).toBe(403);
    expect((await admin.req("POST",path+"?owner=x",raw,headers)).status).toBe(400);
    expect(received).toHaveLength(0);
    for (const replayed of [false,true]) {
      const auth = replayed ? sign() : authorization;
      const response = await admin.req("POST",path,raw,{origin,authorization:auth});
      expect(received.at(-1)).toBe(auth);
      expect(await response.json()).toEqual({request_id,owner,amount:"1000000000000000",replayed});
    }
    for (mode of ["wrong","redirect","denied"]) {
      const response = await admin.req("POST",path,raw,{origin,authorization:sign()});
      expect(response.status).toBe(mode === "denied" ? 403 : 503);
      expect(await response.text()).not.toContain("private");
    }
    expect(received).toHaveLength(5);
  } finally { ledger.stop(true); }
});
