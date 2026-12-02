#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../../.." && pwd)"
TARGET_DIR="$REPO_ROOT/target/wasm-zlib"
OUT_WASM="$SCRIPT_DIR/fs01-zlib.wasm"

export RUSTFLAGS="--remap-path-prefix=$REPO_ROOT=/fs01 --remap-path-prefix=$HOME=/home"

cargo build \
  --manifest-path "$SCRIPT_DIR/Cargo.toml" \
  --target wasm32-unknown-unknown \
  --target-dir "$TARGET_DIR" \
  --release \
  --offline \
  --locked

RAW_WASM="$TARGET_DIR/wasm32-unknown-unknown/release/fs01_zlib_wasm.wasm"
WASM_OPT="$REPO_ROOT/node_modules/.bin/wasm-opt"
if [ ! -x "$WASM_OPT" ]; then
  echo "error: required wasm-opt binary not found or not executable at $WASM_OPT (run pnpm install)" >&2
  exit 1
fi
"$WASM_OPT" -Oz --enable-bulk-memory --enable-sign-ext --enable-nontrapping-float-to-int --enable-mutable-globals --strip-debug --strip-producers "$RAW_WASM" -o "$OUT_WASM"

ls -lh "$OUT_WASM"
sha256sum "$OUT_WASM"
