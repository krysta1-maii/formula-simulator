# FS-01 CI 流水线、本地门禁与发版校验手册

本文档集中说明 Formula Simulator（FS-01）的 GitHub Actions 工作流、本地 `npm run ci:*` 门禁脚本分层、缓存与并发策略、跨平台桌面验证边界以及发版版本同步守卫。

---

## 1. GitHub Actions 工作流拓扑（`.github/workflows/ci.yml`）

工作流由 `push`、`pull_request` 与手动 `workflow_dispatch` 触发，并配置分组并发控制：非 `main` 分支（如 PR 与特性分支）新推送会自动取消同分支未完成的旧运行，而 `main` 分支保留完整串行检查不中断。

共享环境搭建已沉淀为两个零注释本地复合动作：

- [`.github/actions/setup-node-pnpm/action.yml`](../.github/actions/setup-node-pnpm/action.yml)：从 `.nvmrc`（或显式入参，例如跨主版本对拍时的 `22.22.1`）安装 Node.js，读取根 `package.json#packageManager` 安装对应 `pnpm`，并按 `pnpm-lock.yaml` 哈希缓存 pnpm store 后执行 `pnpm install --frozen-lockfile`。
- [`.github/actions/setup-rust-tools/action.yml`](../.github/actions/setup-rust-tools/action.yml)：安装 Rust stable、`clippy`、`wasm32-unknown-unknown`，通过锁定 SHA 的 `Swatinem/rust-cache`（`v2.9.3`）智能缓存 Cargo registry、git 与依赖编译产物（`toolchain` 与 `desktop-matrix` 均覆盖根 `.` 与 `apps/desktop/src-tauri` 双 workspace），并将 `wasm-bindgen-cli`（`0.2.130`）与 `tauri-cli`（`2.13.0`）缓存安装到 `${{ runner.temp }}/fs01-rust-tools` 避免与 `target/` 重复打包。

### 并行 Job 职责矩阵（4 组定义 / 5 路并行运行）

