#!/usr/bin/env bash
set -euo pipefail

crate_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${crate_dir}/../.." && pwd)"
mode="${1:-build}"

find_wasm_bindgen() {
  if [[ -n "${WASM_BINDGEN_BIN:-}" && -x "${WASM_BINDGEN_BIN}" ]]; then
    printf '%s\n' "${WASM_BINDGEN_BIN}"
  elif [[ -x "${repo_root}/target/wasm-tools/bin/wasm-bindgen" ]]; then
    printf '%s\n' "${repo_root}/target/wasm-tools/bin/wasm-bindgen"
  elif git_common="$(git -C "${repo_root}" rev-parse --git-common-dir 2>/dev/null)" && \
       common_root="$(cd "${git_common}/.." 2>/dev/null && pwd)" && \
       [[ -x "${common_root}/target/wasm-tools/bin/wasm-bindgen" ]]; then
    printf '%s\n' "${common_root}/target/wasm-tools/bin/wasm-bindgen"
  elif command -v wasm-bindgen >/dev/null 2>&1; then
    command -v wasm-bindgen
  else
    return 127
  fi
}

locked_wasm_bindgen_version() {
  awk '
    /^\[\[package\]\]$/ { in_pkg = 1; matched = 0; next }
    in_pkg && /^name = "wasm-bindgen"$/ { matched = 1; next }
    matched && /^version = "/ {
      sub(/^version = "/, "")
      sub(/"$/, "")
      print
      exit
    }
  ' "${repo_root}/Cargo.lock" | tr -d '\r'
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

append_remap_prefix() {
  local current="$1"
  local prefix="$2"
  local target="$3"
  if [[ -z "${prefix}" ]]; then
    printf '%s\n' "${current}"
    return
  fi
  case "$(uname -s 2>/dev/null || true)" in
    MINGW*|MSYS*|CYGWIN*)
      if command -v cygpath >/dev/null 2>&1; then
        local win_p mix_p
        win_p="$(cygpath -w "${prefix}")\\"
        mix_p="$(cygpath -m "${prefix}")/"
        current+=" --remap-path-prefix=${win_p}=${target} --remap-path-prefix=${mix_p}=${target}"
      else
        local norm_p="${prefix//\\//}"
        current+=" --remap-path-prefix=${norm_p%/}/=${target}"
      fi
      ;;
    *)
      current+=" --remap-path-prefix=${prefix%/}/=${target}"
      ;;
  esac
  printf '%s\n' "${current}"
}

build_wasm_rustflags() {
  local cargo_home="${CARGO_HOME:-${HOME}/.cargo}"
  local rustup_home="${RUSTUP_HOME:-${HOME}/.rustup}"
  local registry_src="${cargo_home}/registry/src"
  local sysroot=""
  if command -v rustc >/dev/null 2>&1; then
    sysroot="$(rustc --print sysroot 2>/dev/null | tr -d '\r' || true)"
  fi
  local flags="-C target-feature=+simd128 -C passes=mergefunc"
  if [[ -n "${HOME:-}" ]]; then
    flags="$(append_remap_prefix "${flags}" "${HOME}" "/")"
  fi
  flags="$(append_remap_prefix "${flags}" "${repo_root}" "/")"
  flags="$(append_remap_prefix "${flags}" "${rustup_home}" "/")"
  if [[ -n "${sysroot}" ]]; then
    flags="$(append_remap_prefix "${flags}" "${sysroot}" "/")"
    flags="$(append_remap_prefix "${flags}" "${sysroot}/lib/rustlib/src/rust" "/")"
  fi
  flags="$(append_remap_prefix "${flags}" "${cargo_home}" "/")"
  flags="$(append_remap_prefix "${flags}" "${registry_src}" "/")"
  flags+=" --remap-path-prefix=/rustc/=/"
  printf '%s\n' "${flags}"
}

