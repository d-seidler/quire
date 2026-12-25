#!/usr/bin/env bash
# Local PostgreSQL for quire-server development and tests (macOS, Homebrew postgresql@17).
# Data lives on the build volume; nothing is registered as a login service.
#   scripts/dev-postgres.sh start|stop|status|url
# Test URL: postgres://quire@127.0.0.1:5433/quire_dev (tests create their own databases).
set -euo pipefail
export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
PG=${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
DATA=${QUIRE_PG_DATA:-/Volumes/Builds/quire/postgres}
PORT=${QUIRE_PG_PORT:-5433}
case "${1:-status}" in
  start)
    if [[ ! -d "$DATA" ]]; then
      "$PG/initdb" -D "$DATA" -U quire --auth=trust -E UTF8 --locale=en_US.UTF-8 >/dev/null
    fi
    "$PG/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp" -l "$DATA.log" -w status >/dev/null 2>&1 ||
      "$PG/pg_ctl" -D "$DATA" -o "-p $PORT -k /tmp" -l "$DATA.log" -w start >/dev/null
    "$PG/psql" -h 127.0.0.1 -p "$PORT" -U quire -d postgres -tAc "select 1 from pg_database where datname='quire_dev'" | grep -q 1 ||
      "$PG/createdb" -h 127.0.0.1 -p "$PORT" -U quire quire_dev
    echo "postgres://quire@127.0.0.1:$PORT/quire_dev" ;;
  stop) "$PG/pg_ctl" -D "$DATA" -w stop ;;
  status) "$PG/pg_ctl" -D "$DATA" status ;;
  url) echo "postgres://quire@127.0.0.1:$PORT/quire_dev" ;;
  *) echo "usage: $0 start|stop|status|url" >&2; exit 2 ;;
esac
