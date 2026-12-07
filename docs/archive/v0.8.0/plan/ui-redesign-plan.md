# FS-01 工作台 UI 重做施工计划（视觉 · 布局 · 解耦）

| 项目 | 内容 |
| --- | --- |
| **适用范围** | `apps/web/src/{ui,domain,platform,runtime}`、`apps/web/src/ui/styles/*.css`、`apps/web/test/*`、`tools/verify-r4-*.mjs`、`tools/verify-r5-*.mjs`、`tools/capture-docs-nextgen.mjs`、`docs/assets/*.png`（17 张） |
| **代码基线** | `main @ 4d43613`（Wave 0 `8a0203e` + Wave 1 `f115da1` 已收口） |
| **权威契约基线** | [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md)（现行 `v5.4`）§13 定量门禁；[`DESIGN.md`](../../DESIGN.md) §22–§23（`0.9.0+` 扩展口冻结） |
| **与既有计划的关系** | 承接 [`ui-refactor-plan.md`](ui-refactor-plan.md)（代码结构减债，**已收口**）与 [`repo-structure-reorg-plan.md`](repo-structure-reorg-plan.md) Wave 0/1（**已收口**）。本计划只做**视觉语言、依赖方向、布局骨架与信息层级**，不重复已闭环的 store 拆分、示波器统一与 CSS 分文件 |
| **状态** | **已收口**（2026-12-06；基线 `main @ 4d43613` → `8d0be9c` + 收口报告，全量 `npm run ci` 一次通过，详见 [`ui-redesign-closure-report.md`](ui-redesign-closure-report.md)；不修改 `v5.4` 契约或 `golden/v0.8.0` 物理基线） |
| **总期数** | **6 期（P0～P5）**，其中 **P2 为 UI 层解耦** |
| **范围外** | **移动端重做不在本计划范围**（详见 §0.3） |
| **修订记录** | `v2`（本版）：依据独立审阅报告修订——修正 §1 全部基线计数（store key `110→104`、样式行数、token 变量数、颜色字面量口径、组件文件数）、重做 §1.3 依赖审计（补 `domain→ui` / `platform→ui` / `platform→domain` 三处漏报）、修正 P2-2/P2-4/P2-5 与源码不符、补 P2-7（原夹具项，现 P2-9）缺失的测试环境、修正 P4-C 摩擦圆归属与运动学门禁冲突、把 §6.3「唯一契约增量」改为分期增量清单、补 P3 的 CSS 变量方案与浮层裁决、新增 P4-F 全局 A/B、新增 P1-0 视觉稿冻结关卡 |
| **修订记录 v3** | 三项待决全部裁决：① **P2-9 走纯浏览器 CDP harness**（不引入 `happy-dom` / `jsdom`、不改 `vitest.config.ts`，因此 P3/P4 的组件级 DOM 断言一律改为 CDP 门禁，不进 vitest）；② **目标用户兼顾入门**（新增 **P4-G 引导层**，P4 由 6 PR 增至 7 PR，密度不牺牲）；③ **P1-7 色板对齐采用 `@fs01/oscilloscope` 导出调色板常量 + `apps/web` 组合根注入** |

---

## 0. 总原则与红线

### 0.1 五条铁律

1. **内部自由、外部契约不动**：class 名、DOM 结构、store 形状、`window.__FS01_*` 全局属于对外契约，改动必须同步改验收脚本与契约测试。
2. **每期独立可合入、可回滚**：期与期之间只通过本文件定义的接口交接，不留半成品。
3. **五不混提交**：token / 解耦 / 布局骨架 / 信息层级 **不混在同一提交**；逻辑改动与纯文件搬运（`git mv`）**严格分离**，保证 `git log --follow` 可追溯。
4. **门禁零放宽**：任何一期合入前，对应全链路门禁必须全绿，不允许临时跳过或调松阈值。
5. **先证据后改动**：每期开工前把当前实测计数记入 §1 或当期"基线"小节，完工后记录对比数据。**基线数字必须由脚本产出，不靠人工清点**（见 P0-5）。

### 0.2 冻土区（红线禁止触碰）

| 冻土区 | 路径 / 断言 | 约束来源 |
| --- | --- | --- |
| **定量性能与样式红线** | `v5.4` §13：主线程纯遥测 Signal 段 `median <= 0.15 ms` / `p95 <= 0.35 ms`；示波器单帧 CPU 提交 `p95 <= 2.0 ms`、`long task === 0`；Web TTI `shell-ready p95 <= 220 ms` / `app-ready <= 600 ms`（冷）`/ <= 250 ms`（热）；Tauri TTI `shell-ready p95 <= 450 ms` / `app-ready p95 <= 950 ms`（冷）`/ <= 650 ms`（热重启）；20 轮 destroy/rebuild 泄漏 `= 0`；常态/剖视 Draw Calls `<= 28` | [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) §13 |
| **样式红线** | 全 `apps/web` `backdrop-filter === 0`；禁用 `.scene-wash` / `.grain` / `feTurbulence`；3D 纹理路径 `canvas2dTextureUploads === 0` | `apps/web/test/dom-contract.test.ts`（双向扫描）+ `verify-r4-workbench.mjs` |
| **DOM 契约** | 51 个 tool-probed id、35 个 ParamSlider id + `${id}Out` 约定、13 个右面板遥测 parity id、5 个副屏 id、3 个 `data-*` 属性（`data-osc-channel` / `data-panel-tab` / `data-playback-rate`）、5 个正向 class（`carpet-colorbar-gradient` / `inline-num-edit` / `osc-x-tick` / `osc-y-tick` / `panel-scroll`）、3 个禁用选择器 | `apps/web/test/dom-contract.test.ts`（W0-3 双向守卫，**已存在**） |
| **store 形状** | `createWorkbenchStore()` **104** 个顶层 key 及其值类型、telemetry 数值/布尔/枚举/四角元组 key 列表、osc controller key 列表 | `apps/web/test/workbench-contract.test.ts`（**已存在**） |
| **跨语言二进制与协议** | `144 + 30` 实时帧、`72 × f64` 遥测采样、SAB/Transferable、Worker 协议、回放/扫掠线协议 | `v5.4` §3–§11；`@fs01/protocol`（含 `contract-drift.test.ts`） |
| **物理与资产** | `crates/`、`crates/fs01-parity-cli/golden/v0.8.0/`、`packages/asset-pipeline` 冻结产物（21 项二进制 `SHA-256`） | 本计划**完全不触碰** |
| **PWA 与桌面跨窗契约** | `apps/web/public/sw.js` 模板占位符、`manifest.webmanifest`、`?window=oscilloscope`、窗口 label `main`/`oscilloscope`、`index.html` 的 manifest `<link>` | `pwa-sw.test.ts`、`verify-r5-pwa.mjs`、`src-tauri/src/osc_bridge.rs` |
| **断点模型** | `breakpoints.ts` 四档取值（1360 / 1080 / 980 / 680）与 `responsive.css` 媒体查询 | **本计划冻结不改**（移动端范围外，见 §0.3）；仅补 P0-3 单一真源断言 |
| **3D 拾取能力** | `packages/renderer` 零 `Raycaster`（`car.ts:11` 注释 + `raycasterCalls: 0`） | **不跨仓新增拾取**（威胁 R3 门禁）；P3-4 改用 2D 屏幕近邻 |

### 0.3 本计划明确不做的事

1. **不做移动端重做（范围外）**：移动端骨架（工具栏裁断、抽屉宽度/安全区）与移动端信息集均不纳入。**但 800px 抽屉行为门禁（`verify-r4-workbench.mjs:787-806`）必须保持全绿**——不改断点即自动满足。
2. **不引入 ESLint / stylelint / dependency-cruiser**：根仓目前仅 5 个 devDependencies，为 4 条目录边界规则引入整套 ESLint + typescript-eslint 收益为负。P0-1/P0-2 一律用**零依赖脚本**（复用仓内 `typescript@5.9.3` AST 或纯正则），写进 `apps/web/test/` 随 `pnpm -r test` 自动阻断。
3. **不更换 UI 框架、不引入组件库**：Solid 细粒度信号契合 60 Hz 遥测，替换收益为负（沿用 `ui-refactor-plan.md` §4 裁决）。
4. **不迁 CSS Modules / Tailwind / Vanilla Extract**：class 层几乎无外部契约（仅 5 个正向 class 被工具引用），但迁移会放大 diff、破坏 `git log --follow`；**只做 token 化 + 尺度收敛**。
5. **不做全量 i18n**（`C-2` 已否决，`DESIGN.md` §23 无多语言需求）；本计划只做**语言统一**（中文为主 + 术语缩写），不抽文案层。
6. **不做 `id` → `data-testid` 迁移**（`C-4` 已否决，id 同时承载 `<label for>` / `aria-controls`）。
7. **不给遥测数据流加抽象层**：见 P2 约束。
8. **不夹带物理模型或数值语义改动**。

---

## 1. 现状实测基线（`main @ 4d43613`）

> 统计口径：`apps/web/src/ui/styles/*.css` 8 个文件 + `apps/web/src/ui/components/`（13 个 `.tsx` + 2 个 `.ts`）；依赖统计为**全量 `from '...'` 语句**（含多行 import 的收尾行）。**本节数字必须由 P0-5 脚本复现，不接受人工清点。**

### 1.1 样式尺度失控（"视觉 slop"的量化证据）

