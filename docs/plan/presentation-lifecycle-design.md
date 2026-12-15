# FS-01 呈现生命周期状态机与零定时器回执架构设计

| 项目 | 架构口径 |
| :--- | :--- |
| **文档状态** | **架构设计定稿（已消解对抗审阅检出的 9 项设计/时序缺陷，并随 `v0.15.0` `PR-1`–`PR-4` 落地实现；2026-12-15 深度审阅整改项纳入 `v0.15.1` 收口）** |
| **前置基线** | `v0.14.1`（Windows 真机首帧调查 `b22d591` + `Lock 11` 职责分账基线 `c8e6b84`） |
| **上游证据** | [`docs/review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md`](../review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md) · [`evidence/first-frame-presentation-2026-12-15/`](../review/evidence/first-frame-presentation-2026-12-15/README.md) |
| **配套施工计划** | [`docs/plan/v0.15.0-execution-plan.md`](v0.15.0-execution-plan.md)（目标版本 `v0.15.0`） |
| **职责边界** | 定义呈现表面“何时存在一张用户真实可见的目标内容帧、何时允许同帧撤除保护遮罩、何时放行全部 3D 交互与导出、如何向组合根与桌面宿主提供确定性里程碑”；不复制物理、播控、镜头或具体异步操作的业务状态 |

---

## 1. 问题本质与四层耦合根因

Windows 11 + RTX 5070 Ti + WebView2（WebGPU 后端，`extreme` 画质）三次连续冷启动探针实测、`three@0.180.0` 源码拆检与仓库追踪表明，“加载环先转后冻、闪过空白 3D 底色后再出赛车、`fs01-app-ready` 提前 `3.7 s` 触发”并非单一 CSS 动画缺陷，而是四层机制耦合失配的结果：

1. **首帧未完成呈现即撤除遮罩并抢报 `appReady`（就绪语义失真）**
   - [`apps/web/src/app/composition/viewport-lifecycle.ts`](../../apps/web/src/app/composition/viewport-lifecycle.ts) 在 `createRendererEngine` 返回瞬间即同步调用 `setViewportMounted(true)`（直接卸载 [`RigStagePane.tsx`](../../apps/web/src/ui/components/RigStagePane.tsx) 的 `.rig-stage-fallback` 加载层），随后调用 `renderRigNow(0)` 却**不等待 `engine.renderFrame()` 及 GPU 队列完成**，紧接着在同一同步调用栈调用 `onViewportMounted()` 发出 `fs01-app-ready`。
   - 对照样本 C（[`run-c/report.json`](../review/evidence/first-frame-presentation-2026-12-15/run-c/report.json)）：`fs01-app-ready` 在页面时间 `735.6 ms`（进程启动后 `1052 ms`）即已打点，首轮 `postProcessing.renderAsync()` 在 `longTasks[1]`（页面时间 `586.1–1243.1 ms`）后半段同步提交完首批 GPU 命令，而 `SMAANode` 两张 base64 查找表贴图因 `HTMLImageElement.onload` 异步解码，延迟到 `longTasks[2]`（页面时间 `1260–1485 ms`）才触发 `_copyImageToTexture` 上传；此后屏幕冻结至进程启动后 `4.204 s`（`rAF` 于页面时间 `3862.1 ms` 恢复后 `26 ms`）先合成出一张**遮罩已删但尚无赛车像素**的空白 3D 视口帧（`02-blank-4.20s.jpg`），直到 `4.751 s` 才出现首帧 3D 赛车（`03-first-3d-4.75s.jpg`）。
   - 同时 [`main.tsx`](../../apps/web/src/main.tsx) 先调用 `void store.boot()` 再执行 `render(() => <App />, root)`，`mountViewport()` 与 `store.boot()` 并发无汇合门禁：若引擎先初始化完成而首包 `EpisodeBundleV2` 尚未解出，首轮 `renderRigNow` 会以 `frameArg = null` 空跑默认姿态。

