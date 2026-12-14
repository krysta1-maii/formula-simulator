#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NODE_BIN="${FFP_NODE_BIN:-/mnt/c/Program Files/nodejs/node.exe}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node.exe 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "找不到 Windows 版 Node.js（默认查找 /mnt/c/Program Files/nodejs/node.exe）。" >&2
  exit 1
fi
cd "$ROOT"
exec "$NODE_BIN" "tools/first-frame-probe/probe.mjs" "$@"
