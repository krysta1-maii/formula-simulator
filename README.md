# Formula Simulator · FS-01 桌面动态实验台

`v0.10.2`（在 `v0.10.0` 正交双状态机与 `v0.10.1` 全栈独立审查 **35/35** 项闭环加固基础上，修复弹性储能图层误淡化外露悬挂并完成热力着色门控）：面向 **2026 FIA F1** 的桌面工作站优先（Desktop-First `>= 1280×800`）、离线优先、跨平台车辆动力学工程实验台（**Rolling-Drum & 7-Post Rig + 四边界激励编排 + 独立过程播控条 + 84-f64 纵向多栏示波器 & 跨调校预设 3D 联动对比 + 双参调校热力图室**）。采用 **Rust/WASM + Tauri v2 `rayon` 多核双宿单源物理核（`FS02` `EpisodeBundleV1` 容器 + `FS01RPL5 v1.1` 去重回放）+ Three.js r180 WebGPU/TSL 纯只读观测渲染管线 + 确定性离线资产（`.glb`/`.ktx2`）+ SolidJS 双状态机桌面工作台 + PWA 两代哈希离线缓存**，以 Windows / Linux / macOS 原生桌面软件为旗舰形态，同时保留本地浏览器直连与无头 CDP 自动化验收通道。

![FS-01 v0.10.2 桌面工作站总览](docs/assets/01-overview.png)

- **权威架构与施工文档**：
  - **`v0.10.1` 代码审查整改与工程真值加固施工计划（`WP-1`–`WP-6` 全部已交付 ✓，35/35 闭环）**：[`v0.10.1-remediation-plan.md`](docs/plan/v0.10.1-remediation-plan.md) · [`v0.10.0` 独立代码审查报告](docs/review/v0.10.0-code-review-2026-12-07.md)
  - **`v0.10.0` 双状态机解耦与统一过程播控施工计划（`M0`–`M5` 全部已交付 ✓）**：[`v0.10.0-execution-plan.md`](docs/plan/v0.10.0-execution-plan.md)
  - `v0.9.0` 产品设计总纲与工作站重塑主册（`M0`–`M6` 已交付 ✓）：[下一代工作台设计方向](docs/plan/v2-workbench-and-sketch-direction.md) · [`v0.9.0-execution-plan.md`](docs/plan/v0.9.0-execution-plan.md)
  - **`v0.9.0` 实测产物体积与运行时基线表**：[**`docs/review/v0.9.0-performance-baseline.md`**](docs/review/v0.9.0-performance-baseline.md)
  - 跨语言二进制布局与协议（`v6` 84-`f64` 扩展 + `FS02` `EpisodeBundleV1`）：[下一代跨语言施工契约 v5](docs/plan/contracts.v5-nextgen.md)
  - 总体物理与软件架构基线（含 **`§24` `v0.9.0`**、**`§25` `v0.10.0`** 与 **`§26` `v0.10.1` / `v0.10.2` 交付记录**）：[DESIGN.md](DESIGN.md)
  - **CI 流水线、本地门禁与发版校验手册**：[docs/ci.md](docs/ci.md)
  - 全仓文档索引：[docs/README.md](docs/README.md)

> 旧单文件实现已封存于只读 Git 标签 `archive/v0.8.0-legacy`（可通过 `git checkout archive/v0.8.0-legacy` 或 `git show archive/v0.8.0-legacy:archive/v0.8.0-legacy/README.md` 查阅），永久物理真值基线锁定于 `crates/fs01-parity-cli/golden/v0.8.0/`。

---

## 核心特性（`v0.10.2` 双状态机桌面工作站与全栈工程加固）

- **`v0.10.2` 3D 弹性储能图层隔离修复**：
  - 移除外露悬挂叉臂/推拉杆/横拉杆/半轴的错误淡化逻辑，开启 ① 弹性储能层（`elasticLayer`）时外露悬挂严格保持不透明清晰轮廓；
  - 扭杆与防倾杆热力着色及自发光由 `thermalMix` uniform 严格受 `elasticLayer` 门控（关闭时保留中性钢材与实时螺旋检扭纹），并缓存减震筒与限位块力确保暂停定格态切换图层即时刷新颜色。

