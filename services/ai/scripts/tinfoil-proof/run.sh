#!/usr/bin/env bash
set -euo pipefail
# Real-world relay proof without a Tinfoil key: the official tinfoil SDK (pinned) verifies real Tinfoil attestation through
# the relay's attestation routes, sends an EHBP-sealed request with a plaintext canary through the relay (a deliberately
# invalid upstream key makes Tinfoil refuse it), and a tampered attestation must be refused. Runs the ambulando-ai Docker
# image against a Postgres container, then replaces the service container to check ledger persistence.
# Usage: services/ai/scripts/tinfoil-proof/run.sh   (needs Docker, Node >= 22, bun; image ambulando-ai:wp4-candidate)
ROOT="$(cd "$(dirname "$0")/../../../.." && pwd)"; HERE="$(cd "$(dirname "$0")" && pwd)"; PORT=$(( 41000 + RANDOM % 5000 ))
IMAGE="${IMAGE:-ambulando-ai:wp4-candidate}"; SDK_VERSION=2.1.0
P="$(mktemp -d "${TMPDIR:-/tmp}/tinfoil-proof.XXXXXX")"
cleanup() { docker rm -f ai-proof-svc ai-proof-pg >/dev/null 2>&1 || true; docker network rm ai-proof-net >/dev/null 2>&1 || true; rm -rf "$P"; }
trap cleanup EXIT
cleanup; P="$(mktemp -d "${TMPDIR:-/tmp}/tinfoil-proof.XXXXXX")"
mkdir -p "$P/sdk" && (cd "$P/sdk" && echo '{"name":"tinfoil-proof","private":true,"type":"module"}' > package.json && npm install --ignore-scripts --silent "tinfoil@$SDK_VERSION")
docker network create ai-proof-net >/dev/null
docker run -d --name ai-proof-pg --network ai-proof-net -e POSTGRES_PASSWORD=proofpw postgres:16-alpine >/dev/null
for _ in $(seq 1 60); do docker exec ai-proof-pg pg_isready -U postgres >/dev/null 2>&1 && break; sleep 0.5; done
read -r AGENT_HEX AGENT_NPUB PAYER_NSEC PAYER_NPUB ADMIN_NSEC ADMIN_NPUB ALLOC_NSEC ALLOC_NPUB <<<"$(cd $ROOT && bun -e 'import {generateSecretKey,getPublicKey} from "nostr-tools/pure"; import {nsecEncode,npubEncode} from "nostr-tools/nip19"; const k=()=>generateSecretKey(); const a=k(),p=k(),d=k(),l=k(); console.log(Buffer.from(a).toString("hex"), npubEncode(getPublicKey(a)), nsecEncode(p), npubEncode(getPublicKey(p)), nsecEncode(d), npubEncode(getPublicKey(d)), nsecEncode(l), npubEncode(getPublicKey(l)))')"
run_svc() { docker run -d --name ai-proof-svc --network ai-proof-net -p 127.0.0.1:$PORT:80 \
  -e DATABASE_URL=postgres://postgres:proofpw@ai-proof-pg:5432/postgres -e PUBLIC_BASE_URL=http://127.0.0.1:$PORT \
  -e TINFOIL_API_KEY=invalid-proof-key-not-a-credential -e ALLOCATOR_NPUBS=$ALLOC_NPUB -e ADMIN_NPUBS=$ADMIN_NPUB -e PAYMENT_MODE=test -e RUST_LOG=info \
  $IMAGE >/dev/null
  for _ in $(seq 1 60); do curl -fs http://127.0.0.1:$PORT/health >/dev/null && break; sleep 0.5; done; }
run_svc
BASE=http://127.0.0.1:$PORT
echo "health: $(curl -s $BASE/health)"
cd $ROOT
AI_ADMIN_NSEC=$ADMIN_NSEC bun services/ai/scripts/admin.ts $BASE install-tariff services/ai/tariffs/tinfoil-gpt-oss-120b-2026-12-10.json
AI_ADMIN_NSEC=$ADMIN_NSEC bun services/ai/scripts/admin.ts $BASE activate gpt-oss-120b gpt-oss-120b_tinfoil-list-2026-12-10_x2
GRANT=$(BASE=$BASE ALLOC=$ALLOC_NSEC PAYER=$PAYER_NSEC PAYER_NPUB=$PAYER_NPUB AGENT_NPUB=$AGENT_NPUB bun -e '
import { AiLedger } from "./src/ai-ledger.ts";
import { decode } from "nostr-tools/nip19"; import { finalizeEvent } from "nostr-tools/pure"; import { createHash, randomUUID, randomBytes } from "node:crypto";
const l = new AiLedger(process.env.BASE, process.env.ALLOC);
const a = await l.ensureAccount(process.env.PAYER_NPUB);
await l.allocate({ source_ref: "proof:topup:1", account_id: a.account_id, kind: "purchased", amount_cents: 2500, evidence: { mode: "test", note: "synthetic proof credit" } });
const sk = decode(process.env.PAYER).data; const url = process.env.BASE + "/v1/grants"; const grant_id = randomUUID();
const body = JSON.stringify({ grant_id, agent_npub: process.env.AGENT_NPUB });
const ev = finalizeEvent({ kind: 27235, created_at: Math.floor(Date.now()/1000), tags: [["u", url], ["method","POST"], ["payload", createHash("sha256").update(body).digest("hex")], ["nonce", randomBytes(8).toString("hex")]], content: "" }, sk);
const r = await fetch(url, { method: "POST", body, headers: { "content-type": "application/json", authorization: "Nostr " + Buffer.from(JSON.stringify(ev)).toString("base64") } });
if (!r.ok) throw new Error(await r.text()); console.log(grant_id);')
echo "grant: $GRANT"
node $HERE/proof.mjs $BASE $AGENT_HEX $GRANT $P/sdk | tee $P/proof-out.json
echo "--- receipts"
for c in $(python3 -c "import json;print(' '.join(json.load(open('$P/proof-out.json'))['call_ids']))"); do
  BASE=$BASE AGENT=$AGENT_HEX C=$c bun -e 'import { finalizeEvent } from "nostr-tools/pure"; import { randomBytes } from "node:crypto"; const url=`${process.env.BASE}/v1/calls/${process.env.C}`; const ev=finalizeEvent({kind:27235,created_at:Math.floor(Date.now()/1000),tags:[["u",url],["method","GET"],["nonce",randomBytes(8).toString("hex")]],content:""},Buffer.from(process.env.AGENT,"hex")); const r=await fetch(url,{headers:{authorization:"Nostr "+Buffer.from(JSON.stringify(ev)).toString("base64")}}); const j=await r.json(); console.log(JSON.stringify({state:j.state,reason:j.reason,upstream_status:j.upstream_status,upstream_host:j.upstream_host,hold:j.hold?.display,charge:j.charge}))'
done
echo "--- audit before restart"; AI_ADMIN_NSEC=$ADMIN_NSEC bun services/ai/scripts/admin.ts $BASE audit
docker logs ai-proof-svc 2>&1 | tail -8
docker rm -f ai-proof-svc >/dev/null; run_svc
echo "--- after service replacement: $(curl -s $BASE/health)"; AI_ADMIN_NSEC=$ADMIN_NSEC bun services/ai/scripts/admin.ts $BASE audit
AI_ADMIN_NSEC=$ADMIN_NSEC bun services/ai/scripts/admin.ts $BASE pending | cut -c1-400
