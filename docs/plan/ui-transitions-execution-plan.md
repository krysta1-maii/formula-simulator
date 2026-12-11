# FS-01 全界面加载态与切换过渡反馈施工计划

| 项目 | 冻结口径 |
| :--- | :--- |
| **前置基线** | `main @ b001eed`（`v0.13.1` 桌面单宿主双核收敛与五包 `Lock 1` / `Lock 10` 基线；本计划规划落盘 `b303423`，`PR-1` `24edc67`、`PR-2` `4a425c4` 与 `PR-3` 已全量交付闭环 ✓） |
| **目标范围** | 闭环 [docs/TODO.md](../TODO.md) 第 2 项：建立覆盖应用冷启动、WebView2 崩溃恢复重载、懒加载分包挂载、重型画质重建、工作区往返切换、动力学长求解、回放存取、工程海报导出与 30 项物理自检的三级加载与过渡反馈体系 |
| **核心技术裁决** | 1. **冷启动采用双段式零遮挡揭幕（方案 B）**：阶段一（`0 ms` 至 `fs01-shell-ready`）在 [apps/web/index.html](../../apps/web/index.html) 内联零外部依赖的 SVG 琥珀圆环，窗口弹出首帧即呈现旋转反馈；阶段二（`fs01-shell-ready` 至 `fs01-app-ready`）升级 [RigStagePane.tsx](../../apps/web/src/ui/components/RigStagePane.tsx) 的 `.rig-stage-fallback` 为带圆环的 3D 初始化层，并在 [RightOscilloscopeColumn.tsx](../../apps/web/src/ui/components/RightOscilloscopeColumn.tsx) 首包轨迹到达前显示轻量等待层，就绪瞬间立即卸载，确保零全屏残影污染 `npm run docs:capture` 的 `4 rAF` 截图窗口。<br>2. **纯合成器动画与零模糊铁律**：统一 `LoadingSpinner` 组件仅对固定尺寸图层执行 CSS `transform: rotate(360deg)` 与 `opacity` 过渡，严禁使用 `Canvas2D` 绘制加载动画，严禁对任何遮罩层设置 `backdrop-filter`，并在 `@media (prefers-reduced-motion: reduce)` 下自动切换为低频透明度呼吸态。<br>3. **目标信号即时提交加单帧让步刷入**：针对画质档位与 `highPoly` 64 段 CNC 几何切换、海报 PNG 回读编码及 `sweep -> rig` 切回时的多画布重排，点击当帧同步提交目标状态信号以保持按钮激活态即时对齐，同时置忙碌态并经 `requestAnimationFrame`（带 `20 ms` 定时器兜底）确保转圈先提交至合成器上屏，再执行底层同步重计算。<br>4. **高频求解防闪烁滞回门限**：修正 [TimelineTransportBar.tsx](../../apps/web/src/ui/components/TimelineTransportBar.tsx) 在 Tauri 原生 `rayon` 求解期间固定显示 `求解中 0%` 的缺陷；示波器非阻塞求解提示采用 `showDelayMs = 150`、`minVisibleMs = 220` 双计时器滞回，确保 `< 150 ms` 的常规参数微调零闪屏。 |
| **架构与规范红线** | 1. 不触碰 `crates/fs01-physics`、`crates/fs01-math` 与 `crates/fs01-wasm`，物理真值与 `FS02` 载荷逐字节不变。<br>2. 严守 [layer-boundary-contract.test.ts](../../apps/web/test/layer-boundary-contract.test.ts) 五层单向依赖（`ui` 仅消费 `domain` 契约，不导入 `app`、`runtime`、`platform`）与 [stage3-architecture-locks.test.ts](../../apps/web/test/stage3-architecture-locks.test.ts) `Lock 10` 跨包公共导出零死代码锁。<br>3. `.ts`、`.tsx`、`.css`、`.html`、`.mjs` 全部源码与脚本 **100% 零新增注释**。<br>4. 顶栏在 `1280px` 最小窗口宽度下保持单行零横向溢出（`topBarOverflow === false`）。 |

---

## 0. 执行环境护栏

1. **会话自举**：每个执行单元开始前先读取 `~/.agents/pstack-models.md` 与 `~/.gemini/config/plugins/pstack/docs/harness/antigravity.md`。
2. **单工作区串行验证**：在 `9.71 GiB` WSL2 环境下，`PR-1` 与 `PR-2` 虽与主干独立且零文件交集，但在本机单工作区依次切分支执行，不并发启动多套无头 Chrome 实例。
3. **双层验证预算**：每个 PR 按下方各自列出的 `1` 至 `3` 分钟靶向 `Unit / Live / Perf` 门禁验收；耗时约 `25` 分钟的全量 `npm run ci` 仅在最终合入收口或发版前运行一次。

