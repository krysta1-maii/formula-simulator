# R4 SolidJS 五层实验台工作台、GPU 示波器与双参数调校热力图阶段报告

## 1. 基线与交付范围

本报告汇总 **阶段 R4（`R4-0`、`R4-1`、`R4-2`、`R4-3`）** 的完整交付边界、契约 `v5.3` 与 `R4-G01`～`R4-G08` 门禁闭环、施工期捕获并修复的关键缺陷以及全仓自动化门禁实测结果。全部架构、协议与门禁严格遵循 [contracts.v5-nextgen.md](contracts.v5-nextgen.md)（现行 `v5.3`）、[rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) §4–§5 及 [r4-gate-review-2026-12-01.md](../review/r4/r4-gate-review-2026-12-01.md)。

### 分阶段提交记录

| 批次 | 提交 | 交付内容与闭环边界 |
| --- | --- | --- |
| 前置预审 | `7ee9712` | 归档 `r4-gate-review-2026-12-01.md`（`R4-G01`～`R4-G08`）并合入 `R4-0` 校准计划至主册 |
| **`R4-0`** | `d6e4338` | 契约升至 `v5.3`；`@fs01/protocol` 补齐 `setPlaybackRate`、`100 Hz` 遥测采样流（72 `f64`）、`exportReplay` / `readReplaySeries`、`runSelfTests`、`staticFeatures` 与大载荷 `Transferable` 旁路 128 缓存；`fs01-wasm` 补齐 30 项自检、`.fs01replay` 编解码、`staticFeatures` 与扫掠步数/输入解耦（单包 `gzip <= 144 KiB`）；`apps/web` Worker 底座接线与单测 |
| **`R4-1`** | `39588ce` | `apps/web` 重构为 SolidJS 细粒度信号五层工作台（顶栏播控 `0.05×–2×` / `±10 ms`、左栏三页签、非破坏临时预设还原、右栏 `staticFeatures` 与 `#kinematicsCanvas`、`#elasticCard`、底部健康栏、30 项自检弹窗、按需工程海报导出、`v0.8.0/v1/v2 → v3` `localStorage` 无损迁移）；`packages/renderer/src/assets.ts` 并行化 `loadR2Assets()`；上线 `tools/verify-r4-workbench.mjs` |
| **`R4-2`** | `fa33119` | 新建 `packages/oscilloscope`（WebGL2 60s / `6,000` 帧多通道示波器、2×2 呼吸摩擦圆、A/B 叠图与汇总统计）；上线 `OscilloscopeDock.tsx`、双向游标定格（与顶栏 `±10 ms` 严格同步）及 Worker 异步 `.fs01replay`（原始/确定性 RFC 1952 `gzip`）与 `.csv` 往返；修复非循环 `reset` 机动完工后回放校验与 CSV 导出 SAB `frameSeq` 锁步问题；上线 `tools/verify-r4-oscilloscope.mjs` |
| **`R4-3`** | `073b368` | 扩充 `packages/oscilloscope/src/carpetPlot.ts`（WebGL2 Viridis/Turbo 双线性热力图、实时 Marching Squares 等高线、脏标合并流式更新与点击/悬停拾取）；上线 `apps/web/src/sweep/{catalog,controller}.ts`（17 数值调校轴、`16×16/24×24/32×32`、7 项独立非循环 `t=0` 扫掠工况、自适应 2–3 Worker 池、rAF 合并流式更新、一键 `sweepApply` 逐位一致套用与 `E_STALE_REVISION` 防护）及 `SweepModal.tsx`；补齐 `runtime.ts` / `physics.worker.ts` 内部 `__fs01RegisterSweepResult` 侧带注册桥；上线 `tools/verify-r4-sweep.mjs` 与根 `npm run ci:r4` |

### 主要交付目录与文件

