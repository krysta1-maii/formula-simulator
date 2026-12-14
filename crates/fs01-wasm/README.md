# fs01-wasm

`fs01-wasm`（`v0.14.1`）将 `crates/fs01-physics` 单源物理核同时暴露为原生可调用 Rust API 与 `wasm32-unknown-unknown` `wasm-bindgen` 模块（协议版本 **`6`**，`FS02` v3（`EPISODE_BUNDLE_VERSION = 3`）与 `FS01RPL6` `3.0`（`FS01_REPLAY_FORMAT_MAJOR = 3`、`FS01_REPLAY_FORMAT_MINOR = 0`、`fs01.contracts.v0.14`；旧版 `2.0 / 84-stride` 回放与 `FS02` v2 统一返回 `E_PROTOCOL_VERSION`））。渲染帧路径固定采用 `144` 个核心 `f64` 与 `30` 个扩展 `f64`（合计 `174 × f64 = 1,392 B`），100 Hz 遥测样本固定采用 `87 × f64 = 696 B` 扁平布局；分片周期流式切片与整批容器均通过预分配 `Float64Array` 或 `FS02` / `FS01` 8 字节对齐二进制容器传输，不经过逐帧 JSON 序列化。

## 构建与验证

在仓库根目录执行：

```bash
bash crates/fs01-wasm/build.sh --native  # 仅运行原生 Rust 单元测试
bash crates/fs01-wasm/build.sh --check   # 原生测试 + wasm32 cargo check
bash crates/fs01-wasm/build.sh build     # wasm-release + 12 项导出静态核验 + wasm-opt -Oz + bundler/nodejs 绑定 + Node 冒烟 + 512 KiB 体积守卫
```

- 也可直接通过根脚本运行：`npm run ci:wasm`（以及无头 Chrome 浏览器端验证 `npm run ci:wasm:browser`）。
- 脚本依次查找 `WASM_BINDGEN_BIN`、`PATH` 与 `target/wasm-tools/bin/wasm-bindgen`（版本锁定为与 `Cargo.lock` 一致的 `0.2.130`）；`wasm-opt` 依次查找 `WASM_OPT_BIN`、`PATH`、`node_modules/.bin/wasm-opt` 与 `pnpm exec wasm-opt`。缺少 `wasm32-unknown-unknown` target、Node.js、`wasm-bindgen`、`wasm-opt` 或 `gzip` 时脚本立即失败。
- 默认 bundler 包输出至 `crates/fs01-wasm/pkg`（可用 `FS01_WASM_OUT_DIR` / `FS01_WASM_BINDGEN_TARGET` 覆盖）；Node 冒烟绑定生成于 `target/fs01-wasm-node` 并自动执行 `node crates/fs01-wasm/smoke-node.cjs`（验证 `protocolVersion = 6`、可行域截面、`FS02 v3`、`FS01RPL6 3.0` 往返与旧版 `2.0 / 84-stride` `E_PROTOCOL_VERSION` 及畸形包拒绝、`31/31` 物理自检及 L3 黄金 **14 组**规范 `FS02`（含 `c13`/`c14` 闭环场景）与闭环 `FS01RPL6` 逐字节 `SHA-256` 对拍）。
- `crates/fs01-wasm/verify-exports.mjs` 在 `raw` 与 `bound` 两阶段静态硬核验全部 **12 个精简微核/离线测试规范导出** 存在且 29 个已退役导出（22 项 `v0.10.x` 历史接口、6 项 WASM 扫参接口 `run_sweep` / `sweep_template` / `prepare_sweep_grid` / `run_sweep_cell_into` / `dispose_sweep_grid` / `cancel_sweep` 以及已清退的 `run_preset_comparison`）零残留。
- 构建末尾对 `fs01_wasm_bg.wasm` 执行确定性 `gzip -9 -cn` 体积检查并输出 `WASM_SIZE` JSON，超过桌面防呆上限 **`512 KiB`（`524,288 B`）** 时硬失败拦截（当前 `v0.14.1` `wasm-opt -Oz` 产物约 `513 KB`（`513,075 B`）raw / `226 KB`（`226,090 B` / `~220.8 KiB`）`gzip -9 -cn`，占预算约 `43.1%`）。

