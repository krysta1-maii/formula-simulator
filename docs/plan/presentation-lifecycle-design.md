# FS-01 呈现生命周期状态机与零定时器回执架构设计

| 项目 | 架构口径 |
| :--- | :--- |
| **文档状态** | **架构设计定稿（已衔接 `Lock 11` 正向状态零时间推导门禁；当前未改动运行时产品源码）** |
| **前置基线** | `v0.14.1`（Windows 真机首帧调查 `b22d591` + `Lock 11` 职责分账与正向转移零定时器加固） |
| **上游证据** | [`docs/review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md`](../review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md) · [`evidence/first-frame-presentation-2026-12-15/`](../review/evidence/first-frame-presentation-2026-12-15/README.md) |
| **配套施工计划** | [`docs/plan/presentation-lifecycle-execution-plan.md`](presentation-lifecycle-execution-plan.md) |
| **职责边界** | 定义呈现表面“何时存在一张用户真实可见的目标内容帧、何时允许卸载保护遮罩、何时放行依赖画面的交互与导出、如何向组合根与桌面宿主提供确定性里程碑”；不复制物理、播控、镜头或具体异步操作的业务状态 |

---

## 1. 问题本质与四层耦合根因

Windows 11 + RTX 5070 Ti + WebView2（WebGPU 后端，`extreme` 画质）三次连续冷启动探针实测与源码追踪表明，“加载环先转后冻、闪过空白 3D 底色后再出赛车、`fs01-app-ready` 提前 3.7 s 触发”并非单一 CSS 动画缺陷，而是四层机制耦合失配的结果：

1. **提前卸载遮罩与未等待异步渲染导致空白过渡帧（语义失真）**
   - [`apps/web/src/app/composition/viewport-lifecycle.ts`](../../apps/web/src/app/composition/viewport-lifecycle.ts) 在 `createRendererEngine` 返回瞬间即同步调用 `setViewportMounted(true)`（直接卸载 [`RigStagePane.tsx`](../../apps/web/src/ui/components/RigStagePane.tsx) 的 `.rig-stage-fallback` 加载层），随后调用 `renderRigNow(0)` 却**不等待 `engine.renderFrame()` 返回的 Promise**，紧接着立即调用 `onViewportMounted()` 发出 `fs01-app-ready`。
   - 对照样本 C（[`run-c/report.json`](../review/evidence/first-frame-presentation-2026-12-15/run-c/report.json)）：`longTasks[1]`（页面时间 `586–1243 ms`）内已删除遮罩 DOM，而 `renderFrame()` 内部在纹理上传/管线准备处遇到 `await` 让出事件循环；恰好在 `1243 ms` 与 `longTasks[2]`（`1260–1485 ms` `_copyImageToTexture` 与首次队列提交）之间的空隙，`1254 ms` 触发了一次 `requestAnimationFrame`，合成出了**遮罩已删、WebGPU 尚未提交任何像素**的空白 3D 视口帧（`02-blank-4.20s.jpg`）。
   - 同时 `mountViewport()` 与 `store.boot()` 并发无汇合门禁：若引擎先初始化完成而首包 `EpisodeBundleV2` 尚未解出，首轮 `renderRigNow` 会以 `frameArg = null` 空跑默认姿态。

2. **同步 WebGPU 管线创建压塞 GPU 进程与 Viz 显示合成器（无新帧窗口）**
   - 正常情况下，纯合成器属性（`transform: rotate(360deg)` / `opacity`）在渲染进程 JS 主线程阻塞时仍可由浏览器合成器线程驱动旋转。但样本 C 在 `1.8–4.1 s` 渲染进程 JS 主线程几乎完全空闲、定时器与 CDP 轮询 `1–2 ms` 响应的情况下，整窗依然出现 **`3.25 s` 零新帧窗口**（`rAF` 停摆 `2.61 s`）。
   - 根因位于 `three/webgpu`（`v0.180.0`）调用路径：未先行执行 `compileAsync` 时，`renderAsync()` 内部 `_compilationPromises === null`，首次绘制会为全套通道（`8192` 阴影、MSAA MRT、17+ 车体/场地 TSL 节点材质、`full_32` GTAO、降噪、5 级 Bloom、3 趟 SMAA）批量调用**同步 `GPUDevice.createRenderPipeline(descriptor)`**。
   - 在 Chromium Dawn Wire 架构中，同步 `createRenderPipeline` 在渲染进程立即返回客户端句柄（故 JS 主线程看似空闲），却将大批量同步 D3D12 PSO 编译任务直接压入 **GPU 进程主通道**；而 Chromium **Viz 显示合成器**同样驻留并依赖 GPU 进程，导致整个 WebView2 窗口在 PSO 批量编译完成前无法合成任何新帧。

