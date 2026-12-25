#!/bin/bash
# Runs quire-server for local testing: the dev PostgreSQL (scripts/dev-postgres.sh, port 5433),
# database `quire_local`, data on the build volume, the built web app from `dist-web/`.
# First admin: `target/debug/quire-server create-admin --email … --name …` with the same env
# (QUIRE_DATABASE_URL below) prints a one-time registration link.
#
#   bash scripts/build-wasm.sh --release && npm run build:web   # web app with browser compiler
#   bash scripts/dev-server.sh                                    # http://127.0.0.1:39500
set -euo pipefail
cd "$(dirname "$0")/.."
DB=${QUIRE_DEV_DB:-quire_local}
DATA=${QUIRE_DEV_DATA:-/Volumes/Builds/quire/dev-data}
bash scripts/dev-postgres.sh start >/dev/null
psql -h 127.0.0.1 -p 5433 -U quire -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$DB'" | grep -q 1 \
  || createdb -h 127.0.0.1 -p 5433 -U quire "$DB"
mkdir -p "$DATA"
export QUIRE_DATABASE_URL="postgres://quire@127.0.0.1:5433/$DB"
export QUIRE_DATA_DIR="$DATA"
export QUIRE_WEB_DIR="$PWD/dist-web"
export QUIRE_PUBLIC_URL=${QUIRE_PUBLIC_URL:-http://127.0.0.1:39500}
cargo build -p quire-server
exec target/debug/quire-server serve --bind 127.0.0.1:39500
