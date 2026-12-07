# Formula Simulator R4 阶段门禁可行性与契约校准预审备忘录

> 审阅日期：2026-12-01（Asia/Shanghai）  
> 审阅前提：忽略工作区未提交改动，假设 `R3 / R3.1` 全部出口门禁按 [`r3.1-remediation-plan.md`](../../plan/r3.1-remediation-plan.md) 收口通过  
> 对照基线：[`rust-webgpu-refactor-plan.md`](../../plan/rust-webgpu-refactor-plan.md)（`v5.2`）、[`contracts.v5-nextgen.md`](../../plan/contracts.v5-nextgen.md)（`v5.2`）、[`r1-rust-wasm-stage-report.md`](../../plan/r1-rust-wasm-stage-report.md)、[`r2-asset-pipeline-stage-report.md`](../../plan/r2-asset-pipeline-stage-report.md)  
> 文档用途：暂存 `R4` 门禁可行性审阅结论与校准草案；**已于 `R4-0`（`d6e4338`）全部并入 `contracts.v5-nextgen.md`（`v5.3`）与主册，并于 `R4.1`（2026-12-02）完成全量门禁真测闭环（见 [`r4.1-remediation-plan.md`](../../plan/r4.1-remediation-plan.md)）**

---

## 1. 结论摘要与施工时序建议

经交叉核对重构主册、冻结契约 `v5.2` 与当前已交付的 `fs01-wasm` / `@fs01/protocol` / `@fs01/asset-pipeline` / `@fs01/renderer` 实测数据，`R4`（SolidJS 工作台、GPU 示波器与双参数 Carpet Plot）存在：

- **4 项「物理/算术不可行或契约自锁」硬阻断项（`R4-G01` ～ `R4-G04`）**：若不按契约 §14.2 先行校准，在 `60 Hz` 标准显示器 / 无头 CI、`122,484 B` 现行 WASM 体积、`contract-drift.test.ts` AST 漂移守卫及 `instance.rs` 步数锁下**无法在不作弊的前提下诚实通过**；
- **4 项「统计口径过严或跨阶段误伤」高风险项（`R4-G05` ～ `R4-G08`）**：存在测量范围歧义、满缓冲 `~30 MB` 未压缩 CBOR 主线程/缓存爆破风险，以及 `R2/R3` 既有门禁对 `R4` 合法功能的误杀。

**建议推进顺序**：
1. 先保持 `v5.2` 不变，独立完成 `R3.1-1` ～ `R3.1-6` 收口；
2. 在启动 `R4-1` 业务编码前，遵循 [`contracts.v5-nextgen.md`](../../plan/contracts.v5-nextgen.md) §14.2（仿照 `R1.1-0` 与 `R2-0`），单独设立前置批次 **`R4-0`**：将下述校准建议正式合入 `contracts.v5-nextgen.md`（升至 `v5.3`）与 `rust-webgpu-refactor-plan.md`，同步演进 `@fs01/protocol` 公开接口并通过 `contract-drift.test.ts`；
3. 在自洽的新契约护栏下依次推进 `R4-1`、`R4-2`、`R4-3`。

---

## 2. 不可行或契约自锁门禁详单（`R4-G01` ～ `R4-G04`）

### `R4-G01`（不可行 / 指标混淆）：R4-2 示波器 `10 s rAF p95 <= 8.33 ms`（`120 Hz`）与 VSync 锁频及软光栅冲突

- **现行冻结表述**：
  - 主册 §4 `R4-2`：`6,000 帧满缓冲 + A/B 同屏缩放拖动保持 120 Hz（10 s rAF p95 <= 8.33 ms、long task = 0）`
  - 契约 §13 `示波器`：`6000帧+A/B同屏120 Hz | 10 s rAF p95<=8.33 ms、long task=0`
