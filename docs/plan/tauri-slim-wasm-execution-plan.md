# FS-01 桌面单宿主收敛施工计划（保留精简 WASM，移除 PWA 与 Web Worker 池）

| 项目 | 冻结口径 |
| :--- | :--- |
| **基线提交** | `main @ b74e464`（`v0.12.4` + Windows WebView2 进程崩溃自愈与桌面内联样式 CSP 修复） |
| **目标架构** | **Tauri 桌面单宿主 + 双核零重叠分工**：原生 Rust（`src-tauri` + Rayon）独占重度计算与系统能力；精简版 `fs01-wasm`（11 导出）仅承担亚毫秒级同步热路径与 Node/无头 Chrome 进程内离线物理测试引擎；彻底移除 PWA 离线分发层、Web Worker 线程池、`SharedArrayBuffer` 三重缓冲与跨源隔离协议层 |
| **目标平台矩阵** | **Windows NSIS（`-setup.exe`）正式交付 + Linux `.deb`（`xvfb-run` 自动化桌面冒烟底座）**；移除 `macos-latest` `.dmg` 构建与全部纯浏览器 PWA 发布门禁 |
| **红线不变量** | 1. 严守 `6 + 4 = 10` 自由度、`PhysicsInputV1`、`144 + 30 = 174 × f64` 渲染帧、`84 × f64` `100 Hz` 遥测、`FS02` `EpisodeBundleV2`、`FS01RPL6`、`30` 项内置自检与 L1/L2/L3 物理真值锁（全程不改动 `crates/fs01-physics` 与 `crates/fs01-math` 物理公式，无需重签 `bless-l3-canonical`）；<br>2. 保留 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) 中 `worker-src 'self' blob:; child-src 'self' blob:` CSP 策略，供 [assets.ts](../../packages/renderer/src/assets.ts) 内 Three.js `KTX2Loader` 的 `basis_transcoder.wasm` Blob Worker 转码 14 张 `.ktx2` 贴图；<br>3. 代码、脚本、样式、HTML、Wolfram、Shell 与 YAML **100% 零新增注释**；<br>4. 严禁在全局或工作区创建 `AGENTS.md`、`GEMINI.md` 或任何 `trigger: always_on` 规则文件。 |

> **后续演进同步注记（`v0.13.0` 审计根治后现行口径）**：`PR-1`–`PR-5` 落定后，后续 `v0.13.0` 结构化治理进一步清退了三端零生产调用的 `FS01` v2 `preset-compare` 子系统（移除 `run_preset_comparison` 与 `fs01_{run,cancel}_preset_comparison`），并为 Tauri 桌面端新增 `spawn_blocking` 原生自检命令 `fs01_run_self_tests`；现行生产 `APP_COMMANDS` 收敛为 **14 项**，`fs01-wasm` 收敛为 **10 项导出**（`29` 项禁止导出，产物约 `444 KB` raw / `202 KB` `gzip -9`）。下文 `PR-1`–`PR-5` 章节保留当时施工快照供溯源。

---

## 0. 架构边界、实测基线与 `pstack` 执行护栏

### 0.1 变更前后的运行时分工

当前仓库在桌面端存在双重运行时重叠：原生宿主已链接完整 `fs01-physics`，但前端仍保留整套 PWA 离线缓存、4-Worker `SweepWorkerPool`、`SharedArrayBuffer` / `Transferable` 双通道及 17 导出的全量 `fs01_wasm_bg.wasm`（`486,683 B` raw / `220,861 B` gzip），且 Tauri 与 WASM 重复暴露了 `evaluate_feasibility_and_slices`。

本次收敛将职责切为两条互不重叠的单向边界：

1. **Tauri 原生 Rust 宿主（唯一重算与系统后端）**：承担多轨 Episode 求解（`fs01_solve_episode_bundle` / `fs01_cancel_episode_bundle`）、Rayon 多核二维参数扫掠（`fs01_sweep_start` / `fs01_sweep_cancel` / `fs01_sweep_release` / `fs01_sweep_export_parquet`）、多预设并行对比（`fs01_run_preset_comparison` / `fs01_cancel_preset_comparison`）、`.fs01replay` 编解码与本地文件对话框，以及 [webview_recovery.rs](../../apps/desktop/src-tauri/src/webview_recovery.rs) 的 Windows WebView2 崩溃恢复。移除原生端未被工作台热路径使用的重复命令 `fs01_evaluate_feasibility_and_slices`（生产命令由 16 项精简为 15 项）。
2. **精简版 `fs01-wasm`（11 导出同步微核 + 离线测试引擎）**：
   - 在桌面端生产运行期仅承担滑块拖拽热路径上的同步 `evaluate_feasibility_and_slices` 与同步 `compute_input_hash`（实测 `compute_input_hash` 中位耗时 `0.059 ms`，零跨进程 IPC 往返与异步乱序），以及低频 `run_self_tests`；
   - 在 Node Vitest（16 个前端物理联动测试）与无头 Chrome 工具（`tools/bake-sketch-plates/bake.mjs`、`tools/verify-r3-renderer.mjs`、`tools/verify-r4-workbench.mjs`、`tools/verify-r4-oscilloscope.mjs`、`tools/verify-ui-harness.mjs`、`tools/capture-docs-nextgen.mjs`）中提供进程内确定性单线程求解与回放编解码；
   - 从 `crates/fs01-wasm` 彻底删除 `src/sweep.rs` 及全部 6 个扫参导出（`run_sweep`、`sweep_template`、`prepare_sweep_grid`、`run_sweep_cell_into`、`dispose_sweep_grid`、`cancel_sweep`），并将这 6 个符号移入 [verify-exports.mjs](../../crates/fs01-wasm/verify-exports.mjs) 的 `forbidden` 黑名单。

### 0.2 为什么无头 Chrome 扫参门禁必须切到原生 Rayon 桥接（实测依据）

在 12 逻辑核 WSL2 主机（负载均值 `0.15`）上对当前 `fs01_wasm_bg.wasm` 与 `fs01-parity-cli` 实测 `32 × 32`（`1,024` 格，`500 Hz`）扫参：

