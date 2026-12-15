# FS-01 工程待办与演进追踪

本文件汇总下一阶段体验、视觉与交互演进构想及里程碑状态，并纳入 [`tools/verify-docs-and-versions.mjs`](../tools/verify-docs-and-versions.mjs)（`npm run ci:docs`）受控文档守卫。

## 下一阶段开发待办与演进构想（`v0.15+` 待细化与持续打磨）

- [ ] **1. 图文并茂的综合预设管理界面（联动 3D 展示窗口与示波器）**
  - **核心设想**：跳出当前顶栏单一原生下拉框的轻量切换形态，构建一套直观、图文并茂的综合性预设管理与浏览界面，统一纳管**车辆调校预设**（`VehicleSpecV1 + SetupV1`）与**激励编排预设**（`BoundaryConditionV1 + ExcitationFunctionsV1`），并借助 **3D 展示视口**与**示波器**直观呈现各预设的物理特征与动态响应。
  - **现状锚点**：预设数据与基线差分逻辑位于 [`preset-library.ts`](../apps/web/src/domain/workstation/preset-library.ts)，当前切换入口位于 [`TopInstrumentBar.tsx`](../apps/web/src/ui/components/TopInstrumentBar.tsx)，多预设对比协调位于 [`compare-preset-coordinator.ts`](../apps/web/src/app/composition/compare-preset-coordinator.ts)。
  - **待构思与细化方向**（具体形态仍在构思中）：
    - **容器与布局形态**：评估采用独立平级工作区模式（类似 `[台架主工作区 | 双参热力图室 | 预设库]`）、大画幅模态画廊/抽屉，还是直接联动主工作区既有 [`RigStagePane.tsx`](../apps/web/src/ui/components/RigStagePane.tsx) 3D 台架与 [`RightOscilloscopeColumn.tsx`](../apps/web/src/ui/components/RightOscilloscopeColumn.tsx) 示波器进入“预设综合检视/试听模式”。
    - **多维图文信息表达**：结合手稿/场景配图、调校或工况意图说明、相对基线的子系统改动摘要（刚度/配重/气动平衡等）、3D 模型姿态/受力高亮或四轮激振演示，以及示波器输入激励曲线与关键响应波形预览。
    - **自定义预设管理能力**：完善用户自定义预设的新建、重命名、备注编辑、复制派生、分组筛选及 JSON 导入导出的图形化闭环。

- [x] **2. 全界面 UI 加载态与切换过渡遮掩体系（启动引导 & 转圈动效）**（已全量交付 ✓：`PR-1` `24edc67`、`PR-2` `4a425c4`、`PR-3` 收口闭环，详见 [`docs/plan/ui-transitions-execution-plan.md`](plan/ui-transitions-execution-plan.md)）
  - **交付成果**：建立覆盖应用冷启动/WebView2 崩溃重载、懒加载分包挂载、重型画质重建、工作区往返切换、动力学长求解、回放存取、海报导出与 30 项物理自检的三级纯合成器加载与过渡反馈体系（`LoadingSpinner` 纯 SVG 零模糊、`createDelayedBusy` `150/220 ms` 防闪烁滞回、`scheduleAfterNextPaint` 单帧让步刷入）。
  - **实测收口**：`pnpm --filter @fs01/web test` **47/47 文件、286/286 用例全通**（含 `Lock 1`–`Lock 10`、`ui-delayed-busy-and-boot.test.ts`、`transition-lifecycle.test.ts`、`ui-transitions-wiring.test.ts`）；无头 Chrome **6/6 浏览器门禁全绿**（`r4:workbench` 14/14 含 8/8 `interactiveSegments` 达标、`ui:harness` 16/16 验证 `1280×800` 与 `1440×900` 顶栏忙碌态零溢出、`badBlur = []`、`canvas2dTextureUploads = 0`）；生产包增量 `assets/*.js` `+10,479 B`（`<= +12,000 B`）、`assets/*.css` `+4,034 B`（`<= +6,000 B`）；`docs:capture` 13/13 官方截图零遮罩残影。
  - **后续观察（2026-12-15）**：Windows 真机首帧调查发现，在首帧 GPU 准备期间浏览器可能完全停止产帧，加载环仍会冻结，且 `fs01-app-ready` 与加载层退场都早于可见 3D 首帧；本项交付记录保持不变，呈现语义与等待策略另立第 5 项跟踪，详见 [`首帧调查报告`](review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md)。