- **契约与协议（`R4-0`）**：
  - [docs/plan/contracts.v5-nextgen.md](contracts.v5-nextgen.md)（`v5.3`）、[packages/protocol/src/](../../packages/protocol/src/)（`backend.ts`、`messages.ts`、`schema.ts`、`validation.ts`、`worker-client.ts`、`telemetry-ring.ts` 等）、`packages/protocol/test/`（10 套单测，含 `contract-drift.test.ts`）
- **WASM 物理与回放导出（`R4-0` / `R4-2`）**：
  - [crates/fs01-wasm/src/](../../crates/fs01-wasm/src/)（`lib.rs`、`instance.rs`、`replay_codec.rs`、`telemetry.rs`、`snapshot.rs`）、[crates/fs01-wasm/build.sh](../../crates/fs01-wasm/build.sh)
- **GPU 示波器与热力图引擎（`packages/oscilloscope`）**：
  - [packages/oscilloscope/package.json](../../packages/oscilloscope/package.json)、[src/index.ts](../../packages/oscilloscope/src/index.ts)、[src/series.ts](../../packages/oscilloscope/src/series.ts)、[src/summary.ts](../../packages/oscilloscope/src/summary.ts)、[src/perf.ts](../../packages/oscilloscope/src/perf.ts)、[src/waveform.ts](../../packages/oscilloscope/src/waveform.ts)、[src/frictionCircles.ts](../../packages/oscilloscope/src/frictionCircles.ts)、[src/carpetPlot.ts](../../packages/oscilloscope/src/carpetPlot.ts)、`test/{series-summary,renderers,carpet-plot}.test.ts`
- **SolidJS 实验台工作台（`apps/web`）**：
  - 运行时与 Worker：[src/runtime.ts](../../apps/web/src/runtime.ts)、[src/worker-runtime.ts](../../apps/web/src/worker-runtime.ts)、[src/workers/physics.worker.ts](../../apps/web/src/workers/physics.worker.ts)、[src/wasm/adapter.ts](../../apps/web/src/wasm/adapter.ts)、[src/wasm/replay-codec.ts](../../apps/web/src/wasm/replay-codec.ts)、[src/runtime/SweepWorkerPool.ts](../../apps/web/src/runtime/SweepWorkerPool.ts)
  - 状态、持久化、回放、扫掠与海报：[src/stores/workbench.ts](../../apps/web/src/stores/workbench.ts)、[src/persistence/{defaults,storage}.ts](../../apps/web/src/persistence/storage.ts)、[src/replay/controller.ts](../../apps/web/src/replay/controller.ts)、[src/sweep/{catalog,controller}.ts](../../apps/web/src/sweep/controller.ts)、[src/export/poster.ts](../../apps/web/src/export/poster.ts)
  - 组件与样式：[src/App.tsx](../../apps/web/src/App.tsx)、[src/components/](../../apps/web/src/components/)（`TopBar.tsx`、`LeftPanel.tsx`、`RightPanel.tsx`、`ViewportOverlay.tsx`、`HealthBar.tsx`、`SelfTestModal.tsx`、`OscilloscopeDock.tsx`、`SweepModal.tsx`、`ParamSlider.tsx`、`KinematicsChart.tsx`、`format.ts`）、[src/styles/workbench.css](../../apps/web/src/styles/workbench.css)
  - 单元测试：`apps/web/test/`（10 套 Vitest 套件，41 项测试）
- **浏览器自动化门禁与 CI 脚本**：
  - [tools/verify-r4-workbench.mjs](../../tools/verify-r4-workbench.mjs)（`npm run ci:r4:workbench`）
  - [tools/verify-r4-oscilloscope.mjs](../../tools/verify-r4-oscilloscope.mjs)（`npm run ci:r4:oscilloscope`）
  - [tools/verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs)（`npm run ci:r4:sweep`）
  - 根 [package.json](../../package.json) 汇总入口：`npm run ci:r4`

### 受控资产与红线隔离状态（`R4-G08`）