---

## 1. PR 合入顺序、依赖拓扑与人工审查门控

### 1.1 PR 清单

| PR 编号 | 分支名 | 单一交付目标 | 前置依赖 | 人工审查门控（Review-Gated） |
| :--- | :--- | :--- | :--- | :---: |
| **`PR-1`** | `pr1-boot-splash-and-spinner-primitives` | 落地 `LoadingSpinner` 纯合成器组件、`createDelayedBusy` 与 `scheduleAfterNextPaint` 时序原语、`index.html` 首屏内联启动圆环，以及 3D 台架与示波器冷启阶段二加载层 | `main @ b001eed`（独立分支） | **是**（变更冷启动首屏与 3D 台架/示波器初始化视觉） |
| **`PR-2`** | `pr2-deferred-gpu-flush-and-busy-contracts` | 在 `domain/workstation` 声明画质重建、海报导出与工作区切换忙碌契约，并在 `viewport-lifecycle.ts` 与 `workstation.ts` 实现目标信号同步提交加单帧让步重绘调度 | `main @ b001eed`（独立分支，与 `PR-1` 零文件交集） | 否（纯状态契约与组合根时序编排，无可见 UI 变更） |
| **`PR-3`** | `pr3-workbench-transitions-wiring-and-gates` | 完成 `Suspense` 懒加载占位、播控栏与示波器 `150/220 ms` 防闪烁求解指示、画质弹窗/顶栏存取/物理自检/热力图回填转圈接线，并补齐无头 Chrome 回归断言 | 等待 **`PR-1`** 与 **`PR-2`** 合入 | **是**（变更全工作台交互过渡反馈，合入前需人工确认体感） |

### 1.2 依赖拓扑图

```mermaid
flowchart LR
  MAIN["main @ b001eed (v0.13.1)"] --> PR1["PR-1 (Review-Gated): 首屏与冷启双段引导 + Spinner/防抖原语"]
  MAIN --> PR2["PR-2: 画质/海报/工作区忙碌契约与单帧让步刷入调度"]
  PR1 --> PR3["PR-3 (Review-Gated): 全工作台过渡接线 + 防闪烁求解态 + E2E 门禁"]
  PR2 --> PR3
```

### 1.3 `PR-1` 与 `PR-2` 文件域零交集核验

- **`PR-1` 独占文件域**：[apps/web/index.html](../../apps/web/index.html)、`apps/web/src/ui/hooks/delayed-busy.ts`、`apps/web/src/ui/components/LoadingSpinner.tsx`、`apps/web/src/ui/styles/transitions.css`、[apps/web/src/ui/styles/index.css](../../apps/web/src/ui/styles/index.css)、[apps/web/src/ui/styles/workstation.css](../../apps/web/src/ui/styles/workstation.css)、[apps/web/src/ui/components/RigStagePane.tsx](../../apps/web/src/ui/components/RigStagePane.tsx)、[apps/web/src/ui/components/RightOscilloscopeColumn.tsx](../../apps/web/src/ui/components/RightOscilloscopeColumn.tsx)、`apps/web/test/ui-delayed-busy-and-boot.test.ts`。
- **`PR-2` 独占文件域**：[apps/web/src/domain/workstation/types.ts](../../apps/web/src/domain/workstation/types.ts)、[apps/web/src/app/composition/viewport-lifecycle.ts](../../apps/web/src/app/composition/viewport-lifecycle.ts)、[apps/web/src/app/composition/workstation.ts](../../apps/web/src/app/composition/workstation.ts)、`apps/web/test/transition-lifecycle.test.ts`。
- **交集文件数**：`0`。

---

## 2. `PR-1`：首屏冷启双段引导、纯合成器 Spinner 与防闪烁时序原语（`24edc67` 已合入 ✓）

### 2.1 前置依赖

- [x] 基线分支：`main @ b001eed`（规划立项 `b303423`，`PR-1` 合入提交 `24edc67`）。

### 2.2 核心数据结构与接口签名

```ts
export interface DelayedBusyOptions {
  readonly showDelayMs?: number;
  readonly minVisibleMs?: number;
}

export type SpinnerSize = 'xs' | 'sm' | 'md';
export type SpinnerTone = 'amber' | 'neutral' | 'ink';

export interface LoadingSpinnerProps {
  readonly size?: SpinnerSize;
  readonly tone?: SpinnerTone;
  readonly label?: string;
  readonly class?: string;
}
```

### 2.3 触碰文件清单

