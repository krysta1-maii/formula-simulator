# fs01-wasm

`fs01-wasm` 将 `crates/fs01-physics` 单源物理核同时暴露为原生可调用 Rust API 与 `wasm32-unknown-unknown` `wasm-bindgen` 模块。实时帧路径使用固定的 `144` 个核心 `f64` 与 `30` 个扩展 `f64`（合计 `174 × f64 = 1,392 B`），100 Hz 遥测样本采用向后兼容的 `84 × f64 = 672 B` 扁平布局；逐帧与周期批量数据均通过预分配 `Float64Array` 或 `FS01` / `FS02` 8 字节对齐二进制容器传输，不经过 JSON 或逐帧结构化克隆。

## 构建与验证

在仓库根目录执行：

```bash
bash crates/fs01-wasm/build.sh --native  # 仅运行原生 Rust 单元测试
bash crates/fs01-wasm/build.sh --check   # 原生测试 + wasm32 cargo check
bash crates/fs01-wasm/build.sh build     # wasm-release + 导出静态核验 + wasm-opt -Oz + bundler/nodejs 绑定 + Node 冒烟 + 512 KiB 体积守卫
```

- 也可直接通过根脚本运行：`npm run ci:wasm`（以及无头 Chrome 浏览器端验证 `npm run ci:wasm:browser`）。
- 脚本依次查找 `WASM_BINDGEN_BIN`、`PATH` 与 `target/wasm-tools/bin/wasm-bindgen`（版本锁定为与 `Cargo.lock` 一致的 `0.2.130`）；`wasm-opt` 依次查找 `WASM_OPT_BIN`、`PATH`、`node_modules/.bin/wasm-opt` 与 `pnpm exec wasm-opt`。缺少 `wasm32-unknown-unknown` target、Node.js、`wasm-bindgen`、`wasm-opt` 或 `gzip` 时脚本立即失败。
- 默认 bundler 包输出至 `crates/fs01-wasm/pkg`（可用 `FS01_WASM_OUT_DIR` / `FS01_WASM_BINDGEN_TARGET` 覆盖）；Node 冒烟绑定生成于 `target/fs01-wasm-node` 并自动执行 `node crates/fs01-wasm/smoke-node.cjs`。
- 构建末尾对 `fs01_wasm_bg.wasm` 执行确定性 `gzip -9 -cn` 体积检查并输出 `WASM_SIZE` JSON，超过桌面防呆上限 **`512 KiB`（`524,288 B`）** 时硬失败拦截。

## 导出接口概览（`src/bindings.rs`）

完整跨语言契约以 [`docs/plan/contracts.v5-nextgen.md`](../../docs/plan/contracts.v5-nextgen.md) 为准。

- **实时实例与帧导出**：
  - `init()` 返回协议版本 `5`；`create_instance(configJson, stepHz, seed)` 校验 `[0, 2^53 - 1]` 安全整数 seed 并返回句柄；`instance_info(handle)`、`static_features(handle)`、`configure(handle, patchJson, expectedGeoRev, expectedSetupRev)`、`set_input(handle, patchJson)`、`trim(handle)`、`reset(handle)`、`reset_dynamics(handle)`、`dispose(handle)`；
  - `step(handle, substeps)`、`plan_step(handle, frameDtSeconds)`、`export_frame(handle, core144, ext30)`、`core_frame_ptr(handle)`、`extension_frame_ptr(handle)`、`capture_snapshot(handle)`；
  - `pending_telemetry_sample_count(handle)`、`live_sample_count(handle)`、`drain_telemetry_samples(handle, out)`、`run_self_tests(handle, expectedJson)`、`run_self_tests_for_config(configJson, expectedJson)`。
- **双状态机周期求解与多预设对比（`FS02` / `FS01`）**：
  - 分片周期作业：`create_episode_job(requestJson)`、`step_episode_job(jobId, chunkSamples, outFrames, outTelemetry)`、`finish_episode_job(jobId)`（返回 `FS02` `EpisodeBundleV1` 二进制容器）、`cancel_episode_job(jobId)`；
  - 跨调校预设批量对比：`run_preset_comparison(requestJson)`（返回 `FS01` 二进制容器）。
- **回放编解码（`FS01RPL5 v1.0 / v1.1`）**：
  - 实时会话与文件编解码：`export_replay(handle, optionsJson)`、`open_replay(handle, requestJson)`、`open_replay_bytes(handle, bytes, requestJson)`、`seek_replay` / `step_forward` / `step_backward` / `close_replay`、`replay_sample_count`、`read_replay_series`；
  - 双状态机只读导入：`decode_replay_to_episode_bundle(bytes, episodeEpoch, fileName)` 将 `.fs01replay`（兼容解码 `formatMinor = 0 / 1`，支持最高 `6,001` 帧完整周期）一次性转为只读 `FS02` `EpisodeBundleV1`。
- **双参数调校扫掠（Setup Carpet Plot）**：
  - 在线/独立/离体网格扫掠：`run_sweep`、`run_sweep_cell`、`sweep_template`、`sweep_template_standalone`、`run_sweep_cell_standalone`、`sweep_template_detached`、`run_sweep_cell_detached`、`prepare_sweep_cell`、`prepare_sweep_cell_detached`、`prepare_sweep_grid_detached`、`run_sweep_cell_into`、`dispose_sweep_grid`、`register_sweep_result`、`sweep_apply`、`cancel(runId)`。