| 维度 | 改造前实测（`4d43613`） | 目标（P1 完工后） | P5 收口实测（`ui-baseline-report.mjs`） |
| --- | --- | --- | --- |
| 样式规模 | 8 文件 **3,498 行**（`wc -l` 口径；按行分割为 3,506）、485 个选择器块（`panels` 1,381 / `layout` 772 / `oscilloscope` 574 / `modals` 547 / `responsive` 129 / `base` 48 / `tokens` 47 / `index` 8） | 规模可增，但**取值必须收敛** | 8 文件 **4,556 行**（按行分割 4,564）、**629** 个选择器块（`panels` 1,982 / `layout` 1,033 / `oscilloscope` 695 / `modals` 544 / `responsive` 130 / `tokens` 118 / `base` 47 / `index` 7） |
| token 变量 | `tokens.css` 共 **43 个变量**，其中约 **24 个颜色变量** | 语义化重命名 + 补齐缺口 | `tokens.css` 共 **81 个变量**（颜色 **43** 个，阴影 **2** 个） |
| 颜色字面量 | 非 `tokens.css`、去注释后：**58 种 hex / 132 种 rgba / 340 处字面量** | 裸 hex/rgba **= 0**（除 `tokens.css`） | **0 处**（样式 hex `0` / rgba `0`，组件 hex `0` / rgba `0`；`ui-token-contract.test.ts` 已切 `error` 模式） |
| 圆角 | **17 种**（2/3/4/5/6/7/8/9/10/12/14/18/99/999/50%/inherit/var） | **3 档** + 语义例外（`50%` / `999px`） | **4 种**（`0 / 50% / 999px / var(--r-sm|md|lg)`） |
| 阴影 | **14 种**（`0 3px 10px` / `0 4px 20px` / `0 8px 24px` / `0 10px 28px`×2 / `0 14px 36px` / `0 18px 48px` / `0 30px 90px` …） | **2 档**（面板 / 浮层） | **6 种**（`none` / 2 档 `--shadow-panel·float` + 语义状态环 `--ring-*`） |
| 字号 | **12 档，8.5px – 17px**，基准 12.5px | **5 档，最小 11px** | **5 档**（`var(--fs-11 / --fs-12 / --fs-13 / --fs-15 / --fs-18)`，最小 11px） |
| 间距 | **77 种** `gap`/`padding`/`margin` 取值（非 tokens、去注释）\* | **4px 栅格** | **32 种**（全部收敛至 4px 栅格 `var(--sp-1..8)`；基线口径差异见下注\*） |
| 按钮高度 | **7 档**（20/22/24/26/30/32/36px），顶栏一行内混用 22/30/32 | **2 档**（常规 28px / 紧凑工具栏 24px） | **全控件口径 3 档**（`var(--ctl-h)` / `var(--ctl-h-compact)` / `100%`）；chrome 口径 4 档（含 `30px` / `32px` 容器高度） |
| 边框 alpha | **18 档**（0.08 → 0.72）\* | **2 档** | **0 档裸 rgba**（全量收敛至 `--line-subtle / --line-strong` 等语义 token；基线口径差异见下注\*） |
| 内联样式 | 29 处 `style={{}}`；`KinematicsChart.tsx` 8 处 + `OscilloscopeView.tsx:437` 1 处硬编码 hex | 数据驱动内联样式保留，颜色一律走 token | **26 处** `style={{}}`；组件裸色值 **0 处**（`KinematicsChart` 实测 9 处 + `OscilloscopeView` 1 处已清零） |
| **非 CSS 绘制面色板** | `packages/oscilloscope/src/series.ts`（波形/摩擦圆/热力图底色 `#070c12` 与曲线色）、`domain/export/poster.ts:95-225`（产出 `04-export.png`）均为硬编码旧色板 | P1 需给出与新 token 的对齐策略（见 P1-7） | `@fs01/oscilloscope` 导出 `OSCILLOSCOPE_PALETTE` 常量并经 `app/composition` 注入 `OscilloscopeView` 与 `poster.ts`（绘制库自身 9 文件含 19 hex / 19 rgba 内部定义，应用层 0 硬编码色） |

> **\* §1.1 基线口径复核注记（引自 [`ui-redesign-handover.md`](ui-redesign-handover.md) §7）**：经 P0-5 脚本 `node tools/ui-baseline-report.mjs` 复测，原计划 §1.1 中两项改造前基线数字在基线期即无法复现，特此留痕：
> 1. **间距取值**：计划原记 `77`，脚本按「去重后的完整声明取值」口径复测基线期为 **`35`**（任何文件子集及是否纳入组件内联样式均无法得到 `77`，组件内联仅 `+1`）；P5 收口实测为 **`32`**。
> 2. **边框 alpha**：计划原记 `18 档（0.08 → 0.72）`，全量口径脚本实测为 **`0`**；`18` 档仅在「仅 `layout.css` 的 `border` / `border-color`」口径下成立，且下限为 `0.1` 而非 `0.08`；P5 收口全量与 `layout.css` 口径均为 **`0`** 档裸 alpha。
> 3. 另：`KinematicsChart.tsx` 改造前计划记 `8` 处硬编码色，门禁脚本实测为 **`9`** 处，P1-6 已全量清零；§1.2 装饰性文案 / kicker 命中在 P5 收口实测为 **`0`**（JSX `0` / CSS 选择器 `0`）。

### 1.2 语义与文案问题

| 问题 | 证据 |
| --- | --- |
| **颜色无语义** | 青（`#45d9c8`）同时承担"激活态 / 数值 / 焦点环 / 选中按钮"；橙（`#ff6738`）同时承担"品牌 / 海报按钮 / 导入 JSON（破坏性操作）"→ **焦点与选中视觉上无法区分**（`base.css:45` 焦点环即用 `--teal`） |
| **装饰性文案（架构词汇泄漏）** | `FORMULA SIMULATOR · 5-LAYER RIG`、`TELEMETRY · 60 HZ FINE-GRAINED`、`02 · AERO & TIRE`、`02 · SUSPENSION`、`02 · MASS & CG`（三个分组全标 `02`）、`KINEMATICS`、`SweepModal.tsx:112` 的 `R4-3 · DUAL-PARAMETER SETUP CARPET PLOT · 17 AXES`（阶段编号泄漏）、`SelfTestModal.tsx:41` 同类 kicker |
| **中英混排无规则** | `调校 Setup / 工况 Input / 显示 View`（同义重复）；底部视角栏 `三分之四 侧视 前视` 与 `Follow Orbit Chase X-Ray` 混排；示波坞 `Zoom + / Reset 60s / Pin A / REPLAY` 与 `回到实时 / 收起 / 导入回放` 混排；顶栏全中文 vs 底栏 `WebGPU / SAB / BOTTOM / LIFT / LOCK / HOLD` 全英文 |
| **信息密度均匀** | 左面板 35 个滑块同一形态（主/次参数无差别）；右面板四轮载荷卡 + 6 个小表 + 运动学曲线同一视觉权重；示波坞右列另有 2×2 呼吸摩擦圆（**在 `OscilloscopeView.tsx`，不在右面板**）；1440 宽屏同屏 40+ 可交互元素，3D 视口仅约 740px；示波坞开启（282px）后视口高度仅约 480px |
| **信息架构按 schema 组织** | 左面板 tab 为 `调校 Setup / 工况 Input / 显示 View`，即五层配置 schema（spec/setup/condition/input/view），而非用户要回答的问题 |
| **全局 A/B 缺失** | 现有 `oscilloscope.baselineA` 仅保存波形时序与 6 项统计 KPI，**不覆盖 `StaticFeatures` 与右面板 13 项实时标量**；"锁定基准 → 全量 delta" 无实现载体 |
| *（记录，不处理）* | 390×844 移动端：整屏仅一台车 + 被裁断的工具栏，遥测不可见 —— **本计划范围外**，见 §0.3 |

### 1.3 依赖方向实测（P2 基线）

> **方法**：对 `apps/web/src` 全量 `from '...'` 语句（含多行 import 收尾行）做源层→目标层解析。**首版审计曾因正则只匹配 `^import` 且分类函数把含 `/ui/`、`/domain/` 的相对路径一律判为 internal，导致漏报 3 处——本表为修正后结果。**