- **单线程 WASM 逐格耗时**：5 轮 `prepare_sweep_grid` + 64 格 `run_sweep_cell_into`（`benchmark6s` 6.0 秒激励）实测中位单格耗时 `45.608 ms`（范围 `45.332..45.814 ms`），峰值单格耗时 `50.815..55.379 ms`，折合 `1,024` 格总耗时约 `46.7 s`。即便按单格时间片让出主线程，单个 `> 50 ms` 的格点仍会触发 Chrome `PerformanceObserver('longtask')`，直接击穿 [verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs) 的 `longTasks.length === 0` 硬门禁。
- **原生 Rust Rayon 8 线程耗时**：5 轮 `cargo run --release --locked -p fs01-parity-cli -- benchmark-sweep` 实测中位耗时 `454.56 ms`（范围 `450.27..559.68 ms`，`1024/1024` 完成，`0` 非有限值）。
- **结论**：删除 `SweepWorkerPool` 后，无头 Chrome 扫参门禁（[verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs) 与 `docs:capture` 的 `17-nextgen-sweep.png`）不应回退到单线程 WASM 扫参，而应通过本地测试静态服务器挂载 `fs01-parity-cli` 原生二进制流端点，输出与 Tauri `sweep_host.rs` 完全一致的 `0x01`（`SWEEP_FRAME_CELL_BATCH`）与 `0x02`（`SWEEP_FRAME_FINAL_RESULT`）二进制帧。这样既可彻底删空 `crates/fs01-wasm/src/sweep.rs`，又让无头浏览器门禁直接覆盖真实生产级的二进制帧解码链路。

### 0.3 待删除生产与门禁代码体量核查（`main @ b74e464` 实测）

复现命令：

```bash
wc -l apps/web/src/platform/pwa/*.ts apps/web/public/sw.js tools/verify-r5-pwa.mjs \
  apps/web/src/runtime/sweep-worker-pool.ts apps/web/src/runtime/wasm/sweep-pool-adapter.ts \
  apps/web/src/runtime/worker-client.ts apps/web/src/runtime/worker-runtime.ts \
  apps/web/src/runtime/workers/physics.worker.ts crates/fs01-wasm/src/sweep.rs \
  packages/protocol/src/worker-client.ts packages/protocol/src/worker-lifecycle.ts \
  packages/protocol/src/shared.ts
```

上述 16 个整文件直接删除即净减 **5,173 行**；加上 `sweep-runtime.ts`（136 行）整文件删除、`episode-client.ts` / `preset-compare.ts` / `wasm/adapter.ts` / `domain/sweep/controller.ts` 内嵌 Worker 分支裁剪及配套过时单测清理，预计净删总代码量约 **8,000+ 行**。

### 0.4 `pstack` 执行期护栏（开工必读）

承接 [v0.12.1-remediation-plan.md](v0.12.1-remediation-plan.md) §0.1：

1. **强制自举**：任何执行本计划 PR 的 `/pstack:*` 会话，第一步必须先读取 `~/.agents/pstack-models.md` 与 `~/.gemini/config/plugins/pstack/docs/harness/antigravity.md`。
2. **9.7 GiB WSL2 单工作区只读评审**：运行 `/pstack:interrogate` 时严禁克隆多套冷 Git Worktree 并发编译 Rust/WASM 或并发启动多实例无头 Chrome；统一在热工作区（`Workspace: "inherit"`）派发 1–2 名只读 `TypeName: "self"` 子代理核验，结束后检查 `git status`。
3. **双层验证预算**：`PR-1` 至 `PR-4` 每步仅跑各节列出的靶向 `Unit / Live / Perf` 门禁（单 PR 验证总耗时控制在 1–4 分钟内）；全量组合门禁仅在 `PR-5` 收尾签发时运行唯一一次。
4. **文档链接自洽**：[verify-docs-and-versions.mjs](../../tools/verify-docs-and-versions.mjs) 会扫描 `docs/plan/`、`docs/review/`、`docs/ci.md`、`README.md`、`DESIGN.md`、`crates/fs01-wasm/README.md` 中所有非代码块 Markdown 相对链接。每当某个 PR 删除源码文件时，必须在同一 PR 内将历史活跃文档指向该已删文件的 Markdown 链接转为反引号代码字面量（或归档至 `docs/archive/`），确保每一步 `npm run ci:docs` 独立全绿。

---

## 1. PR 落地顺序、依赖拓扑与文件所有权矩阵

### 1.1 PR 清单与审查门控（按合入顺序）

| PR 编号 | 分支建议名 | 单一目标 | 基准分支 / 前置依赖 | 人工审查门控（Review-Gated） |
| :--- | :--- | :--- | :--- | :---: |
| **`PR-1`** | `pr1-remove-pwa-and-macos` | 剥离 PWA 离线缓存体系、`sw.js`、`ci:r5:pwa` 与 `macos-latest` `.dmg` 目标 | **独立分支**，直接基于 `main @ b74e464` | **是**（移除 Web/PWA 分发入口与 macOS 安装包目标） |
| **`PR-2`** | `pr2-dev-sweep-bridge-and-ipc-dedup` | 建立无头浏览器原生 Rayon 二进制扫参桥接，并删除 Tauri 重复命令 `fs01_evaluate_feasibility_and_slices` | **独立分支**，直接基于 `main @ b74e464`（与 `PR-1` 零文件交集，可并行施工） | 否（内部测试底座切换与死重复 IPC 清理） |
| **`PR-3`** | `pr3-prune-wasm-sweep-and-pool` | 删除 `crates/fs01-wasm/src/sweep.rs` 全部 6 个扫参导出，删除前端 `SweepWorkerPool` 并收敛 `SweepController` 为单后端 | 等待 **`PR-2`** 合入 | 否（桌面端本来即走原生扫参，零交互变动） |
| **`PR-4`** | `pr4-remove-workers-and-sab` | 删除全部 Web Worker RPC、`physics.worker.ts`、`SharedArrayBuffer` 三重缓冲与 COOP/COEP 跨源隔离协议层，重铸无 Worker 版 WASM 浏览器一致性门禁 | 等待 **`PR-1`** 与 **`PR-3`** 合入 | 否（内部运行时与协议层瘦身，零 UI 交互变动） |
| **`PR-5`** | `pr5-locks-docs-and-signoff` | 焊死零业务 Worker / 零 PWA / 11-WASM 导出防回潮架构锁，更新核心架构文档并在 Linux + Windows 双端完成终验 | 等待 **`PR-4`** 合入 | **是**（最终架构文档、官方截图与双端发版终验） |

