#!/usr/bin/env bash
# Runs ambulando-web's real cross-service test against the actual ambulando-ai binary on a disposable PostgreSQL.
# Everything (cluster, service process, temp files) is removed on exit. Synthetic keys and test-mode evidence only.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
PG_BIN="${PG_BIN:-$(dirname "$(command -v initdb || echo /opt/homebrew/opt/postgresql@16/bin/initdb)")}"
DIR="$(mktemp -d "${TMPDIR:-/tmp}/ambulando-ai-int.XXXXXX")"
PG_PORT="$(( 20000 + RANDOM % 20000 ))"; AI_PORT="$(( 40000 + RANDOM % 10000 ))"
SVC_PID=""
cleanup() {
  if [ -n "$SVC_PID" ]; then
    kill "$SVC_PID" 2>/dev/null || true
    wait "$SVC_PID" 2>/dev/null || true
  fi
  "$PG_BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DIR"
}
trap cleanup EXIT
"$PG_BIN/initdb" -D "$DIR/data" -U postgres -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$DIR/data" -o "-p $PG_PORT -k $DIR -c listen_addresses=127.0.0.1" -l "$DIR/pg.log" -w start >/dev/null
"$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" -U postgres web_ai_fixture
(cd "$ROOT/services/ai" && cargo build -q --bin ambulando-ai)
KEYS="$(cd "$ROOT" && bun -e 'import {generateSecretKey,getPublicKey} from "nostr-tools/pure"; import {nsecEncode,npubEncode} from "nostr-tools/nip19"; const a=generateSecretKey(), d=generateSecretKey(), r=generateSecretKey(); console.log(nsecEncode(a), npubEncode(getPublicKey(a)), nsecEncode(d), npubEncode(getPublicKey(d)), nsecEncode(r), npubEncode(getPublicKey(r)))')"
read -r APP_NSEC APP_NPUB ADMIN_NSEC ADMIN_NPUB REPORT_NSEC REPORT_NPUB <<<"$KEYS"
DATABASE_URL="postgres://postgres@127.0.0.1:$PG_PORT/web_ai_fixture" PUBLIC_BASE_URL="http://127.0.0.1:$AI_PORT" PORT="$AI_PORT" \
  REPORTER_NPUBS="$REPORT_NPUB" ALLOCATOR_NPUBS="$APP_NPUB" ADMIN_NPUBS="$ADMIN_NPUB" PAYMENT_MODE=test RUST_LOG=warn \
  "$ROOT/services/ai/target/debug/ambulando-ai" >"$DIR/ai.log" 2>&1 &
SVC_PID=$!
for _ in $(seq 1 50); do curl -fs "http://127.0.0.1:$AI_PORT/health" >/dev/null && break; sleep 0.2; done
cd "$ROOT"
AI_FIXTURE_REPORT_NSEC="$REPORT_NSEC" AI_FIXTURE_PG_PORT="$PG_PORT" AI_SERVICE_FIXTURE="http://127.0.0.1:$AI_PORT" AI_FIXTURE_APP_NSEC="$APP_NSEC" AI_FIXTURE_ADMIN_NSEC="$ADMIN_NSEC" bun test ./test/ai-ledger-real.test.ts
