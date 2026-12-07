# R4（含 R4.1 整改收口）SolidJS 五层实验台工作台、GPU 示波器与双参数调校热力图阶段报告

## 1. 基线与交付范围

本报告汇总 **阶段 R4（`R4-0`、`R4-1`、`R4-2`、`R4-3`）及 `R4.1` 审阅整改收口** 的完整交付边界、契约 `v5.3` 与 `R4-G01`～`R4-G08` 门禁闭环、施工与整改期根治的关键缺陷以及全仓串行自动化门禁终验结果。全部架构、协议与门禁严格遵循 [contracts.v5-nextgen.md](contracts.v5-nextgen.md)（现行 `v5.3`）、[rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) §4–§5、[r4-gate-review-2026-12-01.md](../review/r4/r4-gate-review-2026-12-01.md)、[r4-review-2026-12-02.md](../review/r4/r4-review-2026-12-02.md) 与 [r4.1-remediation-plan.md](r4.1-remediation-plan.md)。

### 分阶段交付记录

| 批次 | 提交 / 状态 | 交付内容与闭环边界 |
| --- | --- | --- |
| 前置预审 | `7ee9712` | 归档 `r4-gate-review-2026-12-01.md`（`R4-G01`～`R4-G08`）并合入 `R4-0` 校准计划至主册 |
| **`R4-0`** | `d6e4338` | 契约升至 `v5.3`；`@fs01/protocol` 补齐 `setPlaybackRate`、`100 Hz` 遥测采样流（72 `f64`）、`exportReplay` / `readReplaySeries`、`runSelfTests`、`staticFeatures` 与大载荷 `Transferable` 旁路 128 缓存；`fs01-wasm` 补齐 30 项自检、`.fs01replay` 编解码、`staticFeatures` 与扫掠步数/输入解耦（单包 `gzip <= 144 KiB`）；`apps/web` Worker 底座接线与单测 |
| **`R4-1`** | `39588ce` | `apps/web` 重构为 SolidJS 细粒度信号五层工作台（顶栏播控 `0.05×–2×` / `±10 ms`、左栏三页签、非破坏临时预设还原、右栏 `staticFeatures` 与 `#kinematicsCanvas`、`#elasticCard`、底部健康栏、30 项自检弹窗、按需工程海报导出、`v0.8.0/v1/v2 → v3` `localStorage` 无损迁移）；`packages/renderer/src/assets.ts` 并行化 `loadR2Assets()`；上线 `tools/verify-r4-workbench.mjs` |
| **`R4-2`** | `fa33119` | 新建 `packages/oscilloscope`（WebGL2 60s / `6,000` 帧多通道示波器、2×2 呼吸摩擦圆、A/B 叠图与汇总统计）；上线 `OscilloscopeDock.tsx`、双向游标定格（与顶栏 `±10 ms` 严格同步）及 Worker 异步 `.fs01replay`（原始/确定性 RFC 1952 `gzip`）与 `.csv` 往返；上线 `tools/verify-r4-oscilloscope.mjs` |
| **`R4-3`** | `073b368` | 扩充 `packages/oscilloscope/src/carpetPlot.ts`（WebGL2 Viridis/Turbo 双线性热力图、实时 Marching Squares 等高线、脏标合并流式更新与点击/悬停拾取）；上线 `apps/web/src/sweep/{catalog,controller}.ts`（17 数值调校轴、`16×16/24×24/32×32`、独立非循环 `t=0` 扫掠工况、rAF 合并流式更新、一键 `sweepApply` 逐位一致套用与 `E_STALE_REVISION` 防护）及 `SweepModal.tsx`；上线 `tools/verify-r4-sweep.mjs` 与根 `npm run ci:r4` |
| **`R4.1`** | **全量整改收口 ✓** | 100% 闭环 [r4-review-2026-12-02.md](../review/r4/r4-review-2026-12-02.md) 全部 5 P0 / 21 P1 / 19 项去重 P2 与 P3 清理（见 [r4.1-remediation-plan.md](r4.1-remediation-plan.md)）：修复 `pitchDeg`/`heaveMm` 遥测映射、SAB `frame_seq` 错误不泄漏、回放会话孤儿死锁、`CborReader::skip_val` 深度防线、热路径预分配零 `memory.grow`、移除侧带桥改走正式串行 `sweepRegisterResult` 协议、6,000 帧回绕增量 VBO、竖向色标条、并发扫掠池故障自愈、`sweepApply` 刷新 `staticFeatures`、新增 `benchmark6s` 6.0 s / 3,000 步基准预设与 6-Worker 自适应池；三套门禁脚本真实化升级、全仓 `npm run ci` / GitHub Actions 接线及 `asset-pipeline` 构建解耦 |