- [x] `apps/web/src/ui/hooks/delayed-busy.ts`（新建）：
  - 实现 `createDelayedBusy(rawBusy: Accessor<boolean>, options?: DelayedBusyOptions): Accessor<boolean>`：默认 `showDelayMs = 150`、`minVisibleMs = 220`；当 `rawBusy` 在 `showDelayMs` 内回落至 `false` 时全程输出 `false`；一旦置为 `true` 则至少保持 `minVisibleMs` 后才允许回落，并在组件销毁时经 `onCleanup` 清理全部定时器。
  - 实现 `scheduleAfterNextPaint(task: () => void, maxWaitMs = 20): () => void`：结合 `requestAnimationFrame` 与上限 `maxWaitMs` 的定时器兜底，保证在正常前台渲染帧提交后或无头后台节流环境下均能可靠触发且仅执行一次，返回幂等取消函数。
- [x] `apps/web/src/ui/components/LoadingSpinner.tsx`、`apps/web/src/ui/styles/transitions.css`（新建）与 [apps/web/src/ui/styles/index.css](../../apps/web/src/ui/styles/index.css)：
  - 实现纯内联 SVG 双弧段工业精密圆环 `LoadingSpinner`（`xs = 12px` 用于顶栏按钮与徽章、`sm = 16px` 用于浮层胶囊、`md = 28px` 用于面板级初始化遮罩，支持 `amber`、`neutral` 与适配手稿纸底的 `ink` 三种色阶）；
  - `transitions.css` 仅使用 `@keyframes` 驱动 `transform: rotate(360deg)` 与 `opacity`，显式声明 `backdrop-filter: none`，并在 `@media (prefers-reduced-motion: reduce)` 下停用旋转、改用 `1.6 s` 低频透明度脉冲。
- [x] [apps/web/index.html](../../apps/web/index.html)：
  - 在 `<div id="app">` 内置入纯内联样式与 SVG 构成的 `#fs01BootSplash`（背景 `#111214`、`FS-01` 标识、旋转琥珀圆环与 `INITIALIZING WORKSTATION…` 等宽字样，同步包含 `@media (prefers-reduced-motion: reduce)` 降级规则）；Solid `render(() => <App store={store} />, root)` 挂载时自动原子替换该节点，覆盖冷启动与 Windows WebView2 崩溃恢复重载期的空白窗。
- [x] [apps/web/src/ui/components/RigStagePane.tsx](../../apps/web/src/ui/components/RigStagePane.tsx)、[apps/web/src/ui/components/RightOscilloscopeColumn.tsx](../../apps/web/src/ui/components/RightOscilloscopeColumn.tsx) 与 [apps/web/src/ui/styles/workstation.css](../../apps/web/src/ui/styles/workstation.css)：
  - 将 `RigStagePane.tsx` 中 `<Show when={!viewport.mounted()}>` 下的静态 `.rig-stage-fallback` 升级为带 `<LoadingSpinner size="md" tone="amber" />` 的动态初始化层（当 `store.bootError()` 非空时隐藏转圈并直接突出显示 `.rig-boot-error`），一旦 `viewport.mounted()` 置真立即同步卸载；
  - 在 `RightOscilloscopeColumn.tsx` 的 `.osc-lanes-wrap` 内新增 `<Show when={!store.appReady() && physics.bundle() === null && !store.bootError()}>` 首包等待遮罩（居中 `<LoadingSpinner size="md" tone="neutral" />` 与 `正在求解初态周期轨迹…`），首包 `EpisodeBundleV2` 绑定瞬间立即卸载，严格早于 `appReady()` 信号触发。
- [x] `apps/web/test/ui-delayed-busy-and-boot.test.ts`（新建）：覆盖 `createDelayedBusy` 短脉冲零闪烁、长脉冲最短驻留、卸载定时器零残留、`scheduleAfterNextPaint` 幂等取消及冷启阶段二遮罩在 `appReady()` 达成前干净卸载的行为单测。

### 2.4 单一变更内容

- [x] 建立全仓复用的纯合成器圆环组件与防抖/让帧时序原语，并打通从窗口创建首帧（`0 ms`）到三维视口与初态波形就绪（`fs01-app-ready`）的双段式冷启动加载引导。

### 2.5 可观测结果

- [x] 启动桌面端或浏览器页面时，首帧即呈现暗底琥珀旋转圆环，随后无缝过渡至三区工作站外壳并在 3D 台架区与示波区同步显示各自初始化转圈，3D 赛车与首条波形上屏瞬间加载层干净退场；人为触发 `bootError` 时转圈立即停止并露出红色故障诊断条。

### 2.6 验证门禁（Unit / Live / Perf）

