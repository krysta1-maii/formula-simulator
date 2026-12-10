# fs01-wasm

`fs01-wasm` 将 `crates/fs01-physics` 单源物理核同时暴露为原生可调用 Rust API 与 `wasm32-unknown-unknown` `wasm-bindgen` 模块（协议版本 **`6`**，`FS02` `EpisodeBundleV2` 与 `FS01RPL6` `fs01.contracts.v0.11`）。渲染帧路径固定采用 `144` 个核心 `f64` 与 `30` 个扩展 `f64`（合计 `174 × f64 = 1,392 B`），100 Hz 遥测样本固定采用 `84 × f64 = 672 B` 扁平布局；分片周期流式切片与整批容器均通过预分配 `Float64Array` 或 `FS02` / `FS01` 8 字节对齐二进制容器传输，不经过逐帧 JSON 序列化。

## 构建与验证

在仓库根目录执行：

```bash
bash crates/fs01-wasm/build.sh --native  # 仅运行原生 Rust 单元测试
bash crates/fs01-wasm/build.sh --check   # 原生测试 + wasm32 cargo check
bash crates/fs01-wasm/build.sh build     # wasm-release + 17 项导出静态核验 + wasm-opt -Oz + bundler/nodejs 绑定 + Node 冒烟 + 512 KiB 体积守卫
```

- 也可直接通过根脚本运行：`npm run ci:wasm`（以及无头 Chrome 浏览器端验证 `npm run ci:wasm:browser`）。
- 脚本依次查找 `WASM_BINDGEN_BIN`、`PATH` 与 `target/wasm-tools/bin/wasm-bindgen`（版本锁定为与 `Cargo.lock` 一致的 `0.2.130`）；`wasm-opt` 依次查找 `WASM_OPT_BIN`、`PATH`、`node_modules/.bin/wasm-opt` 与 `pnpm exec wasm-opt`。缺少 `wasm32-unknown-unknown` target、Node.js、`wasm-bindgen`、`wasm-opt` 或 `gzip` 时脚本立即失败。
- 默认 bundler 包输出至 `crates/fs01-wasm/pkg`（可用 `FS01_WASM_OUT_DIR` / `FS01_WASM_BINDGEN_TARGET` 覆盖）；Node 冒烟绑定生成于 `target/fs01-wasm-node` 并自动执行 `node crates/fs01-wasm/smoke-node.cjs`（验证 `protocolVersion = 6`、可行域截面、`FS02 v2`、`FS01RPL6` 往返与畸形包拒绝、`30/30` 物理自检、`16` 格扫掠及 `FS01 v2` 多预设对比）。
- `crates/fs01-wasm/verify-exports.mjs` 在 `raw` 与 `bound` 两阶段静态硬核验全部 **17 个规范导出** 存在且 22 个已退役 `v0.10.x` 旧导出（`create_instance`、`step`、`open_replay`、`sweep_apply` 等）零残留。
- 构建末尾对 `fs01_wasm_bg.wasm` 执行确定性 `gzip -9 -cn` 体积检查并输出 `WASM_SIZE` JSON，超过桌面防呆上限 **`512 KiB`（`524,288 B`）** 时硬失败拦截（当前 `wasm-opt -Oz` 产物约 `486 KB` raw / `220 KB`（`~215 KiB`）`gzip -9`，占预算约 `42%`）。

## 导出接口概览（`src/bindings.rs`，共 17 项）

完整跨语言契约以 [`docs/plan/contracts.v5-nextgen.md`](../../docs/plan/contracts.v5-nextgen.md) 为准。

- **协议初始化、可行域截面与输入哈希（3 项）**：
  - `init()`：返回协议版本 **`6`**；
  - `evaluate_feasibility_and_slices(requestJson)`：执行 L3 原子约束超图校验与离散一维局部可行截面扫描，返回 `FeasibilityReportV1` JSON；
  - `compute_input_hash(inputJson, stepHz?, seed?)`：校验 `[0, 2^53 - 1]` 安全整数 `seed`，返回规范输入确定性 64 位小写 `SHA-256`。
- **分片周期求解与跨调校预设对比（5 项）**：
  - `create_episode_job(requestJson)`：按 `PhysicsInputV1` 与内生收敛时长 `T(u)` 创建可抢占周期求解作业并返回 `jobId`；
  - `step_episode_job(jobId, chunkSamples, outFrames?, outTelemetry?)`：按 `174 × f64` 渲染帧与 `84 × f64` 遥测步长步进输出增量切片（视图不足时返回非致命 `E_BAD_MESSAGE`）；
  - `finish_episode_job(jobId)`：收尾作业并返回 8 字节对齐 **`FS02` `EpisodeBundleV2`** 二进制容器（携带单源 `TrackGeometrySnapshot`、`terminationKind` 与 `settlingTimeS`）；
  - `cancel_episode_job(jobId)`：取消并释放周期作业句柄；
  - `run_preset_comparison(requestJson)`：执行跨调校预设批量对比并返回 **`FS01` v2**（`84 × f64` 步长）二进制容器。
- **回放编解码与内置物理自检（3 项）**：
  - `export_episode_replay(requestJson)`：导出未压缩 **`FS01RPL6`**（`formatMajor = 2`、`formatMinor = 0`、`fs01.contracts.v0.11`）二进制容器，由宿主按需封装外层 RFC 1952 `gzip`；
  - `decode_replay_to_episode_bundle(bytes, episodeEpoch, fileName?)`：将 `FS01RPL6`（支持最高 `6,001` 帧完整周期）一次性解码校验为只读 **`FS02` `EpisodeBundleV2`**，校验边界与有限性并在畸形 `meta_len` / 截断 / `NaN`/`Inf` 载荷时返回非致命 `E_REPLAY_INCOMPATIBLE`（零 WASM Trap）；
  - `run_self_tests(inputJson, stepHz?, seed?)`：执行全部 **30 项** 内置静态与动态物理自检并返回 `SelfTestReport` JSON。
- **双参数调校扫掠（Setup Carpet Plot，6 项）**：
  - `run_sweep(requestJson)`：同步执行完整双参数调校网格扫掠；
  - `sweep_template(requestJson, inputHash?)`：生成空扫掠结果模板与权威 `inputHash`；
  - `prepare_sweep_grid(requestJson, inputHash?)`：为浏览器 Worker Pool 预编译共享扫掠网格并返回句柄；
  - `run_sweep_cell_into(gridHandle, cellIndex, out)`：求解单格并将状态/指标直接写入预分配 `Float64Array`（最多 16 个 `f64`）；
  - `dispose_sweep_grid(gridHandle)`：释放已预编译网格句柄；
  - `cancel_sweep(runId)`：按 `runId` 注册协作取消标记。