3. **桌面宿主无条件抢跑亮窗（架空隐藏初态与内联启动屏）**
   - [`apps/desktop/src-tauri/tauri.conf.json`](../../apps/desktop/src-tauri/tauri.conf.json) 虽将主窗口设为 `"visible": false`，但 [`apps/desktop/src-tauri/src/lib.rs`](../../apps/desktop/src-tauri/src/lib.rs) 在 `PageLoadEvent::Finished`（样本 C 页面时间 `254.5 ms`）与 `fs01-shell-ready`（`252.6 ms`）均立即执行 `window.show()`；此时 [`main.tsx`](../../apps/web/src/main.tsx) 已清除了 `index.html` 的 `#fs01BootSplash`，窗口在 `~0.6 s` 提前暴露，将随后的 `3.25 s` 合成器停摆完整呈现在屏幕上。

4. **用 `20 ms` 定时器猜测绘制时机与准备层样式缺陷（历史生命周期补丁）**
   - `viewport-lifecycle.ts`、`workstation.ts` 与 `delayed-busy.ts` 中的 `scheduleAfterNextPaint(..., 20)` / `scheduleAfterPaintCommit(..., 20)` 以 `setTimeout(..., 20)` 与 `rAF` 竞速：一旦单帧或 GPU 停顿超过 `20 ms`，定时器在转圈帧根本未上屏前抢跑执行同步重计算或提前清零过渡态；`graphicsBusy` 也在 `setDisplayPreferences` 置脏后的 `finally` 中同步清零，早于新画质管线真实编译出帧。
   - [`workstation.css`](../../apps/web/src/ui/styles/workstation.css) 中 `.rig-stage-fallback` 背景含 `transparent`、设了 `pointer-events: none`，且 `z-index: 5` 低于 `#rigPickHud`（`z-index: 15`），导致准备期右上角已叠出“拾取就绪”且未物理拦截底层画布指针事件。

---

## 2. 核心架构公理

本设计确立两条不可违背的架构公理：

1. **公理一：呈现真值与等待反馈彻底解耦**
   - **呈现生命周期（真值层）**只依据适配器赚取的**呈现回执（Presentation Receipt）**判定“目标内容帧是否已真实上屏”，统一收口遮罩退场、3D 交互/拾取放行、海报导出门禁与 `appReady` 派生。
   - **加载动画与窗口揭幕（反馈与策略层）**在 `preparing` 期间不承诺页面帧率恒定，不参与任何就绪推导；通过渲染器 `compileAsync`（`createRenderPipelineAsync` 后台线程编译）释放 Viz 合成器，并配合宿主因果揭幕策略改善体感。

2. **公理二：正向状态绝不靠时间推导（已由 `Lock 11` AST 门禁固化）**
   - 凡是将系统推向“已挂载就绪 / 已呈现 / 撤下保护遮罩 / 放行交互或导出 / 触发就绪里程碑 / 宿主亮窗”的正向转移，**100% 必须由确定性因果事件驱动（零 `setTimeout`、零 `setInterval`、零线程 `sleep`）**。
   - 定时器在全仓仅允许存在于两类与状态机真值严格绝缘的边界（受 [`stage3-architecture-locks.test.ts`](../../apps/web/test/stage3-architecture-locks.test.ts) `Lock 11` 监督）：① 跨不可信外部边界的**逆向熔断看门狗**（超时出口只能是 `reject` / `abort` / `failed` / 析构排空）；② **纯人因装饰时长**（Toast 自动收起、定位高亮淡出、非阻塞提示滞回、`<a download>` URL 延迟释放）。

