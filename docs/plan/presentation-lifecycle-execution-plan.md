# FS-01 呈现生命周期状态机、异步管线预热与零定时器过渡施工计划

| 项目 | 冻结口径 |
| :--- | :--- |
| **前置基线** | `v0.14.1`（Windows 真机首帧调查 `b22d591` + `Lock 11` 职责分账棘轮、神圣零定时器区与正向状态零时间推导 AST 门禁已落地） |
| **架构设计依据** | [`docs/plan/presentation-lifecycle-design.md`](presentation-lifecycle-design.md) · [`docs/review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md`](../review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md) |
| **目标范围** | 闭环 [`docs/TODO.md`](../TODO.md) 第 5 项：落地六态零定时器 `presentation-machine`、WebGPU `compileAsync` 异步管线预热、跨后端两阶段呈现回执（GPU 执行完成栅栏 + `rAF -> MessageChannel + visibilitychange` 合成提交屏障）、不透明防穿透准备遮罩、Tauri 零定时器因果亮窗，并一次性清退组合根/过渡/烟雾驱动中的 **9 处遗留定时器债**（将 `LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET` 从 **`13` 压降至 `4`**） |
| **核心技术裁决** | 1. **呈现真值由两阶段回执唯一驱动**：保留 `viewport.mounted()` 表示引擎实例已附加，新增 `viewport.presentationState()` / `viewport.presenting()` 专职表达“当前 `epoch` 绑定物理初态（首包 `EpisodeBundleV2` 或合法 `live-suspended`）的目标帧已完成 GPU 栅栏并在同一 `rAF` 撤罩提交给浏览器合成器”；遮罩退场、3D 拾取/视角交互、`canExportPoster` 与 `appReady` 全部严格绑定 `presenting()`。<br>2. **原地画质重配与重建分流**：`setRenderBackend` 与 GPU 上下文丢失恢复递增 `epoch` 进入 `preparing('rebuild' | 'recover')`；原地画质档位/阴影/`highPoly`/GTAO/AA 切换保持 `presenting` 不闪黑屏遮罩，将 `graphicsBusy` 延长至新 `graphicsRevision` 的 `precompileAsync()` + 首帧 GPU 栅栏完成。<br>3. **源头缓解 Viz 合成器饥饿**：`RendererEngine.precompileAsync()` 在首帧与重型画质通道重建前驱动 `PassNode.compileAsync`（WebGPU `device.createRenderPipelineAsync` Dawn 后台线程池编译），避免大批量同步 `createRenderPipeline` 长时间锁死 GPU 进程与 Viz 合成器。<br>4. **全链路零新增定时器 + 清退 9 处历史定时器债**：废除全部 3 份 `scheduleAfterNextPaint` / `scheduleAfterPaintCommit` 中的 `setTimeout(0 / 20)`、`engine.ts` 后端重建 `50 ms` 盲睡及 `workstation-debug-bridges.ts` / `smoke-driver.ts` 的 `25 ms` 状态轮询，统一改用 `rAF -> MessageChannel + visibilitychange` 与状态机 `subscribe`。 |
| **架构与门禁红线** | 1. **物理真值零触碰**：不改动 `crates/fs01-physics`、`crates/fs01-math`、`crates/fs01-wasm`、`packages/asset-pipeline`，`L1/L2/L3` 与 `FS02 v3` 载荷逐字节不变。<br>2. **严守五包与四层架构锁**：遵守 [`layer-boundary-contract.test.ts`](../../apps/web/test/layer-boundary-contract.test.ts) 单向依赖、`Lock 6`（维持 **15 项**生产 `APP_COMMANDS`，复用 `fs01_report_milestone`）、`Lock 8`（`WEB_HEAVY_TEST_FILES` 双向 AST 分类与 R4 长任务探针结构）、`Lock 10`（跨包顶层公共导出零死代码）及升级版 `Lock 11`（神圣零定时器区与 `legacyLifecycleDebt` 精确棘轮同步下调）。<br>3. **零新增注释红线**：全部代码、脚本、样式、HTML、YAML、TOML **100% 零新增注释**（`npm run ci:docs` fail-closed）。<br>4. **人工审查门控纪律**：涉及真实视觉过渡与双端窗口揭幕体感的 `PR-3` 与 `PR-4` 严禁 Agent 自勾签收。 |

---