- **`v0.10.1` 全栈审查整改与工程真值加固（35/35 项全量闭环）**：
  - **物理真值与诊断口径统一**：静态工况统一有效初速 `v0 = 0`（禁用巡航定速），距离预反解明确区分抵达目标/刹停/60 s 时限不可达，三端统一松刹截止的制动距离算法，按四轮独立连续帧诊断抱死，顶栏失控告警严格单源化至权威 `summary.departure`；
  - **双状态机批次原子性与四轮曲线分发**：渐进求解取消/失败/抢占时原子回滚示波器与游标，慢导入补齐 `episodeEpoch` 提交栅栏，`imported-file` 只读态与手动模式定时器严格隔离，四轮分发绑定角位激活矩阵与反相逆变换，完整桥接热力图/旧回放 `input.excitation`，工程海报锁定聚焦已求解轨快照；
  - **`FS01RPL5 v1.1` 去重存档与异步原子 I/O**：兼容解码 `1.0`/`1.1`，通过头部事件表去重逐帧曲线使 20 s–60 s 复杂实验回放轻松低于 `64 MiB` 硬上限，周期存档扩容至 `6,001` 帧完整保留 `t = 0.00 s .. 60.00 s`，导出迁入后台 Worker / 原生异步线程并通过同目录临时文件 + `sync_all` 原子写盘；
  - **3D 视口、双宿主调度与交付门禁加固**：画布局部坐标 17-OBB 拾取、异步挂载二次同步、播放 `fpsCap` 精确节流、台架负行程轮位容腔凹槽、WebGL2 S3TC/BPTC 独立探测与 WebGPU 时间戳排空销毁；批量 Worker 禁起 60 Hz 实时钟、Tauri 原生 Rayon 按 epoch 取消令牌、PWA 两代哈希 chunk 平滑升级缓冲与资产烘焙目录归属护栏。

- **正交双状态机与主线程 `O(1)` 统一过程播控（`v0.10.0` 核心架构升级，彻底根除 `E_BUSY`）**：
  - **状态机 A · 物理周期求解器（`PhysicsEpisodeController` + `FS02` `EpisodeBundleV1`）**：彻底退役旧版无限 `60 Hz` 空转时钟与排他 `ReplayState` 回放锁；显式区分 **`SteadyTrim`（无动态激励，`N = 1, T = 0`，`< 1 ms` 即时配平）** 与 **`DynamicEpisode`（有激励，`N = 2..6001` 分片流式求解 + 单调 `episodeEpoch` 毫秒级抢占 + 数值发散保留 `[0, t_fail]` 的 `PartialDiverged` 保护）**；`Spec/Setup + Condition + ExcitationProgram` 统一归口 `autoSolve`（默认开启，手动模式下精确标亮 `待重算`）。
  - **状态机 B · 纯只读 3D 观测器（`ViewportObserverController`）**：渲染器锁定已求解轨迹的 `TrackGeometrySnapshot` 与当前游标帧 `frame(t)`，严禁直读未提交草稿参数（杜绝改几何未重算时的穿模错位）；显式拆分墙钟相机阻尼 `wallDtS` 与物理时间推进 `simAdvanceS`，气动流线改为解析相位无闪烁求值，暂停静置时按需唤醒省电。
  - **衔接纽带 · 统一时间游标（`TimelineTransportController`）**：全周期 `174-f64` 3D 帧 + `84-f64` 遥测驻留主线程 `Float64Array`，播放/暂停/`t=0`/`±10ms`/拖进度条/跳失控旗标/切换多预设 3D 聚焦全部为主线程 **`O(1)` 零 Worker IPC 寻址**；连续播放采用 `lerp` + 四元数最短弧 `nlerp` 插值，暂停与单步严格吸附 `10 ms` 采样点；定格调参重算后严格保持游标 `min(t_prev, T_new)` 原地因果对比。
  - **独立过程播控栏（`TimelineTransportBar`，停靠于左上 3D 台架底沿）**：集成 5 组清晰控件——显式状态徽章（`稳态配平` / `求解中 XX%` / `动态就绪` / `预设对比 (N)` / `文件回放 (只读)` / `待重算` / `发散截断` + `刹停截断`）、求解控制（`[↻ 重算]` 仅在 `isDirty` 或 `solving` 时琥珀高亮 + `[⚡ 自动]`）、标准播控（`[⏮ t=0]` / `[-10ms]` / `[▶ 播放 | ⏸ 暂停]` / `[+10ms]` / `[🔁 循环]` / `[1x]`）、区分激励段与尾段衰减区的可拖拽进度条（含分片缓冲与失控刻度点，右侧等宽读数 `t = 1.420 / 3.200 s (#142)` 在 `1280px` 窄窗下常驻可见）以及多预设 `3D 聚焦:` 切换胶囊 / `.fs01replay` 只读回放「克隆为当前调校 / 退出回放」入口。

