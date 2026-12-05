# Formula Simulator · FS-01 动态实验台

`v0.8.0`（次世代全栈架构收口）：面向 **2026 FIA F1** 的离线优先、跨平台车辆动力学交互实验台（**7-Post Shaker + Tire/Braking + Aerodynamics & Steady-State Trim + 60 s / 100 Hz GPU Oscilloscope + 2D Setup Carpet Plot**）。采用 **Rust/WASM 双目标确定性物理核 + Three.js r180 WebGPU/TSL 渲染管线 + 确定性离线资产（`.glb`/`.ktx2`）+ SolidJS 细粒度信号工作台 + PWA 延迟离线缓存 + Tauri v2 混合桌面宿主**，支持现代浏览器离线运行与 Linux / macOS / Windows 原生桌面端交付。

![FS-01 次世代工作台总览](docs/assets/01-overview.png)

跨语言二进制契约与定量门禁见 [下一代跨语言施工契约 v5（`v5.4`）](docs/plan/contracts.v5-nextgen.md)，总体架构重构主册见 [次世代技术路线重构计划](docs/plan/rust-webgpu-refactor-plan.md)，最新阶段验收与切换总结见 [R5 桌面端、PWA 与 `v0.8.0` 架构切换收口报告](docs/plan/r5-desktop-cutover-stage-report.md)；总体设计与 `0.9.0+`（原 P4）扩展口冻结见 [DESIGN.md](DESIGN.md) 第 20–23 节，全仓文档索引见 [docs/README.md](docs/README.md)。历史单文件实现已移出主工作树并封存于只读 Git 标签 `archive/v0.8.0-legacy`（可通过 `git checkout archive/v0.8.0-legacy`、`git show archive/v0.8.0-legacy:archive/v0.8.0-legacy/README.md` 或 `git archive archive/v0.8.0-legacy -- archive/v0.8.0-legacy | tar -x` 检出与查阅），永久物理真值基线锁定于 `crates/fs01-parity-cli/golden/v0.8.0/`。

---

## 核心特性（`v0.8.0` 次世代全栈交付）

- **Rust 双目标确定性物理核（`crates/fs01-math`、`fs01-physics`、`fs01-wasm`、`fs01-parity-cli`）**：
  - 完整实现五层配置（`spec / setup / condition / input / view`）、2026 FIA F1 悬架 3×3 解析雅可比硬点反解、连杆曲率补偿同轴钛合金扭杆弹簧与卧式细长液压减震筒、虚功防倾杆扭矩、载荷敏感轮胎配方（`C1/C3/C5/Inter`）与四轮驱动制动、CoP 空气动力学与直道/定弯牛顿配平器、30 项物理自检及制动盘展示热模型；
  - 相对 `crates/fs01-parity-cli/golden/v0.8.0` 六组黄金真值 **`3,404,178` 项比较 `0` 分歧**；单包 WASM 确定性 `gzip -9 <= 148 KiB`（实测 `147,055 B`），热路径预分配零 `memory.grow`；通过固定布局 `FramePair`（`144 + 30 = 174 × f64`，`1,392 B`）在 `SharedArrayBuffer` 三重缓冲与 `Transferable` 双缓冲之间零感自适应传输，主线程物理计算耗时 `0 ms`。
- **确定性离线资产管线与 Rust WASM `zlib`（`packages/asset-pipeline`）**：
  - 彻底废除客户端首屏 Canvas 2D 纹理烘焙、运行时 `PMREMGenerator` 与 `buildCar` 射线投射，将 2026 FIA F1 **9 核心壳体 + 18 贴花 + 4 表面附着件**与 25 项程序化纹理全量前移至离线构建期；
  - 产出 `fs01-2026-car.glb`（`EXT_meshopt_compression` + `KHR_mesh_quantization` + MikkTSpace 切线 + `aZoneId`，原始 `597,744 B <= 600 KiB` / `gzip 283,331 B <= 280 KiB`）、20 张 `.ktx2`（BasisU `ETC1S`/`UASTC+Zstd`，LDR 显存较 `RGBA8` 降幅 `77.87%`）、确定性软灯箱 HDR 环境包 `studio-env.bin` 与 `manifest.v1.json`；
  - 内置独立 Rust→WASM `zlib`（`fs01-zlib.wasm`）与冻结 `srgb-lut.mjs`，彻底解耦宿主 `node:zlib` 与 V8 浮点漂移，跨 Node 22 / Node 24 与隔离环境实证 **`23/23` 文件 `SHA-256` 100% 全等**。