## 导出接口概览（`src/bindings.rs`，共 12 项）

完整跨语言契约以 [`docs/plan/contracts.v5-nextgen.md`](../../docs/plan/contracts.v5-nextgen.md) 为准。

- **协议初始化、可行域截面、激励预映射与输入哈希（5 项）**：
  - `init()`：返回协议版本 **`6`**；
  - `evaluate_feasibility_and_slices(requestJson)`：执行完整静态与动态配平约束超图校验及离散一维局部可行截面扫描，返回 `FeasibilityReportV1` JSON；
  - `evaluate_plant_feasibility(requestJson)`：执行与行驶边界无关的纯硬件构型不变量 $\mathcal{I}_{\text{plant}}(\theta)$ 校验与离散硬件可行截面扫描，返回 `FeasibilityReportV1` JSON；
  - `evaluate_excitation_preview(requestJson)`：复用单源 Rust 激励预映射器计算时间域/距离域有效激励时长、自动收敛尾窗、末速及采样点，返回 `ExcitationPreviewResult` JSON；
  - `compute_input_hash(inputJson, stepHz?, seed?)`：校验 `[0, 2^53 - 1]` 安全整数 `seed`，返回规范输入确定性 64 位小写 `SHA-256`。
- **分片周期求解（4 项）**：
  - `create_episode_job(requestJson)`：按 `PhysicsInputV1` 与内生收敛时长 `T(u)` 创建可抢占多轨周期求解作业并返回 `jobId`；
  - `step_episode_job(jobId, chunkSamples, outFrames?, outTelemetry?)`：按 `174 × f64` 渲染帧与 `87 × f64` 遥测步长步进输出增量切片（视图不足时返回非致命 `E_BAD_MESSAGE`）；
  - `finish_episode_job(jobId)`：收尾作业并返回 8 字节对齐 **`FS02` v3**（`EPISODE_BUNDLE_VERSION = 3`）二进制容器（携带单源 `TrackGeometrySnapshot`、`terminationKind` 与 `settlingTimeS`）；
  - `cancel_episode_job(jobId)`：取消并释放周期作业句柄。
- **回放编解码与内置物理自检（3 项）**：
  - `export_episode_replay(requestJson)`：复用 `fs01-physics::episode` 单源请求解析器导出未压缩 **`FS01RPL6` `3.0`**（`FS01_REPLAY_FORMAT_MAJOR = 3`、`FS01_REPLAY_FORMAT_MINOR = 0`、`fs01.contracts.v0.14`）二进制容器，由宿主按需封装外层 RFC 1952 `gzip`；
  - `decode_replay_to_episode_bundle(bytes, episodeEpoch, fileName?)`：将 `FS01RPL6` `3.0`（支持最高 `6,001` 帧完整周期）一次性解码校验为只读 **`FS02` v3**，校验版本、边界与有限性并在旧版 `2.0 / 84-stride` 回放或内嵌 `FS02` v2 失配时第一时间返回 `E_PROTOCOL_VERSION`，在畸形 `meta_len` / 截断 / `NaN`/`Inf` 载荷时返回非致命 `E_REPLAY_INCOMPATIBLE`（零 WASM Trap）；
  - `run_self_tests(inputJson, stepHz?, seed?)`：执行全部 **31 项** 内置静态与动态物理自检并返回 `SelfTestReport` JSON（供单核 Web / Node / 无头 Chrome 验证调用；Tauri 桌面生产端由 `spawn_blocking` 原生命令 `fs01_run_self_tests` 卸载执行以避免 WebView 主线程阻塞）。
- **参数扫掠（Setup Carpet Plot）说明**：双参数调校扫掠已全量收归原生 Rust Rayon 并行引擎（由桌面端原生桥接及离线 CLI 直接调用 `crates/fs01-physics` 执行），`fs01-wasm` 不再编译或导出任何扫参接口（原 6 项 WASM 扫参导出已移入 `verify-exports.mjs` 禁止清单）。
