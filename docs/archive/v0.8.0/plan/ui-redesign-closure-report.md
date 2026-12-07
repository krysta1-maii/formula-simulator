# FS-01 工作台 UI 重做收口报告（P0 – P5）

| 项目 | 内容 |
| --- | --- |
| **收口日期** | `2026-12-06` |
| **状态** | **已收口**（全部 6 期 `P0`–`P5` 闭环，全量串行 `npm run ci` 零抖动一次通过） |
| **基线与提交区间** | 基线 `main @ 4d43613` → `8d0be9c`（43 次提交）+ 本收口报告提交（P5-5，共计 44 次提交；全部仅本地提交） |
| **上游计划与交接** | [`ui-redesign-plan.md`](ui-redesign-plan.md)（已更新为 `已收口`）；期中交接 [`ui-redesign-handover.md`](ui-redesign-handover.md) 已由本报告正式取代并保留作历史记录 |
| **冻土区与契约边界** | [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md)（`v5.4`）与 `crates/fs01-parity-cli/golden/v0.8.0/` **零改动**；仓库版本维持 `v0.8.0`；零新增依赖 |

---

## 1. 核心结果摘要

本轮 UI 重做严格执行 [`ui-redesign-plan.md`](ui-redesign-plan.md) 六期路线（`P0` 门禁补齐 → `P1` 语义 Token 与排版基线 → `P2` UI 层解耦与 `app/composition/` 组合根 → `P3` 视口优先与可拖拽持久化骨架 → `P4` 信息层级重排 7 个独立 PR → `P5` 基线重录与收口），将工作台从多套无约束视觉尺度与跨层耦合状态收敛为“工程仪器”视觉语言与单向依赖架构：

- **样式与组件裸色值**：非 `tokens.css` 样式 **340 处 → 0 处**，组件硬编码色 **10 处 → 0 处**，`ui-token-contract.test.ts` 已切换至 **`error`** 模式阻断回归；
- **跨层依赖违规**：**17 处（14 值 + 3 type，11 文件）→ 0 处（0 文件）**，`layer-boundary-contract.test.ts` 已于 P2-8 移除白名单并强制零违规、零内联豁免；
- **Store 顶层契约演进**：`createWorkbenchStore()` 顶层 key 按计划分期增量由 **`104` → `114`**（`+10` 新增、`0` 删改），由 `workbench-contract.test.ts` 精确锁定；
- **全量串行门禁（P5-3）**：`npm run ci`（`ci:parity` + `ci:wasm` + `ci:r2` + `ci:r3` + `ci:r4` 含 `ci:ui:harness` + `ci:r5`）在 `main @ 8d0be9c` **一次通过（exit code 0，0 flake）**；
- **17 张官方截图重录与视觉终审（P5-1）**：全部 17 张 PNG 由 `npm run docs:capture` 基于生产构建 `apps/web/dist` 重录锁定于 `docs/assets/*.png`（`71d9df4`），独立视觉审阅结论 **`16 PASS / 1 MINOR（冻结移动端基线）/ 0 BLOCKER`**。

---

## 2. Token 与样式尺度前后对比（`ui-baseline-report.mjs`）

全部实测数据由零依赖脚本 [`tools/ui-baseline-report.mjs`](../../tools/ui-baseline-report.mjs) 产出（改造前基线 `4d43613` vs P5 收口 `8d0be9c`）：

