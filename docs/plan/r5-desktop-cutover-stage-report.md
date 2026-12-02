# R5 桌面端宿主（Tauri v2）、PWA 延迟离线与 `v0.8.0` 架构切换收口阶段报告

## 1. 基线与交付范围

本报告汇总 **阶段 R5（`R5-0`、`R5-1`、`R5-2`、`R5-3a`、`R5-3b`、`R5-3c`）** 的完整交付边界、契约 `v5.4` 与 `R5-G01`～`R5-G08` 门禁闭环、跨平台桌面端与 PWA 离线实测数据、离线资产管线解耦与 Node 22/24 双主版本确定性实证、旧单文件构建链归档切换、Node `24.22.1` LTS 全量终验结果以及 **`0.9.0+`（原 P4）扩展口冻结声明**。全部架构、协议与门禁严格遵循 [contracts.v5-nextgen.md](contracts.v5-nextgen.md)（`v5.4`）、[rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) §4–§5 与 [r5-gate-review-2026-12-02.md](../review/r5/r5-gate-review-2026-12-02.md)。

本轮重构收口后，仓库版本号仍维持 **`v0.8.0`**（不升 `v1.0.0`），标志着 `R0`～`R5` 方案 B 全栈架构重构正式完成。

### 分批次交付记录

| 批次 | 提交 / 状态 | 交付内容与闭环边界 |
| --- | --- | --- |
| **`R5-0`** | `0c43497` ✓ | 归档 [r5-gate-review-2026-12-02.md](../review/r5/r5-gate-review-2026-12-02.md)（`R5-G01`～`R5-G08`），升级 [contracts.v5-nextgen.md](contracts.v5-nextgen.md) 至 **`v5.4`**（新增 §8.6、更新 §10.3/§12.2/§13/§14.1/§14.3）；为 `@fs01/protocol`、`apps/web` 与 `crates/fs01-wasm` 落地 `crossBackend` 扫掠注册复核（同后端 `0 ULP` / 跨引擎 `< 1e-6`）与单包 `gzip <= 148 KiB`（`151,552 B`）门限；`tools/browser-runner.mjs` 解除对 `check-build.mjs` 的顶层静态导入 |
| **`R5-1`** | `f72dca2` ✓ | 落地 Tauri v2 混合桌面宿主 `apps/desktop/src-tauri/*`（独立 Cargo workspace + `Cargo.lock`、`strip = "symbols"`、`targets = ["deb", "nsis", "dmg"]` 排除 AppImage/Universal、离线 CSP、`sweep_host/file_io/osc_bridge`）与零新增 npm 依赖前端桥 `apps/web/src/desktop/*`；根 `Cargo.toml` 仅增 `exclude = ["apps/desktop/src-tauri"]`；上线真宿主端到端门禁 `tools/verify-r5-desktop.mjs` |
| **`R5-2`** | `70bae9f` ✓ | 落地 PWA 延迟离线缓存体系：`apps/web/public/{manifest.webmanifest, sw.js, icons/*}`、`apps/web/src/pwa/{host,headers,precache,register,index}.ts`、确定性构建插件与 `apps/web/test/pwa-sw.test.ts`（9/9）；严格在 `fs01-app-ready` 达成后空闲期注册 SW、保留 `COOP/COEP/CORP` 隔离头并在 Tauri 宿主显式禁用；上线增量 CDP 离线门禁 `tools/verify-r5-pwa.mjs` |
| **`R5-3a`** | `1997df9` ✓ | `packages/asset-pipeline` 旧源完全内聚（迁移几何与贴图冻结快照至 `src/legacy-geometry/`）、收窄 `computeSourceHash()` 至自身 23 项依赖闭环；新增独立 Rust→WASM `zlib` crate（`src/wasm-zlib/`、`flate2=1.1.9` + `miniz_oxide=0.8.9`、`86,251 B` `fs01-zlib.wasm`）+ `src/srgb-lut.mjs` 彻底替换宿主 `node:zlib` 并消除 V8 12/13 1-ULP 漂移；完成 `21+2` 受控资产重锁，Node 22/24 与孤立无旧源环境均实证 `23/23 SHA-256` 100% 全等 |
| **`R5-3b`** | `27d0de6` ✓ | 归档旧单文件构建链、源码（`src/`、根 `index.html`、`vendor/`、20 项旧 `tools/test-*.mjs`、旧 `tools/audit*` 及旧构建脚本，共 61 项 `git mv`）至只读目录 `archive/v0.8.0-legacy/`（附说明 `README.md`），固化 `crates/fs01-parity-cli/golden/v0.8.0/` 永久真值基线；升级 `.nvmrc` 至 `24.22.1`、根 `package.json`（保持 `"version": "0.8.0"`、`engines.node: ">=24.0.0 <27"`，接线 `dev/preview/build/build:assets/typecheck/test/ci:parity/ci:wasm/ci:r2/r3/r4/r5/ci/docs:capture`）、清理 `tools/browser-runner.mjs` 并修复 `verify-r5-pwa.mjs` 退出时孙进程组回收；重构 `.github/workflows/ci.yml` 为 `toolchain`（Node `24.22.1`）+ `r2-node-determinism`（Node `22.22.1` vs `24.22.1`）+ `desktop-matrix`（Linux `.deb` / macOS `.dmg` / Windows NSIS `<= 15 MB`）三 job 并在 Node `24.22.1` 完成全仓终验 |
| **`R5-3c`** | **本分支收口 ✓** | 新增原生 CDP 次世代文档截图脚本 [tools/capture-docs-nextgen.mjs](../../tools/capture-docs-nextgen.mjs)，基于 `apps/web/dist` 自动采集并校验全部 **17 张**次世代高清预览图（刷新 `docs/01-overview.png`～`14-aero-highspeed-trim.png` 并新增 `15-nextgen-workbench.png`、`16-nextgen-oscilloscope.png`、`17-nextgen-sweep.png`）；全面切换 [README.md](../../README.md)、[DESIGN.md](../../DESIGN.md)（新增 §22 次世代落地架构与 §23 `0.9.0+` 扩展口冻结）、[docs/README.md](../README.md)、[rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) 并归档本阶段报告 |