| 方向 | 基线处数（`4d43613`） | 基线位置 | 性质 | P5 收口实测 |
| --- | --- | --- | --- | --- |
| `ui/` → `runtime/` | **1** | `ui/stores/workbench.ts:14` | 违规 | **0**（组合根外移至 `app/composition/workbench.ts`） |
| `ui/` → `platform/` | **5** | `TopBar.tsx:12`、`LeftPanel.tsx:18`、`OscilloscopeDock.tsx:3`、`DetachedOscilloscopeApp.tsx:3`、`workbench.ts:43` | 违规 | **0**（经 `capabilities` 与组合根注入） |
| `domain/` → `runtime/` | **3 + 1 type** | `domain/sweep/controller.ts:33,34,35`（值）+ `:36`（`import type { WasmBindings }`） | 违规 | **0**（工厂由组合根注入） |
| `domain/` → `platform/` | **3** | `domain/export/poster.ts:4`、`domain/replay/controller.ts:24`、`domain/sweep/controller.ts:42` | 违规 | **0**（`FileSink` / `OscBridgePort` / `NativeSweepRunner` 端口注入） |
| `domain/` → `ui/` | **1** | `domain/export/poster.ts:3`（`GRAVITY, formatLoad` 来自 `ui/components/format`） | 违规（**首版漏报**） | **0**（迁至 `domain/format`） |
| `platform/` → `ui/` | **1 type** | `platform/desktop/smoke-driver.ts:2`（`import type { WorkbenchStore }`） | 违规（**首版误记为 0**） | **0**（解耦为平台层端口类型） |
| `platform/` → `domain/` | **1 type** | `platform/desktop/detached-osc-controller.ts:23`（`import type { OscilloscopeViewModel }`） | 违规（**首版漏报**） | **0**（解耦为平台层视图模型契约） |
| `runtime/` → `platform/` | **1** | `runtime/worker-client.ts:7` | 违规 | **0**（运行时层去平台耦合） |
| `ui/` → `domain/` | 12 + 1 type | 各组件与 `workbench.ts` | **合法方向**（domain 为内层） | 15 值 + 7 type（合法） |
| `ui/` → `@fs01/renderer` | 4（全 `import type`） | `TopBar.tsx:2`、`webgpu-probe.ts:1`、`telemetry-store.ts:9`、`workbench.ts:13` | 可接受 | `ui → external`（含 `import type`，合法） |
| `ui/` → `@fs01/oscilloscope` | 3 | `SweepModal.tsx:7`、`OscilloscopeView.tsx:11`、`format.ts:1` | 可接受（纯渲染库，无框架依赖） | 同上（合法） |
| `app/` → 各层 | —（P2 新增） | `apps/web/src/app/composition/**` | 唯一组合根 | 22 值 + 10 type（含 `app/domain/platform/runtime/ui/external`，合法） |
| 入口 → 各层 | 34 | `main.tsx`、`App.tsx`（含 `App.tsx:13` → `platform/desktop`）、`index.ts` 重导出 | 入口职责，**P2-1 搬迁面必须覆盖** | 36 值 + 5 type（合法） |

**基线合计：值导入违规 14 处 / 9 文件；含 `import type` 共 17 处 / 11 文件 → P5 收口实测：值 `0` / type `0` / 违规文件 `0`**（`node tools/ui-baseline-report.mjs` 扫描 `68` 文件、`246` 条 `import/export`、`0` 未解析 specifier；`apps/web/test/layer-boundary-contract.test.ts` 已于 P2-8 移除白名单并强制零违规、零内联豁免）。
（注：`createWorkbenchStore()` 顶层 key 随 P2/P3/P4 分期契约增量由基线 **`104`** 扩至 **`114`**，由 `workbench-contract.test.ts` 精确锁定。）

**`workbench.ts`（1,386 行）是唯一同时依赖 runtime + platform + renderer + domain 的文件——它本质是组合根，但被放在 `ui/stores/` 里**，这是 UI 层不干净的根本原因。

### 1.4 门禁现状（决定 P0 范围）

| 门禁 | 现状 |
| --- | --- |
| DOM 契约 | ✅ **已存在** `dom-contract.test.ts`：双向扫描 `tools/` 与 `apps/web/src`，锁定 51 id / 35 滑块 / 13 parity id / 5 副屏 id / 3 `data-*` / 5 正向 class / 3 禁用选择器 / `backdrop-filter === 0` / `#app` 挂载点 / `index.html` manifest link / 垂直 colorbar 渐变 |
| store 形状 | ✅ **已存在** `workbench-contract.test.ts`：**104** 顶层 key + telemetry + osc key。**注意 `workbench.ts:1298` 用 `...layout` 把 `layout-store` 全量展开到顶层**——`layout-store` 的任何新增信号都会成为顶层 key（见 §6.3） |
| 断点行为 | ✅ `verify-r4-workbench.mjs:763-806` 用**真实 `window.resize`** 断言 1280px 左右面板互斥、800px 移动抽屉 |
| 数值对拍 | ✅ `parseNum(id)` 读 `textContent` → 替换 U+2212 为 `-` → 去逗号 → **取首个 `[+-]?\d+(\.\d+)?`**，与 WASM 帧缓冲比对（heave ≤0.15 / roll ≤0.02 / pitch ≤0.02 / yawRate ≤0.15 / rhF·rhR ≤0.15 / loadsMax ≤1.5 / speed ≤0.15 / downforce·drag ≤1.5） |
| 运动学画布 | ✅ `verify-r4-workbench.mjs` 第 10 项 `e2e/kinematics-canvas-drawn`：**只调 `setRightPanelOpen(true)` 就直接读 `#kinematicsCanvas` 像素**，要求 `width>100 && height>80 && nonZeroAlpha>1000 && colorSum>100000`；而 `KinematicsChart.tsx:26` 是 `createSignal(true)`（默认展开）、`draw()` 在 `!open()` 时直接 return → **默认折叠必挂** |
| **依赖方向** | ❌ **无**。全仓无 eslint / stylelint / dependency-cruiser 配置（0 命中） |
| **token 纪律** | ❌ **无** |
| **断点单一真源** | ⚠️ `breakpoints.ts` 与 `responsive.css` 手工同步，**无断言** |
| **截图比对** | ⚠️ **无像素 diff 工具**（未发现 pixelmatch / pngjs / sharp）；17 张由 `npm run docs:capture` 产出后**人工审阅** |
| **组件单测环境** | ❌ `apps/web/vitest.config.ts` 仅 8 行：**未加载 `vite-plugin-solid`、未配 `resolve.conditions`、未装 happy-dom/jsdom** → SolidJS 组件在 Vitest 下会落入 SSR 构建，**组件级单测当前跑不起来** → **裁决：走纯浏览器 CDP harness（§6.2 P2-9），不补 DOM 环境** |

### 1.5 已存在的注入缝（P2 的好消息）

- `WorkbenchStoreOptions`：`storage` / `clientFactory` / `rendererFactory` / `assetBaseUrl` / `basisTranscoderPath` / `autoStart` / `sweepOptions` / `maneuverSetupPresets`
- `SweepControllerOptions`：`sweepClientFactory` / `loadBindings` / `host.isOscDetached?.()`
- **`NativeSweepRunner` 接口 + `TauriNativeSweepRunner` 实现已是标准端口/适配器**；`SweepPoolClient` 亦为接口

问题在于 `domain/sweep/controller.ts:33-42` **同时 import 了默认实现**并在构造时硬编码。**端口已存在，缺的是把默认实现移到组合根注入。**

---

## 2. 目标方向：工程仪器

**从"霓虹仪表盘"改成"工程仪器"**——参考 MoTeC i2 / Atlas / 实验室示波器：**高密度、强层级、零装饰**。

### 2.1 五条设计原则

1. **颜色只承担语义**：一个强调色（橙）= 当前操作 / 主按钮；一个数据色（青）= 实时读数专用；状态色（黄/红）**仅在异常时出现**；焦点环必须是**独立的第三种表现**。
2. **层级靠字重、对齐与留白**，不靠颜色与阴影。标签小字无衬线，数值等宽 + `tabular-nums`，二者靠对齐区分。
3. **每个控件只回答一个问题**：按钮高度 2 档、圆角 3 档、字号 5 档（最小 11px）；40+ 控件同屏时用户能一眼找到主操作。
4. **装饰零容忍**：判断标准——**这个元素删掉后，用户会不会少知道一件事？不会就删。**
5. **对比与响应是一等公民**：参数旁显示其响应；**锁定基准后所有遥测显示相对基准 delta**（P4-F 实现）。
6. **兼顾入门但不牺牲密度**：专家基线之上叠一层轻量引导——预设入口、参数物理含义 tooltip、一键解释当前状态（P4-G）。**引导层只增加解释，不增加必填步骤、不隐藏专家能力、不降低信息密度**。

### 2.2 三个明确不走的方向

- **不做 SaaS dashboard**（卡片 + 大留白 + 渐变 + 动效）：参数一多即退化为无限滚动；60 Hz 遥测下动效是噪声。
- **不做游戏 HUD / 转播图形**：不适合长时间定量分析，与"精确"定位冲突。
- **不靠加动效显得精致**：精致感应来自对齐、克制的颜色与读数的稳定跳动。

### 2.3 目标画面（桌面 1440×900）

- 3D 视口为绝对主角；面板默认 300px 可折叠，示波坞默认 220px 可拖拽；3D 标签改细线引出 + 极小字，**hover 邻近锚点时才显示详情**（`showLabels` 默认关闭，见 P3-4）。
- 左面板按**调校意图**分组（平衡 / 刚度与阻尼 / 轮胎 / 几何），主次两档视觉；**每个参数下方显示其静态响应**（P4-B，只订阅 `staticFeatures()`）。
- 右面板顶部为"一句话结论" + 三条横向条；往下才是四轮载荷、运动学（**保持默认展开**）、细节（默认折叠）。
- **A/B 对比提升为全局概念**（P4-F）：锁定当前状态为基准后，右面板 13 项实时标量与示波坞 KPI 全部显示 delta。
- 底栏只留异常（常驻徽标全删）；诊断信息收进可展开面板。
- 全中文 + 术语缩写（保留 `ARB / CoP / F/R / WebGPU / SAB`）。
- **引导层（P4-G）**：左面板顶部"预设"入口；每个参数 hover 显示物理含义（**`param-metadata.ts` 的 35 个滑块元数据当前没有 `desc` 字段，需新增 `desc?: string` 并逐条补写物理含义文案**）；右面板"一句话结论"可展开为自然语言解释。

---

## 3. 阶段总览