| 维度 | 改造前基线（`4d43613`） | 目标（`ui-redesign-plan.md` §1.1） | P5 收口实测（`8d0be9c`） | 结论 |
| --- | --- | --- | --- | --- |
| 样式规模（8 CSS 文件） | `3,498` 行（按行分割 `3,506`）、`485` 选择器块 | 规模可增，取值收敛 | `4,556` 行（按行分割 `4,564`）、`629` 选择器块 | 已收敛 |
| `tokens.css` 变量数 | `43`（约 `24` 颜色） | 语义化重命名 + 补齐缺口 | **`81`**（`43` 颜色，`2` 阴影） | 达标 |
| 样式裸色值（除 `tokens.css`） | `58` hex / `132` rgba / `340` 处 | 裸 hex/rgba `= 0` | **`0` hex / `0` rgba / `0` 处** | 达标 |
| 组件裸色值 | `10` 处（`KinematicsChart` 9 + `OscilloscopeView` 1；计划原记 8 + 1） | `= 0` | **`0` hex / `0` rgba / `0` 处** | 达标 |
| 圆角取值数 | `17` 种 | `3` 档 + 语义例外（`50%` / `999px`） | **`4`** 种（`0 / 50% / 999px / var(--r-sm\|md\|lg)`） | 达标 |
| 阴影取值数 | `14` 种 | `2` 档（面板 / 浮层） | **`6`** 种（`none` + 2 档 `--shadow-panel·float` + 语义状态环 `--ring-*`） | 达标 |
| 字号档数 | `12` 档（`8.5px–17px`，基准 `12.5px`） | `5` 档，最小 `11px` | **`5`** 档（`var(--fs-11 / 12 / 13 / 15 / 18)`，最小 `11px`） | 达标 |
| 间距取值数 \* | 计划记 `77` / 脚本基线实测 `35` | `4px` 栅格 | **`32`** 种（全部收敛至 `var(--sp-1..8)`） | 达标（见下注\*） |
| 按钮 / 控件高度 | `7` 档（`20/22/24/26/30/32/36px`） | `2` 档（`28px` / `24px`） | 全控件 **`3`** 档（`var(--ctl-h)` / `var(--ctl-h-compact)` / `100%`）；chrome `4` 档（含容器 `30px`/`32px`） | 达标 |
| 边框 alpha 档数 \* | 计划记 `18 (0.08 → 0.72)` / 全量口径 `0` | `2` 档语义线色 | **`0`** 档裸 rgba（全量收敛至 `--line-subtle / --line-strong`） | 达标（见下注\*） |
| 组件内联 `style={{}}` | `29` 处 | 数据驱动保留，颜色走 token | **`26`** 处（0 处裸色） | 达标 |
| 非 CSS 绘制面色板 | 示波器与海报均硬编码旧色板 | `@fs01/oscilloscope` 导出常量 + 组合根注入 | 已导出 `OSCILLOSCOPE_PALETTE` 并由 `app/composition` 注入（绘制库 9 文件内部含 19 hex / 45 处、19 rgba / 26 处，应用层 0 硬编码） | 达标 |
| 装饰性文案 / kicker 命中 | 存在多处架构/阶段编号 kicker | 清零 | **`0`**（JSX `0` / CSS 选择器 `0`） | 达标 |
| Token 门禁模式 | 无（P0-2 新增 `warn` 模式） | P1-8 切换 `error` 模式 | **`error`** 模式（`43fbd7c` 起生效，12 个过渡别名已删） | 达标 |

> **\* 基线不可复现项透明留痕（同 [`ui-redesign-handover.md`](ui-redesign-handover.md) §7 与 [`ui-redesign-plan.md`](ui-redesign-plan.md) §1.1 注记）**：
> 1. **间距取值**：原计划 §1.1 记载 `77`，经 P0-5 脚本按「去重后的完整声明取值」口径复测，基线期实测即为 **`35`**（任何 CSS 文件子集及是否计入组件内联样式均无法得到 `77`，组件内联仅 `+1`）；P5 收口实测 **`32`**。
> 2. **边框 alpha**：原计划 §1.1 记载 `18 档（0.08 → 0.72）`，全量口径脚本实测为 **`0`**；`18` 档仅在「仅 `layout.css` 的 `border` / `border-color`」口径下成立，且下限为 `0.1` 而非 `0.08`；P5 收口全量与 `layout.css` 口径均为 **`0`** 档裸 alpha。

---

## 3. 跨层依赖违规清零（`17 → 0`）