### 1.2 依赖拓扑图

```mermaid
flowchart LR
  MAIN["main @ b74e464"] --> PR1["PR-1 (Review-Gated)\n砍掉 PWA + sw.js + macOS dmg"]
  MAIN --> PR2["PR-2 (Independent)\n无头原生扫参桥 + Tauri 重复 IPC 清理"]
  PR2 --> PR3["PR-3\n裁掉 fs01-wasm 扫参导出 + SweepWorkerPool"]
  PR1 --> PR4["PR-4\n砍掉 Web Worker RPC + SAB + COOP/COEP"]
  PR3 --> PR4
  PR4 --> PR5["PR-5 (Review-Gated)\n永久架构锁 + 文档同步 + 全量终验"]
```

### 1.3 独立并行分支零冲突文件矩阵（`PR-1` vs `PR-2`）

- **`PR-1` 独占文件域**：`apps/web/src/platform/pwa/**`、`apps/web/public/{sw.js,manifest.webmanifest,icons/fs01-icon-192.png,icons/fs01-icon-512.png}`、`apps/web/{index.html,vite.config.ts,src/main.tsx}`、`apps/web/test/{pwa-sw.test.ts,stage3-host-pwa-remediation.test.ts,workbench-contract.test.ts}`、`apps/desktop/src-tauri/{tauri.conf.json,icons/icon.icns}`、`.github/workflows/ci.yml`、`package.json`、`tools/{verify-r5-pwa.mjs,browser-runner.mjs,verify-r5-desktop.mjs,verify-docs-and-versions.mjs}` 及历史审阅文档中的 PWA 链接。
- **`PR-2` 独占文件域**：`crates/fs01-parity-cli/src/**`、`apps/desktop/src-tauri/{build.rs,src/lib.rs,src/episode_host.rs,permissions/autogenerated/}`、`apps/web/src/platform/desktop/{episode-host.ts,index.ts,native-sweep.ts}`、`apps/web/src/app/composition/platform-ports.ts`、`apps/web/src/runtime/episode-client.ts`、`apps/web/test/{desktop-bridge.test.ts,stage3-runtime-remediation.test.ts}`、`tools/lib/dev-sweep-bridge.mjs`、`tools/{verify-r4-sweep.mjs,capture-docs-nextgen.mjs}`。
- **交集核验**：`PR-1` 与 `PR-2` 共享文件数为 **0**。

---

## 2. `PR-1`：剥离 PWA 离线缓存体系与 macOS 打包目标（Review-Gated）

### 2.1 前置依赖

- [x] 基线分支：`main @ b74e464`（独立分支，不依赖任何其他 PR）。

### 2.2 触碰文件清单

- [x] **删除文件（12 项）**：
  - `apps/web/src/platform/pwa/headers.ts`（36 行）
  - `apps/web/src/platform/pwa/host.ts`（97 行）
  - `apps/web/src/platform/pwa/index.ts`（34 行）
  - `apps/web/src/platform/pwa/precache.ts`（149 行）
  - `apps/web/src/platform/pwa/register.ts`（398 行）
  - `apps/web/public/sw.js`（389 行）
  - `apps/web/public/manifest.webmanifest`
  - `apps/web/public/icons/fs01-icon-192.png`
  - `apps/web/public/icons/fs01-icon-512.png`（保留 `apps/web/public/icons/fs01-icon.svg` 作为窗口/页面矢量图标）
  - `apps/web/test/pwa-sw.test.ts`
  - `tools/verify-r5-pwa.mjs`（870 行）
  - `apps/desktop/src-tauri/icons/icon.icns`
- [x] **编辑文件（11 项 + 历史文档去链接）**：
  - `apps/web/src/main.tsx`：删除 `scheduleDeferredServiceWorkerRegistration` 导入与底部调用。
  - `apps/web/index.html`：删除 `<link rel="manifest" href="/manifest.webmanifest" />`、`<link rel="apple-touch-icon" ... />` 及 4 条 `mobile-web-app-*` / `apple-mobile-web-app-*` `<meta>` 标签。
  - `apps/web/vite.config.ts`：删除 `buildPrecacheManifest`、`injectPrecacheManifest`、`PUBLIC_SW_TEMPLATE`、`collectDistFiles`、`emitDeterministicServiceWorker`、`closeBundle` 钩子，以及 `createStaticAssetMiddleware` 中 `/sw.js` 与 `/manifest.webmanifest` 分支（本 PR 暂保留 `crossOriginIsolationHeaders`，待 `PR-4` 与 `SharedArrayBuffer` 一并移除）。
  - `apps/web/test/stage3-host-pwa-remediation.test.ts`：移除 `platform/pwa` 与 `public/sw.js` 测试块，完整保留全部 Tauri 桌面二进制扫参帧与 `desktop-smoke` 隔离测试。
  - `apps/web/test/workbench-contract.test.ts`：移除 `scheduleDeferredServiceWorkerRegistration` 导入及对应测试块。
  - [apps/desktop/src-tauri/tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json)：`bundle.targets` 由 `["deb", "nsis", "dmg"]` 收窄为 `["deb", "nsis"]`；从 `bundle.icon` 移除 `"icons/icon.icns"`；删除 `bundle.macOS` 配置块。
  - [.github/workflows/ci.yml](../../.github/workflows/ci.yml)：从 `desktop-matrix` 删除 `macos-latest`（`dmg`）矩阵项；更新 `toolchain` 作业标题与浏览器门禁步骤名。
  - `package.json`：删除 `ci:r5:pwa` 脚本；将 `ci:r5` 改为 `"npm run ci:r5:desktop"`；从 `ci:browser` 末尾移除 `&& npm run ci:r5:pwa`。
  - `tools/browser-runner.mjs`：从 `CI_BROWSER_SCRIPTS` 数组移除 `'ci:r5:pwa'`，保持与 `package.json` `ci:browser` 叶子脚本严格一致。
  - [tools/verify-r5-desktop.mjs](../../tools/verify-r5-desktop.mjs)：从 `formatNonLinuxPlatformNotice` 移除 `darwin` / `.dmg` 分支及 `npm run ci:r5:pwa` 提示。
  - [tools/verify-docs-and-versions.mjs](../../tools/verify-docs-and-versions.mjs)：从 `codeVersionChecks` 移除 `['apps/web/src/platform/pwa/precache.ts', ...]` 与 `['apps/web/vite.config.ts', "versionPrefix: 'v${version}'"]`。
  - 历史文档链接脱敏：将 `docs/plan/v0.10.1-remediation-plan.md`、[v0.12.1-remediation-plan.md](v0.12.1-remediation-plan.md)、`docs/review/v0.10.0-code-review-2026-12-07.md`、`docs/review/v0.11.0-code-review-2026-12-09.md`、`docs/review/v0.12.0-code-review-2026-12-10.md` 中指向 `sw.js`、`platform/pwa/*`、`verify-r5-pwa.mjs` 的 Markdown 链接改为纯反引号路径文本。