- [x] **Unit**（`24edc67` 全通 ✓）：运行 `npm run ci:docs && pnpm --filter @fs01/web typecheck && pnpm --filter @fs01/web test -- test/ui-delayed-busy-and-boot.test.ts test/layer-boundary-contract.test.ts test/stage3-architecture-locks.test.ts`，全部通过。
- [x] **Live**（`24edc67` 全通 ✓）：执行 `VITE_FS01_HARNESS=1 pnpm --filter @fs01/web build && FS_REQUIRE_CHROME=1 npm run ci:r4:workbench`，核验两项真实界面谓词通过：① 冷启动达成 `appReady() === true` 后 `document.querySelector('#fs01BootSplash, .rig-stage-fallback, [data-osc-boot-loading]') === null`；② `r4-workbench-report.json` 中 `badBlur.length === 0` 且 `canvas2dTextureUploads === 0`。
- [x] **Perf**（实测达标 ✓：`apps/web/dist/index.html = 2,333 B < 3,500 B`，暖重载 `shellReadyMs = 162.7 ms < 1,500 ms`，`nonExemptCanvas2dContexts = 0`）：
  - 指标：① 构建后 `apps/web/dist/index.html` 字节体积（保障内联启动屏轻量零膨胀）；② 无头 Chrome 5 轮冷启动 `shellReadyMedianMs` 与暖重载 `shellReadyMs`。
  - 探针：`VITE_FS01_HARNESS=1 pnpm --filter @fs01/web build` 统计 `apps/web/dist/index.html` 字节数，随后运行 `FS_REQUIRE_CHROME=1 node tools/verify-r4-workbench.mjs` 读取 `target/.tmp-review/r4-workbench-report.json`。
  - 主干实测基线（`main @ b001eed`，12 逻辑核 Ryzen 7 8700G + WSL2 Chrome `156.0.8078.47` 实测）：`apps/web/dist/index.html = 976 B`，`assets/*.css = 68,444 B`；5 轮冷启动 `shellReadyMedianMs = 197.2 ms`（样本 `[481.5, 197.2, 200.4, 184.5, 177.1] ms`），暖重载 `shellReadyMs = 182.4 ms`（预算 `< 1,500 ms`），受限于 V8 模块解析与 Solid 首屏挂载开销。
  - 失败阈值：`apps/web/dist/index.html > 3,500 B`，或暖重载 `shellReadyMs >= 1,500 ms`，或 `nonExemptCanvas2dContexts > 0` 即判失败。
- [x] **人工审查门控**：已按 `24edc67` 完成冷启动双段加载视觉核验并合入 `main`。

---

## 3. `PR-2`：画质/海报/工作区忙碌契约与目标信号先行、单帧让步刷入调度（`4a425c4` 已合入 ✓）

### 3.1 前置依赖

- [x] 基线分支：`main @ b001eed`（`PR-2` 合入提交 `4a425c4`，与 `PR-1` 文件域零交集）。

### 3.2 核心数据结构与接口签名

在 [apps/web/src/domain/workstation/types.ts](../../apps/web/src/domain/workstation/types.ts) 对 `ViewportController` 与 `WorkstationStore` 增量扩展可选契约字段（保持既有单测轻量桩对象向后兼容，`createViewportLifecycle` 与 `createWorkstationStore` 均提供完整非空实现）：

```ts
export interface ViewportController {
  readonly graphicsBusy?: Accessor<boolean>;
  readonly exportingPoster?: Accessor<boolean>;
  transitionGraphicsPreset?(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1;
  transitionGraphicsSettings?(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1;
}

export interface WorkstationStore {
  readonly workspaceTransitioning?: Accessor<boolean>;
  transitionWorkspaceMode?(mode: WorkstationWorkspaceMode): void;
}
```

### 3.3 触碰文件清单

- [x] [apps/web/src/domain/workstation/types.ts](../../apps/web/src/domain/workstation/types.ts)：增补上述 `graphicsBusy`、`exportingPoster`、`transitionGraphicsPreset`、`transitionGraphicsSettings`、`workspaceTransitioning` 与 `transitionWorkspaceMode` 类型签名。
- [x] [apps/web/src/app/composition/viewport-lifecycle.ts](../../apps/web/src/app/composition/viewport-lifecycle.ts)：
  - 保持原有 `setGraphicsPreset` 与 `updateGraphicsSettings` 的同步立即执行语义不变（确保既有编程式调用与桌面烟雾测试零行为偏移）；
  - 新增交互态 `transitionGraphicsPreset` 与 `transitionGraphicsSettings`：当补丁涉及重型管线字段（`preset`、`geometryTier`、`shadowResolution`、`antiAliasing`、`gtaoTier`）时，**当帧同步更新 `displayPreferences` 信号、单位同步与持久化**（使 UI 胶囊激活态与 `store.viewport.graphics()` 立即反映新目标值），置 `graphicsBusy(true)` 并合并最新待刷入配置，延迟至下一渲染帧提交后（`requestAnimationFrame` + `20 ms` 定时器上限）调用 `renderer.setDisplayPreferences` 与 `getGraphicsTelemetry`，完成后清零 `graphicsBusy`；若仅改动连续轻量字段（如拖动 `renderScalePct` 滑块或 `fpsCap`、`bloomIntensity`），直接同步执行且不拉起 `graphicsBusy`；
  - 在 `setRenderBackend` 异步重建全程维护 `graphicsBusy(true -> false)`；若存在待刷入的延迟画质配置，在 `exportPoster`、`setRenderBackend`、`unmountViewport` 执行前先同步冲刷或安全取消，杜绝悬空定时器与旧帧截图；
  - 在 `exportPoster` 中维护 `exportingPoster: Accessor<boolean>`（并发重入时复用或拒绝重复触发，并在调用 `renderer.captureFrameCanvas()` 与 PNG 编码前让出一帧供顶栏 Spinner 先上屏）。