- **Rust 单源确定性物理与多维激励内核（`crates/fs01-math`、`fs01-physics`、`fs01-wasm`、`fs01-parity-cli`）**：
  - 无 `v0.9.0` 扩展激励时，默认模式相对 `crates/fs01-parity-cli/golden/v0.8.0` 维持 **`3,404,178` 项比较 `0` 分歧** 与 **30/30 内置物理自检全通**；`FramePair`（`144 + 30 = 174 × f64`）保持前段永久冻结兼容，100 Hz 遥测样本向后兼容尾部扩展至 **`84 × f64`**（尾部 `72..83` 列新增扭杆力矩 `torsion_torque_nm[4]`、防倾杆力矩 `arb_torque_nm[2]`、四轮有效抓地缩放 `grip_scale[4]`、质心侧偏角 `sideslip_deg` 与动态气动平衡 `aero_balance_dyn_pct`，失控诊断码 `departureCode` 紧凑编码于第 `4` 列 `flags` 的 `bits 6..8`）。
  - 核心算法全面下沉至 `crates/fs01-physics`（WASM 与 Tauri `rayon` 共享单源）：
    - **四大边界分段激励引擎**（路面高度 $z_i$ + 解析导数 $\dot z_i$ + 后轮空间滞后 $x - L$、四轮解耦抓地 $\mu_i$、气动扰动 $[C_L, \mathrm{CoP}]$、操纵输入 $[\delta, \mathrm{Thr}, \mathrm{Brk}]$），支持 5 种区间波形段（`smooth / linear / bump / sawtooth / chirp`）；
    - **1D 直线 `x → t` 距离预反解器**（含坡度、配平推力与轮胎峰值附着包络钳制，支持刹停自动截断预览）；
    - **失控包线诊断器**（抱死、后轴侧滑、触底、腾空失稳自动打标）与 **跨调校预设纯二进制批量瞬算器（`FS01` 32 B 协议头 + 8 字节对齐 `Float64Array` 零拷贝传输，WASM 与 Tauri `InvokeResponseBody::Raw` + `rayon` 双宿互通）**。
- **Three.js r180 WebGPU / TSL 旗舰单台架渲染引擎（`packages/renderer`、`packages/asset-pipeline`）**：
  - 渲染与交互收敛为唯一 **「滚动转鼓 + 七柱风洞实验台」**，渲染入口执行统一 **SE(2) 平面刚体逆变换** 将车体水平位移与航向锚定于台架原点，车轮旋转/抱死、转向、姿态、力矢量、火花与气动流线原地 100% 几何自洽；
  - **零 `THREE.Raycaster` 的 17-OBB 解析部件拾取**覆盖全部 11 个可调子系统（悬停微亮、单击直开左下对应调校标签）；
  - **双层 3D 受力拆解透视**：① 弹性储能层（同轴扭杆螺旋检扭热力着色 + 减震筒 + 防倾杆）与 ② 六杆 6×6 Plücker 静定拉压杆力层（复用 `InstancedMesh` 合批）；
  - **PC 游戏级图形画质设置（`GraphicsSettingsModal`）**：支持 `performance / balanced / high / extreme / custom` 五档画质预设、受硬件 `maxTextureDimension2D` 钳制的 `50%–200%` Render Scale（SSAA）、`highPoly` 高精 CNC 几何档位、`1K–8K` 台架聚光阴影、全分辨率 GTAO、SMAA/MSAA、Bloom 与实时帧率/GPU 适配器遥测；
  - 确定性离线资产管线产出 `fs01-2026-car.glb`（`597,744 B`）、`19` 张 BasisU `.ktx2` 纹理（LDR 显存降幅 `76.20%`）、高分软灯箱 HDR 环境包 `studio-env.bin` 与 `manifest.v1.json`，跨进程 `22/22` 文件 `SHA-256` 100% 确定性一致。
