# FS-01 工程待办与演进追踪

本文件汇总下一阶段体验、视觉与交互演进构想及里程碑状态，并纳入 [`tools/verify-docs-and-versions.mjs`](../tools/verify-docs-and-versions.mjs)（`npm run ci:docs`）受控文档守卫。

## 下一阶段开发待办与演进构想（`v0.14+` 待细化与持续打磨）

- [ ] **1. 图文并茂的综合预设管理界面（联动 3D 展示窗口与示波器）**
  - **核心设想**：跳出当前顶栏单一原生下拉框的轻量切换形态，构建一套直观、图文并茂的综合性预设管理与浏览界面，统一纳管**车辆调校预设**（`VehicleSpecV1 + SetupV1`）与**激励编排预设**（`BoundaryConditionV1 + ExcitationFunctionsV1`），并借助 **3D 展示视口**与**示波器**直观呈现各预设的物理特征与动态响应。
  - **现状锚点**：预设数据与基线差分逻辑位于 [`preset-library.ts`](../apps/web/src/domain/workstation/preset-library.ts)，当前切换入口位于 [`TopInstrumentBar.tsx`](../apps/web/src/ui/components/TopInstrumentBar.tsx)，多预设对比协调位于 [`compare-preset-coordinator.ts`](../apps/web/src/app/composition/compare-preset-coordinator.ts)。
  - **待构思与细化方向**（具体形态仍在构思中）：
    - **容器与布局形态**：评估采用独立平级工作区模式（类似 `[台架主工作区 | 双参热力图室 | 预设库]`）、大画幅模态画廊/抽屉，还是直接联动主工作区既有 [`RigStagePane.tsx`](../apps/web/src/ui/components/RigStagePane.tsx) 3D 台架与 [`RightOscilloscopeColumn.tsx`](../apps/web/src/ui/components/RightOscilloscopeColumn.tsx) 示波器进入“预设综合检视/试听模式”。
    - **多维图文信息表达**：结合手稿/场景配图、调校或工况意图说明、相对基线的子系统改动摘要（刚度/配重/气动平衡等）、3D 模型姿态/受力高亮或四轮激振演示，以及示波器输入激励曲线与关键响应波形预览。
    - **自定义预设管理能力**：完善用户自定义预设的新建、重命名、备注编辑、复制派生、分组筛选及 JSON 导入导出的图形化闭环。

- [ ] **2. 全界面 UI 加载态与切换过渡遮掩体系（启动引导 & 转圈动效）**
  - **施工计划已就绪**：详见 [`docs/plan/ui-transitions-execution-plan.md`](plan/ui-transitions-execution-plan.md)（拆分为 `PR-1` 首屏冷启与合成器 Spinner 原语、`PR-2` 目标信号先行加单帧让步刷入调度、`PR-3` 全工作台过渡接线与 E2E 门禁）。
  - **核心设想**：补齐从应用冷启动到运行期各类视图切换、懒加载与重计算过程中的过渡视觉反馈，通过统一、自然的加载圆圈（Spinner）与过渡遮罩平滑承接卡顿或等待间隙。
  - **现状锚点**：首屏入口 [`apps/web/index.html`](../apps/web/index.html) 目前仅为空深色节点；[`App.tsx`](../apps/web/src/App.tsx) 中 `CarpetSweepWorkspace` 等 `lazy()` 视图的 `Suspense` 占位尚无显式加载动效；重计算与资产初始化分布在 WebGPU 视口生命周期与原生/WASM 求解链路中。
  - **待打磨要点**：
    - **冷启动加载引导（Boot Loading）**：在 HTML 首屏挂载阶段提供即时可见的品牌化旋转加载圆圈与初始化阶段提示（宿主就绪 / WASM 微核 / WebGPU 与离线 3D 资产解码），待首帧就绪后平滑淡出揭幕。
    - **切换与重负载过渡遮掩**：梳理工作区模式切换（台架 ↔ 热力图室 ↔ 未来预设界面）、预设应用与多轨对比求解、画质档位重建/着色器编译、大回放文件导入导出等可能出现短暂停顿的节点，按需植入全屏/面板级半透加载遮罩或控件内联转圈指示。
    - **防闪烁与动画流畅度**：引入短延迟显示阈值与最短驻留时间避免极快操作“闪屏”；在触发同步重负载前先让出渲染帧确保 Spinner 先上屏，并优先采用合成器线程友好的动画实现以降低主线程繁忙时的掉帧感。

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

## 外部基础设施与长线跟踪项

- 外部发版基础设施项（商业 OS 代码签名证书与远程自动更新分发服务，`HOST-02`）登记于 [`docs/ci.md`](ci.md)。

## 已完成核心里程碑（`v0.11` – `v0.13.1`）

- [x] **物理内核耦合与三维悬挂硬点真值**：完成 `6 + 4 = 10` 自由度耦合动力学、四组合推/拉杆模板与 `L1 / L2 / L3` 三层校准基线（详见 [`docs/plan/physics-truth-and-coupling-design.md`](plan/physics-truth-and-coupling-design.md)）。
- [x] **UI 状态控制与真值对齐**：实现按钮激活态与底层状态机目标真值严格对齐（详见 [`docs/plan/camera-playback-and-ui-alignment-design.md`](plan/camera-playback-and-ui-alignment-design.md)）。
- [x] **三大正交状态机**：落地物理状态机（`physics-machine.ts`）、镜头状态机（`camera-machine.ts`）与播放控制状态机（`playback-machine.ts` + `WorkstationSourceMode` 唯一总档位锁）。
- [x] **工程手稿视窗底座与离线三维烘焙链路**：落地受控手稿视窗组件与离线烘焙工具 [`tools/bake-sketch-plates/bake.mjs`](../tools/bake-sketch-plates/bake.mjs)。
- [x] **桌面单宿主双核收敛与五包架构加固（`v0.12.1` – `v0.13.1`）**：完成 166 项审阅缺陷闭环、Tauri v2 原生 Rust 单宿主 + 精简 10 导出纯 Rust WASM 微核收敛、生产包无后门摇树剥离及 `Lock 1`–`Lock 10` 门禁固化（详见 [`docs/plan/v0.12.1-remediation-plan.md`](plan/v0.12.1-remediation-plan.md)、[`docs/plan/tauri-slim-wasm-execution-plan.md`](plan/tauri-slim-wasm-execution-plan.md) 与 [`docs/plan/v0.13.1-remediation-plan.md`](plan/v0.13.1-remediation-plan.md)）。