- [x] [apps/web/src/app/composition/workstation.ts](../../apps/web/src/app/composition/workstation.ts)：
  - 新增 `workspaceTransitioning: Accessor<boolean>` 与 `transitionWorkspaceMode(mode)`：调用时当帧同步更新 `workspaceMode` 信号与持久化（保持 `#mainWorkspace` 的 `hidden`、`inert`、`display` 属性同步切换）；当从 `'sweep'` 切回 `'rig'` 时，置 `workspaceTransitioning(true)` 并在下一绘制帧后执行 `viewportLifecycle.handleWorkspaceModeChange('rig')`（重算 WebGPU 视口尺寸与恢复 `rAF`），首帧绘制后复位 `workspaceTransitioning(false)`；`dispose()` 时清理挂起句柄。
- [x] `apps/web/test/transition-lifecycle.test.ts`（新建）：
  - 验证点击 `transitionGraphicsPreset('high')` 当帧 `store.viewport.graphics().shadowResolution === 4096` 且 `graphicsBusy() === true`，而在帧回调触发前底层 `renderer.setDisplayPreferences` 调用次数为 `0`，帧回调后精确调用 `1` 次且快速连点 `high -> extreme` 自动合并为最后一次重绘；
  - 验证 `exportPoster` 执行期间 `exportingPoster()` 状态流转、待刷入画质先行冲刷及 `dispose()` 零泄漏。

### 3.4 单一变更内容

- [x] 在组合根层解耦“目标状态信号即时对齐”与“重型 GPU/网格/海报同步阻塞刷入”，用一次绘制让步消除点击按钮瞬间未上屏即卡死的盲区，并合并高频连点产生的冗余重编译。

### 3.5 可观测结果

- [x] 调用交互式画质切换、工作区切回或海报导出时，目标状态与对应的 `*Busy` 信号在 `0 ms` 当帧立即可读，底层同步重操作延后 `1` 帧执行并在连点时自动合并。

### 3.6 验证门禁（Unit / Live / Perf）

- [x] **Unit**（`4a425c4` 全通 ✓：`npm run ci:docs` 0 新增注释、`pnpm --filter @fs01/web typecheck` 通过、`pnpm --filter @fs01/web test` **46/46 文件、278/278 用例全通**，含 `transition-lifecycle.test.ts` 8/8）：运行 `npm run ci:docs && pnpm --filter @fs01/web typecheck && pnpm --filter @fs01/web test -- test/transition-lifecycle.test.ts test/runtime-lifecycle-remediation.test.ts test/layer-boundary-contract.test.ts test/stage3-architecture-locks.test.ts`，全部通过。
- [x] **Live**（`4a425c4` 全通 ✓：`ci:r4:workbench` **14/14 PASS**，`warmReload.shellReadyMs = 162.6 ms < 1,500 ms`，`badBlur = []`，`canvas2dTextureUploads = 0`；`ci:ui:harness` **15/15 PASS**）：构建 `VITE_FS01_HARNESS=1 pnpm --filter @fs01/web build`，运行 `FS_REQUIRE_CHROME=1 npm run ci:r4:workbench && FS_REQUIRE_CHROME=1 npm run ci:ui:harness`，确认 `e2e/graphics-settings-modal-presets-and-telemetry`、`e2e/export-poster-png-valid` 与 `ui-harness` 全部检查项 `ok === true`。
- [x] **Perf**（`4a425c4` 实测达标 ✓：单测与真浏览器同帧连点 3 次 `transitionGraphicsPreset('performance' -> 'high' -> 'extreme')` 精确合并为 **1 次** 底层刷入，真机 SwiftShader 刷入 `8192` 仅 `104.2 ms` / `1` 长任务 `82 ms`；`r4-workbench-report.json` `graphicsPresetSwitch` `2` 任务 / 峰值 `855 ms <= 1,200 ms` / 累计 `964 ms <= 1,600 ms`，`posterExport` `1` 任务 / `707 ms <= 900 ms`）：
  - 指标：同一帧内连续触发 `3` 次重型画质档位切换（`performance -> high -> extreme`）触发的底层 `renderer.setDisplayPreferences` 重建次数与总阻塞耗时。
  - 探针：在 `transition-lifecycle.test.ts` 与无头 Chrome `window.__FS01_WORKSTATION__` 下计数单帧连点 `3` 次 `transitionGraphicsPreset` 触发的管线应用次数及完成总墙钟耗时。
  - 主干实测基线（`main @ b001eed` 实测）：同步 `setGraphicsPreset` 连点 `3` 次会串行执行 `3` 次完整 CNC 网格与后处理重建；在 `r4-workbench-report.json`（SwiftShader 软光栅）中仅切换 `high -> balanced` `2` 次即产生 `2` 个长任务、峰值单次 `862 ms`、累计 **`982 ms`**，受限于 64 段程序化悬架几何构建与 TSL 阴影/后处理重编译。
  - 失败阈值：同帧连点 `3` 次 `transitionGraphicsPreset` 触发底层 `renderer.setDisplayPreferences` 次数 `> 1` 次，或 `verify-r4-workbench.mjs` 中 `graphicsPresetSwitch` 长任务超出预算（软光栅 `maxCount > 4` 或 `maxSingleMs > 1200 ms`）即判失败。