---

## 2. 测试环境与硬件约束诚实声明（`v5.4` §13）

全部 R5 门禁均由作者与独立 `verifier` 在固定宿主机上独立复跑并记录完整元数据：

| 元数据项 | 实测值 |
| --- | --- |
| CPU / 内存 | `AMD Ryzen 7 8700G w/ Radeon 780M Graphics`（`6C / 12T`）、`15.62 GiB RAM` |
| 操作系统与工具链 | `Linux 6.18.58.1-microsoft-standard-WSL2 x86_64`、`pnpm 12.5.1`、`cargo 1.99.1`；双 Node 交叉实证：**`/usr/bin/node v22.22.1`**（R5-0/1/2/3a）与 **`Node v24.22.1`**（R5-3a 双版本全等 & R5-3b/3c 切换终验基线） |
| 浏览器与桌面 WebView | Web E2E：`Google Chrome 156`（`--headless=new --enable-unsafe-webgpu`，`1440×900 @ dpr=1`，COOP/COEP 跨源隔离，`SharedArrayBuffer` 零拷贝）；桌面真宿主：`webkit2gtk-4.1` `2.52.6` + `xvfb-run` |
| 图形后端与适配器 | Web 3D 主视口：`webgpu`（无头软件回退 `google / swiftshader`）；示波器/热力图 WebGL2：`ANGLE Mesa llvmpipe`；Linux Tauri WebKitGTK 桌面真宿主：`webgl2` + `transferable`（按契约 §6.3 自动自适应） |