| 期 | 名称 | 依赖 | 规模 | 核心产出 | 验收 |
| --- | --- | --- | --- | --- | --- |
| **P0** | 契约扩展与门禁补齐 | 无 | S | 依赖方向门禁（零依赖单测）、token 纪律门禁、断点单一真源断言、截图基线流程、基线脚本 | 既有 5 门禁全绿 + 新门禁在当前代码上**按预期报出** 17 处依赖违规与 §1.1 的 token 计数 |
| **P1** | Token 与排版基线 | P0 | M | **P1-0 静态视觉稿冻结关卡（含引导层元素）**、`tokens.css` 重写、尺度收敛、删装饰、语言统一、焦点色独立、非 CSS 色板对齐 | 视觉稿评审通过 + 5 门禁全绿 + token 门禁 **error** 全绿 + 17 张重录审阅 + 遥测段性能不退化 |
| **P2** | **UI 层解耦** | P1 | M | 组合根外移至 `app/`、17 处跨层违规清零、`capabilities` 信号、UI 独立运行夹具（**纯浏览器 CDP harness**） | 5 门禁全绿 + 依赖门禁**零违规** + `ci:ui:harness` 全绿 + 遥测段性能不退化 |
| **P3** | 布局骨架 | P2 | M | 面板/示波坞可拖拽 + 持久化（CSS 变量驱动）、视口优先、3D 标签 2D 近邻 hover（**断点冻结不改**） | 桌面两档截图 + 5 门禁全绿（含 800px 抽屉行为不变）+ 拖拽/持久化单测 + 拖拽期 `long task === 0` |
| **P4** | 信息层级重排 | P3 | L（7×M） | 7 个独立 PR：顶栏 / 左面板 / 右面板 / 示波坞 / 底栏 / **全局 A/B** / **引导层** | 每个 PR 独立通过 5 门禁 + parity 断言 + CDP harness 断言 + 截图审阅 |
| **P5** | 收口与基线重录 | P4 | S | 17 张截图重录、文档索引更新、全量 `ci`、临时资产清理 | `npm run ci` 全绿 + 截图与文档一致 |

```mermaid
flowchart LR
  P0["P0 契约扩展与门禁补齐"] --> P1["P1 Token 与排版基线"]
  P1 --> P2["P2 UI 层解耦"]
  P2 --> P3["P3 布局骨架"]
  P3 --> P4["P4 信息层级重排"]
  P4 --> P5["P5 收口与基线重录"]
```

### 3.1 顺序理由

1. **P0 必须最先**：P2/P3/P4 每一步都会打破 CDP 门禁与截图基线。若不先补齐依赖/token 门禁、不先确定截图重录流程，后续每个 PR 都会陷入"脚本改错了 vs UI 改坏了"无法区分的状态。
2. **P1-0 视觉稿是硬关卡**：在动 3,498 行 CSS 之前，先用一张不接业务的静态稿把 2 档按钮高度、300px 窄面板排版、220px 示波坞布局一次性对齐。**不通过不进入 P1-1。**
3. **P1 在 P2 之前**：token 收敛不依赖解耦，先做完视觉基线，P2 搬迁文件时改动面更小（CSS 与 TS 互不干扰）。
4. **P2（解耦）在 P3（布局骨架）之前**：P3 要给面板加拖拽与持久化。**解耦后 `ui → domain` 已是合法方向，可直接复用 `domain/persistence/storage.ts` 的 schema 版本与迁移机制**；同时 P4 会大量重写组件，先解耦可让新组件直接面向 view-model 契约，避免返工。
5. **P4 拆 7 个独立 PR**：顶栏 / 左面板 / 右面板 / 示波坞 / 底栏 / 全局 A/B / 引导层互不依赖（全局 A/B 与引导层均跨区域，故独立成 PR），串成一个大 PR 会让 review 与回滚失控。
6. **移动端不在范围**：因此 P3 不重定断点（该期原最高风险项随之消失），P4 不含移动端信息集 PR。800px 抽屉行为门禁保持不变即自动满足。

---

## 4. P0 · 契约扩展与门禁补齐

### 4.1 目标

在动任何视觉或结构之前，补齐本计划所需的门禁，使后续每期"改了能测、测了能定位"。**本期零 UI 行为变化。**

### 4.2 施工纲要

| 编号 | 事项 | 落点 |
| --- | --- | --- |
| **P0-1** | **依赖方向门禁（零依赖单测）**：新增 `apps/web/test/layer-boundary-contract.test.ts`，复用仓内 `typescript@5.9.3` AST 解析 `apps/web/src` 全量 import（含多行 import 收尾行）。规则：`ui/**` 禁 import `runtime/**`、`platform/**`、`app/**`；`domain/**` 禁 import `runtime/**`、`platform/**`、`ui/**`、`app/**`；`runtime/**` 禁 import `platform/**`、`ui/**`、`domain/**`、`app/**`；`platform/**` 禁 import `ui/**`、`domain/**`、`app/**`；**`app/**` 为唯一组合根，允许 import 全部层**。**当前 17 处违规逐条登记为带期号的白名单**（`// layer-boundary-ignore: P2-3`），P2 完工后删除。**首版审计漏报 3 处，本门禁必须能独立复现 §1.3 全表** | `apps/web/test/layer-boundary-contract.test.ts`（新增） |
| **P0-2** | **token 纪律门禁**：新增 `apps/web/test/ui-token-contract.test.ts`（或 `tools/verify-ui-tokens.mjs`）。断言：`ui/styles/**`（除 `tokens.css`）与 `ui/components/**` 裸 hex/rgba **= 0**；圆角 / 字号 / 阴影 / 间距 / 按钮高度取值 ⊆ 白名单。**初始 warn 模式**（只报计数与清单），P1 完工后切 error | `apps/web/test/ui-token-contract.test.ts`（新增） |
| **P0-3** | **断点单一真源断言**：扫描 `responsive.css` 中所有 `@media (max-width: Npx)` 的 N 集合，断言 ⊆ `breakpoints.ts` 的 `RESPONSIVE_MAX_WIDTH_BREAKPOINTS`。**本计划不改断点取值**，此断言仅防漂移 | `apps/web/test/breakpoints-contract.test.ts`（新增） |
| **P0-4** | **截图基线流程**：17 张基线存 `.tmp-review/ui-baseline/`（**已被 `.gitignore` 忽略**，不污染 Git 历史；随时可用 `git show 4d43613:docs/assets/<name>` 重建）。在 PR 描述中固化"重录 + 人工审阅清单"步骤 | `.tmp-review/ui-baseline/`（新增）、贡献说明 |
| **P0-5** | **基线脚本化**：把 §1 全部计数（样式行数、token 变量数、颜色字面量、圆角/字号/阴影/间距/按钮高度取值数、依赖违规清单）落为可复跑脚本输出，**后续每期回填对比不再依赖人工清点**（首版 6 处计数错误即源于人工清点） | `tools/ui-baseline-report.mjs`（新增） |

### 4.3 约束

- **不改任何 UI 行为**：不改 class 名、DOM 结构、id、store 形状、文案、样式取值、断点取值。
- **不新增任何依赖**（含 devDependency）：P0-1/P0-2/P0-3 一律零依赖脚本。
- 不修改 `contracts.v5-nextgen.md`。

### 4.4 验收

```bash
pnpm -r typecheck && pnpm -r test && pnpm -r build
npm run ci:r4:workbench && npm run ci:r4:oscilloscope && npm run ci:r4:sweep
npm run ci:r5:pwa && npm run ci:r5:desktop
```

- 上述全绿（证明零行为变化）。
- 依赖门禁**按预期报出 17 处违规**，且与 §1.3 全表逐条一致（证明门禁有效、不是空跑）。
- token 门禁按预期报出 §1.1 的计数（58 hex / 132 rgba / 340 处 / 17 圆角 / 12 字号 / 14 阴影 / 77 间距）。
- `tools/ui-baseline-report.mjs` 输出与 §1 一致。

### 4.5 风险与回滚

- **风险**：新增单测引入大量既有报错 → 用白名单 + warn 模式控制，不阻塞合入。
- **风险**：AST 解析对 `export ... from` / 动态 `import()` 覆盖不全 → P0-1 必须显式覆盖 `export ... from`（`index.ts` 有 12 处重导出）。
- **回滚**：本期全部为新增文件，删除即回滚。

---

## 5. P1 · Token 与排版基线

### 5.1 目标

把 58 hex + 132 rgba、17 圆角、14 阴影、12 字号、77 间距、6 按钮高度收敛为受控尺度；删装饰；统一语言；焦点色独立；非 CSS 绘制面色板对齐。**不动布局尺寸、不动 DOM 结构、不动断点。**

### 5.2 施工纲要

