# Formula Simulator · FS-01 桌面动态实验台

`v0.13.1`（基于 `v0.13.0` 桌面单宿主双核收敛的补丁级工程加固与架构防回潮收口：新增 `direct-wasm` 多轨高频自适应时间片分片、已解内存 `EpisodeBundleV2` 零重算直出 `.csv` 与扫参二进制帧边界硬校验；通过编译期 `HARNESS_ENABLED` 默认关闭并物理摇树剥离生产包 `window.__FS01_*` 与 `HttpDevNativeSweepRunner`、收紧 Tauri CSP 并补齐 Linux/Windows 双端原生生产二进制无后门扫描；升级全部 GitHub Actions 至 Node 24 原生锁定 SHA 并建立停服 SHA 黑名单；清扫 684 项跨包零生产消费死导出，升级 5 包全图 `Lock 1` 并焊死 `Lock 10` 跨包公共导出可达锁；完整延续 Windows NSIS 与 Linux `.deb` 桌面单宿主架构、14 项生产 Rust `rayon` IPC、精简 10 导出纯 Rust `libm`/`ryu` WASM 微核与 `golden/canonical-v1` `blessedVersion = 0.13.0` 12/12 `FS02` `SHA-256` 逐字节全等闭环）：面向 **2026 FIA F1** 的桌面工作站优先（Desktop-First `>= 1280×800`）、离线优先车辆动力学工程实验台（**全天球精密坐标网格与四轮激振靶盘 + 四边界激励编排 + 固定目标过程播控栏 + 84-f64 纵向多栏示波器 & 跨调校预设 3D 联动对比 + 21 轴双参调校热力图室**）。采用 **Tauri v2 原生 Rust（`rayon`）单宿主 + 精简 10 导出纯 Rust（`libm`/`ryu`）WASM 同步微核（`FS02` `EpisodeBundleV2` 容器 + `FS01RPL6` 去重回放）+ Three.js r180 WebGPU/TSL 单源硬点纯只读观测渲染管线 + 确定性离线资产（`.glb`/`.ktx2`）+ SolidJS 三状态机正交桌面工作台**，以 Windows（NSIS）正式交付与 Linux（`.deb` / `xvfb-run`）自动化冒烟底座为核心形态，同时保留本地开发预览与无头 Chrome CDP 回归测试通道。

![FS-01 v0.13.1 桌面工作站总览](docs/assets/01-overview.png)

- **权威架构与施工文档**：
  - **`v0.13.1` 修复工程、生产无后门摇树与五包架构防回潮施工计划（`Step 0` + `PR-1`–`PR-4` 全部已交付 ✓，含远端 GitHub Actions 5/5 全绿 Run `48761262325` 与 Windows 物理真机终验签收）**：[`v0.13.1-remediation-plan.md`](docs/plan/v0.13.1-remediation-plan.md)
  - **`v0.13.0` 桌面单宿主双核收敛与精简 10 导出 WASM 施工计划（`PR-1`–`PR-5` 全部已交付 ✓）**：[`tauri-slim-wasm-execution-plan.md`](docs/plan/tauri-slim-wasm-execution-plan.md)
  - **`v0.12.1` 代码审阅整改、治病型解耦与工程治理施工计划（`Stage 1`–`Stage 4` 全部已交付 ✓，166/166 缺陷闭环）**：[`v0.12.1-remediation-plan.md`](docs/plan/v0.12.1-remediation-plan.md) · [`v0.12.0` 全面深度代码与工程审阅报告](docs/review/v0.12.0-code-review-2026-12-10.md)
  - **`v0.12.0` 新三层物理校准基线与三维机构-车体-轮胎 U 型传导施工计划（`M1`–`M4` 全部已交付 ✓）**：[`v0.12.0-execution-plan.md`](docs/plan/v0.12.0-execution-plan.md) · [物理真值新校准基线与三维传导补齐设计共识](docs/plan/physics-truth-and-coupling-design.md)
  - **`v0.11.0` 三状态机正交化、第一性原理物理底座与 UI 状态对齐施工计划（`M0`–`M6` 全部已交付 ✓）**：[`v0.11.0-execution-plan.md`](docs/plan/v0.11.0-execution-plan.md) · [物理状态机泛函与悬挂底座设计共识](docs/plan/physics-functional-and-suspension-foundation.md) · [镜头/播控状态机与 UI 状态对齐设计共识](docs/plan/camera-playback-and-ui-alignment-design.md)
  - **`v0.10.1` 代码审查整改与工程真值加固施工计划（`WP-1`–`WP-6` 全部已交付 ✓，35/35 闭环）**：[`v0.10.1-remediation-plan.md`](docs/plan/v0.10.1-remediation-plan.md) · [`v0.10.0` 独立代码审查报告](docs/review/v0.10.0-code-review-2026-12-07.md)
  - **`v0.10.0` 双状态机解耦与统一过程播控施工计划（`M0`–`M5` 全部已交付 ✓）**：[`v0.10.0-execution-plan.md`](docs/plan/v0.10.0-execution-plan.md)
  - `v0.9.0` 产品设计总纲与工作站重塑主册（`M0`–`M6` 已交付 ✓）：[下一代工作台设计方向](docs/plan/v2-workbench-and-sketch-direction.md) · [`v0.9.0-execution-plan.md`](docs/plan/v0.9.0-execution-plan.md)
  - **`v0.9.0` 实测产物体积与运行时基线表**：[**`docs/review/v0.9.0-performance-baseline.md`**](docs/review/v0.9.0-performance-baseline.md)
  - 跨语言二进制布局与协议（`v0.11` 规范契约 + `v6` 84-`f64` 扩展 + `FS02` `EpisodeBundleV2`）：[下一代跨语言施工契约 v5](docs/plan/contracts.v5-nextgen.md)
  - 总体物理与软件架构基线（含 **`§24` `v0.9.0`**、**`§25` `v0.10.0`**、**`§26` `v0.10.1` / `v0.10.2`**、**`§27` `v0.11.0`**、**`§28` `v0.12.0`**、**`§29` `v0.12.1`** 与 **`§30` `v0.13.0` / `v0.13.1` 交付记录**）：[DESIGN.md](DESIGN.md)
  - **CI 流水线、本地门禁与发版校验手册**：[docs/ci.md](docs/ci.md)
  - 全仓文档索引：[docs/README.md](docs/README.md)