> **硬件约束诚实声明（`v5.4` §13，`DEFERRED_NO_HW_GPU`）**：当前无头 WSL2 宿主机与 Linux CI 均无实体 GPU 直通。严格依据 [contracts.v5-nextgen.md](contracts.v5-nextgen.md) `v5.4` §13 分级验证纪律：
> 1. 依赖实体 GPU 光栅/着色器编译与实体显示合成器的绝对墙钟指标——包括 Web `fs01-app-ready` 绝对冷启/热重载耗时、Tauri 独立进程 `spawn` 在 `xvfb + llvmpipe` 下的冷启绝对耗时（10 轮 `shell p95 = 1,471.6–1,502.0 ms`、`app p95 = 9,918.6–10,575.8 ms`）、无头单虚拟屏下独立副屏示波窗口的并发 `rAF` 帧率，以及 R4 示波/扫掠前台墙钟 `rAF` 间隔——均在自动化报告与本文件中显式标注为 **`DEFERRED_NO_HW_GPU`**，留待实体 GPU 参考机补测；
> 2. 全部非 GPU 墙钟硬门禁——包括 `.wasm` 与 `.deb` 精确字节体积、Web `fs01-shell-ready` 冷启 `p95`、PWA 延迟注册时序与真断网重载零上游请求、桌面 10/10 双里程碑达成与 0 错误、`tauri-hybrid` 跨引擎扫掠 `< 1e-6` 精度、原生文件读写对称性与 `.parquet` 魔数/列结构、副屏纯二进制同步与关窗零泄漏、`21+2` 资产零变动与 Node 22/24 `23/23 SHA-256` 全等、以及 Rust ↔ `golden/v0.8.0` 六组对拍 0 分歧——均在零门限放宽前提下严格实测通过。

---

## 3. R5 核心技术落点与自锁问题根治

1. **R5-0 解除四项硬自锁（`R5-G01`～`R5-G08`）**：按契约 §14.2 先行升级至 `v5.4`，消除 `Tauri TTI <= 300 ms` 跨端倒挂、限定系统 WebView 单架构安装包（排除 `75–95 MB` `.AppImage` 与双架构 Universal 包）至 `<= 15 MB`、以 `crossBackend: true` 解决 Linux/macOS WebKit JSC `libm` 与原生 V8 `fdlibm` 间 `1–2 ULP` 冲突（同时保住同后端 `0 ULP` 严校）、将 WASM 单包门限微调至 `<= 148 KiB` 消除 `517 B` 临界悬崖，并解除 `browser-runner.mjs` 对旧单文件构建链的静态导入依赖。
2. **R5-1 混合双引擎桌面宿主（`tauri-hybrid`）**：以独立 `apps/desktop/src-tauri` Cargo workspace 封装，零改动根 `pnpm-lock.yaml` 与根 `Cargo.lock`；前端零新增 npm 依赖直连 `window.__TAURI_INTERNALS__`；原生 `rayon` 扫掠与独立副屏示波坞全链路采用 `InvokeBody::Raw` + 二进制 `ipc::Channel` 杜绝大数组 JSON `emit` 与主线程长任务；原生文件对话框严格执行 Open（`.fs01replay`/`.json`）与 Save（`.fs01replay`/`.csv`/`.json`/`.parquet`）契约边界。
3. **R5-2 零冷启劣化 PWA 延迟离线体系**：将 Service Worker 注册推迟至 `fs01-app-ready` 完成后空闲期（实测晚于 `appReady` `+451–457 ms`），使 `fs01-shell-ready p95` 保持在 `144.89–157.19 ms <= 220 ms`；构建期确定性注入全部 35 项同源本地资产，双次构建 `dist/sw.js` `SHA-256` 逐字节一致；离线响应完整补齐 `COOP/COEP/CORP` 头维持 `SharedArrayBuffer`，Tauri 宿主下显式跳过注册。
4. **R5-3a 资产管线自闭环与确定性 Rust WASM `zlib`**：彻底剥离 `packages/asset-pipeline` 对归档旧源 `src/js/*` 与 `tools/build-car-asset.mjs` 的导入依赖；引入独立 `fs01-zlib.wasm`（`flate2=1.1.9` + `miniz_oxide=0.8.9`）与 256 项 `srgb-lut.mjs` 消除跨 Node 主版本 `zlib` 与 V8 `Math.pow` 漂移，以 **`21 项二进制资产 100% 零变动 + 仅受控重刷 studio-env.bin 与 manifest.v1.json`** 实现 Node 22 / Node 24 与无旧源孤立环境 `23/23 SHA-256` 逐字节全等。