| 编号 | 事项 | 落点 |
| --- | --- | --- |
| **P1-0** | **静态视觉稿冻结关卡（硬关卡）**：产出一张不接业务的静态 HTML（1440×900），用**真实数据与真实文案**（不放占位符），一次性对齐：2 档按钮高度、300px 窄面板排版、220px 示波坞布局、左面板"参数 + 响应"成对布局、右面板"一句话结论 + 三条横向条"、全局 A/B delta 样式、**引导层三件套（预设入口 / 参数 tooltip / 状态解释）**。**评审通过才进入 P1-1；不通过则回到本步迭代** | `docs/design/ui-redesign-mockup.html`（新增） |
| **P1-1** | **重写 `tokens.css`**：① 颜色语义化——`--accent`（橙，唯一主操作/品牌）、`--data`（青，实时读数专用）、`--state-ok/warn/danger`（仅异常态）、**`--focus`（独立焦点色，与 `--data` 区分）**；② 表面——`--surface-0/1/2`（底/面板/浮层）+ `--line-subtle/strong`（2 档）；③ 圆角 `--r-sm 4 / --r-md 6 / --r-lg 10`（+`50%`/`999px` 语义例外）；④ 阴影 `--shadow-panel` / `--shadow-float`（2 档）；⑤ 字号 `--fs-11/12/13/15/18`（**废弃 8.5/9/9.5/10/10.5/11.5/12.5/14.5/17**）；⑥ 间距 4px 栅格 `--sp-1..8`；⑦ **按钮高度 2 档**——`--ctl-h: 28px`（常规）/ `--ctl-h-compact: 24px`（示波坞顶条、底部视角栏等紧凑工具栏；**1 档 28px 会推高 34px 顶条与 36px 底栏，压缩 3D 视口**） | `ui/styles/tokens.css` |
| **P1-2** | **逐文件替换**，每文件一个 commit：`layout.css` → `panels.css` → `modals.css` → `oscilloscope.css` → `responsive.css` | 5 个 CSS 文件 |
| **P1-3** | **删装饰**：`brand-kicker`、`panel-kicker`、`TELEMETRY · 60 HZ FINE-GRAINED`、`02 · AERO & TIRE` / `02 · SUSPENSION` / `02 · MASS & CG`、`KINEMATICS`、**`SweepModal.tsx:112` 的 `R4-3 · DUAL-PARAMETER SETUP CARPET PLOT · 17 AXES`**、**`SelfTestModal.tsx:41` 同类 kicker**、无信息徽标 | `TopBar.tsx`、`LeftPanel.tsx`、`RightPanel.tsx`、`SelfTestModal.tsx`、`SweepModal.tsx`、对应 CSS |
| **P1-4** | **语言统一**：中文为主。**术语白名单（保持英文）**：`ARB` / `CoP` / `F` `R` / `WebGPU` / `SAB` / `WASM` / `GLB` / `KTX2` / `JSON` / `CSV` / `Parquet` / `FPS` / `Hz`。**待中文化**：`Performance / Balanced / High`（画质档）、`LIVE / REPLAY`、`GRIP / SLIDE / LOCK`、`ALL PASS`、`Hold`、`Follow Orbit / Chase / X-Ray`、`Zoom + / Zoom − / Reset 60s / Pin A / Clear A` | 各组件 |
| **P1-5** | **焦点环改独立色**（解决"焦点 = 选中"；现 `base.css:45` 用 `--teal`） | `base.css`、各组件 `:focus-visible` |
| **P1-6** | **组件内硬编码色清零**：`KinematicsChart.tsx` 8 处 + `OscilloscopeView.tsx:437` 1 处（`corner()?.color ?? '#45d9c8'`）。**canvas/SVG 绘制路径不得引入每帧 `getComputedStyle`**——一次性读取并缓存 | 2 个组件 |
| **P1-7** | **非 CSS 绘制面色板对齐（已裁决方案）**：`@fs01/oscilloscope` **新增导出调色板常量**（如 `OSCILLOSCOPE_PALETTE`，覆盖波形 / 摩擦圆 / 热力图底色 `#070c12` 与曲线色），由 `apps/web` **在组合根注入**到示波器视图（`OscilloscopeView.tsx:437` 的 `corner()?.color ?? '#45d9c8'` 兜底改为取调色板）与海报导出（`domain/export/poster.ts:95-225`，产出 `04-export.png`）。**`apps/web` 内不得散落绘制库内部色值** | `packages/oscilloscope/src/index.ts`（新增导出）、`OscilloscopeView.tsx`、`domain/export/poster.ts`、`app/composition/**` |
| **P1-8** | **token 门禁切 error**：P0-2 从 warn → error | `apps/web/test/ui-token-contract.test.ts` |

### 5.3 约束

- **不改 DOM 结构、不改 class 名、不改 id、不改 `data-*`**（`dom-contract.test.ts` 双向锁定）。
- **不改任何布局尺寸与断点**：面板宽（332/348 → 324/336）、`--osc-dock-h`（282/266/278）、四档断点值**全部保持**，留给 P3。
- **`backdrop-filter` 保持 0**；不引入会导致重排的新 CSS 特性（避免影响 TTI）。
- **数值显示格式不变**：13 个 parity id 的 `textContent` 首个数字必须仍是该物理量（见 §8.3）。
- 不改 `carpet-colorbar-gradient` 的垂直渐变方向（禁止 `to right`）。
- P1-7 **只允许在 `@fs01/oscilloscope` 新增导出常量，不得改动其渲染算法与性能路径**（示波器单帧 CPU `p95 <= 2.0 ms` 红线）；调色板必须**由组合根注入**，不得让 `domain/` 或组件直接 import 绘制库内部色值。

### 5.4 验收

- **P1-0 视觉稿评审通过**（硬关卡）。
- `pnpm -r typecheck && pnpm -r test && pnpm -r build` + 5 个 CDP 门禁全绿。
- **token 门禁 error 全绿**（裸 hex/rgba = 0；圆角/字号/阴影/间距/按钮高度均在白名单）。
- `npm run docs:capture` 重录 17 张并**人工审阅**（对照 `.tmp-review/ui-baseline/`）。
- 性能复测：纯遥测 Signal 段 `median <= 0.15 ms` / `p95 <= 0.35 ms` 不退化；示波器单帧 `p95 <= 2.0 ms` 不退化；`long task === 0`。

### 5.5 风险与回滚

- **风险**：字号 12.5 → 12/13 与圆角收敛会改变密集区换行 → 逐文件小步提交 + 每步截图审阅。
- **风险**：canvas/SVG 颜色读取方式改动影响绘制性能 → 单测 + 性能复测。
- **风险**：P1-7 触碰 `packages/oscilloscope` 波及 R4 示波器门禁 → 拆为独立 PR，先跑 `ci:r4:oscilloscope`。
- **回滚**：按 CSS 文件粒度回滚（每文件一个 commit）；P1-0 视觉稿独立于代码。

---

## 6. P2 · UI 层解耦

### 6.1 目标

依赖方向单向；组合根外移；17 处跨层违规清零；UI 可脱离物理核独立运行。**"彻底解耦"按"依赖方向单向 + 外部可注入"定义，不按"数据流不直接流动"定义。**

### 6.2 施工纲要

| 编号 | 事项 | 落点 |
| --- | --- | --- |
| **P2-1** | **组合根外移**：新增 `apps/web/src/app/`；把 `ui/stores/workbench.ts` 迁为 `app/composition/workbench.ts`；`ui/` 只保留 `layout-store` / `telemetry-store` / `viewport-input` / `webgpu-probe` 与组件。**搬迁面必须覆盖**：`App.tsx`（:3–:12 导入 10 个 ui 模块、**:13 导入 `platform/desktop`**）、`main.tsx`（:4–:7）、`index.ts`（**12 处重导出**）、以及 **5 个直接导入 `src/ui/stores/workbench` 的单测文件**。**纯搬运 commit 与逻辑改动 commit 分离** | `apps/web/src/app/**`（新增）、`ui/stores/workbench.ts`、`App.tsx`、`main.tsx`、`index.ts`、5 个单测 |
| **P2-2** | **组件去平台化**：`isTauriDesktop()` 在组件层的调用只剩 **4 处 / 3 个文件**——`TopBar.tsx:265`、`LeftPanel.tsx:648`、`OscilloscopeDock.tsx:72` 与 `:113`——改为 `store.capabilities()` 信号（`nativeFileDialog` / `oscPopout` / `nativeSweep`）。**`DetachedOscilloscopeApp.tsx` 是另一回事**：它既不调 `isTauriDesktop()` 也不接收 `store`（`main.tsx:11-16` 刻意在副屏窗口跳过 `getWorkbenchStore()`，避免重复分配 6000 帧缓冲），而是直接导入 `createDetachedOscilloscopeController` → **改为由组合根注入 controller / factory prop** | 3 个组件 + `DetachedOscilloscopeApp.tsx` + 组合根 |
| **P2-3** | **domain 去 runtime**：`domain/sweep/controller.ts:33-36` 的 3 个值导入 + 1 个类型导入改为注入（`sweepClientFactory` / `loadBindings` 已有缝）；默认实现（`WasmSweepWorkerAdapter` / `SweepWorkerPool` / `createPhysicsWorkerClient`）移到组合根 | `domain/sweep/controller.ts`、`app/composition/**` |
| **P2-4** | **domain 去 platform（需两个端口，不止 FileSink）**：`domain/export/poster.ts:4`（`isTauriDesktop` + `saveNativeBinaryFile`）、`domain/sweep/controller.ts:42`、以及 **`domain/replay/controller.ts:16-24` 实际导入 7 个符号**——`isTauriDesktop` / `openNativeReplayFile` / `pushOscLiveBatchBinary` / `pushOscFullSnapshotBinary` / `pushOscBaselineABinary` / `saveNativeBinaryFile` / `sendOscControl`。必须显式设计并注入 **`FileSink`**（文件读写）与 **`OscBridgePort`**（4 个跨窗二进制桥接 + `sendOscControl`）两个端口 | 3 个 domain 文件 |
| **P2-5** | **domain 去 ui**：`domain/export/poster.ts:3` 从 `ui/components/format` 值导入 `GRAVITY, formatLoad` → **把纯格式函数与物理常量下沉到 `domain/`**（`domain/format.ts` 或 `domain/rules/`），`ui/components/format.ts` 反向 re-export 保持现有 import 路径不变 | `domain/export/poster.ts`、`ui/components/format.ts`、`domain/**` |
| **P2-6** | **runtime 去 platform**：`runtime/worker-client.ts:7` 的 `isTauriDesktop` **并未用于 transport 探测**，只服务于 `getRuntimeMode()`（:11）与 re-export（:15）→ **把 `getRuntimeMode` + re-export 迁入 `app/`；若无外部调用则直接删除**。不需要"注入 transport 探测" | `runtime/worker-client.ts`、`app/**` |
| **P2-7** | **platform 去 ui / domain（类型导入）**：`platform/desktop/smoke-driver.ts:2` 的 `import type { WorkbenchStore }`（**P2-1 搬迁后会变成 `platform → app`**）与 `platform/desktop/detached-osc-controller.ts:23` 的 `import type { OscilloscopeViewModel }` → 提取最小接口（`WorkbenchSmokeHost` / 复用 `domain/replay/oscilloscope-view-model` 的类型出口）由组合根注入 | 2 个 platform 文件 |
| **P2-8** | **依赖门禁清零**：删除 P0-1 的 17 条白名单，门禁全绿 | `apps/web/test/layer-boundary-contract.test.ts` |
| **P2-9** | **UI 独立运行夹具（已裁决：纯浏览器 CDP harness）**：① 新增 `apps/web/test/browser/ui-harness.html` + `ui-harness.tsx`（参考 `apps/web/test/browser/wasm-browser.html`），用 mock view-model 渲染全部组件，**不加载 wasm / worker / renderer**；② 新增 `tools/verify-ui-harness.mjs`，用无头 Chrome CDP 驱动该页面，断言组件可渲染、契约 id 存在；③ **不修改 `apps/web/vitest.config.ts`、不引入 `happy-dom` / `jsdom`**——因此 **P3/P4 的所有组件级 DOM 断言必须走 CDP harness，不能写成 vitest 单测**（当前 8 行 vitest 配置会让 SolidJS 落入 SSR 构建） | `apps/web/test/browser/ui-harness.html`、`apps/web/test/browser/ui-harness.tsx`、`tools/verify-ui-harness.mjs` |