> 旧单文件实现已封存于只读 Git 标签 `archive/v0.8.0-legacy`（可通过 `git checkout archive/v0.8.0-legacy` 或 `git show archive/v0.8.0-legacy:archive/v0.8.0-legacy/README.md` 查阅）；`v0.8.0` 移植期黄金文件包与 V8 模拟兼容层已于 `v0.12.0` 正式退役，现行物理真值由基于 Wolfram Engine 离线裁判的 **L1 / L2 / L3 新三层校准基线** 护航。

---

## 核心特性（`v0.13.1` 桌面单宿主双核收敛、生产无后门加固与三状态机正交工作站）

- **三大严格正交的状态机 + 平级可视分析图层（`apps/web/src/domain/machines/`）**：
  - **物理状态机（`PhysicsFunctionalMachine`）**：纯确定性泛函 $\mathcal{F}: \mathcal{U} \to \mathcal{Y} \cup \mathcal{E}_{\text{infeasible}}$，唯一持有规范四块正交输入 $u = (u_{\text{vehicle}}, u_{\text{setup}}, u_{\text{boundary}}, u_{\text{excitation}})$（Clean Cut 清除 `FlatStateV08`、`Venue`、`Regime`、`turnRadiusM`、旧 17 枚举激励、`tailDurationS` 与 v1–v3 迁移链）；实行 **L1 协议结构/数学良定 $\to$ L2 2026 F1 产品包络盒 $\mathcal{B}$ $\to$ L3 物理原子约束超图 $\Omega$** 三层剪枝，配套**三级前缀单槽缓存（Stage 1 静力几何 $\to$ Stage 2 初态配平与滑块可行色带 $\to$ Stage 3 动态轨迹）**与 **`<= 64 MB / 6 轨` 精确哈希轨迹缓存**；取消 `autoSolve / isDirty / solveNow`，可行输入提交即按 `episodeEpoch` 抢占求值，不可行暂态（$u \in \mathcal{B} \setminus \Omega$）挂起 3D 视口与示波器并实时指引可行退路；
  - **镜头状态机（`CameraMachine`）**：唯一绑定渲染器回推的连续位姿快照 `CameraPoseSnapshotV1`，管理 **6 个整车标准视角（`3/4 / 前视 / 后视 / 侧视 / 顶视 / 底视`）+ 8 个机械与气动微距锚点**的 `idle / transitioning / aligned` 三态物理到位判定与 `[透视 / 正交]` 投影对齐；与平级 **`SceneOverlaysStore`**（10 项独立图层开关，持久化于 `fs01.v011.scene-overlays`）物理隔离，切图层零视角跳变、点选 3D 部件绝不抢镜头；
  - **播放控制状态机（`PlaybackMachine`）**：唯一持有主线程时间游标与走带真值 $p = (t \in [0, T], m \in \{\text{Paused}, \text{Playing}\}, \text{loop}, r, \text{focusTrack})$；支持 $T = 0$ 稳态坍缩、暂停态调参保持 $\min(t_{\text{prev}}, T_{\text{new}})$、不可行暂态强制 `Paused` 挂起与示波器事件旗标纯时间对齐（`paused && |t - t_flag| < 5 ms`）；所有播放/单步/拖拽/多预设聚焦切换均为主线程 **`O(1)` 零跨线程通信**寻址。