## 0. 前置基线核账（`Step 0`）与执行护栏

### 0.1 `Step 0`：门禁先行与画质档位基线对照

- [x] **前置门禁加固（已完成）**：[`apps/web/test/stage3-architecture-locks.test.ts`](../../apps/web/test/stage3-architecture-locks.test.ts) `Lock 11` 与 [`docs/ci.md`](../ci.md) §5.3 已完成职责分账（`reverseDeadmanWatchdog: 6`、`uiCosmeticAndResourceCleanup: 6`、`legacyLifecycleDebt: 13`）、神圣零定时器/零休眠禁区、定时器别名/解构/`.bind` 拦截及正向就绪/呈现符号禁入定时器回调的 AST 硬锁（`npm run ci:docs` `21/21 PASS`，`Lock 1`–`Lock 12` `13/13 PASS`）。
- [ ] **Windows 真机画质档位对照采样（施工启动前零代码补证）**：在 Windows 11 + RTX 5070 Ti 宿主将持久化画质分别切至 `balanced` 与 `performance`，执行 `bash tools/first-frame-probe/run.sh --runs=1` 记录 `zeroNewFrameWindowMs` 与 `appReadyToFirstModelMs`，与已归档 `extreme` 样本（`3.25 s` 无新帧窗口）形成 `PR-1` `precompileAsync()` 优化前后的定量对照基准。

### 0.2 执行环境护栏

1. **会话自举**：每个执行单元启动前先读取 `~/.agents/pstack-models.md` 与 `~/.gemini/config/plugins/pstack/docs/harness/antigravity.md`。
2. **单工作区串行验证**：在 `9.7 GiB` WSL2 环境下，`PR-1` 至 `PR-4` 按拓扑在单工作区依次推进，禁止并发拉起多套无头 Chrome 或并行重型 Cargo 构建。
3. **双层验证预算**：`PR-1`–`PR-3` 运行各自列出的 `1`–`3` 分钟靶向 `Unit / Live / Perf` 门禁；全量 DAG `npm run ci` 集中在 `PR-4` 收口运行一次。

---

## 1. PR 合入顺序、依赖拓扑与 `Lock 11` 债务压降路线

### 1.1 PR 清单

| PR 编号 | 分支名 | 单一交付目标 | `Lock 11` 遗留债棘轮变化 | 前置依赖 | 人工审查门控（Review-Gated） |
| :--- | :--- | :--- | :---: | :--- | :---: |
| **`PR-1`** | `pr1-presentation-machine-and-renderer-fences` | 落地纯领域零定时器 `presentation-machine.ts` 并在 `@fs01/renderer` 的 `RendererEngine` 实例上补齐 `precompileAsync()`、`waitForGpuFrameFence()`、`onContextLifecycle()`，顺手消除 `engine.ts` 后端重建 `50 ms` 盲睡 | `13 -> 12`<br>（`engine.ts` 遗留债 `2 -> 1`） | 当前基线 | 否（纯底层原语与纯领域状态机，无 UI 行为变更） |
| **`PR-2`** | `pr2-zero-timer-paint-barrier-and-receipt-wiring` | 落地零定时器 `rAF -> MessageChannel + visibilitychange` 帧后屏障，在 `viewport-lifecycle.ts` 与 `workstation.ts` 接通两阶段呈现回执、原地画质 revision 栅栏、`sweep` 冷启惰性 `dormant`、诚实 `appReady` 派生与响应式烟雾等待，清退 8 处帧猜测/轮询定时器 | `12 -> 4`<br>（清零 `viewport-lifecycle` `3`、`workstation` `1`、`delayed-busy` 遗留债 `1`、`workstation-debug-bridges` 遗留债 `2`、`smoke-driver` `1`） | 等待 **`PR-1`** 合入 | 否（组合根与端口时序闭环） |
| **`PR-3`** | `pr3-stage-overlay-hardening-and-ui-gates` | `RigStagePane.tsx` 遮罩与 3D 拾取/视角交互改绑 `presenting()`，硬化 `.rig-stage-fallback` 不透明防穿透与 `z-index` 层级，移除 `App.tsx` 人为延迟工作区过渡胶囊，更新 `docs:capture` 与浏览器 UI 门禁 | 维持 `4` | 等待 **`PR-2`** 合入 | **是**（变更 3D 台架准备层视觉、遮罩退场与工作区切换体感） |
| **`PR-4`** | `pr4-tauri-causal-reveal-and-first-frame-gates` | Tauri `lib.rs` 切换为零定时器因果亮窗与首帧栅栏里程碑，升级 `tools/first-frame-probe` 断言零空白过渡帧与 `appReady` 时序不变量，校准 R4/R5 启动预算并完成双端实机与全量 `npm run ci` 终验 | 维持 `4`<br>（Rust `lib.rs` 维持神圣 `0` 休眠） | 等待 **`PR-3`** 合入 | **是（严禁自勾）**（变更桌面端窗口揭幕体验与发版级门禁） |