---

## 3. 分层落位与核心术语

### 3.1 四层单向依赖落位

严守 [`layer-boundary-contract.test.ts`](../../apps/web/test/layer-boundary-contract.test.ts) 单向依赖矩阵与 `Lock 10` / `Lock 11`：

- **`domain/machines/presentation-machine.ts`（纯领域状态机，神圣零定时器区）**：零 DOM、零 WebGPU/WebGL、零 `setTimeout`/`rAF` 导入；只消费呈现域事件并输出不可变状态快照与订阅通知。
- **`packages/renderer`（渲染引擎原语层）**：在 `RendererEngine` 实例上提供异步管线预热 `precompileAsync()`、GPU 执行完成栅栏 `waitForGpuFrameFence()` 与上下文丢失/恢复生命周期回调 `onContextLifecycle()`。
- **`app/composition/viewport-lifecycle.ts` & `workstation.ts`（唯一组合根）**：编排物理首包内容汇合、两阶段呈现回执采集（GPU 栅栏 + 零定时器 `rAF -> MessageChannel + visibilitychange` 合成提交屏障）、原地画质重配 revision 追踪，以及一次性 `appReady` 与桌面里程碑派生。
- **`ui/components/` & `apps/desktop/src-tauri/`（只读视图与宿主策略层）**：`RigStagePane.tsx` 仅按呈现状态与 `cause` 决定遮罩与交互门禁；Tauri `lib.rs` 仅消费确定性里程碑与硬件事实决定窗口揭幕时机，结果绝不回写生命周期状态机。

### 3.2 核心术语

- **目标（`targetId`）**：呈现表面在一次挂载中的承载对象标识（当前核心实例为 `'rig-viewport'`；其他独立表面若需纳入，使用同构小状态机的独立实例，严禁做多表面笛卡尔积状态机）。
- **激活纪元（`epoch`）**：单调递增正整数（初值 `0`，首次进入 `preparing` 起为 `1`）。当且仅当**当前画布像素不再可信**（首次挂载、切换渲染后端销毁重建画布、GPU 上下文丢失恢复、从隐藏 `dormant` 重新激活、从 `failed` 重试）时递增；常规物理求解、播控推进、镜头运动、图层开关与**原地画质参数重配**均不递增 `epoch`。
- **内容帧令牌（`frameToken`）**：组合根为某 `epoch` 内“已满足业务内容前置条件的目标帧”分配的单调令牌，绑定 `(epoch, episodeEpoch | 'suspended-baseline', geometryRevision)`，绝非裸 `frameSeq` 计数器或未绑定物理初态的空跑帧。
- **呈现回执（`PresentationReceipt`）**：绑定 `{ targetId, epoch, frameToken }` 的不可伪造事实，仅在 **GPU 执行完成栅栏 + 同帧撤罩合成提交屏障** 双重闭合后签发。
- **准备原因（`cause`）**：`'boot' | 'activate' | 'rebuild' | 'recover' | 'retry'`，挂在 `preparing` 状态上的只读属性，供诊断与视图层区分“无像素冷画布遮罩”与“热态引擎重激活”，不扩张状态数量。

---

## 4. 状态集合、转移规则与状态空间剪枝

### 4.1 六态最小完备集

两个阶段仅在**对外画面承诺或允许的用户动作集合不同**时才拆分为不同状态：