### 2.3 单一变更内容

- [x] 移除整套 Service Worker 预缓存生成、运行时延迟注册、Web App Manifest 与 macOS 桌面打包配置，使前端构建产物 `apps/web/dist` 仅服务于 Tauri `frontendDist` 与本地无头 Chrome 回归测试。

### 2.4 可观测结果

- [x] `pnpm --filter @fs01/web build` 产物 `apps/web/dist` 中不再生成 `sw.js`、`manifest.webmanifest`、`icons/fs01-icon-192.png`、`icons/fs01-icon-512.png`；浏览器控制台与 `navigator.serviceWorker.getRegistrations()` 始终为空数组 `[]`。

### 2.5 验证门禁（Unit / Live / Perf + Review Gate）

- [x] **Unit**：运行 `npm run ci:docs && pnpm -r typecheck && pnpm --filter @fs01/web test`，全部退出码为 `0`，且 `code-diff-zero-new-comments`、`active-docs-zero-broken-links`、`browser-runner-aligned-with-ci-browser` 全部 `PASS`。
- [x] **Live**：执行 `pnpm -r build && FS_REQUIRE_CHROME=1 npm run ci:r4:workbench`。无头 Chrome 真实加载 `apps/web/dist/index.html` 完成首轮求解与 3D 视口挂载；通过谓词：`report.ok === true`、`pageErrors.length === 0`、`networkErrors.length === 0`，且 `dist/sw.js` 与 `dist/manifest.webmanifest` 在磁盘上均不存在（`!existsSync(...)`）。
- [x] **Perf**：
  - 指标：`apps/web/dist` 静态产物总字节数与文件数（消除 Service Worker 注入与全文件二次 `SHA-256` 扫描）。
  - 探针：`pnpm --filter @fs01/web build && find apps/web/dist -type f | wc -l && du -sb apps/web/dist`。
  - 主干基线（`main @ b74e464` 实测）：`41` 个文件、`6,115,918 B`，构建尾阶段受 `emitDeterministicServiceWorker` 对全量产物读盘哈希约束。
  - 失败阈值：`apps/web/dist` 文件数 `> 37` 或总字节数 `>= 6,115,918 B`，或 `dist/` 下仍残留任何 `.webmanifest` / `sw.js` 文件即判失败。
- [x] **Operator Review Gate**：合入前由主理人确认 PWA 分发入口与 macOS `.dmg` 目标移除范围无误。

---

## 3. `PR-2`：建立无头浏览器原生 Rayon 二进制扫参桥接并清理重复 Tauri 命令

### 3.1 前置依赖

- [x] 基线分支：`main @ b74e464`（独立分支，与 `PR-1` 零文件交集，可与 `PR-1` 并行开发验证）。

### 3.2 触碰文件清单

- [x] **新增文件（1 项）**：
  - `tools/lib/dev-sweep-bridge.mjs`：在本地 Node 测试静态服务器上挂载 `/__fs01_dev_sweep/{start,cancel,release}` HTTP 二进制流路由，按需调用 `target/release/fs01-parity-cli` 原生扫参子命令流式转发 `0x01` 格点批次帧与 `0x02` 终态结果帧。
- [x] **编辑文件（13 项）**：
  - `crates/fs01-parity-cli/src/lib.rs` 与 `crates/fs01-parity-cli/src/sweep_parity.rs`：新增子命令 `run-sweep-frames`（从 stdin 读取 `SweepRequest` JSON，调用 `fs01_physics::sweep::run` 多核 Rayon 求解并向 stdout 输出与 Tauri `sweep_host.rs` 同构的长度前缀 `0x01` / `0x02` 二进制帧，支持 stdin 关闭或子进程 `SIGTERM` 即时触发 `CancellationToken` 协作取消）。
  - `apps/desktop/src-tauri/build.rs`、[apps/desktop/src-tauri/src/lib.rs](../../apps/desktop/src-tauri/src/lib.rs)、`apps/desktop/src-tauri/src/episode_host.rs`：删除重复 Tauri 命令 `fs01_evaluate_feasibility_and_slices`（运行 `cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml` 自动清理 `apps/desktop/src-tauri/permissions/autogenerated/fs01_evaluate_feasibility_and_slices.toml` 并更新 `default.toml`）。
  - `apps/web/src/platform/desktop/episode-host.ts` 与 `apps/web/src/platform/desktop/index.ts`：删除 `evaluateFeasibilityTauri` 导出。
  - [apps/web/src/app/composition/platform-ports.ts](../../apps/web/src/app/composition/platform-ports.ts) 与 `apps/web/src/runtime/episode-client.ts`：移除 `evaluateFeasibilityTauri` / `evaluateFeasibilityDesktop` 分支，使 `evaluateFeasibility` 统一收敛至进程内 WASM `evaluateFeasibilityWasm`。
  - `apps/web/src/platform/desktop/native-sweep.ts` 与 [apps/web/src/app/composition/workstation.ts](../../apps/web/src/app/composition/workstation.ts)：新增基于 `fetch` ReadableStream 的 `HttpDevNativeSweepRunner`（复用同一套 `decodeSweepCellBatchFrame` 与 `decodeSweepFinalResultFrame` 二进制解码函数），仅当测试宿主显式注入 `window.__FS01_DEV_SWEEP_ENDPOINT__` 时启用 `capabilities.nativeSweep = true`，保持 `isTauriDesktop() === false` 不污染 Episode 与文件弹窗路径。
  - [tools/verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs) 与 `tools/capture-docs-nextgen.mjs`：接入 `dev-sweep-bridge.mjs` 并在 CDP `initScript` 注入 `__FS01_DEV_SWEEP_ENDPOINT__`，使无头 Chrome 扫参直接走原生 Rayon 二进制流。
  - `apps/web/test/desktop-bridge.test.ts` 与 `apps/web/test/stage3-runtime-remediation.test.ts`：移除已删命令 `fs01_evaluate_feasibility_and_slices` 的旧桩断言，新增 `HttpDevNativeSweepRunner` 二进制流解码与中途取消单测。