---

## 4. 分阶段自动化门禁实测总表

### 4.1 R5-1 Tauri v2 混合桌面宿主实测（`f72dca2`，独立复验 100% PASS）

| 检查项 / 门禁维度 | `v5.4` 门限 | 作者实测（#12） | 独立 `verifier` 复验（#14） | 状态 |
| --- | --- | --- | --- | --- |
| `crates/fs01-wasm/build.sh` | 确定性 `gzip -9 <= 151,552 B`（`148 KiB`） | `147,055 B`（`143.61 KiB`） | 全绿 | **PASS** |
| Rust 工作区 & 桌面宿主单测 | `cargo test --workspace --locked` & `src-tauri --locked` 全绿 | 根全绿 + 桌面 `6/6` | 根全绿 + 桌面 `6/6` | **PASS** |
| 前端类型与单测 | `pnpm -r typecheck` & `@fs01/web`（含 `desktop-bridge.test.ts`） | `12/12` 文件 `64/64` 用例（桥接 `6/6`） | `12/12` 文件 `64/64` 用例（桥接 `6/6`） | **PASS** |
| 单架构原生安装包体积（Linux `.deb`） | `strip = "symbols"`、`targets=["deb","nsis","dmg"]`、`<= 15.000 MB` | **`4,200,872 B`（`4.201 MB`）**，`strippedVerified=true` | **`4,201,612 B`（`4.202 MB`）**，`strippedVerified=true` | **PASS** |
| 10 轮独立进程断网冷启（`xvfb-run`） | `10/10` 双里程碑、0 错误、0 SW；软光栅标 `DEFERRED_NO_HW_GPU` | `10/10`、`0` 错误、`0` SW、`webgl2`/`transferable`（`shell p95=1471.6 ms`、`app p95=10575.8 ms`，`DEFERRED_NO_HW_GPU`） | `10/10`、`0` 错误、`0` SW、`webgl2`/`transferable`（`shell p95=1502.0 ms`、`app p95=9918.6 ms`，`DEFERRED_NO_HW_GPU`） | **PASS**（标注） |
| `tauri-hybrid` 原生 `rayon` 扫掠 + 原子 `sweepApply` | 二进制 `ipc::Channel`、`crossBackend: true`、`< 1e-6` | 16×16 256 格 `1,660 ms`、`maxAbsDiff = 1.08e-12 < 1e-6`、`withinTolerance=true` | `bitExact=false`、**`maxAbsDiff = 1.19e-12 < 1e-6`**、`withinTolerance=true` | **PASS** |
| 原生文件对话框读写对称性（§8.6.2） | Open 严限 `.fs01replay`/`.json`（拒 `.parquet`/`.csv` 返回 `E_UNSUPPORTED`）；Save 全通含 `.parquet` `PAR1` | `.parquet` `16,864 B`（`PAR1`）、`.fs01replay` `317,907 B`（回读 345 帧）、`.csv` `355,849 B`、`.json` `1,490 B`；拒例全返 `E_UNSUPPORTED` | `.parquet` `16,686 B`（`PAR1` + 13 冻结列）、`.fs01replay` `308,769 B`（回读 325 帧）、`.csv` `333,649 B`、`.json` `1,489 B`；拒例全返 `E_UNSUPPORTED` | **PASS** |
| 独立副屏示波坞二进制桥（§8.6.3） | 强制 `InvokeBody::Raw`（拒 JSON）+ `ipc::Channel`、关窗零泄漏 | `subscriberCount=1`、`ringCount=6000`、`baselineCount=6000`、`binaryFramesSent=3`（`10,368,064 B`），关窗 `subscriberCount=0, detached=false` | `subscriberCount=1`、`ringCount=6000`、`baselineCount=6000`、`binaryFramesSent=3`（`10,368,064 B`），关窗 `subscriberCount=0, detached=false` | **PASS** |

### 4.2 R5-2 PWA 延迟离线缓存与增量 CDP E2E 实测（`70bae9f`，独立复验 100% PASS）