### 6.3 约束（本计划最关键的一组）

- **不得为"纯粹"给遥测加抽象层**：`syncTelemetryFromBuffers` 的 `batch()` 与零分配路径**一字不改**。`v5.4` §13：纯遥测 Signal 段 `median <= 0.15 ms` / `p95 <= 0.35 ms`。**不要引入不可变快照 / selector 层 / 事件总线。**
- **Store 契约增量清单（分期）**——`workbench-contract.test.ts` 锁定 **104** 个顶层 key，而 `workbench.ts:1298` 用 `...layout` 把 `layout-store` 全量展开到顶层，因此**任何 `layout-store` 新增信号都会成为顶层 key**：

  | 期 | 新增顶层 key | 说明 |
  | --- | --- | --- |
  | **P2** | `capabilities` | 平台能力信号（`nativeFileDialog` / `oscPopout` / `nativeSweep`） |
  | **P3** | `leftPanelWidth` / `rightPanelWidth` / `oscDockHeight` + 各自 setter | 面板与示波坞尺寸（来自 `layout-store`，经 `...layout` 展开） |
  | **P4** | 全局 A/B 基准信号（如 `globalBaseline` / `setGlobalBaseline` / `clearGlobalBaseline`） | 见 P4-F |

  **每期必须同步更新 `EXPECTED_STORE_KEY_KINDS` 并在 PR 描述中显式声明**。除该清单外，store 对外形状零变化；不改 telemetry key 列表、不改 osc controller key 列表。
- **不新增任何 devDependency**（含 `happy-dom` / `jsdom` / ESLint）：P2-9 走纯浏览器 CDP harness。
- 不改 `window.__FS01_*` 全局（测试端口，非层间耦合）。
- 不改任何 DOM id / class / `data-*`。
- 逻辑改动与 `git mv` 严格分离。

### 6.4 验收

- `pnpm -r typecheck && pnpm -r test && pnpm -r build` + 5 个 CDP 门禁全绿。
- **依赖方向门禁零违规**（白名单已删），且 `app/` 为唯一允许跨层的目录。
- UI harness smoke 通过（组件在无 wasm/worker/renderer 下可渲染）。
- 性能复测：纯遥测段 `median` / `p95` **不退化**（这是"不加抽象层"约束的验证）。
- `workbench-contract.test.ts` 全绿（含 P2 的 `capabilities`）。

### 6.5 风险与回滚

- **风险（本期最高）**：`domain/sweep/controller.ts`（1,208 行）与 `domain/replay/controller.ts`（1,336 行）是 `verify-r4-sweep`（23 处 `__FS01_` 引用）与 `verify-r4-oscilloscope`（29 处）的重点，且 replay 需新增 `OscBridgePort` → **先加"注入后行为等价"单测再改**（现有 `sweep-controller.test.ts` / `replay-controller.test.ts` 可扩展）。
- **风险**：`capabilities` 触发契约测试失败 → 属预期，同步改测试。
- **风险**：P2-9 走 CDP harness 意味着**组件级 DOM 断言不进 `pnpm -r test`**，存在"忘了跑"的漏检风险 → 必须把 `tools/verify-ui-harness.mjs` 挂进 `ci:r4` 串行链（见 §10）。
- **回滚**：P2-1（搬运）与 P2-2～P2-7（注入）分开提交；搬运可纯 `git mv` 回退。

---

## 7. P3 · 布局骨架

### 7.1 目标

视口优先、面板与示波坞可调、3D 标签降噪。**不改信息内容与文案、不改断点取值、维持浮层布局。**

### 7.2 施工纲要

| 编号 | 事项 | 落点 |
| --- | --- | --- |
| **P3-1** | **面板可调（CSS 变量驱动）**：`layout-store.ts` 新增 `leftPanelWidth` / `rightPanelWidth`（默认 **300**，范围 260–420）+ 拖拽手柄 + 持久化。**必须通过 CSS 变量 `--left-panel-w` / `--right-panel-w` 驱动 `width`，不得给 `<aside>` 写内联 `width`**——`responsive.css:12-53` 在 `<=1360px` 与 `<=980px` 限定面板宽，内联宽度会让持久化的 420px 在窄屏横向溢出；**`@media (max-width: 980px)` 下不得消费该变量** | `ui/stores/layout-store.ts`、`panels.css`、`responsive.css`、`LeftPanel.tsx`、`RightPanel.tsx` |
| **P3-2** | **示波坞可调（覆写 CSS 变量）**：新增 `oscDockHeight`（默认 **220**，范围 160–420）+ 拖拽 + 持久化。**必须在 `.workbench-root` 上通过内联 style 覆写 CSS 变量 `--osc-dock-h`，不得给 `.osc-dock` 直接写 `style={{ height }}`**——该变量有 **4 个消费者**：`.has-osc-dock .panel`（`oscilloscope.css:13`）、`.has-osc-dock .bottom-bar`（:17）、`.has-osc-dock .toast`（:21）、`.osc-dock` 自身高度（:30） | `layout-store.ts`、`OscilloscopeDock.tsx`、`oscilloscope.css` |
| **P3-3** | **视口优先（维持浮层）**：**裁决：维持现有浮层布局**——`.viewport-host` 已是 `position: absolute; inset: 0` 全屏、侧面板为绝对定位浮层，折叠时视口本就占满且**不触发 `ResizeObserver`**（`workbench.ts:560-569`）。本期只做：调低面板默认宽度（348/332 → 300）、调整 `bottom-bar` 与 `global-health-bar` 使其不遮挡视口中心。**不改流式挤压**（改流式后拖拽会连续触发 `renderer.resize()`，WebGPU/WebGL2 swapchain 重建有 `long task > 0` 风险） | `layout.css`、`panels.css` |
| **P3-4** | **3D 标签 2D 近邻 hover（不加 Raycaster）**：现状 `view.showLabels` **默认 `false`**（`defaults.ts:133`），开启后 `telemetry-store.ts:165-184` 仅投影 6 个锚点（`cg/cop/FL/FR/RL/RR`），`labels3D` 元素 key 集被 `workbench-contract.test.ts:471-473` 锁死为 `['id','title','visible','x','y']`，且 `packages/renderer` **零 Raycaster**。做法：**在 `ViewportOverlay` 内基于 6 个已投影屏幕坐标做轻量 2D 鼠标近邻 hover**（仅 `showLabels` 开启时生效），hover 状态留在组件本地，**不动 `Label3DSignal` 契约、不跨仓加拾取**；标签改细线引出 + 极小字 | `ViewportOverlay.tsx`、`layout.css`、`telemetry-store.ts`（仅读取，不改契约） |
| ~~P3-x~~ | ~~断点重定~~ | **冻结**：移动端范围外，不改 `breakpoints.ts` / `responsive.css` 取值（见 §0.2、§0.3） |

### 7.3 约束

