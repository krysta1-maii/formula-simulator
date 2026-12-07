# Formula Simulator R5 阶段门禁可行性与契约校准预审备忘录

> 审阅日期：2026-12-02（Asia/Shanghai）  
> 审阅基线：[`38387ae`](../../../docs/plan/r4-workbench-stage-report.md)（`R4` 含 `R4.1` 全量串行门禁收口通过，放行 `R5`）  
> 对照文档：[`rust-webgpu-refactor-plan.md`](../../plan/rust-webgpu-refactor-plan.md)（`v5.3`）、[`contracts.v5-nextgen.md`](../../plan/contracts.v5-nextgen.md)（`v5.3`）、[`r2-asset-pipeline-stage-report.md`](../../plan/r2-asset-pipeline-stage-report.md)、[`r4-workbench-stage-report.md`](../../plan/r4-workbench-stage-report.md)  
> 文档用途：归档 `R5`（Tauri v2 桌面宿主、PWA 离线能力与 `v0.8.0` 架构切换收口）门禁可行性审查结论与校准依据；**已于 `R5-0` 同步合入 `contracts.v5-nextgen.md`（`v5.4`）、重构主册及协议/WASM 底座**

---

## 1. 结论摘要与施工时序裁决

交叉核对重构主册、冻结契约 `v5.3`、实测构建产物字节数（`target/release/fs01-parity-cli`、`apps/web/dist`、`packages/asset-pipeline/assets`、`crates/fs01-wasm/pkg`）与源码导入链后，识别出阶段 `R5` 存在：

- **4 项「物理/密码学不可行或代码契约自锁」硬阻断项（`R5-G01` ～ `R5-G04`）**：若不按契约 §14.2 先行校准，在实体 GPU / 无头 Linux CI、Linux `.AppImage` / macOS Universal 打包、Linux/macOS JavaScriptCore WebView 与 `R5-3` 旧链归档切换中**100% 触发门禁死锁或算术越界**；
- **4 项「统计口径过严、重复建设或跨阶段误伤」高风险项（`R5-G05` ～ `R5-G08`）**：涉及独立副屏窗口 JSON 序列化违约陷阱、双套重型浏览器套件超时冲突、PWA Service Worker 对仅剩 `7.59 ms` 余量的 `fs01-shell-ready` 冷启误伤，以及单 `ubuntu-latest` CI 与三平台原生桌面构建/WebKitGTK 后端能力的鸿沟。

**推进时序（严格遵循契约 §14.2）**：
1. 先行完成前置批次 **`R5-0`**：归档本备忘录，将 [`contracts.v5-nextgen.md`](../../plan/contracts.v5-nextgen.md) 升级至 **`v5.4`** 并同步修订 [`rust-webgpu-refactor-plan.md`](../../plan/rust-webgpu-refactor-plan.md)、`@fs01/protocol`、`fs01-wasm`（跨引擎扫掠容差与 `148 KiB` 体积阈值）及 `tools/browser-runner.mjs` 惰性构建检查解耦；
2. 在自洽的 `v5.4` 契约护栏下依次推进 `R5-1`（Tauri v2 桌面宿主）、`R5-2`（PWA 延迟离线缓存与增量 E2E）、`R5-3`（资产管线内聚解耦、Node LTS 切换与 `v0.8.0` 正式切换）。

---

## 2. 不可行或契约 / 代码自锁门禁详单（`R5-G01` ～ `R5-G04`）

### `R5-G01`（物理不可行 / 跨端倒挂 / 极值过严）：R5-1 Tauri 冷启动 `spawn → fs01-app-ready <= 300 ms` 且要求 10 次 `max` 通过

- **原冻结表述**：
  - 主册 §4 `R5-1` / §5：`冷启动至 fs01-app-ready 耗时 <= 300 ms（10 次最差值亦须通过）`
  - 契约 §13 `Tauri TTI`：`冷启动 <= 300 ms | 独立进程 spawn 到 fs01-app-ready 标记，10 次最差值也须通过`
