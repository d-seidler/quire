#!/usr/bin/env bash
# Builds crates/quire-wasm for the browser into frontend/web/src/compile/pkg/ (web target) and
# for Node tests into target/wasm-node/ (nodejs target). Needs: rustup target wasm32-unknown-unknown,
# wasm-bindgen-cli with the same version as the wasm-bindgen crate (Cargo.lock).
# Usage: scripts/build-wasm.sh [--release]
set -euo pipefail
cd "$(dirname "$0")/.."
profile=debug; flag=()
if [[ "${1:-}" == "--release" ]]; then
    profile=release
    flag=(--release)
    export CARGO_PROFILE_RELEASE_LTO=fat
    export CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
    export CARGO_PROFILE_RELEASE_STRIP=debuginfo
fi
cargo build -p quire-wasm --lib --target wasm32-unknown-unknown ${flag[@]+"${flag[@]}"}
wasm=target/wasm32-unknown-unknown/$profile/quire_wasm.wasm
wasm-bindgen --target web --out-dir frontend/web/src/compile/pkg "$wasm"
wasm-bindgen --target nodejs --out-dir target/wasm-node "$wasm"
# The repo is "type": "module"; the nodejs target is CommonJS.
echo '{"type": "commonjs"}' > target/wasm-node/package.json