- **持久化直接复用 `domain/persistence/storage.ts`**（P2 已完成解耦，`ui → domain` 为合法方向），但必须**新增独立的 layout 持久化分组与 schema 版本**，不得污染五层配置（spec/setup/condition/input/view）的迁移路径。
- **不改 `data-panel-tab` 的三个取值**（`dom-contract.test.ts` 断言必须仍含 `setup` / `condition` / `view`）。
- **不改四档断点取值**（1360 / 1080 / 980 / 680）与 `responsive.css` 媒体查询；800px 抽屉行为门禁必须保持绿。
- 不改任何 id / 契约 class / `data-*`。
- **拖拽不得引入 layout thrash**：手柄用 pointer 事件 + `requestAnimationFrame` 节流；面板内容区加 `contain: layout paint`——**但需确认不裁剪内部弹出菜单与 tooltip**（`panel-scroll` 是工具引用的契约 class）。
- ResizeObserver 触发的 canvas resize **必须走既有 renderer resize 路径**，不得新增 `canvas2dTextureUploads`（`= 0` 红线）。
- 不改信息内容与文案（留给 P4）；允许 P3 结束时右面板因变窄（348 → 300）出现滚动条，由 P4 解决。

### 7.4 验收

- 桌面两档截图（≥1440 / 1280）+ 5 个 CDP 门禁全绿（**含 800px 抽屉行为断言不变**）。
- 新增 vitest 单测（纯逻辑、无 DOM）：拖拽边界值、持久化读写与 schema 版本迁移。
- 新增 **CDP harness 断言**（`tools/verify-ui-harness.mjs`，见 §6.2 P2-9）：**`--osc-dock-h` 覆写后 4 个消费者同步生效**、**≤980px 下不消费面板宽度变量**。
- 拖拽期间 `long task === 0`；纯遥测段性能不退化。
- `breakpoints-contract.test.ts`（P0-3）全绿。

### 7.5 风险与回滚

- **风险**：面板变窄（348 → 300）导致密集内容溢出 → 本期只调骨架不调内容，显式接受滚动条，由 P4 解决。
- **风险**：`contain: layout paint` 裁剪弹出层 → 逐个组件确认，必要时只加 `contain: layout`。
- **回滚**：P3-1/P3-2（可调）、P3-3（视口优先）、P3-4（标签 hover）各自独立提交。

---

## 8. P4 · 信息层级重排

### 8.1 目标

按"用户要回答的问题"重排信息架构；参数与响应成对；**全局 A/B 提升为一等公民**。**拆 6 个独立 PR。**

### 8.2 施工纲要（6 个独立 PR）

| PR | 事项 | 要点 |
| --- | --- | --- |
| **P4-A** | **顶栏瘦身** | 7 个动作 → 3–4 个 + 溢出菜单；播控条瘦身；`topbar-stat`（总法向 / 前轴占比）移至右面板顶部。**常驻主栏白名单（CDP 会直接 `getElementById().click()`，不得进溢出菜单）**：`btnOscToggle`、`btnCarpetToggle`、`btnSelfTest`、`btnToggleControls`、`btnToggleTelemetry`、`btnTopSimToggle`、`btnTopStepBack`、`btnTopStepForward`、`btnTopReplayLive`、6 个 `[data-playback-rate]`。**可进溢出菜单的只有 `btnScreenshot` 与 `btnTopOpenSetup`**。**溢出菜单必须用 CSS 显隐（`hidden` / `display`）而非 `<Show>` 条件挂载**，否则关闭态下 id 从 DOM 消失、门禁直接挂 | 
| **P4-B** | **左面板：参数 + 静态响应成对** | 按调校意图分组（**平衡 / 刚度与阻尼 / 轮胎 / 几何**），主次两档视觉；**每个参数下方显示其静态响应**。**响应只能订阅低频的 `staticFeatures()`**（仅配置变更时刷新，对 60 Hz 热路径零开销）——`telemetry-store.ts:254-322` 的 `fs01-ui-telemetry` 计时包裹了整个 Solid `batch()`，**所有订阅 `telemetry.*` 的响应式 DOM 更新都同步计入 `median <= 0.15 ms` 门禁**。**必须先列出 35 个滑块中哪些有静态响应、哪些没有**（不强求 35/35 都有响应行）。**物理示例须正确**：调 `wheelRateF`（前轴轮心率）改变的是**前侧倾刚度比**与**固有频率**，**不是** `frontWeightPct`（45.5% 是静态质心前后重量比，与轮心率无关）。**三个 Tab 都要覆盖**：`setup`（4 组）、`condition`（工况与激励）、`view`（显示）。**默认展开策略（兼顾入门）**：每组首屏默认展开主参数、次要参数折叠，**每组带一句中文说明**；专家可一键"全部展开" |
| **P4-C** | **右面板重排** | 顶部"一句话结论" + 三条横向条（静载前轴比 / 前轴刚度比 / 气动平衡）；四轮载荷改紧凑表格；细节默认折叠。**运动学曲线保持默认展开**（`KinematicsChart.tsx:26` `createSignal(true)`）——`verify-r4-workbench` 第 10 项只调 `setRightPanelOpen(true)` 就读 `#kinematicsCanvas` 像素（要求 `width>100 && height>80 && nonZeroAlpha>1000 && colorSum>100000`），`draw()` 在 `!open()` 时直接 return，**默认折叠必挂**；可缩减高度但**必须保持 canvas 高度 > 80px**。**2×2 呼吸摩擦圆不在右面板**（`RightPanel.tsx` 零命中），归 P4-D |
| **P4-D** | **示波坞控件分层** | 30+ 控件分主/次，次要进"设置"浮层；**2×2 呼吸摩擦圆在此**（`OscilloscopeView.tsx`）。**常驻白名单（CDP 直点）**：`btnOscPinA`、`btnOscCompareToggle`、`btnOscClearA`、`btnOscReturnLive`、6 个 `[data-osc-channel]`、`#oscWaveformCanvas` / `#oscFrictionCanvas`（`verify-r4-oscilloscope.mjs:165-188` 会对 `#oscFrictionCanvas` 执行 `readPixels` 非空白检查）。同样**用 CSS 显隐而非 `<Show>`** |
| **P4-E** | **底栏只留异常** | 常驻徽标（`BOTTOM / LIFT / LOCK / HOLD`）全删，仅异常时出现 + 中文解释；`WebGPU / SAB / FPS / Hz` 收进可展开"诊断"面板。**`#healthBar` / `#healthDot` / `#healthSolverText` / `#healthBackend` / `#healthTransport` / `#healthFps` 为 DOM 契约 id，必须保留**（可改显隐，不可移除） |
| **P4-F** | **全局 A/B 基准（独立 PR）** | 新增全局基准数据模型与锁存入口（store 顶层新增信号，见 §6.3）。现有 `oscilloscope.baselineA` **只保存波形时序与 6 项统计 KPI，不覆盖 `StaticFeatures` 与右面板 13 项实时标量** → 必须新建覆盖两者的基准快照。**所有 delta 节点必须包在 `<Show when={globalBaseline()}>` 内**，未锁基准时零订阅开销（60 Hz 热路径）。锁存入口放右面板顶部（与"一句话结论"同区） |
| **P4-G** | **引导层（兼顾入门）** | ① 左面板顶部"预设"入口（复用现有 `CHASSIS_PRESETS` / `MANEUVER_SETUP_PRESETS`）；② **参数物理含义 tooltip——需新建数据，不是纯渲染**：`ui/components/param-metadata.ts` 的 `ParamSliderMetaBase` 只有 `label` / `note?` / `resetLabel?`，**没有 `desc`**。实测 35 个滑块：`label` 35/35，`note` 仅 5 处且都是单位或方向提示（`brakeBias` = `Brake Bias`、`frontWeightPct` = `CG 纵向位置`、`steerDeg` = `实时输入`、`targetLatG` = `正右 / 负左`、`surfaceGrip` = `μ`），`resetLabel` 仅 `targetLatG` 1 处——**没有一条是物理含义解释**。`desc` 字段只存在于 `ViewToggleMeta`（12 个显示开关，如 `showLabels` 的"无模糊轻量 HUD 实时数值标签"），与滑块无关。**本 PR 需为 `ParamSliderMetaBase` 新增可选 `desc?: string`，并为 35 个滑块逐条补写中文物理含义文案**（单位、影响方向、典型调校意图），tooltip 只是渲染层；**主要成本是 35 条文案的撰写与物理正确性校对**（`desc` 设为可选以保持既有元数据与调用方类型兼容）；③ 右面板"一句话结论"可展开为自然语言解释。**约束：只增加解释，不增加必填步骤、不隐藏专家能力、不牺牲密度** |

### 8.3 约束（本计划最硬的一组）

- **13 个右面板 parity id 必须保留**：`dynHeave` / `dynRoll` / `dynPitch` / `dynYawRate` / `dynRhF` / `dynRhR` / `loadFL` / `loadFR` / `loadRL` / `loadRR` / `dynSpeedKph` / `dynAeroDown` / `dynAeroDrag`。
  **其 `textContent` 的第一个数字必须仍是该物理量**——`parseNum` 的实现是：读 `textContent` → `\u2212` 替换为 `-` → 去逗号 → `trim` → **正则取首个 `[+-]?\d+(\.\d+)?`**。
  **因此：delta（如 `+120`）必须放在兄弟元素，不能放在数值元素内部的前面**；单位可保留在数值之后。这是 P4-B / P4-C / **P4-F** 设计的硬约束。
