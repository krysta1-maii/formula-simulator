# FS-01 Web 工作台 UI 层重构：问题清单与施工建议

| 项目 | 内容 |
| --- | --- |
| **审阅范围** | `apps/web/src`（组件层、`stores/workbench.ts`、`styles/workbench.css`、`desktop/DetachedOscilloscopeApp.tsx`）及其与 `tools/verify-r4-*.mjs`、`tools/verify-r5-*.mjs`、`apps/desktop/src-tauri` 的耦合面 |
| **调查方式** | 静态代码调查（只读）。**未执行**构建、单元测试或浏览器门禁；`apps/web/dist/` 为旧构建产物，不作为证据 |
| **契约基线** | [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md)（现行 `v5.4`）§13 定量门禁；[`DESIGN.md`](../../DESIGN.md) §23 `0.9.0+` 扩展口冻结 |
| **代码基线** | 审计起点 `v0.8.0` 次世代收口主线（`7bf1984`）；**承接落地基线 `main @ f115da1`**（由 [`repo-structure-reorg-plan.md`](repo-structure-reorg-plan.md) Wave 0 + Wave 1 承接执行） |
| **状态** | **已由 Wave 1 承接落地并收口（`main @ f115da1`）**。**A 档 + B 档（校准版）+ C-1 / C-3** 已全量落地并通过全链路门禁与 17 张视觉回归；**C-2（全量 i18n）与 C-4（全量 DOM `id` → `data-testid` 迁移）明确否决**；原 B-2 经 SolidJS 信号模型校准后按需保留。下文 §1–§4 保留 `7bf1984` 原始静态审计记录，闭环台账见 §5 |

---

## 0. 结论摘要