- **三维机构-车体-轮胎 U 型因果传导、新三层物理校准基线与内生收敛周期 `T(u)`（`crates/fs01-math`、`fs01-physics`、`fs01-wasm`、`fs01-parity-cli`）**：
  - **倾斜圆盘五杆导向 + 虚功共轭 U 型五步传导**：`suspension.rs` 在倾斜圆盘触地闭合（$y_{\text{hub}} = R_w \cos\gamma_0$）下以纯 `f64` Dekker 双精度精修同步导出路面系轴承解耦切向刮擦斜率 $(k_x, k_z)$、立柱绕轴承轴俯仰斜率 $k_\phi$、对地外倾正弦 $\sin\gamma$ 与转向齿条速度斜率（Native `CornersSoa4` 与标量路径逐 bit 全等）；`static_solver.rs`、`trim.rs`、`dynamics.rs` 统一采用真实接地点刚体速度 + 轮跳/转向刮擦速度、真实摇臂角差非线性防倾杆（$\mp K_{\text{arb}}(\theta_L - \theta_R)s_\theta$）、外倾推力与载荷敏感侧向刚度 $c_{y,\text{eff}}(N)$，以及带外置卡钳（抗点头走接地点线）vs 内置半轴（抗后蹲走轮心线）分流的单角虚功共轭法向力耦合求解器，并与前端 `6×6 Plücker` 杆力层精确对偶；
  - **基于 Wolfram Engine 离线裁判的 L1 / L2 / L3 新三层校准基线**：**L1（`verify-l1-truth`，20 项）** 对标本机 Wolfram Engine 50 位几何/解析雅可比与 35 位拉格朗日参考轨，核验瞬时功率恒等式（`< 1e-11 W`）、四级辛欧拉步长加密收敛、120 组六杆 Plücker 虚功对偶（`< 1e-11 N`）、12 mm 限位块虚功共轭与左右镜像奇偶对称；**L2（`verify-l2-consistency`，33 项）** 覆盖水平/坡道静平衡、三模态固有频率/阻尼比、微转角线性自行车不足转向闭式解与三维悬挂几何/调校因果单调性矩阵（含后防倾杆与后自锁核验）；**L3（`verify-l3-canonical`）** 由强前置 L1+L2 的 `bless-l3-canonical` 签发 `golden/canonical-v1/` 15 项规范场景（12 组 `FS02` 周期 + `FS01RPL6` 往返 + 可行域截面 + `16×16` 扫掠，并内嵌 27 项协议/畸形回放负例核验，`blessed_version = 0.13.0`），叠加 **30/30 在线物理自检全通**；
  - **原子约束超图（含摩擦自锁预检）与离散一维局部可行截面（`feasibility.rs`）**：在满行程几何与高速配平约束之外新增机构摩擦自锁裕度扫描（`vehicle.frontSuspension.friction_spragging` / `vehicle.rearSuspension.friction_spragging`，$\varepsilon_{\text{sprag}} = 0.10$，关联路径优先索引可调 `setup.*`/`boundary.*` 参数），通过依赖掩码剪枝与 `17` 点粗扫 + `4` 步二分精修实时输出一维局部可行色带 $I_k^{\text{local}}$ 与深水区最佳减压落点 $x_k^*$；
  - **动力学内生周期时长 `T(u)`（`episode.rs`）**：无激活激励走 `SteadyPoint`（$T = 0, N = 1$）；动态激励跨过 $T_{\text{exc}}$（或距离域刹停时刻 $t_{\text{stop}}$）后自动进入准稳态监测，连续驻留满 `0.25 s` 即收敛定格并记录 `settlingTimeS`；触发不可逆失控保留 `0.5 s` 观察窗后标记 `departed_cutoff`，未收敛至衰减上限 `5.0 s`（全局兜底 `60.0 s`）标记 `unsettled_tail_cap`；多预设对比自动对齐至 $\max_k T_k$；
  - **纯 Rust 跨宿主逐字节同构与精简 10 导出微核**：`fs01-math` 与 `fs01-physics` 全目标统一采用纯 Rust `libm` + `ryu`（零 `js-sys` 与 FMA 收缩差异），确保 Native CLI、Node WASM、无头 Chrome 直接 WASM 与 Tauri v2 桌面端（Windows / Linux）产出的 12/12 规范 `FS02` `EpisodeBundleV2` 二进制流 **`SHA-256` 逐字节全等**；`fs01-wasm` 裁除全部 6 项扫参导出与退役 `run_preset_comparison` 并锁定 10 项微核/离线测试导出，严守 `144+30`（`174 × f64`）渲染帧、`84 × f64` 100 Hz 遥测与 `fs01_wasm_bg.wasm <= 512 KiB` gzip 体积红线（`v0.13.1` 远端 CI Rust `1.100.1` 实测 `~444.7 KB`（`444,703 B`）raw / `~203.0 KB`（`203,024 B`，`~198.3 KiB`）`gzip -9`，本机实测 `443,946 B` raw / `202,302 B` gzip）。

