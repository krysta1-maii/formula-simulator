#!/usr/bin/env bash
set -euo pipefail

crate_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${crate_dir}/../.." && pwd)"
mode="${1:-build}"

find_wasm_bindgen() {
  if [[ -n "${WASM_BINDGEN_BIN:-}" && -x "${WASM_BINDGEN_BIN}" ]]; then
    printf '%s\n' "${WASM_BINDGEN_BIN}"
  elif command -v wasm-bindgen >/dev/null 2>&1; then
    command -v wasm-bindgen
  elif [[ -x "${repo_root}/target/wasm-tools/bin/wasm-bindgen" ]]; then
    printf '%s\n' "${repo_root}/target/wasm-tools/bin/wasm-bindgen"
  else
    return 127
  fi
}

run_wasm_opt() {
  if [[ -n "${WASM_OPT_BIN:-}" && -x "${WASM_OPT_BIN}" ]]; then
    "${WASM_OPT_BIN}" "$@"
  elif command -v wasm-opt >/dev/null 2>&1; then
    wasm-opt "$@"
  elif command -v pnpm >/dev/null 2>&1 && pnpm exec wasm-opt --version >/dev/null 2>&1; then
    pnpm exec wasm-opt "$@"
  else
    return 127
  fi
}

case "${mode}" in
  --native)
    cargo test -p fs01-wasm
    ;;
  --check)
    cargo test -p fs01-wasm
    if ! rustup target list --installed | grep -qx 'wasm32-unknown-unknown'; then
      printf '%s\n' '缺少 wasm32-unknown-unknown target；请运行：rustup target add wasm32-unknown-unknown' >&2
      exit 2
    fi
    cargo check -p fs01-wasm --target wasm32-unknown-unknown
    ;;
  build|--build)
    cargo test -p fs01-wasm
    if ! rustup target list --installed | grep -qx 'wasm32-unknown-unknown'; then
      printf '%s\n' '缺少 wasm32-unknown-unknown target；请运行：rustup target add wasm32-unknown-unknown' >&2
      exit 2
    fi
    cargo build --release -p fs01-wasm --target wasm32-unknown-unknown
    target_dir="${CARGO_TARGET_DIR:-${repo_root}/target}"
    if [[ "${target_dir}" != /* ]]; then
      target_dir="${repo_root}/${target_dir}"
    fi
    wasm="${target_dir}/wasm32-unknown-unknown/release/fs01_wasm.wasm"

    if ! command -v node >/dev/null 2>&1; then
      printf '%s\n' '缺少 Node.js，无法执行 WASM export 静态核验。' >&2
      exit 2
    fi
    node "${crate_dir}/verify-exports.mjs" "${wasm}" raw

    if ! wasm_bindgen="$(find_wasm_bindgen)"; then
      printf '%s\n' \
        '缺少 wasm-bindgen CLI，原始 .wasm 已构建但 JS 包未生成。' \
        '请安装与 Cargo.lock 相同版本的 wasm-bindgen-cli（当前锁定 0.2.130）：' \
        'cargo install wasm-bindgen-cli --version 0.2.130 --locked' >&2
      exit 2
    fi

    optimized="${wasm}"
    if run_wasm_opt --version >/dev/null 2>&1; then
      optimized="${target_dir}/wasm32-unknown-unknown/release/fs01_wasm_opt.wasm"
      run_wasm_opt -O3 --enable-simd "${wasm}" -o "${optimized}"
    else
      printf '%s\n' '错误：缺少 wasm-opt；默认和 CI 构建必须执行 wasm-opt -O3。' >&2
      exit 2
    fi

    out_dir="${FS01_WASM_OUT_DIR:-${crate_dir}/pkg}"
    bindgen_target="${FS01_WASM_BINDGEN_TARGET:-bundler}"
    "${wasm_bindgen}" --target "${bindgen_target}" --out-name fs01_wasm --out-dir "${out_dir}" "${optimized}"
    node "${crate_dir}/verify-exports.mjs" "${out_dir}/fs01_wasm_bg.wasm" bound

    smoke_dir="${target_dir}/fs01-wasm-node"
    "${wasm_bindgen}" --target nodejs --out-name fs01_wasm --out-dir "${smoke_dir}" "${optimized}"
    printf '{"type":"commonjs"}\n' > "${smoke_dir}/package.json"
    node "${crate_dir}/smoke-node.cjs" "${smoke_dir}"

    if ! command -v gzip >/dev/null 2>&1; then
      printf '%s\n' '错误：缺少 gzip，无法执行体积门禁。' >&2
      exit 2
    fi
    raw_bytes="$(wc -c < "${out_dir}/fs01_wasm_bg.wasm")"
    gzip_bytes="$(gzip -c "${out_dir}/fs01_wasm_bg.wasm" | wc -c)"
    if (( gzip_bytes <= 122880 )); then
      printf 'WASM_SIZE {"targetMet":true,"rawBytes":%s,"gzipBytes":%s,"limitBytes":122880}\n' \
        "${raw_bytes}" "${gzip_bytes}"
    else
      printf 'WASM_SIZE {"targetMet":false,"rawBytes":%s,"gzipBytes":%s,"limitBytes":122880}\n' \
        "${raw_bytes}" "${gzip_bytes}"
      ci_strict=0
      if [[ -n "${CI:-}" && "${CI}" != 0 && "${CI}" != false ]]; then
        ci_strict=1
      fi
      if [[ "${FS01_WASM_ALLOW_OVER_BUDGET:-0}" != 1 || "${ci_strict}" == 1 ]]; then
        printf '%s\n' '错误：WASM gzip 超过 120 KiB；默认和 CI 构建失败。' >&2
        exit 1
      fi
      printf '%s\n' 'DIAGNOSTIC ONLY：FS01_WASM_ALLOW_OVER_BUDGET=1，targetMet=false，不得作为合入门禁通过。' >&2
    fi
    printf 'WASM 包已生成：%s\n' "${out_dir}"
    ;;
  *)
    printf '用法：%s [--native|--check|build]\n' "$0" >&2
    exit 64
    ;;
esac