> **执行收口结论（`main @ f115da1`）**：本提案中的核心减债项（**A-1 / A-2 / A-3、B-0 / 校准版 B-1 / B-3、C-1 原生 CSS 分文件与 token 化、C-3 统一 `useFocusTrap`**）已由 [`repo-structure-reorg-plan.md`](repo-structure-reorg-plan.md) 的 **Wave 0（`8a0203e`）+ Wave 1（`f115da1`）** 完整落地并通过全部 CDP 门禁与 17 张截图视觉回归。**C-2（全量 i18n 文案抽离）** 与 **C-4（全量 DOM `id` 迁移 `data-testid`）** 经评审明确否决；`UI-F01`～`UI-F16` 逐项闭环状态见 [§5 决策收口与问题闭环台账](#5-决策收口与问题闭环台账)。以下保留原始审计摘要作为基线记录。

UI 层的核心问题**不是组件写法粗糙，而是三处结构性错位**：状态层是一个 2098 行的 god store，视图层存在两套示波器实现，样式层没有单一真源。

但这套代码被 `v5.4` 性能门禁与 CDP 验收脚本钉得很死，因此本次重构的第一原则是 **内部自由、外部契约不动**：组件层可以自由重写（14 个测试文件零组件导入），而约 50 个 DOM id、四个 `__FS01_*` window 全局与 store/osc/sweep 的对外方法名属于外部契约，改动必须同步修改验收脚本。

建议按 **A 档（零风险高收益）→ B 档（store 拆分，需护栏）→ C 档（需决策）** 推进，其中 A 档可独立开工并独立验收。

---

## 1. 问题清单

### 1.1 结构性错位（P0）

| 编号 | 问题 | 证据 | 影响 |
| :---: | --- | --- | --- |
| **UI-F01** | **god store：六类职责挤在单文件** | `apps/web/src/stores/workbench.ts` 2098 行；72 处 `createSignal/createMemo/createEffect`；114 个顶层 `const`；对外返回对象 66 行；`oscilloscope.` 调用 34 处、`renderer.` 调用 18 处 | 五层配置与持久化、boot 流程、60 Hz 遥测信号、rAF 渲染循环、视口指针交互、示波/扫掠/桌面 IPC 编排互相纠缠，任何改动都要理解全部上下文 |
| **UI-F02** | **纯 UI 逻辑住在 store 里** | `bindViewportInteractions()`（`workbench.ts:970` 起，约 150 行）处理 pointerdown/move/up、pointer capture、canvas 光标 class 与焦点释放 | 视口交互无法独立测试与复用；组件无法自治 |
| **UI-F03** | **示波器双实现** | `components/OscilloscopeDock.tsx`(605 行) 与 `desktop/DetachedOscilloscopeApp.tsx`(619 行) 共用 **24 个完全相同的 class 名**（class token 交集实测），各自重写 JSX、坐标轴 overlay、游标读数、canvas 挂载与 ResizeObserver | 约 600 行重复；任何示波器 UI 改动必须改两处，漏改即产生主窗/副屏行为漂移 |
| **UI-F04** | **副屏窗口是"第二个 store"** | `DetachedOscilloscopeApp.tsx:66-84` 自带 **19 个本地 signal**（通道组、单位、游标、基线、摘要、摩擦圆状态等），并自行实现 `fmtCompact/fmtSigned/deltaClass`（`:33-54`，与 `OscilloscopeDock.tsx:20-41` 逐字相同） | 示波器状态在主窗与副屏各有一份真源；`format.ts` 存在第三份带符号格式化实现，三份零值符号行为不一致 |

### 1.2 组件层债务（P1）

| 编号 | 问题 | 证据 | 影响 |
| :---: | --- | --- | --- |
| **UI-F05** | **LeftPanel 手写重复** | `components/LeftPanel.tsx` 1345 行：35 个手写 `<ParamSlider>`（`:245-1024` 区间逐个手写 `min/max/step/defaultValue/format`）+ 12 个结构相同的 `switch-row`（`:1099-1296`）+ 3 个 `mini-check` | 新增参数需复制粘贴；区间与默认值散落 |
| **UI-F06** | **区间/默认值三源并存** | 区间：`persistence/defaults.ts:273/288/308`（`SPEC/SETUP/CONDITION_NUMERIC_RANGES`）；默认值：`components/format.ts:54` `PARAM_DEFAULTS` 与 `defaults.ts:71` `RIG_DEFAULTS` | 同一参数的范围与默认值可能在三处漂移 |
| **UI-F07** | **组件内实现业务逻辑** | 工况配平阈值（`LeftPanel.tsx:109-128`，20/40 km/h、0.2 G→1.6 G）；机械/气动平衡判定（`RightPanel.tsx:27-38`，±2.5/±1.5）；**前轴载荷占比在 `TopBar.tsx:38-42` 与 `RightPanel.tsx:47-50` 重复实现**；倍速档位循环（`TopBar.tsx:44-59`）；低速扫掠告警（`SweepModal.tsx:96-100`） | 业务规则无法单测；重复实现会漂移 |
| **UI-F08** | **整 store 注入，无细粒度订阅** | 9/10 组件 props 仅为 `store: WorkbenchStore`（`LeftPanel.tsx:16`、`TopBar.tsx:7`、`SweepModal.tsx`、`RightPanel.tsx:6` 等）；直接消费的 store 成员数：`SweepModal` 48 > `TopBar` 34 > `LeftPanel` 31 > `RightPanel` 13 | 组件依赖面不可见，重构无法判断影响范围 |
| **UI-F09** | **键盘与焦点处理分散且不一致** | 键盘处理 6 处：`App.tsx:41-125`（全局）、`LeftPanel.tsx:95-107`、`OscilloscopeDock.tsx:79-94`、`ParamSlider.tsx:98-104/121-132`、`SelfTestModal.tsx:47-67`、`SweepModal.tsx:61-77`；焦点陷阱 selector 不一致（`SelfTestModal.tsx:8-9` 用 `[href]`，`SweepModal.tsx:20-21` 用 `a[href]`），挂载点一个在外层 dialog 一个在 card | 快捷键与焦点行为难以统一演进 |
| **UI-F10** | **副屏无障碍降级** | `DetachedOscilloscopeApp.tsx:514` canvas 无 `role/tabIndex/aria-label`（对比 `OscilloscopeDock.tsx:355-365`）；tab 无 `tabIndex/aria-controls` 与方向键支持（对比 `OscilloscopeDock.tsx:139-148`） | 副屏窗口键盘/读屏体验与主窗不一致 |

### 1.3 样式与文案（P1 / P2）

| 编号 | 问题 | 证据 | 影响 |
| :---: | --- | --- | --- |
| **UI-F11** | **样式无单一真源** | `styles/workbench.css` 3581 行单文件、458 个类选择器、32 个变量；**7 组零引用死规则**（`is-placeholder`、`placeholder-tag`、`proj-label`、`part-label`、`tool-btn-accent`、`panel-foot-4`、`trim-status`，CSS 有规则而 TSX 零引用）；`ViewportOverlay.tsx:72/87/102/117` 使用的 `load-label` **无任何 CSS 规则**；`main.tsx:2` 与 `App.tsx:3` 重复导入同一 CSS | 死规则与幽灵 class 并存，样式改动无法判断安全性 |
| **UI-F12** | **z-index 无体系** | 13 处裸值（1 / 2 / 6 / 25 / 30 / 35 ×2 / 36 / 40 / 42 / 60 / 80 / 90）散落全文件；`.osc-dock`=36 与 `.bottom-bar`=35 仅差 1 | 层叠冲突靠记忆规避 |
| **UI-F13** | **响应式断点双写 + 过期注释** | JS：`workbench.ts:146-147`（`EXCLUSIVE_PANEL_MAX_WIDTH = 1360`、`MOBILE_DRAWER_MAX_WIDTH = 980`）；CSS：`workbench.css:2493`(1360) / `:2511`(1080) / `:2521`(980) / `:2550`(680)，另有 `:3163`、`:3175`、`:3192`、`:3565` 四处组件级媒体查询；`workbench.ts:292` 与 `:1244` 注释仍写"1280px"，与常量 1360 不一致 | 布局语义在 JS 与 CSS 各有一份；680/1080 只存在于 CSS |
| **UI-F14** | **内联样式魔法值** | 34 处 `style={{...}}`：`ViewportOverlay.tsx` 6、`RightPanel.tsx` 6、`OscilloscopeDock.tsx` 5、`DetachedOscilloscopeApp.tsx` 5、`SelfTestModal.tsx` 4、`SweepModal.tsx` 4、`KinematicsChart.tsx` 3；`DetachedOscilloscopeApp.tsx:430-436` 的 `position:fixed;inset:0` 与 `workbench.css:2633` `.is-detached-window` 重复 | 主题变量体系被绕过 |
| **UI-F15** | **文案无集中层** | 400+ 中文串直接写在 JSX（`LeftPanel` 约 168 处、`TopBar` 约 65、`SweepModal` 约 66、`OscilloscopeDock` 约 63、`RightPanel` 约 63） | 若 `0.9.0+` 有多语言计划，现在改动成本最低 |
| **UI-F16** | **过期注释与占位残留** | `workbench.ts:287` 注释 `// Future R4-2 / R4-3 workbench slots (clean placeholders for TopBar).`，而 R4-2/R4-3 已实现（`workbench.css:2585`、`:3201`）；配套 `is-placeholder`/`placeholder-tag` 死规则见 UI-F11 | 误导后续读者以为功能未落地 |

> 备注：`OscilloscopeDock.tsx:585` 的 `is-detached-placeholder` 是副屏运行期间主窗的真实替身条，**不是**死代码。

---

## 2. 外部契约与安全边界

**这是本次重构最容易被忽略的前提。** 以下项目改动即会挂 CI / 验收，必须保持或同步修改脚本。

### 2.1 外部契约（改动需同步修改验收脚本）

| 类别 | 内容 |
| --- | --- |
| **DOM id（约 50 个）** | 顶栏：`btnTopSimToggle`、`btnTopSimReset`、`btnTopStepBack`、`btnTopStepForward`、`btnTopSpeedDown/Cycle/Up`、`topReplayBadge`、`btnTopReplayLive`、`btnOscToggle`、`btnCarpetToggle`、`btnTopOpenSetup`、`btnSelfTest`、`btnToggleControls`、`btnToggleTelemetry`；左面板：`panelControls`、`presetOverrideBanner`、`btnRestoreUserSetup`、`wheelRateF`；右面板：`panelTelemetry`、`elasticCard`；视口：`viewport`；示波坞：`oscDock`、`btnOscReturnLive`、`btnOscPinA`、`btnOscClearA`、`btnOscCompareToggle`、`oscWaveformCanvas`、`oscFrictionCanvas`；扫掠：`sweepModal`、`sweepAxisX`、`sweepAxisY`、`sweepGridSize`、`sweepManeuver`、`sweepMetric`、`btnSweepRun`、`btnSweepCancel`、`sweepStaleBanner`、`carpetPlotCanvas`、`sweepHoverReadout`、`sweepApplyStatus`；其他：`selfTestModal`、`kinematicsCanvas`、`mobileScrim`、`toast` |
| **class / data 属性** | `inline-num-edit`（`ParamSlider.tsx:113`）、`osc-x-tick`、`osc-y-tick`、`carpet-colorbar-gradient`、`.panel-scroll`、`data-panel-tab`、`data-osc-channel`、`data-playback-rate` |
| **window 全局** | `__FS01_WORKBENCH__`、`__FS01_OSC__`、`__FS01_SWEEP__`、`__FS01_DESKTOP__`（`workbench.ts:2055-2098`，仅 `getWorkbenchStore()` 单例挂载）、`__FS01_BOOT__`（`workbench.ts:496`）、`__FS01_PWA__`（`pwa/register.ts:120`）及其字段 |
| **store / osc / sweep API** | 对外信号与方法名，含 `telemetry.frameSeq()`、`oscilloscope`、`sweep` 嵌套对象、`getLatestFrameBuffers()`、`resetTelemetryTiming()`、`syncTelemetryFromBuffers()`、`pullLatestFrame()`、`exportScreenshot()` 等 |
| **桌面跨语言契约** | `?window=oscilloscope` URL query（`src-tauri/src/osc_bridge.rs:675` ↔ `desktop/tauri-ipc.ts:83-86`）、窗口 label `oscilloscope`/`main`、`OSC_DETACHED_EVENT`；Rust 侧不读 DOM |
| **样式红线** | 全 `*` 元素 `backdrop-filter` 必须为 0；`.scene-wash`/`.grain`/`feTurbulence` 必须为 0（`verify-r4-workbench.mjs:1101-1102`、`verify-r4-sweep.mjs:1220`、`verify-r4-oscilloscope.mjs:1235`） |
| **性能门禁（`v5.4` §13）** | 主线程遥测同步段 `median <= 0.15 ms` / `p95 <= 0.35 ms`；`fs01-shell-ready p95 <= 220 ms`；示波器/Carpet CPU `p95 <= 2.0 ms`；20 轮 destroy/rebuild 的 DOM/listener 增量 = 0；3D 纹理路径 `canvas2dTextureUploads === 0`（2D 图表/文字层如 `#kinematicsCanvas` 豁免） |
| **PWA / 构建** | `public/sw.js` 模板占位符 `__FS01_PRECACHE_VERSION__`/`__FS01_PRECACHE_MANIFEST__`、`manifest.webmanifest` 路径、`index.html` 的 manifest link、`pwa/headers.ts` 的 COOP/COEP/CORP、SW 注册时序、`vite.config.ts:135-147` 要求的 6 项必需资源 |

### 2.2 纯内部（可自由重构）

- 组件内部结构、文件拆分与命名（`apps/web/src/components/*`、`desktop/DetachedOscilloscopeApp.tsx`）；
- store / controller 内部实现（对外形状不变的前提下）；
- CSS 组织方式（保留被扫描的类与元素）；
- `export/poster.ts` 内部绘制细节。

**有利条件**：`apps/web/test/*.ts` 共 14 个测试文件**无一导入组件**（`components`/`.tsx` 在 `apps/web/test` 命中 0），仅依赖 store / controller / persistence / wasm / desktop 的 API；`workbench-store.test.ts` 的 DOM 命中仅 3 处（`classList`、`querySelector`→fakeCanvas、`null`），不依赖真实 DOM 结构。

**注意**：`pwa-sw.test.ts` 读取真实文件 `public/sw.js`、`public/manifest.webmanifest` 并断言 `index.html` 的 manifest link 与 SW 注册参数，属文件路径级契约。

---

## 3. 施工建议

### A 档｜零风险高收益，建议先行开工

| 编号 | 事项 | 涉及文件 | 验收方式 |
| :---: | --- | --- | --- |
| **A-1** | 抽出共享 `OscilloscopeView`，Dock 与 Detached 收敛为"同一视图 + 不同数据源"；三份带符号格式化合并为 `format.ts` 单一实现 | `components/OscilloscopeDock.tsx`、`desktop/DetachedOscilloscopeApp.tsx`、`components/format.ts` | `ci:r4:oscilloscope` 全绿；主窗/副屏行为一致性人工比对；预期减少约 600 行 |
| **A-2** | `ParamSlider` 接管区间与默认值，由 `defaults.ts` 的 RANGES 单一来源驱动；35 个手写滑条改为声明式 schema + `<For>` | `components/LeftPanel.tsx`、`components/ParamSlider.tsx`、`components/format.ts`、`persistence/defaults.ts` | `ci:r4:workbench` 全绿；逐参数核对 min/max/step/default 未变；`LeftPanel` 目标降至 500 行量级 |
| **A-3** | 样式收口：删除 7 组死规则；z-index 收敛为 `--z-*` token；断点抽为单一常量模块并加断言测试；去掉 `main.tsx`/`App.tsx` 重复导入；补齐或删除 `load-label`；修正 `workbench.ts:292/1244` 过期注释 | `styles/workbench.css`、`stores/workbench.ts`、`components/ViewportOverlay.tsx`、`main.tsx`、`App.tsx` | `backdrop-filter` 扫描仍为 0；`ci:r4:*` 与 `ci:r5:*` 全绿 |

### B 档｜store 拆分，需先加护栏

| 编号 | 事项 | 说明 |
| :---: | --- | --- |
| **B-0** | **护栏先行**：为 store 返回对象加"key 集合快照"测试，锁住对外形状 | 拆分前必须完成；否则无法证明 API 等价 |
| **B-1** | 按职责切六个 slice：`config`（五层 + 持久化）、`telemetry`（60 Hz 信号 + `syncTelemetryFromBuffers`）、`render-loop`（rAF + renderer + labels3D）、`viewport-input`（`bindViewportInteractions` 迁出 store）、`layout`（面板/断点/抽屉）、`integrations`（osc / sweep / desktop IPC） | `syncTelemetryFromBuffers` 的 `batch()` 与零分配路径**不得改动**（`v5.4` §13：`median <= 0.15 ms` / `p95 <= 0.35 ms`） |
| **B-2** | 用 context + 细粒度 accessor 取代整 store 注入；组件只订阅所需 accessor | 顺带解决 UI-F08 的依赖不可见问题 |
| **B-3** | 组件内业务逻辑下沉：工况配平阈值、平衡判定、前轴载荷占比（去重）、倍速循环、低速扫掠告警 | 便于补单测 |

### C 档｜需先决策

| 编号 | 事项 | 取舍 |
| :---: | --- | --- |
| **C-1** | 样式体系是否迁移（CSS Modules / Vanilla Extract / Tailwind） | 现有 3581 行全局 CSS + class 字符串，且验收脚本扫描 class 与 `backdrop-filter`。**倾向不迁移**，只做 token 化 + 按组件分文件 |
| **C-2** | 是否引入 i18n / 文案集中层 | 若 `0.9.0+` 有多语言计划，现在成本最低；否则先抽文案常量 |
| **C-3** | 键盘与焦点是否统一（全局快捷键表 + 统一焦点陷阱 hook） | 收益中等，可与 B 档同批 |
| **C-4** | 是否把硬编码 DOM id 迁移到 `data-testid` | 一次性投资，之后组件可自由改名；需同步修改 `tools/verify-r4-*.mjs`、`tools/verify-r5-*.mjs`、`tools/capture-docs-nextgen.mjs` |

---

## 4. 明确不建议做的事

1. **不要更换 UI 框架或引入组件库**：Solid 的细粒度响应式正好契合 60 Hz 遥测信号，替换收益为负。
2. **不要把全局 CSS 整体迁移到 CSS Modules**：验收脚本对 class 与 `backdrop-filter` 的扫描会引入大量无意义的脚本同步成本；token 化 + 分文件已能覆盖大部分问题。
3. **不要在同一次改动里混入视觉/交互设计变更**：重构与改设计互相污染 diff，无法回滚定位。建议先冻结设计基线。
4. **不要在未加 B-0 护栏前拆 store**。
5. **不要触碰 `golden/v0.8.0` 物理基线与 `crates/` 物理核**：本次重构仅限 `apps/web`（必要时 `packages/*` 的纯 UI 侧）。

---

## 5. 决策收口与问题闭环台账

> 闭环基线：`main @ f115da1`（Wave 0 `8a0203e` + Wave 1 `f115da1` 全量门禁与 17 张视觉回归全绿）。

### 5.1 原始待决事项裁决结果

1. **目标定位**：**仅做结构与 UI 减债，不夹带视觉改版**（严格遵守“不混改视觉设计”原则），已按 [`repo-structure-reorg-plan.md`](repo-structure-reorg-plan.md) Wave 0 + Wave 1 排期全量收口（`7bf1984 → 8a0203e → f115da1`）。
2. **是否同步修改 `tools/verify-*.mjs`（原 `C-4`）**：**明确否决 `C-4`（DOM `id` → `data-testid` 迁移）**。大量 `id` 同时承载 `<label for>` 与 `aria-controls` 无障碍语义，保留全部外部 DOM `id` 契约并通过 W0-3 `apps/web/test/dom-contract.test.ts` 与 `workbench-contract.test.ts` 自动化守卫锁定。
3. **`C-1 / C-2 / C-3` 与 `B-2` 取舍**：
   - **`C-1`（采纳并落地）**：不迁 CSS Modules / Tailwind，拆分 3581 行单体样式为 7 个原生 CSS 模块文件并收敛 `--z-*` token（W1-1，`674c0cc`）。
   - **`C-2`（明确否决）**：`DESIGN.md` §23 `0.9.0+` 无多语言需求，不抽离 400+ 中文字符串，避免劣化 JSX 可读性。
   - **`C-3`（采纳并落地）**：抽出共享 `useFocusTrap.ts` 统一 `SelfTestModal` / `SweepModal` 焦点陷阱与恢复（W1-1，`19a1609`、`def47a3`）。
   - **`B-2`（校准保留）**：SolidJS 中传递 `store` 引用本身按细粒度信号订阅、无粗粒度重渲染问题，故不强推 Context 包装。

### 5.2 `UI-F01`～`UI-F16` 逐项闭环状态

| 编号 | 状态 | 承接落点与实绩（`main @ f115da1`） |
| :---: | :---: | --- |
| **UI-F01** | **已收敛** | W1-4（`763a2f1`、`def47a3`）：抽离 `viewport-input` / `telemetry-store` / `layout-store` / `webgpu-probe` 4 模块，`workbench.ts` `2,098 → 1,384` 行（接线后 1,386 行）；零分配 `batch()` 遥测实测 `0.085 ms / 0.33 ms`，W0-3 契约测试锁定对外形状 |
| **UI-F02** | **已解决** | W1-4（`763a2f1`）：`bindViewportInteractions()` 迁至 `ui/stores/viewport-input.ts`，补 609 行独立单测 `viewport-input.test.ts` |
| **UI-F03** | **已解决** | W1-3（`054bc7e`、`2dff348`）：抽出统一 `OscilloscopeViewModel` 与共享 `OscilloscopeView.tsx`；`OscilloscopeDock.tsx`（605→164 行）与 `DetachedOscilloscopeApp.tsx`（619→47 行）收敛为同一视图，副屏全功能对齐（D-4 选项 A） |
| **UI-F04** | **已解决** | W1-1 / W1-3（`19a1609`、`054bc7e`、`def47a3`）：副屏传输与状态镜像抽离至 `platform/desktop/detached-osc-controller.ts`（补 `160 ms` 摘要节流与 611 行单测）；三份 `fmtCompact/fmtSigned/deltaClass` 合并至 `ui/components/format.ts` 单一实现 |
| **UI-F05** | **已解决** | W1-2（`3671cdd`）：建立 `ui/components/param-metadata.ts` + `<BoundParamSlider>`，`LeftPanel.tsx` 由 `1,345` 行压至 `670` 行 |
| **UI-F06** | **已解决** | W1-2（`3671cdd`、`def47a3`）：`domain/persistence/defaults.ts` 补齐 `INPUT_NUMERIC_RANGES`，删除重复 `PARAM_DEFAULTS`，默认值单源派生自 `RIG_DEFAULTS` / 当前 `CHASSIS_PRESETS` |
| **UI-F07** | **已解决** | W1-2（`9763dd5`、`def47a3`）：5 类纯业务规则下沉至 `domain/rules/{condition-trim,balance,axle-load,playback-rate,sweep-warning}.ts`，新增 `domain-rules.test.ts` |
| **UI-F08** | **校准保留** | SolidJS 细粒度信号按访问点订阅，传 `store` 引用无性能损耗；保留现有直传模式，按需再为组件单测补轻量 Context 访问器 |
| **UI-F09** | **焦点已统一** | W1-1（`19a1609`、`def47a3`）：抽出共享 `ui/hooks/useFocusTrap.ts` 统一两弹窗 selector/焦点恢复并消除 `SweepModal` 重复 focus（补 `ui-utils.test.ts`）；组件局部按键保持内聚 |
| **UI-F10** | **已解决** | W1-3（`2dff348`）：经共享 `OscilloscopeView.tsx` 补齐副屏 canvas `role/tabIndex/aria-label` 与 tablist `tabIndex/aria-controls`/方向键支持 |
| **UI-F11** | **已解决** | W1-1（`674c0cc`）：3581 行 `workbench.css` 拆为 7 个原生模块 CSS 经 `ui/styles/index.css` 聚合；清零 7 组死规则与冗余 `load-label`，移除 `App.tsx` 重复导入；`backdrop-filter === 0` 红线保持 |
| **UI-F12** | **已解决** | W1-1（`674c0cc`）：全部 13 处裸 `z-index` 收敛为 `tokens.css` 中的 `--z-*` token |
| **UI-F13** | **已解决** | W1-1 / W1-4（`19a1609`、`763a2f1`、`def47a3`）：抽出 `ui/hooks/breakpoints.ts` 单一断点常量模块接入 `layout-store.ts` 与单测，清除过期 `1280px` 注释 |
| **UI-F14** | **部分收敛** | W1-3（`2dff348`）：清除 `DetachedOscilloscopeApp` 中与 `.is-detached-window` 重复的固定定位内联覆盖；其余动态数据驱动内联样式（波形色标、坐标定位等）保留 |
| **UI-F15** | **明确否决** | 对应 `C-2`：`0.9.0+` 无多语言需求，不抽离中文文案层 |
| **UI-F16** | **已解决** | W1-1 / W1-4（`674c0cc`、`763a2f1`）：清除过期 `Future R4-2 / R4-3` 占位注释、`1280px` 注释及配套死规则 |

---

## 6. 验证命令

每个 PR 至少保持以下全绿（沿用 [`施工计划.md`](../archive/施工计划.md) "物理、运行时、界面的改动不混在同一提交" 的纪律）：

```bash
pnpm -r typecheck && pnpm -r test && pnpm -r build
npm run ci:r4:workbench
npm run ci:r4:oscilloscope
npm run ci:r4:sweep
npm run ci:r5:pwa
npm run ci:r5:desktop
npm run docs:capture   # 视觉回归（17 张次世代预览图）
```

---

## 7. 证据与局限

- 全部结论来自静态代码阅读与检索（文件行号见各条证据列），**未执行**任何构建、测试或浏览器门禁。
- 示波器双实现的 class 重合度为 class token 精确交集（24 个）；若把 JSX 条件表达式中的类名一并计入，重合度更高。
- `packages/oscilloscope` 内 `WaveformRenderer` 等渲染实现未逐行阅读，仅核对其对外 API 与调用点。
- `capabilities/oscilloscope.json`、根 `README.md` 未逐条审阅。