- **不可行根因**：
  1. **`R4-0` 遗漏导致的跨端 `2×` 倒挂**：[`r4-gate-review-2026-12-01.md`](../r4/r4-gate-review-2026-12-01.md#L40-L58)（`R4-G02`）已证实，即便浏览器与 GPU 进程已常驻，单页内 `navigationStart → fs01-app-ready`（Three.js r180 TSL 求值 `50–90 ms` + 20 张 `.ktx2` BasisU 转码与 `6.00 MiB` `studio-env.bin` 解压 `60–140 ms` + 21-Pass / 49 条着色器管线冷编译 `120–350 ms` + `328 KB` WASM Worker 初始化 `25–60 ms`）在实体桌面 GPU 下的物理下限仍为 **`380–650 ms`**，因此 `R4-0` 已将 Web `fs01-app-ready` 冷启校准至 `<= 600 ms`，却遗漏了下一行的 `Tauri TTI <= 300 ms`。
  2. **独立进程 `spawn` 叠加系统多进程 WebView 冷拉起**：Tauri 在进入 `navigationStart` 之前还必须完成原生窗口创建与系统多进程 WebView 冷拉起（Windows `msedgewebview2.exe` 浏览器/GPU/渲染子进程 `180–450 ms`；Linux `webkit2gtk-4.1` `WebKitWebProcess` + `WebKitNetworkProcess` + EGL `120–300 ms`；macOS `WKWebView` XPC 进程 `100–250 ms`），实体 GPU 冷启物理下限约 **`500–1,100 ms`**。
  3. **缺失无头软光栅豁免且以 `max`（p100）替代 `p95`**：契约 §13 对 `Web TTI` 写入了 `DEFERRED_NO_HW_GPU` 豁免（WSL2 软光栅实测页内 `1,736.74 ms`），但 `Tauri TTI` 漏配该条款，在 Linux CI `xvfb + llvmpipe` 下必败；且强制 10 次 `max` 通过违背 §13 自身 `p95` 统计规则，极易受单次冷缓存或 OS 安全扫描抖动误伤。
- **校准口径（`v5.4`）**：
  - 对齐 Web 两级里程碑：实体参考机独立进程 `spawn → fs01-shell-ready` 冷启 **`p95 <= 450 ms`**；实体 GPU 参考机 `spawn → fs01-app-ready` 冷启 **`p95 <= 950 ms`**、热驱动缓存进程重启 **`p95 <= 650 ms`**（至少 10 轮采样按 nearest-rank `p95` 阻断，同步报告 `median`/`max`）；
  - 无实体 GPU 的 CI / WSL2（`xvfb` / `llvmpipe` / `lavapipe` / `WARP`）统一适用 `DEFERRED_NO_HW_GPU`，豁免绝对冷启墙钟耗时，仍强校验双里程碑达成与 0 错误。

---

### `R5-G02`（体积不可行 / 打包范围未界定）：R5-1 各平台最终安装包 `<= 10 MB`（十进制 `10,000,000 B ≈ 9.54 MiB`）

- **原冻结表述**：主册 §4 `R5-1` & 契约 §13：`各平台 <= 10 MB | 最终发布包，MB=1,000,000`。
- **实测算术冲突**：
  1. **Linux `.AppImage` 物理不可能**：Tauri v2 默认 Linux 产物含捆绑 `libwebkit2gtk-4.1`、`libjavascriptcoregtk-4.1`、`libgtk-3`、`libicu` 的 `.AppImage`，空壳即达 **`75–95 MB`**。
  2. **系统 WebView 安装包亦存在超限冲突**：
     - 实测本仓仅含 `fs01-physics`（`std + rayon + parquet`）的 `target/release/fs01-parity-cli` 未剥离体积已达 **`8,164,984 B`**（根 [`Cargo.toml`](../../../Cargo.toml#L25-L31) `[profile.release]` `opt-level = 3` 且未设 `strip = "symbols"`），`strip --strip-all` 后仍达 **`7,091,384 B`**（`zlib -9` 后 `2,497,628 B`，主要来自 `arrow-*` / `parquet 53.4`）；
     - 叠加 `tauri` v2 + `wry` + `tao` + `tokio` + 原生对话框依赖（压缩后新增约 `1.5–2.5 MB`）；
     - 再内嵌 `apps/web/dist` 共 31 项文件 **`4,773,483 B`**（其中 20 张 `.ktx2` `870.6 KiB`、`studio-env.bin` `416.5 KiB`、`.glb` `597.7 KiB`、双 `.wasm` `855.2 KiB` 已属高熵压缩态，安装包二次压缩后仍固定占 **`~2.65–3.10 MB`**）；
     - 在未 strip、Windows `.msi`（CAB deflate）或 **macOS Universal（`x86_64 + aarch64` 双架构双份机器码）`.dmg`** 下，包体积将达 **`10.5–16.5 MB`（`> 10,000,000 B`）**。
- **校准口径（`v5.4`）**：
  - 体积门禁明确考核启用 `strip = "symbols"` 后的**单架构系统 WebView 原生安装包**（Linux `.deb`/`.rpm`、Windows NSIS `-setup.exe`、macOS 单架构 `.dmg`），上限校准为 **`<= 15 MB`（`15,000,000 B`）**，显式排除捆绑完整 WebKitGTK 运行时的 Linux `.AppImage` 与双架构 Universal 包。

---

### `R5-G03`（三重自锁）：R5-3「旧链归档 + 替换 `node:zlib` + 切 Node LTS」与「R2 `23/23 SHA-256` 零变动 + 历史门禁全绿」死锁

- **原冻结表述**：主册 §4 `R5-3` 及 Node LTS 细则、§5；契约 §12.2、§13、§14.1。
- **三重自锁根因**：
  1. **R2 管线与 R4 浏览器运行器直接引用待归档旧文件**：[`mesh-baker.mjs`](../../../packages/asset-pipeline/src/mesh-baker.mjs#L9)、[`deformation.mjs`](../../../packages/asset-pipeline/src/deformation.mjs#L816-L821)、[`raster.mjs`](../../../packages/asset-pipeline/src/raster.mjs#L8-L9)、[`common.mjs`](../../../packages/asset-pipeline/src/common.mjs#L88-L92) 与 [`contract-drift.test.mjs`](../../../packages/asset-pipeline/test/contract-drift.test.mjs#L24-L26) 在构建与测试期直接导入/读取 `tools/build-car-asset.mjs`、`src/js/00-core.js`、`src/js/10-scene.js`、`src/js/20-car.js`；且 [`browser-runner.mjs`](../../../tools/browser-runner.mjs#L6) 顶层静态 `import './check-build.mjs'`（再引 `./build.mjs`）。直接归档旧文件将导致 `ci:r2` 与 `ci:r4` 立即 `ERR_MODULE_NOT_FOUND` 崩溃。
  2. **替换 `node:zlib` 在密码学上不可能保持 `23/23` 入库文件 `SHA-256` 原地不变**：主册要求将 C++ `node:zlib` 替换为锁版本纯 JS/WASM `gzip` 并解耦 `engines.node`，同时声称*“入库 `assets/` 逐文件 `SHA-256` 全等断言均不予放宽”*。但现存 `studio-env.bin`（`416,514 B`）与 `manifest.v1.json`（`glb.gzipBytes = 282,465`，距 `280 KiB = 286,720 B` 仅余 **`4,255 B` / `1.48%`**）由 Node 22 Chromium-zlib 产出；更换压缩器必改变 `studio-env.bin` 与 `manifest.v1.json` 的 `SHA-256`（且选用 `fflate` 等纯 JS 编码器极易突破 `280 KiB` GLB gzip 上限）；另 `contract-drift.test.mjs:62-63` 与 `verify-assets.mjs:930` 假定 `engines.node` 为单点版本号。
  3. **归档旧链与「既有 `ci:node`/`ci:browser` 100% PASS」及幽灵脚本冲突**：`ci:node`（含 `test-golden-vectors.mjs` 调 `_harness.mjs`）、`ci:browser`、`audit:baseline`、`capture-docs.mjs` 与 CI `benchmark` job 均加载 `src/js/*` 与根 `index.html`；且契约 §14.1 引用的 `node tools/verify-contracts-v5.mjs` 不存在。
- **校准口径（`v5.4`）**：
  - `R5-0` 先行解除 `tools/browser-runner.mjs` 对 `check-build.mjs` 的顶层静态导入；`R5-3` 在归档 `src/js/*` 前将造型/贴图源内聚迁入 `packages/asset-pipeline`（或固定至只读归档目录），并将 `computeSourceHash()` 从根 `pnpm-lock.yaml` 收窄为仅锁定 `@fs01/asset-pipeline` 自身依赖闭环；
  - `R5-3` 切换至锁版本确定性 WASM `zlib` 时，**显式批准一次性受控重刷 `studio-env.bin` 与 `manifest.v1.json` 基线哈希**（守住 `280 KiB` GLB gzip 上限），同时强断言 `fs01-2026-car.glb` 原始字节与 20 张 `.ktx2` 共 **21 项二进制资产 `SHA-256` 100% 不变**，并在 Node 22 与新一代 LTS 双环境下验证 `23/23` 重建全等；
  - 明确 `R5-3` 归档旧单页后正式退役 `ci:node`/`ci:browser`/`bench` 旧链，以 `fs01-parity-cli`（静态 `golden/v0.8.0`）+ `ci:r2/r3/r4/r5` 作为唯一回归护栏，并修正 §14.1 命令名。

---

### `R5-G04`（跨引擎浮点自锁 + 契约守卫阻断）：`tauri-hybrid` 在 Linux/macOS 下 `sweepApply` 必抛 `E_SWEEP_INVALID`，且 `.parquet` / 对话框边界未定义

- **原冻结表述与代码约束**：
  - 主册 §3.2 / §4 `R5-1`：Tauri 后台扫掠走原生 `fs01-physics + rayon`，前台实时交互走 WebView `PhysicsWorker`（`fs01-wasm`）；支持原生文件保存/打开对话框（`.parquet` / `.csv` / `.fs01replay`）
  - 代码约束：[`instance.rs:1345-1363`](../../../crates/fs01-wasm/src/instance.rs#L1345-L1363) 强制 `stored.to_bits() == value.to_bits()`；`fs01_wasm_bg.wasm` `gzip -9` 已达 `146,939 / 147,456 B`（仅剩 **`517 B`** 余量）
- **自锁根因**：
  1. **JSC 系统 `libm` vs 原生 V8 `fdlibm` 的 `1 ULP` 死锁**：原生 `rayon` 使用 [`scalar.rs`](../../../crates/fs01-math/src/scalar.rs#L74-L86) 内置 V8 `fdlibm`，而 `wasm32` 在 `atan2`/`exp`/`tan`/`sin_slow`/`cos_slow` 上调用宿主 `js_sys::Math::*`。在 Linux `webkit2gtk-4.1` 与 macOS `WKWebView`（JavaScriptCore）下，`js_sys::Math` 走系统 `libm`，3,000 步轮胎滑移角积分会产生 `1–2 ULP` 差异，触发 `instance.rs` 的 `0 ULP` `to_bits()` 拦截报错 `E_SWEEP_INVALID`；且 WASM 仅剩 `517 B` 体积余量，无法塞入全套纯 Rust `fdlibm`。
  2. **`.parquet` 读写不对称与时域/扫掠范围歧义**：契约 §9.1 规定仅含 `ReplaySnapshotV1` 的 `.fs01replay` 可打开回放（`.parquet`/`.csv` 不可打开为回放）；[`sweep.rs:1458-1553`](../../../crates/fs01-physics/src/sweep.rs#L1458-L1553) 仅实现了 **2D 扫掠网格 `SweepResult`** 的 Parquet 写出，实时时域环容量亦冻结为 `6,000` 帧而非主册 §3.2 所称“万帧”。
- **校准口径（`v5.4`）**：
  - 为 `sweepRegisterResult` 增加可选 `{ crossBackend?: boolean }`（WASM 打包状态位 `0x100`）：同后端（`crossBackend = false`）保持 `0 ULP` `to_bits()` 逐位一致；跨引擎混合后端（`tauri-hybrid` 原生 `rayon` → WASM 实时核，`crossBackend = true`）按契约 §10.3 校验每个有限指标与配平量 **`abs_diff < 1e-6`**，同时将 WASM 单包体积上限微调至 **`gzip <= 148 KiB`（`151,552 B`）** 消除 `517 B` 临界悬崖；
  - 冻结原生文件对话框边界：**打开**仅限 `.fs01replay` 与调车单 `.json`；**保存**覆盖时域 `6,000` 帧 `.fs01replay` / `.csv` 与双参数扫掠网格 `.parquet`（复用 `fs01-physics::sweep::write_parquet` 列定义）。

---

## 3. 过于严苛或跨阶段误伤门禁详单（`R5-G05` ～ `R5-G08`）

### `R5-G05`：R5-1 独立副屏原生示波坞窗口与 §0.3 禁 JSON、`long task === 0` 及无头多窗节流冲突

- **严苛根因**：独立 Tauri `WebviewWindow` 无法共享主窗口的 Dedicated `PhysicsWorker` 或 `SharedArrayBuffer`；若经 Tauri `emit()` JSON 事件同步 `100 Hz` 流或 `6,000 × 72 f64` 满环（`3.456 MB` 二进制膨胀至 `~12–18 MB` JSON），将直接违反契约 §0.3 并引发 `100–350 ms` 主线程阻塞；且无头 CI 单虚拟屏下后台副窗会被系统合成器将 `rAF` 节流至 `0–4 Hz`。
- **校准口径（`v5.4`）**：规定主副窗波形同步必须走纯二进制通道（`InvokeBody::Raw` `ArrayBuffer` ↔ 宿主内存环 ↔ 二进制 `ipc::Channel`，严禁大数组 JSON `emit`）；CI 仅考核副窗开合、二进制同步正确性与销毁零泄漏，豁免无头单屏下的双窗并发墙钟帧率。

### `R5-G06`：R5-2 强制新建 Playwright 全量复刻已硬化的 R3 / R4 六大浏览器门禁

- **严苛根因**：UI 无障碍、剖视包络、回放定格、`32×32` 扫掠、WebGPU/WebGL2 视觉稳定与 20→60 轮双 GC 堆斜率（依赖原生 CDP `HeapProfiler.collectGarbage`）已由 `ci:r3` + `ci:r4` 四套原生 CDP 脚本 100% 实装入 CI；额外安装 `@playwright/test` 不仅在 `R5-3` 前触发 `pnpm-lock.yaml` → `manifest.v1.json#sourceHash` 失配，在 2 核 `ubuntu-latest` 软光栅上重跑第二遍全量套件极易击穿 `ci.yml` 的 `40 min` 超时上限，且 Playwright 不支持 macOS/Linux Tauri 原生 WebView。
- **校准口径（`v5.4`）**：认定现有 `ci:r3` + `ci:r4` 原生 CDP 套件为 Web E2E 权威基座，`R5-2` 仅增量建设 **PWA Service Worker 断网重载、跨会话持久化与生产入口冒烟**套件（不强制绑定 `@playwright/test` 重复跑 R3/R4 全集）。

### `R5-G07`：R5-2 PWA Service Worker 预缓存误伤 `fs01-shell-ready <= 220 ms`（仅余 `7.59 ms`）与 `COOP/COEP` 隔离

- **误伤根因**：`R4.1` 实测 20 轮冷启 `shellReady p95 = 212.41 ms <= 220 ms`（仅剩 **`7.59 ms`** 余量），首屏同步注册 SW 并写入 `4.77 MB` 预缓存必超 `220 ms`；SW 响应漏带 `COOP/COEP/CORP` 头会导致断网重载丢失 `SharedArrayBuffer`；Tauri `tauri://localhost` 注册 SW 直接抛 `SecurityError`。
- **校准口径（`v5.4`）**：强制在 `fs01-app-ready` 达成后空闲期延迟注册 SW，离线响应保留 `COOP/COEP/CORP` 头（无隔离托管按 §6.3 允许 `transferable` 回退），Tauri 宿主显式跳过 SW 注册。

### `R5-G08`：单 `ubuntu-latest` CI 与三平台原生构建、Linux `webkit2gtk` 后端能力脱节

- **脱节根因**：Linux / WSL2 无法交叉编译 macOS `.dmg` 与 Windows `.msi`/NSIS 包，现行 `ci.yml` 仅单 `ubuntu-latest` 节点且缺 WebKitGTK/Xvfb 依赖；同时 Linux `webkit2gtk-4.1`（`2.52.6`）无原生 WebGPU（必走 `webgl2` 降级）且不保证 `crossOriginIsolated === true`。
- **校准口径（`v5.4`）**：本地门禁限定验证当前宿主 OS 的桌面构建与冒烟，三平台构建与包体积门禁由 GitHub Actions 三系统矩阵（`ubuntu-24.04` / `macos-latest` / `windows-latest`）承担；桌面端冒烟对齐契约 §6.3 接受 `webgl2` 与 `transferable` 回退。

---

## 4. `R5-0` 契约与底座校准核对表

- [x] **`docs/plan/contracts.v5-nextgen.md`（升级至 `v5.4` / `R5-0` 校准）**
  - [x] **§0.2 / §6.3**：明确 `R5-3` 归档旧链后以 `golden/v0.8.0` 作为永久真值基线，重申桌面与离线场景按宿主实际跨源隔离能力自适应选择 `shared` / `transferable`；
  - [x] **§8.1 / §8.3 / §8.6**：同步 `SweepApplyAck` 公开类型与 `sweepRegisterResult`（含 `crossBackend`）消息契约；新增 §8.6 冻结 Tauri 混合宿主、原生文件打开/保存边界、副屏窗口二进制桥与 PWA 延迟注册规则；
  - [x] **§10.3**：区分同后端 `0 ULP` `to_bits()` 与 `tauri-hybrid` 跨引擎 `< 1e-6` 套用复核规则；
  - [x] **§12.2 / §13 / §14.1 / §14.3**：校准 WASM 单包上限（`<= 148 KiB`）、两级 `Tauri TTI`（`p95` + `DEFERRED_NO_HW_GPU`）、单架构系统 WebView 安装包（`<= 15 MB`）、`R5-3` 21+2 受控资产重锁规则与验证命令归口。
- [x] **`docs/plan/rust-webgpu-refactor-plan.md` & `docs/README.md`**
  - [x] 增补 `R5-0` 批次，同步更新 §1.2、§3.1、§3.2、§4 `R5-1`～`R5-3` 出口门禁、§5 `v5.4` 定量门禁表与文档索引。
- [x] **协议、WASM 与运行器底座同步（`packages/protocol`、`crates/fs01-wasm`、`apps/web`、`tools/browser-runner.mjs`）**
  - [x] `registerSweepResult` / `sweepRegisterResult` 正式支持 `{ crossBackend?: boolean }`，`SimInstance::sweep_apply` 对跨引擎结果执行 `< 1e-6` 校验并保持同后端 `0 ULP` 严校；
  - [x] `crates/fs01-wasm/build.sh` 同步至 `148 KiB`（`151,552 B`）确定性门限；`tools/browser-runner.mjs` 改为按需惰性加载 `check-build.mjs`。