- **全天球精密坐标网格实验台与 WebGPU/TSL 单源渲染引擎（`packages/renderer`、`packages/asset-pipeline`）**：
  - 彻底移除不透明厚重混凝土地台，升级为 TSL 程序化**精密工程坐标方格基准面**（上半球承接柔和接触阴影，下半球 $y_{\text{eye}} < 0$ 完全通透零遮挡）+ **四轮薄型半透/线框激振靶盘**；全面解锁全天球极角 $\phi \in [0.002, \pi - 0.002]$ 车底文丘里底板与扩散器仰视（`near = 0.025 m, far = 60 m` 防微距削穿）；
  - 删除前端重复硬编码坐标表，外露叉臂/推拉杆/横拉杆、车内弹减黑盒 `internalKit`、`6×6 Plücker` 拉压杆力层与 **零 `THREE.Raycaster` 17-OBB 解析拾取** 全部统一绑定单源 `TrackGeometrySnapshot`；保留 ① 弹性储能层（外悬不淡化、`thermalMix` 严格门控）与 ② 六杆静定拉压层，以及 `GraphicsSettingsModal` 五档画质预设与 `17/17` 受控文件（14 张 `.ktx2` + `.glb` + `studio-env.bin` + `manifest.v1.json`）`SHA-256` 确定性离线资产。

- **双通道可行域调参器与全界面「固定目标 · 激活即对齐」桌面工作站（`apps/web`，五层单向依赖零违规）**：
  - **顶栏（`TopInstrumentBar`，`v0.13.1`）**：呈现品牌版本（`v0.13.1`）、全字段对齐的车辆调校/激励编排预设选择器、失控/不可行告警灯、数据存取下拉（`.fs01replay`/`.csv`/桌面端 `.parquet`/海报 PNG）、30 项物理自检、`[台架主工作区 | 双参热力图室]` 切换与 `⚙ 图形画质` 入口，在 `1280px` 下单行从容排布零溢出；
  - **左上 3D 台架与固定目标播控栏（`RigStagePane` + `TimelineTransportBar`）**：镜头栏提供 **整车 6 标准视角（含 `底视`）+ 8 锚点微距检视器（呈现 `idle / transitioning / aligned` 三态）+ `[透视 / 正交]` 双态分段胶囊**；底沿 `TimelineTransportBar` 取消 `[↻ 重算] / [⚡ 自动]`，统一为 **`[⏸ 暂停 / ▶ 播放]` 分段胶囊**、对齐高亮 **`[⏮ t=0]`**、**`0.1x / 0.25x / 0.5x / 1x / 2x` 固定目标倍速胶囊组**、区分激励段与内生收敛尾段的进度条及 `t_settle / 余振未收敛 / 失控终止 / 物理未闭合挂起` 状态徽章；
  - **左下双通道离散调参台（`BottomLeftBench` + `NumericScrubber` + `FanCurveEditor`）**：每个参数提供**显式可直输数值输入框**（`Enter` / `blur` 提交、方向键步进）与**独立松手提交滑块轨道**（拖拽全程 `0` 物理调用、左键 `pointerup` 提交），轨底实时渲染一维局部可行色带、斜纹禁区与深水区最佳减压落点 $x_k^*$，并支持一键定位关联冲突参数子系统；物理不可行暂态下，左上 3D 视口与右侧示波器同步呈现半透置灰挂起遮罩与违规诊断条。

- **右侧全高纵向多栏示波器 & 21 轴双参热力图室（`packages/oscilloscope`）**：
  - WebGL2 硬件加速 **`60.0 s / 6,000` 帧** 100 Hz 纵向多栏同步示波栈（1～6 栏、`MAX_TRACES = 16`），支持 `setSuspended(boolean)` 不可行暂态半透置灰挂起、激励有效段与自动收敛衰减段标尺（展示 `settlingTimeS` 或截断原因）、2～4 套调校预设 3D 联动对比、`Δ` 差值、纯时间对齐高亮的 `★ 极值 / ⚠ 已失控` 事件旗标，以及底部可收纳 `2×2 呼吸摩擦圆 ↔ 整车 G-G 包络图`；
  - 平级 **双参调校热力图室（`CarpetSweepWorkspace`）** 完整映射 `SetupV1` 全部 **21 个数值调校轴**，支持 `16×16 / 24×24 / 32×32` 网格、Viridis/Turbo 热力图 + Marching Squares 等高线与点击格点原子 `sweepApply`。