### 主要交付目录与文件

- **契约与协议（`R4-0` / `R4.1-1`）**：
  - [docs/plan/contracts.v5-nextgen.md](contracts.v5-nextgen.md)（`v5.3`）、[packages/protocol/src/](../../packages/protocol/src/)（`backend.ts`、`messages.ts`、`schema.ts`、`validation.ts`、`worker-client.ts`、`telemetry-ring.ts` 等）、`packages/protocol/test/`（10 套单测，49 项测试，含 `contract-drift.test.ts`）
- **WASM 物理与回放导出（`R4-0` / `R4-2` / `R4.1-1`）**：
  - [crates/fs01-wasm/src/](../../crates/fs01-wasm/src/)（`lib.rs`、`instance.rs`、`replay_codec.rs`、`telemetry.rs`、`snapshot.rs`）、[crates/fs01-wasm/build.sh](../../crates/fs01-wasm/build.sh)（确定性 `gzip -9 -cn <` 体积守卫）、[crates/fs01-physics/src/replay.rs](../../crates/fs01-physics/src/replay.rs)
- **GPU 示波器与热力图引擎（`packages/oscilloscope`）**：
  - [packages/oscilloscope/package.json](../../packages/oscilloscope/package.json)、[src/index.ts](../../packages/oscilloscope/src/index.ts)、[src/series.ts](../../packages/oscilloscope/src/series.ts)、[src/summary.ts](../../packages/oscilloscope/src/summary.ts)、[src/perf.ts](../../packages/oscilloscope/src/perf.ts)、[src/waveform.ts](../../packages/oscilloscope/src/waveform.ts)、[src/frictionCircles.ts](../../packages/oscilloscope/src/frictionCircles.ts)、[src/carpetPlot.ts](../../packages/oscilloscope/src/carpetPlot.ts)、`test/{series-summary,renderers,carpet-plot}.test.ts`（3 套，21 项测试）
- **SolidJS 实验台工作台（`apps/web`）**：
  - 运行时与 Worker：[src/runtime.ts](../../apps/web/src/runtime.ts)、[src/worker-runtime.ts](../../apps/web/src/worker-runtime.ts)、[src/workers/physics.worker.ts](../../apps/web/src/workers/physics.worker.ts)、[src/wasm/adapter.ts](../../apps/web/src/wasm/adapter.ts)、[src/wasm/replay-codec.ts](../../apps/web/src/wasm/replay-codec.ts)、[src/runtime/SweepWorkerPool.ts](../../apps/web/src/runtime/SweepWorkerPool.ts)
  - 状态、持久化、回放、扫掠与海报：[src/stores/workbench.ts](../../apps/web/src/stores/workbench.ts)、[src/persistence/{defaults,storage}.ts](../../apps/web/src/persistence/storage.ts)、[src/replay/controller.ts](../../apps/web/src/replay/controller.ts)、[src/sweep/{catalog,controller}.ts](../../apps/web/src/sweep/controller.ts)、[src/export/poster.ts](../../apps/web/src/export/poster.ts)
  - 组件与样式：[index.html](../../apps/web/index.html)、[src/App.tsx](../../apps/web/src/App.tsx)、[src/components/](../../apps/web/src/components/)（`TopBar.tsx`、`LeftPanel.tsx`、`RightPanel.tsx`、`ViewportOverlay.tsx`、`HealthBar.tsx`、`SelfTestModal.tsx`、`OscilloscopeDock.tsx`、`SweepModal.tsx`、`ParamSlider.tsx`、`KinematicsChart.tsx`、`format.ts`）、[src/styles/workbench.css](../../apps/web/src/styles/workbench.css)
  - 单元测试：`apps/web/test/`（11 套 Vitest 套件，58 项测试）
