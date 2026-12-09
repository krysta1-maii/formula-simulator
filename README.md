# Formula Simulator · FS-01 桌面动态实验台

`v0.11.1`（基于 `v0.11.0` 三状态机正交化、第一性原理外侧五杆导向 + 中轴面可移车内弹减黑盒物理底座、原子约束超图与一维局部可行截面、内生收敛周期时长 `T(u)`、全天球坐标网格实验台与全界面「固定目标 · 激活即对齐」双通道胶囊架构，完成全面审查整改与工程真值门禁闭环）：面向 **2026 FIA F1** 的桌面工作站优先（Desktop-First `>= 1280×800`）、离线优先、跨平台车辆动力学工程实验台（**全天球精密坐标网格与四轮激振靶盘 + 四边界激励编排 + 固定目标过程播控栏 + 84-f64 纵向多栏示波器 & 跨调校预设 3D 联动对比 + 21 轴双参调校热力图室**）。采用 **Rust/WASM + Tauri v2 `rayon` 多核双宿单源物理核（`FS02` `EpisodeBundleV2` 容器 + `FS01RPL6` 去重回放）+ Three.js r180 WebGPU/TSL 单源硬点纯只读观测渲染管线 + 确定性离线资产（`.glb`/`.ktx2`）+ SolidJS 三状态机正交桌面工作台 + PWA 两代哈希离线缓存**，以 Windows / Linux / macOS 原生桌面软件为旗舰形态，同时保留本地浏览器直连与无头 CDP 自动化验收通道。

![FS-01 v0.11.1 桌面工作站总览](docs/assets/01-overview.png)

- **权威架构与施工文档**：
  - **`v0.11.0` 三状态机正交化、第一性原理物理底座与 UI 状态对齐施工计划（`M0`–`M6` 全部已交付 ✓）**：[`v0.11.0-execution-plan.md`](docs/plan/v0.11.0-execution-plan.md) · [物理状态机泛函与悬挂底座设计共识](docs/plan/physics-functional-and-suspension-foundation.md) · [镜头/播控状态机与 UI 状态对齐设计共识](docs/plan/camera-playback-and-ui-alignment-design.md)
  - **`v0.10.1` 代码审查整改与工程真值加固施工计划（`WP-1`–`WP-6` 全部已交付 ✓，35/35 闭环）**：[`v0.10.1-remediation-plan.md`](docs/plan/v0.10.1-remediation-plan.md) · [`v0.10.0` 独立代码审查报告](docs/review/v0.10.0-code-review-2026-12-07.md)
  - **`v0.10.0` 双状态机解耦与统一过程播控施工计划（`M0`–`M5` 全部已交付 ✓）**：[`v0.10.0-execution-plan.md`](docs/plan/v0.10.0-execution-plan.md)
  - `v0.9.0` 产品设计总纲与工作站重塑主册（`M0`–`M6` 已交付 ✓）：[下一代工作台设计方向](docs/plan/v2-workbench-and-sketch-direction.md) · [`v0.9.0-execution-plan.md`](docs/plan/v0.9.0-execution-plan.md)
  - **`v0.9.0` 实测产物体积与运行时基线表**：[**`docs/review/v0.9.0-performance-baseline.md`**](docs/review/v0.9.0-performance-baseline.md)
  - 跨语言二进制布局与协议（`v0.11` 规范契约 + `v6` 84-`f64` 扩展 + `FS02` `EpisodeBundleV2`）：[下一代跨语言施工契约 v5](docs/plan/contracts.v5-nextgen.md)
  - 总体物理与软件架构基线（含 **`§24` `v0.9.0`**、**`§25` `v0.10.0`**、**`§26` `v0.10.1` / `v0.10.2`** 与 **`§27` `v0.11.0` 交付记录**）：[DESIGN.md](DESIGN.md)
  - **CI 流水线、本地门禁与发版校验手册**：[docs/ci.md](docs/ci.md)
  - 全仓文档索引：[docs/README.md](docs/README.md)

