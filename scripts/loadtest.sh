#!/usr/bin/env bash
# Load test of one quire-server (release build) on a fresh database.
#   scripts/loadtest.sh [--clients 200] [--projects 20] [--duration 60] [other `run` flags]
# Creates database quire_load_<ts> on 127.0.0.1:5433 (see scripts/dev-postgres.sh) and a temp
# data dir, starts the server on a free port, creates an admin, runs `quire-loadtest setup` and
# `quire-loadtest run`, prints the summary plus the server's peak RSS and CPU time, then stops
# the server and drops the database.
set -euo pipefail
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
cd "$(dirname "$0")/.."

PG=${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
[[ -x "$PG/psql" ]] || PG=$(dirname "$(command -v psql)")
PG_URL_BASE=${QUIRE_LOAD_PG:-postgres://quire@127.0.0.1:5433}

CLIENTS=200
PROJECTS=20
DURATION=60
RUN_ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --clients) CLIENTS=$2; shift 2 ;;
    --projects) PROJECTS=$2; shift 2 ;;
    --duration) DURATION=$2; shift 2 ;;
    *) RUN_ARGS+=("$1"); shift ;;
  esac
done

# Each client holds 2 WebSockets, an SSE stream and HTTP connections, on both ends.
ulimit -n 10240 2>/dev/null || ulimit -n "$(ulimit -Hn)" || true

cargo build --release -q -p quire-server -p quire-loadtest
SERVER=target/release/quire-server
LOADTEST=target/release/quire-loadtest

TS=$(date +%Y%m%d%H%M%S)
DB=quire_load_${TS}_$$
WORK=$(mktemp -d "${TMPDIR:-/tmp}/quire-load.XXXXXX")
PORT=39600
while (echo >"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; do PORT=$((PORT + 1)); done
ORIGIN="http://127.0.0.1:$PORT"

export QUIRE_DATABASE_URL="$PG_URL_BASE/$DB"
export QUIRE_BIND="127.0.0.1:$PORT"
export QUIRE_PUBLIC_URL="$ORIGIN"
export QUIRE_DATA_DIR="$WORK/data"
export QUIRE_WEB_DIR="$WORK/web"
export QUIRE_REGISTRATION=closed
export RUST_LOG=${RUST_LOG:-warn}

SERVER_PID=
SAMPLER_PID=
cleanup() {
  if [[ -n "$SAMPLER_PID" ]]; then
    kill "$SAMPLER_PID" 2>/dev/null || true
    wait "$SAMPLER_PID" 2>/dev/null || true
  fi
  if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    for _ in $(seq 50); do kill -0 "$SERVER_PID" 2>/dev/null || break; sleep 0.2; done
    kill -KILL "$SERVER_PID" 2>/dev/null || true
  fi
  "$PG/psql" "$PG_URL_BASE/postgres" -qtAc "DROP DATABASE IF EXISTS $DB WITH (FORCE)" >/dev/null || true
  rm -rf "$WORK"
}
trap cleanup EXIT

"$PG/psql" "$PG_URL_BASE/postgres" -qtAc "CREATE DATABASE $DB" >/dev/null
mkdir -p "$QUIRE_DATA_DIR"
echo "loadtest: database $DB, server $ORIGIN, data $WORK"

"$SERVER" serve >"$WORK/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 100); do
  curl -fs "$ORIGIN/healthz" >/dev/null 2>&1 && break
  kill -0 "$SERVER_PID" 2>/dev/null || { cat "$WORK/server.log"; exit 1; }
  sleep 0.1
done

# RSS (KiB) and %CPU of the server, once per second, one line each.
: >"$WORK/ps.log"
(
  while kill -0 "$SERVER_PID" 2>/dev/null; do
    ps -o rss=,%cpu= -p "$SERVER_PID" >>"$WORK/ps.log" || true
    sleep 1
  done
) &
SAMPLER_PID=$!
# Peak RSS (MiB) and %CPU of ps.log lines from $1 on.
peaks() { tail -n "+$1" "$WORK/ps.log" | awk '$1 > r { r = $1 } $2 > c { c = $2 } END { printf "%d MiB, peak CPU %s%%", r / 1024, c }'; }

LINK=$("$SERVER" create-admin --email admin@loadtest.invalid --name "Load Admin" 2>/dev/null)
"$LOADTEST" --url "$ORIGIN" setup \
  --admin-email admin@loadtest.invalid --admin-password "admin-password-123" --admin-invite "$LINK" \
  --users "$CLIENTS" --projects "$PROJECTS" --out "$WORK/accounts.json"

cpu_secs() { ps -o time= -p "$SERVER_PID" | awk -F: '{ s = 0; for (i = 1; i <= NF; i++) s = s * 60 + $i; print s }'; }
CPU0=$(cpu_secs)
T0=$(date +%s)
RUN_LINE=$(($(wc -l <"$WORK/ps.log") + 1))
echo "server: RSS before the run $(( $(ps -o rss= -p "$SERVER_PID") / 1024 )) MiB (after setup)"
"$LOADTEST" --url "$ORIGIN" run --accounts "$WORK/accounts.json" \
  --clients "$CLIENTS" --duration "$DURATION" ${RUN_ARGS[@]+"${RUN_ARGS[@]}"}
CPU1=$(cpu_secs)
T1=$(date +%s)
sleep 1

echo "server: whole test (setup included) peak RSS $(peaks 1)"
echo "server: run only peak RSS $(peaks "$RUN_LINE"), CPU time during run $(awk -v a="$CPU0" -v b="$CPU1" 'BEGIN { printf "%.1f", b - a }') s" \
  "over $((T1 - T0)) s wall ($(awk -v a="$CPU0" -v b="$CPU1" -v w="$((T1 - T0))" 'BEGIN { printf "%.0f", (b - a) / (w > 0 ? w : 1) * 100 }')% of one core on average)"
ERRORS=$(grep -ciE ' (error|panicked)' "$WORK/server.log" || true)
echo "server log: $ERRORS error lines"
grep -iE ' (error|panicked)' "$WORK/server.log" | sort | uniq -c | sort -rn | head -5 || true