- **浏览器自动化门禁与 CI 脚本**：
  - [tools/verify-r4-workbench.mjs](../../tools/verify-r4-workbench.mjs)（`npm run ci:r4:workbench`）
  - [tools/verify-r4-oscilloscope.mjs](../../tools/verify-r4-oscilloscope.mjs)（`npm run ci:r4:oscilloscope`）
  - [tools/verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs)（`npm run ci:r4:sweep`）
  - 根 [package.json](../../package.json)（`npm run ci:r4` 已正式接入 `npm run ci`）与 [.github/workflows/ci.yml](../../.github/workflows/ci.yml)

### 受控资产与红线隔离状态（`R4-G08` / `R4-F41`）

- R4.1 将 [packages/asset-pipeline/package.json](../../packages/asset-pipeline/package.json) 的常规 `build` 解耦为 `node src/check-syntax.mjs`（显式 `npm run build:assets:r2` 才调用 `build:assets` 重建），并在锁定 `Node v22.22.1` 下仅同步更新 [manifest.v1.json](../../packages/asset-pipeline/assets/manifest.v1.json) 的 23 处 `sourceHash`（`b0ee6cc3f165f5b0be9713f668f543c892800441234f8b0d879a4320202b836c`）；此后 `pnpm -r build`、`ci:r3:unit` 与 `ci:r4` 零写脏受控 R2 目录；
- 全部 **22 项二进制 R2 资产**（`fs01-2026-car.glb`、`studio-env.bin`、20 张 `.ktx2`）自 R2 起字节与 `SHA-256` 100% 未变，旧版 `src/` 与根 `index.html` 保持 0 改动，`npm run ci:r2` 23/23 文件与确定性双进程复建全绿；
- 样式与渲染红线：全量 DOM `*` 及 `::before`/`::after` 扫描保持 **`0` `backdrop-filter`**、**`0` `.scene-wash` / `.grain` / `feTurbulence`**；3D 渲染路径全周期 **`canvas2dTextureUploads === 0`** 且启动期非豁免 `getContext('2d') === 0`。

---

## 2. 测试环境与 §13 硬件 / 软件元数据

全部 R4 / R4.1 终验门禁由独立 `verifier` 在锁定环境下严格串行采集（无并发 CPU 争抢）：

| 元数据项 | 实测值 |
| --- | --- |
| CPU / 内存 | `AMD Ryzen 7 8700G w/ Radeon 780M Graphics`（`6C / 12T`）、`15.62 GiB RAM` |
| 操作系统与工具链 | `Linux 6.18.58.1-microsoft-standard-WSL2 x86_64`、锁定 **`/usr/bin/node v22.22.1`**、`pnpm 12.5.1`、`cargo 1.99.1` |
| 终验日期 | `2026-12-02`（R4.1 全量整改收口基线） |
| 浏览器与运行参数 | `Google Chrome 156.0.8078.47`（`--headless=new --enable-unsafe-webgpu`，`1440×900 @ dpr=1`，CPU/网络未限速；COOP `same-origin` + COEP `require-corp`，`crossOriginIsolated = true`，`SharedArrayBuffer` 零拷贝传输） |
| 图形后端与适配器 | 3D 主视口运行真实 **`webgpu`**（软件回退适配器 `google / swiftshader` → `DEFERRED_NO_HW_GPU`）；示波器与热力图 WebGL2 运行于 `ANGLE Mesa llvmpipe` |

