# FS-01 呈现生命周期状态机：初步设计讨论

**状态**：初步讨论稿（未冻结，未进入施工）。**日期**：2026-12-15。**上游证据**：[Windows 首帧加载停滞调查报告](../review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md)。**范围**：讨论呈现层“何时存在一张用户可见的有效画面、何时可以撤销占位、何时允许依赖画面的动作”；不讨论物理、播控、镜头和具体操作 busy 状态。

> 本文是设计讨论，不是冻结契约，也不是交付计划。文中的状态名、事件名与边界需要在确认呈现回执的宿主实现方式后再定稿。

## 1. 为什么需要它

Windows 首帧调查给出了三个无法用同一事实替代的观测：

- **数据/业务就绪**：物理首轮求解已完成，2D 界面可以出现；
- **呈现就绪**：指定帧已经真正呈现给用户；
- **事件循环存活**：定时器、IPC、输入还能响应。

调查样本 C 中，`fs01-app-ready` 在进程启动后 1.052 s 就触发，加载层 DOM 在 1.575 s 已移除，但可见的 3D 首帧在 4.751 s 才出现；主线程在约 1.8 s 后已大面积空闲、CDP 轮询 1–2 ms 返回，而 screencast 从 0.953 s 到 4.204 s 没有收到任何新帧。最新一次运行中 `requestAnimationFrame` 在约 4.178 s 恢复，仍早于 4.751 s 的首帧 3D。

因此，生命周期机器不能成为第二个 UI busy store，也不能再把“提交了渲染”“组件挂载了”“rAF 恢复了”当作“画面已经呈现”。

## 2. 边界与核心术语

**生命周期实例**对应一个被承诺显示的呈现表面。当前主要关心 3D 台架视口；示波器等 2D 表面如果纳入，应使用同类小机器的独立实例，而不是把所有表面做状态乘积。应用级就绪由组合根从各必需实例和内容就绪状态派生。

- **目标（target）**：一个呈现表面在一次激活中的具体承载对象，例如 3D 视口及其渲染画布。
- **epoch**：目标的激活周期编号。目标重新激活、重建渲染管线、恢复上下文或重试时递增；物理状态、播放进度、镜头操作和普通数据更新不递增。
- **帧 token**：渲染适配层为某一 epoch 中“包含所需内容的帧”分配的标识。不是任意一帧，也不是 `frameSeq` 计数器本身。
- **呈现回执（presentation receipt）**：适配层给出的、绑定 `(instance, target, epoch, frame token)` 的事实，证明该帧已经对用户可见。状态机不接受 DOM、计时器或 rAF 推导出的替代证据。
- **原因（cause）**：`boot` / `activate` / `rebuild` / `recover` / `retry`；同一 `preparing` 状态上的属性，不构成新状态。
- **帧泵活性（frame pump liveness）**：与生命周期正交的适配器属性，描述合成器是否仍在交付新帧（`live` / `stalled` / `unknown`）。它用于诊断和连续帧功能，不作为生命周期状态。

## 3. 状态集合

沿用初始讨论中的命名，状态集合保持为六个：

| 状态 | 成立条件 | 保证与允许的动作 |
| :--- | :--- | :--- |
| `booting` | 组合根已存在，但工作站壳层尚未挂载 | 只承诺启动阶段占位；不承诺壳层或 3D 画面；不允许依赖画面的动作 |
| `preparing` | 壳层已出现，存在活动呈现目标，但当前 epoch 没有呈现回执 | 允许显示未就绪占位；依赖有效帧的动作（3D 交互、当前帧导出等）禁止；`cause` 标明原因；不承诺准备期间帧会推进 |
| `presenting` | 当前活动目标在当前 epoch 有指定帧的呈现回执 | 3D 画面可信；依赖有效帧的动作允许；占位必须退场；不承诺未来的每一帧都准时到达 |
| `dormant` | 没有活动的呈现目标（该表面被有意隐藏或卸载），或尚未请求呈现 | 不承诺当前有显示中的帧；引擎可以保留；重新激活必须进入新 epoch 的 `preparing` |
| `failed` | 呈现不可恢复地失败，且当前策略不再自动重试 | 显示失败占位；只能重试（新 epoch 的 `preparing`）或销毁 |
| `disposed` | 组合根释放了该生命周期实例 | 终态，无出边 |