### 3.3 单一变更内容

- [x] 数据流契约：无头浏览器扫参桥接严格复用桌面端现有二进制线级格式（`0x01` 帧头 `16 B + N × (8 + 8M) B`、`0x02` 终态帧头 `32 B + UTF-8 JSON meta + 8B 对齐指标列与状态表`），不发明第二套 JSON 扫参传输格式；同时将可行域评估彻底单源化到同步 WASM 微核，清零 Tauri 侧重复命令。

### 3.4 可观测结果

- [x] `apps/desktop/src-tauri/build.rs` 生产 `APP_COMMANDS` 由 16 项降为 15 项（`stage3-architecture-locks.test.ts` `Lock 6` 全绿）；[verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs) 在无头 Chrome 中不再启动任何扫参 Web Worker，直接由原生 Rust Rayon 完成 `32 × 32` `benchmark6s` 热力图绘制与中途取消。

### 3.5 验证门禁（Unit / Live / Perf）

- [x] **Unit**：运行 `cargo test -p fs01-parity-cli --locked && cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked && pnpm --filter @fs01/web test -- test/desktop-bridge.test.ts test/stage3-architecture-locks.test.ts test/stage3-runtime-remediation.test.ts`，全部通过且 `Lock 6` 零死 IPC 命令报错。
- [x] **Live**：构建 `cargo build --release --locked -p fs01-parity-cli && pnpm -r build`，运行 `FS_REQUIRE_CHROME=1 npm run ci:r4:sweep`。具体场景与通过谓词：在无头 Chrome 中点击 `#wsHeatmapBtn` 进入热力图室，先触发 `32 × 32` `benchmark6s` 扫参并在 `completedCells > 0` 时点击 `#btnSweepCancel` 断言 `status === 'cancelled' && completed < 1024`，再完整跑完 `32 × 32` `benchmark6s` 12 指标扫参并双击应用格点至台架；要求 `report.ok === true`、`completedCells === 1024`、`nonBgPixels > 500`、`longTasks.length === 0`。
- [x] **Perf**：
  - 指标：`32 × 32`（`1,024` 格，`500 Hz`，12 指标）端到端扫参耗时（无头 Chrome `verify-r4-sweep.mjs` `report.sweep32x32.totalSweepMs`）与后台原生 Rayon 基准耗时。
  - 探针：`FS_REQUIRE_CHROME=1 npm run ci:r4:sweep` 读取 `target/.tmp-review/r4-sweep-report.json` 的 `sweep32x32.totalSweepMs` 与 `sweep32x32.longTaskCount`。
  - 主干基线（`main @ b74e464` 12 核主机 5 轮实测）：单线程 WASM `benchmark6s` 折合 `1,024` 格约 `46,702.6 ms`（单格中位 `45.608 ms`，范围 `45.332..45.814 ms`，受单核 V8 WASM 标量/SIMD 积分限制）；原生 `fs01-parity-cli benchmark-sweep` 8 线程 Rayon 中位 `454.56 ms`（范围 `450.27..559.68 ms`，受多核 CPU 计算吞吐限制）。
  - 失败阈值：无头 Chrome `32 × 32` `benchmark6s` `totalSweepMs > 8,000 ms` 或主线程 `longTaskCount > 0` 即判失败。

---

## 4. `PR-3`：裁剪 `fs01-wasm` 扫参导出并移除前端 `SweepWorkerPool`

### 4.1 前置依赖

- [x] 必须等待 **`PR-2`** 合入（确保无头 Chrome 扫参门禁与文档截图工具已切换至原生扫参桥接）。

### 4.2 触碰文件清单

- [x] **删除文件（7 项）**：
  - `crates/fs01-wasm/src/sweep.rs`（419 行）
  - `apps/web/src/runtime/sweep-worker-pool.ts`（618 行）
  - `apps/web/src/runtime/wasm/sweep-pool-adapter.ts`（160 行）
  - `apps/web/src/app/composition/sweep-runtime.ts`（136 行）
  - `apps/web/test/SweepWorkerPool.test.ts`
  - `apps/web/test/wasm-sweep-pool-adapter.test.ts`
  - `apps/web/test/wasm-sweep-cancellation.test.ts`
- [x] **编辑文件（11 项）**：
  - `crates/fs01-wasm/src/lib.rs`：移除 `mod sweep;`。
  - [crates/fs01-wasm/src/bindings.rs](../../crates/fs01-wasm/src/bindings.rs)：删除 `use crate::sweep;` 及 `wasm_run_sweep`、`wasm_sweep_template`、`wasm_prepare_sweep_grid`、`wasm_run_sweep_cell_into`、`wasm_dispose_sweep_grid`、`wasm_cancel_sweep` 共 6 个 `#[wasm_bindgen]` 函数，保留其余 11 个导出。
  - [crates/fs01-wasm/verify-exports.mjs](../../crates/fs01-wasm/verify-exports.mjs)：将 `'run_sweep'`、`'sweep_template'`、`'prepare_sweep_grid'`、`'run_sweep_cell_into'`、`'dispose_sweep_grid'`、`'cancel_sweep'` 从 `required` 移入 `forbidden`，使 `required` 严格锁定为 11 项导出。
  - `crates/fs01-wasm/smoke-node.cjs`：删除 `L201–L242` 的扫参调用断言，保留可行域、输入哈希、稳态/动态多轨 Episode、`FS01RPL6` 回放、30 项自检、预设对比与 L3 黄金 `FS02` 逐字节 `SHA-256` 对拍。
  - `crates/fs01-wasm/README.md`：更新导出清单为 11 项精简微核导出，说明扫参已全量收归原生 Rust Rayon。
  - `crates/fs01-wasm/pkg/*`：由 `npm run ci:wasm` 重新生成精简版 `fs01_wasm_bg.wasm` 与绑定文件。
  - [apps/web/src/domain/sweep/controller.ts](../../apps/web/src/domain/sweep/controller.ts)：删除 `SweepPoolRunner`、`SweepPoolFactory`、`poolFactory`、`workerCount`、`adaptiveWorkerCount` 及 `'pool'` 分支，仅保留 `NativeSweepRunner` 单一执行路径。
  - [apps/web/src/app/composition/workstation.ts](../../apps/web/src/app/composition/workstation.ts)：删除 `SweepPoolClient`、`createDefaultSweepPoolFactory` 导入及 `WorkstationSweepOptions` 中的 Worker 池字段。
  - `apps/web/src/runtime/wasm/adapter.ts`、`apps/web/src/runtime/wasm/fs01-wasm-bg.d.ts`、`apps/web/src/index.ts`：移除 `SweepWorkerPool`、`WasmSweepWorkerAdapter` 及 6 个已删 WASM 扫参绑定签名（注：若 `apps/web/test/browser/wasm-browser.ts` 引用了 `SweepWorkerPool`，同步移除该文件中的扫参池测试段，完整无 Worker 重铸在 `PR-4` 完成）。