- **不可行根因**：
  1. **混淆了「单帧绘制耗时预算」与「浏览器 `rAF` 回调间隔」**：`requestAnimationFrame` 受显示合成器 VSync 锁频。在所有 `60 Hz` 标准显示器及仓库标准无头 Chrome 启动参数（[`tools/browser-runner.mjs`](../../../tools/browser-runner.mjs#L117-L134)）下，`rAF` 天然锁定在 `~16.67 ms/帧`（[`r1-rust-wasm-stage-report.md`](../../plan/r1-rust-wasm-stage-report.md#L62) 已实测 `2,145 ms / 130 帧 ≈ 16.50 ms/帧`）。哪怕示波器自身绘制仅需 `0.1 ms`，`rAF` 帧间隔 `p95` 仍恒为 `~16.7 ms > 8.33 ms`，在 `60 Hz` 显示器与默认无头 CI 上 **100% 必败**。
  2. **同页 3D 视口与跨 Worker `seekReplay` 开销叠加**：R4-2 要求“游标双向定格重建 3D 姿态”，拖动游标需跨 Worker 调 `seekReplay`（触发 WASM scratch `Sim` 重建、悬架牛顿反解与特效清场）并驱动同页 21-Pass WebGPU 3D 场景重绘；在无头 WSL2 `SwiftShader` 软光栅下，软件光栅回压单帧可达数十至数百毫秒。
- **建议校准口径**：
  - **示波器单帧渲染预算（硬阻断）**：`6,000` 帧满缓冲 + A/B 同屏缩放拖动下，示波器自身每帧 CPU 提交耗时 **`p95 <= 2.0 ms`**（有硬件 GPU 时间戳时同步验示波器 GPU 耗时 **`p95 <= 1.5 ms`**，确保具备充足 `120 Hz` 帧预算余量），且主线程 **`long task (> 50 ms) === 0`**；
  - **宿主帧率稳定性**：实体 GPU 参考机下维持宿主原生刷新率不掉帧（`60 Hz` 屏 `rAF` 间隔 `p95 <= 18.5 ms`；具备 `120 Hz` VSync 的实体参考机单列验证 `p95 <= 9.5 ms`）；无头 `SwiftShader` 软件光栅环境仅考核单帧纯 CPU 数据准备耗时与 `long task === 0`，豁免墙钟 `rAF` 间隔。

---

### `R4-G02`（不可行 / 跨端倒挂）：Web 首屏冷启动 `TTI <= 220 ms` 严于桌面端且低于冷编译物理下限

- **现行冻结表述**：
  - 主册 §5：首屏冷启动可交互时间 `Web <= 220 ms / Tauri 桌面 <= 300 ms`（阻断阶段：`R4 / R5`）
  - 契约 §13 `Web TTI`：`本地/高速网冷启动<=220 ms | navigationStart到首个有效3D帧、输入绑定和Worker ready后的fs01-app-ready`（§13 明确冷启动禁止预热）
- **不可行根因**：
  1. **跨端预算倒挂**：共用同一套 WebGPU 渲染器与 `PhysicsWorker`、且直接读取本地资源的 **Tauri 原生桌面端允许 `<= 300 ms`**，而多了 HTTP 拉取与浏览器冷启动开销的 **Web 端却被限制在 `<= 220 ms`**。
  2. **冷启动关键路径物理下限远超 `220 ms`**：从 `navigationStart` 到“首个有效 3D 帧 + Worker ready”必须完成：
     - Three.js r180 `three/webgpu` + TSL 节点编译器 + SolidJS 主包冷解析与模块求值（`~50–90 ms`）；
     - R2 离线资产加载解码（[`packages/renderer/src/assets.ts`](../../../packages/renderer/src/assets.ts#L464-L534) 当前还是串行等待：GLB Meshopt 解码 → `DecompressionStream('gzip')` 解压 `6.00 MiB` `studio-env.bin` → 启动 BasisU WASM Worker 池转码 20 张 `.ktx2` 共 `9.09 MB` BC7/BC3/BC1 纹素，仅 BasisU Worker 初始化与 UASTC+Zstd 转码即需 `~60–140 ms`）；
     - WebGPU 适配器/设备初始化 + 首帧 **21 个 RenderPass / 49 条 WGSL 渲染管线冷编译**（实体桌面 GPU 冷态 `~120–350 ms`，无头 SwiftShader 下 `> 1,000 ms`）；
     - 主线程编译 `269 KB` `.wasm` 并启动 `PhysicsWorker` 完成首次静力求解（`~25–60 ms`）。
     即便在 R4 并行化 `assets.ts` 的 GLB / 环境 / KTX2 加载，实体 GPU 上真冷启动物理下限仍约 **`380–650 ms`**。
- **建议校准口径**：
  - 施工侧同步将 `loadR2Assets()` 中的 GLB、`studio-env.bin` 与 `KTX2Loader` 改为并行流水线；
  - 门禁拆分为两级里程碑：
    1. **`fs01-shell-ready`（SolidJS 工作台可交互 + `PhysicsWorker` `BackendReady`）**：本地高速网冷启动 **`p95 <= 220 ms`**；
    2. **`fs01-app-ready`（含 20 张 KTX2 转码 + WebGPU 首帧 TSL 管线编译并输出首个有效 3D 帧）**：实体 GPU 参考机**冷启动 `<= 600 ms`、热缓存重载 `<= 250 ms`**（无头 `SwiftShader` 软光栅标记 `DEFERRED_NO_HW_GPU` 豁免绝对冷启动耗时）。

---

### `R4-G03`（算术死锁）：`fs01-wasm` `gzip <= 120 KiB` 仅剩 `396 B` 余量，无法容纳 R4 必补内核导出

- **现行冻结表述**：
  - 主册 §5 & 契约 §13：`.wasm` 经优化后 `gzip <= 120 KiB`（`122,880 B`）
  - 构建硬拦截：[`crates/fs01-wasm/build.sh`](../../../crates/fs01-wasm/build.sh#L120-L129) 超 `122,880 B` 立即 `exit 1`
- **不可行根因**：
  - 经 R1.1 剥离 `serde_json` 与 `core::fmt` 后，现行 `fs01_wasm_bg.wasm` 的 `gzip` 体积已达 **`122,484 B`**（Node `zlib` 统计为 `122,536 B`，见 [`r1-rust-wasm-stage-report.md`](../../plan/r1-rust-wasm-stage-report.md#L44)），距 `122,880 B` 红线仅剩 **`396 B`（`0.32%`）**。
  - 由于 `wasm-release` 开启了 `lto = "fat"` + `wasm-opt -Oz`，当前 [`bindings.rs`](../../../crates/fs01-wasm/src/bindings.rs) 未引用的三块 R4 必需逻辑尚未计入体积：
    1. **R4-2 `.fs01replay` 完整状态导入校验与 6,000 帧环形缓冲导出**（[`r1-rust-wasm-stage-report.md`](../../plan/r1-rust-wasm-stage-report.md#L119) 明确留待 R4-2，且契约 §9.3.2 要求外部文件回放同样在 WASM scratch `Sim` 上执行 `seekReplay`，必须补齐 `ReplaySnapshotV1` / `InputTimelineEvent` 反序列化与 `ReplayRecorder` 导出）；
    2. **R4-1 的 30 项自检弹窗**（[`crates/fs01-physics/src/selftest.rs`](../../../crates/fs01-physics/src/selftest.rs) 共 504 行 14 静力 + 16 动态自检，目前在 `crates/fs01-wasm` 零引用被死代码消除，一旦导出即增加数 KiB）；
    3. **R4-1 右栏静态调校特征卡与悬架运动学曲线导出**（固有频率、前轴侧倾刚度占比、`300 km/h` 下压力、四角水平基准载荷 `levelLoads`、`±30 mm` 运动比扫掠 `suspKinematicsSweep`）。
- **建议校准口径**（二选一，推荐方案 A）：
  - **方案 A（推荐，保持单模块简洁架构）**：在 `R4-0` 按新增 `selftest` + `.fs01replay` + 静态特征导出的真实增量，将 `.wasm` 单包预算校准至 **`gzip <= 144 KiB`（`147,456 B`）**，保留 `build.sh` 硬阻断；
  - **方案 B（双包按需拆包）**：维持核心实时物理包 **`gzip <= 120 KiB`** 不变，允许将非首屏冷路径（30 项自检弹窗 + `.fs01replay` 文件编解码器）编译为独立按需加载辅助 WASM 包（`gzip <= 48 KiB`）。

---

### `R4-G04`（契约与实现自锁）：R4-3 `sweepApply` 与前台实时运行态互斥，且冻结 `PhysicsBackend` 缺失 4 条数据通道

- **现行冻结表述与代码约束**：
  - 主册 §4 `R4-3`：后台并行执行**指定工况**，支持悬停读数与**点击热力图任意格点一键 `sweepApply` 套用**；门禁要求**扫掠运行期间前台 3D 视口零掉帧**且**未修改状态下 `sweepApply` 后单次实跑与该格逐位一致**
  - 契约守卫：[`contract-drift.test.ts`](../../../packages/protocol/test/contract-drift.test.ts#L148-L163) 与 [`schema.test.ts`](../../../packages/protocol/test/schema.test.ts#L31-L34) 将 `contracts.v5-nextgen.md` 中的 TS 类型与 `PhysicsBackend` 14 个方法名逐字锁死
- **自锁根因**：
  1. **R4-3 `sweepApply` 在实时工作台中必抛 `E_STALE_REVISION` / `E_SWEEP_INVALID`**：
     - [`crates/fs01-wasm/src/instance.rs`](../../../crates/fs01-wasm/src/instance.rs#L1056) 额外锁死了未写入契约 §10.3 的条件 `self.sim.step_count == completed.base_effective_step`（[`L1757-L1765`](../../../crates/fs01-wasm/src/instance.rs#L1757-L1765) 单测明确步进 5 步即判过期）。而 [`physics.worker.ts`](../../../crates/fs01-wasm/../../apps/web/src/workers/physics.worker.ts#L43-L58) 只要未暂停就会以 `60 Hz` 持续推进 `step_count`——用户跑完扫掠悬停看图再点击任意格点，**100% 报错 `E_STALE_REVISION`**。
     - 契约 §10.2 强制要求扫掠激励 `startTime === 0 && loop === false`（禁止隐式 rebase），而 §10.1 与 [`instance.rs`](../../../crates/fs01-wasm/src/instance.rs#L1281) 又要求 `request.base.input == live.current_input`。实时运行态（`sim.time > 0`）下用户在扫掠弹窗选择“指定工况”（如 `aeroHeavyBrake` / `kerbStrike`）无法同时满足两条规则，除非扫掠前强行重置并冻结前台实时车——但这又直接破坏当前实时实验缓冲，并使“扫掠期间前台实时仿真不掉帧”退化为静止画面重绘。
  2. **`PhysicsBackend` 冻结 14 方法缺失 4 条 R4 必需跨线程通道**：
     - **缺 `.fs01replay` 导出 / `Pin A` 6,000 帧快照与时间线读取接口**（`captureSnapshot` 仅返回单时刻且 §8.3 禁止热路径调用）；
     - **缺 `100 Hz` 连续无损示波采样流**（Worker `60 Hz` `publishLatest` 仅写单槽最新帧，在 `1× / 2×` 倍速下会跳过 40%–70% 的 `100 Hz` 采样边界，导致主线程示波器丢帧、成绩单 `cplvN`/`bottomMs` 失准；且 `openReplay` 返回的 `ReplaySessionInfo` 不含文件内 6,000 帧波形序列）；
     - **缺 `view.playbackRate`（`0.05×–2×`）倍速控制接口**（`configure` 仅接受 `spec/setup/condition`，而步进墙钟在 `physics.worker.ts` 内部）；
     - **缺 30 项自检（`runSelfTests`）与静态调校特征 / 运动学扫掠查询接口**（契约 §13 要求主线程物理占用 `0 ms`，16 项动态自检与静态求解摘要必须走 Worker）。
- **建议校准口径**：
  1. **解耦扫掠工况输入与实时步数锁**：允许 `SweepRequestV1.base.input` 由扫掠工作台独立指定 `startTime = 0, loop = false` 的目标预设工况（不再强制等于实时 `sim.current_input`，`experimentConfigHash` 相应按 `request.base` 计算）；移除 `instance.rs` 中多余的 `step_count == base_effective_step` 与 `current_input` 相等限制——只要 `revisions` 与 `physicsConfigHash`（即 `spec/setup/condition`）自扫掠发起后未被修改，`sweepApply` 即原子写入两轴参数、重置至 `t = 0` 并按 `request.base.input` 执行同构配平与单次实跑（保持与该格逐位一致）。
  2. **升级契约次版本扩充 `PhysicsBackend` 与 `100 Hz` 采样环**：
     - 在 SAB / Transferable 帧传输之外，增加定长无锁 **`100 Hz` 示波遥测采样环形队列（或批量增量拉取通道）**，确保任意倍速（`0.05×–2×`）下 `packages/oscilloscope` 100% 无损接收每个采样边界数据；
     - 为 `PhysicsBackend` 正式增补：`setPlaybackRate(rate)`、`exportReplay()`（支持直接产出二进制 `.fs01replay` 或结构化包供 `Pin A` / 文件保存）、`readReplaySeries(replaySessionId)`（供文件回放载入波形与成绩单）、`runSelfTests(expected?)` 及在 `BackendReady` / `ConfigAck` 中附带 `staticFeatures`（含 `levelLoads` 与运动学曲线）。

---

## 3. 过于严苛或跨阶段误伤门禁详单（`R4-G05` ～ `R4-G08`）

### `R4-G05`：R4-3 全工作台负载下 `Web 4-Worker 32×32 <= 2,200 ms` 叠加 `droppedFrames === 0`

- **现行冻结表述**：主册 §4 `R4-3` / §5 & 契约 §13：`Web 4-Worker <= 2,200 ms，扫掠运行期间前台 3D 视口零掉帧（dropped frame = 0）`。
- **严苛根因**：R1.1 在**无 3D 场景、无实时 `PhysicsWorker`、无 SolidJS UI、`NOOP_SWEEP_SINK` 零热力图重绘**的空白页上，6C/12T 参考机（`Ryzen 7 8700G`）已跑出 **`2,145.12 ms`**，仅剩 **`54.9 ms`（`2.5%`）** 余量。进入 R4-3 后，同一颗 6 物理核 CPU 还需并发运行 WebGPU 21-Pass 渲染、实时 `PhysicsWorker`、`60 Hz` 遥测 UI 与 `1,024` 次 `onCell` 等高线热力图重绘，总耗时必然突破 `2,200 ms`；且无头 `SwiftShader` 多线程 CPU 光栅会与 4 个 WASM Worker 争抢全部物理核，`droppedFrames === 0` 在软光栅下必挂、在实体 GPU CI 下也极易因单次系统调度抖动偶发假红。
- **建议校准口径**：
  - 保留 `<= 2,200 ms`（`droppedFrames === 0`）作为 `test-wasm-browser.mjs` 纯 `SweepWorkerPool` 内核基准门禁；
  - R4-3 **完整 3D 工作台并发扫掠门禁**单列为：6C/12T 实体 GPU 参考机总耗时 **`<= 2,800 ms`**（或允许自适应 `3-Worker` 为前台渲染留核），前台 `rAF` 帧间隔 **`p95 <= 20.0 ms`、`long task (> 50 ms) === 0`**（允许全过程 `> 33.4 ms` 偶发帧 `<= 2` 帧）；无头 `SwiftShader` 软光栅仅考核功能正确性与主线程 `long task === 0`。

---

### `R4-G06`：R4-1 主线程遥测刷新 `<= 0.3 ms/帧（Performance trace，报告 p95/p99）` 口径歧义

- **现行冻结表述**：主册 §4 `R4-1` / 契约 §13：`60 Hz 遥测<=0.3 ms/帧 | Performance trace，报告 p95/p99`。
- **严苛根因**：
  - 若直接截取浏览器整帧 `AnimationFrame` trace，会混入 Three.js 提交（`3.2–4.9 ms`）、`Transferable` `postMessage/recycle` IPC（`~0.1–0.25 ms`）以及约 80 个遥测数值、载荷条 `transform` 与 3D 浮动标注投影触发的浏览器 `Recalculate Style + Layout`（`~0.15–0.45 ms`）；
  - 即便用 `performance.mark/measure` 仅包裹 SolidJS 信号更新，单次 V8 新生代 Scavenger 微 GC 或 WSL2 调度切片（`0.4–1.0 ms`）也会使 `p99` 超过 `0.30 ms`。
- **建议校准口径**：明确仅统计 `performance.mark('fs01-ui-telemetry-start/end')` 包裹的**纯主线程遥测 Signal 同步脚本耗时**（不含 3D 渲染提交、示波器 WebGL/WebGPU 绘制与浏览器异步 Layout），在预热 30 帧后采样 300 帧，以 **`median <= 0.15 ms`、`p95 <= 0.35 ms`** 作为阻断门限，同时报告 `p99` 与 `max` 供诊断参考（不作硬阻断）。

---

### `R4-G07`：R4-2 满 `6,000` 帧未压缩 CBOR `.fs01replay` 体积对 `long task = 0` 与响应缓存的冲击

- **现行冻结表述**：契约 §8.4 / §9.4 / §13：`.fs01replay` 保存 `FS01RPL5` + 未压缩确定性 CBOR（每个样本含完整嵌套 UTF-8 键名的 `ReplaySnapshotV1`、所有数值固定 9 字节 `float64`，外加 `1,392 B` 二进制帧）；同时要求示波坞 `long task = 0`、单会话缓存 `<= 128` 条、堆内存斜率达标。
- **严苛根因**：
  - 单帧 `ReplaySampleEnvelopeV1` 编码后约 `4.6–5.6 KB`，满 `6,000` 帧（`60.0 s`）单文件高达 **`~28–34 MB`**（约 72 万个 UTF-8 Map 键 + 60 万个 `float64`）；
  - 若在主线程同步编解码 CBOR、拼接 6,000 行 `.csv`，或按 [`worker-client.ts`](../../../packages/protocol/src/worker-client.ts#L223-L226) 现状不带 `transfer` 列表结构化克隆 `30 MB` `ArrayBuffer`，单次主线程阻塞必达 `100–400 ms`，直接违反 `long task = 0`；
  - 若导入/导出走 [`worker-runtime.ts`](../../../packages/protocol/../../apps/web/src/worker-runtime.ts#L48-L107) 普通 `MAX_CACHED_RESPONSES = 128` 幂等缓存，会滞留数十 MB 大对象导致内存爆表。
- **建议校准口径**：
  1. 允许 `.fs01replay`（或新增 `v1.1` minor 魔数/标志位）在确定性 CBOR 外层包裹与 `studio-env.bin` 同规的确定性 RFC 1952 `gzip`（可将 `~30 MB` 高度重复键名的 CBOR 压至 `~2–4 MB`），或明确全部编解码及 `.csv` 格式化必须在 Worker 内完成并通过 `Transferable` `ArrayBuffer` 移交主线程；
  2. `openReplay` / `exportReplay` 等大载荷二进制请求在 `PhysicsWorkerClient` 与 `PhysicsWorkerRuntime` 中强制使用 `Transferable` 并**绕过 128 条幂等响应缓存**；
  3. `long task = 0` 明确针对“6,000 帧满缓冲实时滚动、A/B 缩放拖动与游标检视”交互环路；文件导入/导出的系统文件句柄落盘瞬间单列考核“Worker 异步处理，主线程单任务阻塞 `< 50 ms`”。

---

### `R4-G08`：R3 全局 `Canvas2D === 0` CDP 钩子与 R2 `pnpm-lock.yaml` 资产哈希锁的跨阶段误伤

- **现行冻结表述与代码约束**：
  - [`r3.1-remediation-plan.md`](../../plan/r3.1-remediation-plan.md#L249)（`R3-F20`）：CDP 探针拦截全局 `HTMLCanvasElement.getContext('2d')`、`OffscreenCanvas.getContext('2d')`、`toDataURL`、`toBlob` 并强判 `=== 0`；
  - 主册 §4（[`rust-webgpu-refactor-plan.md`](../../plan/rust-webgpu-refactor-plan.md#L249)）：“在 `R3`、`R4` 推进期间……不在功能批次中重刷双轨资产哈希”；但 [`packages/asset-pipeline/src/common.mjs`](../../../packages/asset-pipeline/src/common.mjs#L92) 将根 `pnpm-lock.yaml` 纳入了 `computeSourceHash()`。
- **误伤根因**：
  1. 契约 §12.2 原意仅禁止**“启动期运行 Canvas 2D 生成 3D 场景贴图”**。若 R4 / R5-2 E2E 直接复用 R3 的全局 `canvas2dContexts === 0` / `toBlob === 0` 断言，会直接封杀 R4 合法迁移的**工程截图海报导出**（原 [`src/js/40-app.js`](../../../src/js/40-app.js#L481-L525) `exportScreenshot`，注：因 R3 关闭了 `preserveDrawingBuffer`，R4 导出海报须在同一次渲染回调或 `copyTextureToBuffer` 中按需采样）、右栏 `#kinematicsCanvas` 2D 曲线或示波器 SDF/文字图集生成；
  2. R4 新建 `packages/oscilloscope` 与安装 `solid-js` / `vite-plugin-solid` 必改根 `pnpm-lock.yaml`，若不更新 [`manifest.v1.json`](../../../packages/asset-pipeline/assets/manifest.v1.json#L36) 的 `sourceHash`，`npm run ci:r2` 将立即失败。
- **建议校准口径**：
  1. E2E `Canvas2D` 零烘焙门禁精确限定为 **`packages/renderer` 3D 材质/纹理上传路径 `canvas2dTextureUploads === 0` 且首屏启动期 3D 贴图 `Canvas2D === 0`**，显式豁免 UI 工程海报导出与非 3D 贴图用途的 2D 图表/文字层；
  2. 在主册 §4 补充说明（对齐 `R3.1-1` 做法）：在 `R5-3` 彻底解耦 `pnpm-lock.yaml` 之前，R4 因新增前端依赖导致 `pnpm-lock.yaml` 变化时，允许且必须在锁定的 `Node v22.22.1` 下仅同步 `manifest.v1.json` 的 `sourceHash`，同时强断言全部 22 项二进制产物（`.glb`、`.ktx2`、`studio-env.bin`）字节与 `SHA-256` 100% 不变。

---

## 4. `R3.1` 完成后并入施工文档的改动核对表（`R4-0` 清单）

待 `R3.1` 全量门禁合入后，按以下清单一次性更新施工文档与协议底座：

- [x] **`docs/plan/contracts.v5-nextgen.md`（升级至 `v5.3` / `R4-0` 校准）**
  - [x] **§8.1 / §8.3**：为 `PhysicsBackend` 与 Worker 消息增补 `setPlaybackRate`、`exportReplay`、`readReplaySeries`、`runSelfTests`、`staticFeatures` 载荷及 `100 Hz` 示波采样环读取契约；规定大载荷二进制消息强制走 `Transferable` 且不进 `MAX_CACHED_RESPONSES = 128` 缓存；
  - [x] **§9.4**：明确 `.fs01replay` Worker 流式编解码 / 可选确定性 `gzip` 封装及 `Transferable` 导入导出规范；
  - [x] **§10.1–§10.3**：允许 `SweepRequestV1.base.input` 独立指定 `t = 0` 非循环预设工况；明确 `sweepApply` 前置条件仅校验 `revisions` 与 `physicsConfigHash`（`spec/setup/condition` 未变），移除未文档化的实时 `step_count` 与 `live.current_input` 相等锁；
  - [x] **§12.2**：明确 `Canvas2D === 0` 门禁作用域仅限 3D 场景纹理烘焙/上传，豁免 UI 截图海报导出与非 3D 图表文字层；
  - [x] **§13 / §14.3**：更新 `WASM 体积`（`<= 144 KiB` 或主从拆包）、`Web TTI`（`shell <= 220 ms` / 实体 GPU `app-ready` 冷启 `<= 600 ms`、热启 `<= 250 ms`）、`主线程 UI`（纯遥测 Signal 段 `median <= 0.15 ms, p95 <= 0.35 ms`）、`示波器`（单帧提交 `p95 <= 2.0 ms` + `long task === 0` + 宿主原生帧率）、`Web 工作台并发扫掠`（`<= 2,800 ms` + 实体 GPU `rAF p95 <= 20 ms`）及软光栅 `SwiftShader` 分级豁免条款。
- [x] **`docs/plan/rust-webgpu-refactor-plan.md`**
  - [x] **§4 阶段 R4 表**：插入 `R4-0` 契约与协议底座校准批次，同步更新 `R4-1`、`R4-2`、`R4-3` 出口验收门禁措辞，并补注 `pnpm-lock.yaml` 变动时同步 `manifest.v1.json#sourceHash` 的操作细则；
  - [x] **§5 定量门禁对照表**：将标题更新为 `v5.3 校准基线`，同步刷新 Web TTI、WASM 体积、Web 并发扫掠、主线程遥测 UI 与示波器门禁栏。
- [x] **`docs/README.md`**
  - [x] 将本审阅备忘录与更新后的 `v5.3` 契约归档编入文档索引。