- [ ] **3. 引入 Antigravity 生图子模型打造全套工程手稿风格插画**
  - **核心设想**：探索引入 Antigravity 内置生图子代理（`image-generator`）制作项目中全部手稿风格插画（覆盖 11 个车辆调校子系统说明图，并可延伸至四大激励维度与预设管理界面的图文卡片配图），在慢雕细琢中统一工程手绘美学。
  - **现状锚点**：运行时手稿卡片组件为 [`SketchPlateViewer.tsx`](../apps/web/src/ui/components/SketchPlateViewer.tsx)（调色板与占位几何定义于 [`sketch-plates.ts`](../apps/web/src/domain/workstation/sketch-plates.ts)），离线 3D 参考烘焙链路见 [`docs/design/sketch-plate-workflow.md`](design/sketch-plate-workflow.md) 与 [`tools/bake-sketch-plates/bake.mjs`](../tools/bake-sketch-plates/bake.mjs)。
  - **待慢慢雕琢与打磨的重点**：
    - **色彩配比与视觉风格定调**：围绕暖白图纸底色（如 `#FAF8F2`）、钢笔墨线与排线笔触肌理、被调主角件高亮色（如琥珀色系）、输入/反作用受力语义色，以及插画嵌入深色工业工作台时的明度与冷暖配比，先做单张/小批量样稿反复试色与风格打样，沉淀统一的视觉规范与生成提示词配方。
    - **手绘表现力与机械结构准确性兼顾**：评估“以现有 3D 物理闭合烘焙图作为构型/透视底稿参考 + 生图子模型绘制高质感手稿底图 + 上层叠加清晰可控的 SVG 矢量引线/箭头/白话标签”的分层方案，避免纯生成图像出现机械连杆失真或图内小字模糊。

- [ ] **4. 波形图区域与调校/激励设置区域的综合布局与联动打磨**
  - **核心设想**：结合手稿插画升级、预设综合展示以及日常高频“调参—看波形”闭环，对左下调校/激励设置区与右侧示波器波形图区进行整体性的视觉、空间与交互协同打磨。
  - **现状锚点**：主工作区三区可拖拽分割由 [`App.tsx`](../apps/web/src/App.tsx) 与 [`PaneSplitter.tsx`](../apps/web/src/ui/components/PaneSplitter.tsx) 驱动，左下参数与曲线工作台位于 [`BottomLeftBench.tsx`](../apps/web/src/ui/components/BottomLeftBench.tsx)，右侧纵向多栏示波栈与底部摩擦圆/G-G 图位于 [`RightOscilloscopeColumn.tsx`](../apps/web/src/ui/components/RightOscilloscopeColumn.tsx)。
  - **待持续打磨要点**：
    - **空间比例与排版呼吸感**：统筹新手稿插画卡片尺寸、双通道滑块/分段曲线编辑器密度与右侧多栏示波栈（1～6 栏 + 底部状态空间图）的版面配比，优化不同窗口尺寸与分栏比例下的阅读舒适度。
    - **调校输入与波形反馈的跨区联动**：持续顺滑从子系统参数/激励曲线调整到右侧对应关键物理通道观察、极值/收敛标尺比对的操作动线，减少视线跳跃与面板折叠切换摩擦。

