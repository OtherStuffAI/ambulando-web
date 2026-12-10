// Real-world proof (no Tinfoil key): official tinfoil SDK 2.1.0 -> native-host-style signing bridge -> local ambulando-ai relay -> real Tinfoil.
// argv: relayBase agentNsecHex grantId sdkDir
import { createHash, randomBytes, randomUUID } from "node:crypto";
const [relay, agentHex, grantId, sdkDir] = process.argv.slice(2);
const { RouterHTTPClient, attestationRelay, routerAttestationRelay } = await import(`${sdkDir}/node_modules/tinfoil/dist/index.js`);
const { finalizeEvent } = await import(new URL("../../../../node_modules/nostr-tools/lib/esm/pure.js", import.meta.url).href);
const sk = Uint8Array.from(Buffer.from(agentHex, "hex"));
const CANARY = "PLAINTEXT-CANARY-" + randomBytes(6).toString("hex");
const seenBodies = [];
const calls = [];

function nip98(url, method, body) {
  const tags = [["u", url], ["method", method], ["nonce", randomBytes(16).toString("hex")]];
  if (body && body.length) tags.push(["payload", createHash("sha256").update(body).digest("hex")]);
  return "Nostr " + Buffer.from(JSON.stringify(finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags, content: "" }, sk))).toString("base64");
}

// What the native host does: drop the worker bearer, sign the exact ciphertext request, add call/grant headers.
async function hostFetch(input, init = {}) {
  const req = new Request(input, init);
  const body = new Uint8Array(await req.arrayBuffer());
  seenBodies.push(Buffer.from(body));
  const headers = new Headers(req.headers);
  headers.delete("authorization");
  const callId = randomUUID();
  calls.push(callId);
  headers.set("x-ambulando-call-id", callId);
  headers.set("x-ambulando-grant-id", grantId);
  headers.set("authorization", nip98(req.url, req.method, body));
  return fetch(req.url, { method: req.method, headers, body: body.length ? body : undefined, signal: init.signal });
}

// The SDK's own relay helpers, with the host's signing fetch (GETs carry no body).
const signedGet = (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const headers = new Headers(init.headers);
  headers.set("authorization", nip98(url, "GET"));
  return fetch(url, { ...init, headers });
};
const relayAttestation = attestationRelay(`${relay}/v1/relay`, { fetch: signedGet });
const relayRouterAttestation = routerAttestationRelay(`${relay}/v1/relay`, { fetch: signedGet });

const out = { canary_prefix: CANARY.slice(0, 18) };
// 1. Valid attestation through the relay, verified by the official SDK on this device.
const router = await RouterHTTPClient.create({ transport: { kind: "ehbp", proxyURL: `${relay}/v1/relay/`, fetch: hostFetch }, fetchAttestation: relayAttestation, fetchRouterAttestation: relayRouterAttestation });
const report = await router.ensureVerified();
const rj = JSON.parse(JSON.stringify(report));
out.verified_router = router.enclave;
out.report_keys = Object.keys(rj).slice(0, 12);
out.report_excerpt = JSON.stringify(rj).slice(0, 600);

// 2. Encrypted request with a plaintext canary through the relay (invalid upstream key -> upstream refuses, but the body is sealed).
let status, text;
try {
  const r = await router.fetch(`${router.baseURL}v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "x-tinfoil-model": "gpt-oss-120b" },
    body: JSON.stringify({ model: "gpt-oss-120b", stream: true, messages: [{ role: "user", content: `Say hi. ${CANARY}` }] }) });
  status = r.status; text = (await r.text()).slice(0, 300);
} catch (e) { status = "error"; text = String(e?.message ?? e).slice(0, 300); }
out.inference_status = status;
out.inference_body = text;
out.ciphertext_bodies = seenBodies.filter((b) => b.length).length;
out.canary_in_relay_bytes = seenBodies.some((b) => b.includes(Buffer.from(CANARY)));
out.call_ids = calls;
await router.close();

// 3. Tampered attestation must be refused before any request body is sent.
const before = seenBodies.length;
try {
  const bad = await RouterHTTPClient.create({ transport: { kind: "ehbp", proxyURL: `${relay}/v1/relay/`, fetch: hostFetch },
    fetchAttestation: async (h, n, o) => { const d = await relayAttestation(h, n, o); const t = new Uint8Array(d); t[Math.floor(t.length / 2)] ^= 0xff; return t; },
    fetchRouterAttestation: async (n, x, o) => { const r = await relayRouterAttestation(n, x, o); const t = new Uint8Array(r.document); t[Math.floor(t.length / 2)] ^= 0xff; return { host: r.host, document: t }; } });
  // Discovery may fall back to inference.tinfoil.sh directly; force a verification through the tampered fetcher.
  await bad.reverify();
  out.tampered = "UNEXPECTED: verification passed";
  await bad.close();
} catch (e) { out.tampered = `refused: ${e?.constructor?.name} ${String(e?.message ?? e).slice(0, 160)}`; }
out.bodies_sent_after_tamper = seenBodies.length - before;
console.log(JSON.stringify(out, null, 2));