> 旧单文件实现已封存于只读 Git 标签 `archive/v0.8.0-legacy`（可通过 `git checkout archive/v0.8.0-legacy` 或 `git show archive/v0.8.0-legacy:archive/v0.8.0-legacy/README.md` 查阅），永久物理真值基线锁定于 `crates/fs01-parity-cli/golden/v0.8.0/`（历史夹具转换已完全隔离于测试专用二进制 `fs01-parity-cli` 内部）。

---

## 核心特性（`v0.11.1` 三状态机正交化、第一性原理物理底座与全界面状态对齐）

- **三大严格正交的状态机 + 平级可视分析图层（`apps/web/src/domain/machines/`）**：
  - **物理状态机（`PhysicsFunctionalMachine`）**：纯确定性泛函 $\mathcal{F}: \mathcal{U} \to \mathcal{Y} \cup \mathcal{E}_{\text{infeasible}}$，唯一持有规范四块正交输入 $u = (u_{\text{vehicle}}, u_{\text{setup}}, u_{\text{boundary}}, u_{\text{excitation}})$（Clean Cut 清除 `FlatStateV08`、`Venue`、`Regime`、`turnRadiusM`、旧 17 枚举激励、`tailDurationS` 与 v1–v3 迁移链）；实行 **L1 协议结构/数学良定 $\to$ L2 2026 F1 产品包络盒 $\mathcal{B}$ $\to$ L3 物理原子约束超图 $\Omega$** 三层剪枝，配套**三级前缀单槽缓存（Stage 1 静力几何 $\to$ Stage 2 初态配平与滑块可行色带 $\to$ Stage 3 动态轨迹）**与 **`<= 64 MB / 6 轨` 精确哈希轨迹缓存**；取消 `autoSolve / isDirty / solveNow`，可行输入提交即按 `episodeEpoch` 抢占求值，不可行暂态（$u \in \mathcal{B} \setminus \Omega$）挂起 3D 视口与示波器并实时指引可行退路；
  - **镜头状态机（`CameraMachine`）**：唯一绑定渲染器回推的连续位姿快照 `CameraPoseSnapshotV1`，管理 **6 个整车标准视角（`3/4 / 前视 / 后视 / 侧视 / 顶视 / 底视`）+ 8 个机械与气动微距锚点**的 `idle / transitioning / aligned` 三态物理到位判定与 `[透视 / 正交]` 投影对齐；与平级 **`SceneOverlaysStore`**（9 项独立图层开关，持久化于 `fs01.v011.scene-overlays`）物理隔离，切图层零视角跳变、点选 3D 部件绝不抢镜头；
  - **播放控制状态机（`PlaybackMachine`）**：唯一持有主线程时间游标与走带真值 $p = (t \in [0, T], m \in \{\text{Paused}, \text{Playing}\}, \text{loop}, r, \text{focusTrack})$；支持 $T = 0$ 稳态坍缩、暂停态调参保持 $\min(t_{\text{prev}}, T_{\text{new}})$、不可行暂态强制 `Paused` 挂起与示波器事件旗标纯时间对齐（`paused && |t - t_flag| < 5 ms`）；所有播放/单步/拖拽/多预设聚焦切换均为主线程 **`O(1)` 零 Worker IPC** 寻址。