> **硬件约束诚实声明（`v5.3` §13，`DEFERRED_NO_HW_GPU`）**：当前无头 WSL2 宿主机无实体 GPU 直通。按 `contracts.v5-nextgen.md` `v5.3` §13 分级验证纪律，依赖实体 GPU 光栅/着色器编译的绝对墙钟指标——包括 `fs01-app-ready` 冷启/热缓存重载绝对耗时（软件 WebGPU 实测冷启 `1,736.74 ms` / 热重载 `6,408.00 ms`）、R4-2 `6,000` 帧同屏缩放时的墙钟 `rAF` 间隔与示波器 GPU 时间戳、R4-3 3D 工作台并发扫掠时的前台墙钟 `rAF` 间隔——均在门禁 JSON 报告与本文件中显式标注为 **`DEFERRED_NO_HW_GPU`**，留待实体 GPU 参考机补测；而全部纯 CPU 提交耗时、`fs01-shell-ready` 冷/热启耗时、主线程 `long task (> 50 ms) === 0`、完整 `32×32 6.0 s / 3,000 步` 并发扫掠总耗时（`2,489.8 ms <= 2,800 ms`）、DOM vs WASM 真值一致、零泄漏、协议一致与数值逐位对拍均已在无放宽硬门限下严格实测通过。

---

## 3. 施工与 R4.1 整改期间根治的关键工程问题

1. **主界面遥测映射错误与门禁失真根治（`R4-F01`、`R4-F05`、`R4-F12`）**：修正 `workbench.ts` 俯仰角错读偏航角及升沉多减 `0.30 m` 缺陷；限制 User Timing 增长并消除暂停态 60 Hz 重复刷新；`verify-r4-workbench.mjs` 彻底改为真实 330 帧 WASM 动态帧驱动并增加静态/`stepSteer`/`heavyBrake` 三态 DOM vs WASM 逐字段硬断言。
2. **SAB 回放锁步、CBOR 安全防线与热路径零分配（`R4-F02`、`R4-F08`、`R4-F09`、`R4-F07`）**：`seek_replay`/`step_replay` 改为先通过全部校验再自增 `frame_seq`；`CborReader::skip_val` 增设 32 层递归深度上限与 §8.4 严校；预分配固定容量 `SampleRing` 与复用 `Evaluation` 实现 65+ s 热路径零 `memory.grow`；移除 `__fs01RegisterSweepResult` 侧带桥，改由正式串行协议消息 `sweepRegisterResult` 经 `messageQueue` 处理（为 R5 Tauri 后端铺平道路）。
3. **回放会话防孤儿死锁、60 s 回绕增量 VBO 与扫掠并发池自愈（`R4-F03`、`R4-F14`～`R4-F22`）**：根治 `openReplay` 竞态/异常遗留导致的全局 `E_BUSY` 死锁；退出回放后按 `client.isRunning` 严格同步前后端运行态；激活 6,000 帧回绕后的增量 `bufferSubData` 上传；将竖向色标条改为 `'to top'`；串行化 `startSweep`/`cancelSweep` 并支持崩溃 Worker 自愈重建；`SweepApplyAck` 直接返回刷新后的 `staticFeatures`。
4. **完整 32×32 `6.0 s / 3,000 步` 扫掠门禁真实化与 CI 闭环（`R4-F04`、`R4-F06`、`R4-F23`～`R4-F26`、`R4-F41`～`R4-F43`）**：新增 `benchmark6s` 契约预设并将自适应并发池扩展至 12T 主机 6 Worker，在完整 3D 工作台并发下将全负载 `32×32 × 3,000` 步总耗时压进 **`2,489.8 ms <= 2,800 ms`**；三套门禁统一 nearest-rank p95、全周期 CDP 探针（含 Worker 报错与 404 捕抓）、全量 `*` `backdrop-filter` 扫描并正式接入根 `npm run ci` 与 GitHub Actions；解耦 `packages/asset-pipeline` 构建防止常规 `pnpm -r build` 写脏 R2 目录。

*(逐条 `R4-F01`～`R4-F44` 整改账本详见 [r4.1-remediation-plan.md](r4.1-remediation-plan.md)。)*

---