- **Tauri v2 桌面单宿主与双核零重叠分工（`apps/web/src/platform/desktop/`、`apps/desktop`）**：
  - Tauri v2 原生 Rust 宿主（14 项生产 `APP_COMMANDS`，Windows NSIS + Linux `.deb`）独占多轨 Episode 求解（含跨调校预设多轨对比）、Rayon 多核二维参数扫掠（单源 `0x01`/`0x02` 二进制帧流与边界严格解码校验、`InvokeResponseBody::Raw` + `HostTaskRegistry` 协作取消与 `on_page_load` 会话复位）、`spawn_blocking` 原生 30 项物理自检（`fs01_run_self_tests`，零 WebView 主线程阻塞）、原生系统文件对话框与原子写盘（`.fs01replay`/`.csv`/`.json`/`.parquet`，其中已求解态 `.csv` 由内存 `EpisodeBundleV2` 零重算直出）、最小 `1280×800` 桌面窗口配置及含 `AttachingHandlers` / `ShuttingDown` 显式状态机的 Windows WebView2 进程崩溃自动恢复；默认正式生产包通过可选 Cargo feature `desktop-smoke`、编译期静态门控 `HARNESS_ENABLED`（`VITE_FS01_HARNESS` / `VITE_FS01_DESKTOP_SMOKE`）与 `build:desktop` 彻底剥离烟雾后门、`window.__FS01_*` 调试全局对象与开发扫参端点（零 `fs01_finish_smoke` / `FS01_TEST_ALLOW_DIRECT_IO` / `__FS01_WORKSTATION__` / `__FS01_DEV_SWEEP_ENDPOINT__` / `HttpDevNativeSweepRunner` 残留）；
  - 精简 10 导出 `fs01-wasm` 在桌面生产期仅负责同步可行域评估（`evaluate_feasibility_and_slices`）与输入哈希（`compute_input_hash`），并在本地开发预览、Node Vitest 与无头 Chrome 回归测试中提供自适应时间片让出式进程内求解与自检（`run_self_tests`）；本地 `vite dev` / `vite preview` 与无头 Chrome 扫参验证按需经 `fs01-parity-cli run-sweep-frames` + `tools/lib/dev-sweep-bridge.mjs` 流式消费同源回环原生 Rayon `0x01`/`0x02` 二进制帧（`nativeParquetExport` 独立门控仅在真 Tauri 桌面宿主开放）；全前端零业务 Web Worker、零 `SharedArrayBuffer`、零 COOP/COEP 跨源隔离头（`tauri.conf.json` CSP 显式保留 `worker-src 'self' blob:; child-src 'self' blob:` 专供 Three.js `KTX2Loader` 转码 14 张 `.ktx2` 纹理，并收紧补齐 `object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'`）。

![v0.13.1 桌面工作站、固定目标过程播控栏与图形画质弹窗](docs/assets/15-nextgen-workbench.png)

![右侧全高多栏示波器、跨调校预设二进制对比与 G-G 包络](docs/assets/16-nextgen-oscilloscope.png)

![平级双参数调校响应曲面热力图（Setup Carpet Plot）](docs/assets/17-nextgen-sweep.png)

![260 km/h 高速配平、CoP 三维下压力矢量与气动流线](docs/assets/14-aero-highspeed-trim.png)

---

## 快速开始

### 环境要求

- **Node.js LTS**：`>=24.0.0 <27`（`.nvmrc` 与 GitHub Actions CI 锁定 **`24.22.1`**）；包管理器 **`pnpm@12.5.1`**。
- **Rust 工具链**：Rust stable（含 `wasm32-unknown-unknown` target 与 `wasm-bindgen-cli`）。
- **无头浏览器（可选，供 E2E 与截图）**：Google Chrome / Chromium（经原生 CDP + Node 全局 `WebSocket` 连接）。
- **桌面端构建（Tauri v2）**：Windows 需 MSVC + WebView2；Linux 需 `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libsoup-3.0-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`、`pkg-config`。

### 构建、运行与桌面端

```bash
# 1. 安装工作区依赖
pnpm install --frozen-lockfile

# 2. 编译 Rust → 精简 10 导出 WASM 微核（含 512 KiB 体积守卫与 Node 冒烟）
bash crates/fs01-wasm/build.sh

# 3. 构建全部前端包与静态前端产物（apps/web/dist，供 Tauri frontendDist 与无头回归使用）
pnpm -r build

# 4. 启动本地前端开发服务器（无跨源隔离头，用于前端联调与浏览器回归）
npm run dev

# 5. 或预览前端生产构建
npm run preview

# 6. Tauri v2 桌面端开发与单架构原生打包（Windows nsis / Linux deb）
cd apps/desktop && cargo tauri dev
cd apps/desktop && cargo tauri build
```

### 验证、对拍与全量 CI 门禁

完整 CI 流水线拓扑、缓存策略与分端门禁细则见 **[`docs/ci.md`](docs/ci.md)**。

