# FS-01 次世代技术路线重构与分阶段施工计划（方案 B：Rust/WASM 双目标物理核 + WebGPU + Tauri）

| 项目 | 内容 |
| --- | --- |
| 基线版本 | `0.8.0`（提交 `3ef35ad` 物理/造型真值基线）；**全部阶段 `R0`、`R1`（含 `R1.1`）、`R2`（含 `R2.1`）、`R3`（含 `R3.1`）、`R4`（含 `R4.1`）与 `R5`（`R5-0`～`R5-3`）均已全量闭环收口**（见 [`r1-rust-wasm-stage-report.md`](../archive/v0.8.0/plan/r1-rust-wasm-stage-report.md)、[`r2-asset-pipeline-stage-report.md`](../archive/v0.8.0/plan/r2-asset-pipeline-stage-report.md)、[`r3-renderer-stage-report.md`](../archive/v0.8.0/plan/r3-renderer-stage-report.md)、[`r4-workbench-stage-report.md`](../archive/v0.8.0/plan/r4-workbench-stage-report.md)、[`r5-desktop-cutover-stage-report.md`](../archive/v0.8.0/plan/r5-desktop-cutover-stage-report.md)） |
| 目标版本 | 仍保持 `v0.8.0`（本轮次世代全栈工程架构重构已正式收口切换，版本号维持 `v0.8.0`，不升级至 `v1.0.0`）→ 后续 `0.9.0+`（承接原 P4 高阶物理与工具链扩展口，见 [`DESIGN.md` §23](../../DESIGN.md)） |
| 计划与修订 | 初版 2026-11-29；`v5.1`（`R1.1-0`）校准标量保序扫掠与生命周期内存门禁；`v5.2`（`R2-0`，2026-12-01）归档主册并校准 R2 离线资产预算、拓扑分类与跨阶段门禁归属；2026-12-01 补充 `R5` 阶段 Node LTS 基线切换与离线压缩确定性解耦计划，并明确本轮重构收口版本号维持 `v0.8.0`（不进 `v1.0.0`）；2026-12-02 依次闭环 `R4`（`R4-0`～`R4-3` + `R4.1` 整改收口 `38387ae`）、`R5-0`（契约 `v5.4` 与跨引擎底座校准 `0c43497`）、`R5-1`（Tauri v2 混合桌面宿主 `f72dca2`）、`R5-2`（PWA 延迟离线缓存 `70bae9f`）、`R5-3a`（资产管线内聚与确定性 Rust WASM `zlib` `1997df9`）及 `R5-3b/3c`（旧链归档至 `archive/v0.8.0-legacy/`、Node `24.22.1` LTS 与三平台 CI 矩阵、次世代文档与 17 张高清预览图收口），并归档终验总报告 [`r5-desktop-cutover-stage-report.md`](../archive/v0.8.0/plan/r5-desktop-cutover-stage-report.md) |
| 总体框架 | **方案 B：Rust 确定性物理与配平核心（编译至 WebAssembly SIMD & 原生多线程双目标）+ Vite/TypeScript Monorepo + Three.js WebGPU/TSL 次世代渲染管线 + `.glb`/`.ktx2` 离线烘焙资产 + SolidJS 细粒度信号工作台 & GPU 示波器 + Tauri v2 跨平台桌面客户端** |
| 设计依据 | [`DESIGN.md`](../../DESIGN.md) 第 20–21 节、[`contracts.v5-nextgen.md`](contracts.v5-nextgen.md)、[`contracts.v4.md`](../archive/plan/contracts.v4.md)、[`f1-test-rig-plan.md`](f1-test-rig-plan.md) |
| 核心承诺 | **物理数值零退化**（与 `0.8.0` 黄金参考核逐模块对拍通过）、**高价值几何造型与算法最大化复用**、**Web PWA 与原生桌面双端同源交付**、**重构期并轨推进零停机窗口** |

---

## 1. 背景诊断与架构裁决

### 1.1 `0.8.0` 现状与实测瓶颈诊断

截至 `0.8.0`，FS-01 已完整闭环「五层参数体系 + 七柱台架激励 + 载荷敏感轮胎与四轮驱动制动 + CoP 空气动力学与牛顿稳态配平 + 2026 FIA F1 九分件曲面与同轴扭杆三层可视化 + 100 Hz 瞬态定格回放」，并建立了 12 套 Node 测试、6 套无头 Chrome 测试与 51 项审计门禁。

然而，为迁就早期“零构建器依赖、单文件 `index.html`（`1.99 MB` / `29,747` 行）双击即用”的交付约束，现行架构在**加载速度、高分屏/高刷运行性能、视觉表现上限与算力扩展性**四个维度已触及结构性天花板：

1. **首屏启动（TTI）存在五重主线程串行阻塞**：
   - **单包解析阻塞**：`tools/build.mjs` 将 `78 KB` CSS、`608 KB` 旧版 UMD `three.min.js`、`230.5 KB` Base64 车身网格字符串（`157,971 B` / `154.27 KiB` `deflateRaw` 压缩二进制经 Base64 膨胀约 `33%` 且混入 JS 语法解析）与 `1.07 MB` 源码拼入单一 `<script>` 闭包，无法并行流式加载、无法做引擎与资产分包缓存。
   - **纯 JS 解压与逐面 UV 分裂**：`src/js/18-car-asset.js` 在首帧前于主线程运行纯 JS `fsInflateRaw` 解压 `540,874 B` 数据，并对 `65,972` 个三角形逐面执行 CPU 三平面投影轴判定与边界顶点分裂（`38,454` → `40,050` 顶点）。
   - **启动期数万次 Canvas 2D 绘图与同步环境烘焙**：`src/js/10-scene.js` 与 `src/js/20-car.js` 共计生成 **25 张**程序化 Canvas 2D 贴图（仅 `createAsphaltTexture` 即执行 `27,000` 次 Canvas 2D 绘制与字符串分配；碳纤维贴图执行 `131,072` 次双层循环像素运算；另含 7 张高 DPI 车身拉花/字标贴图），并同步渲染 `PMREMGenerator`。
   - **首帧同步沉降与运行时射线投射**：`boot()` 首帧前同步执行 `900` 个物理子步（`1.8 s` 沉降）；`buildCar()` 每次执行均在 CPU 上运行 18 处贴花射线投射（`makeConformingPatchGeometry`）、4 处表面附着件射线锚定（后底板拉杆、车鼻皮托管、侧箱及引擎盖百叶窗）并遍历全底板顶点执行 `floorWheelPenetrations` 扫描。
   - **人工遮罩等待**：`src/js/40-app.js` 硬编码了最低 `480 ms` 的加载层驻留延迟。
2. **运行时帧率受困于渲染器配置、CSS 合成风暴与单线程争抢**：
   - **帧缓冲拷贝开销**：`WebGLRenderer` 常驻开启 `preserveDrawingBuffer: true` 与 `alpha: true`，破坏现代移动/桌面 GPU（尤其瓦片渲染与高刷屏）的零拷贝交换链翻转。
   - **浏览器全屏合成风暴**：透明画布上下叠加了多重 CSS 渐变、`.scene-wash`、全屏 SVG `feTurbulence` 噪点层 `.grain`（`mix-blend-mode: overlay`）、多块 `backdrop-filter: blur(22px)` 面板及每帧位移的 `.scene-label`（`backdrop-filter: blur(7px)`），导致 4K/Retina 视口下浏览器合成器开销远超物理计算本身。
   - **Draw Call 碎片化与 CPU 顶点更新**：全场景散落 `220+` 个独立 `THREE.Mesh`（悬架杆件、球头、衬套、紧固件未合批），扭杆检扭纹每帧在 CPU 重算顶点与法向并重传显存。
   - **主线程耦合**：`bench.mjs` 实测单车全链路单子步中位耗时仅 `0.0081 ms`（p95 `0.0221 ms`），但物理积分、WebGL 提交、高频命令式 DOM 遥测改写、双 Canvas 2D 示波重绘与按需动态自检（`~153 ms`）同抢一根主线程，易引发高刷屏 `1% Low FPS` 毛刺。
3. **渲染画质受限于 Three.js r149 无后处理前向管线**：
   - 无法引入现代屏幕空间环境光遮蔽（GTAO）、物理 HDR Mipmap Bloom、轮胎接地接触阴影（Contact Shadows）与抗锯齿后处理（SMAA/TAA）；
   - 缺少双层清漆各向异性材质（Anisotropic Clearcoat PBR），难以表现热压罐斜纹碳纤维随视角流动的真实光泽；
   - 缺少与物理量同源绑定的动态视觉反馈（刹车盘热辐射发光、底板钛合金滑块触底火花、抱死胎烟/胎痕、主动气动流线）。
4. **单核 JS 难以支撑下一代“参数空间批量扫掠与寻优”**：
   - 单次时域回放之外的核心工程诉求是 **双参数响应曲面扫掠（Setup Carpet Plot / Response Surface）**——一次性扫描 `32 × 32 = 1,024` 组调校参数在 6 秒（`3,072,000` 子步）路肩冲击/高速重刹下的 `CPLV`、触底时长与制动距离等高线图，以及后续 `1000–2000 Hz` 非簧载质量高频轮跳求解。这需要紧凑连续内存布局、无反射二进制导出与多核并行能力。

### 1.2 为什么选择「方案 B」作为总体重构框架