- **Three.js r180 WebGPU / TSL 次世代渲染引擎（`packages/renderer`）**：
  - `WebGPURenderer` 自动无缝降级 `WebGL2`，关闭 `preserveDrawingBuffer` 与 `alpha`；TSL 节点着色器在 GPU 端实时完成 `3.20..3.90 m` 轴距/轮距/轮径参数化变形（CPU 重建 `0 ms`）与扭杆/防倾杆三层螺旋检扭热力着色；
  - 机械重复件 `InstancedMesh`/`BatchedMesh` 合批（常态/剖视总 Draw Calls `<= 28`）；支持 Anisotropic Clearcoat 斜纹碳纤维 PBR、GTAO、物理 HDR Mipmap Bloom、轮胎 Contact Shadows、SMAA、三档画质预设（`ultra / balanced / performance`）及四类物理同源特效（制动盘红热、触底底板火花、抱死青烟与胎印、CoP 气动流线）。
- **SolidJS 细粒度工作台、60 s GPU 示波坞与双参数响应曲面（`apps/web`、`packages/oscilloscope`）**：
  - SolidJS 细粒度 Signal 直绑 DOM，清除全屏 `backdrop-filter` 合成风暴，纯遥测更新 `median <= 0.15 ms / p95 <= 0.35 ms`；支持 `STORAGE_SCHEMA_VERSION = 3` 无损迁移（兼容 `v0.8.0/v1/v2`）、30 项物理自检弹窗与按需工程海报 PNG 导出；
  - WebGL2 硬件加速 **`60.0 s / 6,000` 帧** 100 Hz 示波坞支持 6 通道组、2×2 呼吸摩擦圆、Pin A / Compare B 虚实叠图、双向游标定格（联动顶栏 `0.05×–2×` 六档倍速与 `±10 ms` 单步）与 Worker 异步 `.fs01replay`（原始/RFC 1952 `gzip`）/ `.csv` 往返；
  - **双参数调校响应曲面（Setup Carpet Plot）** 支持 17 个数值调校轴、`16×16 / 24×24 / 32×32` 网格、Viridis/Turbo 双线性着色 + 实时 Marching Squares 等高线、中途取消与点击格点一键原子 `sweepApply`。
- **PWA 延迟离线与 Tauri v2 混合桌面端（`apps/web/src/platform/pwa`、`apps/desktop`）**：
  - Web 端在 `fs01-app-ready` 完成后空闲延迟注册 Service Worker（不劣化 `fs01-shell-ready p95 <= 220 ms`），确定性预缓存全部 35 项本地同源产物并透传 `COOP/COEP/CORP` 头，真断网重载仍维持 `SharedArrayBuffer` 与完整核心功能；
  - Tauri v2 桌面端采用 **`tauri-hybrid` 混合双引擎**：前台实时循环运行于 WebView `PhysicsWorker`（零跨进程逐帧 IPC），后台扫掠走原生 `fs01-physics + rayon` 二进制 `ipc::Channel` 并经 `crossBackend: true` 原子套用；提供原生文件对话框（打开 `.fs01replay`/`.json`，保存 `.fs01replay`/`.csv`/`.json`/扫掠网格 `.parquet`）与纯二进制跨窗同步（`InvokeBody::Raw` + `ipc::Channel`）独立副屏示波坞；启用 `strip = "symbols"` 的单架构系统 WebView 安装包 `<= 15 MB`（Linux `.deb` 实测 `4.216 MB`）。