- **SolidJS 三区精密工业桌面工作站（`apps/web`，五层单向依赖零违规）**：
  - **`v0.9.2` 前视视角恢复与独立车身 X 光透视开关**：3D 台架相机栏补回「前视（`front`）」视角按钮并对齐数字快捷键 `1–6`（`1280×800` 下自适应收纳底栏副标避免遮挡）；`[👁 图层与标注]` 新增独立「渲染不透明车身轮廓（关=X光透视）」开关（与 ①弹性储能层、②六杆拉压层解耦，支持纯几何车内悬挂透视观察及不透明车身下的六杆受力着色），并明确相机投影按钮提示为「透视投影 / 正交投影」；
  - **`v0.9.1` 三分区可拖动布局与信息层级收纳**：3D 台架 ↔ 调校/激励工作台、左侧列 ↔ 示波器列之间新增可拖动分割线（方向键微调、双击复位、比例持久化于 `fs01.ui.pane-split.v1`）；顶栏「数据存取」菜单收纳回放导出/载入与工程海报截图；示波器底部状态空间图可收纳为读数条；调校参数按「整车规格 / 调校参数」分组并支持「仅已改」过滤；
  - 拆解单体 Store 为五大正交领域控制器（`SetupTabs` / `ExcitationTabs` / `OscilloscopeStack` / `RigViewport` / `GraphicsSettings`），采用 Option A 中性哑光炭黑工业分栏（`min-width: 1280px; min-height: 800px`）与 `tabular-nums` 等宽读数，彻底移除旧移动端抽屉与 AI 装饰性渐变；
  - **顶栏（`TopInstrumentBar`，`v0.10.2`）**：保留品牌版本（`v0.10.2`）、车辆调校预设快选、激励预设快选、失控诊断告警灯（点击直跳失控帧）、数据存取下拉（`.fs01replay`/`.csv`/桌面端 `.parquet`/海报 PNG）、30 项物理自检、`[台架主工作区 | 双参热力图室]` 切换与 `⚙ 图形画质` 入口，在 `1280px` 下单行从容排布零溢出；
  - **左上 3D 台架区（`RigStagePane` + `TimelineTransportBar`）**：上方承载单一 3D 实验台、17-OBB 部件点选、左上角双浮层钮（`[ⓘ 车辆摘要]` + `[👁 图层与标注]`）与右下角 6 预设相机栏；底沿无缝停靠独立过程播控栏 `TimelineTransportBar`；
  - **左下 `➕` 按需标签工作台（`BottomLeftBench`）**：
    - `[车辆调校]`：按需开启 11 个子系统标签（开=覆写、关 `×`=恢复基线），大画框渲染 `#FAF8F2` 暖白底 **工程图纸矢量手稿占位卡（`<SketchPlatePlaceholder />`）**（预留 `.webm` 循环视频热替换与 `<video onError>` 静默兜底）与右侧方形拖拽微调器；
    - `[激励编排]`：内置顶部 **初始稳态工况基线栏（`ConditionV3`）** + 标题栏「清空激励」快捷入口（退回稳态配平）+ 四大边界按需维度标签 + 风扇式关键点曲线编辑器（`<FanCurveEditor />`，松手即时重算）与 `x → t` 预反解时长预览；手动模式改动时展示 `待重算` 同步条，外部文件回放态展示只读提示与一键克隆入口。
- **右侧全高纵向多栏示波器 & 平级双参热力图室（`packages/oscilloscope`）**：
  - WebGL2 硬件加速 **`60.0 s / 6,000` 帧** 100 Hz 纵向多栏同步示波栈（1～6 栏按需 `➕` 增减、`MAX_TRACES = 16`），直连 `EpisodeBundleV1` 多轨数据源与渐进分片缓冲；
  - **多调校预设一键同工况 3D 联动对比**（勾选 2～4 套预设同时生成 `174-f64` 3D 帧与 `84-f64` 遥测，支持 `3D` 聚焦按钮与 `TimelineTransportBar` 胶囊零 IPC 实时切换 3D 聚焦方案、`Δ` 差值、双游标卡尺与时长变更自动钳制）、自动检测 `★ 极值 / ⚠ 已失控` 旗标（点击直达左上 3D 案发毫秒定格并自动开启双层受力透视）；底部嵌紧凑 `2×2 呼吸摩擦圆 ↔ 整车 G-G 包络图` 切换栏；
  - 平级 **双参调校热力图室（`CarpetSweepWorkspace`）** 支持 17 个数值调校轴、`16×16 / 24×24 / 32×32` 网格、Viridis/Turbo 热力图 + Marching Squares 等高线与点击格点原子 `sweepApply`。
