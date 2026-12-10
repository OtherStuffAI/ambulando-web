#!/usr/bin/env bash
# Runs the integration tests against a disposable local PostgreSQL cluster, then removes it.
set -euo pipefail
PG_BIN="${PG_BIN:-$(dirname "$(command -v initdb || echo /opt/homebrew/opt/postgresql@16/bin/initdb)")}"
DIR="$(mktemp -d "${TMPDIR:-/tmp}/ambulando-ai-pg.XXXXXX")"
PORT="${PG_PORT:-$(( 20000 + RANDOM % 20000 ))}"
cleanup() { "$PG_BIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap cleanup EXIT
"$PG_BIN/initdb" -D "$DIR/data" -U postgres -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$DIR/data" -o "-p $PORT -k $DIR -c listen_addresses=127.0.0.1 -c max_connections=300" -l "$DIR/log" -w start >/dev/null
export TEST_DATABASE_URL="postgres://postgres@127.0.0.1:$PORT/postgres"
cd "$(dirname "$0")/.."
cargo test "$@"