方案 B 将系统拆分为 **“Rust 双目标确定性计算内核 + 现代模块化 WebGPU/SolidJS 前端工作台 + Tauri v2 跨平台原生宿主”** 三层正交架构：

```mermaid
flowchart TB
  subgraph Compute["计算与协议层（Rust Dual-Target Workspace）"]
    Math["crates/fs01-math<br/>确定性 f64 Vec3 / Quat / 3x3 & NxN 求解器"]
    Phys["crates/fs01-physics<br/>五层配置 / 2026 硬点 3x3 雅可比反解 / 轮胎驱动<br/>CoP 气动 / 6-DOF 积分 / 牛顿配平 / 批量扫掠核"]
    Wasm["crates/fs01-wasm<br/>wasm32-unknown-unknown + SIMD<br/>#[repr(C)] 固定帧缓冲区与 O(1) 扫掠槽"]
    Math --> Phys --> Wasm
  end

  subgraph Assets["离线资产烘焙管线（Build-Time Only）"]
    Sculpt["packages/asset-pipeline<br/>复用 2026 F1 放样/翼型建模器 + 离线贴花与锚点烘焙"]
    GLB["fs01-2026-car.glb<br/>预分裂三平面 UV / 切线 / aZoneId / Meshopt 压缩"]
    KTX["textures/*.ktx2 + studio-env + manifest.v1.json<br/>BasisU POT 图集与纹理 / 确定性软灯箱 PMREM"]
    Sculpt --> GLB
    Sculpt --> KTX
  end

  subgraph Frontend["交互、示波与次世代渲染层（Vite + TypeScript）"]
    Proto["packages/protocol<br/>PhysicsBackend 统一接口 / TypedArray 内存偏移契约"]
    Render["packages/renderer<br/>Three.js r170+ WebGPURenderer (回退 WebGL2)<br/>TSL GPU 轴距与扭杆变形 / Instancing / GTAO & Bloom"]
    Osc["packages/oscilloscope<br/>WebGL2/WebGPU 60s 多通道示波器 / 呼吸摩擦圆 / 热力图"]
    WebUI["apps/web (SolidJS)<br/>细粒度 Signal 遥测绑定 / PWA 离线支持"]
    Proto --> Render
    Proto --> Osc
    Render --> WebUI
    Osc --> WebUI
  end

  subgraph Hosts["双端同源交付宿主"]
    Browser["现代浏览器 / PWA<br/>Physics Web Worker + 4-Worker Sweep Pool"]
    Desktop["apps/desktop (Tauri v2)<br/>原生链接 fs01-physics + Rayon 全核并行<br/>Parquet/CSV 高速落盘 / 多窗口示波坞"]
  end

  Wasm --> Browser
  Phys --> Desktop
  GLB --> Render
  KTX --> Render
  WebUI --> Browser
  WebUI --> Desktop
```

**核心收益总结**：
1. **零 GC 确定性与算力跃迁**：`Sim` 在 Rust 中保持确定性标量保序计算（与 V8 黄金真值 `0` 分歧），编译至原生机器码 + `rayon`（6C/12T 8 线程跑完 `1,024 × 3,000` 步实测 `666.7 ms <= 850 ms`）及共享 `WebAssembly.Module` 4-Worker Pool（实测 `2,145 ms <= 2,200 ms`，前台零掉帧）。
2. **保留高密度工程 UI 与双端分发优势**：借助 SolidJS 细粒度信号更新与 Tauri v2（单架构系统 WebView 安装包 `<= 15 MB`），同一套前端代码既可部署为即点即开的 Web/PWA 实验台，也可打包为拥有原生多核与本地文件能力的专业桌面软件。
3. **高价值既有资产不浪费**：`build-car-asset.mjs` 的全部 2026 FIA F1 型面数学定义、`18-car-asset.js` 的全包线零接缝变形公式、`00..08` 物理方程与状态机，以及既有 Node/浏览器物理与几何包络门禁全部转化为新架构的直接输入或对拍基准。

---

## 2. 目标仓库目录拓扑与模块职责

采用 **Workspace 并轨布局**（在里程碑 R5 正式切换前，保留原 `src/` 与 `tools/` 作为黄金参考真值源）：

```text
formula-simulator/
├── Cargo.toml                     # Rust Workspace 根配置（resolver = "2"，统一 lints 与 release/wasm-release 优化）
├── pnpm-workspace.yaml            # 前端多包 Workspace 配置
├── crates/
│   ├── fs01-math/                 # 纯 f64 Vec3, Quat, Mat3, V8 兼容标量数学与小规模线性求解器（no_std 兼容）
│   ├── fs01-physics/              # 核心物理、机构反解、轮胎、气动、牛顿配平、回放快照、30 项自检与参数扫掠核
│   ├── fs01-wasm/                 # wasm-bindgen 导出层、json_lite 轻量编解码与 #[repr(C)] 共享/传输缓冲区封装
│   └── fs01-parity-cli/           # Rust ↔ golden/v0.8.0 六组黄金真值差分对拍 CLI 与永久只读真值包 golden/v0.8.0/
├── packages/
│   ├── protocol/                  # 五层状态 TS 类型、参数元数据、144+30 FrameBuffer 内存视图解码器、PhysicsBackend 抽象
│   ├── asset-pipeline/            # [R2] 离线构建器：2026 F1 曲面方程直出 Meshopt .glb、离线贴花/表面附着件、.ktx2 图集与确定性 PMREM
│   ├── renderer/                  # [R3] Three.js WebGPURenderer/TSL 场景、GPU 车身/扭杆变形、Instancing、后处理与物理特效
│   └── oscilloscope/              # [R4] GPU/OffscreenCanvas 60s 示波坞、2x2 呼吸摩擦圆、A/B 叠图与 Carpet Plot 热力图引擎
├── apps/
│   ├── web/                       # [R1/R4] Vite + SolidJS 主实验台应用（含 Physics Worker / Sweep Worker Pool 与 PWA 配置）
│   └── desktop/                   # [R5] Tauri v2 桌面端宿主（链接 fs01-physics + rayon 多核命令、原生文件导出与多窗口管理）
├── archive/v0.8.0-legacy/         # [R5-3b 已只读归档] 原单文件构建链与 v0.8.0 历史源码
├── tools/                         # 原生 CDP 自动化门禁（9 项次世代脚本：browser-runner/test-wasm-browser/verify-r3..r5/capture-docs-nextgen）
└── docs/
    └── plan/
        ├── rust-webgpu-refactor-plan.md      # 本施工计划主册（R0–R5 全部闭环）
        ├── contracts.v5-nextgen.md           # 跨语言 Schema、二进制内存布局、离线资产与性能门禁唯一契约（v5.4）
        ├── r1-rust-wasm-stage-report.md      # R1 / R1.1 交付与严格门禁实测报告
        ├── r1.1-remediation-plan.md          # R1.1 修复与门禁收敛归档记录
        ├── r2-asset-pipeline-stage-report.md # R2 / R2.1 离线资产管线阶段实测报告
        ├── r3-renderer-stage-report.md       # R3 / R3.1 WebGPU/TSL 渲染管线阶段实测报告
        ├── r4-workbench-stage-report.md      # R4 / R4.1 SolidJS 工作台、GPU 示波器与热力图阶段实测报告
        └── r5-desktop-cutover-stage-report.md # R5 桌面端、PWA 与 v0.8.0 架构切换收口总报告
```

### 2.1 原 `src/js/*` 到新架构的精确映射表

| 原 `v0.8.0` 文件 | 行数 | 新架构目标模块 | 迁移策略 |
| --- | ---: | --- | --- |
| `src/js/00-core.js` | 1,560 | `crates/fs01-physics/src/{config,road,static_solver}.rs` + `packages/protocol` | 1:1 移植五层 Schema、曲率补偿扭杆标定与静力求解；剥离 `localStorage` 至前端持久化层 |
| `src/js/02-excitation.js` | 539 | `crates/fs01-physics/src/excitation.rs` | 1:1 纯函数移植四角路面激励、扫频与 10 项标准驾驶/气动机动波形 |
| `src/js/03-suspension.js` | 1,316 | `crates/fs01-physics/src/suspension.rs` | 1:1 移植 2026 硬点、3×3 解析雅可比轮架求解、摇臂闭合、扭转传动比、减震运动比与失败回退协议 |
| `src/js/04-tire.js` | 299 | `crates/fs01-physics/src/tire.rs` | 1:1 移植四配方载荷敏感峰值摩擦、松弛长度滤波与联合摩擦椭圆 |
| `src/js/05-body-dynamics.js` | 3,072 | `crates/fs01-physics/src/{dynamics,replay,selftest}.rs` | 1:1 移植 6-DOF 质心四元数积分、`HOLD/TIRE` 状态机、`simApplyForceAt` 四力矩桶、100 Hz 快照与自检 |
| `src/js/06-driveline.js` | 159 | `crates/fs01-physics/src/driveline.rs` | 1:1 移植后轴等扭矩驱动、制动分配与单步过零防倒转（新增制动盘热功率积分供视觉红热特效读取） |
| `src/js/07-aero.js` | 173 | `crates/fs01-physics/src/aero.rs` | 1:1 移植 CoP 压力中心下压力、阻力与 `aero` 力矩桶 |
| `src/js/08-trim.js` | 950 | `crates/fs01-physics/src/trim.rs` | 1:1 移植 `static / cruise / corner` 同伦延拓阻尼牛顿配平器与超包线二分定界 |
| `tools/build-car-asset.mjs` + `18-car-asset.js` | 2,925 | `packages/asset-pipeline` + `packages/renderer/src/shaders/bodyDeform.ts` | 曲面放样、贴花射线与表面附着件锚定前移至离线生成 `.glb`；全包线轴距/底板变形映射与 $J^{-T}$ 法向迁入 GPU TSL 顶点着色器 |
| `src/js/10-scene.js` + `20-car.js` + `22-car-dynamics.js` | 11,423 | `packages/asset-pipeline`（离线纹理/图集/环境）+ `packages/renderer` | 废除启动期 Canvas 绘图与运行时贴花射线；重构为 `.glb` 装配、`InstancedMesh`/`BatchedMesh`、GTAO/Bloom 后处理与 GPU 扭杆检扭 |
| `src/js/30-ui.js` + `src/index.template.html` + `src/styles.css` | 6,615 | `apps/web/src/components/*`（SolidJS） | 拆分为模块化无障碍组件，遥测数值经细粒度 Signal 直绑 DOM 文本节点，移除全屏 CSS 模糊合成层 |
| `src/js/32-oscilloscope.js` | 1,502 | `packages/oscilloscope` | 升级为 WebGL2/WebGPU 60 s 多通道示波画布、呼吸摩擦圆与双参数 Carpet Plot 渲染器 |
| `src/js/40-app.js` | 1,533 | `apps/web/src/runtime/*` + `apps/desktop/src-tauri` | 拆分为主线程渲染调度器、Physics Worker 通信桥、存档迁移器与 Tauri 原生命令桥 |