## 4. 全量串行自动化门禁终验结果（2026-12-02 ALL PASS）

### 4.1 后端、WASM、构建、资产与 R3 回归门禁（B.1–B.8）

| 门禁命令 / 维度 | 门限 | R4.1 终验实测结果 | 状态 |
| --- | --- | --- | --- |
| `bash crates/fs01-wasm/build.sh` | 确定性 `gzip -9 -cn < <= 147,456 B`（`144 KiB`）、导出与冒烟全过 | `rawBytes = 327,836 B`、**`gzipBytes = 146,939 B`**（余量 `517 B`）；42 raw + 42 bound 导出与 `smoke-node.cjs` 全绿 | **PASS** |
| `cargo test --workspace --locked` | 全通过，`0` 失败 | **`184 passed`**, `0 failed`, `4 ignored`（含 `fs01-wasm` `31/31`） | **PASS** |
| `pnpm -r typecheck` | 5/5 工作区零类型错误 | 5/5 工作区 **`0 errors`** | **PASS** |
| `pnpm -r test` | 全工作区零失败 | `protocol` 10f/49t、`renderer` 7f/88t、`oscilloscope` 3f/21t、`apps/web` 11f/58t、`asset-pipeline` 52 pass / 1 skip（合计 **268 pass, 0 fail, 1 skip**） | **PASS** |
| `pnpm -r build` | 5/5 包构建通过且零写脏 R2 目录 | 5/5 包通过；`asset-pipeline` 执行 `check-syntax.mjs`，受控 R2 目录 0 变动（R4-F41） | **PASS** |
| `npm run build:check` | 旧版 `v0.8.0` 单文件产物 SHA-256 严格一致 | `18-car-asset.js`（`230,508 B`）与根 `index.html`（`1,989,602 B`）严格一致 | **PASS** |
| `npm run ci:r2` | 三方与双进程确定性 `23/23` `SHA-256` 全等 | **PASS**（52 pass / 1 skip，**`23/23` SHA-256 零差异**，22 项二进制资产 0 改动） | **PASS** |
| `npm run ci:r3` | R3 浏览器全量门禁、堆斜率 `< 512 B/轮`、`0` 泄漏 | `verify-r3-renderer.mjs` **`RESULT PASS`**（60 轮平衡生命周期 `leakCount = 0`，堆斜率 **`-563.9 B/cycle < 512 B/cycle`**，WebGPU↔WebGL2 切换与降级全过） | **PASS** |

### 4.2 R4-1 五层实验台工作台门禁（`npm run ci:r4:workbench`，23/23 PASS）

| 检查项 | `v5.3` 门限 | R4.1 终验实测结果 | 状态 |
| --- | --- | --- | --- |
| `fs01-shell-ready` 冷启（1 预热 + 20 轮，nearest-rank） | `p95 <= 220 ms` | median `129.56 ms`、**`p95 = 212.41 ms <= 220 ms`**、`max = 343.23 ms` | **PASS** |
| `fs01-app-ready` 首帧 3D（真实 WebGPU） | 实体 GPU `<= 600 ms`（SwiftShader 标 `DEFERRED_NO_HW_GPU`） | `1,736.74 ms`（`webgpu` / `google / swiftshader`，**`DEFERRED_NO_HW_GPU`**） | **PASS**（标注） |
| `fs01-warm-reload` 热缓存重载 | `shell <= 220 ms`；实体 GPU `app <= 250 ms` | `shellReady = 164.56 ms <= 220 ms`、`appReady = 6,408.00 ms`（**`DEFERRED_NO_HW_GPU`**） | **PASS**（标注） |
| DOM vs WASM 遥测真值一致（R4-F01/F05） | 静止 / `stepSteer` / `heavyBrake` 逐字段与 WASM 帧缓冲一致 | 静态、`stepSteer`（`pitch DOM = 0.02° vs WASM = 0.0186°`，`yaw = 5.848°`，`gap = 5.829°`）、`heavyBrake`（`heave = -6.1 mm`、`pitch = -0.11°`）全部一致 | **PASS** |
| `fs01-ui-telemetry` 真实 WASM 330 帧信号同步（R4-F05/F12） | 30 预热 + 300 实测 `median <= 0.15 ms`、`p95 <= 0.35 ms`、`0` mark 泄漏、暂停停刷 | 真实 WASM 帧（`variedCore = 137, variedExt = 21`）：**`median = 0.045 ms`**、**`p95 = 0.110 ms`**（`p99 = 0.29 ms`、`max = 0.34 ms`）、`startMarksLeft = 0`、`endMarksLeft = 0`、`pausedIdleMeasureDelta = 0` | **PASS** |
| 隔离、全周期零 3D Canvas2D 与全量交互回归 | `shared`、全周期 `uploads = 0`、精确 `±10 ms`、真实 `resize`、全量 `*` 零模糊、0 报错/404 | 全部通过：`+10.000 / -10.000 ms` 精确步进、`tempPreset` `localStorage` 隔离、30/30 自检、海报 PNG `1,762,192 B`、真实 `window.resize` 1280/800、`*` 扫描 831 元素 `0` `backdrop-filter`、全周期 `canvas2dTextureUploads = 0`、0 页面/Worker/日志/网络/404 错误 | **PASS** |