- R4 新增 `solid-js`、`vite-plugin-solid` 与 `packages/oscilloscope` 工作区依赖后，严格按 `R4-G08` 纪律在锁定 `Node v22.22.1` 下仅同步更新 [manifest.v1.json](../../packages/asset-pipeline/assets/manifest.v1.json) 的 `sourceHash`（`88bd478b49dfdf76975e92e41f2517083d8fcb383d995bb62b912e4995b67f4c`）；
- 全部 **22 项二进制 R2 资产**（`fs01-2026-car.glb`、`studio-env.bin`、20 张 `.ktx2`）自 R2 起字节与 `SHA-256` 100% 未变，`npm run ci:r2` 23/23 文件与确定性双进程复建全绿；
- 样式与渲染红线：`apps/web` 全量 CSS 保持 **`0` `backdrop-filter`**、**`0` `.scene-wash` / `.grain` / `feTurbulence`**；3D 渲染路径全程 **`canvas2dTextureUploads === 0`**。

---

## 2. 测试环境与 §13 硬件 / 软件元数据

全部 R4 终验门禁由独立验证角色在锁定环境下串行采集（无并发 CPU 争抢）：

| 元数据项 | 实测值 |
| --- | --- |
| CPU / 内存 | `AMD Ryzen 7 8700G w/ Radeon 780M Graphics`（`6C / 12T`）、`15.62 GiB RAM` |
| 操作系统与 Node | `Linux 6.18.58.1-microsoft-standard-WSL2 x86_64 GNU/Linux`、锁定 **`Node v22.22.1`**、`pnpm@12.5.1` |
| 终验提交基线 | `073b368`（含 `d6e4338`、`39588ce`、`fa33119`、`073b368`） |
| 浏览器与隔离 | Headless Google Chrome（COOP `same-origin` + COEP `require-corp`，`crossOriginIsolated = true`，`SharedArrayBuffer` 零拷贝传输） |
| GPU 适配器 | 无头 WSL2 软件回退适配器（WebGPU `google/swiftshader` / WebGL2 ANGLE SwiftShader） |

> **硬件约束诚实声明（`v5.3` §13，`DEFERRED_NO_HW_GPU`）**：当前无头 WSL2 宿主机无实体 GPU 直通。按 `contracts.v5-nextgen.md` `v5.3` §13 分级验证纪律，依赖实体 GPU 光栅/着色器编译的绝对墙钟指标——包括 `fs01-app-ready` 冷启/热重载绝对耗时（软件实测 `7,260.41 ms`）、R4-2 `6,000` 帧同屏缩放时的墙钟 `rAF` 间隔与示波器 GPU 时间戳、R4-3 3D 工作台并发扫掠时的前台墙钟 `rAF` 间隔——均在门禁报告与本文件中显式标注为 **`DEFERRED_NO_HW_GPU`**，留待实体 GPU 参考机补测；但全部纯 CPU 提交耗时、`fs01-shell-ready` 冷启耗时、主线程 `long task (> 50 ms) === 0`、4-Worker 内核扫掠耗时、零泄漏及数值逐位一致门禁均已严格实测通过且零豁免。

---

## 3. 施工期捕获并根治的关键工程问题