### 4.3 单一变更内容

- [x] 将 `fs01-wasm` 导出面由 17 项收敛为 11 项（彻底剥离 WASM 端扫参网格状态机），并将前端 `SweepController` 从“原生 / Worker 池双轨分叉”收敛为纯 `NativeSweepRunner` 单轨状态机。

### 4.4 可观测结果

- [x] `npm run ci:wasm` 输出 `WASM raw/bound 导出核验通过`（11 项导出，且 6 项扫参导出若回潮会触发 `WASM 残留历史导出` 报错阻断构建），生成体积更小的 `crates/fs01-wasm/pkg/fs01_wasm_bg.wasm`。

### 4.5 验证门禁（Unit / Live / Perf）

- [x] **Unit**：运行 `npm run ci:wasm && npm run ci:docs && pnpm -r typecheck && pnpm --filter @fs01/web test`，全部通过，且 `crates/fs01-wasm/smoke-node.cjs` 中全部 L3 黄金 `FS02` 与 `FS01RPL6` `SHA-256` 校验 100% 吻合。
- [x] **Live**：运行 `pnpm -r build && FS_REQUIRE_CHROME=1 npm run ci:r3:browser && FS_REQUIRE_CHROME=1 npm run ci:r4:sweep && npm run sketches:bake -- --check`（若 `sketches:bake` 无 `--check` 则运行 `node tools/bake-sketch-plates/bake.mjs --dry-run` 或验证 `verify-ui-harness.mjs`：`FS_REQUIRE_CHROME=1 npm run ci:ui:harness`）。通过谓词：R3 渲染门禁、R4 原生桥接扫参门禁与 UI 真浏览器组件门禁全部 `ok === true`，证明精简后的 11 导出 WASM 对现有无头 Chrome 工具零破坏。
- [x] **Perf**：
  - 指标：`crates/fs01-wasm/pkg/fs01_wasm_bg.wasm` 原始字节数（`rawBytes`）、`gzip -9` 压缩字节数（`gzipBytes`）及同步 `compute_input_hash` / `evaluate_feasibility_and_slices` 延迟。
  - 探针：`npm run ci:wasm` 输出的 `WASM_SIZE` JSON 行，以及在 Node 24 下连续 7 轮调用 `evaluate_feasibility_and_slices`（4 截面）与 `compute_input_hash`。
  - 主干基线（`main @ b74e464` 实测）：`rawBytes = 486,683 B`、`gzipBytes = 220,861 B`（硬上限 `524,288 B`）；7 轮 `compute_input_hash` 中位 `0.059 ms`（范围 `0.044..0.140 ms`），7 轮 4 截面 `evaluate_feasibility_and_slices` 中位 `57.559 ms`（范围 `56.472..59.295 ms`），均受单核 `json_lite` + 静态装配求解 CPU 限制。
  - 失败阈值：`rawBytes >= 486,683 B` 或 `gzipBytes >= 220,861 B`（裁剪 6 项导出后体积未降反升），或 `compute_input_hash` 中位 `> 0.20 ms`、4 截面可行域评估中位 `> 70.0 ms` 即判失败。

---

## 5. `PR-4`：彻底移除 Web Worker RPC、`SharedArrayBuffer` 三重缓冲与跨源隔离协议层

### 5.1 前置依赖

- [x] 必须等待 **`PR-1`** 与 **`PR-3`** 均已合入。

### 5.2 触碰文件清单

- [x] **删除文件（10 项）**：
  - `apps/web/src/runtime/workers/physics.worker.ts`（92 行）
  - `apps/web/src/runtime/worker-client.ts`（97 行）
  - `apps/web/src/runtime/worker-runtime.ts`（571 行）
  - `packages/protocol/src/worker-client.ts`（812 行）
  - `packages/protocol/src/worker-lifecycle.ts`（144 行）
  - `packages/protocol/src/shared.ts`（287 行）
  - `packages/protocol/test/worker-client.test.ts`
  - `packages/protocol/test/shared.test.ts`
  - `apps/web/test/worker-runtime.test.ts`
  - `apps/web/test/wp5-host-pwa.test.ts`