![次世代 WebGPU/TSL 工作台、CoP 气动流线与五层面板](docs/assets/15-nextgen-workbench.png)

![60 s / 6,000 帧 WebGL2 GPU 示波坞、2×2 呼吸摩擦圆与 A/B 基准对比](docs/assets/16-nextgen-oscilloscope.png)

![双参数调校响应曲面热力图（Setup Carpet Plot）与等高线拾取](docs/assets/17-nextgen-sweep.png)

![240 km/h 高速定弯稳态配平、CoP 三维下压力矢量与三联平衡尺](docs/assets/14-aero-highspeed-trim.png)

![开阔试验场带刹入弯、呼吸摩擦圆与轮速抱死示波](docs/assets/13-proving-ground-braking.png)

---

## 快速开始

### 环境要求

- **Node.js LTS**：`>=24.0.0 <27`（`.nvmrc` 与 GitHub Actions CI 锁定 **`24.22.1`**）；包管理器 **`pnpm@12.5.1`**。
- **Rust 工具链**：Rust stable（含 `wasm32-unknown-unknown` target 与 `wasm-bindgen-cli`）。
- **无头浏览器（可选，供 E2E 与截图）**：Google Chrome / Chromium（经原生 CDP + Node 全局 `WebSocket` 连接）。
- **桌面端构建（可选，Tauri v2）**：Linux 需 `libwebkit2gtk-4.1-dev`、`libgtk-3-dev`、`libsoup-3.0-dev`、`libayatana-appindicator3-dev`、`librsvg2-dev`、`patchelf`、`pkg-config`（与 `.github/workflows/ci.yml` 对齐）；macOS 需 Xcode Command Line Tools；Windows 需 MSVC + WebView2。

### 构建、运行与桌面端

```bash
# 1. 安装工作区依赖
pnpm install --frozen-lockfile

# 2. 编译 Rust → WASM 物理核（含体积 <= 148 KiB 守卫与 Node 冒烟）
bash crates/fs01-wasm/build.sh

# 3. 构建全部前端包与 Web 生产包（apps/web/dist，含确定性 PWA 预缓存清单）
pnpm -r build
# （或根脚本：npm run build）

# 4. 启动本地 Web 开发服务器（自动配置 COOP/COEP/CORP 跨源隔离头）
npm run dev

# 5. 或预览生产构建（含 PWA Service Worker 与离线能力）
npm run preview

# 6. Tauri v2 桌面端开发与单架构原生打包（deb / nsis / dmg）
cd apps/desktop && cargo tauri dev
cd apps/desktop && cargo tauri build
```

### 验证、对拍与全量 CI 门禁

```bash
# Rust 工作区与桌面宿主单元测试
cargo test --workspace --locked
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked

# Rust 物理核 ↔ crates/fs01-parity-cli/golden/v0.8.0 六组黄金真值差分对拍（0 分歧门禁 + verify-sweep）
npm run ci:parity

# WASM 确定性单包构建与 148 KiB 体积守卫 + Node 冒烟
npm run ci:wasm

# Chrome 浏览器端 WASM 协议、COOP/COEP SAB 与 20->60 轮堆斜率门禁
npm run ci:wasm:browser

# R2：离线资产管线单测、几何/体积/显存校验与双进程 23/23 SHA-256 确定性复建
npm run ci:r2
# （仅当修改资产源码时显式重新烘焙受控资产：npm run build:assets）

# R3：全工作区类型/单测/构建 + WebGPU/WebGL2 渲染器与 60 轮生命周期零泄漏门禁
npm run ci:r3

# R4：SolidJS 工作台（23/23）+ GPU 示波器（10/10）+ 32×32 双参数热力图（9/9）+ UI 独立夹具（ci:ui:harness）全量 CDP 门禁
npm run ci:r4

# R5：PWA 延迟离线与断网重载（10/10）+ 当前宿主 OS Tauri v2 打包与真宿主 E2E 门禁
npm run ci:r5
# （可分项执行：npm run ci:r5:pwa / npm run ci:r5:desktop）

# 统一全仓门禁（按序串联 parity / wasm / r2 / r3 / r4 / r5）
npm run ci

# 基于 apps/web/dist 自动采集并校验全部 17 张次世代高清预览图（docs/assets/*.png）
npm run docs:capture
# 或直接运行：node tools/capture-docs-nextgen.mjs
```