| 状态 | 成立条件 | 对外承诺与动作门禁 |
| :--- | :--- | :--- |
| `booting` | 状态机实例已创建，工作站壳层尚未完成挂载或尚未决策首个目标去向 | 仅承诺启动占位；禁止 3D 拾取/相机交互/当前帧海报导出；`appReady` 未达成 |
| `preparing` | 壳层已挂载且存在活动目标，当前 `epoch` 尚未收到匹配的 `PresentationReceipt` | 当前画布未被证明拥有最新有效可见帧；禁止 3D 拾取/交互/海报导出；携带 `cause`；不承诺期间页面帧连续推进 |
| `presenting` | 当前活动目标在当前 `epoch` 已收到匹配 `PresentationReceipt` | 3D 画面真实可见且可信；保护遮罩必须已退场；允许 3D 拾取/交互/海报导出 |
| `dormant` | 目标表面被有意停用/隐藏（如工作区处于 `sweep` 热力图室，或视口已显式卸载） | 不承诺存在可见帧；底层 `RendererEngine` 允许保活或惰性未建；重新激活必须递增 `epoch` 经 `preparing` 赚取新回执 |
| `failed` | 渲染器初始化或上下文恢复发生不可自动恢复的失败 | 显示错误诊断条并停转加载环；禁止依赖 3D 画面的导出与拾取；仅允许显式重试（新 `epoch` `preparing`）或销毁 |
| `disposed` | 组合根释放生命周期实例 | 终态，忽略一切后续事件与迟到回执 |

### 4.2 合法状态转移表

```text
booting   --shellMounted(active=true, cause='boot')--------> preparing(epoch=1, cause='boot')
booting   --shellMounted(active=false)---------------------> dormant(epoch=0)
booting   --presentationFailed(epoch, reason)--------------> failed

preparing --framePresented(receipt.epoch === currentEpoch)-> presenting
preparing --deactivateTarget-------------------------------> dormant
preparing --beginPreparing(cause: 'rebuild'|'recover')-----> preparing(epoch + 1, cause)
preparing --presentationFailed(epoch === currentEpoch)-----> failed

presenting --deactivateTarget------------------------------> dormant
presenting --beginPreparing(cause: 'rebuild'|'recover')----> preparing(epoch + 1, cause)
presenting --presentationFailed(epoch === currentEpoch)----> failed

dormant   --activateTarget(cause: 'boot'|'activate')-------> preparing(epoch + 1, cause)

failed    --retryTarget------------------------------------> preparing(epoch + 1, cause='retry')
failed    --deactivateTarget-------------------------------> dormant

*         --dispose----------------------------------------> disposed
```

**不变量约束**：
1. `booting -> presenting`、`dormant -> presenting`、`failed -> presenting` 均非法，任何路径进入 `presenting` 必经当前 `epoch` 的 `preparing` 并校验 `receipt.targetId === activeTargetId && receipt.epoch === currentEpoch`。
2. 迟到的旧 `epoch` 回执或旧 `epoch` 失败事件一律静默丢弃，从根源上消除重建/切工作区竞态，无需引入 `stale-frame` 或 `presenting-old-while-preparing-new` 状态。
3. 无任何基于超时或帧率卡顿的状态转移边。

### 4.3 关键状态剪枝与边界裁决

1. **不增设 GPU 子阶段状态**：`shader-compiling`、`texture-uploading`、`fence-waiting`、`stalled` 均不作为状态机状态（对外动作门禁完全等同于 `preparing`），仅作为诊断里程碑（如 `engineInitialized`、`precompileDone`、`firstFrameFence`）记录耗时。
2. **原地画质重配留在 `presenting`，绝不退回 `preparing`**：
   - 用户在 `GraphicsSettingsModal` 内切换画质预设、阴影分辨率、`highPoly`、抗锯齿或 GTAO 时，底层 `<canvas>` 并未销毁，弹窗背后的上一帧 3D 赛车画面依然有效可见。若递增 `epoch` 退回 `preparing` 并盖上 `.rig-stage-fallback`，每次点击画质按钮都会导致背景整块 3D 台架黑屏闪烁。
   - 架构裁决：原地画质切换**保持 `presenting`**，由 `viewport-lifecycle` 内独立的单调 `graphicsRevision` 追踪：目标配置信号当帧同步提交（按钮激活态即时对齐）$\rightarrow$ 置 `graphicsBusy = true` $\rightarrow$ 经零定时器帧后屏障让弹窗内“管线更新中…”Spinner 先上屏 $\rightarrow$ 执行 `precompileAsync()` + 新配置首帧 `renderFrame` + `waitForGpuFrameFence()` $\rightarrow$ 栅栏闭合后才清零 `graphicsBusy`（若期间用户连点多个档位，自动合并为最新 `graphicsRevision`；若期间调用 `exportPoster`，先 `await` 在途 `graphicsRevision` 栅栏再截帧）。
   - 唯有 `setRenderBackend('webgpu' <-> 'webgl2')`（会移除旧 `<canvas>` 重建上下文）或 `onContextLifecycle('context-lost')` 才递增 `epoch` 进入 `preparing('rebuild' | 'recover')`。