| Job ID | 运行环境 | 超时 | 覆盖门禁与职责 |
| :--- | :--- | :---: | :--- |
| `docs-hygiene` | `ubuntu-24.04` | 10 min | 轻量极速守卫（无需 Rust / Chrome，`fetch-depth: 0`）：执行 `npm run ci:docs`（[`tools/verify-docs-and-versions.mjs`](../tools/verify-docs-and-versions.mjs)），校验根 `package.json` 单一版本源同步（含 `golden/canonical-v1/manifest.json#blessedVersion` 同 `major.minor` 且 `blessed <= current` 补丁兼容校验与前端零硬编码版本字面量）、`manifest.v1.json` 17 项受控资产（14 张 `.ktx2`）文档对齐、已交付计划文档零裸漏未勾选 `[ ]`、现行文档零断链、零本机绝对路径 URI 泄漏、工作流零停服 Node 20 GitHub Actions SHA（`ci-workflow-zero-retired-action-shas`）与同环境零重复测试套件，以及自 `fc15f72` 基线起全语种代码/脚本/样式/TOML/JS `${...}` 模板增量零新增注释。 |
| `toolchain` | `ubuntu-24.04` | 60 min | 核心全栈门禁（Node `.nvmrc` `24.22.1`，先安装 Linux Tauri 系统依赖与无头 Vulkan SwiftShader 所需 `libvulkan1`、`mesa-vulkan-drivers`，再按洁净检出依赖顺序执行）：<br>1. `npm run ci:wasm`（`wasm-release` + 显式生产职责白名单精简导出静态核验（含 `evaluate_plant_feasibility` 与 `evaluate_excitation_preview`）与 29 项禁止清单（含 6 项扫参导出与 `run_preset_comparison`）+ `wasm-opt -Oz` + `--remap-path-prefix` 零宿主机路径泄漏 + `smoke-node.cjs` Node WASM ↔ Native 12/12 `FS02` 与 `FS01RPL6` `SHA-256` 逐字节全等冒烟 + `512 KiB` 守卫，Rust `1.100.1` 实测 `444,703 B` raw / `203,024 B` gzip）；<br>2. `npm run ci:r3:unit`（全工作区含 `tools/bake-sketch-plates` `typecheck` + 前端四包 Vitest 单测（去重已由 `ci:r2` 覆盖的 `@fs01/asset-pipeline` 单测）+ 默认无夹具生产构建，使 `apps/web/dist` 先于 Rust 桌面编译就位）；<br>3. `npm run ci:rust`（Rust workspace 与 Linux 桌面端 `apps/desktop/src-tauri` 默认及 `--features desktop-smoke` 双特性 `clippy -D warnings` + 全部单元测试，含 Rust `1.100.1` lint 兼容）；<br>4. `npm run ci:parity`（新三层物理校准基线与扫掠：`verify-l1-truth` 20 项 Wolfram 50 位几何/雅可比与 35 位拉格朗日轨/瞬时与离散能量功率账本/六杆 Plücker 虚功对偶/12 mm 限位块介入/镜像对称核验 + `verify-l2-consistency` 33 项渐近理论自洽与三维几何/调校因果单调性矩阵 + `verify-l3-canonical` `golden/canonical-v1` 15 项规范场景（12 组 `FS02` + `FS01RPL6` 往返 + 可行域 + `16×16` 扫掠，`blessed_version = 0.13.0`）`SHA-256` 逐字节锁与 27 项协议/畸形包负例核验 + `verify-sweep`）；<br>5. 稳定版 Chrome：先执行 `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` 放行 `ubuntu-24.04` 无特权用户命名空间，再在 `FS_REQUIRE_CHROME=1`、`VITE_FS01_HARNESS=1` 下执行 `npm run ci:browser` 全部 6 项门禁（`ci:wasm:browser`、`ci:r3:browser`、`ci:r4:workbench`、`ci:r4:oscilloscope`、`ci:r4:sweep`、`ci:ui:harness`；R4 在 4-vCPU CI Runner 上对非零交互长任务时长上限自动应用 `ciCpuScale = 1.8`，零长任务硬断言保持 `0` 容忍，[`tools/lib/chrome.mjs`](../tools/lib/chrome.mjs) 在 `DevToolsActivePort` 失败时保留 `stderrTail`）。 |
| `r2-node-determinism` | `ubuntu-24.04` | 15 min | 跨 Node 主版本离线资产确定性门禁：先在 `Node 22.22.1`（关闭 `engine-strict` 以专测跨主版本一致性）下运行完整 `npm run ci:r2`（含 `typecheck`、68 项单测、`verify` 与 `verify:deterministic`），再切换至 `.nvmrc` `Node 24.22.1` 运行 `npm run ci:r2:verify`（含主 Node 24 矩阵 `@fs01/asset-pipeline` 单测）；`reproduce.mjs` 硬阻断校验双独立进程产物及仓库已提交基线全部 `17/17` 受控资产（14 张 `.ktx2` + `.glb` + `studio-env.bin` + `manifest.v1.json`）的 `SHA-256` 逐字节全等（无 `reportOnly` 降级，免去重复跑两遍纹理烘焙单测）。 |
| `desktop-matrix` | `ubuntu-24.04` / `windows-latest` | 45 min | 双端（Linux / Windows）Tauri v2 单架构桌面端构建与验证矩阵：<br>1. 构建显式生产职责白名单精简 WASM（含 `evaluate_plant_feasibility` 与 `evaluate_excitation_preview`）与默认无夹具桌面专用前端生产包（`VITE_FS01_TAURI_BUILD=1 pnpm -r build`，`HARNESS_ENABLED === false` 物理摇树剥离 `__FS01_*` 调试全局对象与 `HttpDevNativeSweepRunner`）；<br>2. Windows 节点独立运行 `apps/desktop/src-tauri` 默认生产构建及 `--features desktop-smoke` 的 `cargo clippy --all-targets --locked -- -D warnings` 与 `cargo test --locked`（含 Tauri Native ↔ `golden/canonical-v1` 12/12 `FS02` 与 `FS01RPL6` `SHA-256` 逐字节全等校验、`webview_recovery.rs` 生命周期竞态单测及无后门生产隔离验证；Linux 节点已由 `toolchain` 的 `npm run ci:rust` 覆盖，不重复运行）；<br>3. 构建各平台默认无后门单架构原生安装包（`.deb` / NSIS `-setup.exe`）；<br>4. 执行 [`tools/verify-desktop-bundle.mjs`](../tools/verify-desktop-bundle.mjs) 校验禁止 `.AppImage`/Universal 包、按 `package.json#version` 精确匹配安装包文件名且体积 `<= 80,000,000 B`，并跨平台扫描原生生产二进制（Linux `fs01-desktop` / Windows `fs01-desktop.exe` UTF-8 & UTF-16LE）硬断言 `fs01_finish_smoke` 与 `FS01_TEST_ALLOW_DIRECT_IO` 命中数为 `0`；<br>5. Linux 执行 `tools/verify-r5-desktop.mjs --skip-web-build --skip-rust-tests --deb <deb> --runs 10` 完成生产 `dist` 零 `__FS01_WORKSTATION__` / `__FS01_DEV_SWEEP_ENDPOINT__` / `HttpDevNativeSweepRunner` 校验、`.deb` 零 `fs01_finish_smoke` 符号核验及 `xvfb-run` 10 轮冷启与真宿主 WebKitGTK E2E；Windows 执行 `--windows-smoke --skip-web-build --skip-rust-tests --runs 1`（适配相对 `frontendDist` 与高权限 WebView2 参数）完成真实 WebView2 `desktop-smoke` 单轮进程端到端实跑。 |