---

## 3. 核心跨层技术契约设计

精确字节偏移与公开类型以冻结契约 [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) 为唯一权威来源：

### 3.1 零序列化帧传输内存契约（`144 核心 + 30 扩展 = 174 × f64`）

严禁在 `60–240 Hz` 实时渲染路径上使用 JSON 序列化或大对象结构化克隆。Rust 物理核在每次步进或回放定格后，向固定布局连续 `f64` 缓冲区导出 **核心帧 `FrameTransportBuffer`（`144 × f64 = 1,152 B`）** 与 **扩展遥测帧 `FrameExtensionBuffer`（`30 × f64 = 240 B`，合计 `1,392 B`）**：

1. **跨源隔离环境（`crossOriginIsolated === true`，含配置 COOP/COEP 的标准部署 Web 端与启用跨源隔离头的桌面宿主）**：启用 `SharedArrayBuffer` 无锁三重缓冲（SPSC 代数复查 claim/release），主线程零拷贝直接读取 `Float64Array` 视图。
2. **无自定义安全头的静态托管或未开启跨源隔离的桌面自定义协议（如部分 WebKitGTK / WKWebView `tauri://localhost`）**：按契约 §6.3 自动回退为预分配双缓冲 `ArrayBuffer` 乒乓 `Transferable` 所有权移交，上层渲染与示波业务代码无感切换（严禁仅凭 Tauri 宿主名称假定跨源隔离）。

### 3.2 Tauri 桌面端「混合双引擎」执行契约

- **实时交互环路（500–2000 Hz 自由积分 + 100 Hz 示波采样 + 历史帧拖动定格）**：与 Web 端完全一致，运行在前端 Physics Web Worker 内的 `fs01-wasm` 实例中，规避逐帧跨进程窗口 IPC 抖动。
- **重算力批处理与原生 I/O（参数网格扫掠 `.parquet` 落盘、`6,000` 帧 `.fs01replay`/`.csv` 高速导出）**：通过 Tauri v2 二进制 `ipc::Channel` 直接调用宿主进程原生编译的 `fs01-physics` + `rayon` 线程池，完成后经 `sweepRegisterResult`（`crossBackend: true`）注册回实时 Worker；两端共用同一份 `crates/fs01-physics` 源码，同后端保持逐位一致，跨引擎（Linux `webkit2gtk` / macOS `WKWebView` JSC `libm` vs 原生内置 V8 `fdlibm`）按契约 `v5.4` §10.3 在 `< 1e-6` 容差内完成原子 `sweepApply` 复核。

### 3.3 GPU 顶点变形与离线烘焙铁律

1. **零启动期烘焙**：严禁在浏览器运行时调用 Canvas 2D 逐像素生成 3D 场景贴图、严禁在首帧同步运行 `PMREMGenerator`、严禁在 `buildCar` / 尺寸热更新路径中调用 CPU `Raycaster` 投射贴花或定位表面附着件（按需诊断探针 `sceneProbe` / `suspensionPackagingProbe` 与交互拾取除外）。上述全部工序统一收归 `packages/asset-pipeline` 构建期离线完成。
2. **GPU 参数化底盘变形（TSL Node Shader）**：离线 `.glb` 为 9 个核心车身分件与静态表面贴花/附着件顶点携带基准坐标、基准法向、预分裂无撕裂 UV、MikkTSpace 切线与变形分区编号 `aZoneId`（`0..6` 枚举，对应 `front`、`rear`、`bodyRearBridge`、`gearbox`、`frontSpan`、`rearSpan`、`bridge` 7 条解析映射分支；随 `aeroLevel` 偏转的尾翼活动襟翼贴花 `rear-wing-decal` 保持铰接局部节点坐标）。运行时调整 `wheelbase`、`trackFront`、`trackRear`、`wheelRadius`、`tireWidthF/R` 时仅更新 `< 16` 个 `float` Uniform，由 GPU 顶点着色器按 `18-car-asset.js` 同构公式实时计算变形位置与解析 $J^{-T}$ 法向，实现 **`0 ms` 零重建延迟缩放**。

---

## 4. 分阶段施工路线与子批次拆解（R0 – R5）

全工程划分为 **6 个大阶段（R0–R5）**。每个阶段均可独立验证闭环；在 R5-3 正式切换前，仓库既有 `npm run ci` 始终保持可运行。

```mermaid
flowchart LR
  R0["R0 底座与黄金对拍护栏 ✓"] --> R1["R1 / R1.1 Rust 物理核与 WASM ✓"]
  R0 --> R2["R2 / R2.1 .glb / .ktx2 离线资产管线 ✓"]
  R1 --> R3["R3 / R3.1 WebGPU / TSL 次世代渲染 ✓"]
  R2 --> R3
  R1 --> R4["R4 SolidJS 工作台 / GPU 示波器 / 热力图 ✓"]
  R3 --> R4
  R4 --> R5["R5 Tauri v2 桌面端、PWA 与 v0.8.0 架构切换收口 ✓"]
```

---

### 阶段 R0：工程底座搭建与黄金真值护栏冻结（已完成 ✓）

| 批次 | 工作内容 | 涉及目录 / 产物 | 出口验收门禁 |
| --- | --- | --- | --- |
| **R0-0** | 起草并冻结 [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) | `docs/plan/contracts.v5-nextgen.md` | 纯文档提交；所有跨边界字段名、类型、单位、错误码无歧义冻结（`73ce014`） |
| **R0-1** | 初始化根目录 `Cargo.toml` 与 `pnpm-workspace.yaml`，建立 `crates/*` 与 `packages/protocol` | `Cargo.toml`、`pnpm-workspace.yaml`、`crates/*`、`packages/protocol` | `cargo test --workspace`、`pnpm -r typecheck` 与既有 `npm run ci:node` 同时绿灯（`5c4001b`） |
| **R0-2** | 编写黄金真值导出工具 `tools/export-golden-vectors.mjs` 与 `fs01-parity-cli` 对拍框架 | `tools/export-golden-vectors.mjs`、`crates/fs01-parity-cli` | 94/94 黄金测试与 SHA-256 校验通过（`57fcdc1`、`e373d02`） |

---

### 阶段 R1（含 R1.1 收口）：Rust 核心物理与配平引擎实现及逐位对拍闭环（已完成 ✓）

详见 [`r1-rust-wasm-stage-report.md`](../archive/v0.8.0/plan/r1-rust-wasm-stage-report.md) 与 [`r1.1-remediation-plan.md`](../archive/v0.8.0/plan/r1.1-remediation-plan.md)。六组对拍全部 `0` 分歧（`maxAbs = 0.0`），WASM 产物 `gzip = 122,484 B <= 120 KiB`，6C/12T 参考机 8 线程 `32×32×3000` 扫掠 `666.74 ms <= 850 ms`，Chrome 156 4-Worker Pool 扫掠 `2,145.12 ms <= 2,200 ms`（`droppedFrames = 0`），生命周期内存斜率 `< 70 B/轮 < 512 B/轮`。

---

### 阶段 R2：离线资产管线现代化（`.glb` Meshopt + `.ktx2` BasisU + 确定性环境包，已完成 ✓）

**施工状态**：R2-1 与 R2-2 已完成全部纯离线门禁、81 组尺寸矩阵及双进程逐文件 SHA-256 复建，实测证据见 [`r2-asset-pipeline-stage-report.md`](../archive/v0.8.0/plan/r2-asset-pipeline-stage-report.md)。

**阶段目标**：在不依赖 R3 浏览器渲染器与 R5 桌面宿主的前提下，最大化复用 `tools/build-car-asset.mjs` 的 2026 FIA F1 九分件高精造型与 `20-car.js` / `10-scene.js` 全部程序化贴花与纹理设计，将耗时几何分裂、射线贴合、表面附着件定位、25 项程序化贴图绘制与软灯箱环境积分彻底前移至构建期确定性管线。