```bash
# 文档链接、版本一致性与工具链护栏
npm run ci:docs

# Rust 工作区与桌面端双特性（默认 + desktop-smoke）Clippy (-D warnings) 及单元测试
npm run ci:rust

# Rust 物理核新三层校准基线：L1（20 项 Wolfram 真值卷与守恒律）+ L2（33 项渐近自洽与因果单调性）+ L3（golden/canonical-v1 12 组 FS02 SHA-256 规范锁）+ verify-sweep
npm run ci:parity

# WASM 确定性单包构建、10 项精简导出核验、512 KiB 体积守卫与 Node WASM ↔ Native FS02 SHA-256 逐字节全等冒烟
npm run ci:wasm

# R2：离线资产管线单测、几何/体积/显存校验与双进程 17/17 基线 SHA-256 硬确定性复建
npm run ci:r2
# （仅当修改资产源码时显式重新烘焙受控资产：npm run build:assets）

# 全工作区类型检查、前端四包 Vitest 单测（去重已由 ci:r2 覆盖的资产单测）与生产构建
npm run ci:r3:unit

# 全量 6 项浏览器无头 CDP 门禁（零 Worker 直接 WASM 浏览器 + R3 渲染器 + R4 工作站/示波器/原生 Rayon 桥接热力图/UI 夹具）
npm run ci:browser

# 也可按阶段单独执行：
npm run ci:r3            # ci:r3:unit + ci:r3:browser
npm run ci:r4            # ci:r3:unit + ci:r4:browser（workbench / oscilloscope / sweep / ui:harness）
npm run ci:r5:desktop    # Linux 专用 Tauri v2 .deb 打包、xvfb-run 10 轮冷启与真宿主 E2E
npm run ci:r5            # 等同于 ci:r5:desktop

# 统一全仓门禁（Linux 完整链路，洁净检出去重编排：docs / wasm / r2 / unit+build / rust / parity / browser / desktop）
npm run ci

# 基于 apps/web/dist 自动采集并校验全部 13 张官方桌面工作站高清预览图（docs/assets/*.png）
npm run docs:capture

# 按需离线超采样烘焙 11 子系统三维工程手稿说明图至 target/sketch-plates（详见 docs/design/sketch-plate-workflow.md）
npm run sketches:bake -- --list
```

### 跨平台桌面验证矩阵（Windows / Linux）

| 宿主平台 | 本地可执行验证入口 | 实际证明边界 |
| :--- | :--- | :--- |
| **Windows** (`x64`) | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`<br>`cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings`<br>`pnpm -r build && cd apps/desktop && cargo tauri build` | 原生 Rust/Rayon/Parquet/原子文件 I/O 与 `golden/canonical-v1` 12/12 `FS02` `SHA-256` 全等单测 + NSIS 单架构正式安装包（`*-setup.exe`，`<= 80 MB`）打包、体积与无后门二进制扫描守卫 + GitHub Actions `windows-latest` 真实 WebView2 `desktop-smoke` 单轮 E2E + WebView2 进程崩溃自愈（物理真机冷启、后台 30 项自检与强杀自愈/关窗退出已在 Windows 桌面完成终验签收）。 |
| **Linux** (`x86_64`) | `cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`<br>`cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings`<br>`npm run ci:r5:desktop`（或 `npm run ci:r5`） | 原生 Rust/Rayon/Parquet/原子文件 I/O 与 `golden/canonical-v1` 12/12 `FS02` `SHA-256` 全等单测 + 默认生产 `.deb` 单架构打包体积（`<= 80 MB`）、strip 与零 `fs01_finish_smoke` 后门符号校验 + `desktop-smoke` 专用构建 `xvfb-run` 10 轮冷启动遥测与 Linux 真宿主 WebKitGTK E2E（含二进制通道扫掠、周期求解、文件读写与 0 Service Worker 隔离）。 |

---

## 工作站交互与操作

| 区域 / 操作 | 说明 |
| --- | --- |
| 分区分割线 | 拖动 3D 台架与调校工作台之间的横向分割线、左侧列与示波器列之间的竖向分割线，可实时调整三个板块的比例；方向键 ±1%、`Shift`+方向键 ±5%、`Home` / `End` 到最小 / 最大，双击恢复默认；比例自动保存并在下次启动时恢复 |
| 3D 台架画布 | 全天球左键拖动环绕观察（含下半球通透车底仰视）；滚轮以光标为中心缩放；右键/中键/Shift+拖动平移；**单击车体 17-OBB 部件**仅展开左下对应子系统调校标签，绝不触发相机跳转；右下镜头栏提供整车 6 标准视角（含 `底视`）、8 锚点微距检视与 `[透视 / 正交]` 双态分段胶囊 |
| 独立过程播控栏 | 停靠于左上 3D 台架底沿：左侧显示显式状态徽章（含 `t_settle` 收敛耗时、`余振未收敛`、`失控终止`、`物理未闭合挂起` 等）；右侧提供对齐高亮 `[⏮ t=0]`、`±10ms`、`[⏸ 暂停 / ▶ 播放]` 分段胶囊、`[🔁 循环]` 与 `0.1x / 0.25x / 0.5x / 1x / 2x` 固定目标倍速胶囊；下方为区分激励段与内生收敛尾段的进度条及 `1280px` 常驻等宽读数；对比或文件回放态自动展开 `3D 聚焦:` 切换胶囊或只读克隆/退出入口 |
| 快捷键 | `Space` 播放/暂停；`Shift+R` 回到 `t = 0`（`R` 重置至整车 3/4 视角）；`[` / `]`（或 `,` / `.`、`Alt+←/→`、`Shift+←/→`、暂停态 `←/→`）单步 `−10 ms` / `+10 ms`；`L` 切换循环/单次播放；`1–6` 切换 6 个整车标准视角（`3/4 / 前 / 后 / 侧 / 顶 / 底`）；`X` 切换车身不透明 / X 光透视；`W` 切换车轮与刹车不透明 / X 光透视；`C` 切换热力图室；`G` 打开图形画质；`Esc` 关闭弹窗 |
| 左上双浮层钮 | `[ⓘ 车辆摘要]` 查看整车静重、固有频率（升沉/俯仰/侧倾）、静载/侧倾/气动平衡尺与已覆写子系统；`[👁 图层与标注]` 切换独立平级的 10 项可视分析图层（渲染不透明车身轮廓、渲染不透明车轮与刹车、①弹性储能层、②六杆拉压层、部件标签、四轮载荷/胎力/CG/CoP/风洞流线），切换绝不触碰当前相机位姿 |
| 左下工作台 | `[车辆调校]` 通过 `➕` 按需展开 11 个子系统标签（含 `#FAF8F2` 手稿示意卡与双通道调参器：显式直输数值框 + 渲染一维可行色带/减压落点的松手提交滑块）；`[激励编排]` 设定顶部初始稳态边界条件（`BoundaryConditionV1`）并通过 `➕` 编排四大边界分段曲线与 `x → t` 距离预反解 |
| 右侧示波器列 | 纵向 1～6 栏同步显示 84-`f64` 物理通道与激励/衰减收敛标尺；物理不可行暂态下自动半透置灰挂起；顶部勾选 2～4 套调校预设执行二进制瞬算对比与 `Δ` 差值；点击 `★ 极值 / ⚠ 已失控` 旗标直达案发毫秒定格（纯时间对齐高亮，不改写 3D 图层）；底部切换 `2×2 呼吸摩擦圆` 与 `整车 G-G 包络图` |
| 顶栏工具 | 切换 `[台架主工作区 | 双参热力图室]`（21 轴响应曲面）、打开 `⚙ 图形画质` 游戏级渲染弹窗、运行 **30 项物理自检**、按需导出工程海报 PNG，以及读写 `FS01RPL6` `.fs01replay`/`.csv`/`.json`/`.parquet` |