### 1.2 依赖拓扑图

```mermaid
flowchart LR
  S0["Step 0: Lock 11 门禁已就位 + 画质对照基线"] --> PR1["PR-1: presentation-machine + Renderer 栅栏/precompileAsync/恢复事件 (Debt 13->12)"]
  PR1 --> PR2["PR-2: 零定时器帧屏障 + 两阶段回执/画质栅栏/appReady 接线 (Debt 12->4)"]
  PR2 --> PR3["PR-3 (Review-Gated): 台架不透明遮罩硬化 + presenting 门禁 + UI 接线"]
  PR3 --> PR4["PR-4 (Review-Gated): Tauri 因果亮窗 + 首帧真帧序列门禁 + 全量 CI 终验"]
```

---

## 2. `PR-1`：纯领域呈现状态机与渲染器 GPU 栅栏 / 异步预热原语

### 2.1 核心数据结构与接口签名

在 `apps/web/src/domain/machines/presentation-machine.ts` 定义纯领域状态机（神圣零定时器区）：

```ts
export type PresentationLifecycleState =
  | 'booting'
  | 'preparing'
  | 'presenting'
  | 'dormant'
  | 'failed'
  | 'disposed';

export type PresentationPrepareCause =
  | 'boot'
  | 'activate'
  | 'rebuild'
  | 'recover'
  | 'retry';

export interface PresentationReceipt {
  readonly targetId: string;
  readonly epoch: number;
  readonly frameToken: string;
}

export interface PresentationSnapshot {
  readonly state: PresentationLifecycleState;
  readonly activeTargetId: string | null;
  readonly epoch: number;
  readonly cause: PresentationPrepareCause | null;
  readonly lastReceipt: PresentationReceipt | null;
  readonly failureReason: string | null;
}

export interface PresentationMachine {
  getSnapshot(): PresentationSnapshot;
  subscribe(listener: (snapshot: PresentationSnapshot) => void): () => void;
  markShellMounted(options: { readonly activeTargetId: string | null }): PresentationSnapshot;
  activateTarget(targetId: string, cause?: 'boot' | 'activate'): PresentationSnapshot;
  beginPreparing(cause: 'rebuild' | 'recover'): PresentationSnapshot;
  commitReceipt(receipt: PresentationReceipt): PresentationSnapshot;
  fail(epoch: number, reason: string): PresentationSnapshot;
  retry(): PresentationSnapshot;
  deactivateTarget(): PresentationSnapshot;
  dispose(): PresentationSnapshot;
}
```

在 [`packages/renderer/src/engine.ts`](../../packages/renderer/src/engine.ts)（不新增未消费顶层包导出，严守 `Lock 10`）扩展 `RendererEngine` 实例接口：

```ts
export type RendererContextLifecycleEvent =
  | { readonly kind: 'context-lost'; readonly backend: 'webgpu' | 'webgl2'; readonly reason: string }
  | { readonly kind: 'recovery-ready'; readonly backend: 'webgpu' | 'webgl2'; readonly recoveryCount: number }
  | { readonly kind: 'recovery-failed'; readonly backend: 'webgpu' | 'webgl2'; readonly reason: string };

interface RendererEngineAdditions {
  precompileAsync(): Promise<void>;
  waitForGpuFrameFence(): Promise<boolean>;
  onContextLifecycle(listener: (event: RendererContextLifecycleEvent) => void): () => void;
}
```

### 2.2 触碰文件清单