---

## 页面操作

| 操作 | 说明 |
| --- | --- |
| 拖动画面 | 环绕观察；滚轮以光标为中心缩放；右键、中键或 Shift+拖动平移；双击重置 |
| 画布键盘 | 聚焦三维画布后，方向键环绕旋转，`Shift+方向键` 平移，`+ / −` 或 `PageUp / PageDown` 缩放 |
| `1 – 5` | 三分之四、侧视、前视、后视、顶视；三视和顶视为正交投影 |
| `X` / `O` / `C` / `R` | 车身 X-Ray 剖视 / 展开或收起底部 100 Hz GPU 示波坞 / 打开或关闭双参数调校热力图（Carpet Plot）/ 重置相机 |
| `Space` / `Esc` | 暂停或继续仿真（焦点不在控件上时）/ 关闭弹窗、退出 3D 回放定格或收起窄屏抽屉 |
| `[` / `]` 或 `,` / `.` | 单步回退 **`−10 ms`** / 单步前进 **`+10 ms`**（从 `6,000` 帧 100 Hz 缓冲逐帧定格回看或实时前推） |
| `-` / `=` | 降低 / 提高回放倍率（**`0.05× / 0.1× / 0.25× / 0.5× / 1× / 2×`** 六档） |
| 顶栏播控条 | 常驻播放控制（`暂停/继续`、`重置`、`−10ms`、`+10ms`、六档倍速、`回放定格` 徽标与 `回实时`）、示波坞 / 热力图 / 30 项自检 / 左右面板切换，以及收纳工程海报导出与桌面打开调校单的「更多」溢出菜单 |
| 底部工具栏 | `1–5` 标准预设、4 组机构动态锚点剖视（转向 / 传动 / 前 ARB / 后 ARB）、`环绕跟随` / `追尾` 跟随模式与 `透视`（X-Ray）开关 |
| 左栏三段页签 | **调校**（顶部快速预设 + 按调校意图分四组：平衡 / 刚度与阻尼 / 轮胎 / 几何，各参数附静态响应读数与悬停物理说明）、**工况**（七柱倾斜台 / 开阔试验场、配平工况、坡度预设、台架激励/脉冲、试验场机动与高速气动实验、实时驾驶与路面条件）、**显示**（渲染后端与三档画质预设、视角模式、物理特效与透明剖视 / 3D 标签开关） |
| 右栏遥测面板 | 顶部平衡结论与三项比例条（含可展开状态解释与全局 A/B 基准锁定/对比，锁定后 13 项实时标量旁显示相对 delta）、四角动态轮载紧凑表、默认展开的悬架运动学曲线，以及可折叠详表（姿态 / 车高 / 气动与加速度、静态特征详表、`#elasticCard` 弹性件与阻尼瞬态） |
| 底部 GPU 示波坞 | WebGL2 **`60.0 s / 6,000` 帧** 100 Hz 多通道示波器（6 通道组）、2×2 呼吸摩擦圆、分层精简控制条（默认高度 `220 px` 可拖拽）、联动全局 A/B 的 Pin A / Compare B 虚实叠图与成绩单、双向定格游标、Worker 异步 `.fs01replay`/`.csv` 导入导出；Tauri 桌面版支持点击「独立副屏」弹出纯二进制同步独立窗口 |
| 双参数热力图 | 选择任意 2 个数值调校轴（共 17 轴）、网格（`16×16 / 24×24 / 32×32`）与独立扫掠工况，后台并行计算并实时绘制 Viridis/Turbo 热力图 + Marching Squares 等高线，点击任意格点一键原子套用 `sweepApply`；桌面版支持导出 `.parquet` |
| 响应式与健康栏 | 左右侧栏宽度（默认 `300 px`）与示波坞高度（默认 `220 px`）支持拖拽调整并持久化；`981–1360 px` 桌面自动启用左右侧栏互斥；`≤ 980 px` 竖屏/横屏切换为抽屉面板；底部 `#healthBar` 默认静默，仅在触底 / 离地 / 锁死 / 滑移或求解异常时亮起提示，运行时诊断收进可展开面板 |