### 4.3 R4-2 GPU 示波坞与 `.fs01replay` 门禁（`npm run ci:r4:oscilloscope`，10/10 PASS）

| 检查项 | `v5.3` 门限 | R4.1 终验实测结果 | 状态 |
| --- | --- | --- | --- |
| `100 Hz` 无损流式采集、6 通道与 2×2 呼吸摩擦圆 | `totalDropped === 0`、双画布 WebGL2、非空渲染 | `1,172` 帧、**`totalDropped = 0`**、双 WebGL2 挂载、6 通道切换与 2×2 呼吸摩擦圆非空通过 | **PASS** |
| 真实 UI 滚轮 / Shift+拖拽 / 点击拖拽 `seekReplay` / 键盘单步 / Pin A | 真实 DOM 事件缩放/平移/定格、`ArrowRight` 单步 `+1`、双向 `±10 ms` 锁步 | 全部通过（`ArrowRight` 精确 `+1`：`192 → 193`；双向拖选与顶栏 `±10 ms` 同步，返回实时零污染） | **PASS** |
| `.fs01replay` / `.csv` 往返与三类负例拒收（R4-G07/F24） | `wordsExact`、坏文件/65 MiB 超大/不兼容 hash 全拒收、零污染、`ioLongTasks === []` | 418 帧：gzip `554,490 B`、raw `2,225,474 B`、csv `436,632 B`、`wordsExact = true`；三类负例全部安全拒收且实时态零污染、`ioLongTasks = []` | **PASS** |
| `6,000` 帧满缓冲 + A/B 连续缩放平移压测（30 预热 + 60 实测） | 波形/摩擦圆 CPU `p95 <= 2.0 ms`、`renderCount >= 60`、`longTasks === []`（硬件 GPU 墙钟 `rAF`/`gpuMs` 标 `DEFERRED_NO_HW_GPU`） | 波形 `renderCount = 60, uploadCount = 0`、CPU **`p50 = 0.220 ms / p95 = 0.350 ms / max = 0.910 ms`**；摩擦圆 `renderCount = 60`、CPU **`p50 = 0.100 ms / p95 = 0.245 ms / max = 1.190 ms`**；**`longTasks = []`**；`*` 扫描 925 元素 `0` `backdrop-filter`；全周期 `canvas2dTextureUploads = 0`；0 报错/404 | **PASS** |

### 4.4 R4-3 双参数调校热力图门禁（`npm run ci:r4:sweep`，9/9 PASS）