- **第一性原理悬挂底座、原子约束超图与内生收敛周期 `T(u)`（`crates/fs01-physics`、`fs01-wasm`、`fs01-parity-cli`）**：
  - **外侧五杆空间导向 + 中轴面可移车内弹减黑盒**：`suspension.rs` 从车体系 5 内硬点、5 根导向杆长、立柱系 3 外球头及中轴面弹减黑盒坐标与 `Pushrod / Pullrod` 模板圆周闭式求交 $A(q)\cos\theta + B(q)\sin\theta = C(q)$，以元件本体参数（`torsionRateF/R`、`damperRateF/R`、`arbRateF/R`、`bumpStopGapF/R`）与连杆螺套/垫片微调量经虚功投影求力，并由 `TrackGeometrySnapshot` 单源下发驱动前端渲染与 `6×6 Plücker` 静定杆力；双轨验证分层护航——其一为锁定 `40409d5c` 锚点的 `v0.8.0` 归档黄金真值锁（经隔离兼容适配器 `legacy_v08.rs` 覆盖 75 份归档黄金文件、六组 **`3,404,178` 项比较 `0` 分歧**），其二为面向 `v0.11` `PhysicsInputV1` 出厂主路径的 **`verify-v11-canonical` 27 项规范核验**（覆盖五杆悬挂 `suspension_build_from_spec`、`curve.rs`、`feasibility.rs`、内生 `T(u)`、`FS01RPL6` 往返/畸形包拦截与 `FS02` 跨次逐位确定性），并叠加 **30/30 内置物理自检全通**；
  - **原子约束超图与离散一维局部可行截面（`feasibility.rs`）**：通过 26 位变量依赖掩码剪枝与 `17` 点粗扫（高速配平启用相邻点牛顿暖启动）+ `4` 步二分精修，在离散提交瞬间输出各参数一维局部可行色带 $I_k^{\text{local}}$ 及高阶耦合深水区的最佳减压落点 $x_k^*$ 与关联冲突参数列表；
  - **动力学内生周期时长 `T(u)`（`episode.rs`）**：取消手填 `tailDurationS`——无激活激励走 `SteadyPoint`（$T = 0, N = 1$）；动态激励跨过 $T_{\text{exc}}$（或距离域刹停时刻 $t_{\text{stop}}$）后自动进入准稳态监测，连续驻留满 `0.25 s` 即收敛定格并记录 `settlingTimeS`；触发不可逆失控保留 `0.5 s` 观察窗后标记 `departed_cutoff`，未收敛至衰减上限 `5.0 s`（全局兜底 `60.0 s`）标记 `unsettled_tail_cap`；多预设对比自动对齐至 $\max_k T_k$；
  - **双宿同构与容器协议**：Web WASM Worker 与 Tauri v2 `rayon` 原生宿主共享 `FS02` `EpisodeBundleV2` 与 `FS01RPL6` 去重存档协议，严守 `144+30`（`174 × f64`）渲染帧与 `84 × f64` 100 Hz 遥测布局（`wasm_bg.wasm` gzip 严守 `<= 512 KiB`）。

- **全天球精密坐标网格实验台与 WebGPU/TSL 单源渲染引擎（`packages/renderer`、`packages/asset-pipeline`）**：
  - 彻底移除不透明厚重混凝土地台，升级为 TSL 程序化**精密工程坐标方格基准面**（上半球承接柔和接触阴影，下半球 $y_{\text{eye}} < 0$ 完全通透零遮挡）+ **四轮薄型半透/线框激振靶盘**；全面解锁全天球极角 $\phi \in [0.002, \pi - 0.002]$ 车底文丘里底板与扩散器仰视（`near = 0.025 m, far = 60 m` 防微距削穿）；
  - 删除前端重复硬编码坐标表，外露叉臂/推拉杆/横拉杆、车内弹减黑盒 `internalKit`、`6×6 Plücker` 拉压杆力层与 **零 `THREE.Raycaster` 17-OBB 解析拾取** 全部统一绑定单源 `TrackGeometrySnapshot`；保留 ① 弹性储能层（外悬不淡化、`thermalMix` 严格门控）与 ② 六杆静定拉压层，以及 `GraphicsSettingsModal` 五档画质预设与 `17/17` 受控文件（14 张 `.ktx2` + `.glb` + `studio-env.bin` + `manifest.v1.json`）`SHA-256` 确定性离线资产。