---

## 4. `PR-3`：全工作台过渡反馈接线、防闪烁求解指示与 E2E 门禁收口（已全量交付 ✓）

### 4.1 前置依赖

- [x] 已在 **`PR-1`**（`24edc67`）与 **`PR-2`**（`4a425c4`）合入 `main` 后实施收口。

### 4.2 触碰文件清单

- [x] [apps/web/src/App.tsx](../../apps/web/src/App.tsx)：
  - 将 `CarpetSweepWorkspace` 的 `<Suspense fallback={...}>` 替换为带居中 `<LoadingSpinner size="md" tone="amber" />` 与 `正在装载双参热力图室…` 的完整 `.heatmap-workspace` 加载面板；
  - 为 `GraphicsSettingsModal` 与 `SelfTestModal` 的 `<Suspense>` 补齐轻量 `.modal-backdrop` 居中转圈 `fallback`；
  - 当 `store.workspaceMode() === 'rig' && store.workspaceTransitioning?.()` 为真时，在主工作区右上角渲染非阻塞 `pointer-events: none` 的过渡胶囊（`<LoadingSpinner size="xs" /> 正在同步台架视口…`）。
- [x] [apps/web/src/ui/components/TimelineTransportBar.tsx](../../apps/web/src/ui/components/TimelineTransportBar.tsx) 与 [apps/web/src/ui/components/RightOscilloscopeColumn.tsx](../../apps/web/src/ui/components/RightOscilloscopeColumn.tsx)：
  - 在 `TimelineTransportBar.tsx` 的 `#transportStatusBadge` 中，当 `statusBadge().kind === 'solving'` 时将静态圆点替换为 `<LoadingSpinner size="xs" tone="amber" />`；文案按 `physics.progress() > 0` 动态分流：有分片进度时显示 `求解中 ${pct}%`，Tauri 原生整包求解期 `progress === 0` 时显示 `求解中…`，消除 `求解中 0%` 假死观感；
  - 在 `RightOscilloscopeColumn.tsx` 中接入 `createDelayedBusy(() => !isSuspended() && !isBootLoading() && (physics.status?.() === 'solving' || Boolean(osc.compareBusy?.())), { showDelayMs: 150, minVisibleMs: 220 })`：仅当单次求解或 2 至 4 预设对比耗时超过 `150 ms` 时，在示波栏右上角浮现 `pointer-events: none` 的半透状态胶囊（`<LoadingSpinner size="xs" tone="amber" /> 轨迹求解中…`），绝不锁死左下调参滑块。