- [x] **编辑文件（22 项 + 历史文档去链接）**：
  - [contracts.v5-nextgen.md](contracts.v5-nextgen.md) 与 `packages/protocol/test/contract-drift.test.ts`：在契约文档中标记 §6 `SharedArrayBuffer` 三重缓冲与 §17.7 `WorkerRequestType` / `WorkerResponseType` / `PhysicsBackend` Worker RPC 退役，同步更新 `packages/protocol/src/{backend.ts,frame-view.ts,messages.ts,validation.ts,index.ts}` 与 `packages/protocol/test/stage3-protocol-remediation.test.ts`（保持 §4、§5、§9、§15、§16、§17.2–17.6 的 `174 + 84` 二进制帧、`FS02`、`FS01RPL6`、`PhysicsInputV1` AST 冻结锁 100% 原样保留）。
  - [apps/web/src/app/composition/platform-ports.ts](../../apps/web/src/app/composition/platform-ports.ts)：删除 `useWorker`、`EpisodeWorkerClient`、`managedWorkerClient` 分支；`EpisodeSolverHost.backendKind` 收敛为 `'tauri' | 'wasm' | 'custom'`。
  - `apps/web/src/runtime/episode-client.ts`：删除 `createBrowserWorkerEndpoint`、`createEpisodeWorkerClient`、`disposeSharedEpisodeWorker` 及全部 `'worker'` 分支，仅保留 Tauri IPC 与直接 WASM 调用函数。
  - `apps/web/src/runtime/preset-compare.ts`：删除 `createPresetCompareWorkerClient`、`runPresetComparisonWorker`、`disposePresetCompareWorker` 及全部 `'worker'` 分支，仅保留 `runPresetComparisonDesktop` / `cancelPresetComparisonDesktop` 与 `runPresetComparisonWasm`。
  - `apps/web/src/runtime/wasm/adapter.ts` 与 `apps/web/src/index.ts`：删除 `PhysicsWorkerAdapter` / `createWasmPhysicsAdapter` 的 Worker 消息分发层，收敛为约 200 行的纯粹 `WasmBindings` 编译实例化与错误映射模块。
  - `apps/web/src/app/composition/workstation-debug-bridges.ts`、[apps/web/src/app/composition/workstation.ts](../../apps/web/src/app/composition/workstation.ts)、`apps/web/src/domain/workstation/types.ts`、`apps/web/src/platform/desktop/smoke-driver.ts`：移除 `SharedArrayBuffer` / `crossOriginIsolated` 的 `'shared' | 'transferable'` 探测，将调试遥测运行模式字段简化为确定性宿主标识（`'tauri-hybrid'` 或 `'direct-wasm'`）。
  - `apps/web/vite.config.ts` 与 `tools/lib/static-server.mjs`：移除 `crossOriginIsolationHeaders`（`COOP` / `COEP` / `CORP`）与 `worker: { format: 'es' }`；在 `static-server.mjs` 将 `crossOriginIsolation` 默认值改为 `false`（**注意**：严禁删除 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) CSP 中的 `worker-src 'self' blob:; child-src 'self' blob:`，以保护 Three.js `KTX2Loader` 的 `basis_transcoder` Blob Worker）。
  - `apps/web/test/browser/wasm-browser.ts` 与 `tools/test-wasm-browser.mjs`：重铸为“零 Worker / 零 COOP-COEP 直接 WASM 浏览器门禁”，在真实无头 Chrome 中直接实例化 11 导出 `fs01_wasm_bg.wasm`，校验可行域、分片求解、回放编解码、30 项自检、预设对比、L3 黄金 `FS02` 逐字节 `SHA-256` 全等及多轮调用堆内存稳定性。
  - `tools/verify-r4-workbench.mjs`、`tools/verify-r4-oscilloscope.mjs`、[tools/verify-r4-sweep.mjs](../../tools/verify-r4-sweep.mjs)：将原 `crossOriginIsolated && transport === 'shared'` 检查更新为零 `canvas2d` 降级与直接运行时就绪检查。
  - 迁移前端单测至直接 `WasmBindings` / `EpisodeSolverHost`：`apps/web/test/{episode-runtime.test.ts,episode-workstation-m4.test.ts,r4-runtime-v53.test.ts,runtime-lifecycle-remediation.test.ts,stage3-runtime-remediation.test.ts,wasm-adapter.test.ts,wasm-adapter-revisions.test.ts}`；同步更新 `apps/web/test/stage3-architecture-locks.test.ts` `Lock 6`（移除已删 `workerClientPaths` 生命周期扫描，保留全部 Tauri IPC 死命令锁与 `HostTaskRegistry` 取消锁）及 [docs/ci.md](../ci.md) + 历史文档中的已删 Worker 文件链接。

### 5.3 单一变更内容

- [x] 一次性删除前端与 `@fs01/protocol` 中全部自定义物理 Web Worker RPC、`SharedArrayBuffer` 环形共享帧协议与 COOP/COEP 跨源隔离头依赖，避免保留任何死兼容包装层。

### 5.4 可观测结果

- [x] `pnpm --filter @fs01/web build` 产物 `apps/web/dist/assets/` 中不再生成任何 `physics.worker-*.js` 独立 Worker chunk；页面在无 `COOP` / `COEP` 响应头（`window.crossOriginIsolated === false`）的标准 WebView / 浏览器环境下零警告启动并跑通全部 3D 渲染、示波器、扫参与回放功能。

### 5.5 验证门禁（Unit / Live / Perf）

- [x] **Unit**：运行 `npm run ci:docs && npm run ci:r3:unit`，全部 `@fs01/protocol`、`@fs01/oscilloscope`、`@fs01/renderer`、`@fs01/web` 类型检查、Vitest 单测（含 16 个物理联动测试）与生产打包 100% 通过，且 `ls apps/web/dist/assets/*worker*` 无匹配文件。
- [x] **Live**：运行 `FS_REQUIRE_CHROME=1 npm run ci:browser`（依次执行重铸后的 `ci:wasm:browser`、`ci:r3:browser`、`ci:r4:workbench`、`ci:r4:oscilloscope`、`ci:r4:sweep`、`ci:ui:harness`）。通过谓词：6 大真实 Chrome CDP 门禁全部 `ok === true`，`window.crossOriginIsolated === false` 下 KTX2 贴图加载、L3 `FS02` `SHA-256` 逐字节校验、示波多轨对比与热力图扫参全部零错误通过。
- [x] **Perf**：
  - 指标：桌面端/无头工作台冷启动 `shellReadyMedianMs`、`appReadyMs`（`tools/verify-r4-workbench.mjs` `report.coldBoot`）与 `apps/web/dist/assets/*.js` JS 总打包体积。
  - 探针：`FS_REQUIRE_CHROME=1 npm run ci:r4:workbench` 读取 `target/.tmp-review/r4-workbench-report.json` 中 `coldBoot.shellReadyMedianMs`、`coldBoot.shellReadyP95Ms`、`coldBoot.appReadyMs` 与 `warmReload.shellReadyMs`。
  - 主干基线与门禁约束（`verify-r5-desktop.mjs` / `verify-r4-workbench.mjs` 既有硬门禁）：桌面端冷启动 `SHELL_READY_P95_LIMIT_MS <= 450 ms`、`APP_READY_P95_LIMIT_MS <= 950 ms`，且 `Lock 8` 强制要求 `warmBoot.shellReadyMs < warmShellBudgetMs`（受 JS 解析、WebGPU/WebGL2 初始化与首帧同步 WASM 可行域编译限制）。
  - 失败阈值：`verify-r4-workbench.mjs` 冷启动或热重载任一延迟预算红线失败，或 `wasm-browser-report.json` 中 `workerObjects > 0`（任何业务 `Worker` 实例被创建）即判失败。