经 `apps/web/test/layer-boundary-contract.test.ts` 与 `node tools/ui-baseline-report.mjs` 验证（扫描 `68` 个 TS/TSX 文件、`246` 条 `import/export` 语句、`0` 未解析 specifier）：

| 违规方向 | 基线（`4d43613`） | P5 收口（`8d0be9c`） | 根治手段 |
| --- | --- | --- | --- |
| `ui/` → `runtime/` | `1` 值 | **`0`** | 组合根 `workbench.ts` 外移至 `apps/web/src/app/composition/workbench.ts`（`67b2ef2`、`74676a9`） |
| `ui/` → `platform/` | `5` 值 | **`0`** | 引入 `capabilities` 信号与独立副屏宿主注入（`01b9cae`） |
| `domain/` → `runtime/` | `3` 值 + `1` type | **`0`** | 扫掠线程池工厂与 WASM 绑定加载器改由组合根注入（`8441c15`） |
| `domain/` → `platform/` | `3` 值 | **`0`** | `FileSink` / `OscBridgePort` / `NativeSweepRunner` 端口注入（`8028ab4`） |
| `domain/` → `ui/` | `1` 值 | **`0`** | 纯格式化函数与 `GRAVITY` 迁至 `domain/format`（`e68e7e1`） |
| `platform/` → `ui/` | `1` type | **`0`** | 桌面端 smoke 驱动改用平台层端口契约（`23994ac`） |
| `platform/` → `domain/` | `1` type | **`0`** | 副屏控制器解耦为平台层视图模型契约（`23994ac`） |
| `runtime/` → `platform/` | `1` 值 | **`0`** | 移除 `runtime/worker-client.ts` 对平台层导入（`a9258bb`） |
| **违规合计** | **`14` 值 / `3` type（共 `17` 处，`11` 文件）** | **`0` 值 / `0` type（`0` 文件）** | **P2-8（`90683dc`）删除白名单，强制零违规与零内联豁免** |

合法边界现状：`app/` 组合根承载 `22` 值 + `10` type 装配导入；`ui → domain` 为 `15` 值 + `7` type；`entry → 各层` 为 `36` 值 + `5` type；并上线无 WASM/Worker/Renderer 依赖的纯浏览器 CDP UI 夹具 `ci:ui:harness`（`aaee798`）。

---

## 4. `WorkbenchStore` 顶层 Key 契约演进（`104 → 114`）

`apps/web/test/workbench-contract.test.ts` 精确锁定 `createWorkbenchStore()` 全部顶层 key 及其运行时值类型。全周期零删减、零重命名，仅按计划 §6.3 分期新增 **`10`** 个信号/动作函数：

| 阶段 | 提交 | 增量 | 新增 Key（全部为 `function`） | 累计 Key 数 |
| --- | --- | --- | --- | --- |
| 基线 | `4d43613` | — | Wave 0/1 冻结基线 | `104` |
| **P2-2** | `01b9cae` | `+1` | `capabilities` | `105` |
| **P3-1** | `0942607` | `+4` | `leftPanelWidth`、`rightPanelWidth`、`setLeftPanelWidth`、`setRightPanelWidth` | `109` |
| **P3-2** | `4079217` | `+2` | `oscDockHeight`、`setOscDockHeight` | `111` |
| **P4-F** | `a7f2c05` | `+3` | `globalBaseline`、`setGlobalBaseline`、`clearGlobalBaseline` | **`114`** |

---

## 5. 全周期分阶段提交台账（`4d43613..HEAD`）

以下 43 次已提交记录由 `git log --reverse --oneline 4d43613..8d0be9c` 直接导出，加上本报告（P5-5）共 44 次原子提交：