- [ ] `apps/web/src/domain/machines/presentation-machine.ts`（新建）与 [`apps/web/src/domain/machines/index.ts`](../../apps/web/src/domain/machines/index.ts)：实现六态状态机与全部合法/非法转移、旧 `epoch` 幂等丢弃及 `dispose` 终态锁存。
- [ ] [`apps/web/src/domain/workstation/types.ts`](../../apps/web/src/domain/workstation/types.ts)：在 `ViewportController` 上增补可选只读契约 `presentationState?: Accessor<PresentationLifecycleState>`、`presentationCause?: Accessor<PresentationPrepareCause | null>`、`presenting?: Accessor<boolean>`（兼容既有轻量单测桩，同时消费 `domain/machines` 新增导出）。
- [ ] [`packages/renderer/src/postprocessing.ts`](../../packages/renderer/src/postprocessing.ts) 与 [`packages/renderer/src/engine.ts`](../../packages/renderer/src/engine.ts)：
  - 在 `PostProcessingHandle` 与 `RendererEngine` 实现 `precompileAsync()`：WebGPU 后端确保通道与场景材质同步后调用 `await scenePass.compileAsync(renderer)` 及已就绪后处理 `QuadMesh` 的异步编译（触发 `device.createRenderPipelineAsync`）；WebGL2 或已丢失上下文时安全短路；
  - 实现 `waitForGpuFrameFence()`：WebGPU 调用 `await device.queue.onSubmittedWorkDone()` 并核验 `!this.disposed && !this.contextLost`；WebGL2 使用 `gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)` + `gl.flush()`，通过 `requestAnimationFrame` 非阻塞轮询 `gl.clientWaitSync(sync, 0, 0)` 直至完成或上下文丢失，`finally` 调用 `gl.deleteSync(sync)`（无 `requestAnimationFrame` 的测试桩在 `flush()` 后微任务闭合，严禁 `gl.finish()`）；
  - 实现 `onContextLifecycle(listener)`：在 `onWebGLContextLost` / `onDeviceLost` / `scheduleRendererRecovery` 成功或失败分支同步广播事件；
  - 删除 `engine.ts` `rebuildRendererLocked` 中旧渲染器销毁后的 `await new Promise((resolve) => setTimeout(resolve, 50))` 盲睡（`disposeRendererGracefully` 已确定性等待在途渲染与时间戳排空）。
- [ ] [`apps/web/test/stage3-architecture-locks.test.ts`](../../apps/web/test/stage3-architecture-locks.test.ts)：将 `packages/renderer/src/engine.ts` 的 `legacyLifecycleDebt` 从 `2` 收紧至 `1`，`LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET` 从 `13` 收紧至 `12`。
- [ ] `apps/web/test/presentation-machine.test.ts`（新建，零重型依赖自动归入 `web-fast`）与 [`packages/renderer/test/stage2c-fx-lifecycle-remediation.test.ts`](../../packages/renderer/test/stage2c-fx-lifecycle-remediation.test.ts)：覆盖状态机全转移表/竞态回执丢弃，以及 `precompileAsync`、`waitForGpuFrameFence`（WebGPU + WebGL2 `fenceSync` 释放零泄漏）与 `onContextLifecycle` 三事件单测。

### 2.3 验证门禁（Unit / Live / Perf）

- [ ] **Unit**：`npm run ci:docs && pnpm -r typecheck && pnpm --filter @fs01/renderer test && pnpm --filter @fs01/web test` 全绿（含 `Lock 1`–`Lock 12` 棘轮 `13 -> 12` 校验）。
- [ ] **Live**：`FS_REQUIRE_CHROME=1 npm run ci:r3:browser`（29/29 渲染与上下文恢复契约全绿，资源生命周期跟踪器零泄漏）。
- [ ] **Perf**：在 R3 浏览器门禁中核验 `precompileAsync()` 不引入额外常驻 GPU 纹理/RenderTarget（`lifecycle.getStats()` 释放后计数归零），热帧渲染耗时保持无退化。

---

## 3. `PR-2`：零定时器绘制屏障、两阶段呈现回执与组合根接线

### 3.1 核心时序与接口行为

1. **零定时器帧提交屏障（新建 `apps/web/src/ui/hooks/paint-commit.ts` 或置于 `app/composition` 共享，遵守层边界）**：
   - 提供 `waitForVisiblePaintCommit(onCommitted): () => void`（严格 `rAF -> MessageChannel` + `visibilitychange` 恢复，隐藏态绝不假放行）与 `deferAfterSpinnerPaintOrHidden(runWork): () => void`（可见态 `rAF -> MessageChannel`，隐藏态或失焦切后台时立即经 `MessageChannel` 冲刷，无 DOM 环境降级微任务）。
   - 删除 `viewport-lifecycle.ts`、`workstation.ts` 与 `delayed-busy.ts` 中全部三份带 `setTimeout` 的 `scheduleAfterNextPaint` / `scheduleAfterPaintCommit`。