- [x] [apps/web/src/ui/components/TopInstrumentBar.tsx](../../apps/web/src/ui/components/TopInstrumentBar.tsx) 与 [apps/web/src/ui/components/SelfTestModal.tsx](../../apps/web/src/ui/components/SelfTestModal.tsx)：
  - 在 `TopInstrumentBar.tsx` 聚合 `ioBusy = () => osc.busyIo() || Boolean(viewport.exportingPoster?.())`：忙碌期间 `#btnReplayIo` 与 `#btnPoster` 禁用防重入，并在 `#btnReplayIo` 内前置 `<LoadingSpinner size="xs" />`（保持文案紧凑不撑宽顶栏）；
  - 在 `TopInstrumentBar.tsx` 的 `#btnSelfTest` 及 `SelfTestModal.tsx` 的 `#btnRerunSelfTests` / `#selfTestSummary` 中，当 `store.selfTestLoading()` 为真时前置 `<LoadingSpinner size="xs" />`；
  - 将 `#wsMainBtn`、`#wsHeatmapBtn` 及 `App.tsx` 中快捷键 `C` / `Escape` 退出热力图室的切换调用统一走 `store.transitionWorkspaceMode ? store.transitionWorkspaceMode(mode) : store.setWorkspaceMode(mode)`。
- [x] [apps/web/src/ui/components/GraphicsSettingsModal.tsx](../../apps/web/src/ui/components/GraphicsSettingsModal.tsx)：
  - 将总画质预设按钮、抗锯齿、几何精度、阴影分辨率与 GTAO 离散按钮切换接入 `viewport.transitionGraphicsPreset` / `viewport.transitionGraphicsSettings`（保留 `#gfxScaleRange` 分辨率倍率连续滑块直接走 `viewport.updateGraphicsSettings` 以免拖动弹转圈）；
  - 当 `viewport.graphicsBusy?.()` 为真时，在 `#gfxTelemetryStrip` 内展示 `<LoadingSpinner size="xs" tone="amber" />` 与 `管线更新中…` 状态标。
- [x] [apps/web/src/ui/components/BottomLeftBench.tsx](../../apps/web/src/ui/components/BottomLeftBench.tsx)、[apps/web/src/ui/components/SketchPlateViewer.tsx](../../apps/web/src/ui/components/SketchPlateViewer.tsx)、[apps/web/src/ui/components/CarpetSweepWorkspace.tsx](../../apps/web/src/ui/components/CarpetSweepWorkspace.tsx) 与 [apps/web/src/ui/styles/transitions.css](../../apps/web/src/ui/styles/transitions.css)：
  - 为 `BottomLeftBench.tsx` 内懒加载的 `SketchPlateViewer` 补充与 `#FAF8F2` 纸底卡片等高的 `<Suspense>` 转圈占位（`<LoadingSpinner size="sm" tone="ink" />`），并在 `SketchPlateViewer` 中为静态图片/视频源就绪前预留平滑加载态；
  - 在 `CarpetSweepWorkspace.tsx` 状态栏 `sw.status() === 'running'` 与格点回填按钮 `sw.applyingCell()` 激活期间加入内联 `<LoadingSpinner size="xs" />`，回填完成后经 `transitionWorkspaceMode` 顺滑切回台架；
  - 在 `transitions.css` 增补精简纯合成器过渡样式（零 `backdrop-filter: blur`，含 `prefers-reduced-motion: reduce` 降级）。
- [x] [apps/web/test/ui-transitions-wiring.test.ts](../../apps/web/test/ui-transitions-wiring.test.ts)（新建）、[apps/web/test/ui-delayed-busy-and-boot.test.ts](../../apps/web/test/ui-delayed-busy-and-boot.test.ts)、[tools/verify-r4-workbench.mjs](../../tools/verify-r4-workbench.mjs) 与 [tools/verify-ui-harness.mjs](../../tools/verify-ui-harness.mjs)：
  - 单测验证播控栏 `progress === 0` 与 `progress > 0` 双态文案、`150 ms / 220 ms` 示波求解胶囊防抖、顶栏 `busyIo` / `exportingPoster` 期间按钮锁定与 Spinner 渲染、画质弹窗/自检弹窗/热力图室/手稿卡片与 `App.tsx` 过渡胶囊及 `Suspense` 占位（8/8 用例全通）；
  - 在 `verify-ui-harness.mjs` 与 `verify-r4-workbench.mjs` 增补自动化断言：`1280×800` 与 `1440×900` 下顶栏忙碌态 `topBarOverflow === false`、画质切换后激活态同步对齐与遥测收敛、全页面 `badBlur.length === 0` 且 `canvas2dTextureUploads === 0`。
- [x] [docs/TODO.md](../TODO.md) 与 [docs/README.md](../README.md)：已同步勾选已完成子项并更新文档状态描述与实测数据。

### 4.3 单一变更内容

- [x] 将三级加载与过渡反馈完整接入全部用户可感知的启动、懒加载、切换、求解与读写节点，并通过自动化布局、长任务与截图洁净度门禁闭环验证。

### 4.4 可观测结果