2. **首帧批量同步 WebGPU 管线创建与 GPU 进程 / 合成器阻塞（实测机制与待补证边界）**
   - 样本 C 在进程启动后 `1.8–4.18 s` 渲染进程 JS 主线程几乎完全空闲、定时器与 CDP 轮询 `1–2 ms` 响应的情况下，整窗依然出现 **`3.251 s` 零新帧窗口**（`rAF` 停摆 `2.608 s`）。
   - **已由 `three@0.180.0` 源码与隔离探针实测证实的事实**：未先行异步预编译时，`WebGPUPipelineUtils.createRenderPipeline` 因 `_compilationPromises === null` 在首帧批量调用**同步 `GPUDevice.createRenderPipeline(descriptor)`**（`extreme` 全通道共 `16+` 条渲染管线：阴影、MSAA MRT 主场景、GTAO、降噪 RTT、7 趟 Bloom、SMAA RTT、3 趟 SMAA、输出合成）；且由于 `PostProcessing` 内部材质节点图在 `postProcessing._update()` 前均为 `null`，仅调用 `scenePass.compileAsync(renderer)` 只能异步编译其中 2 条，剩余 14 条后处理管线在首帧依然走同步 `createRenderPipeline`。
   - **机制假说与量化验证边界**：在 Chromium Dawn Wire 架构中，大批量同步 D3D12 PSO 编译落入同驻 **Viz 显示合成器**的 GPU 进程主通道，与渲染进程空闲而整窗无新帧的现象高度吻合；因当前尚未采集 Windows GPU ETW trace，各管线阶段对 `3.25 s` 空窗的精确贡献占比由施工计划 `Step 0` 画质切档对照与 `PR-1 / PR-4` 前后实测闭环验证。

3. **桌面宿主无条件抢跑亮窗与软光栅上报时序错位**
   - [`apps/desktop/src-tauri/tauri.conf.json`](../../apps/desktop/src-tauri/tauri.conf.json) 虽将主窗口设为 `"visible": false`，但 [`apps/desktop/src-tauri/src/lib.rs`](../../apps/desktop/src-tauri/src/lib.rs) 在 `PageLoadEvent::Finished` 与 `fs01-shell-ready` 均立即执行 `window.show()`，使窗口在 `~0.6 s` 提前暴露后续 `3.25 s` 的合成停顿。
   - 同时 `main.tsx` 在 `render()` 后同步发出 `fs01-shell-ready`，早于异步 `createRendererEngine` 的适配器探测，导致 `fs01-shell-ready` 载荷中的 `deferredNoHwGpu` 恒为 `false`；若不在适配器就绪时补发独立里程碑，真实用户机软光栅环境（Windows WARP / SwiftShader / 无 CI 环境变量的 Linux `llvmpipe`）将无法在壳层阶段及时亮窗。

4. **`20 ms` 定时器猜帧及遮罩 DOM 层级 / 3D 交互门禁缺陷**
   - `viewport-lifecycle.ts`、`workstation.ts` 与 `delayed-busy.ts` 中的 `scheduleAfterNextPaint(..., 20)` / `scheduleAfterPaintCommit(..., 20)` 以 `setTimeout(..., 20)` 与 `rAF` 竞速；`graphicsBusy` 也在 `setDisplayPreferences` 置脏后提前清零，早于新画质管线真实编译出帧。
   - [`RigStagePane.tsx`](../../apps/web/src/ui/components/RigStagePane.tsx) 将 `.rig-stage-fallback` 与 `.rig-boot-error` 嵌套在带 `inert={isSuspended()}` 的 `#rigStageUnderlay` 内，且 [`workstation.css`](../../apps/web/src/ui/styles/workstation.css) 中 `.rig-stage-fallback` 背景含 `transparent`、`pointer-events: none`、`z-index: 5` 低于 `#rigPickHud`（`z-index: 15`）；同时 `#viewport` 原生相机拖拽/滚轮（`bindViewportInteractions`）与 `1`–`6` / `R` / `X` / `W` 快捷键（`canUseRigShortcuts`）均未受呈现真值门控。

---

## 2. 核心架构公理