---

## 6. `PR-5`：永久防回潮架构锁、核心文档同步与双端全量终验（Review-Gated）

### 6.1 前置依赖

- [x] 必须等待 **`PR-4`** 合入。

### 6.2 触碰文件清单

- [x] **编辑文件（6 项 + 官方截图按需刷新）**：
  - `apps/web/test/stage3-architecture-locks.test.ts`：新增 **`Lock 9`（单宿主双核边界防回潮锁）**：
    1. 扫描 `apps/web/src/**`、`packages/protocol/src/**`、`packages/oscilloscope/src/**`，断言零 `new Worker(`、零 `SharedArrayBuffer`、零 `navigator.serviceWorker` 调用（显式豁免 [packages/renderer/src/assets.ts](../../packages/renderer/src/assets.ts) 内 Three.js `KTX2Loader` 贴图转码器）；
    2. 断言 `apps/web/public/sw.js`、`apps/web/public/manifest.webmanifest`、`apps/web/src/platform/pwa`、`crates/fs01-wasm/src/sweep.rs` 不存在；
    3. 断言 [crates/fs01-wasm/verify-exports.mjs](../../crates/fs01-wasm/verify-exports.mjs) 的 `required` 严格等于 11 项微核/离线测试导出，且 6 项扫参导出全部位于 `forbidden`；
    4. 断言 [tauri.conf.json](../../apps/desktop/src-tauri/tauri.conf.json) `bundle.targets` 严格等于 `["deb", "nsis"]` 且 `security.csp` 仍包含 `worker-src 'self' blob:`（防止未来误删导致 KTX2 贴图转码黑屏）。
  - [DESIGN.md](../../DESIGN.md)：更新运行时架构章节，将旧版“Web/PWA + 4-Worker SAB + Tauri 双宿主”描述更新为“Windows/Linux Tauri 桌面宿主 + 原生 Rayon 重算 + 11 导出精简 WASM 同步微核/离线测试底座”。
  - [README.md](../../README.md)、`docs/README.md`、[docs/ci.md](../ci.md)：同步更新交付平台说明（Windows NSIS 安装包 + Linux 自动化桌面冒烟门禁）、脚本矩阵（移除 `ci:r5:pwa`）与 `Lock 9` 门禁映射表。
  - `docs/assets/*.png`（仅当 UI 顶栏或状态徽标存在可见像素差异时运行 `npm run docs:capture` 刷新 13 张官方截图）。

### 6.3 单一变更内容

- [x] 将“保留 11 导出精简 WASM、禁止业务 Web Worker / PWA / SAB 回潮、保护 KTX2 CSP”编码为自动化静态架构锁（不创建任何 `AGENTS.md` 或 `always_on` 规则），同步更新顶层设计文档并执行全周期唯一一次全量门禁与桌面安装包验收。

### 6.4 可观测结果

- [x] `Lock 9` 对历史反例（注入 `new Worker(...)`、`navigator.serviceWorker`、`wasm_run_sweep` 或删去 `worker-src 'self' blob:`）均能精确报错拦截；全仓文档链接、版本号、零注释锁、Rust/Wolfram 真值对拍、6 项 Chrome 门禁、Linux `xvfb-run` 10 轮桌面 TTI 冒烟与 Windows `.exe` 交叉检查一次全绿。

### 6.5 验证门禁（Unit / Live / Perf + Review Gate）

- [x] **Unit**：运行 `pnpm --filter @fs01/web test -- test/stage3-architecture-locks.test.ts && npm run ci:docs && npm run ci:rust && npm run ci:parity`，验证 `Lock 1..9`、L1 Wolfram 真值、L2 一致性、L3 黄金快照与原生扫参校验全部通过。
- **Live**：
  - [x] 在 Linux/WSL2 本机运行全周期唯一一次全量 `npm run ci`（涵盖 `ci:docs`、`ci:rust`、`ci:parity`、`ci:wasm`、`ci:r2`、`ci:r3:unit`、`ci:browser` 及 `ci:r5:desktop` 的生产无后门 `.deb` 符号核验 + `desktop-smoke` `xvfb-run` 10 轮真实 Tauri 桌面冷启与 E2E 交互）；
  - [ ] [外部延期：Windows 物理真机人工交互验收，云端 CI 已由 `windows-latest` `desktop-smoke` 自动化覆盖] 执行 Windows 交叉编译或 GitHub Actions `desktop-matrix (windows-latest / nsis)` 构建 `fs01-desktop` Windows 安装包，验证 `node tools/verify-desktop-bundle.mjs --platform windows --bundle-dir nsis --ext -setup.exe` 通过且 Windows 真机冷启动首屏像素非纯 `#111214`、WebView2 进程杀除后 ~1.7 秒内自动恢复。
- [x] **Perf**：
  - 指标：Linux `.deb` 与 Windows `-setup.exe` 单架构安装包体积（`R5-G02`），以及真实 Tauri 桌面进程 10 轮冷启动 `spawnToShellReadyMs` / `spawnToAppReadyMs` 的 `p95` 耗时（`tools/verify-r5-desktop.mjs` 输出 `target/.tmp-review/r5-desktop-verify-report.json`）。
  - 探针：`npm run ci:r5:desktop`（10 轮冷启统计）与 `node tools/verify-desktop-bundle.mjs`。
  - 主干基线与门禁红线：`DEB_SIZE_LIMIT_BYTES <= 80,000,000 B`（80 MB），生产二进制 `fs01_finish_smoke` / `FS01_TEST_ALLOW_DIRECT_IO` 符号出现次数为 `0`；硬件 GPU 宿主下 10 轮冷启 `spawnToShellReadyMs p95 <= 450 ms`、`spawnToAppReadyMs p95 <= 950 ms`。
  - 失败阈值：任一安装包 `> 80,000,000 B`、生产包残留测试后门符号、或 10 轮冷启动 `p95` 超出阈值即判失败。
- [ ] [外部延期：待 Windows 物理真机人工交互复核后由主理人终审签发] **Operator Review Gate**：主理人审阅最终架构文档、双端安装包体积与 Windows 真机启动恢复表现后，签发合入。