3. **区分 `viewport.mounted()` 与 `viewport.presenting()`**：
   - `viewport.mounted()` 保留其既有物理语义：“`RendererEngine` 实例已创建并挂载至容器”（供底层生命周期与资源回收单测核验）；
   - 新增 `viewport.presentationState()`、`viewport.presentationCause()` 与派生布尔 `viewport.presenting()`（`presentationState() === 'presenting'`）。**遮罩退场、3D 指针拾取/拖拽门禁、`canExportPoster`、`appReady` 全部严格绑定 `presenting()`，彻底与 `mounted()` 脱钩。**

---

## 5. 跨宿主两阶段“呈现回执”与零定时器帧后屏障

### 5.1 首帧 `frameToken` 的业务内容汇合条件（防空跑 + 防死锁）

在 `preparing` 状态下，并非任意一次 `renderFrame` 都有资格申领首帧回执。组合根仅在以下**内容就绪析取条件**成立时才签发该 `epoch` 的目标 `frameToken`：

$$\text{contentReadyForReceipt} := (\text{physics.bundle}() \neq \text{null}) \lor (\text{physics.suspended}() = \text{true})$$

- **常规可行路径（`bundle !== null`）**：必须先完成 `syncTrackGeometry(bundle, focusTrackId)` 与 `sampleCurrentFrameIntoBuffers()`，确保编译和呈现的第一帧就是真实求解出的初态赛车姿态，消除先画默认姿态再跳变的二次编译与视觉闪跳。
- **合法不可行挂起路径（`suspended === true && bundle === null`）**：当冷启动输入不可行且无回退（如单测 `V-P1-07` 或导入/自定义不可行态）时，`#rigSuspendedOverlay` 违规诊断遮罩本身即为权威视图，此时允许以基准几何完成首帧回执闭合 `presenting` 与 `appReady`，绝不因 `bundle === null` 永久死锁。

### 5.2 两阶段呈现回执协议（彻底消灭 `02-blank-4.20s.jpg` 空白帧）

针对样本 C 暴露的“DOM 撤罩帧早于 WebGPU 交换链出图帧”以及 WebGPU 规范中 `context.getCurrentTexture()` 跨异步宏任务自动提交过期的特性，回执赚取严格分两阶段执行：

```text
[内容汇合]
   │
   ▼
(0) engine.precompileAsync()          ──► WebGPU 走 createRenderPipelineAsync（Dawn 后台线程编译，不锁 Viz）
   │
   ▼
(1) engine.renderFrame(targetFrame)
    + engine.waitForGpuFrameFence()   ──► 阶段一：GPU 执行完成栅栏
   │                                      • WebGPU: await device.queue.onSubmittedWorkDone() 且 drawCalls > 0
   │                                      • WebGL2: gl.fenceSync + gl.flush()，随 rAF 非阻塞 clientWaitSync
   ▼                                      （至此全套管线 100% 已入热缓存，单帧热刷 < 1 ms）
(2) 同一 requestAnimationFrame 回调内：
    • 若阶段一跨越了异步宏任务，热刷一次当前 targetFrame（确保当前帧 swapchain 纹理有效）
    • 同步解除遮罩遮挡（进入同帧揭幕提交，使“移除遮罩 DOM”与“有效 <canvas> 纹理”处于同一浏览器合成事务）
    • 投递 MessageChannel.port2.postMessage
   │
   ▼
(3) MessageChannel.port1.onmessage    ──► 阶段二：浏览器 Update-the-rendering 合成提交完成
    • 校验 epoch 未变更、未 dispose、visibilityState !== 'hidden'
    • 发出 framePresented({ targetId, epoch, frameToken }) ──► 状态机进入 presenting
```