1. **公理一：呈现真值与等待反馈彻底解耦**
   - **呈现生命周期（真值层）**只依据适配器赚取的**呈现回执（Presentation Receipt）**判定“目标内容帧是否已真实合成上屏”，统一收口遮罩退场、全部 3D 拾取/相机交互/快捷键门禁、海报导出门禁与 `appReady` 派生。
   - **加载动画与窗口揭幕（反馈与策略层）**在 `preparing` 期间不承诺页面帧率恒定，不参与任何就绪推导；通过全栈 `PostProcessing` 异步管线预编译 + SMAA 贴图预解码释放 GPU 进程，并配合宿主四分支因果揭幕策略改善体感。

2. **公理二：正向状态绝不靠时间推导（由硬化版 `Lock 11` AST 门禁强制执行）**
   - 凡是将系统推向“已准备揭幕 / 已呈现 / 撤下保护遮罩 / 放行交互或导出 / 触发就绪里程碑 / 宿主亮窗”的正向转移，**100% 必须由确定性因果事件驱动（零 `setTimeout`、零 `setInterval`、零线程 `sleep`）**。
   - 定时器在全仓仅允许存在于与正向状态严格绝缘的边界（受 [`stage3-architecture-locks.test.ts`](../../apps/web/test/stage3-architecture-locks.test.ts) `Lock 11` 监督）：① 跨外部边界的**逆向熔断看门狗与有界析构排空**（出口只能是 `reject` / `abort` / `throw` / `'timeout'` 或 `dispose` 阶段有界排空收尾，绝不驱动正向就绪符号）；② **纯人因装饰时长**（Toast 自动收起、定位高亮淡出、非阻塞提示滞回、下载 URL 延迟释放）。

---

## 3. 分层落位与核心术语

### 3.1 四层单向依赖落位

严守 [`layer-boundary-contract.test.ts`](../../apps/web/test/layer-boundary-contract.test.ts)（`FORBIDDEN_TARGETS.ui = ['runtime', 'platform', 'app']`）与 `Lock 6 / 8 / 10 / 11`：

- **`apps/web/src/domain/machines/presentation-machine.ts`（纯领域状态机，神圣零定时器区）**：零 DOM、零 WebGPU/WebGL、零 `setTimeout`/`rAF` 导入；完整编码六态生命周期、同帧揭幕 `unveiling` 事务标志与 `dormant` 期间的上下文健康记忆。
- **`packages/renderer`（渲染引擎原语层）**：在 `RendererEngine` 实例上提供全栈后处理异步预热 `precompileAsync()`、同步热帧提交 `renderPreparedFrameSync()`、无 `rAF` 依赖跨后端 GPU 完成栅栏 `waitForGpuFrameFence()` 与单点去重上下文生命周期回调 `onContextLifecycle()`。
- **`apps/web/src/ui/hooks/paint-commit.ts`（零定时器浏览器绘制提交原语，固定置于 `ui` 层）**：封装 `rAF + MessageChannel + visibilitychange` 屏障，当前由 `app/composition/viewport-lifecycle.ts`（`app -> ui`）直接导入使用，同时保留置于 `ui` 层以供 `ui/hooks/*`（如 `delayed-busy.ts`，当前未直接导入）同层复用且零跨层违规。
- **`apps/web/src/app/composition/viewport-lifecycle.ts` & `workstation.ts`（唯一组合根）**：编排物理首包内容汇合、两阶段呈现回执、原地画质 `graphicsRevision` 栅栏、`setRenderBackend` 重建回执、`appReady` 响应式派生及桌面里程碑上报。
- **`apps/web/src/ui/components/` & `apps/desktop/src-tauri/`（只读视图与宿主策略层）**：`RigStagePane.tsx` 仅消费状态机快照决定遮罩与指针门禁；Tauri `lib.rs` 仅消费里程碑与硬件事实执行四分支因果亮窗，结果绝不回写前端状态机。

### 3.2 核心术语