- **双通道可行域调参器与全界面「固定目标 · 激活即对齐」桌面工作站（`apps/web`，五层单向依赖零违规）**：
  - **顶栏（`TopInstrumentBar`，`v0.11.1`）**：呈现品牌版本（`v0.11.1`）、全字段对齐的车辆调校/激励编排预设选择器、失控/不可行告警灯、数据存取下拉（`.fs01replay`/`.csv`/桌面端 `.parquet`/海报 PNG）、30 项物理自检、`[台架主工作区 | 双参热力图室]` 切换与 `⚙ 图形画质` 入口，在 `1280px` 下单行从容排布零溢出；
  - **左上 3D 台架与固定目标播控栏（`RigStagePane` + `TimelineTransportBar`）**：镜头栏提供 **整车 6 标准视角（含 `底视`）+ 8 锚点微距检视器（呈现 `idle / transitioning / aligned` 三态）+ `[透视 / 正交]` 双态分段胶囊**；底沿 `TimelineTransportBar` 取消 `[↻ 重算] / [⚡ 自动]`，统一为 **`[⏸ 暂停 / ▶ 播放]` 分段胶囊**、对齐高亮 **`[⏮ t=0]`**、**`0.1x / 0.25x / 0.5x / 1x / 2x` 固定目标倍速胶囊组**、区分激励段与内生收敛尾段的进度条及 `t_settle / 余振未收敛 / 失控终止 / 物理未闭合挂起` 状态徽章；
  - **左下双通道离散调参台（`BottomLeftBench` + `NumericScrubber` + `FanCurveEditor`）**：每个参数提供**显式可直输数值输入框**（`Enter` / `blur` 提交、方向键步进）与**独立松手提交滑块轨道**（拖拽全程 `0` 物理调用、左键 `pointerup` 提交），轨底实时渲染一维局部可行色带、斜纹禁区与深水区最佳减压落点 $x_k^*$，并支持一键定位关联冲突参数子系统；物理不可行暂态下，左上 3D 视口与右侧示波器同步呈现半透置灰挂起遮罩与违规诊断条。

- **右侧全高纵向多栏示波器 & 21 轴双参热力图室（`packages/oscilloscope`）**：
  - WebGL2 硬件加速 **`60.0 s / 6,000` 帧** 100 Hz 纵向多栏同步示波栈（1～6 栏、`MAX_TRACES = 16`），支持 `setSuspended(boolean)` 不可行暂态半透置灰挂起、激励有效段与自动收敛衰减段标尺（展示 `settlingTimeS` 或截断原因）、2～4 套调校预设 3D 联动对比、`Δ` 差值、纯时间对齐高亮的 `★ 极值 / ⚠ 已失控` 事件旗标，以及底部可收纳 `2×2 呼吸摩擦圆 ↔ 整车 G-G 包络图`；
  - 平级 **双参调校热力图室（`CarpetSweepWorkspace`）** 完整映射 `SetupV1` 全部 **21 个数值调校轴**，支持 `16×16 / 24×24 / 32×32` 网格、Viridis/Turbo 热力图 + Marching Squares 等高线与点击格点原子 `sweepApply`。

- **PWA 延迟离线与 Tauri v2 混合桌面端（`apps/web/src/platform/`、`apps/desktop`）**：
  - Web 端在 `fs01-app-ready` 后空闲延迟注册 Service Worker，确定性预缓存全部本地产物（含 14 张 `.ktx2` 纹理与两代不可变哈希 chunk 平滑升级缓冲）并保持 `COOP/COEP/CORP` 跨源隔离与 `SharedArrayBuffer`；
  - Tauri v2 桌面端提供原生 `rayon` 多核后台扫掠与多预设周期求解（`InvokeResponseBody::Raw` + 按 `episodeEpoch` 取消令牌）、原生系统文件对话框与原子写盘（`.fs01replay`/`.csv`/`.json`/`.parquet`）及最小 `1280×800` 桌面窗口配置。

![v0.11.0 桌面工作站、固定目标过程播控栏与图形画质弹窗](docs/assets/15-nextgen-workbench.png)

![右侧全高多栏示波器、跨调校预设二进制对比与 G-G 包络](docs/assets/16-nextgen-oscilloscope.png)

![平级双参数调校响应曲面热力图（Setup Carpet Plot）](docs/assets/17-nextgen-sweep.png)

![260 km/h 高速配平、CoP 三维下压力矢量与气动流线](docs/assets/14-aero-highspeed-trim.png)

---

## 快速开始

### 环境要求

- **Node.js LTS**：`>=24.0.0 <27`（`.nvmrc` 与 GitHub Actions CI 锁定 **`24.22.1`**）；包管理器 **`pnpm@12.5.1`**。
- **Rust 工具链**：Rust stable（含 `wasm32-unknown-unknown` target 与 `wasm-bindgen-cli`）。
- **无头浏览器（可选，供 E2E 与截图）**：Google Chrome / Chromium（经原生 CDP + Node 全局 `WebSocket` 连接）。
- **桌面端构建（可选，Tauri v2）**：Linux 需 `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libsoup-3.0-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`、`pkg-config`；macOS 需 Xcode Command Line Tools；Windows 需 MSVC + WebView2。