- [x] **5. 首帧呈现契约与启动等待策略（`v0.15.0` `PR-1`–`PR-4` 已全量交付 ✓，主理人签收 2026-12-15）**
  - **交付成果**：遵循“呈现真值与等待反馈解耦”及“正向状态零时间推导”两条公理，交付纯领域零定时器六态 `presentation-machine`、`@fs01/renderer` 双遍异步预编译 + SMAA 预解码 `precompileAsync` / 同步热刷 `renderPreparedFrameSync` / 无 `rAF` 依赖跨后端 `waitForGpuFrameFence` / 去重 `onContextLifecycle`（`PR-1` `cd63010`）、零定时器合成提交屏障 [`paint-commit.ts`](../apps/web/src/ui/hooks/paint-commit.ts) 与全量 3D 交互/快捷键 `presenting()` 门禁（`PR-2` `86ce9f3`，将 `Lock 11` 遗留定时器债棘轮从 `13` 压降至 `4`）、`.rig-stage-fallback` 移出 `#rigStageUnderlay` 与四层 `z-index`（`30 > 26 > 25 > 15`）硬化及退役工作区过渡胶囊（`PR-3` `349d36a`），以及 Tauri [`lib.rs`](../apps/desktop/src-tauri/src/lib.rs) 四分支零定时器因果亮窗（维持 15 项生产 `APP_COMMANDS`）、像素级首帧探针与 `v0.15.0` 全仓版本对齐（`PR-4` `7dc41e7`，详见 [`呈现生命周期架构设计`](plan/presentation-lifecycle-design.md) 与 [`v0.15.0 施工计划`](plan/v0.15.0-execution-plan.md)）。
  - **实测收口与签收**：Windows 11 + RTX 5070 Ti + WebView2（`extreme` 2745×1662 WebGPU）`first-frame-probe` 3/3 全过（`first3d` 由 `4,751 ms` 缩至 `1,954–2,070 ms`、`blank3dFrameCount = 0`、`appReady -> first3d` 管线延迟由 `3,699 ms` 压降至实测 `10–26 ms`、稳态 `0.8–0.9 ms`；撤罩边界零丢帧、双通道真亮窗时序补证与未插桩硬 GPU 重标定已在 `v0.15.1` 完成实测归档，见 [`v0.15.1 施工计划`](plan/v0.15.1-remediation-plan.md) 与 [`v0.15.1 实测证据`](review/evidence/v0.15.1-first-frame-verification/README.md)）；Linux `ci:r5:desktop`（`5.201 MB` 洁净 `.deb`、10 轮 TTI 与原生 E2E）与本地全量 DAG `npm run ci` 14/14 全绿；主理人已于 `2026-12-15` 实机复核冷启因果揭幕、热力图切屏与画质弹窗原地切换并签收。

## 外部基础设施与长线跟踪项

- 外部发版基础设施项（商业 OS 代码签名证书与远程自动更新分发服务，`HOST-02`）登记于 [`docs/ci.md`](ci.md)。

## 已完成核心里程碑（`v0.11` – `v0.15.1`）