- **目标（`targetId`）**：呈现表面标识（当前核心实例为 `'rig-viewport'`；独立表面使用同构小状态机独立实例，不做多表面笛卡尔积）。
- **激活纪元（`epoch`）**：单调递增正整数（`booting` 初值 `0`，首次进入 `preparing` 为 `1`）。仅当**画布像素不再可信**（首次挂载、`setRenderBackend` 销毁重建画布、GPU 上下文丢失恢复、从 `dormant` 重新激活、从 `failed` 重试）时递增；常规物理求解、播控推进、镜头运动、图层开关与**原地画质参数重配**均不递增 `epoch`。
- **同帧揭幕事务位（`unveiling`）**：`PresentationSnapshot` 上的只读布尔字段，仅在 `state === 'preparing'` 的阶段二 `rAF` 回调内（同步完成 `renderPreparedFrameSync` 交换链写入当刻）由 `beginUnveil` 置为 `true` 以在同一合成帧卸载遮罩 DOM；紧随其后的渲染后 `MessageChannel` 宏任务调用 `commitReceipt` 原子转入 `state = 'presenting'` 并复位 `unveiling = false`（若中途切后台则 `cancelUnveil` 撤回 `false` 重新盖回遮罩）。
- **休眠上下文健康度（`dormantHealth`）**：`'uninitialized' | 'healthy' | 'context-lost' | 'recovery-failed'`，记录表面处于 `dormant`（如 `sweep` 工作区）期间底层引擎是否尚未创建或发生过上下文丢失/恢复失败，决定切回 `rig` 时的真实 `cause` 与遮罩等级。
- **内容帧令牌（`frameToken`）**：绑定 `(epoch, episodeEpoch | 'suspended-baseline', geometryRevision)` 的目标内容标识。
- **呈现回执（`PresentationReceipt`）**：绑定 `{ targetId, epoch, frameToken }` 的确定性事实，仅在 **GPU 完成栅栏（`drawCalls > 0`）+ 同帧同步热刷揭幕合成提交** 双重闭合后签发。

---

## 4. 状态集合、转移规则与状态空间剪枝

### 4.1 六态最小完备集

| 状态 | 成立条件 | 对外承诺与动作门禁 |
| :--- | :--- | :--- |
| `booting` | 状态机已创建，尚未激活 `'rig-viewport'` 且尚未在 `'sweep'` 壳层挂载为休眠 | 显示不透明启动准备层；禁止全部 3D 拾取/相机拖拽缩放/3D 快捷键/海报导出 |
| `preparing` | 存在活动目标，当前 `epoch` 尚未完成 `commitReceipt`（含 `unveiling: false -> true` 同帧揭幕子事务） | 画布尚未被证明已完成可见合成提交；**禁止全部 3D 拾取/相机拖拽缩放/3D 快捷键/海报导出**；当 `cause !== 'activate' && !unveiling` 时持续挂载不透明 `.rig-stage-fallback` |
| `presenting` | 当前 `epoch` 已在可见态完成合成提交并收到匹配 `PresentationReceipt` | 3D 画面真实可见且可信；保护遮罩已退场；放行 3D 拾取、相机拖拽缩放、`1`–`6`/`R`/`X`/`W` 快捷键与海报导出 |
| `dormant` | 目标表面处于隐藏或未激活工作区（如 `sweep` 热力图室，或显式卸载视口） | 不承诺存在可见帧，不后台编译 3D 管线；维护 `dormantHealth` 记忆休眠期上下文事件；禁止海报导出与 3D 快捷键 |
| `failed` | 渲染器初始化、后端重建双回滚或上下文恢复发生不可自动恢复失败 | 保留 `activeTargetId` 与 `failureReason`；展示 `role="alert"` 故障条与手动重试入口；禁止 3D 交互与海报导出；`appReady` 未锁存时保持 `false` |
| `disposed` | 组合根释放生命周期实例 | 终态，忽略一切后续事件与迟到回执 |

### 4.2 合法状态转移表