---

## 动力学模型与物理内核

物理核位于 `crates/fs01-physics` 与纯 Rust 确定性数学库 `crates/fs01-math`（全目标统一 `libm` + `ryu`，零 `js-sys` 与 FMA 收缩分叉）。`npm run ci:parity` 执行 **L1 / L2 / L3 新三层物理校准基线 + `verify-sweep`**：先由 `verify-l1-truth`（20 项）校验 `crates/fs01-parity-cli/oracle/`（由本机 Wolfram Engine `tools/physics-oracle/*.wls` 离线生成的 50 位几何/解析雅可比与 35 位拉格朗日参考轨）及连续/离散能量功率账本、120 组六杆 Plücker 虚功对偶、12 mm 限位块介入与左右镜像奇偶对称；再由 `verify-l2-consistency`（33 项）验证静/坡道平衡、三模态固有频率/阻尼比、微转角线性自行车不足转向闭式解与三维几何/调校因果单调性矩阵；随后由 `verify-l3-canonical` 核验 `golden/canonical-v1/` 12 组规范快照的 `FS02` `SHA-256` 逐字节全等与协议负例，并分别由 `smoke-node.cjs`（Node WASM）、`test-wasm-browser.mjs`（无头 Chrome 直接 WASM）与 `apps/desktop/src-tauri`（Windows / Linux Native）共享同一 `manifest.json` 闭环验证跨宿主逐字节同构：