| 检查项 | `v5.3` 门限 | R4.1 终验实测结果 | 状态 |
| --- | --- | --- | --- |
| 17 数值轴、互异防呆、`benchmark6s` 与竖向色标条 | 17 轴、X≠Y 互换、含 `benchmark6s` 预设、竖向 `'to top'` 色标条 | 全项通过 | **PASS** |
| 中途取消 | `status = cancelled`、`0 < completedCells < 1024`、`lastError = null` | **`776 / 1,024`** 洁净取消、`lastError = null` | **PASS** |
| 完整契约 `32×32` `6.0 s / 3,000 步 / 600 样本 / 11 指标` 并发扫掠（R4-F04） | 总耗时 **`<= 2,800 ms`**、Carpet CPU `p95 <= 2.0 ms`、`renderCount > 0`、`longTasks === []`（硬件 GPU `rAF` 标 `DEFERRED_NO_HW_GPU`） | 前台实时并发推进 `7,000 → 9,664` 步；**`totalSweepMs = 2,489.8 ms <= 2,800 ms`**（`reportedElapsedMs = 2,462.2 ms`）；Carpet CPU **`p50 = 0.605 ms / p95 = 0.605 ms / max = 0.780 ms`**（`renderCount = 2`）；**`longTasks = []`** | **PASS** |
| 一键 `sweepApply` 精确命中、真 `ack.metrics` 逐位一致与 `staticFeatures` 刷新 | 精确命中 `(targetIx, targetIy)`、`hasRealAckMetrics = true`、`bitExact = true`、`maxAbsDiff = 0`、静态特征刷新 | 精确命中 `(22, 8)`、**`bitExact = true`、`maxAbsDiff = 0`**、`staticFeatures` 即时刷新（`heaveFreq 4.3641 → 4.3453 Hz`） | **PASS** |
| 陈旧配置拒收（`E_STALE_REVISION`）、快捷键与合成红线 | 拒绝过期套用且零污染、`*` 扫描 `0` `backdrop-filter`、全周期 `0` Canvas2D 上传、0 报错/404 | 全项通过：`E_STALE_REVISION` 拒收 `setupUntouched = true`、`*` 扫描 964 元素 `0` `backdrop-filter`、全周期 `canvas2dTextureUploads = 0`、0 报错/404 | **PASS** |

---

## 5. 复现命令（锁定 `Node v22.22.1`）

```bash
node -v
bash crates/fs01-wasm/build.sh
cargo test --workspace --locked
pnpm -r typecheck
pnpm -r test
pnpm -r build
npm run build:check
npm run ci:r2
npm run ci:r3
npm run ci:r4
# 或直接运行统一全仓门禁（已接入 ci:r4）：
npm run ci
```

---

## 6. 阶段 R5 移交就绪声明

`R0`、`R1`（含 `R1.1`）、`R2`（含 `R2.1`）、`R3`（含 `R3.1`）与 **`R4`（`R4-0`～`R4-3` + `R4.1` 整改收口）** 已全部闭环：全部 CPU、功能、安全、协议、隔离与完整 `32×32 6.0 s` 扫掠硬门限均在无放宽前提下实测通过，`ci:r4` 已正式接入根 `npm run ci` 与 GitHub Actions；依赖实体 GPU 的墙钟指标已按契约 `v5.3` §13 如实标注 **`DEFERRED_NO_HW_GPU`** 留待实体 GPU 参考机补测。现正式解除 `NO-GO for R5` 并放行 **阶段 R5（Tauri v2 桌面端宿主、PWA 离线能力、Node LTS 切换解耦与 `v0.8.0` 架构切换收口）**：

- `apps/web` 与 `packages/{protocol,renderer,oscilloscope}` 已完全模块化，所有扫掠结果注册、回放、自检与配置更新均严格经正式 `PhysicsBackend` 协议通道串行流转，可直接接入 `apps/desktop`（Tauri v2 + `rayon` 原生扫掠通道与原生文件对话框 / 独立副屏示波坞）；
- 现有 `v0.8.0` 单文件构建链（`index.html`、`src/js/*`、`tools/build.mjs`、`npm run build:check`）及全部黄金向量仍保持完好，待 `R5-3` 统一执行归档切换与 `Node 22.22.1 → 新一代 LTS` 工具链解耦。