遥测面板可在 `N` 和 `kg`（按 `g = 9.80665 m/s²` 换算）之间切换。参数按五层 Schema（`STORAGE_SCHEMA_VERSION = 3`）保存在 `localStorage` 中，自动无损迁移 `v0.8.0 / v1 / v2` 历史存档。

---

## 动力学模型与物理内核

物理核位于 `crates/fs01-physics`，与归档基线 `golden/v0.8.0` 严格逐位一致：

### 坐标、六自由度刚体与积分

路面局部坐标取 `x` 向前、`y` 沿法向、`z` 向右。车体姿态采用单位四元数 `q` 积分（欧拉角按 `R = R_y(yaw) · R_z(pitch) · R_x(roll)` 提取），平动状态以质心 `r_CG` 为积分变量：

```text
m · dv/dt = m·g + Σ N_i e_y + Σ f_i + F_aero + F_impulse
I_CG · dω/dt + ω × (I_CG ω) = Σ (r_i − r_CG) × F_i + M_aero
```

2026 新规 F1 默认参数（`L = 3.40 m, t_f = 1.60 m, t_r = 1.51 m, R = 0.355 m, m_dry = 798 kg, x_CG = −0.153 m, h_CG = 0.30 m`）下精确惯量为 `I_xx = 259.9 / I_yy = 1328.6 / I_zz = 1167.0 kg·m²`。采用固定步长 `2 ms`（`500 Hz`）半隐式欧拉积分；单帧接受上限 `0.5 s`、单帧最多 `128` 子步，确保渲染帧率不影响物理状态。

### 四角同轴扭杆弹簧、卧式减震筒与虚功防倾杆

前推杆 + 后拉杆双横臂驱动摇臂沿 Z 枢轴扭转**同轴花键钛合金扭杆弹簧**（`dθ/dy = 9.696 / 9.762 rad/m`）与近水平**细长液压减震筒**（`MR_0 = 1.210 / 0.500`）。设计位由中心差分连杆曲率 `θ''_0` 补偿预载×曲率项：

```text
K_tb  = max(0.25 k_w, k_w + N_0 · (θ''_0 / θ'_0)) / (θ'_0)²
θ_ref = θ_0 + N_0 / (K_tb · θ'_0)
F_spring = −K_tb · (θ − θ_ref) · (dθ/dy)
F_damp   = c_s · L̇ · (−i(δ))
N_i      = F_spring + F_damp + F_bump + F_arb,i
T_arb    = F_arb,R · L_arm / (s̄_θ · r_arb)
```

全包线切线轮心刚度误差 `< 0.01%`；默认轮心率 `140 / 160 N/mm` 对应扭杆刚度 `K_tb = 1453.94 / 1732.25 N·m/rad`（整车静模态：升沉 `4.36 Hz` / 俯仰 `6.12 Hz` / 侧倾 `7.60 Hz`）。机构反解同时驱动物理受力、遥测与 GPU TSL 三层扭转受力可视化（连续螺旋检扭纹 + 实时热力着色 + 端面游标与同轴 3D 弧箭）。

### 轮胎、驱动制动、气动配平与制动盘展示热模型