### 构建、运行与桌面端

```bash
# 1. 安装工作区依赖
pnpm install --frozen-lockfile

# 2. 编译 Rust → WASM 物理核（含 512 KiB 桌面防呆体积守卫与 Node 冒烟）
bash crates/fs01-wasm/build.sh

# 3. 构建全部前端包与 Web 生产包（apps/web/dist，含确定性 PWA 预缓存清单）
pnpm -r build

# 4. 启动本地 Web 开发服务器（自动配置 COOP/COEP/CORP 跨源隔离头）
npm run dev

# 5. 或预览生产构建（含 PWA Service Worker 与离线能力）
npm run preview

# 6. Tauri v2 桌面端开发与单架构原生打包（deb / nsis / dmg）
cd apps/desktop && cargo tauri dev
cd apps/desktop && cargo tauri build
```

### 验证、对拍与全量 CI 门禁

完整 CI 流水线拓扑、缓存策略与分端门禁细则见 **[`docs/ci.md`](docs/ci.md)**。

```bash
# 文档链接、版本一致性与工具链护栏
npm run ci:docs

# Rust 工作区 Clippy (-D warnings) 与单元测试
npm run ci:rust
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked

# Rust 物理核双轨对拍：v0.8.0 锁定 40409d5c 锚点 75 份归档黄金文件（inspect）+ 六组旧基线差分对拍（3,404,178 项 0 分歧）+ verify-sweep + v0.11 verify-v11-canonical（27 项规范主路径校验）
npm run ci:parity

# WASM 确定性单包构建与 512 KiB 桌面防呆守卫 + Node 冒烟
npm run ci:wasm

# R2：离线资产管线单测、几何/体积/显存校验与双进程 17/17 基线 SHA-256 硬确定性复建
npm run ci:r2
# （仅当修改资产源码时显式重新烘焙受控资产：npm run build:assets）

# 全工作区类型检查、前端四包 Vitest 单测（去重已由 ci:r2 覆盖的资产单测）与生产构建
npm run ci:r3:unit

# 全量浏览器无头 CDP 门禁（WASM 浏览器 + R3 渲染器 + R4 工作站/示波器/热力图/UI 夹具 + R5 PWA 离线）
npm run ci:browser

# 也可按阶段单独执行：
npm run ci:r3            # ci:r3:unit + ci:r3:browser
npm run ci:r4            # ci:r3:unit + ci:r4:browser（workbench / oscilloscope / sweep / ui:harness）
npm run ci:r5:pwa        # 跨平台 PWA 延迟离线与断网重载门禁（10/10）
npm run ci:r5:desktop    # Linux 专用 Tauri v2 .deb 打包、xvfb-run 10 轮冷启与真宿主 E2E
npm run ci:r5            # ci:r5:pwa + ci:r5:desktop

# 统一全仓门禁（Linux 完整链路，去重编排：docs / rust / parity / wasm / r2 / unit+build / browser / desktop）
npm run ci

# 基于 apps/web/dist 自动采集并校验全部 13 张官方桌面工作站高清预览图（docs/assets/*.png）
npm run docs:capture

# 按需离线超采样烘焙 11 子系统三维工程手稿说明图至 target/sketch-plates（详见 docs/design/sketch-plate-workflow.md）
npm run sketches:bake -- --list
```

### 跨平台桌面验证矩阵（Linux / Windows / macOS）