```text
booting    --activateTarget(targetId, 'boot')-----------------> preparing(epoch=1, cause='boot', unveiling=false)
booting    --markShellMounted(activeTargetId=null)------------> dormant(epoch=0, dormantHealth='uninitialized')
booting    --fail({ reason, targetId })-----------------------> failed(activeTargetId=targetId)

preparing  --beginUnveil(receipt matching targetId & epoch)---> preparing(epoch, cause, unveiling=true)
preparing  --cancelUnveil(epoch === currentEpoch)-------------> preparing(epoch, cause, unveiling=false)
preparing  --commitReceipt(receipt matching targetId & epoch)-> presenting(unveiling=false, dormantHealth='healthy')
preparing  --beginPreparing(cause: 'rebuild'|'recover')-------> preparing(epoch + 1, cause, unveiling=false)
preparing  --deactivateTarget(engineInitialized)--------------> dormant(dormantHealth=engineInitialized ? 'healthy' : 'uninitialized')
preparing  --fail({ epoch === currentEpoch, reason })---------> failed(unveiling=false)

presenting --beginPreparing(cause: 'rebuild'|'recover')-------> preparing(epoch + 1, cause, unveiling=false)
presenting --deactivateTarget(engineInitialized=true)---------> dormant(dormantHealth='healthy')
presenting --fail({ epoch === currentEpoch, reason })---------> failed

dormant    --notifyContextLost--------------------------------> dormant(dormantHealth='context-lost')
dormant    --fail({ reason })---------------------------------> dormant(dormantHealth='recovery-failed', failureReason=reason)
dormant    --activateTarget(targetId, requestedCause)--------->
               • dormantHealth === 'recovery-failed'         -> failed(activeTargetId=targetId, failureReason)
               • dormantHealth === 'uninitialized'           -> preparing(epoch + 1, cause='boot', unveiling=false)
               • dormantHealth === 'context-lost'            -> preparing(epoch + 1, cause='recover', unveiling=false)
               • dormantHealth === 'healthy'                 -> preparing(epoch + 1, cause=requestedCause ?? 'activate', unveiling=false)

failed     --retry(targetId?)---------------------------------> preparing(epoch + 1, activeTargetId=targetId ?? prevTargetId, cause='retry')
failed     --deactivateTarget(engineInitialized)--------------> dormant(dormantHealth=engineInitialized ? 'context-lost' : 'uninitialized')

*          --markShellMounted (when state !== 'booting')------> no-op (幂等保持当前状态与 epoch)
*          --dispose------------------------------------------> disposed
```

### 4.3 关键状态剪枝与边界裁决

1. **为什么 `booting` 允许直接 `activateTarget` 且 `markShellMounted` 对非 `booting` 幂等**：SolidJS 在 `render(() => <App />, root)` 内部会同步触发子组件 `RigStagePane` 的 `onMount -> viewport.mountViewport()`，早于 `main.tsx` 下一行 `store.markShellMounted()`，且大量组合根单测仅调用 `mountViewport()` 不调用 `markShellMounted()`。允许 `booting --activateTarget--> preparing(epoch=1)` 并令随后的 `markShellMounted` 幂等不冲刷 `epoch`，从根源上消除了 `epoch=0` 回执被作废及单测卡在 `booting` 的隐患。
2. **原地画质重配保持 `presenting`，后端切换进入 `preparing('rebuild')`**：
   - `GraphicsSettingsModal` 内切换画质档位、阴影、`highPoly`、抗锯齿或 GTAO 时底层 `<canvas>` 未销毁，保持 `presenting` 不盖黑屏遮罩；由独立单调 `graphicsRevision` 追踪，经 `deferAfterSpinnerPaintOrHidden` 合并连点并让弹窗内 Spinner 先上屏，随后执行 `precompileAsync()` + 新配置首帧渲染 + `waitForGpuFrameFence()`，**直至 GPU 栅栏闭合才将 `graphicsBusy` 清零**（期间 `exportPoster` 先等待在途 `graphicsRevision` 栅栏完成）。
   - `viewport.setRenderBackend('webgpu' <-> 'webgl2')` 会移除旧 `<canvas>` 重建上下文，必须触发 `beginPreparing('rebuild')` 递增 `epoch` 并重走完整两阶段回执；若目标后端与回滚均失败则转入 `failed`。
3. **`viewport.mounted()` 与 `viewport.presenting()` 严格分责**：保留 `viewport.mounted()` 表示“`RendererEngine` 实例已创建附加”；遮罩退场、17-OBB 拾取、`#viewport` 相机拖拽滚轮、`canUseRigShortcuts`、`canExportPoster` 与 `appReady` 全部严格绑定 `presenting()`（遮罩 DOM 卸载绑定同机的 `unveiling || presenting`）。

---

## 5. 全链路异步预热、同步热刷与两阶段呈现回执协议