| 阶段 | 提交 | 标题 |
| --- | --- | --- |
| 规划 | `2bed624` | `docs: add UI redesign plan v3, static mockup, and doc index entry` |
| **P0** | `2eceb51` | `test(web): add zero-dependency layer boundary gate (P0-1)` |
| **P0** | `6003e22` | `test(web): add token discipline gate in warn mode (P0-2)` |
| **P0** | `93a3dfe` | `test(web): assert responsive breakpoints single source (P0-3)` |
| **P0** | `43cc2d0` | `docs,tools: add screenshot baseline flow and review checklist (P0-4)` |
| **P0** | `f7e85af` | `tools: add reproducible UI baseline report (P0-5)` |
| **P1** | `733e268` | `style(web): rewrite tokens.css as a semantic scale system (P1-1)` |
| **P1** | `7a97ad4` | `style(web): migrate layout.css to the semantic token scale (P1-2)` |
| **P1** | `a6624bb` | `style(web): migrate panels.css to the semantic token scale (P1-2)` |
| **P1** | `7576546` | `style(web): migrate modals.css to the semantic token scale (P1-2)` |
| **P1** | `c428fa3` | `style(web): migrate oscilloscope.css to the semantic token scale (P1-2)` |
| **P1** | `ef7fa54` | `style(web): migrate responsive.css to the semantic token scale (P1-2)` |
| **P1** | `d14aa10` | `refactor(web): delete decorative kickers and section hints (P1-3)` |
| **P1** | `65a2a0b` | `i18n(web): make Chinese the primary UI language (P1-4)` |
| **P1** | `8181256` | `style(web): give the focus ring its own color and finish base.css (P1-5)` |
| 交接 | `d27bb9f` | `docs: add UI redesign handover for the P0-complete, P1-in-progress state` |
| **P1** | `db37f20` | `style(web): replace hardcoded colors in KinematicsChart with cached CSS tokens (P1-6)` |
| **P1** | `4dd9595` | `refactor(oscilloscope,web): export oscilloscope palette constant and inject into views and poster (P1-7)` |
| **P1** | `43fbd7c` | `test(web): switch P0-2 token discipline gate to error mode and remove legacy aliases (P1-8)` |
| **P2** | `67b2ef2` | `refactor(web): extract WorkbenchStore types into ui/stores/workbench-types (P2-1a)` |
| **P2** | `74676a9` | `refactor(web): move workbench composition root to app/composition (P2-1b)` |
| **P2** | `e68e7e1` | `refactor(web): move pure formatting utilities and GRAVITY to domain/format (P2-5)` |
| **P2** | `a9258bb` | `refactor(web): remove platform import from runtime/worker-client (P2-6)` |
| **P2** | `23994ac` | `refactor(web): decouple desktop platform types from ui and domain layers (P2-7)` |
| **P2** | `01b9cae` | `refactor(web): inject capabilities and detached osc host into UI components (P2-2)` |
| **P2** | `8441c15` | `refactor(web): inject sweep runtime pool factory from composition root (P2-3)` |
| **P2** | `8028ab4` | `refactor(web): inject FileSink, OscBridgePort, and NativeSweepRunner into domain (P2-4)` |
| **P2** | `90683dc` | `test(web): remove layer-boundary ignore whitelist and enforce zero violations (P2-8)` |
| **P2** | `aaee798` | `test(web): add standalone browser CDP UI harness without WASM/worker/renderer (P2-9)` |
| **P3** | `0942607` | `feat(web): add CSS-var driven resizable side panels with layout persistence (P3-1)` |
| **P3** | `4079217` | `feat(web): add resizable oscilloscope dock via --osc-dock-h and CDP assertions (P3-2)` |
| **P3** | `de844ce` | `style(web): prioritize 3D viewport with compact floating panels and bars (P3-3)` |
| **P3** | `db45a20` | `feat(web): add 2D nearest-neighbor hover and compact leader styling for 3D labels (P3-4)` |
| **P4** | `bcec4f8` | `refactor(web): slim TopBar actions with CSS-toggled overflow menu (P4-A)` |
| **P4** | `27ed028` | `refactor(web): regroup LeftPanel by tuning intent with static response readouts (P4-B)` |
| **P4** | `9f97a12` | `refactor(web): reorganize RightPanel with summary bars and compact 300px table (P4-C)` |
| **P4** | `68e59ab` | `refactor(web): layer oscilloscope dock controls and reclaim 220px plot height (P4-D)` |
| **P4** | `fbc3242` | `refactor(web): show anomalies only in HealthBar with expandable diagnostics (P4-E)` |
| **P4** | `a7f2c05` | `feat(web): add global A/B baseline snapshot with sibling deltas and CDP assertions (P4-F)` |
| **P4** | `e86891a` | `feat(web): add onboarding guidance layer with presets, 35 slider descriptions, and expandable verdict (P4-G)` |
| **P5** | `71d9df4` | `docs(assets): recapture 17 baseline screenshots and sync screenshot refs (P5-1)` |
| **P5** | `ef8fedf` | `docs(plan): mark UI redesign plan closed and backfill section 1 metrics (P5-2)` |
| **P5** | `8d0be9c` | `chore(ui): clean temporary review assets and fix baseline restore (P5-4)` |
| **P5** | *本提交* | `docs(plan): add UI redesign closure report and link in docs index (P5-5)` |