### 状态转移（草案）

```text
booting --(shell 已挂载)--> preparing | dormant | failed
preparing --(当前目标停用)--> dormant
preparing --(framePresented(epoch, token))--> presenting
preparing --(不可恢复失败)--> failed
presenting --(目标停用)--> dormant
presenting --(新 epoch：重建/恢复/重新激活)--> preparing
presenting --(呈现失败/不可恢复)--> failed
dormant --(激活，新 epoch)--> preparing
failed --(重试，新 epoch)--> preparing
任意状态 --(销毁)--> disposed
```

`booting → presenting`、`dormant → presenting` 均不合法。`preparing` 可以长期停留；超时、卡顿或慢启动只能写入诊断与活性属性，不能自动触发到 `presenting` 的转移。迟到的旧 epoch 回执必须被丢弃。

`booting → preparing` 只是“壳层已挂载”的阶段边界，不是壳层首帧或 3D 画面的呈现回执；如果宿主需要以壳层可见作为某个策略条件，应另外定义对应事实，不能借用 `presenting`。

## 4. 状态空间剪枝

### 4.1 按对外承诺划分状态

两个状态只有在**允许的动作集合或对外保证**不同才需要分开。首次挂载、首次帧编译、画质重建、上下文恢复、失败重试在画面保证上相同：当前 epoch 没有可见的有效帧、依赖帧的动作不可用、占位可以存在。它们共享 `preparing`，差异进入 `cause`、诊断事件和计时指标。

因此不新增这些状态：`shader-compiling`、`pipeline-uploading`、`first-frame-pending`、`graphics-busy`、`stalled`、`recovering`。GPU 内部阶段可以保留为诊断事件（例如 `engineReady`、`firstFrameSubmitted`），但不应成为状态机的状态。`failed` 的内部原因、后端类型（WebGPU/WebGL2）、画质档位、失败重试次数同样只是属性。

### 4.2 不复制其他机器的状态

物理就绪、播放模式、镜头状态、source-mode、当前工作区选择、导出/热图/自检等操作进度，分别属于它们自己的状态机或操作状态。生命周期机器只保存“当前 epoch 是否有呈现回执”这一组事实；`appReady`、视图遮罩和按钮可用性在组合根或视图模型中派生。否则会出现 `(preparing, liveSuspended, exportBusy, webgl2)` 这样的状态乘积，很快演变成第二个 UI store。

### 4.3 用 epoch 和回执消掉竞态状态

不必设置 `presenting-old-while-preparing-new`、`stale-frame` 之类的状态：epoch 递增起即视为旧帧无效，旧回执一律忽略。状态机不需要记住“上一帧属于哪个生成”；目标身份、epoch 与帧 token 都属于输入事实。这样既剪掉状态，也避免重建期间旧帧回执误触发就绪。

### 4.4 只保留最小活动事实

- `dormant` 只有在“目标确实被有意隐藏/移除，不能再宣称当前有活动呈现”时才存在；不要用 `dormant` 表示“主线程忙”“GPU 忙”或“正在播控暂停”。
- 同一个目标只保留一个生命周期实例；多表面并存时使用独立实例加应用级派生聚合，不做笛卡尔积。
- `frame pump liveness`、当前后端、画质与性能指标是只读属性或诊断信号，不进入生命周期状态转移。
- 无 DOM、无计时器、无 `setTimeout` 驱动的转移；生命周期机器只消费事件和返回新快照。

## 5. 与其他状态机的耦合

### 5.1 输入与输出

**输入**只来自呈现域：

- 目标生命周期事件：`activateTarget(targetId)`、`deactivateTarget`、`mount`、`dispose`；
- 渲染适配器事实：`engineReady`、`frameSubmitted(epoch, token)`、`framePresented(epoch, token)`、`presentationFailed(reason)`、`contextLost`、`rebuildRequested`、`rebuildReady`；
- 目标归属方给出的“当前活动目标”选择。

