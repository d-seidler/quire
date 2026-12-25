#!/bin/bash
# End-to-end tests: two users in real browsers (Playwright's Chromium) against a real
# quire-server. Fresh database `quire_e2e_<ts>` on the dev PostgreSQL (port 5433), a temporary
# data dir, the built web app (`dist-web/`, built if missing), the server on a free port.
# Tests: e2e/*.test.mjs (node --test); failure screenshots and the server log in target/e2e/.
# An existing dist-web/ is used as is: after frontend changes run `npm run build:web` first.
# The steps depend on each other, so a name filter is only useful for a prefix (e.g. "^[1-3] ").
#
#   bash scripts/e2e.sh                 # all tests
#   bash scripts/e2e.sh "<name filter>" # tests whose name matches (node --test-name-pattern)
set -euo pipefail
cd "$(dirname "$0")/.."

PGHOST=127.0.0.1
PGPORT=5433
DB="quire_e2e_$(date +%s)_$$"
DATA=$(mktemp -d "${TMPDIR:-/tmp}/quire-e2e.XXXXXX")
LOG="target/e2e/server.log"
mkdir -p target/e2e

if [ ! -f dist-web/index.html ]; then
  npm run build:web
fi
cargo build -q -p quire-server

PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
SERVER_PID=""

cleanup() {
  local code=$?
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  dropdb -h "$PGHOST" -p "$PGPORT" -U quire --if-exists "$DB" 2>/dev/null || true
  rm -rf "$DATA"
  exit "$code"
}
trap cleanup EXIT INT TERM

createdb -h "$PGHOST" -p "$PGPORT" -U quire "$DB"
export QUIRE_DATABASE_URL="postgres://quire@$PGHOST:$PGPORT/$DB"
export QUIRE_DATA_DIR="$DATA"
export QUIRE_WEB_DIR="$PWD/dist-web"
export QUIRE_PUBLIC_URL="http://127.0.0.1:$PORT"
export QUIRE_BIND="127.0.0.1:$PORT"
export QUIRE_HISTORY_IDLE_SECS=3600

target/debug/quire-server serve --bind "127.0.0.1:$PORT" >"$LOG" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 100); do
  if curl -s -o /dev/null "http://127.0.0.1:$PORT/"; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "quire-server exited; log:" >&2
    cat "$LOG" >&2
    exit 1
  fi
  sleep 0.1
done

export E2E_BASE_URL="http://127.0.0.1:$PORT"
export E2E_ADMIN_EMAIL="admin@example.org"
export E2E_ADMIN_NAME="Ada Admin"
E2E_ADMIN_LINK=$(target/debug/quire-server create-admin --email "$E2E_ADMIN_EMAIL" --name "$E2E_ADMIN_NAME" 2>/dev/null)
export E2E_ADMIN_LINK
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-/Volumes/Builds/quire/playwright}"

ARGS=(--test --test-concurrency=1 --test-reporter=spec)
if [ $# -gt 0 ]; then ARGS+=(--test-name-pattern="$1"); fi
start=$(date +%s)
status=0
node "${ARGS[@]}" e2e/*.test.mjs || status=$?
echo "e2e: $(( $(date +%s) - start ))s, exit $status"
if [ "$status" -ne 0 ]; then
  echo "server log: $LOG, screenshots: target/e2e/" >&2
fi
exit "$status"