| 宿主平台 | 本地可执行验证入口 | 实际证明边界 |
| :--- | :--- | :--- |
| **Linux** (`x86_64`) | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`<br>`cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings`<br>`npm run ci:r5:pwa`<br>`npm run ci:r5:desktop`（或 `npm run ci:r5`） | 原生 Rust/Rayon/Parquet/原子文件 I/O 单测 + `.deb` 单架构打包体积（`<= 80 MB`）与 strip 校验 + `xvfb-run` 10 轮冷启动遥测 + Linux 真宿主 WebKitGTK E2E（含二进制通道扫掠、周期求解、文件读写与 0 Service Worker 隔离）。 |
| **Windows** (`x64`) | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`<br>`cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings`<br>`npm run ci:r5:pwa`<br>`pnpm -r build && cd apps/desktop && cargo tauri build` | 原生 Rust/Rayon/Parquet/原子文件 I/O 单测 + Windows PWA/Vite 预览与离线门禁 + NSIS 单架构安装包（`*.exe`，`<= 80 MB`）打包验证；不含 Linux 专用的 `xvfb-run` / `.deb` 自动化真机门禁（需在真实 Windows 桌面交互复核安装与启动）。 |
| **macOS** (`arm64` / `x64`) | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`<br>`cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings`<br>`npm run ci:r5:pwa`<br>`pnpm -r build && cd apps/desktop && cargo tauri build` | 原生 Rust/Rayon/Parquet/原子文件 I/O 单测 + macOS PWA/Vite 预览与离线门禁 + `.dmg` 单架构安装包（`<= 80 MB`）打包验证；不含 Linux 专用的 `xvfb-run` / `.deb` 自动化真机门禁（需在真实 macOS 桌面交互复核安装与启动）。 |

---

## 工作站交互与操作

| 区域 / 操作 | 说明 |
| --- | --- |
| 分区分割线 | 拖动 3D 台架与调校工作台之间的横向分割线、左侧列与示波器列之间的竖向分割线，可实时调整三个板块的比例；方向键 ±1%、`Shift`+方向键 ±5%、`Home` / `End` 到最小 / 最大，双击恢复默认；比例自动保存并在下次启动时恢复 |
| 3D 台架画布 | 全天球左键拖动环绕观察（含下半球通透车底仰视）；滚轮以光标为中心缩放；右键/中键/Shift+拖动平移；**单击车体 17-OBB 部件**仅展开左下对应子系统调校标签，绝不触发相机跳转；右下镜头栏提供整车 6 标准视角（含 `底视`）、8 锚点微距检视与 `[透视 / 正交]` 双态分段胶囊 |
| 独立过程播控栏 | 停靠于左上 3D 台架底沿：左侧显示显式状态徽章（含 `t_settle` 收敛耗时、`余振未收敛`、`失控终止`、`物理未闭合挂起` 等）；右侧提供对齐高亮 `[⏮ t=0]`、`±10ms`、`[⏸ 暂停 / ▶ 播放]` 分段胶囊、`[🔁 循环]` 与 `0.1x / 0.25x / 0.5x / 1x / 2x` 固定目标倍速胶囊；下方为区分激励段与内生收敛尾段的进度条及 `1280px` 常驻等宽读数；对比或文件回放态自动展开 `3D 聚焦:` 切换胶囊或只读克隆/退出入口 |
| 快捷键 | `Space` 播放/暂停；`Shift+R` 回到 `t = 0`（`R` 重置至整车 3/4 视角）；`[` / `]`（或 `,` / `.`、`Alt+←/→`、`Shift+←/→`、暂停态 `←/→`）单步 `−10 ms` / `+10 ms`；`L` 切换循环/单次播放；`1–6` 切换 6 个整车标准视角（`3/4 / 前 / 后 / 侧 / 顶 / 底`）；`X` 切换车身不透明 / X 光透视；`C` 切换热力图室；`G` 打开图形画质；`Esc` 关闭弹窗 |
| 左上双浮层钮 | `[ⓘ 车辆摘要]` 查看整车静重、固有频率（升沉/俯仰/侧倾）、静载/侧倾/气动平衡尺与已覆写子系统；`[👁 图层与标注]` 切换独立平级的 9 项可视分析图层（渲染不透明车身轮廓、①弹性储能层、②六杆拉压层、部件标签、四轮载荷/胎力/CG/CoP/风洞流线），切换绝不触碰当前相机位姿 |
| 左下工作台 | `[车辆调校]` 通过 `➕` 按需展开 11 个子系统标签（含 `#FAF8F2` 手稿示意卡与双通道调参器：显式直输数值框 + 渲染一维可行色带/减压落点的松手提交滑块）；`[激励编排]` 设定顶部初始稳态边界条件（`BoundaryConditionV1`）并通过 `➕` 编排四大边界分段曲线与 `x → t` 距离预反解 |
| 右侧示波器列 | 纵向 1～6 栏同步显示 84-`f64` 物理通道与激励/衰减收敛标尺；物理不可行暂态下自动半透置灰挂起；顶部勾选 2～4 套调校预设执行二进制瞬算对比与 `Δ` 差值；点击 `★ 极值 / ⚠ 已失控` 旗标直达案发毫秒定格（纯时间对齐高亮，不改写 3D 图层）；底部切换 `2×2 呼吸摩擦圆` 与 `整车 G-G 包络图` |
| 顶栏工具 | 切换 `[台架主工作区 | 双参热力图室]`（21 轴响应曲面）、打开 `⚙ 图形画质` 游戏级渲染弹窗、运行 **30 项物理自检**、按需导出工程海报 PNG，以及读写 `FS01RPL6` `.fs01replay`/`.csv`/`.json`/`.parquet` |