- **PWA 延迟离线与 Tauri v2 混合桌面端（`apps/web/src/platform/`、`apps/desktop`）**：
  - Web 端在 `fs01-app-ready` 后空闲延迟注册 Service Worker，确定性预缓存全部 34 项本地产物并保持 `COOP/COEP/CORP` 跨源隔离与 `SharedArrayBuffer`；
  - Tauri v2 桌面端提供原生 `rayon` 多核后台扫掠与多预设二进制对比（`InvokeResponseBody::Raw`）、原生系统文件对话框（`.fs01replay`/`.csv`/`.json`/`.parquet`）与最小 `1280×800` 桌面窗口配置。

![v0.10.2 桌面工作站、独立过程播控栏与图形画质弹窗](docs/assets/15-nextgen-workbench.png)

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

# Rust 物理核 ↔ crates/fs01-parity-cli/golden/v0.8.0：先校验 75 项黄金文件 SHA-256 完整性（inspect），再执行六组物理容差差分对拍（3,404,178 项 0 分歧）+ verify-sweep
npm run ci:parity

# WASM 确定性单包构建与 512 KiB 桌面防呆守卫 + Node 冒烟
npm run ci:wasm

# R2：离线资产管线单测、几何/体积/显存校验与双进程 22/22 SHA-256 确定性复建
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
| 3D 台架画布 | 左键拖动环绕观察；滚轮以光标为中心缩放；右键/中键/Shift+拖动平移；**单击车体 17-OBB 部件**直接开启左下对应子系统调校标签 |
| 独立过程播控栏 | 停靠于左上 3D 台架底沿：左侧显示显式状态徽章与 `[↻ 重算] / [⚡ 自动]`；右侧提供 `[⏮ t=0]`、`±10ms`、`[▶ 播放 / ⏸ 暂停]`、`[🔁 循环]` 与倍速切换；下方为区分激励段/尾段衰减区的可拖拽时间轴与 `1280px` 常驻等宽读数；对比或文件回放态自动展开 `3D 聚焦:` 切换胶囊或只读克隆/退出入口 |
| 快捷键 | `Space` 播放/暂停；`Shift+R` 回到 `t = 0`（`R` 重置相机视角）；`[` / `]` 或 `Alt+←/→` / `Shift+←/→` 单步 `−10 ms` / `+10 ms`（零 `E_BUSY` 锁）；`L` 切换循环/单次播放；`1–6` 视角切换（含前视）；`X` 切换车身不透明 / X 光透视；`C` 切换热力图室；`G` 打开图形画质；`Esc` 关闭弹窗或退出定格 |
| 左上双浮层钮 | `[ⓘ 车辆摘要]` 查看整车静重、固有频率（升沉/俯仰/侧倾）、静载/侧倾/气动平衡尺与已覆写子系统；`[👁 图层与标注]` 切换渲染不透明车身轮廓（关=X光透视）、①弹性储能层、②六杆拉压层、部件标签、四轮载荷/胎力/CG/CoP/风洞流线 |
| 左下工作台 | `[车辆调校]` 通过 `➕` 按需展开 11 个子系统标签（含 `#FAF8F2` 手稿示意卡与拖拽数值微调器）；`[激励编排]` 设定顶部初始稳态工况基线（$v_0$/配平/$\mu_0$/坡度/倾角）并通过 `➕` 编排四大边界分段曲线与 `x → t` 距离预反解 |
| 右侧示波器列 | 纵向 1～6 栏同步显示 84-`f64` 物理通道；顶部勾选 2～4 套调校预设执行二进制瞬算对比与 `Δ` 差值；点击 `★ 极值 / ⚠ 已失控` 旗标直达左上 3D 案发毫秒定格；底部切换 `2×2 呼吸摩擦圆` 与 `整车 G-G 包络图` |
| 顶栏工具 | 切换 `[台架主工作区 | 双参热力图室]`、打开 `⚙ 图形画质` 游戏级渲染弹窗、运行 **30 项物理自检**、按需导出工程海报 PNG，以及读写 `.fs01replay`/`.csv`/`.json`/`.parquet` |

---

## 动力学模型与物理内核