---

## 6. 全量串行 `npm run ci` 门禁实测（P5-3）

在无并发负载的静默仓库 `main @ 8d0be9c` 上由独立验证者顺序执行 `npm run ci`（`ci:parity && ci:wasm && ci:r2 && ci:r3 && ci:r4 && ci:r5`），**首次运行即以 exit code `0` 全部通过（0 flake）**，`git status` 维持干净：

| 门禁阶段 | 结果 | 关键实测计数与性能指标 |
| --- | --- | --- |
| **`ci:parity`** | **PASS（7/7）** | **3,404,178** 项标量比较 **0 分歧**（`maxAbs = 0.0`、`maxRel = 0.0`）：`verify-static` 289,089 / `verify-suspension` 125,624 / `verify-excitation-driveline` 183,300 / `verify-tire-aero` 93,860 / `verify-trim` 81,160 / `verify-dynamics` 2,631,145；`verify-sweep` 256×50（10 样本、17 轴、256×21 Parquet），`sequentialRepeatBitIdentical = true`、`nativeSequentialBitIdentical = true` |
| **`ci:wasm`** | **PASS** | `fs01-wasm` Rust 单测 **45/45**；`rawBytes = 330,994 B`、**`gzipBytes = 148,017 B <= 151,552 B`**（`targetMet: true`） |
| **`ci:r2`** | **PASS** | `packages/asset-pipeline` typecheck + 单测 **60 passed / 0 failed / 1 skipped**（61）+ `verify` + `verify:deterministic` 全绿 |
| **`ci:r3:unit`** | **PASS** | `pnpm -r typecheck` + `pnpm -r test`（**49 文件、383 passed、0 failed、1 skipped**——`protocol` 10/64、`oscilloscope` 4/24、`renderer` 8/105、`apps/web` 27/190 passed + 1 skipped `warn`-mode test）+ `pnpm -r build` |
| **`ci:r3:browser`** | **PASS（26/26）** | `http404Count = 0`；`mainSceneDraws = 25 <= 28`；预设 `performance`（242,495 tris / 15 passes / cpuP95 `8.985 ms`）、`balanced`（242,501 tris / 21 passes / cpuP95 `11.555 ms`）、`ultra`（242,501 tris / 21 passes / cpuP95 `16.265 ms`）；60 轮 GPU 生命周期 **`leakCount = 0`**（`9,525,616 B → 9,496,856 B`，斜率 `-719 B/cycle`）；`backendSwitch` PASS |
| **`ci:r4:workbench`** | **PASS（23/23）** | 20 轮冷启 `shellReadyMedian = 133.63 ms`、**`shellReadyP95 = 144.55 ms <= 220 ms`**、`appReady = 1,800.43 ms`（SwiftShader `DEFERRED_NO_HW_GPU`，`shared`/`webgpu`）；热重载 `shellReady = 110.26 ms`；300 帧纯遥测段 median **`0.045 ms <= 0.15 ms`**、**`p95 = 0.16 ms <= 0.35 ms`**、p99 `0.25 ms`、max `0.395 ms`、`pausedIdleMeasureDelta = 0`；静态 / 阶跃转向 / 重刹 parity 全绿 |
| **`ci:r4:oscilloscope`** | **PASS（10/10）** | 6,000 帧压测（60 帧 WebGL2）：波形 `cpuMedian = 0.235 ms` / **`cpuP95 = 0.35 ms <= 2.0 ms`**（`uploadCount = 0`），摩擦圆 `cpuMedian = 0.10 ms` / **`cpuP95 = 0.31 ms`**，**`longTasks = []`**；回放往返（387 帧，gzip `524,984 B` / raw `2,059,448 B` / csv `418,115 B`，`wordsExact = true`、`liveZeroPollution = true`，损坏/超限/错配均以 `E_REPLAY_INCOMPATIBLE` 拒绝） |
| **`ci:r4:sweep`** | **PASS（9/9）** | 32×32（1,024 格 × 3,000 步）**`totalSweepMs = 2,711.7 ms <= 2,800 ms`**（`reportedElapsedMs = 2,688.4 ms`），前台持续步进 `8,648 → 12,208`；热力图 WebGL2 `cpuP50 = 0.84 ms` / **`cpuP95 = 0.84 ms <= 2.0 ms`** / `cpuMax = 0.95 ms` / **`longTasks = []`**；格点 `(22, 8)` 原子套用 `bitExact = true`、`maxAbsDiff = 0`；过期版本以 `E_STALE_REVISION` 拒绝 |
| **`ci:ui:harness`** | **PASS（12/12）** | 无 WASM / Worker / Renderer 独立浏览器 CDP 夹具：`pageErrors = 0`、`wasmNetworkReqs = []`、`pageRequestCount = 4`、`serverRequestCount = 7` |
| **`ci:r5:pwa`** | **PASS（10/10）** | 确定性预缓存 `35/35` 资产（20 KTX2、2 WASM、0 缺失/冗余/外链）；断网重载 `shared`/`webgpu` + SW 接管全绿；非隔离降级 `transferable`、`seqDelta = 116`、`solverState = ok` |
| **`ci:r5:desktop`** | **PASS（`DEFERRED_NO_HW_GPU`）** | Rust 工作区 + 桌面宿主单测 **221 passed / 0 failed / 4 ignored**（含 `fs01-desktop-lib` 16/16、`fs01-wasm` 45/45）；Linux `.deb`（stripped）**`4,250,220 B = 4.25 MB <= 15.0 MB`**（二进制 `8,746,024 B`）；10 轮 xvfb 软件渲染 TTI `spawnToShellReady` p95 `1,301.20 ms` / `spawnToAppReady` p95 `10,866.54 ms`（`DEFERRED_NO_HW_GPU`）；真宿主 E2E 全绿（`tauri-hybrid-rayon` 256 格 `1,939 ms`、跨后端 `maxAbsDiff = 1.19e-12`、Parquet `16,686 B` `PAR1` 有效、`oscBridge` 6,000 环形缓冲 / `10,368,064 B` 纯二进制 IPC / 关窗 0 泄漏） |