---

## 动力学模型与物理内核

物理核位于 `crates/fs01-physics`：`npm run ci:parity` 执行双轨校验——先经 `inspect --golden crates/fs01-parity-cli/golden/v0.8.0` 校验锁定 **`40409d5c`** 锚点的 75 份 `v0.8.0` 归档黄金文件 `SHA-256` 完整性，由测试专用二进制 `fs01-parity-cli` 经 `legacy_v08.rs` 隔离适配执行六组旧基线差分对拍，维持 **`3,404,178` 项比较在逐列物理绝对容差内 `0` 分歧** 与 `verify-sweep` 全通；随后执行面向 `v0.11` `PhysicsInputV1` 出厂主路径的 **`verify-v11-canonical`（27 项）**，端到端核验五杆悬挂 `suspension_build_from_spec`、`curve.rs`、`feasibility.rs`、内生 `T(u)`、`FS01RPL6` 编解码与畸形包拦截及 `FS02` 跨次逐位确定性。在同平台、同编译目标与固定步长/固定随机种子下，单源 Rust/WASM 物理核保持逐位确定性可复现：

- **六自由度刚体与积分**：路面局部坐标取 `x` 向前、`y` 沿法向、`z` 向右；单位四元数积分与 `2 ms`（`500 Hz`）半隐式欧拉固定步长，2026 F1 默认整备质量 `798 kg`、轴距 `3.40 m`、前/后轮距 `1.60 / 1.51 m`、惯量 `I_xx = 259.9 / I_yy = 1328.6 / I_zz = 1167.0 kg·m²`。
- **第一性原理五杆导向 + 中轴面可移弹减黑盒**：`suspension.rs` 从车体系 5 内硬点 + 5 杆长 + 立柱系 3 球头与中轴面弹减黑盒（`Pushrod / Pullrod` 双模板闭式三角求交）编译生成单源 `TrackGeometrySnapshot`，以本体刚度/阻尼（`K_tb = 1453.94 / 1732.25 N·m/rad` 等）经虚功原理折算出力与力矩，并驱动 6×6 Plücker 六杆静定拉压力解算。
- **原子约束超图、内生收敛 `T(u)` 与四大边界激励**：载荷敏感轮胎配方（`C1/C3/C5/Inter` + 一阶松弛长度摩擦椭圆）、四轮驱动/制动分配、同伦阻尼牛顿高速直道/定弯配平器，叠加原子约束超图一维局部可行截面扫描器（`feasibility.rs`）、准稳态 `0.25 s` 驻留内生收敛时长求解器（`episode.rs`）、四大边界分段激励与 1D 直线 `x → t` 距离预反解。

![七柱台路肩冲击与多栏示波对比](docs/assets/09-dynamics.png)

---

## 自检、视觉预览与数据导出

![倾斜路面稳态载荷转移](docs/assets/02-tilt.png)

![车身 X-Ray 剖视与双层受力可视化](docs/assets/03-xray.png)

![转向机构微距视图](docs/assets/06-steering.png)

![前防倾杆微距视图](docs/assets/07-arb-front.png)

![后防倾杆与传动半轴微距视图](docs/assets/08-arb-rear.png)

![按需导出的工程遥测海报 PNG](docs/assets/04-export.png)

![30 项动力学模型自检弹窗](docs/assets/10-selftests.png)

---

## 仓库目录结构