物理核位于 `crates/fs01-physics`：`npm run ci:parity` 先经 `inspect --golden crates/fs01-parity-cli/golden/v0.8.0` 逐一核验全部 75 份归档黄金文件的 `SHA-256` 完整性，再在默认模式下执行六组差分对拍，全部 **`3,404,178` 项比较在逐列物理绝对容差内 `0` 分歧**（并附加 `verify-sweep` 校验）；在同平台、同编译目标与固定步长/固定随机种子下，单源 Rust/WASM 物理核保持逐位确定性可复现：

- **六自由度刚体与积分**：路面局部坐标取 `x` 向前、`y` 沿法向、`z` 向右；单位四元数积分与 `2 ms`（`500 Hz`）半隐式欧拉固定步长，2026 F1 默认整备质量 `798 kg`、轴距 `3.40 m`、前/后轮距 `1.60 / 1.51 m`、惯量 `I_xx = 259.9 / I_yy = 1328.6 / I_zz = 1167.0 kg·m²`。
- **前推后拉同轴扭杆悬挂、减震与虚功 ARB**：3×3 解析雅可比硬点反解 + 曲率补偿钛合金同轴扭杆（`K_tb = 1453.94 / 1732.25 N·m/rad`，切线轮心刚度误差 `< 0.01%`）+ 卧式细长减震筒 + 虚功防倾杆，并驱动 6×6 Plücker 六杆静定拉压力解算。
- **轮胎、制动、CoP 气动配平与四大边界激励**：载荷敏感轮胎配方（`C1/C3/C5/Inter` + 一阶松弛长度摩擦椭圆）、四轮驱动/制动分配、同伦阻尼牛顿高速直道/定弯配平器，叠加 `v0.9.0` 四大边界分段激励与 1D 直线 `x → t` 距离预反解。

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
├── Cargo.toml                        # Rust Workspace（v0.10.2，含 exclude = ["apps/desktop/src-tauri"]）
├── pnpm-workspace.yaml               # 前端多包 Workspace 配置
├── package.json                      # 根脚本与 Node LTS 约束（>=24.0.0 <27，pnpm@12.5.1）
├── .nvmrc                            # CI / 参考环境锁定 Node 24.22.1
├── DESIGN.md                         # 总体设计基线、v0.8.0（§22）、扩展口（§23）、v0.9.0（§24）、v0.10.0（§25）与 v0.10.1/v0.10.2（§26）
├── crates/
│   ├── fs01-math/                    # 确定性 f64 向量/四元数/V8 兼容标量数学与小规模线性求解器
│   ├── fs01-physics/                 # 2026 F1 6-DOF 物理核、174-f64 帧打包、84-f64 遥测、周期分片求解器（FS02）与四边界激励
│   ├── fs01-wasm/                    # wasm-bindgen 导出层、分片 Episode Job、.fs01replay↔FS02 编解码与 build.sh
│   └── fs01-parity-cli/              # Rust ↔ golden/v0.8.0 六组黄金真值对拍 CLI 与永久只读真值包
├── packages/
│   ├── protocol/                     # 五层 Schema、FS02 EpisodeBundleV1 协议、帧插值器、11 子系统注册表与漂移单测
│   ├── asset-pipeline/               # 内聚几何源、fs01-zlib.wasm、.glb / 19×.ktx2 / studio-env 离线烘焙与校验
│   ├── renderer/                     # Three.js r180 WebGPU/TSL 纯观测单台架 SE(2) 引擎、17-OBB 拾取、高精 CNC 与双层受力透视
│   └── oscilloscope/                 # WebGL2 多栏示波栈（多轨 EpisodeBundle 直连与渐进缓冲）、摩擦圆、G-G 与 Carpet Plot 热力图
├── apps/
│   ├── web/                          # SolidJS 桌面工作站（单向四域 + app/ 组合根 + 双状态机与统一播控 Store）
│   │   └── src/
│   │       ├── app/                  # 唯一组合根（composition/workstation.ts）与依赖注入装配
│   │       ├── runtime/              # WASM 适配器、分片抢占 PhysicsWorker、SweepWorkerPool 与 episode-client
│   │       ├── domain/               # 五层默认值、双状态机/播控控制器接口与 Context、双预设库、11 手稿注册表与纯业务规则
│   │       ├── platform/             # Tauri 桌面 IPC/扫掠/周期求解/文件桥接与 PWA 延迟离线预缓存
│   │       └── ui/                   # 工业三区组件（TopInstrumentBar/RigStagePane/TimelineTransportBar/BottomLeftBench/RightOscilloscopeColumn 等）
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