> **硬件约束声明（`v5.4` §13）**：沿用既定分级验证纪律，无头软件渲染宿主机上涉及 GPU 光栅/合成器墙钟指标（Web `appReady`、桌面 `xvfb + llvmpipe` 冷启耗时）显式标注 **`DEFERRED_NO_HW_GPU`**；全部确定性、体积、内存零泄漏、纯遥测/示波/热力图 CPU 预算及 `shellReady` 硬门禁均零放宽实测通过。

---

## 7. 17 张官方截图基线重录与视觉终审清单（P5-1）

全部 17 张截图由 `npm run docs:capture` 基于 post-P4-G `apps/web/dist` 重录并提交于 **`71d9df4`**（WebGPU + SAB，30/30 自检通过，256/256 扫掠 343.1 ms）。对照重做前 `4d43613` 基线（`17/17` 已变更），并由独立视觉审阅员按 [`docs/design/ui-screenshot-baseline.md`](../design/ui-screenshot-baseline.md) §4 逐张审阅，总评 **`16 PASS / 1 MINOR / 0 BLOCKER`**：

| # | 文件（`docs/assets/`） | 尺寸 | 字节变化（`4d43613` → `71d9df4`） | 新 `SHA-256`（前 12 位） | 视觉终审 | 审阅备注 |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | [`01-overview.png`](../assets/01-overview.png) | `1440×900` | `915,263 B` → `979,063 B` | `8dab87a9fd1e` | **PASS** | 层级清晰、零 kicker、`KinematicsChart` 正常绘制、3D 视口与底栏锐利 |
| 02 | [`02-tilt.png`](../assets/02-tilt.png) | `1440×900` | `912,815 B` → `977,489 B` | `bd2ca44de0d6` | **PASS** | 倾斜台与四轮载荷差值清晰，视口中心无遮挡 |
| 03 | [`03-xray.png`](../assets/03-xray.png) | `1440×900` | `906,889 B` → `969,772 B` | `9f899f3075d6` | **PASS** | 半透明剖视清晰，`showLabels` 默认关闭无杂乱标签 |
| 04 | [`04-export.png`](../assets/04-export.png) | `1440×900` | `2,169,002 B` → `2,169,110 B` | `7fee7d7e64c4` | **PASS** | 工程海报色板与头部强调色与新 token 对齐 |
| 05 | [`05-mobile.png`](../assets/05-mobile.png) | `390×844` | `300,609 B` → `301,371 B` | `efd1f3fff7bf` | **MINOR** | 冻结移动端基线与 `4d43613` 一致；底栏上方可见截屏瞬间淡出中的极小空 `.toast` 轮廓（非阻塞，移动端属范围外） |
| 06 | [`06-steering.png`](../assets/06-steering.png) | `1440×900` | `1,007,142 B` → `1,062,469 B` | `bf66f8c57de7` | **PASS** | 转向机构剖视锐利，浮层面板不遮挡焦点结构 |
| 07 | [`07-arb-front.png`](../assets/07-arb-front.png) | `1440×900` | `984,931 B` → `1,040,098 B` | `537f25ded8eb` | **PASS** | 前 ARB 剖视清晰，「锁定基准 A」与遥测对齐良好 |
| 08 | [`08-arb-rear.png`](../assets/08-arb-rear.png) | `1440×900` | `1,007,736 B` → `1,071,167 B` | `3de62bbadfa2` | **PASS** | 后 ARB 与传动剖视清晰，零文字裁切 |
| 09 | [`09-dynamics.png`](../assets/09-dynamics.png) | `1440×900` | `701,965 B` → `819,345 B` | `1b65c1ef13a7` | **PASS** | 220px 示波坞、24px 紧凑 A/B 控件与 2×2 摩擦圆均完整无裁切 |
| 10 | [`10-selftests.png`](../assets/10-selftests.png) | `1440×900` | `321,134 B` → `329,800 B` | `c56456a9a7ad` | **PASS** | `30 / 30 全部通过` 弹窗整洁、零 kicker、双列清单完整 |
| 11 | [`11-suspension-normal.png`](../assets/11-suspension-normal.png) | `1440×900` | `656,441 B` → `969,403 B` | `858659db6fdf` | **PASS** | 面板折叠态下侧视车体无遮挡 |
| 12 | [`12-suspension-xray.png`](../assets/12-suspension-xray.png) | `1440×900` | `627,907 B` → `950,158 B` | `e722397774b0` | **PASS** | 侧视剖视清晰，`侧视` + `透视` 激活态语义明确 |
| 13 | [`13-proving-ground-braking.png`](../assets/13-proving-ground-braking.png) | `1440×900` | `632,142 B` → `725,424 B` | `eea4c2de29f7` | **PASS** | 青色实时读数与琥珀色「轮胎滑移 · 附着极限」异常徽标分离清晰，摩擦圆完整 |
| 14 | [`14-aero-highspeed-trim.png`](../assets/14-aero-highspeed-trim.png) | `1440×900` | `821,251 B` → `869,021 B` | `194d0d550cad` | **PASS** | 高速定弯配平 `tabular-nums` 对齐稳定，滑移异常语义清晰 |
| 15 | [`15-nextgen-workbench.png`](../assets/15-nextgen-workbench.png) | `1440×900` | `957,766 B` → `1,023,272 B` | `3c35b47c5d07` | **PASS** | 主审阅图清晰，40+ 控件分组明确，`KinematicsChart` 绘制正常 |
| 16 | [`16-nextgen-oscilloscope.png`](../assets/16-nextgen-oscilloscope.png) | `1440×900` | `726,547 B` → `843,874 B` | `b724f5ea2fbd` | **PASS** | 回放定格 / 对比 A 游标与 2×2 呼吸摩擦圆完整无裁切 |
| 17 | [`17-nextgen-sweep.png`](../assets/17-nextgen-sweep.png) | `1440×900` | `347,168 B` → `402,137 B` | `8a6b64bdf3ec` | **PASS** | 阶段编号 kicker 已删、`E_STALE_REVISION` 横幅清晰、Viridis 与**垂直** `CPLV (N)` 色条渐变完好 |