**输出**是该实例的快照与事件：当前状态、`cause`、当前 epoch、最近呈现回执、活动目标。宿主窗口显示策略、视图层占位、`appReady` 聚合都读取输出；它们的结果不回写成生命周期状态（除非演变成新的呈现失败/激活事件，并由对应适配器或目标归属方发出）。

**不导入**：物理、播控、镜头、source-mode 的内部状态或数据类型。物理/播控/镜头等的变化不递增呈现 epoch；它们通过内容帧更新体现，不应触发重新进入 `preparing`。

### 5.2 与内容就绪的关系

`appReady` 建议定义为一次性派生事件：

```text
appReady := 所有必需呈现实例都在 presenting
            ∧ 首个 episode / 必要内容已完成首次就绪
            ∧ （按策略）2D 必备表面已就绪
```

该事件由组合根发出并记录为里程碑；它不是生命周期状态，也不是另一个持久布尔值。调查中 `appReady` 比可见 3D 早约 3.7 s，正是独立维护“就绪”与 `mounted` 的后果。`fs01-shell-ready` 同理只保留为“壳层已挂载”的可观测时间点，不作为 3D 呈现承诺。

### 5.3 与工作区、源模式和操作状态

- 工作区/视口归属方决定目标是否活动。当前 3D 台架在 rig 工作区活动、在 sweep 工作区隐藏时，生命周期实例应进入 `dormant` 还是保留 `presenting`，需要明确产品保证：如果隐藏后无法保证旧帧仍代表当前内容，则重新显示必须新 epoch 并经过 `preparing`；如果接受旧帧作为可见结果，则必须在契约中写明。两者不能混用。切换回 3D 时不应再出现“旧的 workspace 过渡补丁”。
- source-mode 决定内容来源，通常不触发呈现 epoch；若某种模式切换会销毁并重建呈现目标，则由目标归属方发出新的激活事件。
- 导出、热图扫参、自检等操作有自己的 busy/operation 状态；它们不得写入生命周期，也不能让加载层或按钮凭据它们自行推断“3D 未就绪”。
- 视图层的占位选择顺序由视图模型决定：呈现失败 > `preparing` 占位 > source-mode 的暂停/不可行提示 > 普通内容。生命周期只提供 `preparing`/`presenting` 的输入。

### 5.4 与宿主窗口揭幕策略

生命周期机器不决定窗口何时显示，但它给宿主提供唯一可用的判断：

- 如果要在“3D 已可见”之后才显示窗口，宿主监听 `presenting`（或 `appReady` 的派生事件）；在首帧呈现前窗口保持隐藏。
- 如果选择立即显示窗口，就需要独立于页面帧循环的反馈（例如原生启动画面），否则用户会看到调查中的冻结加载环；页内 spinner 不能作为承诺。
- 窗口已显示或隐藏不反向写入生命周期；它是宿主策略的输出。

## 6. 加载反馈与呈现回执

**加载反馈不再是生命周期承诺。** 调查期间的加载环确实在 0.95–1.07 s 前转动，之后浏览器不再产帧；定时器可以继续运行，`rAF`/合成器却停住。因此 `preparing` 期间允许存在加载占位，但不承诺该占位有动画推进；加载动画只是反馈组件的视觉效果，不是“系统仍在出帧”的证据。

**呈现回执必须由适配器赚取。** `mounted`、`renderFrame`/`renderAsync` 的 Promise 完成、`frameSeq` 更新、DOM 解除加载层、`requestAnimationFrame` 回调、WebGPU `queue.onSubmittedWorkDone()` 之后的某一个回调都只能作为候选证据，必须逐项证明它们与指定 token 的可见帧一致。特别是：

- 调查中 `requestAnimationFrame` 在首帧 3D 前约 0.57 s 恢复，空白 3D 帧也先于首帧 3D 出现；“下一帧 rAF”证明不了带车画面已上屏。
- 空白 3D 帧说明“一次重绘发生了”也不等于“指定内容帧呈现了”。
- 如某宿主无法提供可验证的呈现回执，状态机应留在 `preparing`，由宿主策略承担反馈；不要把“已提交”命名为“已呈现”。