### 5.3 零定时器绘制提交原语（`rAF + MessageChannel + visibilitychange`）

彻底废除全仓三处带 `setTimeout(..., 20)` / `setTimeout(..., 0)` 的 `scheduleAfterNextPaint` / `scheduleAfterPaintCommit`，统一为两个 **0 定时器**因果原语：

1. **`waitForVisiblePaintCommit(onCommitted)`（用于呈现回执阶段二）**：
   - 若 `document.visibilityState === 'visible'`：请求 `requestAnimationFrame`，在 `rAF` 回调内通过 `MessageChannel` 投递紧随 *Update the rendering* 之后的消息宏任务；当该宏任务执行且 `visibilityState === 'visible'` 时触发 `onCommitted`。
   - 若当前 `visibilityState === 'hidden'`（或等待期间触发 `visibilitychange -> hidden`）：**绝不伪造已呈现回执**，状态机诚实保持 `preparing`，挂起等待 `visibilitychange -> visible` 事件恢复后再走 `rAF -> MessageChannel` 签发回执。
2. **`deferAfterSpinnerPaintOrHidden(runWork)`（用于原地画质刷入与海报导出前让出 1 帧画 Spinner）**：
   - 若 `typeof requestAnimationFrame !== 'function'` 或 `document.visibilityState === 'hidden'`：用户当前不可见页面，无需等待绘制，直接经 `MessageChannel`（或微任务）执行 `runWork`；
   - 若前台可见：走 `rAF -> MessageChannel` 确保 Spinner 已提交给合成器后再执行 `runWork`；若等待 `rAF` 期间收到 `visibilitychange -> hidden`，立即取消 `rAF` 并经 `MessageChannel` 冲刷 `runWork`，后台绝不挂死，**全程 0 `setTimeout`**。

---

## 6. 等待期防冻结、遮罩分级与桌面宿主因果揭幕

### 6.1 渲染器异步管线预编译（源头缓解 Viz 合成器饥饿）

在 `@fs01/renderer` 新增 `precompileAsync()`：
- **WebGPU 路径**：在首次 `renderFrame`（及重型画质通道重建后首次刷帧）前，确保场景矩阵、灯光、MRT 与背景节点就位后调用 `await scenePass.compileAsync(renderer)`（并对已初始化材质的后处理 `QuadMesh` 执行异步预编译），强制 Three.js 走 `device.createRenderPipelineAsync(descriptor)`（Dawn 后台工作线程池并行编译 PSO），避免大批量同步 PSO 编译长时间独占 GPU 进程主通道，释放 Viz 合成器以维持网页端/热重载等待期内 `LoadingSpinner` 的连续帧合成。
- **WebGL2 路径**：若扩展 `KHR_parallel_shader_compile` 可用则配合 `COMPLETION_STATUS_KHR` 非阻塞轮询，不可用时退化为幂等空操作并交由 `gl.fenceSync` 栅栏兜底。

### 6.2 视图层按 `cause` 分级遮罩与 CSS 硬化

1. **`cause ∈ {'boot', 'rebuild', 'recover', 'retry'}` 或 `state === 'failed'`**：
   - 画布尚无任何可信像素，`0 ms` 立即渲染 `.rig-stage-fallback`（`failed` 态隐藏旋转圆环、突出 `.rig-boot-error` 故障诊断条）。
   - CSS 硬化：`.rig-stage-fallback` 必须具备**不透明深色工业底色（`#111214` 径向底 + 36px 网格线）**、`pointer-events: auto`（物理阻断底层画布悬停与点击）、`z-index: 25`（高于 `#rigPickHud` 的 `15` 与 `.rig-cam-bar`，杜绝准备期露出“拾取就绪”或误触视角按钮，同时低于 `.rig-boot-error` 的 `30`）。