### 5.1 首帧 `frameToken` 的业务内容汇合条件

组合根仅在以下析取条件成立时才签发当前 `epoch` 的首帧 `frameToken`：

$$\text{contentReadyForReceipt} := (\text{physics.bundle}() \neq \text{null}) \lor (\text{physics.suspended}() = \text{true})$$

- **常规可行路径（`bundle !== null`）**：先完成 `syncTrackGeometry(bundle, focusTrackId)` 与 `sampleCurrentFrameIntoBuffers()`，确保预编译与首帧绘制直接使用真实初态赛车姿态。
- **合法不可行挂起路径（`suspended === true && bundle === null`）**：以基准几何完成首帧回执闭合 `presenting` 与 `appReady`，揭幕后直接露出权威 `#rigSuspendedOverlay` 诊断卡，绝不死锁。

### 5.2 全栈后处理异步预编译与无死锁两阶段回执时序

```text
[引擎就绪 (上报 fs01-gpu-context-ready) ∧ 内容汇合]
   │
   ▼
(0) engine.precompileAsync()
    • SMAA 开启时：事件驱动等待 _areaTexture / _searchTexture Image 解码并置 needsUpdate = true
    • WebGPU：postProcessing._update() + 对齐 NoToneMapping/工作色域 + 两遍 compileAsync(postProcessing._quadMesh, quadOrthoCam)
      并在两遍间及 finally 调用 nodeFrame.update()（19/19 全通道走 createRenderPipelineAsync，首帧同步 PSO = 0，预编译 swapchain 触碰 = 0）
    • WebGL2：完成 SMAA 贴图就绪后短路（不调 WebGLBackend.compileAsync 的 rAF 轮询，防隐藏窗挂死）
   │
   ▼
(1) engine.renderFrame(targetFrame, { force: true })
    + engine.waitForGpuFrameFence()   ──► 阶段一：遮罩后 GPU 执行完成栅栏（强制校验 drawCalls > 0）
   │                                      • WebGPU: await device.queue.onSubmittedWorkDone() 且 drawCalls > 0
   │                                      • WebGL2: gl.fenceSync + gl.flush()，经 MessageChannel 非阻塞轮询 clientWaitSync（零 rAF 依赖）
   │                                      • 首次达成时上报 fs01-first-frame-fence（唤醒 Tauri 硬件 GPU 隐藏主窗）
   ▼
(2) waitForVisiblePaintCommit ── 同一可见态 requestAnimationFrame 回调内：
    • 调用同步 engine.renderPreparedFrameSync(latestTargetFrame, { force: true })
      （无 await 微任务逃逸、不受 fpsCap 节流，当栈向当前帧 swapchain 纹理提交全部热态缓存绘制，核验 drawCalls > 0）
    • 同步调用 presentationMachine.beginUnveil(receipt) ──► unveiling = true，同帧卸载 .rig-stage-fallback DOM
    • 投递 MessageChannel.port2.postMessage
   │
   ▼
(3) MessageChannel.port1.onmessage    ──► 阶段二：浏览器 Update-the-rendering 合成提交完成
    • 若中途触发 visibilitychange -> hidden：调用 cancelUnveil(epoch) 恢复遮罩，等待重新可见后重走步骤 (2)
    • 若保持 visible 且 epoch 未变：调用 presentationMachine.commitReceipt(receipt) ──► 进入 presenting
```

---

## 6. 遮罩 DOM 解耦、层级硬化与 Tauri 四分支因果揭幕

### 6.1 遮罩移出 `#rigStageUnderlay` 与四层叠放契约