| 批次 | 工作内容 | 涉及主要模块 | 出口验收门禁（R2 纯离线独立阻断） |
| --- | --- | --- | --- |
| **R2-0** | 归档施工主册并发布契约 `v5.2` 离线资产门禁校准：消除 `120 KiB` 原始 GLB 与 `650 KiB` 含浮点环境总量的算术冲突，区分闭合壳体与开放贴花几何判据，并将 R3/R5 运行时门禁从 R2 入库阻断中解耦 | `docs/plan/rust-webgpu-refactor-plan.md`（原 `v1-rust-webgpu-refactor-plan.md`）、`docs/plan/contracts.v5-nextgen.md`、`docs/README.md` | 纯文档基线提交；既有 `pnpm -r test`（含契约漂移守卫）、`cargo test --workspace --locked` 与 `npm run build:check` 全绿 |
| **R2-1** | 建立 `packages/asset-pipeline` 网格与贴花烘焙器：复用 `build-car-asset.mjs` 全部 2026 F1 曲面放样与翼型扫掠方程，离线完成法向感知三平面 UV 分裂、MikkTSpace `TANGENT` 生成、`aZoneId`（`0..6` 共 7 类变形区映射至 9 个命名核心车身网格，保留 4 个 `envelope-*` 闭合包络名）写入；将 `20-car.js` 运行时执行的 18 处 `makeConformingPatchGeometry` 拉花/字标贴花（`rear-wing-decal` 保持活动襟翼局部节点坐标，不并入静态尾翼）及 4 处非贴花 `Raycaster` 表面附着件（后底板拉杆、车鼻皮托管、侧箱与引擎盖散热百叶窗）统一完成离线烘焙或解析锚点导出，产出启用 `EXT_meshopt_compression` + `KHR_mesh_quantization` 的标准 `fs01-2026-car.glb` | `packages/asset-pipeline/src/mesh-baker.mjs` | ① **分类几何健康**：9 个 `closedShell` 分裂/量化前源流形 100% 水密且 `signedVolume > 0`，导出 `.glb` 上 `0` 退化面、法向/切线单位有限、`0` 倒置面、`0` 跨轴撕裂 UV 三角；`decalPatch` 断言离线投射 `rayMisses === 0`、朝外法向一致、`0` 埋入顶点；<br>② **双层体积门禁**：`fs01-2026-car.glb` 原始字节 **`<= 600 KiB`** 且 `gzip -9` **`<= 280 KiB`**；<br>③ **解码性能**：固定参考 runner 预热后 30 次测 GLB 解析 + Meshopt 缓冲区解码 **`p95 < 5.0 ms`**；<br>④ **离线参数矩阵变形探针**：合法尺寸矩阵下 `rearBodyGapMm === 0`、`rearWingPylonOverlapMm === 0`、`floorWheelPenetrations === 0`（含 `0°/±18°` 转向）、`bargeboardMaxAbsZ <= frontWingMaxAbsZ + 1e-4`、贴花 `0` 埋入 |
| **R2-2** | 离线纹理、POT 图集与确定性软灯箱环境烘焙器：覆盖 `10-scene.js`（14 项）与 `20-car.js`（11 项）全部 25 项程序化贴图及新增双层斜纹碳纤维 PBR 贴图（允许将字标/铭牌合并为 2 的幂次 POT 拉花图集以消除 `512×96` / `512×384` / `512×192` NPOT mip 对齐边界，并将线性粗糙度/金属度/各向异性合并通道打包），基于仓库自带开源字体与纯 CPU 渲染器编码 `.ktx2`（法向/高精刻度/字标图集用 `UASTC + Zstd`，漫反射用 `ETC1S` 或 `UASTC + Zstd`），同时由纯 CPU 确定性积分产出软灯箱 HDR PMREM 环境资产（`studio-env.ktx2` 或支持原生 `DecompressionStream` 解压的压缩 `studio-env.bin`）与 `manifest.v1.json` | `packages/asset-pipeline/src/texture-baker.mjs`、`packages/asset-pipeline/src/verify-assets.mjs` | ① **磁盘总预算**：全部 `.ktx2` + `studio-env` + `manifest.v1.json` 合计 **`<= 1,400 KiB`**；<br>② **LDR 显存压缩率**：LDR `.ktx2` 按目标桌面（`BC7/BC5/BC3/BC1`）与移动（`ASTC_4x4/ETC2`）压缩格式逐面逐 mip 求和，相对同尺寸同 mip `RGBA8` 基线下降 **`>= 65%`**（浮点 HDR 环境图独立核算）；<br>③ **编码与元数据校验**：KTX2 Header / DFD / `supercompressionScheme`（ETC1S=`1`、UASTC+Zstd=`2`）、sRGB/Linear 色彩空间与 `manifest.v1.json` 全字段断言全绿；<br>④ **可重复构建**：独立输出目录连续构建两次全部产物 `SHA-256` 100% 一致 |

---

### 阶段 R3（含 R3.1 整改收口）：Three.js WebGPU / TSL 次世代渲染引擎与 GPU 变形（`packages/renderer`，已完成 ✓）

**施工状态**：`R3-1 ~ R3-4` 与 `R3.1-1 ~ R3.1-6` 全部整改与 26/26 无头 Chrome CDP + 真实 WASM 门禁已闭环（`19bb3e7`），详见 [`r3-renderer-stage-report.md`](../archive/v0.8.0/plan/r3-renderer-stage-report.md) 与 [`r3.1-remediation-plan.md`](../archive/v0.8.0/plan/r3.1-remediation-plan.md)。

**阶段目标**：升级至 Three.js r170+ `WebGPURenderer`（自动回退 WebGL2），消费 R2 受控资产清零客户端启动烘焙，用 GPU 着色器接管参数化底盘变形与扭杆检扭，通过合批压降 Draw Calls，并落地次世代工业数字孪生光影与物理特效。

| 批次 | 工作内容 | 涉及主要模块 | 出口验收门禁 |
| --- | --- | --- | --- |
| **R3-1** | 搭建 `packages/renderer` 核心场景、受控资产加载器与相机控制器：接入 Three.js r170+ `WebGPURenderer`（无 WebGPU 环境无缝回退 `WebGL2`），加载 R2 `.ktx2` 与预烘焙 `studio-env`，显式关闭 `preserveDrawingBuffer` 与 `alpha` 透明通道；完整迁移 `1–5` 正交/透视预设、4 个内部机构剖视跟随相机、`Follow Orbit` / `Chase` 相机及幂等 `dispose()` 资源记账 | `packages/renderer/src/{engine,assets,camera,lifecycle}.ts` | WebGPU 与 WebGL2 双后端初始化与切换稳定；Playwright 启动计数验证 **`Canvas2D 纹理绘制 = 0`、`首帧运行时 PMREM = 0`**；销毁重建 20 次几何体/材质/贴图/RenderTarget 泄漏计数严格为 **`0`** |
| **R3-2** | GPU 着色器变形与全车机械合批装配：用 TSL 实现车身 9 分件、贴花与表面附着件的实时参数化变形（`fsMapBodyRearBridgeX`、`fsMapFloorPoint` 及解析 $J^{-T}$ 法向）以及同轴扭杆/防倾杆连续螺旋检扭纹 + 双极/单极热力发光着色；将四角叉臂、推拉杆、横拉杆、球头、衬套、轮毂螺母、制动卡钳等对称重复件全面重构为 `InstancedMesh` / `BatchedMesh` | `packages/renderer/src/{car,suspension,shaders/*}.ts` | 拖动轴距 `3.20..3.90 m`、轮距与轮径时 **CPU 网格重建耗时 `= 0 ms`** 且 **`buildCar / updateDims` 路径 `Raycaster = 0`**（豁免按需测试探针 `sceneProbe` / `suspensionPackagingProbe`）；浏览器 `scene probe` 验证极限尺寸下无接缝、无底板穿模、内部悬架件 `outside === 0`；整车常态/剖视总 Draw Calls **`<= 28`** |
| **R3-3** | 次世代 PBR 材质与后处理管线：上线 **Anisotropic Clearcoat 碳纤维材质**；接入 **GTAO 环境光遮蔽**、**物理 HDR Mipmap Bloom**、**轮胎接地 Contact Shadows** 与 **SMAA**；将原 CSS 径向背景光、暗角与微颗粒合并进末尾 Tonemapping Shader Pass | `packages/renderer/src/{materials,postprocessing}.ts` | 1080p/1440p Balanced 参考档下整套场景 + 后处理 GPU 帧耗时 **`<= 3.5 ms`**，提供三档画质预设；页面 DOM 全屏混合模糊遮罩层清零 |
| **R3-4** | 物理同源动态视觉反馈（由 `view` 层独立控制显隐，零物理副作用）：① 制动盘展示热模型驱动的**暗红→亮橙黑体热辐射**（契约 §11）；② `bumpStopForce > 0` 驱动的**底板钛合金滑块擦地火花 GPU Instanced 粒子**；③ 轮胎 `LOCK / SPIN / SLIDE` 驱动的**试验场动态胎印条带与锁死青烟**；④ `aeroEvaluate` 驱动的**前后翼/扩散器 CoP 三维气流丝带** | `packages/renderer/src/fx/{brakeGlow,skidSparks,tireMarks,aeroStreamlines}.ts` | 静止或未触发物理阈值时特效严格静默；`300→80 重刹` 可见前盘温升与抱死青烟，`290 吃路肩` 触底可见底板火花；关闭开关时不创建对应 GPU Pass 且物理/回放逐位不变 |