- [x] **物理内核耦合与三维悬挂硬点真值**：完成 `6 + 4 = 10` 自由度耦合动力学、四组合推/拉杆模板与 `L1 / L2 / L3` 三层校准基线（详见 [`docs/plan/physics-truth-and-coupling-design.md`](plan/physics-truth-and-coupling-design.md)）。
- [x] **UI 状态控制与真值对齐**：实现按钮激活态与底层状态机目标真值严格对齐（详见 [`docs/plan/camera-playback-and-ui-alignment-design.md`](plan/camera-playback-and-ui-alignment-design.md)）。
- [x] **三大正交状态机**：落地物理状态机（`physics-machine.ts`）、镜头状态机（`camera-machine.ts`）与播放控制状态机（`playback-machine.ts` + `WorkstationSourceMode` 唯一总档位锁）。
- [x] **工程手稿视窗底座与离线三维烘焙链路**：落地受控手稿视窗组件与离线烘焙工具 [`tools/bake-sketch-plates/bake.mjs`](../tools/bake-sketch-plates/bake.mjs)。
- [x] **桌面单宿主双核收敛与五包架构加固（`v0.12.1` – `v0.13.1`）**：完成 166 项审阅缺陷闭环、Tauri v2 原生 Rust 单宿主 + 精简 10 导出纯 Rust WASM 微核收敛、生产包无后门摇树剥离及 `Lock 1`–`Lock 10` 门禁固化（详见 [`docs/plan/v0.12.1-remediation-plan.md`](plan/v0.12.1-remediation-plan.md)、[`docs/plan/tauri-slim-wasm-execution-plan.md`](plan/tauri-slim-wasm-execution-plan.md) 与 [`docs/plan/v0.13.1-remediation-plan.md`](plan/v0.13.1-remediation-plan.md)）。
- [x] **全界面加载态与切换过渡反馈体系（`PR-1` – `PR-3`）**：落地冷启动双段式零遮挡揭幕、纯合成器 `LoadingSpinner` 与 `150/220 ms` 防闪烁滞回、目标信号即时提交加单帧让步刷入调度及全工作台 `Suspense` / 异步操作内联转圈与 6/6 无头 Chrome 门禁收口（详见 [`docs/plan/ui-transitions-execution-plan.md`](plan/ui-transitions-execution-plan.md)）。
- [x] **架构理顺、马尔可夫同源配平与试车手闭环（`v0.14.0`，`PR-1` – `PR-7`）**：收敛硬件构型不变量（双宿主异步可取消可行域）、马尔可夫同源零激励驻留（无状态 `dynamics.rs` 探针 + 单源阻尼牛顿 `trim.rs` + 严格 `0.250 s` 驻留）、$\mathrm{SE}(2)$ 局部旋量试车手 `driver.rs` + 单源 Rust `evaluate_excitation_preview`（清退 925 行 TS `premapper-preview.ts`）、不可变原子快照 `SolvedEpisodeSnapshot` 零重算导出、无损 v3 扫掠帧与自描述 Parquet `fs01.sweep_manifest.v1`，以及 `episode/` 四子模块拆分与分层 Vitest / `bench:glb` 门禁治理（详见 [`docs/plan/v0.14.0-architecture-realignment-plan.md`](plan/v0.14.0-architecture-realignment-plan.md)；硬件 GPU 与 Windows NSIS 物理真机验收在 Linux WSL2 环境下标记为外部延期）。
- [x] **深度审查整改、闭环控制律加固与协议 `3.0` 升版（`v0.14.1`，`PR-1` – `PR-5`，已全量交付 ✓）**：落地外生制动切油与闭环 `v_star` 锁存（`A1`）、真纵坡直道配平与前端对齐（`B1`）、协议 `3.0 / fs01.contracts.v0.14` 与 `E_PROTOCOL_VERSION` 统一升版（`C1`）、`DriverRegulator::latch_boundary` 100 Hz 预边界缓存优化（活跃扫掠步均开销 `-4.269% <= +5.0%`）、L2 扩展至 `42/42` 与 L3 `14/14` 规范 `FS02`（新增 `c13`/`c14` 闭环场景），以及 `apps/web` 状态机/异步可行域/真 SHA-256 `inputHash`/激励预览懒加载收口与 Tauri 生产 `APP_COMMANDS` `16 -> 15` 精简（详见 [`docs/plan/v0.14.1-remediation-plan.md`](plan/v0.14.1-remediation-plan.md)；远端 GitHub Actions 5/5 全绿 Run `49229310117`、Windows RTX 5070 Ti 硬件 GPU `p95Ms = 0.534 ms` 与本机 `cargo-xwin` NSIS 正式包均已核验并由主理人签收 2026-12-14）。
- [x] **呈现生命周期状态机、后处理异步预热与零定时器四分支因果亮窗（`v0.15.0`，`PR-1` – `PR-4`，已全量交付 ✓）**：零触碰物理真值与 `FS02 v3` 载荷，落地纯领域六态 `presentation-machine`、全链路 `PostProcessing` 双遍异步预编译 + SMAA 贴图预解码（首帧同步 `createRenderPipeline` `16 -> 0`）、同步热刷 `renderPreparedFrameSync`、无 `rAF` 依赖跨后端 GPU 栅栏 `waitForGpuFrameFence`、`ui/hooks/paint-commit.ts` 零定时器合成提交屏障、`Lock 11` 遗留定时器债 `13 -> 4`、`.rig-stage-fallback` 移出 `#rigStageUnderlay` 与四层 `z-index`（`30 > 26 > 25 > 15`）硬化及退役工作区过渡胶囊、Tauri `lib.rs` 零定时器四分支因果亮窗（维持 15 项生产 `APP_COMMANDS`）与像素级首帧探针（详见 [`docs/plan/v0.15.0-execution-plan.md`](plan/v0.15.0-execution-plan.md)；Windows RTX 5070 Ti 3/3 探针 `first3d = 1,954–2,070 ms`、`blank3dFrameCount = 0`、Linux `ci:r5:desktop` 与全量 14/14 DAG `npm run ci` 全绿，主理人签收 2026-12-15）。
- [x] **首帧呈现加固、渲染栅栏修复与硬件 GPU 重标定（`v0.15.1`，`PR-1` – `PR-4`，已全量交付 ✓）**：承接 `/correct` 4 类防回潮治理，交付 `@fs01/renderer` 同尺寸 `resize()` 守卫 / 单调 `submittedRenderSeq` + `device.lost` 竞速 + WebGL2 退避看门狗（彻底清零 `MessageChannel` 轮询债 `1 -> 0`）/ `precompileGen` + `compileAsync` `try/finally` 与 `trackTimestamp` 隔离 / `postProcessing.render()` `nodeFrame.update()` / `isFallbackAdapter` 透传（`PR-1` `5d99098`）、决策 2 方案 A `sweep -> rig` 动静分治 + `paint-commit.ts` 双 `rAF` 降级与异常清理 + UI 覆盖层净空避让与三浮层互斥及 `.rig-cam-bar` 层叠修复（`PR-2` `47a444b` + `79bdf1a`）、决策 1 Tauri 12 s `Condvar::wait_timeout_while` 反向启动看门狗 + `StartupWindowReveal` 原子锁存与 `spawn_to_window_revealed_ms` + `main.tsx` 启动收口（`PR-3` `eb3a2be`），以及决策 3 方案 A Windows RTX 5070 Ti 实测归档（3/3 探针 `dropped = 0`、`unveilBoundaryMaxGapMs = 17 ms`、`blank3d = 0`、`windowRevealed >= fence` `+21.51–25.82 ms`、亮窗后 `0 ms` 可见冻结、如实披露 `appReady -> first3d = 25–26 ms`；未插桩 10 轮 R5 `p95 = 2457.52 ms` -> `APP_READY_P95_LIMIT_MS = 2800 ms`；原生硬件 GPU Chrome R4 热重载 `1463.0–1516.9 ms` -> `WARM_RELOAD_HW_GPU_APP_BUDGET_MS = 2000 ms`，并如实披露 D3D12 交互长任务观测 `213–222 ms` / `560–567 ms`）、原子升版 `v0.15.1`、13 张刷新官图与全量 14/14 DAG `npm run ci` 全绿（`PR-4` `09f0974`，主理人签收 2026-12-15，详见 [`docs/plan/v0.15.1-remediation-plan.md`](plan/v0.15.1-remediation-plan.md) 与 [`docs/review/evidence/v0.15.1-first-frame-verification/README.md`](review/evidence/v0.15.1-first-frame-verification/README.md)）。