1. **DOM 结构解耦**：在 [`RigStagePane.tsx`](../../apps/web/src/ui/components/RigStagePane.tsx) 中，将 `.rig-boot-error`（`role="alert"`）与 `.rig-stage-fallback` 移出 `#rigStageUnderlay`，作为 `.rig-stage-canvas-area` 的直接子元素；`#rigStageUnderlay` 设置 `inert={isSuspended() || !isPresenting()}`，既在未呈现期禁用全部相机栏与浮层按钮，又绝不令 `.rig-stage-fallback` 失去指针拦截或令故障告警条被 `aria-hidden` 静音。
2. **四层 `z-index` 无死锁叠放**：
   - `.rig-boot-error`：`z-index: 30`（最高优先级告警条，附零定时器“重试初始化”按钮触发 `viewport.retryPresentation()`）；
   - `#rigSuspendedOverlay`：`z-index: 26`（高于 `.rig-stage-fallback`，确保即使 3D 渲染器处于 `failed` 且物理参数进入 `live-suspended` 时，用户仍可点击冲突参数定位跳转按钮恢复调校）；
   - `.rig-stage-fallback`：`z-index: 25`，不透明 `#111214` 径向暗底叠 36px 工业网格线、`pointer-events: auto`、`backdrop-filter: none`（在 `booting`、`failed && !isSuspended`、以及 `preparing && cause !== 'activate' && !unveiling` 时挂载，彻底遮盖准备期 `#rigPickHud`“拾取就绪”）；
   - `#rigPickHud` 与 `.rig-cam-bar`：`z-index: 15`。
3. **热态 `cause === 'activate'` 零闪烁直切**：仅当底层引擎已健康初始化（`dormantHealth === 'healthy'`）从 `sweep` 切回 `rig` 时 `cause` 为 `'activate'`，当帧同步 `resize` + 刷帧并在 1 帧内闭合回执，不盖 `.rig-stage-fallback` 且废除人为推迟 1 帧的 `[data-workspace-transition-pill]`；冷启 `sweep` 首次进 `rig` 或休眠期丢失上下文后进 `rig` 由状态机自动升级为 `'boot'` 或 `'recover'`，必盖不透明保护遮罩。

### 6.2 Tauri 桌面宿主四分支零定时器因果揭幕

移除 [`lib.rs`](../../apps/desktop/src-tauri/src/lib.rs) 中 `PageLoadEvent::Finished` 的无条件亮窗，复用既有 `fs01_report_milestone`（**15 项生产 `APP_COMMANDS` 零变化**），由纯函数 `should_reveal_main_window` 在以下 4 条确定性分支之一成立时幂等触发 `reveal_main_window_once`：

1. **硬件 GPU `rig` 冷启动（收到 `"fs01-first-frame-fence"`）**：WebGPU `onSubmittedWorkDone` 与 WebGL2 `MessageChannel` `fenceSync` 均不依赖窗口已映射或系统 `rAF`，在 Windows WebView2 与 Linux X11/Wayland WebKitGTK 隐藏初态下零死锁达成首帧栅栏后即时调用 `window.show()`，亮窗后首帧可见合成即闭合 `presenting` 与 `fs01-app-ready`。
2. **软光栅环境即时亮窗（`record.deferred_no_hw_gpu && record.spawn_to_shell_ready_ms.is_some()`）**：无论软光栅标识来自 Linux 环境变量、`"fs01-shell-ready"`，还是 `< 200 ms` 适配器探测完成后补发的 **`"fs01-gpu-context-ready"`**，一旦壳层已就绪且确认为软光栅（含真实用户机 Windows WARP、`--use-angle=swiftshader`、Linux `llvmpipe`），立即调用 `window.show()` 由不透明 `.rig-stage-fallback` 承载软光栅首帧编译，绝不无窗盲等。
3. **`sweep` 热力图室冷启动（收到 `"fs01-app-ready"`）**：3D 台架保持惰性 `dormant`（`0` 次引擎创建），热力图与初态内容就绪发出 `"fs01-app-ready"` 即刻亮窗。
4. **任何启动期异常（收到 `"fs01-boot-failed"`）**：顶层未捕获异常、`store.boot()` 失败或 3D 双后端创建全败在 `!appReady()` 期间发出 `"fs01-boot-failed"` 即刻亮窗展示错误诊断；运行期 WebView2 进程崩溃重建继续由 [`webview_recovery.rs`](../../apps/desktop/src-tauri/src/webview_recovery.rs) `apply_snapshot` 原地保窗恢复并由 `.rig-stage-fallback` 遮护重载。

---

## 7. 四机正交契约与 `appReady` 确定性派生

### 7.1 四机正交与权限收口