2. **`viewport-lifecycle.ts` 两阶段回执与原地画质栅栏**：
   - 当 `workspaceMode() === 'sweep'` 冷启动时，`RigStagePane` 容器隐藏（`0×0`），`viewport-lifecycle` 保持 `dormant` 并推迟 `createRendererEngine` 直至首次进入 `'rig'` 工作区（消除后台白跑 3 秒 8K WebGPU 编译）；
   - 当目标激活进入 `preparing(epoch, cause)` 后，监听引擎就绪与物理内容就绪（`bundle !== null || suspended() === true`）汇合：汇合达成后依次执行 `await engine.precompileAsync()` $\rightarrow$ `await renderTargetFrame(token)` $\rightarrow$ `await engine.waitForGpuFrameFence()`（达成本步时发出 `onFirstFrameFenceReady` 供宿主里程碑消费）$\rightarrow$ `waitForVisiblePaintCommit`（在 `rAF` 回调内热刷最新帧、置同帧揭幕位、经 `MessageChannel` 闭合 `presentationMachine.commitReceipt({ targetId: 'rig-viewport', epoch, frameToken })`）；
   - 接入 `engine.onContextLifecycle`：`context-lost` 触发 `beginPreparing('recover')`；`recovery-ready` 同步更新 `activeBackend` 并自动重走当前 `epoch` 两阶段回执；`recovery-failed` 触发 `presentationMachine.fail(epoch, reason)` 与 `onViewportBootError`；
   - 原地重型画质变更（`transitionGraphicsPreset` / `transitionGraphicsSettings`）保持 `presenting`，经 `deferAfterSpinnerPaintOrHidden` 合并同帧连点后执行 `setDisplayPreferences` + `precompileAsync()` + 新画质首帧渲染与 `waitForGpuFrameFence()`，**直至 GPU 栅栏闭合才将 `graphicsBusy` 置回 `false`**；`exportPoster` 严格等待 `presenting()` 且无在途画质 revision 后再经单次帧屏障截帧。
3. **组合根 `workstation.ts`、`source-mode.ts` 与响应式烟雾等待**：
   - [`source-mode.ts`](../../apps/web/src/domain/workstation/source-mode.ts) 为 `deriveWorkstationPermissions` 增加可选参数 `rigPresenting = true`，收紧 `canExportPoster: isRig && !isSuspended && rigPresenting`；
   - `transitionWorkspaceMode` 在热态 `sweep -> rig` 时当帧同步切换 `workspaceMode`、执行 `resize` 并激活 `preparing('activate')`，废除 `workspaceTransitioning` 的双层 `20 ms` 定时器；
   - `createBootMilestoneTracker` 按设计文档 §7.2 派生一次性 `appReady`（`failed` 态保持 `appReady() === false` 并发出 `fs01-boot-failed` 里程碑；首次 GPU 栅栏完成发出 `fs01-first-frame-fence` 里程碑）；
   - [`workstation-debug-bridges.ts`](../../apps/web/src/app/composition/workstation-debug-bridges.ts) 中 `runPresetCompare` 的两处 `while (status === 'solving') await setTimeout(25)` 改为基于 `physicsMachine.subscribe` 的零定时器事件等待；[`smoke-driver.ts`](../../apps/web/src/platform/desktop/smoke-driver.ts) 中 `waitUntil` 的 `setTimeout(tick, 25)` 改为响应式 `createRoot + createEffect` 订阅 + 既有 `AbortSignal.timeout`，并在等待 `appReady` 时同步短路监听 `store.bootError() !== null` 以便渲染失败时即时报错退出。

### 3.2 触碰文件清单与 `Lock 11` 棘轮收紧