> 跨 Job 去重与跨平台一致性分工：R2 跨主版本确定性由 `r2-node-determinism` 独立覆盖；Linux 端桌面 Rust 双特性 Clippy/单测由 `toolchain` 的 `npm run ci:rust` 统一覆盖（`desktop-matrix` Linux 节点经 `--skip-rust-tests` 跳过重复单测，专注打包与 10 轮 `xvfb-run` 真宿主 E2E），Windows 端桌面 Rust 双特性 Clippy/单测与真实 WebView2 `desktop-smoke` 由 `desktop-matrix` Windows 节点独立覆盖；仓库根零注释 [`.gitattributes`](../.gitattributes) 强制全仓文本 LF 检出并将二进制产物标记为 `binary`，消除 Windows Runner CRLF 转换风险。`v0.13.1` 远端全绿基准运行为 Run [`48761262325`](https://github.com/krysta1-maii/formula-simulator/actions/runs/48761262325)（`main @ ea854ab`，5/5 Job 全绿、0 告警、0 Node 20 弃用提示：`docs-hygiene` `16s`、`r2-node-determinism` `10m56s`、`toolchain` `25m50s`、`desktop-matrix (linux/deb)` `6m54s`、`desktop-matrix (windows/nsis)` `10m0s`）。

---

## 2. 本地根脚本分层（`package.json`）

| 脚本命令 | 执行内容 | 适用场景 |
| :--- | :--- | :--- |
| `npm run ci:docs` | `node tools/verify-docs-and-versions.mjs` | 修改文档、版本号、CI 或工具脚本后秒级校验 |
| `npm run ci:rust` | 根 workspace 与 `apps/desktop/src-tauri`（默认 + `--features desktop-smoke` 双特性）`cargo clippy --all-targets --locked -- -D warnings` 及 `cargo test --locked` | 修改 `crates/*` 或桌面端源码后一次性校验全量编译警告与单元测试 |
| `npm run ci:parity` | `fs01-parity-cli` 串行执行 `verify-l1-truth && verify-l2-consistency && verify-l3-canonical && verify-sweep` | 新三层物理校准基线：L1（20 项 Wolfram 离线真值卷与分析力学守恒律）+ L2（33 项渐近自洽与三维几何/调校因果单调性矩阵）+ L3（`golden/canonical-v1` 12 组 `FS02` + `FS01RPL6` + 可行域 + `16×16` 扫掠 `SHA-256` 逐字节锁与 27 项协议/畸形包负例核验）+ 扫掠确定性（重签需 `bless-l3-canonical`，强制前置 L1+L2 全绿） |
| `npm run ci:wasm` | `bash crates/fs01-wasm/build.sh build` | 构建精简 WASM、核验显式生产职责白名单微核导出（含 `evaluate_plant_feasibility` 与 `evaluate_excitation_preview`）与 29 项禁止清单（含 6 项扫参导出与 `run_preset_comparison`）、零 `/home/` 宿主机路径、Node WASM 冒烟（12/12 `golden/canonical-v1` `FS02` 与 `FS01RPL6` `SHA-256` 逐字节全等）与 `512 KiB` 守卫（远端 CI Rust `1.100.1` 实测 `444,703 B` raw / `203,024 B` gzip，本机 `443,946 B` raw / `202,302 B` gzip） |
| `npm run ci:wasm:browser` | `node tools/test-wasm-browser.mjs --require-chrome` | 零 Worker / 零 COOP-COEP 直接 WASM 浏览器门禁：校验 `window.crossOriginIsolated === false` 与 `workerObjects === 0`、显式生产职责白名单精简导出（含 `evaluate_plant_feasibility` 与 `evaluate_excitation_preview`）、12/12 规范工况 `FS02` `SHA-256` 跨宿主全等、畸形 `FS01RPL6` 负例拦截，以及基于 `wasm.memory.buffer.byteLength` 的 40 轮动态求解/中途取消/`FS01RPL6` 编解码零页增长硬断言 |
| `npm run ci:r2` | `@fs01/asset-pipeline` `typecheck` + `test` + `verify` + `verify:deterministic` | 校验 14 张 `.ktx2` / 17 项受控资产完整性、68 项资产单测与跨进程/仓库基线 `17/17` 硬 `SHA-256` 确定性 |
| `npm run ci:r2:verify` | `@fs01/asset-pipeline` `verify` + `verify:deterministic` | 快速复验离线资产完整性与双进程 + 仓库基线 `17/17` 硬 `SHA-256` 确定性（跳过重型纹理烘焙单测） |
| `npm run ci:r3:unit` | `pnpm -r typecheck && pnpm exec tsc -p tools/bake-sketch-plates/tsconfig.json --noEmit && pnpm --filter "@fs01/*" --filter "!@fs01/asset-pipeline" test && pnpm -r build` | 全工作区类型检查（含手稿烘焙工具）、前端四包 Vitest 单测（去重已由 `ci:r2` 覆盖的资产单测）与生产构建（洁净检出下需先于 `ci:rust` 生成 `apps/web/dist`） |
| `npm run ci:r3:browser` | `node tools/verify-r3-renderer.mjs --require-chrome` | WebGPU / WebGL2 渲染器硬正确性断言（`triangles > 0`、`totalDraws > 0`、`mainSceneDrawCalls <= 28`、零 CPU 重建与零 `THREE.Raycaster`）与 60 轮生命周期零泄漏验证 |
| `npm run ci:r3` | `ci:r3:unit && ci:r3:browser` | R3 渲染阶段独立完整验证 |
| `npm run ci:r4:workbench` | `node tools/verify-r4-workbench.mjs --require-chrome` | 桌面工作站 14 项 E2E（含 `mainSceneDrawCalls <= 28`、17-OBB 拾取、正交三状态机固定目标播控，以及开启 `trackLongTasks: true` 后的分段交互期主线程长任务硬预算；4-vCPU CI Runner 对非零时长上限自动应用 `ciCpuScale = 1.8`） |
| `npm run ci:r4:oscilloscope` | `node tools/verify-r4-oscilloscope.mjs --require-chrome` | 多栏示波器、呼吸摩擦圆/G-G 像素、跨预设对比、零违规 Canvas2D 降级，以及禁调 `clearLongTasks()` 的全会话分段交互长任务（4-vCPU CI Runner 非零时长上限应用 `ciCpuScale = 1.8`）与 45 帧零长任务硬校验 |
| `npm run ci:r4:sweep` | `node tools/verify-r4-sweep.mjs --require-chrome` | 经 [`tools/lib/dev-sweep-bridge.mjs`](../tools/lib/dev-sweep-bridge.mjs) + `fs01-parity-cli run-sweep-frames` 流式消费原生 Rust Rayon `0x01`/`0x02` 二进制帧，验证 `32×32` 双参数热力图、中途协作取消、零主线程长任务与原子 `sweepApply` |
| `npm run ci:ui:harness` | `node tools/verify-ui-harness.mjs --require-chrome` | `1440×900` 与 `1280×800` 双视口（17 项）三区布局、曲线编辑/调参直输真 DOM 交互、`lazy()` 次级分包异步挂载、三状态机隔离与独立播控栏夹具验证 |
| `npm run ci:r4:browser` | 先执行 `pnpm run build:harness`（注入 `VITE_FS01_HARNESS=1` 构建夹具版 `apps/web/dist`），再按序运行上述 4 个 R4 / UI 浏览器门禁 | 已完成单测后快速复验全部前端 E2E（与无夹具正式生产包严格分离） |
| `npm run ci:r4` | `ci:r3:unit && ci:r4:browser` | R4 工作台阶段独立完整验证 |
| `npm run ci:r5:desktop` | `node tools/verify-r5-desktop.mjs` | Linux 专用默认生产 `.deb` 无后门/体积核验 + `desktop-smoke` 10 轮冷启与真宿主 E2E |
| `npm run ci:r5` | `npm run ci:r5:desktop` | R5 桌面交付验证别名，等同于 `ci:r5:desktop`（非 Linux 平台输出 Windows 打包指引） |
| `npm run ci:browser` | `ci:wasm:browser && ci:r3:browser && ci:r4:browser` | 已构建产物后一次性串联全部 6 项浏览器无头 CDP 门禁 |
| `npm run ci` | `ci:docs && ci:wasm && ci:r2 && ci:r3:unit && ci:rust && ci:parity && ci:browser && ci:r5:desktop` | Linux 本地全仓单次洁净检出去重完整门禁（按依赖顺序先产出 WASM 与 `apps/web/dist` 再跑 Rust 桌面测试与全链路门禁，不重复执行两遍 `pnpm -r typecheck/test/build`） |

> 也可通过 `node tools/browser-runner.mjs --ci` 在强制要求 Chrome（`FS_REQUIRE_CHROME=1`）下依次运行与 `ci:browser` 一致的全部 6 项浏览器门禁。

---

## 3. 版本号同步与文档守卫规则（`ci:docs`）

[`tools/verify-docs-and-versions.mjs`](../tools/verify-docs-and-versions.mjs) 以根 [`package.json`](../package.json) 的 `version` 为单一真值源，在每次 PR/push 上自动阻断以下漂移：

1. **全仓单一版本源一致性**：
   - Workspace manifest：根 `package.json`、`apps/web/package.json`、`packages/{asset-pipeline,oscilloscope,protocol,renderer}/package.json`；
   - Rust、Tauri 与 L3 黄金清单：`Cargo.toml`（`[workspace.package].version`）、`Cargo.lock`、`apps/desktop/src-tauri/Cargo.toml`、`apps/desktop/src-tauri/Cargo.lock`、`apps/desktop/src-tauri/tauri.conf.json`、`crates/fs01-parity-cli/golden/canonical-v1/manifest.json`（`blessedVersion === replaySummary.appVersion` 且遵循与 `canonical_l3.rs` 一致的同 `major.minor`、`blessed <= current` 补丁兼容校验）；
   - 前端与 Rust 单源派生：前端统一由 [`packages/protocol/src/version.ts`](../packages/protocol/src/version.ts) 从根 `package.json#version` 导出 `FS01_APP_VERSION`（并由 `apps/web/vite.config.ts` 注入 `apps/web/index.html` `%FS01_APP_VERSION%`），全量扫描 `apps/web/src/**`、`apps/web/index.html` 与 `packages/*/src/**` 严禁残留硬编码版本号字面量；Rust 回放导出统一由 `crates/fs01-physics/src/episode.rs` 读取 `env!("CARGO_PKG_VERSION")`；
   - 根与索引文档声明：`README.md`、`DESIGN.md`、`docs/README.md`。
2. **现行文档与受控资产健康度**：
   - `README.md`、`DESIGN.md`、`docs/README.md`、`docs/TODO.md`、`docs/ci.md`、`docs/design/*.md`、`docs/plan/*.md`、`docs/review/*.md`、`crates/fs01-wasm/README.md`、`packages/asset-pipeline/README.md` 中的所有相对 Markdown 链接与图片路径必须存在（0 断链）；
   - 全仓文档（含 `docs/archive/`）严禁出现指向本机文件系统路径的绝对 URI 泄漏；
   - 现行文档严禁残留指向旧资产烘焙脚本的过时命令调用；
   - `packages/asset-pipeline/assets/manifest.v1.json` 真实受控资产张数（17 项受控产物、14 张 `.ktx2`）必须与磁盘文件及现行文档声明严格一致；
   - 被 `README.md` 或 `docs/README.md` 标记为已交付/已完成的 `docs/plan/*.md` 计划文档严禁残留裸漏未勾选 `- [ ]`（外部环境延期项须显式标注 `[外部延期：...]`）；
   - `docs/assets/*.png` 文件列表必须与 `tools/capture-docs-nextgen.mjs` 的 `CAPTURE_TARGETS`（13 张）完全一致。
3. **CI 与工具链同步**：
   - `.nvmrc` 必须满足 `package.json#engines.node` 约束范围；
   - `tools/browser-runner.mjs` 执行的浏览器脚本列表必须与 `package.json#scripts["ci:browser"]` 覆盖集合一致；
   - `.github/workflows/*.yml` 与 `.github/actions/*/action.yml` 严禁包含已停服 Node 20 GitHub Actions 锁定 SHA（`ci-workflow-zero-retired-action-shas` 阻断 `actions/cache@0c45773...`、`actions/checkout@11d5960...`、`actions/setup-node@49933ea...` 回潮，全部统一使用 Node 24 原生锁定 SHA），且保持零 YAML 注释与同 OS/Node 零重复测试套件。

---

## 4. 跨平台桌面验证边界与本地排障

- **平台证明边界**：Linux CI 与本地 `npm run ci:r5:desktop` 覆盖原生 Rust 单测、`.deb` 版本名匹配/体积/strip、`xvfb-run` 10 轮冷启与 WebKitGTK 真宿主 E2E；Windows CI 覆盖原生 Rust 双特性 Clippy/单测、单架构 NSIS `-setup.exe` 版本名匹配与体积/无后门二进制守卫，以及单轮真实 WebView2 `desktop-smoke` 进程实跑（物理真机窗口渲染、后台 30 项自检与强杀 WebView2 恢复已在 `v0.13.1` 真实 Windows 桌面完成交互复核签收）。
- **无头软件渲染与 CI Runner 适配（`DEFERRED_NO_HW_GPU`）**：GitHub Actions `ubuntu-24.04` Runner 需预装 `libvulkan1` 与 `mesa-vulkan-drivers` 驱动无头 Vulkan SwiftShader，并在启动无头 Chrome 前执行 `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` 解除 AppArmor 无特权用户命名空间限制（`DevToolsActivePort` 失败时 [`tools/lib/chrome.mjs`](../tools/lib/chrome.mjs) 自动输出 `stderrTail`）；在 4-vCPU CI Runner 上，R4 交互长任务门禁对非零时长上限自动应用 `ciCpuScale = 1.8`（零长任务硬断言保持 `0` 容忍），依赖硬件光栅化的桌面冷启耗时记为遥测观测；正确性、零报错、零泄漏与数值对拍全程硬阻断。
- **跨平台行尾锁定（`.gitattributes`）**：仓库根零注释 [`.gitattributes`](../.gitattributes) 强制全部文本源码、配置与文档以 LF 检出并显式声明二进制文件，防止 Windows Runner `core.autocrlf` 引入 CRLF 差异。
- **Chrome 自动发现**：若系统 Chrome 不在默认路径，可显式设置 `CHROME_PATH=/path/to/chrome`，并配合 `FS_REQUIRE_CHROME=1` 禁止无浏览器静默跳过。
- **Wolfram Engine 离线裁判与云端 CI 解耦**：`tools/physics-oracle/*.wls` 仅在更新底层物理基准规格时于本机运行以重新生成 `crates/fs01-parity-cli/oracle/`（含 `SHA256SUMS`）；日常云端 CI 与开发者机器无需安装 Wolfram，由 `fs01-parity-cli` 纯 Rust 校验真值卷完整性与全量 L1/L2/L3 门禁。
- **锁定 `wasm-bindgen-cli`**：若本地编译 WASM 报 `wasm-bindgen` 版本不匹配，安装锁定版本至仓库目录即可：
  ```bash
  cargo install wasm-bindgen-cli --version 0.2.130 --locked --root target/wasm-tools
  ```

---

## 5. 工具链基线、历史治理项（`HOST-02`）与规则-门禁映射表

### 5.1 工具链与类型检查口径（`RA-02`、`CI-P2-03`）

- **`RA-02`（已闭环）**：根 [`tsconfig.json`](../tsconfig.json) 已关闭 `skipLibCheck`（`"skipLibCheck": false`），全部 5 个工作区 TypeScript 工程（根工程、`@fs01/protocol`、`@fs01/oscilloscope`、`@fs01/renderer`、`@fs01/web`）均在全量 `.d.ts` 校验下零报错通过 `pnpm -r typecheck`。
- **`CI-P2-03`（`@types/node` 与多版本矩阵边界）**：根 [`package.json`](../package.json) 声明 `engines.node >=24.0.0 <27`（`.nvmrc` 锁定 `24.22.1`），而 `devDependencies["@types/node"]` 保持 `^22.0.0`（`pnpm-lock.yaml` 锁定 `22.20.7`）。原因有二：① `r2-node-determinism` 跨主版本门禁同时在 `Node 22.22.1` 与 `Node 24.22.1` 下运行，锁定 `@types/node@22.20.7` 可在编译期防止源码无意引入仅 Node 24 存在的 API 而破坏 Node 22 兼容性；② 避免无必要修改 `pnpm-lock.yaml` 触发 `pnpm install --frozen-lockfile` 漂移。同时，CI 主 Node 24 矩阵已纳入 `@fs01/asset-pipeline` 单测执行。

### 5.2 外部发版基础设施治理登记（`HOST-02`）

- **`HOST-02`（桌面安装包商业代码签名与远程自动更新分发服务）**：商业 OS 代码签名证书（Windows EV Authenticode / Linux GPG 仓库签名密钥）与外部静态更新清单托管服务属于组织级发版密钥与云端分发基础设施范畴，**与本地源码闭环及离线确定性门禁明确解耦**。本地 CI 仅阻断无后门生产包合规（`HOST-01`：`desktop-smoke` 条件编译隔离与 `fs01_finish_smoke` 零符号残留）、`strip = "symbols"` 及 `<= 80 MB` 体积门限；签名与在线更新器在接入组织级外部发版密钥与托管环境时单独启用。

### 5.3 工程规则到自动化门禁映射表（零 `always_on` 常驻规则）

依据 [`docs/plan/v0.12.1-remediation-plan.md`](plan/v0.12.1-remediation-plan.md) §0.1 护栏约定，本仓库**不创建 `AGENTS.md`、`GEMINI.md` 或任何 `trigger: always_on` 规则文件**；所有关键架构与防回归约束统一由下表自动化门禁与类型系统强制执行：

| 工程约束与错题主题 | 权威单一源 / 边界定义 | 强制自动化门禁 |
| :--- | :--- | :--- |
| 全工作区五包全图零循环导入（`@fs01/protocol`、`@fs01/oscilloscope`、`@fs01/renderer`、`@fs01/asset-pipeline`、`@fs01/web`） | AST 静态与动态有向导入图无环（统一开启 `includeTypeOnly: true`，覆盖 `import` / `export ... from` / 动态 `import('...')` / 内联 `import('...')` 类型边及跨包 `@fs01/*` 边） | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 1`、[`packages/protocol/test/no-circular-import.test.ts`](../packages/protocol/test/no-circular-import.test.ts)、[`packages/oscilloscope/test/no-circular-import.test.ts`](../packages/oscilloscope/test/no-circular-import.test.ts) |
| Web 五层单向依赖方向（严禁 `platform -> runtime` 与 UI 越层） | `app/` 为唯一组合根桥接 `platform` 与 `runtime`；`domain`/`runtime`/`platform`/`ui` 严守单向依赖矩阵 | [`apps/web/test/layer-boundary-contract.test.ts`](../apps/web/test/layer-boundary-contract.test.ts)、[`apps/web/test/dom-contract.test.ts`](../apps/web/test/dom-contract.test.ts) |
| 生产构建零烟雾后门、零 `__FS01_*` 调试全局与开发扫参端点隔离（`HOST-01`） | Cargo `desktop-smoke` 条件门控；编译期 `HARNESS_ENABLED` 默认关闭并物理摇树剥离 `window.__FS01_*` 与 `HttpDevNativeSweepRunner`；`validateDevSweepEndpoint` 强制同源本地回环；双端原生生产二进制 UTF-8/UTF-16LE 扫描零 `fs01_finish_smoke`/`FS01_TEST_ALLOW_DIRECT_IO` | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 2`、[`apps/web/test/pr2-harness-gating.test.ts`](../apps/web/test/pr2-harness-gating.test.ts)、[`apps/web/test/desktop-bridge.test.ts`](../apps/web/test/desktop-bridge.test.ts)、[`tools/verify-desktop-bundle.mjs`](../tools/verify-desktop-bundle.mjs)、[`tools/verify-r5-desktop.mjs`](../tools/verify-r5-desktop.mjs) |
| 工作台导出与快捷键遵循唯一总档位锁（`WB-P1-08`） | `WorkstationSourceMode` 与独立拆分的 `nativeSweep` / `nativeParquetExport` 能力端口 | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 3`、[`apps/web/test/stage2a-source-mode-state.test.ts`](../apps/web/test/stage2a-source-mode-state.test.ts)、[`apps/web/test/stage2a-sweep-remediation.test.ts`](../apps/web/test/stage2a-sweep-remediation.test.ts) |
| 仿真时间 `SimTimeSec` 与视图对齐时间 `AlignedViewTimeSec` 编译期互斥 | [`packages/protocol/src/playback.ts`](../packages/protocol/src/playback.ts) 品牌类型 | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 4a` + `pnpm -r typecheck`（`skipLibCheck: false`） |
| 跨端硬边界常量、扫参 `0x01`/`0x02` 二进制帧与回放请求解析单源对齐 | [`crates/fs01-physics/src/sweep.rs`](../crates/fs01-physics/src/sweep.rs)（唯一扫参帧编码与 `json_lite` 禁重复键解析）、[`crates/fs01-physics/src/episode.rs`](../crates/fs01-physics/src/episode.rs)（唯一回放导出与自检解析）、[`packages/protocol/src/frame-layout.ts`](../packages/protocol/src/frame-layout.ts) | [`packages/protocol/test/contract-drift.test.ts`](../packages/protocol/test/contract-drift.test.ts)、[`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 4b` & `Lock 5`、[`apps/web/test/desktop-bridge.test.ts`](../apps/web/test/desktop-bridge.test.ts) |
| 桌面生产 IPC 职责白名单可达活性、宿主协作取消与 `src-tauri` 双特性门禁 | 按职责分类的显式生产 `APP_COMMANDS` 白名单（宿主生命周期 / 轨迹求解 / 回放编解码 / 硬件可行域 `fs01_evaluate_plant_feasibility` 与 `fs01_cancel_plant_feasibility` / 扫掠 / 文件 I/O，严禁默认构建包含 `desktop-smoke` 后门）在 [`apps/desktop/src-tauri/build.rs`](../apps/desktop/src-tauri/build.rs) ↔ `lib.rs` ↔ 从 [`apps/web/src/main.tsx`](../apps/web/src/main.tsx) 出发的传递可达模块图精确全等；`HostTaskRegistry` 协作取消覆盖 `episode_host` / `sweep_host` / `feasibility_host`；`webview_recovery.rs` 显式生命周期状态机与双特性 `ci:rust` | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 6` & `Lock 9`、`npm run ci:rust`、[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) Windows `desktop-smoke` |
| 单一版本源、受控资产张数核对、已交付计划勾选闭环、停服 Action SHA 黑名单与安装包文件名版本锁 | 根 [`package.json`](../package.json) `version` 派生 `FS01_APP_VERSION`（前端源码零硬编码版本字面量）、`canonical-v1#blessedVersion` 同 `major.minor` 补丁兼容（`blessed <= current`）、`manifest.v1.json` 17 项（14 张 `.ktx2`）、停服 Node 20 GitHub Actions SHA 阻断与安装包名精确含当前版本 | `npm run ci:docs`（[`tools/verify-docs-and-versions.mjs`](../tools/verify-docs-and-versions.mjs)）、[`tools/verify-desktop-bundle.mjs`](../tools/verify-desktop-bundle.mjs)、[`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 7` |
| 全仓代码、脚本、样式、TOML 与 JS `${...}` 模板表达式增量零新增注释 | 以 `fc15f72` 为基线的 `git diff` 与未跟踪文件词法扫描（覆盖 `.rs`、`.[cm]?tsx?`、`.[cm]?jsx?`、`.css`、`.html`、`.wl`、`.wls`、`.sh`、`.yml`、`.yaml`、`.toml` 及模板插值 `${...}`） | `npm run ci:docs`（`code-diff-zero-new-comments`）、[`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 7` |
| GitHub Actions 工作流同 OS / 同 Node 版本零重复测试套件 | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 按 `(runs-on, setup-node 版本)` 唯一归属测试门禁 | `npm run ci:docs`（`ci-workflow-zero-duplicate-suites`）、[`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 7` |
| 浏览器 WASM 线性内存零增长、交互期分段长任务硬预算与精确物理容差 | `wasm.memory.buffer.byteLength` 40 轮零页增长（无 COOP/COEP 依赖）；R4 门禁开启 `trackLongTasks: true`、禁调 `clearLongTasks()` 并按交互阶段硬控预算（4-vCPU CI Runner 仅对非零时长上限应用 `ciCpuScale = 1.8`，零长任务硬断言保持 `0`）；`static_solver.rs` 容差 `<= 1e-12` | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 8`、`npm run ci:wasm:browser`、`npm run ci:r4:workbench`、`npm run ci:r4:oscilloscope` |
| 桌面单宿主双核边界防回潮（AST 零业务 Worker / SAB / COOP-COEP、显式职责白名单精简 WASM 与收紧 CSP 锁） | AST 零豁免拦截 `new Worker`/`SharedWorker`/`?worker`/`SharedArrayBuffer`/COOP-COEP/`.webmanifest`；`cdp.mjs` 核验 `KTX2Loader` 调用栈归属与 Blob Worker 池上限 `<= 4`；单源消费 [`crates/fs01-wasm/verify-exports.mjs`](../crates/fs01-wasm/verify-exports.mjs) 按职责分类的显式精简生产导出白名单（12 项：运行生命周期 / 硬件可行域 `evaluate_plant_feasibility` 与 `evaluate_feasibility_and_slices` / 单源激励预映射 `evaluate_excitation_preview` / 轨迹分片 / 回放编解码，并永久锁死已清退的前端影子估算文件 `apps/web/src/domain/workstation/premapper-preview.ts`）与 29 项禁止清单；锁死 `tauri.conf.json` `["deb", "nsis"]`、`worker-src 'self' blob:`、`object-src 'none'; base-uri 'self'; form-action 'none'; frame-ancestors 'none'` 与 `dangerousDisableAssetCspModification: ["style-src"]` | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 9`、[`tools/verify-r5-desktop.mjs`](../tools/verify-r5-desktop.mjs)、[`tools/lib/cdp.mjs`](../tools/lib/cdp.mjs) |
| 跨包公共导出零死代码可达锁（`@fs01/protocol`、`@fs01/oscilloscope`、`@fs01/renderer`） | 顶层 [`packages/protocol/src/index.ts`](../packages/protocol/src/index.ts)、[`packages/oscilloscope/src/index.ts`](../packages/oscilloscope/src/index.ts) 与 [`packages/renderer/src/index.ts`](../packages/renderer/src/index.ts) 的每一项具名公共导出均须在活跃消费集（`apps/web/src/**`、跨包 `packages/<other>/src/**`、`tools/**`）存在 `>= 1` 处真实静态或动态 `import()` 引用，严禁同包源码或 `test/**` 自引充数（附内存注入虚拟死导出负例必红测试） | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 10` |
| 严禁投机性定时器 / 休眠线程兜底替代事件驱动生命周期与就绪同步（Rust `sleep`、TS/TSX `setInterval` 零容忍与 `setTimeout` 精确棘轮） | 沿用零 `always_on` 常驻规则策略，由源码与 AST 门禁直接阻断：Rust 生产源码（`apps/desktop/src-tauri/src/**/*.rs`、`crates/*/src/**/*.rs`，豁免 `#[cfg(test)]`）禁止任何新增 `thread::sleep`/`tokio::time::sleep`/`async_std::task::sleep`/`sleep_ms`，仅锁死既有 3 处低层等待（[`apps/desktop/src-tauri/src/webview_recovery.rs`](../apps/desktop/src-tauri/src/webview_recovery.rs) `2` 处 OS WebView2 HWND 销毁/重建轮询重试与 [`crates/fs01-parity-cli/src/sweep_frames.rs`](../crates/fs01-parity-cli/src/sweep_frames.rs) `1` 处非阻塞 stdin `WouldBlock` 退避），`lib.rs` 与核心物理/WASM crate 严格为 `0`，强制改用 `PageLoadEvent::Finished`、`fs01_report_milestone`、`Condvar` 或 `webview_recovery`；TS/TSX 生产源码（`apps/web/src/**/*.{ts,tsx}`、`packages/{protocol,oscilloscope,renderer}/src/**/*.{ts,tsx}`）AST 硬零禁 `setInterval`，并以 `LOCK11_ALLOWED_TS_SETTIMEOUT_COUNTS` 精确棘轮锁定既有 15 文件 25 处 `setTimeout`（新增、超额或减少未收紧即失败），强制改用 `createDelayedBusy`、Solid 响应式信号、`onMount`、`PageLoadEvent::Finished`、`ResizeObserver` 或 IPC 回调 | [`apps/web/test/stage3-architecture-locks.test.ts`](../apps/web/test/stage3-architecture-locks.test.ts) `Lock 11` |
| 跨宿主（Native CLI / Node WASM / 无头 Chrome 直接 WASM / Windows & Linux Tauri）`FS02` / `FS01RPL6` 逐字节全等与物理真值 | `L1` Wolfram + `L2` 自洽 + `L3` `golden/canonical-v1`（12/12 `FS02` `SHA-256`） | `npm run ci:parity`、`npm run ci:wasm`、`npm run ci:wasm:browser`、`npm run ci:rust` |