normalize_path() {
  local raw="$1"
  case "$(uname -s 2>/dev/null || true)" in
    MINGW*|MSYS*|CYGWIN*)
      if command -v cygpath >/dev/null 2>&1; then
        raw="$(cygpath -m "${raw}")"
      fi
      ;;
  esac
  node --input-type=module -e 'import fs from "node:fs"; import path from "node:path"; let cur = path.resolve(process.argv[1]); const tail = []; while (!fs.existsSync(cur)) { const parent = path.dirname(cur); if (parent === cur) break; tail.unshift(path.basename(cur)); cur = parent; } try { cur = fs.realpathSync(cur); } catch {} const full = tail.length ? path.join(cur, ...tail) : cur; const slash = full.replace(/\\/g, "/").replace(/\/+$/, "") || "/"; process.stdout.write(process.platform === "win32" ? slash.toLowerCase() : slash);' -- "${raw}"
}

list_child_pids() {
  local parent_pid="$1"
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -P "${parent_pid}" 2>/dev/null || true
  elif command -v ps >/dev/null 2>&1; then
    ps -eo pid=,ppid= 2>/dev/null | awk -v ppid="${parent_pid}" '$2 == ppid { print $1 }' || true
  fi
}

terminate_pid_tree() {
  local pid="$1"
  local sig="${2:-TERM}"
  local children child
  children="$(list_child_pids "${pid}")"
  for child in ${children}; do
    terminate_pid_tree "${child}" "${sig}"
  done
  kill "-${sig}" "${pid}" 2>/dev/null || true
}

cleanup_subshell_child() {
  if [[ -n "${active_child_pid:-}" ]]; then
    terminate_pid_tree "${active_child_pid}" TERM
    wait "${active_child_pid}" 2>/dev/null || true
    active_child_pid=""
  fi
}

run_tracked_cmd() {
  "$@" &
  active_child_pid=$!
  local rc=0
  wait "${active_child_pid}" || rc=$?
  active_child_pid=""
  return "${rc}"
}

pid_bundler=""
pid_node=""
cleanup_done=0

cleanup_bg_jobs() {
  if (( cleanup_done )); then
    return 0
  fi
  cleanup_done=1
  local pid
  for pid in "${pid_bundler}" "${pid_node}"; do
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      terminate_pid_tree "${pid}" TERM
    fi
  done
  for pid in "${pid_bundler}" "${pid_node}"; do
    if [[ -n "${pid}" ]]; then
      wait "${pid}" 2>/dev/null || true
    fi
  done
  pid_bundler=""
  pid_node=""
}