2. **`cause === 'activate'`（从 `sweep` 热力图室切回已保活引擎的 `rig` 工作区）**：
   - 切回当帧同步执行 `renderer.resize(w, h)` 并提交最新轨迹帧，状态机经 `dormant -> preparing(cause: 'activate') -> presenting` 在 `1` 帧（硬件 GPU `< 2 ms`）内闭合回执以保护 `exportPoster` 等门禁；
   - **视图层对热态 `cause === 'activate'` 不盖全屏 `.rig-stage-fallback`，也不再人为推迟 1 帧去弹 `33 ms` 的“正在同步台架视口…”过渡胶囊**，彻底清退 `workspaceTransitioning` 及其双层 `20 ms` 定时器。
   - 若冷启动本就处于 `sweep`（`RendererEngine` 从未初始化）或 `sweep` 期间发生了上下文丢失，首次切回 `rig` 时 `cause` 为 `'boot'` 或 `'recover'`，自然走不透明全屏准备层直至首帧回执。

### 6.3 Tauri 桌面宿主零定时器因果揭幕策略

桌面端窗口何时调用 `window.show()` 属于宿主策略，只消费前端上报的确定性里程碑与硬件事实，**绝不使用超时计时器**：

1. **移除 `PageLoadEvent::Finished` 的无条件亮窗**，避免在 `~0.6 s` 提前掀开尚未完成首帧编译的窗口。
2. **复用既有 `fs01_report_milestone`（保持 15 项生产 `APP_COMMANDS` 零增减）**，按确定性因果条件触发 `reveal_main_window_once`：
   - **分支 A（硬件 GPU + `rig` 默认启动，`deferredNoHwGpu === false`）**：在收到 **`fs01-first-frame-fence`（首帧 GPU 完成栅栏已达成，交换链纹理已就绪，且该事件不依赖窗口已映射或 OS `rAF`，在 Windows WebView2 与 Linux X11/Wayland 下均零死锁）** 或 `fs01-app-ready` 时调用 `window.show()`——用户双击启动后弹出的第一帧即包含完整 3D 赛车与 5 栏示波波形，**零冻结圆环、零空白帧**。（注：`lib.rs` 将亮窗策略保持为清晰枚举，支持调试或特定宿主切回 `fs01-shell-ready` 快壳亮窗而不影响任何前端状态机语义。）
   - **分支 B（软光栅环境，`deferredNoHwGpu === true`）**：`RendererEngine.initRendererBackend` 在 `< 200 ms` 上下文创建阶段即通过 `adapterInfo / UNMASKED_RENDERER` 确定性获知软光栅事实，立即随里程碑通知宿主在壳层就绪时亮窗，由不透明 `.rig-stage-fallback` 承载数秒的软光栅首帧等待，绝不让用户在无窗状态下盲等 8 秒。
   - **分支 C（冷启动持久化为 `sweep` 热力图室）**：3D 台架处于 `dormant`（且后台不偷跑 `0×0` 的重型 3D 首帧编译），热力图工作区与初态内容就绪触发 `fs01-app-ready` 即刻亮窗。
   - **分支 D（任何启动异常）**：前端全局 `error` / `unhandledrejection`、`store.boot()` 失败或渲染器进入 `failed` 时，立即上报 `fs01-boot-failed` 里程碑触发亮窗展示错误诊断条；WebView2 进程崩溃继续由 [`webview_recovery.rs`](../../apps/desktop/src-tauri/src/webview_recovery.rs) COM 事件接管。

---

## 7. 与其他状态机、`WorkstationSourceMode` 及 `appReady` 的耦合契约

### 7.1 四机正交隔离