- [x] 快速微调滑块（`< 150 ms`）界面零遮罩闪烁；执行多预设长求解、双参扫掠回填、切换 `highPoly` / `8K` 高画质、首次打开热力图室、运行 30 项物理自检或导出 `.fs01replay` / 海报 `.png` 时，对应面板或按钮均立即呈现流畅旋转的工业圆环反馈，无假死感与 `求解中 0%` 僵滞现象。

### 4.5 验证门禁（Unit / Live / Perf）

- [x] **Unit**（全量通过 ✓：`npm run ci:docs` **20/20 PASS**、0 新增注释；`pnpm -r typecheck` **5/5 包通过**；`pnpm --filter @fs01/web test` **47/47 文件、286/286 用例 100% 通过**，含 `Lock 1`–`Lock 10`、`ui-delayed-busy-and-boot.test.ts`、`transition-lifecycle.test.ts` 与 `ui-transitions-wiring.test.ts` 8/8）：运行 `npm run ci:docs && pnpm -r typecheck && pnpm --filter @fs01/web test`，全部通过。
- [x] **Live**（全量通过 ✓）：
  1. 夹具构建与全套 6/6 无头 Chrome 门禁 `VITE_FS01_HARNESS=1 pnpm --filter @fs01/web build && FS_REQUIRE_CHROME=1 npm run ci:browser` **6/6 全部 `ok === true`**（`wasm:browser` 18/18 含 12/12 `SHA-256`、`r3:renderer` 29/29、`r4:workbench` 14/14 且 `warmReload.shellReadyMs = 162.7 ms < 1,500 ms` / `appReadyMs = 885.2 ms < 3,000 ms` / `badBlur = []` / `canvas2dTextureUploads = 0`、`r4:oscilloscope` 9/9、`r4:sweep` 8/8、`ui:harness` 16/16 含 `1280×800` 与 `1440×900` 顶栏空闲/忙碌/恢复零溢出、`spinnerCanvasCount = 0`、`badBlur = []`、`canvas2dTextureUploads = 0`）；
  2. 执行默认生产构建 `pnpm -r build` 并运行 `npm run docs:capture`，确认 `docs/assets/01-overview.png` 至 `17-nextgen-sweep.png` 共 **13/13 张官方截图**零未退场启动/加载/求解/过渡遮罩残影，并已 `git checkout -- docs/assets` 保持受控截图洁净。
- [x] **Perf**（全项达标 ✓）：
  - 默认生产构建（`pnpm -r build`）实测：`apps/web/dist/index.html = 2,333 B`（`< 3,500 B`）；`apps/web/dist/assets/*.js = 2,164,163 B`（较 `b001eed` 基线 `2,153,684 B` 净增 **`+10,479 B`** `<= +12,000 B`）；`apps/web/dist/assets/*.css = 72,478 B`（较基线 `68,444 B` 净增 **`+4,034 B`** `<= +6,000 B`）。
  - `r4-workbench-report.json` 全部 **8/8 `interactiveSegments` `ok === true`**（`swGpu = true, ciCpuScale = 1`）：`rigAndPicking` `0` 任务 / `0 ms`、`scrubberTuning0Kph` `3` / 峰值 `259 ms` / 累计 `729 ms`、`infeasibleEnvelopeAndExcitation180Kph` `3` / `3,839 ms` / `5,819 ms`、`excitationOnlyDynamicSolve` **`0` 任务 / `0 ms`**、`transportAndParameterSolve180Kph` `3` / `1,706 ms` / `4,999 ms`、`graphicsPresetSwitch` `2` / `898 ms` / `1,015 ms`、`selfTestModal` `1` / `263 ms`、`posterExport` `1` / `706 ms`；`1280px` 与 `1440px` 顶栏空闲与忙碌态均 `topBarOverflow === false`。
  - 主干实测基线（`main @ b001eed` 实测）：默认夹具/生产构建 `assets/*.js`（`13` 文件）为 **`2,153,684 B`**，`assets/*.css` 为 **`68,444 B`**；`r4-workbench-report.json` 中 `excitationOnlyDynamicSolve` 长任务数为 **`0`**（预算 `<= 1` / `<= 120 ms`），全部 8 个交互分段 `ok === true`，`canvas2dTextureUploads = 0`，`badBlur = []`。
  - 失败阈值：新增过渡体系导致 `assets/*.js` 净增 `> 12,000 B` 或 `assets/*.css` 净增 `> 6,000 B`，或 `perf/interactive-long-task-budgets` 任一分段 `ok === false`，或 `1280px` 下 `topBarOverflow === true` 即判失败。
- [x] **视觉与截图审查门控**：已完成无头 Chrome `docs:capture` 13/13 官方截图与 6/6 真浏览器过渡门禁洁净度核验（零未退场启动/加载/过渡遮罩残影），并由验证侧归档代表性截图供主理人桌面实机复核五类交互场景体感。