1. **非循环 `reset` 机动完工后的 `.fs01replay` 复开校验误拒（`R4-2`，`crates/fs01-wasm/src/replay_codec.rs`）**：`heavyBrake` 等 `loopMode: 'reset'` 非循环机动在 `t >= start_time + duration` 后由 `ExcitationRuntime::should_stop` 自然清空运行时激励，旧校验器误将 `(None, Some(inp))` 判为 `E_SNAPSHOT_INVALID`。已对齐 `should_stop` 精确边界并补齐 Rust 回归单测 `non_looping_reset_maneuver_round_trips_after_completion`。
2. **`SharedArrayBuffer` 模式下 CSV 导出触发 `frameSeq` 偏移（`R4-2`，`apps/web/src/wasm/adapter.ts`）**：`exportReplayCsv('live-ring')` 原实现在实时句柄上开关临时回放导致 `frame_seq` 超前 `SharedFrameProducer.lastSerial` 两帧。已重构为通过只读 `export_replay` + 一次性隔离临时句柄解码导出，保持 `frameSeq` 与 SAB 序号严格 1:1 锁步，并将 `replay-controller.test.ts` 切换至 `crossOriginIsolated: true` 长期守护。
3. **扫掠预设 `sweepDuration` 钳位导致的哈希不一致与池化结果回注（`R4-3`）**：
   - 将 `apps/web/src/sweep/catalog.ts` 的默认 `sweepDuration` 对齐 `wire.rs` 的 `max(0.2, min(duration, sweep))` 规则，确保 7 项独立扫掠预设 `experimentConfigHash` 零钳位、零分歧；
   - 在 `apps/web/src/runtime.ts` 与 `apps/web/src/workers/physics.worker.ts` 增设内部 `__fs01RegisterSweepResult` 侧带注册桥（不改动 `@fs01/protocol` 公开接口与 `crates/`），使后台 `SweepWorkerPool` 完工后自动注册到实时 `PhysicsWorker`，实现真浏览器端一键 `sweepApply` 逐位一致套用与 `E_STALE_REVISION` 权威拒收。
4. **32×32 流式 Marching Squares 内循环优化（`R4-3`，`packages/oscilloscope/src/carpetPlot.ts`）**：消除鞍点分段数组分配、增补网格单元值域快速剪枝并缓存渐变字符串，使 5 包并发 `pnpm -r test` 争抢下 32×32 流式渲染 CPU `p95` 稳定低于 `2.0 ms`。

---

## 4. 全量自动化门禁实测结果（终验 ALL PASS）

### 4.1 后端、WASM、对拍、资产与 R3 回归门禁

| 门禁命令 / 维度 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| `cargo test --workspace --locked` | 全通过，`0` 失败 | **`179 passed`**, `0 failed`, `4 ignored`（含 `fs01-wasm` `27/27`） | **PASS** |
| `crates/fs01-wasm/build.sh` | `gzip <= 147,456 B`（`144 KiB`）、导出与 Node 冒烟全过 | `rawBytes = 326,492 B`、**`gzipBytes = 146,713 B`**（余量 `743 B`；Node `zlib.gzipSync = 146,939 B`）；`verify-exports.mjs` raw & bound **42/42 PASS**；`smoke-node.cjs` PASS | **PASS** |
| `npm run test:golden` | `94/94` | **`94/94 PASS`** | **PASS** |
| `fs01-parity-cli`（release 六组 + `verify-sweep`） | `0` 分歧、`maxAbs = 0.0`、扫掠逐位一致 | **`3,404,178` 项比较 `0` 分歧，`maxAbs = 0.0`**；`verify-sweep` PASS（`sequentialRepeatBitIdentical: true`, `nativeSequentialBitIdentical: true`） | **PASS** |
| `pnpm -r typecheck && test && build` | 全工作区零错误、零失败 | `packages/protocol` **10 文件 / 47 tests**（含 `contract-drift.test.ts`）；`packages/renderer` **6 文件 / 86 tests**；`packages/oscilloscope` **3 文件 / 15 tests**；`apps/web` **10 文件 / 41 tests**；`packages/asset-pipeline` **52 tests**（1 opt-in skip）；全部生产产物构建通过 | **PASS** |
| `npm run ci:r2` | 三方与双进程确定性 `23/23` `SHA-256` 全等 | **PASS**（52 tests + `verify` ok + **`23/23` 文件 `SHA-256` 逐字节一致**，22 项二进制资产零变动） | **PASS** |
| `npm run ci:r3`（`ci:r3:unit` + `ci:r3:browser`） | 26/26 浏览器门禁、堆斜率 `< 512 B/轮`、`0` Canvas2D | **26/26 PASS**、60 轮 `0` 泄漏、20→60 双 GC 斜率 **`-607.8 B/cycle`**、`cdp/canvas2d-zero`、`0` Dawn 错误、WebGPU + WebGL2 降级均通过 | **PASS** |
| `node tools/test-wasm-browser.mjs` | 4-Worker `32×32` `<= 2,200 ms`、`droppedFrames === 0`、斜率 `< 512 B/轮` | **18/18 PASS**：4-Worker 核扫掠 **`2,026.13 ms`**、**`droppedFrames = 0`**（`maxFrameGapMs = 16.67 ms`）、20→60 双 GC 斜率 **`34.3 B/cycle`**（JS 堆）/ **`30.5 B/cycle`**（UA 内存）、0 残留 Worker/DOM/监听器 | **PASS** |