---

### 阶段 R4（含 R4.1 整改收口）：SolidJS 细粒度信号工作台、GPU 示波器与调校热力图（`apps/web` & `packages/oscilloscope`，已完成 ✓）

**施工状态**：`R4-0`（`d6e4338`）、`R4-1`（`39588ce`）、`R4-2`（`fa33119`）、`R4-3`（`073b368`）及 **`R4.1` 审阅整改收口**（闭环 [`r4-review-2026-12-02.md`](../archive/v0.8.0/review/r4/r4-review-2026-12-02.md) 全部 5 P0 / 21 P1 / 19 项去重 P2 与 P3 清理，详见 **[`r4.1-remediation-plan.md`](../archive/v0.8.0/plan/r4.1-remediation-plan.md)**）已全部完成并通过全量串行门禁复验，正式解除 `NO-GO for R5`；完整实测记录与 `DEFERRED_NO_HW_GPU` 边界说明见 **[`r4-workbench-stage-report.md`](../archive/v0.8.0/plan/r4-workbench-stage-report.md)**：
- **R4.1 终验核心门禁实测摘要（2026-12-02，锁定 `Node v22.22.1` + Headless Chrome 156 WebGPU `google/swiftshader`）**：`cargo test --workspace --locked` `184 passed`（`fs01-wasm` `31/31`）、`fs01-wasm` 确定性 `gzip -9 -cn < = 146,939 B <= 147,456 B`（余量 `517 B`，42 raw + 42 bound + Node 冒烟）、`pnpm -r typecheck` 5/5 0 errors、`pnpm -r test` **268 pass**（`49 + 88 + 21 + 58 + 52`，1 skip）、`pnpm -r build` 5/5 通过且 `asset-pipeline` 解耦不写脏 R2 目录、`npm run build:check` 完好、`ci:r2` `23/23` SHA-256 零差异（22 项二进制资产 0 改动）、`ci:r3` PASS（60 轮 `0` 泄漏，斜率 `-563.9 B/cycle < 512`）、`ci:r4:workbench` **23/23**（20 轮冷启 nearest-rank `shellReadyP95 = 212.41 ms <= 220 ms`、真实 330 帧 WASM 遥测 `median = 0.045 ms / p95 = 0.110 ms`、DOM vs WASM 真值一致、`+10.000/-10.000 ms` 精确步进、真实 `window.resize`、`*` 831 元素 0 模糊）、`ci:r4:oscilloscope` **10/10**（6,000 帧 30 预热 + 60 实测：波形 `p95 = 0.350 ms` / 摩擦圆 `p95 = 0.245 ms` / `longTasks = []`、真实 UI 交互与三类负例全过）、`ci:r4:sweep` **9/9**（完整契约 `32×32 6.0 s / 3,000 步` 并发扫掠 **`2,489.8 ms <= 2,800 ms`**、Carpet CPU `p95 = 0.605 ms`、精确格点 `(22, 8)` `bitExact` + `staticFeatures` 刷新、`E_STALE_REVISION` 拒收、`longTasks = []`）；`ci:r4` 已正式接入根 `npm run ci` 与 `.github/workflows/ci.yml`（依赖硬件光栅的墙钟指标按 §13 诚实标 `DEFERRED_NO_HW_GPU`）。