| 检查项 / 门禁维度 | `v5.4` 门限 | 作者实测（#6） | 独立 `verifier` 复验（#7） | 状态 |
| --- | --- | --- | --- | --- |
| 类型、单测与双次确定性构建 | `pwa-sw.test.ts` 全绿；双次 `dist/sw.js` `SHA-256` 一致、0 远程 URL | `9/9` PASS；35/35 本地资产；双次 `dist/sw.js` `SHA-256` 一致 | `12` 文件全过（`9/9`）；35/35 本地资产；双次 `dist/sw.js` `SHA-256` 一致（`d4647830...`） | **PASS** |
| SW 严格延迟注册（§8.6.4） | `registerCalledAtMs > appReadyMs`；35/35 预缓存就绪 | `shellReady=162.03 ms`、`appReady=2464.75 ms`、`register=2922.22 ms`（**`+457.47 ms`**） | `appReady=2348.66 ms`、`register=2799.71 ms`（**`+451.05 ms`**） | **PASS** |
| 真断网重载（CDP `offline:true` + 关闭上游 HTTP 服务） | `controlledBySw=true`、`crossOriginIsolated=true`、`transport='shared'`、`upstreamRequestsDuringOffline=0`、持久化与导出回读全通 | 10/10 PASS：479 帧采样、`.fs01replay` gz `499,457 B` 回读 483 帧、0 错误/0 外链 | 10/10 PASS：419 帧采样、持久化 100% 恢复、离线步进/回放 ±10ms/导出回读全通、0 错误/0 外链 | **PASS** |
| 无隔离静态宿主降级 & `vite preview` 端点头 | `crossOriginIsolated=false` 自动降级 `transferable`；`vite preview` 响应头完整 | 全项通过 | 全项通过 | **PASS** |
| `verify-r4-workbench.mjs` 回归（防冷启劣化） | 23/23 PASS，`fs01-shell-ready` 20 轮 `p95 <= 220 ms` | 23/23 PASS：**`p95 = 144.89 ms <= 220 ms`**（`median = 130.02 ms`） | 23/23 PASS：**`p95 = 157.19 ms <= 220 ms`**（`median = 130.47 ms`） | **PASS** |

### 4.3 R5-3a 离线资产管线解耦、Rust WASM `zlib` 与 `21+2` 受控重锁实测（`1997df9`，独立复验 100% PASS）

| 检查项 / 门禁维度 | `v5.4` 门限 | 实测结果（#13 / #17 独立复验一致） | 状态 |
| --- | --- | --- | --- |
| `21 + 2` 受控资产重锁（相对 `main` `0c43497`） | `.glb` + 20 `.ktx2` 共 **21 项二进制 `SHA-256` 100% 零变动**；仅受控重刷 `studio-env.bin` 与 `manifest.v1.json` | **`21/21` 零变动**（`fs01-2026-car.glb`: `5b010b10...`）；仅更新 `studio-env.bin`（`416,514 → 418,183 B`, `f89cb28e...`）与 `manifest.v1.json`（`123,317 → 125,678 B`, `3b639b1b...`） | **PASS** |
| GLB 原始体积与确定性 `gzip -9` | 原始 `<= 614,400 B`（`600 KiB`）；`gzip <= 286,720 B`（`280 KiB`） | 原始 **`597,744 B`**；WASM `zlib` `gzip` **`283,331 B`**（余量 `3,389 B`） | **PASS** |
| 非 GLB 资产磁盘总预算 | 20 `.ktx2` + `studio-env.bin` + `manifest.v1.json <= 1,433,600 B`（`1,400 KiB`） | **`1,414,420 B`**（`870,559 + 418,183 + 125,678 B`，余量 `19,180 B`） | **PASS** |
| LDR 显存降幅与 GLB 解码耗时 | LDR 显存降幅 `>= 65%`；Meshopt 解码 `p95 < 5.0 ms` | LDR 显存降幅 **`77.87%`**；GLB 解码 **`p95 = 2.16–4.14 ms`**（复验 `2.61–3.77 ms`） | **PASS** |
| Node `v22.22.1` 全套 `ci:r2` | `check-syntax` + `test` + `verify` + `reproduce`（`23/23`） | 22 模块 + `55 pass / 0 fail / 1 skip` + `23/23 SHA-256` 0 差异 | **PASS** |
| Node `v24.22.1` 全套 `ci:r2` | 同上，且跨 Node 主版本零漂移 | 22 模块 + `55 pass / 0 fail / 1 skip` + `23/23 SHA-256` 0 差异 | **PASS** |
| 无旧源孤立目录烘焙（仅含 `packages/asset-pipeline/`，无 `src/js/*` / `tools/*` / 根 `pnpm-lock.yaml`，Node 24） | `23/23 SHA-256` 与入库资产 100% 全等 | **`23/23 SHA-256` 100% 全等，0 差异** | **PASS** |