- [ ] [`apps/web/src/domain/workstation/source-mode.ts`](../../apps/web/src/domain/workstation/source-mode.ts)、[`apps/web/src/domain/workstation/types.ts`](../../apps/web/src/domain/workstation/types.ts)
- [ ] [`apps/web/src/ui/hooks/delayed-busy.ts`](../../apps/web/src/ui/hooks/delayed-busy.ts)（移除基于 `setTimeout` 的 `scheduleAfterNextPaint` 或切换为零定时器 `deferAfterSpinnerPaintOrHidden`）
- [ ] [`apps/web/src/app/composition/viewport-lifecycle.ts`](../../apps/web/src/app/composition/viewport-lifecycle.ts)、[`apps/web/src/app/composition/workstation.ts`](../../apps/web/src/app/composition/workstation.ts)、[`apps/web/src/app/composition/workstation-debug-bridges.ts`](../../apps/web/src/app/composition/workstation-debug-bridges.ts)
- [ ] [`apps/web/src/platform/desktop/tauri-ipc.ts`](../../apps/web/src/platform/desktop/tauri-ipc.ts)（扩展 `MilestonePayload.milestone` 联合类型纳入 `'fs01-first-frame-fence' | 'fs01-boot-failed'`，不新增 IPC 命令）与 [`apps/web/src/platform/desktop/smoke-driver.ts`](../../apps/web/src/platform/desktop/smoke-driver.ts)
- [ ] [`apps/web/test/stage3-architecture-locks.test.ts`](../../apps/web/test/stage3-architecture-locks.test.ts)：从 `LOCK11_TS_SETTIMEOUT_POLICY` 与 `LOCK11_QUARANTINED_LEGACY_DEBT_CEILINGS` 中彻底移除 `viewport-lifecycle.ts`（`3 -> 0`）、`workstation.ts`（`1 -> 0`）、`smoke-driver.ts`（`1 -> 0`），并移除 `delayed-busy.ts`（遗留债 `1 -> 0`）与 `workstation-debug-bridges.ts`（遗留债 `2 -> 0`）的遗留债条目，将 **`LOCK11_LEGACY_LIFECYCLE_DEBT_TOTAL_RATCHET` 从 `12` 锁紧至 `4`**，同步更新 [`docs/ci.md`](../ci.md) §5.3 计数描述。
- [ ] 更新并扩充单测：[`apps/web/test/transition-lifecycle.test.ts`](../../apps/web/test/transition-lifecycle.test.ts)、[`apps/web/test/ui-delayed-busy-and-boot.test.ts`](../../apps/web/test/ui-delayed-busy-and-boot.test.ts)、[`apps/web/test/runtime-lifecycle-remediation.test.ts`](../../apps/web/test/runtime-lifecycle-remediation.test.ts)（`WR-P1-05` 对齐 `failed` 态 `appReady() === false` 与 2D 功能照常可用）、[`apps/web/test/stage2a-source-mode-state.test.ts`](../../apps/web/test/stage2a-source-mode-state.test.ts)。

### 3.3 验证门禁（Unit / Live / Perf）

- [ ] **Unit**：`npm run ci:docs && pnpm -r typecheck && pnpm --filter @fs01/web test` 全量通过（验证 `LOCK11` 总遗留债棘轮精确等于 `4`，`viewport-lifecycle.ts` 与 `workstation.ts` `setTimeout` 计数精确为 `0`）。
- [ ] **Live**：`VITE_FS01_HARNESS=1 pnpm --filter @fs01/web build && FS_REQUIRE_CHROME=1 npm run ci:r4:workbench` 通过，确认 `appReady() === true` 时首帧 GPU 栅栏与合成提交均已完成。
- [ ] **Perf**：同帧连续调用 3 次 `transitionGraphicsPreset('performance' -> 'high' -> 'extreme')` 仅触发 `1` 次底层 `setDisplayPreferences` 与 `precompileAsync`，且 `sweep` 模式冷启动期间 `createRendererEngine` 调用次数为 `0`。

---

## 4. `PR-3`（Review-Gated）：3D 台架不透明保护层硬化与 UI 呈现门禁接线

### 4.1 触碰文件清单

- [ ] [`apps/web/src/ui/components/RigStagePane.tsx`](../../apps/web/src/ui/components/RigStagePane.tsx)：
  - 将 `.rig-stage-fallback` 显隐条件从 `!viewport.mounted()` 切换为呈现生命周期谓词（当 `viewport.presenting` 存在时：处于 `booting`、`failed` 或 `preparing` 且 `cause !== 'activate'` 时保持挂载，直至两阶段回执同帧揭幕才卸载；轻量旧单测桩无 `presenting` 时回退 `mounted`）；
  - 在 `!isPresenting()` 期间门禁拦截 `handlePointerMove` / `handlePointerDown` / `handlePointerUp`（禁止未呈现画布触发 `hoverAt` / `pickAt`），并为 `#rigStageUnderlay` 的相机栏与浮层按钮同步施加未呈现禁用保护。