- **六自由度刚体与积分**：路面局部坐标取 `x` 向前、`y` 沿法向、`z` 向右；单位四元数积分与 `2 ms`（`500 Hz`）半隐式辛欧拉固定步长，2026 F1 默认整备质量 `798 kg`、轴距 `3.40 m`、前/后轮距 `1.60 / 1.51 m`、惯量 `I_xx = 259.9 / I_yy = 1328.6 / I_zz = 1167.0 kg·m²`。
- **三维 U 型五步因果传导与倾斜圆盘五杆导向**：`suspension.rs` 在倾斜圆盘触地闭合（$y_{\text{hub}} = R_w \cos\gamma_0$）下从车体系 5 内硬点 + 5 杆长 + 立柱系 3 球头与中轴面弹减黑盒编译单源 `TrackGeometrySnapshot`（含 `camberShimRad` 垫片角协议透传），并同步导出轴承解耦切向刮擦斜率 $(k_x, k_z)$、立柱俯仰斜率 $k_\phi$、对地外倾 $\sin\gamma$ 与齿条耦合斜率；`static_solver.rs`、`trim.rs`、`dynamics.rs` 以真实接地点刚体+刮擦速度驱动阻尼与轮胎滑移，以真实摇臂角差计算非线性防倾杆，并以单角虚功共轭求解器（区分外置卡钳抗点头与内置半轴抗后蹲）回传法向力，与前端 `6×6 Plücker` 六杆静定拉压层严格对偶。
- **极简外倾/阿克曼接地、摩擦自锁预检与内生收敛 `T(u)`**：载荷敏感轮胎配方（`C1/C3/C5/Inter` + 一阶松弛长度摩擦椭圆）接入对地外倾推力/效率因子与载荷敏感侧向刚度 $c_{y,\text{eff}}(N)$ 并与高速定弯同伦阻尼牛顿配平器共用纯函数；原子约束超图扫描器（`feasibility.rs`）实施机构摩擦自锁约束预检（`vehicle.frontSuspension.friction_spragging` / `vehicle.rearSuspension.friction_spragging`，$\varepsilon_{\text{sprag}} = 0.10$），结合准稳态 `0.25 s` 驻留内生收敛时长求解器（`episode.rs`）、四大边界分段激励与 1D 直线 `x → t` 距离预反解，并保持 **30/30** 在线物理自检全通。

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
├── Cargo.toml                        # Rust Workspace（v0.13.1，含 exclude = ["apps/desktop/src-tauri"]）
├── pnpm-workspace.yaml               # 前端多包 Workspace 配置
├── package.json                      # 根脚本与 Node LTS 约束（>=24.0.0 <27，pnpm@12.5.1）
├── .nvmrc                            # CI / 参考环境锁定 Node 24.22.1
├── DESIGN.md                         # 总体设计基线、v0.8.0（§22）、扩展口（§23）、v0.9.0（§24）、v0.10.0（§25）、v0.10.1/v0.10.2（§26）、v0.11.0（§27）、v0.12.0（§28）、v0.12.1（§29）与 v0.13.0/v0.13.1（§30）
├── crates/
│   ├── fs01-math/                    # 纯 Rust（libm）确定性 f64 向量/四元数/标量数学与小规模线性求解器（零 js-sys 与 FMA 差异）
│   ├── fs01-physics/                 # 2026 F1 6+4 自由度 U 型因果传导物理核、倾斜圆盘五杆+弹减黑盒、摩擦自锁与可行截面、纯 Rust ryu 与内生 T(u) 周期求解（FS02 v2 / FS01RPL6）
│   ├── fs01-wasm/                    # 精简 10 导出 wasm-bindgen 微核与离线测试绑定、可行域截面、FS01RPL6↔FS02 编解码、Node 冒烟与 build.sh（不含扫参导出）
│   └── fs01-parity-cli/              # L1 Wolfram 离线真值卷（oracle/）+ L2 渐近与因果单调性校验 + L3 规范快照（golden/canonical-v1/）、bless-l3-canonical 与 run-sweep-frames 原生扫参流 CLI
├── packages/
│   ├── protocol/                     # v0.11 Clean-Cut 规范 Schema、L1 校验、FS02 EpisodeBundleV2、镜头 14 锚点/播控契约与漂移单测（零 Worker RPC / SAB）
│   ├── asset-pipeline/               # 内聚几何源、fs01-zlib.wasm、.glb / 14×.ktx2 / studio-env 离线烘焙与 17/17 基线 SHA-256 校验
│   ├── renderer/                     # Three.js r180 WebGPU/TSL 全天球坐标网格台架、单源硬点机构渲染、三态全天球镜头引擎与 17-OBB 拾取
│   └── oscilloscope/                 # WebGL2 多栏示波栈（暂态置灰、时间对齐旗标、内生收敛标尺）、摩擦圆、G-G 与 21 轴 Carpet Plot 热力图
├── apps/
│   ├── web/                          # SolidJS 桌面工作站（单向四域 + app/ 组合根 + 三大正交状态机与平级图层 Store）
│   │   └── src/
│   │       ├── app/                  # 唯一纯依赖注入组合根（composition/workstation.ts）及同层专职协调模块
│   │       ├── runtime/              # 精简 10 导出 WASM 绑定适配器（wasm/）与自适应分片 episode-client（零业务 Web Worker / 零 SAB）
│   │       ├── domain/               # machines/（物理/镜头/播控三状态机 + 图层 + 包络盒）、replay/、sweep/、预设库与纯业务规则
│   │       ├── platform/             # desktop/：Tauri 桌面 IPC、原生 Rayon/HTTP 开发桥接扫掠、周期求解与系统文件对话框
│   │       └── ui/                   # 双通道调参器（NumericScrubber）与固定目标胶囊工作站组件（TopInstrumentBar/RigStagePane/TimelineTransportBar 等）
│   └── desktop/                      # Tauri v2 原生桌面单宿主（14 项生产 APP_COMMANDS、原生 rayon 扫掠/多轨周期求解/后台自检、文件 I/O 与 Windows WebView2 崩溃恢复）
├── tools/                            # Wolfram 离线裁判脚本（physics-oracle/）、原生 CDP 自动化验证、dev-sweep-bridge.mjs 原生 Rayon 扫参桥、UI 独立夹具、文档/打包守卫与 13 张官方截图采集脚本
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
