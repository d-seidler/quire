#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bash scripts/build-wasm.sh --release
npm run build:web

brotli=$(command -v brotli || echo /opt/homebrew/bin/brotli)
while IFS= read -r -d '' asset; do
    "$brotli" -q 11 -f -o "$asset.br" "$asset"
    gzip -9 -k -f "$asset"
done < <(find dist-web -type f -size +1024c ! -name '*.br' ! -name '*.gz' -print0)