- [ ] [`apps/web/src/ui/styles/workstation.css`](../../apps/web/src/ui/styles/workstation.css)：
  - 硬化 `.rig-stage-fallback`：补齐不透明深色底（与台架径向暗底一致，叠 36px 工业网格线，严禁 `transparent` 透出底层未提交画布）、改为 `pointer-events: auto`、将 `z-index` 提升至 `25`（彻底遮盖 `z-index: 15` 的 `#rigPickHud`“拾取就绪”与相机控制栏，同时低于 `z-index: 30` 的 `.rig-boot-error`），维持 `backdrop-filter: none`。
- [ ] [`apps/web/src/App.tsx`](../../apps/web/src/App.tsx)：移除热态 `sweep -> rig` 已无需展示的人为延迟胶囊 `[data-workspace-transition-pill]`（保留 `CarpetSweepWorkspace`、`GraphicsSettingsModal`、`SelfTestModal` 的 `<Suspense>` 加载层不变）。
- [ ] [`tools/capture-docs-nextgen.mjs`](../../tools/capture-docs-nextgen.mjs) 与 [`tools/verify-ui-harness.mjs`](../../tools/verify-ui-harness.mjs)：将 `capture-docs-nextgen.mjs` 从 `sweep` 切回 `rig` 后的等待条件从 `!s.viewport.mounted()` 升级为 `!(s.viewport.presenting ? s.viewport.presenting() : s.viewport.mounted())`；在 `verify-ui-harness.mjs` 增补 `.rig-stage-fallback` 不透明度、`z-index > #rigPickHud`、`badBlur === []` 与就绪后零遮罩残留断言。
- [ ] 更新 [`apps/web/test/ui-delayed-busy-and-boot.test.ts`](../../apps/web/test/ui-delayed-busy-and-boot.test.ts) 与 [`apps/web/test/ui-transitions-wiring.test.ts`](../../apps/web/test/ui-transitions-wiring.test.ts)：将“引擎 `mounted` 早于 `appReady` 即提前撤下 `.rig-stage-fallback`”的旧用例修正为“`mounted === true` 但 `presenting === false` 期间 `.rig-stage-fallback` 必须持续遮护且阻断拾取，直至 `presenting === true` 才卸载”。

### 4.2 验证门禁（Unit / Live / Perf / 人工审查）

- [ ] **Unit**：`npm run ci:docs && pnpm -r typecheck && pnpm --filter @fs01/web test` 全绿。
- [ ] **Live**：
  1. `VITE_FS01_HARNESS=1 pnpm --filter @fs01/web build && FS_REQUIRE_CHROME=1 npm run ci:browser` **6/6 无头 Chrome 门禁全绿**；
  2. `pnpm -r build && npm run docs:capture` 核验 13/13 张官方截图完整呈现 3D 赛车且零遮罩残影（核验后还原受控截图工作区或确认无漂移）。
- [ ] **Perf**：生产构建 `apps/web/dist/index.html < 3,500 B`、`badBlur.length === 0`、`canvas2dTextureUploads === 0`、`1280×800` 与 `1440×900` 顶栏零横向溢出。
- [ ] **人工审查门控（Review-Gated）**：核验冷启动准备层不透出“拾取就绪”HUD、撤罩与 3D 赛车同帧切换零空白闪烁、`sweep <-> rig` 往返零胶囊闪屏与画质弹窗原地切换背景不黑屏 `[待人工签收：PR-3 台架遮罩与工作区过渡视觉体感复核]`。

---

## 5. `PR-4`（Review-Gated）：Tauri 零定时器因果揭幕、首帧真帧门禁与双端收口

### 5.1 触碰文件清单