### 4.4 R5-3b 旧链归档、Node `24.22.1` LTS 切换、三平台 CI 矩阵与全量终验（`27d0de6`，#28）

#### 归档边界与三 Job CI 矩阵重构

- **旧链只读归档**：将原单文件 `src/`、根 `index.html`、`vendor/`、旧构建/审计/基准/截图脚本及 20 项旧 `tools/test-*.mjs`（61 项 `git mv`）整体归档至 `archive/v0.8.0-legacy/` 并附只读说明 `archive/v0.8.0-legacy/README.md`；`tools/` 收敛为 9 项次世代脚本（`browser-runner.mjs`、`test-wasm-browser.mjs`、`verify-r3-renderer.mjs`、`verify-r4-{workbench,oscilloscope,sweep}.mjs`、`verify-r5-{pwa,desktop}.mjs` 与 `capture-docs-nextgen.mjs`）；`crates/fs01-parity-cli/golden/v0.8.0/` 零改动固化为永久真值护栏。
- **Node LTS 双层锁定**：`.nvmrc` 升级至 **`24.22.1`**，根 `package.json` 维持 `"version": "0.8.0"`、`engines.node: ">=24.0.0 <27"`，并为 `apps/web/package.json` 补齐 `"preview": "vite preview"` 使根 `npm run preview` 与 `npm run dev/build/build:assets/ci:parity/ci:wasm/ci:r2..r5/ci/docs:capture` 全面贯通。
- **`.github/workflows/ci.yml` 三 Job 矩阵**：退役旧 `benchmark` job，确立 ① **`toolchain`**（`ubuntu-24.04` + Node `24.22.1`：`cargo test --workspace --locked`、`ci:parity`、`fs01-wasm`、`ci:r2/r3/r4/r5:pwa` 与桌面 Rust 单测）、② **`r2-node-determinism`**（Node `22.22.1` vs `24.22.1` 双版本 `ci:r2` `23/23 SHA-256` 确定性比对）、③ **`desktop-matrix`**（`ubuntu-24.04` `.deb` / `macos-latest` 单架构 `.dmg` / `windows-latest` NSIS `-setup.exe`，显式排除 `.AppImage` 与 Universal 包，三端硬断言 `<= 15,000,000 B` + 桌面 Rust 单测 + Linux `xvfb-run` 10 轮 `verify-r5-desktop.mjs` 冒烟）。

#### Node `v24.22.1` 全量终验实测结果（全部 PASS）