- **35 个 ParamSlider id 与 `${id}Out` 约定全部保留**。"折叠次要参数"**只能折叠可见性，不能从 DOM 移除**；若确需移除，必须同步改 `dom-contract.test.ts` 的 `PARAM_SLIDER_IDS`。
- **`data-panel-tab` 必须仍含 `setup` / `condition` / `view` 三个值**（`dom-contract.test.ts` 断言）。**新的分组只能作为 tab 内的二级分组，不能替换 tab 取值。**
- `data-playback-rate` 与 6 档倍速 `[0.05, 0.1, 0.25, 0.5, 1, 2]` 不变；`data-osc-channel` 6 组 `loads/ride/forces/speed/aero/tires` 不变。
- `carpet-colorbar-gradient` 保持**垂直**渐变（禁止 `to right`）。
- **不改任何数值语义、不改求解路径**；parity 阈值（heave ≤0.15 / roll ≤0.02 / pitch ≤0.02 / yawRate ≤0.15 / rhF·rhR ≤0.15 / loadsMax ≤1.5 / speed ≤0.15 / downforce·drag ≤1.5）不变。
- 不改断点与 800px 抽屉行为；不改 `#kinematicsCanvas` 的默认展开状态。

### 8.4 验收

- **每个 PR 独立**通过 `pnpm -r typecheck && pnpm -r test && pnpm -r build` + 5 个 CDP 门禁 + 截图审阅。
- P4-B / P4-C / P4-F 额外确认 `verify-r4-workbench` 的 parity 断言全绿（`diffs` 阈值不变）与 `e2e/kinematics-canvas-drawn` 全绿。
- 新增 **CDP harness 断言**（不进 vitest，见 §6.2 P2-9）：**"数值元素与 delta 元素分离"**（防止后续把 delta 塞进 parity 元素）；**"溢出菜单/设置浮层关闭态下契约 id 仍在 DOM"**。
- P4-F 额外确认：未锁基准时 delta 节点不订阅（纯遥测段 `median` / `p95` 不退化）。
- 全部 PR 完成后统一审阅一次视觉一致性。

### 8.5 风险与回滚

- **风险**：右面板重排最易破坏 parity 门禁 → 先写分离单测再改布局。
- **风险**：P4-A/P4-D 的浮层化会移除 DOM 节点 → 强制 CSS 显隐 + 契约 id 存在性单测。
- **风险**：P4-B 响应行订阅 `telemetry.*` 会打爆 0.15 ms 门禁 → 只允许订阅 `staticFeatures()`。
- **风险**：7 个 PR 之间可能出现视觉不一致 → 每个 PR 只改一个区域，其余区域不动。
- **回滚**：7 个 PR 各自独立回滚。

---

## 9. P5 · 收口与基线重录

### 9.1 施工纲要

| 编号 | 事项 |
| --- | --- |
| **P5-1** | `npm run docs:capture` 重录 17 张截图；更新根 `README.md` 与 `docs/README.md` 中的截图引用 |
| **P5-2** | 更新 `docs/README.md` 索引；把本计划状态从"草案"改为"已收口"，回填 §1 各表的目标值实测结果 |
| **P5-3** | 跑全量 `npm run ci`（parity / wasm / r2 / r3 / r4 / r5） |
| **P5-4** | 清理：删除 P0 白名单残留、临时脚本、feature flag、`.tmp-review/ui-baseline/` |
| **P5-5** | 产出收口报告：token 计数前后对比、依赖违规 17 → 0、store key 104 → N、门禁数据、截图清单 |

### 9.2 约束

- **不夹带任何新功能**。
- 不改动 `contracts.v5-nextgen.md`；若确需变更，必须先升版本（`v5.5`）并按其 §14 迁移规则执行。

### 9.3 验收

- `npm run ci` 全绿。
- 17 张截图与文档一致；`docs/README.md` 索引包含本计划且状态正确。

---

## 10. 全局验证命令

每期每个 PR 至少保持以下全绿（沿用"物理、运行时、界面的改动不混在同一提交"的纪律）：

```bash
# 基线（每期必跑）
pnpm -r typecheck && pnpm -r test && pnpm -r build
npm run ci:r4:workbench
npm run ci:r4:oscilloscope
npm run ci:r4:sweep
npm run ci:r5:pwa
npm run ci:r5:desktop

# P0 起新增（P0-1/P0-2/P0-3 写进 apps/web/test/，随 pnpm -r test 自动阻断；
#            如需独立命令，在根 package.json 注册 ci:ui:deps / ci:ui:tokens）
node tools/ui-baseline-report.mjs   # 基线计数复现（P0-5）

# P2 起新增（组件级 DOM 断言的唯一入口，必须挂进 ci:r4 串行链）
node tools/verify-ui-harness.mjs    # 纯浏览器 CDP harness（无 DOM 环境依赖）

# P5 收口
npm run ci
npm run docs:capture
```

> **注意**：`pnpm -r lint` 在当前任何子包都不存在（根仓仅 5 个 devDependencies，无 ESLint）。本计划**不引入 `lint` 脚本**，依赖方向与 token 纪律一律以 `apps/web/test/*` 单测形式随 `pnpm -r test` 阻断。

---

## 11. 待决事项与决策台账

### 11.1 待决

**无。** 三项待决已于 `v3` 全部裁决，见 §11.2。

### 11.2 已裁决事项

| 事项 | 裁决 | 理由 |
| --- | --- | --- |
| **UI 解耦的期号** | **P2**（Token 基线之后、布局骨架之前） | 布局骨架要加拖拽与持久化，解耦后 `ui → domain` 合法，可直接复用 `domain/persistence/storage.ts`；且 P4 重写组件时已面向 view-model 契约 |
| **移动端** | **不在本计划范围** | 因此 P3 不重定断点（该期原最高风险项消失），P4 不含移动端信息集 PR；800px 抽屉行为门禁保持不变即自动满足 |
| **断点取值** | **冻结**（1360 / 1080 / 980 / 680 不改） | 移动端范围外的直接结果；P0-3 仅补防漂移断言 |
| **运动学曲线默认状态** | **保持默认展开**（可缩高度，但 canvas 高度必须 > 80px） | `verify-r4-workbench` 第 10 项只调 `setRightPanelOpen(true)` 就读像素，不点击展开 `<details>`；默认折叠必挂。改门禁的收益不抵风险 |
| **P3 布局模式** | **维持浮层**（不改流式挤压） | `.viewport-host` 已是全屏绝对定位、面板为浮层，折叠时视口本就占满且不触发 ResizeObserver；改流式后拖拽会连续触发 `renderer.resize()`，WebGPU/WebGL2 swapchain 重建有 `long task > 0` 风险 |
| **全局 A/B 归属** | **独立 PR（P4-F）** | 跨右面板 + 示波坞 + 底栏，不属于任何单一区域；且 delta 节点必须包在 `<Show when={globalBaseline()}>` 内以避免 60 Hz 热路径开销 |
| **依赖/token 门禁实现** | **零依赖单测脚本**（不引入 ESLint / stylelint / dependency-cruiser） | 根仓仅 5 个 devDependencies；写进 `apps/web/test/` 可随 `pnpm -r test` 自动阻断，无需另维护 `lint` 脚本 |
| **静态视觉稿** | **编入 P1-0 作为硬关卡** | 避免在 3,498 行 CSS 上赌方向；2 档按钮高度、300px 窄面板、220px 示波坞需一次性对齐 |
| **3D 标签 hover** | **`ViewportOverlay` 内 2D 屏幕近邻**（不加 Raycaster） | `packages/renderer` 明确零 Raycaster；`showLabels` 默认 false；`labels3D` key 集被契约锁死 |
| **P2-9 测试环境** | **纯浏览器 CDP harness**（不引入 `happy-dom` / `jsdom`、不改 `vitest.config.ts`） | 零新增依赖；代价是组件级 DOM 断言不进 `pnpm -r test`，必须把 `tools/verify-ui-harness.mjs` 挂进 `ci:r4` 串行链（见 §10） |
| **目标用户定位** | **兼顾入门**（专家基线 + 轻量引导层） | 新增 **P4-G 引导层**（预设入口 / 参数 tooltip / 状态解释），P4 由 6 PR 增至 7 PR；**`param-metadata.ts` 的 35 个滑块无 `desc` 字段（`desc` 只属于 12 个显示开关），tooltip 需新增 `desc?: string` 并补写 35 条物理含义文案，主要成本在文案而非渲染**；**不牺牲密度、不增加必填步骤** |
| **P1-7 色板对齐** | **`@fs01/oscilloscope` 导出调色板常量 + `apps/web` 组合根注入** | 单一真源；只新增导出、不改渲染算法与性能路径（示波器 `p95 <= 2.0 ms` 红线）；`apps/web` 内不得散落绘制库内部色值 |

---

## 12. 与既有计划的边界

| 计划 | 状态 | 与本计划的关系 |
| --- | --- | --- |
| [`ui-refactor-plan.md`](ui-refactor-plan.md) | 已收口（`main @ f115da1`） | 解决**代码结构 slop**（god store、示波器双实现、CSS 单文件、组件内业务逻辑）。本计划解决**视觉 slop + 依赖方向 + 布局与信息层级**，不重复其已闭环项 |
| [`repo-structure-reorg-plan.md`](repo-structure-reorg-plan.md) | Wave 0 + Wave 1 已收口；Wave 2/3 冻结 | 提供四域切分（`runtime/domain/platform/ui`）与双契约护栏。本计划 P2 在其基础上**新增 `app/` 组合根层**并补齐依赖方向门禁 |
| [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) | 生效中（`v5.4`） | §13 定量门禁为本计划冻土区；本计划不修改契约 |
| [`DESIGN.md`](../../DESIGN.md) §23 | `0.9.0+` 扩展口冻结 | 本计划不触碰物理与扩展口 |
