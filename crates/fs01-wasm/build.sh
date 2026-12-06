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
  elif git_common="$(git -C "${repo_root}" rev-parse --git-common-dir 2>/dev/null)" && \
       common_root="$(cd "${git_common}/.." 2>/dev/null && pwd)" && \
       [[ -x "${common_root}/target/wasm-tools/bin/wasm-bindgen" ]]; then
    printf '%s\n' "${common_root}/target/wasm-tools/bin/wasm-bindgen"
  else
    return 127
  fi
}

run_wasm_opt() {
  if [[ -n "${WASM_OPT_BIN:-}" && -x "${WASM_OPT_BIN}" ]]; then
    "${WASM_OPT_BIN}" "$@"
  elif command -v wasm-opt >/dev/null 2>&1; then
    wasm-opt "$@"
  elif [[ -x "${repo_root}/node_modules/.bin/wasm-opt" ]]; then
    "${repo_root}/node_modules/.bin/wasm-opt" "$@"
  elif command -v pnpm >/dev/null 2>&1 && pnpm exec wasm-opt --version >/dev/null 2>&1; then
    pnpm exec wasm-opt "$@"
  else
    return 127
  fi
}

build_wasm_rustflags() {
  local cargo_home="${CARGO_HOME:-${HOME}/.cargo}"
  local registry_src="${cargo_home}/registry/src"
  local flags="-C target-feature=+simd128 -C passes=mergefunc"
  case "$(uname -s 2>/dev/null || true)" in
    MINGW*|MSYS*|CYGWIN*)
      if command -v cygpath >/dev/null 2>&1; then
        local win_src mix_src
        win_src="$(cygpath -w "${registry_src}")\\"
        mix_src="$(cygpath -m "${registry_src}")/"
        flags+=" --remap-path-prefix=${win_src}=/ --remap-path-prefix=${mix_src}=/"
      else
        local norm_src="${registry_src//\\//}"
        flags+=" --remap-path-prefix=${norm_src%/}/=/"
      fi
      ;;
    *)
      flags+=" --remap-path-prefix=${registry_src%/}/=/"
      ;;
  esac
  flags+=" --remap-path-prefix=/rustc/=/"
  printf '%s\n' "${flags}"
}

case "${mode}" in
  --native)
    cargo test -p fs01-wasm --locked
    ;;
  --check)
    cargo test -p fs01-wasm --locked
    if ! rustup target list --installed | grep -qx 'wasm32-unknown-unknown'; then
      printf '%s\n' '缺少 wasm32-unknown-unknown target；请运行：rustup target add wasm32-unknown-unknown' >&2
      exit 2
    fi
    wasm_rustflags="$(build_wasm_rustflags)"
    CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="${wasm_rustflags}" \
      cargo check -p fs01-wasm --target wasm32-unknown-unknown --locked
    ;;
  build|--build)
    cargo test -p fs01-wasm --locked
    if ! rustup target list --installed | grep -qx 'wasm32-unknown-unknown'; then
      printf '%s\n' '缺少 wasm32-unknown-unknown target；请运行：rustup target add wasm32-unknown-unknown' >&2
      exit 2
    fi
    wasm_rustflags="$(build_wasm_rustflags)"
    CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS="${wasm_rustflags}" \
      cargo build --manifest-path "${repo_root}/Cargo.toml" -p fs01-wasm --target wasm32-unknown-unknown --profile wasm-release --locked
    target_dir="${CARGO_TARGET_DIR:-${repo_root}/target}"
    target_dir="${target_dir//\\//}"
    if [[ "${target_dir}" != /* && ! "${target_dir}" =~ ^[A-Za-z]:/ ]]; then
      target_dir="${repo_root}/${target_dir}"
    fi
    wasm="${target_dir}/wasm32-unknown-unknown/wasm-release/fs01_wasm.wasm"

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

    if ! run_wasm_opt --version >/dev/null 2>&1; then
      printf '%s\n' '错误：缺少 wasm-opt；默认和 CI 构建必须执行 wasm-opt -Oz。' >&2
      exit 2
    fi

    wasm_opt_flags=(
      -Oz
      --converge
      --enable-simd
      --enable-bulk-memory
      --enable-sign-ext
      --enable-mutable-globals
      --enable-nontrapping-float-to-int
      --enable-reference-types
      --enable-multivalue
      --strip-producers
      --strip-target-features
      --strip-debug
    )

    out_dir="${FS01_WASM_OUT_DIR:-${crate_dir}/pkg}"
    bindgen_target="${FS01_WASM_BINDGEN_TARGET:-bundler}"
    "${wasm_bindgen}" --target "${bindgen_target}" --out-name fs01_wasm --out-dir "${out_dir}" "${wasm}"
    run_wasm_opt "${wasm_opt_flags[@]}" "${out_dir}/fs01_wasm_bg.wasm" -o "${out_dir}/fs01_wasm_bg.wasm.opt"
    mv "${out_dir}/fs01_wasm_bg.wasm.opt" "${out_dir}/fs01_wasm_bg.wasm"
    node "${crate_dir}/verify-exports.mjs" "${out_dir}/fs01_wasm_bg.wasm" bound

    smoke_dir="${target_dir}/fs01-wasm-node"
    "${wasm_bindgen}" --target nodejs --out-name fs01_wasm --out-dir "${smoke_dir}" "${wasm}"
    run_wasm_opt "${wasm_opt_flags[@]}" "${smoke_dir}/fs01_wasm_bg.wasm" -o "${smoke_dir}/fs01_wasm_bg.wasm.opt"
    mv "${smoke_dir}/fs01_wasm_bg.wasm.opt" "${smoke_dir}/fs01_wasm_bg.wasm"
    printf '{"type":"commonjs"}\n' > "${smoke_dir}/package.json"
    node "${crate_dir}/smoke-node.cjs" "${smoke_dir}"

    if ! command -v gzip >/dev/null 2>&1; then
      printf '%s\n' '错误：缺少 gzip，无法执行体积门禁。' >&2
      exit 2
    fi
    raw_bytes="$(wc -c < "${out_dir}/fs01_wasm_bg.wasm")"
    gzip_bytes="$(gzip -9 -cn < "${out_dir}/fs01_wasm_bg.wasm" | wc -c)"
    # v0.9.0 M0.1: relaxed desktop workstation WASM gzip budget from 148 KiB (151552 B) to 512 KiB (524288 B).
    wasm_gzip_limit_bytes=524288
    if (( gzip_bytes <= wasm_gzip_limit_bytes )); then
      printf 'WASM_SIZE {"targetMet":true,"rawBytes":%s,"gzipBytes":%s,"limitBytes":%s}\n' \
        "${raw_bytes}" "${gzip_bytes}" "${wasm_gzip_limit_bytes}"
    else
      printf 'WASM_SIZE {"targetMet":false,"rawBytes":%s,"gzipBytes":%s,"limitBytes":%s}\n' \
        "${raw_bytes}" "${gzip_bytes}" "${wasm_gzip_limit_bytes}"
      printf '%s\n' '错误：WASM gzip 超过 512 KiB（524288 B）；构建已严格拦截。' >&2
      exit 1
    fi
    printf 'WASM 包已生成：%s\n' "${out_dir}"
    ;;
  *)
    printf '用法：%s [--native|--check|build]\n' "$0" >&2
    exit 64
    ;;
esac