| 门禁命令 / 维度 | `v5.4` 门限 | Node `v24.22.1` 终验实测结果（#28） | 状态 |
| --- | --- | --- | --- |
| `cargo test --workspace --locked` + `src-tauri --locked` | 全通过，`0` 失败 | 全绿（含 `fs01-wasm` `32/32`、桌面宿主 `6/6`、`fs01-physics`/`math`/`parity-cli` 0 failed） | **PASS** |
| `npm run ci:parity`（静态 `crates/fs01-parity-cli/golden/v0.8.0`） | 6 组黄金对拍 + `verify-sweep` 0 分歧 | 6 组共 **`3,404,178` 字段 `0` 分歧、`maxAbs = 0.0`**（`verify-static` `289,089`、`verify-suspension` `125,624`、`verify-excitation-driveline` `183,300`、`verify-tire-aero` `93,860`、`verify-trim` `81,160`、`verify-dynamics` `2,631,145`）+ `verify-sweep` PASS | **PASS** |
| `crates/fs01-wasm/build.sh build` | 确定性 `gzip -9 <= 151,552 B`（`148 KiB`） | `rawBytes = 328,075 B`、**`gzipBytes = 147,055 B <= 151,552 B`**（`targetMet = true`） | **PASS** |
| `npm run ci:r2`（Node `24.22.1` & `22.22.1` 双版本复跑） | 55 项单测 + 双版本 `23/23 SHA-256` 全等 | Node `24.22.1` & `22.22.1` 均 `55/55` PASS、`glbBytes = 597,744`、`glbGzipBytes = 283,331 <= 286,720`、`reproducibility.ok = true`、`committed.ok = true`（**`23/23` 跨版本全等**） | **PASS** |
| `npm run ci:r3` | `ci:r3:unit` + `verify-r3-renderer.mjs` 26/26 PASS | `ci:r3:unit` + `verify-r3-renderer.mjs` **26/26 PASS** | **PASS** |
| `npm run ci:r4`（工作台 / 示波器 / 热力图） | `workbench` 23/23、`oscilloscope` 10/10、`sweep` 9/9 | `workbench` **23/23**（20 轮 `shellReady median=121.69 ms` / **`p95=135.41 ms <= 220 ms`**、`appReady=1,591.38 ms` `DEFERRED_NO_HW_GPU`；纯遥测 Signal `median=0.05 ms` / `p95=0.125 ms <= 0.35 ms`）；`oscilloscope` **10/10**（6,000 帧波形 CPU `p95=0.305 ms <= 2.0 ms`、摩擦圆 CPU `p95=0.285 ms`、`longTasks=0`、`DEFERRED_NO_HW_GPU`）；`sweep` **9/9**（`32×32×3,000` 步并发 **`2,539 ms <= 2,800 ms`**、热力图 CPU `p95=0.74 ms <= 2.0 ms`、`longTasks=0`、`bitExact=true` / `maxAbsDiff=0`、`E_STALE_REVISION` 拒收通过） | **PASS** |
| `npm run ci:r5:pwa` + `test-wasm-browser.mjs` | PWA 10/10 洁净退出 + WASM 浏览器 18/18 堆斜率 `< 512 B/轮` | PWA **10/10 PASS**（SW `v0.8.0-bf7a7c036a2637ca` 预缓存 `35/35`、`registerCalledAtMs=2874.06 > appReadyMs=2423.21` 延迟 `+450.84 ms`、真断网重载 `controlledBySw=true`/`crossOriginIsolated=true`/`shared`/`upstreamRequestsDuringOffline=0`、无隔离降级 `transferable`、`vite preview` 端点头与 0 外链全绿，修复孙进程回收后洁净退出）；`test-wasm-browser.mjs` **18/18 PASS**（`jsHeapBytesPerCycle = 29 B/轮 < 512 B/轮`） | **PASS** |
| `node tools/verify-r5-desktop.mjs --runs 10`（含 R5-2 PWA 合入联调） | `.deb <= 15 MB`、10 轮冷启 0 错误/0 SW、真宿主 E2E 全通 | **ALL PASS**：`.deb = 4,215,832 B`（**`4.216 MB <= 15.000 MB`**，`binary=8,704,592 B`、`stripped=true`）；10 轮 `xvfb-run` 断网冷启 10/10、`serviceWorkerRegistrations=0`、`webgl2`/`transferable`、`DEFERRED_NO_HW_GPU`（`shell median=1359.89 ms / p95=1507.89 ms`，`app median=9274.82 ms / p95=9660.56 ms`）；原生 `rayon` 扫掠 `crossBackend=true` `maxAbsDiff=1.19e-12 < 1e-6`、`.parquet`（`16,686 B` `PAR1`）/`.fs01replay`/`.csv`/`.json` 读写与副屏示波坞二进制桥（6,000 帧 `10,368,064 B`、关窗 `subscriberCount=0`）全通 | **PASS** |

### 4.5 R5-3c 次世代文档切换与 17 张高清预览图采集