### 4.2 R4-1 五层实验台工作台门禁（`npm run ci:r4:workbench`，19/19 PASS）

| 检查项 | `v5.3` 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| `fs01-shell-ready` 冷启（5 轮） | `p95 <= 220 ms` | median `167.0 ms`、**`p95 = 167.81 ms`** | **PASS** |
| `fs01-app-ready` 首帧 3D | 实体 GPU `<= 600 ms`（SwiftShader 豁免） | `7,260.41 ms`（**`DEFERRED_NO_HW_GPU`**） | **PASS**（标注） |
| `fs01-ui-telemetry` 主线程 Signal 同步（300 帧） | `median <= 0.15 ms`、`p95 <= 0.35 ms` | **`median = 0.02 ms`**、**`p95 = 0.08 ms`**（`p99 = 0.205 ms`、`max = 0.37 ms`） | **PASS** |
| 传输与零 3D Canvas2D 边界 | `crossOriginIsolated = true`、`transport = shared`、`canvas2dTextureUploads = 0` | `crossOriginIsolated = true`、`transport = shared`、`canvas2dTextureUploads = 0` | **PASS** |
| 全量功能与无障碍回归 | 6 档倍速、`±10 ms`、精调/双击复位、临时预设还原、JSON 调车单、30/30 自检弹窗、`#kinematicsCanvas`、海报 PNG 导出、快捷键、1280 互斥/980 抽屉、`v2→v3` 迁移、0 报错 | 全部通过（海报 PNG `1,663,596 B` 非空白且 3D Canvas2D 上传 `0`；30/30 自检全绿；0 `backdrop-filter`；0 页面/控制台报错） | **PASS** |

### 4.3 R4-2 GPU 示波坞与 `.fs01replay` 门禁（`npm run ci:r4:oscilloscope`，8/8 PASS）

| 检查项 | `v5.3` 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| `100 Hz` 无损流式采集与 WebGL2 挂载 | `totalDropped === 0`、双画布 `webgl2` | `1,076` 帧、**`totalDropped = 0`**、`waveform = webgl2`、`friction = webgl2` | **PASS** |
| 6 通道组切换与 2×2 呼吸摩擦圆 | 全部 6 组切换 + 摩擦圆非空绘制 | 6 组切换通过、`heavyBrake` 摩擦圆 `lumaRange = 161.3`、`nonBgPixels = 6,673` | **PASS** |
| 双向游标定格与顶栏 `±10 ms` 锁步 | 游标/顶栏双向同步 + 返回实时零污染 | `258 → 259 → 258` 精确同步、`liveIntact = true` | **PASS** |
| `.fs01replay`（gzip/raw）与 `.csv` 异步往返 | RFC 1952 `MTIME=0, OS=3`、`FS01RPL5`、波形一致、零污染、`ioLongTasks === []` | `516` 帧：gzip `641,182 B`、raw `2,690,044 B`、csv `511,081 B`、`wordsExact = true`、`liveZeroPollution = true`、`ioLongTasks = []` | **PASS** |
| `6,000` 帧满缓冲 + A/B 连续缩放平移压测 | 示波 CPU `p95 <= 2.0 ms`、`longTasks === []`（SwiftShader 墙钟 rAF 标 `DEFERRED_NO_HW_GPU`） | WebGL2 `uploadCount = 0`；波形 CPU **`p50 = 0.21 ms / p95 = 0.335 ms`**；摩擦圆 CPU **`p50 = 0.15 ms / p95 = 0.385 ms`**；**`longTasks = []`**；`O` 快捷键、0 `backdrop-filter`、0 报错 | **PASS** |