```text
formula-simulator/
├── Cargo.toml                        # Rust Workspace（v0.11.1，含 exclude = ["apps/desktop/src-tauri"]）
├── pnpm-workspace.yaml               # 前端多包 Workspace 配置
├── package.json                      # 根脚本与 Node LTS 约束（>=24.0.0 <27，pnpm@12.5.1）
├── .nvmrc                            # CI / 参考环境锁定 Node 24.22.1
├── DESIGN.md                         # 总体设计基线、v0.8.0（§22）、扩展口（§23）、v0.9.0（§24）、v0.10.0（§25）、v0.10.1/v0.10.2（§26）与 v0.11.0（§27）
├── crates/
│   ├── fs01-math/                    # 确定性 f64 向量/四元数/V8 兼容标量数学与小规模线性求解器
│   ├── fs01-physics/                 # 2026 F1 6-DOF 物理核、五杆+弹减黑盒内核、原子约束超图与可行截面、内生 T(u) 周期求解（FS02 v2）与 FS01RPL6
│   ├── fs01-wasm/                    # wasm-bindgen 导出层、可行域截面接口、分片 Episode Job、FS01RPL6↔FS02 编解码与 build.sh
│   └── fs01-parity-cli/              # v0.8.0 锁定 40409d5c 锚点六组黄金真值对拍（legacy_v08.rs 隔离）+ v0.11 verify-v11-canonical 27 项规范主路径校验 CLI
├── packages/
│   ├── protocol/                     # v0.11 Clean-Cut 规范 Schema、L1 校验、FS02 EpisodeBundleV2、镜头 14 锚点/播控契约与漂移单测
│   ├── asset-pipeline/               # 内聚几何源、fs01-zlib.wasm、.glb / 14×.ktx2 / studio-env 离线烘焙与 17/17 基线 SHA-256 校验
│   ├── renderer/                     # Three.js r180 WebGPU/TSL 全天球坐标网格台架、单源硬点机构渲染、三态全天球镜头引擎与 17-OBB 拾取
│   └── oscilloscope/                 # WebGL2 多栏示波栈（暂态置灰、时间对齐旗标、内生收敛标尺）、摩擦圆、G-G 与 21 轴 Carpet Plot 热力图
├── apps/
│   ├── web/                          # SolidJS 桌面工作站（单向四域 + app/ 组合根 + 三大正交状态机与平级图层 Store）
│   │   └── src/
│   │       ├── app/                  # 唯一组合根（composition/workstation.ts）与依赖注入装配
│   │       ├── runtime/              # WASM 适配器、分片抢占 PhysicsWorker、SweepWorkerPool 与 episode-client
│   │       ├── domain/               # machines/（物理/镜头/播控三状态机 + 图层 + 包络盒）、replay/、sweep/、预设库与纯业务规则
│   │       ├── platform/             # Tauri 桌面 IPC/扫掠/周期求解/文件桥接与 PWA 延迟离线预缓存
│   │       └── ui/                   # 双通道调参器（NumericScrubber）与固定目标胶囊工作站组件（TopInstrumentBar/RigStagePane/TimelineTransportBar 等）
│   └── desktop/                      # Tauri v2 混合桌面宿主（原生 rayon 扫掠 + fs01_solve_episode_bundle + 文件 I/O）
├── tools/                            # 原生 CDP 自动化验证、UI 独立夹具、文档/打包守卫与 13 张官方截图采集脚本
├── .github/                          # GitHub Actions CI 工作流（workflows/ci.yml）与复用复合动作（actions/*）
└── docs/                             # 文档索引（README.md）、CI 手册（ci.md）、assets/（13 张预览图）、design/、plan/、review/ 与 archive/
```

---

## 第三方与开源许可

- **Three.js r180**（MIT License）
- **SolidJS**（MIT License）
- **Tauri v2**（MIT / Apache-2.0 License）
- **meshoptimizer / Basis Universal / KTX2** 离线编码与解码组件（MIT / Apache-2.0 License）
- **Rust Crates**（`rayon`、`arrow`/`parquet`、`flate2`/`miniz_oxide`、`serde`、`wasm-bindgen` 等，均遵循各自 MIT / Apache-2.0 许可）