---

## 8. P5-4 清理与冻土区红线终审

1. **临时审查产物清理（`8d0be9c`）**：
   - 清除 `.tmp-review/`（`67 MB`、43 项，含 `ui-baseline/`、`p1-*-shots/`、`p3-shots/`、`p4-final/`、`crop*.mjs`、`probe*.mjs`、`transform-css.mjs` 等）与历史 `target/.tmp-review/`（注：后续运行 `npm run ci` 会按既定逻辑把机器报告写入已 `.gitignore` 的 `target/.tmp-review/`）；
   - 修复 [`tools/ui-screenshot-baseline.mjs`](../../tools/ui-screenshot-baseline.mjs) 第 104 行 `git ls-tree` 路径参数（`docs/assets` → `docs/assets/`），清理前实测 `node tools/ui-screenshot-baseline.mjs restore 4d43613` 可 100% 复原 17 张重做前基线 PNG（`SHA-256` 全等）；
   - 保留全部正式工具脚本：`tools/ui-baseline-report.mjs`、`tools/ui-screenshot-baseline.mjs`、`tools/verify-ui-harness.mjs`。
2. **P0 白名单与门禁残留审计**：
   - `LAYER_BOUNDARY_IGNORE` 与内联 `@layer-ignore` / `layer-ignore` 标记全仓 **`0` 命中**；
   - `apps/web/test/ui-token-contract.test.ts` 锁定 `'error'` 模式，零旧 token 过渡别名；
   - 无任何 UI 重做临时 feature flag 或残留草稿脚本。
3. **冻土区红线静态审计（`4d43613..8d0be9c`）**：
   - **零改动**：`crates/`、`packages/asset-pipeline/`、`packages/protocol/`、`packages/renderer/`、`apps/web/vitest.config.ts`、`docs/plan/contracts.v5-nextgen.md`、`pnpm-lock.yaml`；
   - **零新增依赖**：全仓任意 `package.json` 均未新增 `dependencies` 或 `devDependencies`；
   - **仅有的两项计划批准的跨目录受控改动**：
     1. `packages/oscilloscope/src/{index,palette}.ts` 与 `packages/oscilloscope/test/palette.test.ts`（`4dd9595`，依据计划 §11.2 P1-7 导出色板常量，未改动渲染算法与性能路径）；
     2. 根 `package.json`（`aaee798`，依据计划 §10 P2-9 注册 `ci:ui:harness` 并接入 `ci:r4` 串行链）。