渲染器侧已有的首帧 GPU 等待逻辑（例如 [postprocessing.ts](../../packages/renderer/src/postprocessing.ts#L1721-L1774) 中面向时间戳查询的 `queue.onSubmittedWorkDone()`）可作为实现回执端口的起点，但需要验证它是否能与具体帧 token、合成器呈现建立对应关系，不能直接当作现成答案。

## 7. 验证计划

1. **纯状态机测试**：注入 `framePresented(epoch, token)` 的不同顺序（立即、延迟、重复、旧 epoch、乱序、失败、销毁），断言在回执前绝不进入 `presenting`，旧回执不改变当前状态，计时器/超时不会驱动状态转移。
2. **适配器契约测试**：在 Windows WebView2（WebGPU 与 WebGL2 回退）及 Linux WebKitGTK 上验证回执与真实帧的对应关系；必要时用首帧探针提供独立观测（screencast/逐帧截图）。
3. **界面契约测试**：在没有新帧、首帧延迟、重建和恢复期间，加载层不得在 `presenting` 前退场；`appReady` 不得在派生条件成立前触发。现有只断言 DOM/定时器的过渡测试不能覆盖这些事实。
4. **真实帧门禁**：在至少一个 Windows 宿主与一个 Linux 宿主上断言事件顺序（而非固定秒数）：首张带 3D 内容的画面出现前，加载占位可见；该画面出现后加载占位才退场；`appReady` 不早于该画面。启动耗时预算另行管理，不与正确性门禁混在一起。
5. **运行时诊断**：生命周期转移与回执记录带时间戳、epoch、target、token、cause 的事件日志；诊断探针与产品门禁可复用同一事件词汇。

## 8. 待决问题

1. **各宿主如何取得可信回执**：Windows WebView2/WebGPU、WebGL2 回退、Linux WebKitGTK 的实现能力是否支持；需要哪些渲染器接口与适配器测试。
2. **`dormant` 的边界**：工作区切走时是进入 `dormant` 还是保持 `presenting`；若保持，旧帧是否被允许视为“当前可见帧”。这决定了工作区切换是否需要新 epoch。
3. **必需表面集合**：`appReady` 是只要求 3D 台架，还是同时要求示波器等 2D 表面；各表面的生命周期实例如何聚合。
4. **窗口揭幕策略**：延后显示窗口、原生启动画面，还是接受冻结的页内等待；由产品与宿主能力共同决定，但必须先有可信 `presenting`。
5. **现有门禁与里程碑的迁移**：`appReady` 重新定义会改变 desktop-smoke、TTI/启动预算与相关测试；需要同步调整验收口径。
6. **画质档位对照结果**：本调查只测了 `extreme`；`balanced`/`performance` 下的 GPU 等待是否显著缩短，将决定后续是优化首帧管线数量还是补宿主级等待反馈。

## 9. 与现有架构文档的关系

现有 [镜头—播控—UI 对齐设计共识](camera-playback-and-ui-alignment-design.md) 规定了物理、播控、镜头三台状态机的正交隔离。本文新增的呈现生命周期机器应与三者保持正交：它不读取也不改变三者的业务状态，只通过组合根接收内容首轮就绪等派生事实；它不是第四个业务状态机，而是呈现层的生命周期与验证锚点。在边界未冻结前，不进入 [contracts.v5-nextgen.md](contracts.v5-nextgen.md) 或产品代码；待回执端口与必需表面确定后，再以独立裁决/计划的形式推进。

## 10. 相关产物

- 调查报告：[Windows 首帧加载停滞调查报告（2026-12-15）](../review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md)
- 证据总览：[first-frame-presentation-2026-12-15](../review/evidence/first-frame-presentation-2026-12-15/README.md)
- 首帧探针：[tools/first-frame-probe/README.md](../../tools/first-frame-probe/README.md)