物理（`physics-machine`）、播控（`playback-machine`）、镜头（`camera-machine`）与呈现（`presentation-machine`）四台状态机严格正交：
- `presentation-machine` 不导入物理/播控/镜头的数据结构；
- `WorkstationSourceMode` 的 `deriveWorkstationPermissions` 扩展可选输入 `rigPresenting: boolean = true`，将 **`canExportPoster` 收紧为 `surface === 'rig' && sourceMode !== 'live-suspended' && rigPresenting`**；`RigStagePane` 在 `!viewport.presenting()` 期间同步禁用 3D 拾取、悬停与视角交互。
- 视图层遮罩优先级固定为：**呈现 `failed` 诊断条 > 呈现 `preparing`（非 `activate`）不透明保护层 > `live-suspended` 不可行挂起遮罩 > 正常 3D 台架与 HUD**。

### 7.2 `appReady` 一次性派生定义

`appReady` 由组合根从内容初态与当前活动表面状态一次性派生，不再由 `viewport.mounted()` 触发：

```text
firstContentSettled := (physics.bundle() !== null) ∨ (physics.suspended() === true)

rigRequirementMet :=
  (workspaceMode !== 'rig')
  ∨ (!shellMounted ∧ rigPresentation.state === 'booting')
  ∨ (rigPresentation.state === 'dormant' ∧ !shellMounted)
  ∨ (rigPresentation.state === 'presenting')

appReady (latch once) :=
  (rigPresentation.state !== 'failed')
  ∧ (bootError() === null)
  ∧ firstContentSettled
  ∧ rigRequirementMet
```

- **诚实失败语义**：当 3D 视口初始化失败进入 `failed`（如 WebGPU 与 WebGL2 均不可用）时，2D 示波与调参工作台保持完全可用，但 **`appReady` 诚实保持 `false`**（并发出 `fs01-boot-failed` 唤醒宿主与桌面烟雾驱动器立即失败收口，修正历史 `WR-P1-05` 因重置 `viewportMountStarted` 误报 `appReady = true` 的语义漏洞）。
- **无头纯 Store 单测兼容**：未挂载 `<App />`（`markShellMounted()` 与 `mountViewport()` 均未调用）的纯领域/组合根单测中，`rigRequirementMet` 在 `firstContentSettled` 达成时自然成立，不破坏既有非 UI 单元测试。

---

## 8. 验证体系设计

1. **架构锁门禁（已先行就位）**：[`stage3-architecture-locks.test.ts`](../../apps/web/test/stage3-architecture-locks.test.ts) `Lock 11` 硬锁 `domain/machines/**` 与 `.tsx` 神圣零定时器区、拦截定时器别名旁路、禁止任何定时器回调触碰正向就绪/呈现符号，并以只减不增棘轮监督遗留定时器清退。
2. **纯状态机完备单测**：覆盖 6 状态全合法/非法边、迟到旧 `epoch` 回执/失败静默丢弃、`dormant` 往返递增 `epoch`、`failed -> retry`、`dispose` 终态幂等，确认零定时器推进。
3. **两阶段回执与组合根单测**：使用可控假 GPU 栅栏（手动 resolve `onSubmittedWorkDone` / `fenceSync`）与可控 `rAF + MessageChannel` 队列，证明：① `createRendererEngine` 完成、`renderFrame` 返回、甚至单次 `rAF` 触发时，只要栅栏+合成提交未闭合，`presenting()` 与 `appReady()` 必为 `false` 且遮罩必在；② `visibilityState === 'hidden'` 期间绝不提前签发 `presenting`；③ `sweep` 冷启动不偷跑 3D 编译且不死锁 `appReady`，`live-suspended` 冷启动不死锁 `appReady`，`failed` 态绝不虚报 `appReady`；④ 原地连点 3 次画质档位合并为单次刷入且 `graphicsBusy` 持续至新帧 GPU 栅栏闭合。
4. **跨宿主真实帧序列门禁（Windows WebView2 + Linux WebKitGTK / Headless Chrome）**：使用升级后的 [`tools/first-frame-probe/`](../../tools/first-frame-probe/README.md) 断言真实合成帧序列（不赌固定毫秒数）：**首张 3D 带车帧出现前准备层始终可见（空白 3D 过渡帧数量 `=== 0`）；`fs01-app-ready` 时间戳严格不早于首帧回执；桌面宿主亮窗首帧无冻结残影**。