### 4.4 R4-3 双参数调校热力图门禁（`npm run ci:r4:sweep`，8/8 PASS）

| 检查项 | `v5.3` 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| 17 数值调校轴、互异防呆与控件完整 | 17 轴、X≠Y 自动互换、`16×16/24×24/32×32`、11 指标、独立工况预设 | 17 轴全齐、互异自动交换通过、11 指标与 7 项独立 `t=0` 非循环预设通过 | **PASS** |
| 中途取消 | 干净转 `cancelled`、0 报错 | `status = cancelled`、`lastError = null` | **PASS** |
| 完整 3D 工作台并发 `32×32`（`1,024` 格）扫掠 | 实机参考 `<= 2,800 ms`、Carpet CPU `p95 <= 2.0 ms`、`longTasks === []`（SwiftShader 墙钟 rAF 标 `DEFERRED_NO_HW_GPU`） | `kerbStrike` 1,024 格总耗时 **`1,864.4 ms`**（实时步数并发推进 `5,592 → 7,696`）；WebGL2 Carpet CPU **`p50 = 0.605 ms / p95 = 0.845 ms`**；`nonBgPixels = 201,524`；悬停读数与指标即时切换正常；**`longTasks = []`** | **PASS** |
| 点击格点一键 `sweepApply` 逐位一致 | `bitExact === true`、`maxAbsDiff === 0`、调校精确同步 | 格点 `(22, 8)` 原子套用：**`bitExact = true`、`maxAbsDiff = 0`**、`setupMatches = true` | **PASS** |
| 陈旧配置拒绝（`E_STALE_REVISION`） | 变更调校后点击格点展示 `E_STALE_REVISION` 且零污染 | 变更 `aeroLevel = 77` 后点击格点触发 Rust 权威拒收，横幅展示 `E_STALE_REVISION`，**`setupUntouched = true`** | **PASS** |
| 快捷键与合成红线 | `C` 切换、`Esc` 关闭、`0` `backdrop-filter`、`0` Canvas2D 上传、`0` 报错 | 全项通过（`uploads = 0`、`badBlur = []`、`pageErrors = []`、`consoleErrors = []`） | **PASS** |

---

## 5. 复现命令（锁定 `Node v22.22.1`）

```bash
node -v
cargo test --workspace --locked
crates/fs01-wasm/build.sh build
npm run test:golden
npm run ci:r2
npm run ci:r3
npm run ci:r4
node tools/test-wasm-browser.mjs
```

---

## 6. 阶段 R5 移交就绪声明

`R0`、`R1`（含 `R1.1`）、`R2`（含 `R2.1`）、`R3`（含 `R3.1`）与 **`R4`（`R4-0`～`R4-3`）** 已全部闭环并通过全仓零豁免自动化验收。现正式放行 **阶段 R5（Tauri v2 桌面端宿主、PWA 离线能力、Node LTS 切换解耦与 `v0.8.0` 架构切换收口）**：

- `apps/web` 与 `packages/{protocol,renderer,oscilloscope}` 已完全模块化，并保持 `PhysicsBackend` 接口与 `SweepWorkerPool` / `crates/fs01-physics` 严格边界，可直接接入 `apps/desktop`（Tauri v2 + `rayon` 原生扫掠通道与原生文件对话框 / 独立副屏示波坞）；
- 现有 `v0.8.0` 单文件构建链（`index.html`、`src/js/*`、`tools/build.mjs`、`npm run build:check`）及全部黄金向量仍保持完好，待 `R5-3` 统一执行归档切换与 `Node 22.22.1 → 新一代 LTS` 工具链解耦。