- [ ] [`apps/desktop/src-tauri/src/lib.rs`](../../apps/desktop/src-tauri/src/lib.rs)：
  - 维持 **15 项生产 `APP_COMMANDS`** 零变化，复用 `fs01_report_milestone`；
  - 在 `MilestoneRecord` 中增补 `spawn_to_first_frame_fence_ms: Option<f64>`、`web_first_frame_fence_ms: Option<f64>` 与 `boot_failed: bool`；
  - 移除 `on_page_load(PageLoadEvent::Finished)` 中的无条件 `reveal_main_window_once`；改为纯因果亮窗判定 `should_reveal_main_window(&payload, &guard)`：当收到 `"fs01-first-frame-fence"`、`"fs01-app-ready"`、`"fs01-boot-failed"`，或收到 `"fs01-shell-ready"` 且 `guard.deferred_no_hw_gpu` 为真时幂等调用 `reveal_main_window_once(&app)`（零 `thread::sleep`、零后台定时器，补齐 Rust 单元测试覆盖全部 4 条因果亮窗分支与关机锁存互斥）。
- [ ] [`apps/web/src/main.tsx`](../../apps/web/src/main.tsx)：挂载顶层未捕获异常/Promise 拒绝向 `fs01-boot-failed` 里程碑的确定性上报钩子，确保极端早期前端异常同样即时亮窗可见。
- [ ] [`tools/first-frame-probe/agent.js`](../../tools/first-frame-probe/agent.js) 与 [`tools/first-frame-probe/probe.mjs`](../../tools/first-frame-probe/probe.mjs)：
  - 采集 `fs01-first-frame-fence`、`fs01-app-ready`、`fs01-boot-failed` 标记与 `presentationState`；
  - 新增结构化真帧门禁判定 `assertions`：① `blank3dFrameCount === 0`（从最后一张准备层帧到首张带 3D 赛车帧之间零空白视口帧）；② `appReadyNotBeforeFirst3d`（`fs01-app-ready` 不早于首帧回执）；③ 输出 `zeroNewFrameWindowMs` 与 `Step 0` 基线对比摘要。
- [ ] [`tools/verify-r4-workbench.mjs`](../../tools/verify-r4-workbench.mjs) 与 [`tools/verify-r5-desktop.mjs`](../../tools/verify-r5-desktop.mjs)：
  - `verify-r4-workbench.mjs` 对 `warmBoot.deferredNoHwGpu` 下的 `warmAppBudgetMs` 纳入 `ciCpuScale` 缩放（适配远端 4-vCPU SwiftShader 完整首帧栅栏耗时），并记录 `firstFrameFenceMs`；
  - `verify-r5-desktop.mjs` 在 `hostMilestones` 校验并输出 `spawnToFirstFrameFenceMs`，基于 Windows / Linux 硬件 GPU 实测校准 `APP_READY_P95_LIMIT_MS`。
- [ ] 同步更新 [`docs/TODO.md`](../TODO.md) 第 5 项与 [`docs/README.md`](../README.md) 状态描述。

### 5.2 验证门禁（Unit / Live / Perf / 人工终验）

- [ ] **Unit**：`npm run ci:docs && npm run ci:rust && pnpm -r typecheck && pnpm -r test` 全绿（含 `src-tauri` 亮窗状态机单测与 `Lock 1`–`Lock 12`）。
- [ ] **Live**：
  1. Windows 11 + RTX 5070 Ti + WebView2 真机运行 `bash tools/first-frame-probe/run.sh`（连续多轮启动）：确认 `blank3dFrameCount === 0`、无冻结加载环暴露、`fs01-app-ready` 与可见 3D 首帧语义对齐；
  2. Linux 宿主运行 `npm run ci:r5:desktop`（含 TTI 与全链路原生扫参/Parquet E2E）通过；
  3. 运行全量本地 DAG `npm run ci` 一次全绿。
- [ ] **Perf**：记录 Windows 硬件 GPU 下 `spawnToFirstFrameFenceMs`、`spawnToAppReadyMs` 与 Web 浏览器/热重载路径 `zeroNewFrameWindowMs`（对比 `Step 0` 基线确认 Viz 无帧窗口显著收窄且稳态帧时维持 `p95 <= 3.5 ms`）。
- [ ] **人工审查门控（Review-Gated，严禁自勾）**：交付 Windows 实机冷启动/崩溃重载录屏与 `first-frame-probe` 对照报告，由主理人确认桌面端双击启动与界面过渡体感并签收 `[待人工签收：PR-4 Windows/Linux 双端首帧揭幕与全量门禁终验]`。