- **七柱台与试验场双模式**：`rig` 模式支持坡面库仑驻车（斜坡动态与静力载荷差 `< 1 N`）、低附着滑移与四角路面位移激励；`provingGround` 模式由载荷敏感轮胎配方（`C1/C3/C5/Inter`、一阶松弛长度、联合摩擦椭圆）与四轮自转/后轴等扭矩驱动/前后制动分配（过零防倒转）接管。
- **空气动力学与稳态配平**：下压力 $D = \frac{1}{2}\rho C_L A \|\mathbf{v}_{\mathrm{rel}}\|^2$ 与阻力作用于纵轴压力中心 $\mathbf{r}_{\mathrm{CoP}}$ 并经 `aero` 力矩桶汇入车体；同伦阻尼牛顿配平器求解高速直道巡航（`cruise`）与稳态定弯（`corner`）初值并自动定界超包线 `maxLatG` 与先饱和轴。
- **制动盘展示热模型（契约 §11）**：仅用于驱动视觉红热辐射特效，严格零物理反馈。

![七柱路肩冲击与 GPU 示波器 A/B 对比](docs/assets/09-dynamics.png)

---

## 自检、视觉预览与数据导出

- 页面内置 **30 项物理自检**（14 项静力/边界 + 16 项动力学），由 `PhysicsWorker` 内的 Rust/WASM 引擎异步执行并在弹窗展示逐项结果。
- **数据导出与回放互通**：
  - **工程海报 PNG**：按需合成 3D 渲染帧与当前底盘参数/实时遥测角标（兼容 `preserveDrawingBuffer: false`，首屏零 Canvas 2D 开销）；
  - **`.fs01replay` 与 `.csv`**：支持原始 `FS01RPL5` 与确定性 RFC 1952 `gzip` 双向回放导入/导出（全量保存 `ReplaySnapshotV1` 检查点，打开回放与拖动定格绝不污染实时物理态）；
  - **`.json` 调车单与 `.parquet` 扫掠结果**：五层调校单 JSON 导入导出；Tauri 桌面版额外提供原生系统文件对话框及双参数扫掠网格列式 `.parquet` 落盘。

![倾斜路面稳态载荷转移](docs/assets/02-tilt.png)

![车身 X-Ray 剖视与同轴扭杆三层可视化](docs/assets/03-xray.png)

![转向机构动态锚点剖视](docs/assets/06-steering.png)

![前防倾杆剖视](docs/assets/07-arb-front.png)

![后防倾杆与传动半轴剖视](docs/assets/08-arb-rear.png)

![按需导出的工程遥测海报 PNG](docs/assets/04-export.png)

![移动端竖屏响应式布局](docs/assets/05-mobile.png)

![30 项动力学模型自检弹窗](docs/assets/10-selftests.png)

---

## 仓库目录结构