- `presentation-machine` 与 `physics-machine`、`playback-machine`、`camera-machine` 严格正交，零交叉导入；
- `deriveWorkstationPermissions(sourceMode, surface, rigPresenting = true)` 将 **`canExportPoster` 与 `canUseRigShortcuts` 统一收紧为 `surface === 'rig' && sourceMode !== 'live-suspended' && rigPresenting`**，`bindViewportInteractions` 同步受 `presenting()` 门控。

### 7.2 `appReady` 一次性响应式派生定义

`main.tsx` 固定为**先同步执行 `render(() => <App store={store} />, root)` 与 `store.markShellMounted()`，后调用 `void store.boot()`**；组合根订阅 `firstContentSettled`、`presentationMachine` 与 `workspaceMode` 一次性锁存 `appReady`：

```text
firstContentSettled := (physics.bundle() !== null) ∨ (physics.suspended() === true)

rigRequirementMet :=
  (workspaceMode() !== 'rig')
  ∨ (!viewportMountRequested() ∧ rigPresentation.state === 'booting')
  ∨ (rigPresentation.state === 'presenting')

appReady (latch once) :=
  (rigPresentation.state !== 'failed')
  ∧ (bootError() === null)
  ∧ firstContentSettled
  ∧ rigRequirementMet
```

- **真实 UI 启动防抢跑**：`render(<App />)` 同步触发 `RigStagePane.onMount` 将 `viewportMountRequested()` 置为 `true` 并激活 `preparing(epoch=1)`，即使 `store.boot()` 命中热缓存同步完成，`appReady` 也必等 `presenting` 闭合后才触发。
- **全量既有单测无损兼容**：未挂载 `<App />` 的纯 Store 单测（无论是否调用 `store.markShellMounted()`，如 `workbench-store.test.ts`）因 `!viewportMountRequested() && state === 'booting'` 自然成立；仅调用 `mountViewport()` 的组合根单测（如 `transition-lifecycle.test.ts`）经 `booting -> preparing -> presenting` 自然闭合。
- **诚实失败与晚发隔离**：`'rig'` 启动期渲染失败使 `state === 'failed'`，`appReady` 诚实保持 `false` 并上报 `'fs01-boot-failed'`；`'sweep'` 冷启动已合法锁存 `appReady = true` 后，若用户后续首次切入 `'rig'` 遇到渲染器失败，仅在台架面板展示 `.rig-boot-error` 而不回写或补发 `'fs01-boot-failed'`。

---

## 8. 多层验证闭环

1. **硬化版 `Lock 11` 架构锁（`PR-1` 补强，`PR-2` 压降棘轮 `13 -> 4`）**：全虚拟内存自包含负例夹具，全面覆盖 `commitReceipt` / `beginUnveil` / `activateTarget` / `onFirstFrameFenceReady` 及类/对象方法包装，区分逆向熔断与析构有界排空。
2. **纯状态机与全栈预编译单测（`PR-1`）**：验证 6 状态 + `unveiling` + `dormantHealth` 全矩阵、WebGPU 双遍 `precompileAsync` 后首帧同步 `createRenderPipeline === 0` 且全量 `drawCalls` 不丢失、WebGL2 无 `rAF` 环境下 `MessageChannel` `fenceSync` 正常闭合与单次去重 `context-lost`。
3. **组合根回执与 R4 浏览器门禁（`PR-2`）**：可控假栅栏与 `rAF + MessageChannel + visibilitychange` 队列证明隐藏态不虚发回执、`'sweep'` 冷启零引擎创建、3 次连点画质合并为 1 次预编译且 `graphicsBusy` 持续至新帧栅栏闭合，并同步通过校准后的 `ci:r4:workbench`。
4. **UI 层级、截图与双端像素级首帧门禁（`PR-3` + `PR-4`）**：`verify-ui-harness.mjs` 锁定遮罩位于 `#rigStageUnderlay` 外且层级 `30 > 26 > 25 > 15`；Tauri Rust 单测覆盖 4 条冷启因果亮窗分支；升级后的 `tools/first-frame-probe` 基于 `#viewport` 裁剪区 JPEG 像素解码强制断言 `blank3dFrameCount === 0` 与 `appReadyNotBeforeFirst3d === true`。