- 新增自动化脚本 [tools/capture-docs-nextgen.mjs](../../tools/capture-docs-nextgen.mjs)：启动本地隔离 HTTP 服务器（`COOP/COEP/CORP`）托管 `apps/web/dist`，通过无头 Chrome 原生 CDP 自动采集并校验全部 **17 张**次世代高清预览图（PNG 魔数/`IHDR`/`IEND`、分辨率、非白屏体积与零运行时/网络错误断言，临时目录原子发布）；
- 刷新 `docs/01-overview.png`～`docs/14-aero-highspeed-trim.png` 并新增 `docs/15-nextgen-workbench.png`（次世代工作台全景与气动流线）、`docs/16-nextgen-oscilloscope.png`（60 s GPU 示波坞 + 2×2 呼吸摩擦圆 + A/B 对比定格）与 `docs/17-nextgen-sweep.png`（双参数调校响应曲面热力图与 Marching Squares 等高线拾取）；
- 完成 [README.md](../../README.md)、[DESIGN.md](../../DESIGN.md)（§22–§23）、[docs/README.md](../README.md) 与 [rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) 全面切换至 `v0.8.0` 次世代架构。

---

## 5. `0.9.0+`（原 P4）扩展口冻结摘要

完整规范见 [DESIGN.md §23](../../DESIGN.md)，核心冻结原则如下：

1. **物理模型扩展口（默认关闭，保持 `golden/v0.8.0` 零回归）**：多体柔度与高阶悬架（叉臂抗俯冲/抗后蹲动力学载荷分流、阻尼全导数、衬套/杆件柔度、非簧载高频轮跳）、后轴限滑差速器（LSD）与轮胎热衰退、以及可变空气动力学/地面效应图谱（海豚跳 Porpoising 自激振荡与主动翼片/DRS）；
2. **时域 72 列 `.parquet` 可选导出**：复用契约 §9.2.1 冻结的 72 个 `f64` 100 Hz 采样列，与现有扫掠网格 `.parquet` 写出器并行接入，保持 `.fs01replay` 为唯一完整检查点回放导入格式；
3. **外部硬件遥测只读流接入**：沿用 `PhysicsBackend` 与 `100 Hz × 72 f64` 二进制通道契约，以只读 `TelemetryStreamSource` 驱动 3D 视口与示波坞，严禁污染离线物理状态机；
4. **插件化渲染预设**：基于 Three.js r180 TSL 节点管线冻结只读 `RendererPresetDescriptor`，严守零物理副作用、3D 路径 `canvas2dTextureUploads === 0` 与 `dispose()` 零泄漏；
5. **二进制与配置向后兼容红线**：`FrameTransportBuffer`（`0..143`）与 `FrameExtensionBuffer`（`0..29`）偏移与单位永久冻结；新遥测仅经版本化尾部扩展区追加；`RigConfigV3` → `v4` 升级只升不毁。

---

## 6. 全仓 `v0.8.0` 次世代架构重构收口结论

自 `R0` 至 `R5` 全部 6 个阶段及中间 `R1.1 / R2.1 / R3.1 / R4.1` 审阅整改均已按契约 `v5.4` 严格闭环：物理数值相对永久只读基线 `golden/v0.8.0` 保持 `0` 分歧，离线资产跨 Node 22/24 与无旧源隔离环境实现 `23/23 SHA-256` 全等，Web PWA 与 Tauri v2 混合桌面端同源离线交付，三平台原生构建矩阵与 Node `24.22.1` LTS 现代工具链正式接管主线 CI。收口后另已完成全栈独立审查与 **19 P1 + 31 P2 + 16 P3** 分阶段 100% 整改闭环（见 [v0.8.0-nextgen-audit-2026-12-02.md](../review/r5/v0.8.0-nextgen-audit-2026-12-02.md)，`571c829`～`fcf50aa`，全工作区与桌面宿主 `cargo clippy -- -D warnings` 均达成 0 告警）。仓库正式完成 **`v0.8.0` 次世代架构切换收口**，后续功能演进按 [DESIGN.md §23](../../DESIGN.md) 冻结扩展口进入 **`0.9.0+`**。