```text
formula-simulator/
├── Cargo.toml                        # Rust Workspace（含 exclude = ["apps/desktop/src-tauri"]）
├── pnpm-workspace.yaml               # 前端多包 Workspace 配置
├── package.json                      # 根脚本与 Node LTS 约束（>=24.0.0 <27，pnpm@12.5.1）
├── .nvmrc                            # CI / 参考环境锁定 Node 24.22.1
├── DESIGN.md                         # 总体设计基线、次世代落地架构（§22）与 0.9.0+ 扩展口冻结（§23）
├── crates/
│   ├── fs01-math/                    # 确定性 f64 向量/四元数/V8 兼容标量数学与小规模线性求解器
│   ├── fs01-physics/                 # 2026 F1 悬架/轮胎/驱动/气动/6-DOF/配平/回放/自检/Rayon 扫掠核
│   ├── fs01-wasm/                    # wasm-bindgen 导出层、144+30 帧缓冲、.fs01replay 编解码与 build.sh
│   └── fs01-parity-cli/              # Rust ↔ golden/v0.8.0 六组黄金真值对拍 CLI 与永久只读真值包 golden/v0.8.0/
├── packages/
│   ├── protocol/                     # 五层 Schema、144+30 偏移契约、SAB/Transferable 协议与漂移单测
│   ├── asset-pipeline/               # 内聚几何源、fs01-zlib.wasm、.glb/.ktx2/studio-env 离线烘焙与校验
│   ├── renderer/                     # Three.js r180 WebGPURenderer/TSL GPU 变形、Instancing、后处理与特效
│   └── oscilloscope/                 # WebGL2 60 s 示波器、2×2 呼吸摩擦圆与 Setup Carpet Plot 热力图
├── apps/
│   ├── web/                          # SolidJS 五层实验台工作台（单向四域 + app/ 组合根）
│   │   └── src/
│   │       ├── app/                  # 唯一组合根（composition/）与跨层依赖注入装配
│   │       ├── runtime/              # WASM 适配器、PhysicsWorker 客户端/宿主与 SweepWorkerPool
│   │       ├── domain/               # 五层持久化默认值、纯业务规则（rules/）、回放/扫掠控制器与海报导出
│   │       ├── platform/             # Tauri 桌面 IPC/副屏桥接与 PWA 延迟离线预缓存（desktop/、pwa/）
│   │       └── ui/                   # SolidJS 组件（共享 OscilloscopeView/BoundParamSlider）、Stores、Hooks 与语义化 Token CSS
│   └── desktop/                      # Tauri v2 混合桌面宿主（独立 Cargo workspace、原生扫掠/文件/副屏桥）
├── tools/                            # 原生 CDP 自动化门禁（lib/ 共享底座 + 次世代验证、UI 独立夹具与截图/基线脚本）
├── .github/workflows/                # Node 24.22.1 Web/Rust CI 与 Linux/macOS/Windows 三端 Tauri 构建矩阵
└── docs/                             # 文档索引（README.md）、assets/（17 张次世代预览图）、design/、plan/、review/ 与 archive/（历史归档）
```

> 已退役旧单文件构建链与源码不再常驻主工作树，现以只读 Git 标签 `archive/v0.8.0-legacy` 封存；如需查阅或导出，可执行 `git show archive/v0.8.0-legacy:archive/v0.8.0-legacy/README.md`、`git checkout archive/v0.8.0-legacy` 或 `git archive archive/v0.8.0-legacy -- archive/v0.8.0-legacy | tar -x`。

---

## 模型边界与 `0.9.0+` 演进路线

当前 `v0.8.0` 已完整闭环次世代工程架构重构（`R0`–`R5` 全部收口），并显式声明以下留待 **`0.9.0+`（原 P4）** 的未建模物理边界（详见 [DESIGN.md §23](DESIGN.md)）：

- **物理模型扩展口**：多体柔度与高阶悬架（叉臂抗俯冲/抗后蹲动力学分流、阻尼全导数、衬套/杆件柔度与非簧载高频轮跳）、后轴限滑差速器（LSD）与轮胎热力学衰退、可变空气动力学与车高敏感地面效应图谱（海豚跳 Porpoising 机理）；
- **工具链与渲染扩展口**：时域 72 列 `.parquet` 可选导出、外部硬件遥测只读流接入与插件化 TSL 渲染预设；全部扩展严格遵守 `FramePair` 既有 `144 + 30` 偏移不变与 `golden/v0.8.0` 默认模式零回归的向后兼容边界。

---

## 第三方与开源许可

- **Three.js r180**（MIT License）
- **SolidJS**（MIT License）
- **Tauri v2**（MIT / Apache-2.0 License）
- **meshoptimizer / Basis Universal / KTX2** 离线编码与解码组件（MIT / Apache-2.0 License）
- **Rust Crates**（`rayon`、`arrow`/`parquet`、`flate2`/`miniz_oxide`、`serde`、`wasm-bindgen` 等，均遵循各自 MIT / Apache-2.0 许可）