on_signal() {
  local sig="$1"
  cleanup_bg_jobs
  trap - EXIT INT TERM
  case "${sig}" in
    INT) exit 130 ;;
    TERM) exit 143 ;;
    *) exit 1 ;;
  esac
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

    expected_wbg_version="$(locked_wasm_bindgen_version)"
    if [[ -z "${expected_wbg_version}" ]]; then
      printf '%s\n' '错误：无法从 Cargo.lock 解析 wasm-bindgen 锁定版本。' >&2
      exit 2
    fi

    if ! wasm_bindgen="$(find_wasm_bindgen)"; then
      printf '%s\n' \
        '缺少 wasm-bindgen CLI，原始 .wasm 已构建但 JS 包未生成。' \
        "请安装与 Cargo.lock 相同版本的 wasm-bindgen-cli（当前锁定 ${expected_wbg_version}）：" \
        "cargo install wasm-bindgen-cli --version ${expected_wbg_version} --locked --root target/wasm-tools" >&2
      exit 2
    fi

    actual_wbg_version="$("${wasm_bindgen}" --version | awk '{ print $2 }' | tr -d '\r')"
    if [[ "${actual_wbg_version}" != "${expected_wbg_version}" ]]; then
      printf '错误：wasm-bindgen CLI 版本不匹配（检测到 %s，Cargo.lock 锁定 %s）。\n' \
        "${actual_wbg_version:-unknown}" "${expected_wbg_version}" >&2
      printf '请安装匹配版本：cargo install wasm-bindgen-cli --version %s --locked --root target/wasm-tools\n' \
        "${expected_wbg_version}" >&2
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
    smoke_dir="${target_dir}/fs01-wasm-node"

    norm_out_dir="$(normalize_path "${out_dir}")"
    norm_smoke_dir="$(normalize_path "${smoke_dir}")"
    if [[ "${norm_out_dir}" == "${norm_smoke_dir}" || "${norm_out_dir}" == "${norm_smoke_dir}/"* || ( "${out_dir}" == "${crate_dir}/pkg" && "${norm_smoke_dir}" == "${norm_out_dir}/"* ) ]]; then
      printf '错误：FS01_WASM_OUT_DIR（%s）不能与 Node 冒烟输出目录（%s）重合。\n' "${out_dir}" "${smoke_dir}" >&2
      exit 2
    fi

    if [[ "${out_dir}" == "${crate_dir}/pkg" ]]; then
      rm -rf "${out_dir}"
    fi
    rm -rf "${smoke_dir}"

    trap cleanup_bg_jobs EXIT
    trap 'on_signal INT' INT
    trap 'on_signal TERM' TERM

    (
      trap - EXIT
      active_child_pid=""
      trap 'cleanup_subshell_child; exit 143' TERM
      trap 'cleanup_subshell_child; exit 130' INT
      run_tracked_cmd "${wasm_bindgen}" --target "${bindgen_target}" --out-name fs01_wasm --out-dir "${out_dir}" "${wasm}"
      run_tracked_cmd run_wasm_opt "${wasm_opt_flags[@]}" "${out_dir}/fs01_wasm_bg.wasm" -o "${out_dir}/fs01_wasm_bg.wasm.opt"
      mv "${out_dir}/fs01_wasm_bg.wasm.opt" "${out_dir}/fs01_wasm_bg.wasm"
      run_tracked_cmd node "${crate_dir}/verify-exports.mjs" "${out_dir}/fs01_wasm_bg.wasm" bound
    ) &
    pid_bundler=$!

    (
      trap - EXIT
      active_child_pid=""
      trap 'cleanup_subshell_child; exit 143' TERM
      trap 'cleanup_subshell_child; exit 130' INT
      run_tracked_cmd "${wasm_bindgen}" --target nodejs --out-name fs01_wasm --out-dir "${smoke_dir}" "${wasm}"
      run_tracked_cmd run_wasm_opt "${wasm_opt_flags[@]}" "${smoke_dir}/fs01_wasm_bg.wasm" -o "${smoke_dir}/fs01_wasm_bg.wasm.opt"
      mv "${smoke_dir}/fs01_wasm_bg.wasm.opt" "${smoke_dir}/fs01_wasm_bg.wasm"
      printf '{"type":"commonjs"}\n' > "${smoke_dir}/package.json"
    ) &
    pid_node=$!

    rc_bundler=0
    rc_node=0
    wait "${pid_bundler}" || rc_bundler=$?
    pid_bundler=""
    wait "${pid_node}" || rc_node=$?
    pid_node=""

    if (( rc_bundler != 0 )); then
      exit "${rc_bundler}"
    fi
    if (( rc_node != 0 )); then
      exit "${rc_node}"
    fi

    node "${crate_dir}/smoke-node.cjs" "${smoke_dir}"

    if ! command -v gzip >/dev/null 2>&1; then
      printf '%s\n' '错误：缺少 gzip，无法执行体积门禁。' >&2
      exit 2
    fi
    raw_bytes="$(wc -c < "${out_dir}/fs01_wasm_bg.wasm")"
    gzip_bytes="$(gzip -9 -cn < "${out_dir}/fs01_wasm_bg.wasm" | wc -c)"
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