**前置与施工纪律（已闭环 [`r4-gate-review-2026-12-01.md`](../archive/v0.8.0/review/r4/r4-gate-review-2026-12-01.md) `R4-G01`～`R4-G08`）**：按契约 §14.2 先行完成 `R4-0`（[`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) 升至 `v5.3` 并同步 `@fs01/protocol`、`fs01-wasm` 与 Worker 底座），再依次闭环 `R4-1`、`R4-2`、`R4-3`。

| 批次 | 工作内容 | 涉及主要模块 | 出口验收门禁 |
| --- | --- | --- | --- |
| **R4-0** | **契约 `v5.3` 与 R4 协议/WASM 底座校准（`R4-G01`～`R4-G08` 闭环前置）**：<br>① 升级 [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) 至 `v5.3`（更新 §8.1/§8.3、§9.4、§10.1–§10.3、§12.2、§13/§14.3）；<br>② 扩充 `PhysicsBackend` 与 Worker 协议：增补 `setPlaybackRate(rate)`、`exportReplay()`、`readReplaySeries(replaySessionId)`、`runSelfTests(expected?)`、`BackendReady`/`ConfigAck` 附带 `staticFeatures`（含 `levelLoads` 与 `±30 mm` 悬架运动学曲线 `suspKinematicsSweep`），以及定长无锁 **`100 Hz` 示波遥测采样环形队列（或批量增量拉取通道）**；大载荷二进制消息（`openReplay`/`exportReplay` 等）强制走 `Transferable` 且绕过 `MAX_CACHED_RESPONSES = 128` 幂等缓存；<br>③ 补齐 `fs01-wasm` 对 `selftest`（30 项自检）、`.fs01replay` 完整状态导入校验/导出与 `staticFeatures` 的导出，并按**方案 A（推荐）**校准单包体积门限至 `gzip <= 144 KiB`（保留 `crates/fs01-wasm/build.sh` 硬阻断；备选方案 B 见下方细则）；<br>④ 解耦扫掠工况与实时步数锁：允许 `SweepRequestV1.base.input` 独立指定 `startTime = 0, loop = false` 目标预设工况，移除 `crates/fs01-wasm/src/instance.rs` 中未文档化的 `step_count == base_effective_step` 与 `live.current_input` 相等锁，保持 `revisions` + `physicsConfigHash` 原子校验 | `docs/plan/contracts.v5-nextgen.md`、`packages/protocol/*`、`crates/fs01-wasm/*`、`apps/web/src/{workers,wasm}/*` | `contract-drift.test.ts`、`schema.test.ts`、`cargo test --workspace --locked`、`pnpm -r typecheck && pnpm -r test`、`.wasm` `gzip <= 144 KiB` 硬拦截与既有 `ci:r2`/`ci:r3` 100% 绿灯；`100 Hz` 采样环在 `0.05×–2×` 倍速下零丢帧单测通过；实时推进步数后 `sweepApply` 在配置未变时成功且逐位一致、修改 `spec/setup/condition` 后严格拒绝 `E_STALE_REVISION` |
| **R4-1** | `apps/web` SolidJS 五层实验台工作台重构：完整迁移顶栏常驻播控条（`0.05×–2×` 六档倍速对接 `setPlaybackRate`、`±10 ms` 单步、定格徽标）、左栏三页签、临时预设非破坏还原条、右栏静态调校特征卡（消费 `staticFeatures` 与 `#kinematicsCanvas`）、`#elasticCard` 弹性件瞬态卡、四角载荷条、底部单行模型健康栏、30 项自检弹窗（消费 `runSelfTests`）与兼容 `preserveDrawingBuffer: false` 的按需工程截图海报导出（`exportScreenshot`）；将 `packages/renderer/src/assets.ts` 的 `loadR2Assets()`（GLB / `studio-env.bin` / `KTX2Loader`）改造为并行流水线；保留 `v0.8.0 / v1 / v2 -> v3` `localStorage` 无损迁移与 JSON 调车单导入导出 | `apps/web/src/{components,stores,persistence}/*`、`packages/renderer/src/assets.ts` | ① **主线程遥测 UI**：仅统计 `performance.mark('fs01-ui-telemetry-start/end')` 包裹的纯主线程遥测 Signal 同步脚本段（不含 3D 渲染、示波器绘制与异步 Layout），预热 30 帧后采样 300 帧达到 **`median <= 0.15 ms`、`p95 <= 0.35 ms`**（另报 `p99`/`max` 供诊断）；<br>② **两级 Web TTI**：**`fs01-shell-ready`**（SolidJS 工作台可交互 + `PhysicsWorker` `BackendReady`）本地高速网冷启动 **`p95 <= 220 ms`**；**`fs01-app-ready`**（含 20 张 KTX2 转码 + WebGPU 首帧 TSL 编译输出首个有效 3D 帧）实体 GPU 参考机**冷启动 `<= 600 ms`、热缓存重载 `<= 250 ms`**（无头 `SwiftShader` 标记 `DEFERRED_NO_HW_GPU` 豁免绝对冷启耗时）；<br>③ **零烘焙边界**：E2E 断言精确限定于 `packages/renderer` 3D 纹理烘焙/上传路径 **`canvas2dTextureUploads === 0`** 与首屏启动期 3D 贴图 `Canvas2D === 0`，显式豁免 UI 工程海报导出与非 3D 2D 图表/文字层；<br>④ 移除浮动 3D 标签 `backdrop-filter`；键盘快捷键、点击精调、双击复位、`1280` 互斥面板与 `<= 980 px` 移动抽屉全部通过无障碍回归 |
| **R4-2** | `packages/oscilloscope` 硬件加速多通道示波坞、呼吸摩擦圆与 `.fs01replay` 文件回放：消费 `100 Hz` 无损采样环基于 WebGL2/WebGPU 重写时域波形图与 2×2 呼吸式摩擦圆；支持 `60.0 s`（`6,000` 帧）无级缩放、Pin A / Compare B 虚实叠图、游标双向定格重建 3D 姿态及通过 Worker 异步导出/打开 `.csv` / `.fs01replay`（契约 §9.4，支持在确定性 CBOR 外层包裹同规确定性 RFC 1952 `gzip`，全程走 `Transferable` 且绕过 `MAX_CACHED_RESPONSES = 128` 响应缓存） | `packages/oscilloscope/src/*`、`apps/web/src/replay/*` | ① **示波器单帧渲染预算（硬阻断）**：`6,000` 帧满缓冲 + A/B 同屏缩放拖动下，示波器自身每帧 CPU 提交 **`p95 <= 2.0 ms`**（有硬件 GPU 时间戳时同步验示波器 GPU **`p95 <= 1.5 ms`**），且主线程 **`long task (> 50 ms) === 0`**；<br>② **宿主帧率稳定性**：实体 GPU 参考机维持宿主原生刷新率不掉帧（`60 Hz` 屏 `rAF p95 <= 18.5 ms`；`120 Hz` VSync 实体参考机单列验证 `p95 <= 9.5 ms`）；无头 `SwiftShader` 仅考核单帧纯 CPU 数据准备耗时与 `long task === 0`，豁免墙钟 `rAF` 间隔；<br>③ `.fs01replay` 往返校验与实时物理状态零污染通过；大文件导入/导出全程在 Worker 异步处理且主线程单任务阻塞 **`< 50 ms`** |
| **R4-3** | **上线「双参数调校响应曲面（Setup Carpet Plot）」工作台**：支持任选 X/Y 两个允许调校轴（共 17 个数值轴，契约 §10.1）、网格分辨率及独立于当前实时车输入的指定工况预设（`startTime = 0, loop = false`），后台调度 Web WASM Worker Pool（支持自适应 `3-Worker` 为前台 3D 留核）或原生 `rayon`（Tauri）并行执行，实时绘制等高线热力图，支持悬停读数、中途取消与**点击热力图任意格点一键 `sweepApply` 原子套用并重跑验证** | `packages/oscilloscope/src/carpetPlot.ts`、`apps/web/src/components/SweepModal.tsx` | ① 保留 `<= 2,200 ms`（`droppedFrames === 0`）作为 `test-wasm-browser.mjs` 纯 `SweepWorkerPool` 内核基准门禁；<br>② **完整 3D 工作台并发扫掠门禁**：6C/12T 实体 GPU 参考机总耗时 **`<= 2,800 ms`**，前台 `rAF` 帧间隔 **`p95 <= 20.0 ms`**、**`long task (> 50 ms) === 0`**（允许全过程 `> 33.4 ms` 偶发帧 `<= 2` 帧）；无头 `SwiftShader` 仅考核功能正确性与主线程 `long task === 0`；<br>③ 陈旧 `revisions` / `physicsConfigHash` 套用严格拒绝（`E_STALE_REVISION`）；未修改 `spec/setup/condition` 状态下 `sweepApply` 后按 `request.base.input` 单次实跑与该格逐位一致 |

#### R4 门禁校准与跨阶段资产哈希同步细则（`R4-G01` ～ `R4-G08`）

1. **契约先行与零破坏演进**：`R3.1` 整改期间保持 `contracts.v5-nextgen.md`（`v5.2`）冻结不变；进入 `R4-0` 后一次性完成 `v5.3` 契约修订与 `@fs01/protocol` / `fs01-wasm` 同步更新，确保 `contract-drift.test.ts` 全程绿灯。
2. **`.wasm` 体积预算双方案裁决（`R4-G03`）**：默认采用**方案 A（推荐，单模块简洁架构）**，将纳入 30 项自检、`.fs01replay` 编解码与 `staticFeatures` 导出后的单包上限校准至 **`gzip <= 144 KiB`（`147,456 B`）** 并保持 `crates/fs01-wasm/build.sh` 硬阻断；若后续需严守首屏冷包体积，可切换**方案 B（双包按需拆包）**：核心实时物理包维持 `gzip <= 120 KiB`，非首屏冷路径（30 项自检 + `.fs01replay` 编解码器）编译为独立按需加载辅助包（`gzip <= 48 KiB`）。
3. **R4 期间 `pnpm-lock.yaml` 变动与 R2 资产哈希同步细则（`R4-G08`）**：在 `R5-3` 彻底解耦 `pnpm-lock.yaml` 之前，R4 新建 `packages/oscilloscope` 或安装 `solid-js` / `vite-plugin-solid` 必将改动根 `pnpm-lock.yaml`。允许且必须在锁定的 **`Node v22.22.1`** 环境下仅同步更新 `packages/asset-pipeline/assets/manifest.v1.json` 中的 `sourceHash`（对齐 `R3.1-1` 做法），同时强断言全部 **22 项二进制产物**（`.glb`、`.ktx2`、`studio-env.bin`）字节与 `SHA-256` **100% 不变**且 `npm run ci:r2` 全绿。
4. **无头 `SwiftShader` 软光栅分级验证纪律**：在无实体 GPU 的 CI / WSL2 `SwiftShader` 环境下，诚实标记 `DEFERRED_NO_HW_GPU` 豁免依赖硬件光栅的墙钟 `rAF` 间隔与 `fs01-app-ready` 绝对冷启耗时，但仍强制拦截纯 CPU 数据准备耗时、主线程 `long task === 0`、零泄漏、协议一致与数值逐位对拍。

---

### 阶段 R5：Tauri v2 跨平台桌面封装、全量验收切换与 `v0.8.0` 重构收口（`apps/desktop` & Cutover，已完成 ✓）

**施工状态**：`R5-0`（`0c43497`）、`R5-1`（`f72dca2`）、`R5-2`（`70bae9f`）、`R5-3a`（`1997df9`）及 `R5-3b/3c`（旧链归档 `archive/v0.8.0-legacy/`、Node `24.22.1` LTS 与三平台 CI 矩阵、次世代 17 张高清预览图与文档收口）已全部闭环并通过独立复验，详见 **[`r5-desktop-cutover-stage-report.md`](../archive/v0.8.0/plan/r5-desktop-cutover-stage-report.md)**：
- **`R5-0`（`0c43497` ✓）**：归档 [`r5-gate-review-2026-12-02.md`](../archive/v0.8.0/review/r5/r5-gate-review-2026-12-02.md)（`R5-G01`～`R5-G08`），契约升至 `v5.4`，落地 `crossBackend` 跨引擎扫掠校验（同后端 `0 ULP` / 跨引擎 `< 1e-6`）、WASM 单包 `<= 148 KiB` 门限与 `tools/browser-runner.mjs` 惰性导入解耦。
- **`R5-1`（`f72dca2` ✓）**：Tauri v2 `tauri-hybrid` 独立 Cargo workspace 落地；启用 `strip = "symbols"` 后 Linux 单架构 `.deb = 4.20 MB <= 15 MB`；10 轮 `xvfb-run` 独立进程断网冷启 `10/10` 达标（`0` 错误、`0` SW 注册、`DEFERRED_NO_HW_GPU`）；原生 `rayon` 16×16 二进制扫掠 + `crossBackend: true` 原子 `sweepApply` 实测 `maxAbsDiff = 1.08e-12–1.19e-12 < 1e-6`；原生文件 Open 严格拒绝 `.parquet`/`.csv`（`E_UNSUPPORTED`），Save 全通 `.fs01replay`/`.csv`/`.json`/`.parquet`（`PAR1` 魔数与冻结列通过）；副屏示波坞 `InvokeBody::Raw` + 二进制 `ipc::Channel` 实测 6,000 帧同步与关窗订阅归零零泄漏。
- **`R5-2`（`70bae9f` ✓）**：`apps/web` PWA 严格延迟至 `fs01-app-ready` 后注册（`+451–457 ms`），双次构建 `dist/sw.js` `SHA-256` 逐字节一致（确定性预缓存 35/35 本地资产、0 外链）；`verify-r5-pwa.mjs` **10/10 PASS**（真断网 + 关闭上游 HTTP 服务重载后 `controlledBySw=true`、`crossOriginIsolated=true`、`SharedArrayBuffer`、`upstreamRequestsDuringOffline=0`、持久化与离线导出回读全通，无隔离静态宿主自动降级 `transferable`）；`verify-r4-workbench.mjs` 23/23 `shellReady p95 = 144.89–157.19 ms <= 220 ms` 零劣化。
- **`R5-3a/3b/3c`（`1997df9` + Cutover ✓）**：`packages/asset-pipeline` 旧源完全内聚并切换独立 Rust→WASM `zlib`（`fs01-zlib.wasm` + `srgb-lut.mjs`），实现 `21+2` 受控重锁（`.glb` + 20 `.ktx2` 21/21 零变动、`glb.gzipBytes = 283,331 B <= 280 KiB`、非 GLB `1,414,420 B <= 1,400 KiB`、LDR 显存 `-77.87%`、GLB 解码 `p95 = 2.16–4.14 ms < 5.0 ms`），在 Node `22.22.1`、Node `24.22.1` 及脱离旧源孤立目录下 **23/23 `SHA-256` 100% 全等**；完成旧链归档 `archive/v0.8.0-legacy/`、`golden/v0.8.0` 永久真值守护、Node LTS `>=24.0.0 <27`（CI / `.nvmrc` 锁定 `24.22.1`）与三平台 Tauri CI 矩阵切换，刷新全部 17 张次世代高清预览图与全仓文档，并于 [`DESIGN.md` §23](../../DESIGN.md) 正式冻结 `0.9.0+` 扩展口。

| 批次 | 工作内容 | 涉及主要模块 | 出口验收门禁与实测状态 |
| --- | --- | --- | --- |
| **R5-0 ✓** | **契约 `v5.4` 与 R5 跨引擎/运行器底座校准（`0c43497`）**：归档 `r5-gate-review-2026-12-02.md`，升级契约至 `v5.4`；增补 `crossBackend` 扫掠注册标志与 `<= 148 KiB` WASM 体积门限；`browser-runner.mjs` 惰性加载解耦 | `docs/review/r5/*`、`docs/plan/contracts.v5-nextgen.md`、`packages/protocol/*`、`crates/fs01-wasm/*`、`apps/web/src/{runtime,wasm,sweep}/*`、`tools/browser-runner.mjs` | **已通过 ✓**：漂移单测、`cargo test --workspace --locked`、WASM `gzip <= 148 KiB`、`pnpm -r typecheck/test/build` 与 `ci:r2` 全绿 |
| **R5-1 ✓** | **Tauri v2 混合桌面宿主（`f72dca2`）**：`apps/desktop/src-tauri` 独立 workspace 链接 `fs01-physics + rayon` 二进制扫掠、`crossBackend: true` 套用、原生文件对话框（Open 限 `.fs01replay`/`.json`，Save 含 `.parquet`）与 `InvokeBody::Raw` + `ipc::Channel` 副屏示波坞 | `Cargo.toml`、`apps/desktop/src-tauri/*`、`apps/web/src/desktop/*`、`tools/verify-r5-desktop.mjs` | **已通过 ✓**：Linux `.deb = 4.20 MB <= 15 MB`（`strip = "symbols"`）；10 轮断网冷启 10/10 达标（`DEFERRED_NO_HW_GPU`）；跨引擎扫掠 `maxAbsDiff = 1.08e-12–1.19e-12 < 1e-6`；副屏二进制同步与销毁零泄漏；桌面 Rust 单测 6/6 全绿 |
| **R5-2 ✓** | **PWA 延迟离线缓存与增量 CDP E2E（`70bae9f`）**：`fs01-app-ready` 后空闲注册 `sw.js`、35 项确定性本地预缓存、`COOP/COEP/CORP` 头补齐、Tauri 宿主互斥禁用及 `verify-r5-pwa.mjs` | `apps/web/public/*`、`apps/web/src/pwa/*`、`apps/web/vite.config.ts`、`tools/verify-r5-pwa.mjs` | **已通过 ✓**：`verify-r5-pwa.mjs` **10/10 PASS**（真断网重载 `SharedArrayBuffer` + `0` 上游请求 + 持久化与导出回读全通）；双次构建 `sw.js` `SHA-256` 一致；`verify-r4-workbench.mjs` 23/23 `shellReady p95 = 144.89–157.19 ms <= 220 ms` 未劣化 |
| **R5-3 ✓** | **`v0.8.0` 架构切换收口（`1997df9` + Cutover）**：① `R5-3a` 内聚离线资产源、切换确定性 `fs01-zlib.wasm` 与 `21+2` 重锁；② `R5-3b` 归档旧链至 `archive/v0.8.0-legacy/`、切换 Node LTS `>=24.0.0 <27`（CI `24.22.1`）与三平台 Tauri CI 矩阵；③ `R5-3c` 采集 17 张次世代预览图、切换 `README.md`/`DESIGN.md`/`docs/README.md`、归档 R5 阶段报告并冻结 `0.9.0+` 扩展口 | `packages/asset-pipeline/*`、`package.json`、`.nvmrc`、`.github/workflows/*`、`archive/v0.8.0-legacy/*`、`tools/capture-docs-nextgen.mjs`、`README.md`、`DESIGN.md`、`docs/*` | **已通过 ✓**：Node 22/24 与无旧源隔离 `ci:r2` **23/23 `SHA-256` 100% 全等**（21 项二进制资产 0 变动）；Node `24.22.1` 全量 `ci`、`fs01-parity-cli`（`golden/v0.8.0`）、17 张次世代截图与文档门禁全部闭环 |

#### R5 Node LTS 切换与受控资产门禁保真细则（`v5.4` 校准）

1. **阶段时机与冻结纪律（`R5-0～R5-2` 维持 `Node 22.22.1`，`R5-3` 原子切换）**：
   - 在 `R5-0`、`R5-1`、`R5-2` 推进期间，继续维持现行 `Node 22.22.1` 基线，不在功能批次中切换 Node 版本或改动 22 项二进制资产字节（仅允许在锁定 `Node 22.22.1` 下同步因新增桌面/PWA 依赖触发的 `manifest.v1.json#sourceHash`，并强断言 22 项二进制产物 `SHA-256` 100% 不变）。
   - 选择 `R5-3` 在内聚 `asset-pipeline` 源模块后统一执行归档切换，使旧版 `18-car-asset.js` / `index.html` 的 `deflateRawSync` 字节锁与旧单页 `ci:node`/`ci:browser`/`bench` 随旧链归档自然退役，由 `fs01-parity-cli`（静态 `golden/v0.8.0`）与 `ci:r2/r3/r4/r5` 完整接棒。
2. **解耦宿主 `node:zlib` 与 `21 + 2` 受控资产重锁规则（`R5-G03`）**：
   - **全部几何/纹理/体积/显存质量门限 100% 不放宽**：GLB `<= 600 KiB` 原始 / `<= 280 KiB` `gzip -9`、非 GLB 合计 `<= 1,400 KiB`、LDR 显存降幅 `>= 65%`、分类几何健康、81 组尺寸矩阵及双进程确定性 `23/23 SHA-256` 全等断言均不放宽。
   - 将 `packages/asset-pipeline`（`common.mjs` 的 `gzip9` 与 `environment-baker.mjs` 的 `studio-env.bin` 封装）从随 Node 大版本漂移的内置 C++ `node:zlib` 替换为精确锁版本的确定性 WASM `zlib` 实现（固定 `level = 9`、`mtime = 0`、`OS = 3`，严禁使用导致 GLB `gzipBytes` 突破 `280 KiB` 上限的低压缩率纯 JS 实现）；同时将 `computeSourceHash()`、`manifest.v1.json#toolVersions`、`verify-assets.mjs` 与 `contract-drift.test.mjs` 从根 `package.json#engines.node` 及根 `pnpm-lock.yaml` 解耦。因更换 `gzip` 编码器必然改变压缩比特流，允许且仅允许在 `R5-3` **一次性受控重刷 `studio-env.bin` 与 `manifest.v1.json` 的入库哈希**，同时强断言 `fs01-2026-car.glb` 原始字节与 20 张 `.ktx2` 共 **21 项二进制产物 `SHA-256` 100% 不变**。
3. **“开发范围放宽 + CI/烘焙单点锁定”双层版本策略**：
   - **日常开发与测试范围放宽**：`R5-3` 解耦完成后，根 `package.json#engines.node` 由单点补丁号 `"22.22.1"` 调整为受支持的主流 LTS 语义范围（如 `">=24.0.0 <27"`，覆盖 Node 24 LTS 与 Node 26 Active LTS；任何过渡期下限亦不得低于 `22.15.0`，以满足 `verify-assets.mjs` 的 `zstdDecompressSync` 与浏览器套件全局 `WebSocket` API 下限）。
   - **标准参考环境继续单点锁定**：`.nvmrc` 与 `.github/workflows/ci.yml` 统一升级并固定至新一代 LTS 明确版本（Node 24 LTS 或 Node 26 Active LTS），并在双 Node 主版本下实证 `ci:r2` 产出完全相同的 `23/23 SHA-256`。

---

## 5. 定量性能、加载与质量门禁对照表（`v5.4` 校准基线）

详细测量定义与参考硬件约束见 [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) §12–§13（`v5.4` / `R5-0` 校准门限已正式合入冻结契约）：

| 维度 | 指标项 | `v0.8.0` 单文件 HTML 现状 | `v0.8.0`（方案 B 重构目标）门禁基线 | 阻断阶段 |
| --- | --- | --- | --- | --- |
| **加载与体积** | 首屏冷启动可交互时间（TTI，本地/高速网/桌面） | `~650–1,400 ms`（含 `>= 480 ms` 强制等待 + 同步烘焙） | **Web `fs01-shell-ready` 冷启 `p95 <= 220 ms`（R5-2 实测 `144.89–157.19 ms` ✓）；实体 GPU `fs01-app-ready` 冷启 `<= 600 ms` / 热重载 `<= 250 ms`；Tauri 桌面独立进程 `spawn`：`shell-ready p95 <= 450 ms`、实体 GPU `app-ready` 冷启 `p95 <= 950 ms` / 热重启 `p95 <= 650 ms`（无头软光栅统一标 `DEFERRED_NO_HW_GPU` ✓）** | R4 / R5-1 ✓ |
| **加载与体积** | 物理引擎净荷体积 | `~320 KB` 未压缩内联源码 | **R1 核心 `.wasm` `gzip <= 120 KiB`（R1.1 `119.6 KiB` ✓）；`R4-0` `<= 144 KiB`（R4.1 `143.5 KiB` ✓）；`R5-0` 纳入 `tauri-hybrid` 跨引擎校验后单包 `gzip <= 148 KiB`（R5 实测 `147,055 B = 143.61 KiB <= 151,552 B` ✓）** | R1 / R4-0 / R5-0 ✓ |
| **加载与体积** | 桌面客户端安装包体积 | 无原生多核桌面宿主 | **单架构系统 WebView 原生安装包 `<= 15 MB`（`15,000,000 B`，启用 `strip = "symbols"`，Linux `.deb` 实测 `4,200,872–4,201,612 B ≈ 4.20 MB` ✓；排除 `.AppImage` 与 Universal 包）** | R5-1 ✓ |
| **加载与体积** | 2026 F1 车身网格资产与解码 | `230.5 KB` Base64 JS（`154.3 KiB` 无 UV/切线/贴花裸压缩包）+ 主线程纯 JS 解压分裂 | **Meshopt `.glb` 原始 `<= 600 KiB`（实测 `597,744 B` ✓）、`gzip <= 280 KiB`（R5-3a WASM `zlib` 实测 `283,331 B` ✓）；解码 `p95 < 5.0 ms`（实测 `2.16–4.14 ms` ✓）** | R2-1 / R5-3a ✓ |
| **加载与体积** | 离线纹理、图集与软灯箱环境包 | 启动期主线程 25 张 Canvas 2D 贴图 + 运行时 `PMREMGenerator` | **`.ktx2 + studio-env + manifest <= 1,400 KiB`（R5-3a 实测 `1,414,420 B <= 1,433,600 B` ✓）；LDR 显存下降 `>= 65%`（实测 `77.87%` ✓）；3D 纹理路径启动 `Canvas2D` / 首帧 `PMREM = 0` ✓** | R2-2 / R3-1 / R4-1 / R5-3a ✓ |
| **计算与吞吐** | 单车全链路单子步耗时（`500 Hz`） | Node V8 中位 `8.1 μs`（运行于主线程） | **Rust 原生 `<= 2.5 μs` / WASM Worker `<= 5.0 μs`（主线程物理 `0 ms`）**（R1.1 实测 `< 1.8 μs` ✓） | R1 |
| **计算与吞吐** | `32 × 32`（`1,024 × 3,000` 步标量保序）扫掠 | 主线程不可行（串行 `~25–35 s` 且卡死界面） | **原生 8T `<= 850 ms`（6C/12T）/ `<= 750 ms`（8P 核）；纯 `SweepWorkerPool` 4-Worker `<= 2,200 ms`（0 掉帧 ✓）；R4-3 完整 3D 工作台并发 `<= 2,800 ms`（实体 GPU `rAF p95 <= 20 ms`、`long task = 0`，`> 33.4 ms <= 2` 帧；SwiftShader 豁免墙钟帧率）** | R1 / R4-3 |
| **渲染与 UI** | 整车常态/剖视 3D Draw Calls | `220+` 次独立 Mesh 提交 + CPU 扭杆顶点重传 | **`<= 28` 次**（`InstancedMesh`/`BatchedMesh` + GPU TSL 变形） | R3-2 |
| **渲染与 UI** | 改变轴距/轮距时的车身几何重建耗时 | 数毫秒至十余毫秒 CPU 重建 + 射线投射 + 穿模遍历 | **`0 ms`（`0` 次 CPU rebuild、`buildCar Raycaster = 0`）** | R3-2 |
| **渲染与 UI** | 1080p/1440p 整套场景 + 后处理 GPU 帧耗 | 前向无后处理 + 浏览器高开销 CSS 合成 | **`<= 3.5 ms`（Balanced 参考档）** | R3-3 |
| **渲染与 UI** | 主线程每帧遥测 UI 更新耗时 | 命令式全量查询改写百余个 DOM 节点 + 多重 `backdrop-filter` | **纯遥测 Signal 同步段（`fs01-ui-telemetry` mark，预热 30 帧采 300 帧）`median <= 0.15 ms`、`p95 <= 0.35 ms`**（另报 `p99`/`max`，`R4-0` 校准） | R4-1 |
| **示波与生命周期** | 100 Hz 环形缓冲、示波器与生命周期内存稳定性 | `6.0 s`（`600` 帧）；无长会话隔离门禁 | **`6,000` 帧 + A/B 缩放拖动：示波器单帧 CPU `p95 <= 2.0 ms`（GPU `<= 1.5 ms`）、`long task = 0`、实体 GPU 维持原生刷新率（`60 Hz p95 <= 18.5 ms` / `120 Hz p95 <= 9.5 ms`；软光栅与单屏副窗豁免墙钟 `rAF`）；文件导入导出 Worker 异步处理且主线程阻塞 `< 50 ms`；资源泄漏 `=== 0`、堆斜率 `< 512 B/轮`、常规命令缓存 `<= 128` 条（大载荷二进制与扫掠注册走 `Transferable`/旁路缓存）** | R1 / R4 / R5 |
| **数值正确性** | 相对 `v0.8.0` 黄金物理基准误差 | 基准真值（12 套 Node 测试 + 51 项审计 PASS） | **静力/机构 `<= 1e-12`、6 s 轨迹 `<= 1e-9`（R1 实测 `0` 分歧 ✓）；`R5-3` 切换前历史门禁 100% PASS，切换后 `fs01-parity-cli` 静态 `golden/v0.8.0` + `ci:r2/r3/r4/r5` 100% PASS** | R1–R5 |

---

## 6. 施工铁律与风险缓解预案

### 6.1 四条施工铁律

1. **契约先行，门禁自洽**：凡涉及二进制布局、接口语义或冻结门禁阈值的调整，必须严格遵循 [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) §14.2 先行提交契约校准（如 `R1.1-0`、`R2-0`），禁止在业务实现中用超限环境变量跳过门禁。
2. **对拍未过，严禁切换**：Rust 物理核的任何优化前后必须保持 `fs01-parity-cli` 六组黄金对拍与 `verify-sweep` 逐位一致。
3. **严守单源真相与只读视图边界**：`view` 层新增的一切次世代视觉效果严禁反向读写物理状态或污染回放快照；尚未在动力学方程中耦合的效应继续在模型说明中显式声明。
4. **离线烘焙确定性与阶段解耦**：`packages/asset-pipeline` 必须使用仓库自带字体与纯 CPU 确定性算法生成受控资产，任何宿主环境无需 GPU 或系统私有字体即可复现完全相同的 `SHA-256`；各阶段验收严格按阻断归属独立闭环，不跨阶段透支或伪造桩实现。

### 6.2 关键技术风险与应对预案

| 编号 | 风险项 | 触发场景 | 缓解与兜底设计 |
| --- | --- | --- | --- |
| **RSK-01** | Rust 移植或热点优化引发细微数值分叉 | 标量超越函数、累加顺序或采样边界复用差异 | 已于 R1 / R1.1 闭环：统一 `fs01-math` V8 兼容标量核与硬件 `sqrt`，六组黄金对拍 `3,404,178` 项比较 `0` 分歧 |
| **RSK-02** | 部分客户端浏览器/Linux 驱动尚未启用原生 WebGPU 或块压缩 | 旧版浏览器或受限虚拟化/集显环境（如无硬件 `BC7` 的无头软件光栅器） | 统一采用 Three.js r170+ `WebGPURenderer` + **TSL 节点材质**自动降级 `WebGL2`；`KTX2Loader` 按运行设备能力自适应转码，离线显存门禁锁定标准桌面/移动压缩档核算 |
| **RSK-03** | 静态网页托管环境缺少 COOP/COEP 响应头导致 `SharedArrayBuffer` 禁用 | 部署至不支持自定义安全头的简易静态服务器 | 已于 R1 闭环：`FrameTransportBuffer` 自动检测 `crossOriginIsolated`，无缝切换 SAB 三重缓冲与预分配双缓冲 `Transferable` 移交 |
| **RSK-04** | 集成显卡或移动设备在高分辨率开启 GTAO + Bloom 时 GPU 帧耗偏高 | 4K 笔记本核显或手机横屏运行实验台 | 在 `view` 层内置三档渲染预设（`ultra` / `balanced` / `performance`），支持自动调节 DPR 上限与半分辨率后处理 |
| **RSK-05** | 多平台离线烘焙结果因系统字体或 GPU 光栅差异漂移 | Linux CI 与 macOS/Windows 开发机重跑资产烘焙 | 仓库内置开源字体文件，采用纯 Node/CPU 确定性光栅与软灯箱环境积分，配合单线程确定性 BasisU/Meshopt 编码参数，确保双目录构建 `SHA-256` 逐字节一致 |
| **RSK-06** | 宿主 Node 大版本迭代引发内置 `zlib` 压缩字节漂移，及 Node 22 临近 EOL（`2027-04-30`） | 开发机在 Node 24/26 下重建资产导致门禁失配（如 `R2-F01`），或长期停留在 EOL 运行时阻碍依赖安全升级 | 已于 `R5-3a/3b` 闭环 ✓：内聚离线源模块并切换锁版本确定性 `fs01-zlib.wasm` + `srgb-lut.mjs`，完成 `21+2` 受控重锁（`.glb` + 20 `.ktx2` 零变动），在 Node 22 / Node 24 / 无旧源孤立环境下实证 `23/23 SHA-256` 100% 全等，开发 `engines.node` 切换至 `>=24.0.0 <27` 且 CI / `.nvmrc` 锁定 `24.22.1` |
