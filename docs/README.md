# Formula Simulator 文档索引

本索引按**权威层级与时效**分类管理全仓文档（目录布局：`plan/` 现行契约与施工计划/阶段报告、`review/` 独立审阅记录与产物体积/性能基线表、`assets/` **13 张 `v0.10.1` 桌面工作站高清截图**、`archive/` 0.2.0–0.7.0 只读归档；旧单文件实现封存于 Git 标签 `archive/v0.8.0-legacy`）。

- **当前已交付主线基线（`v0.10.1` · 全栈审查整改与工程真值加固全量收口：`WP-1`–`WP-6` 35/35 项全部闭环 ✓）**：
  - 入口与总览见根目录 [`README.md`](../README.md) 与 [`DESIGN.md`](../DESIGN.md)（特别是 **第 26 节 `v0.10.1` 代码审查整改与工程真值加固交付记录**、第 25 节 `v0.10.0` 双状态机与统一过程播控交付记录、第 24 节 `v0.9.0` 桌面工作站交付记录，以及第 20–23 节物理与次世代架构基线）；
  - **`v0.10.1` 全栈独立审查整改与工程真值加固主册（`WP-1`–`WP-6` 已全量交付 ✓）**：对应 [`v0.10.0-code-review-2026-12-07.md`](review/v0.10.0-code-review-2026-12-07.md) 登记的全部 **8 P1 + 24 P2 + 3 P3 = 35 项**发现，分包裁决与 35/35 闭环追踪账本见 **[`v0.10.1-remediation-plan.md`](plan/v0.10.1-remediation-plan.md)**；
  - `v0.10.0` 双状态机解耦与统一过程播控主册见 **[`v0.10.0-execution-plan.md`](plan/v0.10.0-execution-plan.md)**（`M0`–`M5` 已全量交付 ✓），完整闭环 [`v0.9.1-manual-test-issues-2026-12-07.md`](review/v0.9.1-manual-test-issues-2026-12-07.md) 中登记的全部 3 项手动测试问题（`ISSUE-01` / `ISSUE-02` / `ISSUE-03`）；
  - `v0.9.0` 产品总纲与分阶段施工计划见 [`v2-workbench-and-sketch-direction.md`](plan/v2-workbench-and-sketch-direction.md) 与 [`v0.9.0-execution-plan.md`](plan/v0.9.0-execution-plan.md)（`M0`–`M6` 已交付，异步 3D 烘焙支线 `M-Art` 可按需随时执行）；
  - 实测产物体积、物理对拍与全链路运行时帧耗时数据详见 **[`《v0.9.0 产物体积与运行时帧耗时实测基线表》`](review/v0.9.0-performance-baseline.md)**；
  - 跨语言二进制布局与协议以 **[`下一代跨语言施工契约 v5`（含 `v6` 84-`f64` 扩展与 `FS02` `EpisodeBundleV1`）](plan/contracts.v5-nextgen.md)** 为唯一权威来源，永久物理真值基线锁定于 `crates/fs01-parity-cli/golden/v0.8.0/`（默认模式维持 **`3,404,178` 项比较 `0` 分歧**）。
- **历史 `v0.8.0` 次世代重构基线（`R0`–`R5` 已完成 ✓）**：
  - 全量验收与切换收口详见 **[`R5 桌面端、PWA 与 v0.8.0 架构切换阶段报告`](plan/r5-desktop-cutover-stage-report.md)**；
  - 旧版单文件实现已移出主工作树并封存于只读 Git 标签 `archive/v0.8.0-legacy`（可通过 `git checkout archive/v0.8.0-legacy`、`git show archive/v0.8.0-legacy:archive/v0.8.0-legacy/README.md` 或 `git archive archive/v0.8.0-legacy -- archive/v0.8.0-legacy | tar -x` 检出与查阅）。
- **后续演进路线（`M-Art` 与 `v1.0+`）**：异步 3D 烘焙手稿 `.webm` 工坊见 [`v0.9.0-execution-plan.md`](plan/v0.9.0-execution-plan.md) `M-Art`，高阶物理选装扩展口见 [`DESIGN.md` 第 23 节](../DESIGN.md) 与 [`FS-01 动态实验台演进与分阶段施工计划`](plan/f1-test-rig-plan.md)。
- **历史归档材料**：保留早期单文件基线（`0.2.0`、`0.3.0`、`0.4.0`、`0.5.0`–`0.7.0`）当时的审查、计划、契约与测试计数，只读归档，不作为 `v0.9.0` 施工契约。

---

## 1. 当前有效设计与交付基线（`v0.10.1` 质量加固与双状态机桌面工作站）

| 文档 | 用途 |
| --- | --- |
| [根 README](../README.md) | `v0.10.1` 双状态机桌面工作站运行与构建说明（Node LTS `>=24.0.0 <27` / CI `24.22.1`）、Web/PWA 与 Tauri v2 桌面端入口、独立过程播控栏操作、跨平台验证矩阵、全量 CI 门禁命令与 13 张官方预览图 |
| [DESIGN](../DESIGN.md) | 总体物理与软件架构基线：第 1–19 节初版基线、第 20 节刚体与同轴扭杆动力学、第 21 节五层实验台裁决、第 22 节 `v0.8.0` 次世代落地架构、第 23 节高阶扩展口冻结、第 24 节 `v0.9.0` 桌面工作站交付记录、第 25 节 `v0.10.0` 双状态机解耦与统一过程播控交付记录、**第 26 节 `v0.10.1` 代码审查整改与工程真值加固交付记录（`WP-1`–`WP-6`）** |
| **[FS-01 `v0.10.1` 代码审查整改与工程真值加固施工计划](plan/v0.10.1-remediation-plan.md)** | **`v0.10.1` 质量加固与真值收敛施工主册（`WP-1`–`WP-6` 已全量交付 ✓）**。冻结 9 项跨模块边界裁决（含 `FS01RPL5 v1.1` 向后兼容曲线去重与 `6,001` 帧存档、台架负行程凹槽、PWA 两代哈希缓冲等），100% 闭环 `v0.10.0` 审查报告全部 35 项发现 |
| [Formula Simulator `v0.10.0` 代码审查报告（2026-12-07）](review/v0.10.0-code-review-2026-12-07.md) | `v0.10.0` 全栈独立代码审查基线记录（覆盖物理输入/诊断、双状态机与示波器、回放导出、WebGPU/WebGL2 渲染、Tauri/PWA 宿主与交付门禁共 **8 P1 + 24 P2 + 3 P3 = 35 项**） |
| **[FS-01 `v0.10.0` 双状态机解耦与统一过程播控重构施工计划](plan/v0.10.0-execution-plan.md)** | **`v0.10.0` 核心架构裁决与分阶段施工主册（`M0`–`M5` 已全量交付 ✓）**。冻结 `FS02` `EpisodeBundleV1` 协议、物理核 `174-f64` 帧打包与分片求解下沉、3D 纯只读观测器、多轨示波器直连、双状态机 Store 及独立 `TimelineTransportBar` 播控栏 |
| [v0.9.1 手动测试问题记录与根因分析（2026-12-07）](review/v0.9.1-manual-test-issues-2026-12-07.md) | `ISSUE-01` / `ISSUE-02`（`v0.9.2` 闭环）与 `ISSUE-03`（`v0.10.0` 闭环）完整根因核实与闭环追踪台账 |
| **[`v0.9.0` 产物体积与运行时帧耗时实测基线表](review/v0.9.0-performance-baseline.md)** | **`M6` 终验实测基线表**。完整记录 WASM/Web/Asset/Packages/Tauri `.deb` 产物体积、物理 `3,404,178` 项 0 分歧对拍、Web/Desktop TTI、渲染帧耗时与 Draw Calls、6 栏 6,000 帧示波与二进制预设对比耗时、32×32 扫掠实测及后续专项优化热点输入 |
| [FS-01 `v0.9.0` 桌面实验台重塑与多维动力学分析施工计划](plan/v0.9.0-execution-plan.md) | `v0.9.0` 桌面工作站重塑施工主册（`M0`–`M6` 已全量交付 ✓；`M-Art` 独立异步待按需执行） |
| **[下一代跨语言施工契约 v5（含 `v6` 与 `FS02` 扩展）](plan/contracts.v5-nextgen.md)** | **唯一权威跨语言契约（生效中）**。冻结五层 Schema、实时帧二进制布局（`144+30`）、100 Hz 遥测采样布局（`72 → 84` `f64`）、`FS02` `EpisodeBundleV1` 周期轨迹容器、SAB/Transferable 与 Worker 协议、回放/扫掠、离线资产线协议与 Tauri 混合宿主规则 |
| [FS-01 次世代技术路线重构与分阶段施工计划](plan/rust-webgpu-refactor-plan.md) | `v0.8.0` 重构主册（`R0`～`R5` 全部已完成 ✓），作为底层物理/渲染/资产内核历史架构档案保留 |
| [R5 桌面端、PWA 与 `v0.8.0` 架构切换阶段报告](plan/r5-desktop-cutover-stage-report.md) | `v0.8.0` `R5-0`～`R5-3` 收口总报告与旧单文件归档说明 |

---

## 2. `R0 – R5` 重构阶段报告、预审与整改记录

| 文档 | 状态与范围 |
| --- | --- |
| [R1 Rust / WASM 阶段实测报告](plan/r1-rust-wasm-stage-report.md) | `R1` 与 `R1.1` 交付边界、六组黄金对拍 `0` 分歧证明与 17 项严格验收命令实测记录 |
| [R1.1 修复与门禁收敛施工计划](plan/r1.1-remediation-plan.md) | `R1.1-0` 至 `R1.1-5` 整改账本、技术裁决与收口归档记录 |
| [R2 离线资产管线阶段报告](plan/r2-asset-pipeline-stage-report.md) | `R2-1` / `R2-2` 实现边界、36 源子壳、18/32 贴花、25 纹理源、环境包、体积/显存/性能与双进程确定性实测记录 |
| [R2 离线资产管线审阅报告（2026-12-01）](review/r2/r2-review-2026-12-01.md) | `76bfdc0` / `b468722` 独立全面审阅与 Node 22/24 双环境复验结论（`R2-F01`～`R2-F31`，已于 `R2.1` / `R5-3a` 闭环） |
| [R3 WebGPU / TSL 渲染管线阶段报告](plan/r3-renderer-stage-report.md) | `R3-1`～`R3-4` 与 `R3.1` 渲染引擎交付边界、无头 Chrome 156 CDP + 真实 WASM 验证与零泄漏实测记录 |
| [R3 WebGPU / TSL 渲染引擎审阅报告（2026-12-01）](review/r3/r3-review-2026-12-01.md) | `bc4bf44` 六路并行独立审阅结论（`R3-F01`～`R3-F30`，已于 `R3.1` 闭环） |
| [R3.1 WebGPU / TSL 渲染引擎审阅整改施工计划](plan/r3.1-remediation-plan.md) | `R3.1-1` 至 `R3.1-6` 整改账本（100% 映射 `R3-F01`～`R3-F30`）与零门禁放宽收口判据 |
| [R4 门禁可行性与契约校准预审备忘录（2026-12-01）](review/r4/r4-gate-review-2026-12-01.md) | `R4-G01`～`R4-G08` 门禁可行性预审结论与 `R4-0`（契约 `v5.3`）校准依据 |
| [R4 SolidJS 工作台、GPU 示波器与双参数热力图阶段报告](plan/r4-workbench-stage-report.md) | `R4-0`～`R4-3` 与 `R4.1` 整改收口完整交付边界、`v5.3` 全量串行门禁终验数据与 `DEFERRED_NO_HW_GPU` 声明 |
| [R4 SolidJS 工作台、GPU 示波器与双参数热力图审阅报告（2026-12-02）](review/r4/r4-review-2026-12-02.md) | `29aef07` 六路并行独立审阅结论（`R4-F01`～`R4-F44`，已于 `R4.1` 100% 闭环） |
| [R4.1 审阅整改与收口归档计划](plan/r4.1-remediation-plan.md) | `R4.1-1` 至 `R4.1-4` 整改账本与 12 项全量串行门禁终验数据 |
| [R5 门禁可行性与契约校准预审备忘录（2026-12-02）](review/r5/r5-gate-review-2026-12-02.md) | `R5-G01`～`R5-G08` 门禁可行性与自锁审查结论及 `R5-0`（契约 `v5.4`）校准依据 |
| [`v0.8.0` 次世代全栈独立审查与全量整改收口报告（2026-12-02）](review/r5/v0.8.0-nextgen-audit-2026-12-02.md) | `ee9509b` 五路并行独立审查结论（19 P1 + 31 P2 + 16 P3）与分阶段 12 提交（`571c829`～`fcf50aa`）100% 闭环总验收记录 |
| [FS-01 动态实验台演进与分阶段施工计划](plan/f1-test-rig-plan.md) | `P1 (0.5.0 ✓) → P2 (0.6.0 ✓) → P3 (0.7.0 ✓) → 0.8.0 (✓)` 物理演进依据，及后续 `0.9.0+`（原 P4 选装包）蓝图 |

---

## 3. `v0.10.1` 桌面工作站预览图片目录（`docs/assets/*.png`）

- `docs/assets/01-overview.png` ～ `docs/assets/17-nextgen-sweep.png`（共 **13 张**，已移除退役的移动端竖屏 `05-mobile.png`、旧侧视 `11/12` 与退役的室外试验场 `13-proving-ground-braking.png`）：全部由 `node tools/capture-docs-nextgen.mjs`（`npm run docs:capture`，[`tools/capture-docs-nextgen.mjs`](../tools/capture-docs-nextgen.mjs)）基于 `v0.10.1` 生产构建 `apps/web/dist` 在本地隔离 HTTP 服务器下通过无头 Chrome 原生 CDP 于 `1440×900` 自动采集并校验（涵盖停靠独立过程播控栏的默认桌面工作站总览、倾斜台、X-Ray 双层受力剖视、按需工程海报 PNG、三处机构微距视角、七柱路肩冲击多栏示波对比、30 项物理自检弹窗、260 km/h 高速配平与风洞流线、图形画质设置弹窗 `15-nextgen-workbench.png`、右侧全高多栏示波与跨预设 3D 联动对比 `16-nextgen-oscilloscope.png` 以及平级双参数调校热力图室 `17-nextgen-sweep.png`）。
- **截图基线工具**（[`tools/ui-screenshot-baseline.mjs`](../tools/ui-screenshot-baseline.mjs)，零依赖，`EXPECTED_COUNT = 13`）：支持 `save` / `compare` / `restore <ref>` / `list` 将当前 13 张正式截图或任意历史 Git 基线导出至 `.tmp-review/ui-baseline/`（已被 `.gitignore` 忽略）执行 SHA-256 / 字节 / 尺寸比对。

---

## 4. 历史归档材料（只读，非当前施工入口）

### 4.1 `0.5.0 – 0.7.0` 单文件时代契约与验收归档

| 文档 | 说明 |
| --- | --- |
| [施工契约 v4（P3 冻结）](archive/plan/contracts.v4.md) | `0.7.0` 空气动力学、力矩桶 `aero`、直道/定弯稳态配平器与三大高速复合实验契约 |
| [施工契约 v3（P2 冻结）](archive/plan/contracts.v3.md) | `0.6.0` 轮胎配方、松弛长度摩擦椭圆、四轮驱动制动、双场地与呼吸摩擦圆契约 |
| [施工契约 v2（P1 冻结）](archive/plan/contracts.v2.md) | `0.5.0` 五层参数 Schema、旧 API 兼容映射、七柱路面激励与触底限位契约 |
| [0.7.0 基线验收记录](archive/plan/acceptance.md) | `0.7.0`（P3 阶段）单文件产物校验、初版 11 条全量核对与加固基线记录 |
| [0.7.0 代码审查报告（2026-11-24）](archive/review/0.7.0/code-review-2026-11-24.md) | `0.7.0` 专项代码审查发现（`F-01`～`F-19`）及回归验证依据（已于 `13cae18` 闭环） |
| [悬挂重构说明（0.4.0 专题）](archive/suspension-refactor.md) | 前推后拉内置卧式悬挂布置与单源硬点力链路专题说明（测试计数与螺旋弹簧参数属 `0.4.0` 基线） |

### 4.2 `0.4.0` 早期路线讨论归档

- [下一阶段演进意见与第三阶段详细规划建议](archive/formula_simulator_next_stage_roadmap.md)：基于 `0.4.0` 的早期讨论草案；已被 [实验台施工计划](plan/f1-test-rig-plan.md) 与 [次世代重构计划](plan/rust-webgpu-refactor-plan.md) 正式取代。

### 4.3 `0.3.0` 对抗评审归档

- [0.3.0 发现到 0.4.x 的状态映射](archive/review/0.3.0/status-mapping.md)：阅读 `0.3.0` 原评审报告前请先核对本表。
- 原始报告：[总报告](archive/review/0.3.0/00-summary.md) · [01 物理](archive/review/0.3.0/01-physics.md) · [02 视觉](archive/review/0.3.0/02-visual.md) · [03 UI](archive/review/0.3.0/03-ui.md) · [04 运行时](archive/review/0.3.0/04-runtime.md) · [05 功能与文档](archive/review/0.3.0/05-features-docs.md) · [06 机构与车体包络](archive/review/0.3.0/06-body-mechanism-fit.md)（配图位于 `archive/review/0.3.0/evidence/`）。

### 4.4 `0.2.0 → 0.3.0` B0–B6 缺陷修复与验收归档

| 类别 | 归档文件 |
| --- | --- |
| 0.2.0 审查与失败基线 | [代码审查 A](archive/code-review.md) · [代码审查 B](archive/code-review-k3.1-pro.md) · [B0 审计基线](archive/audit-baseline-0.2.0.md) |
| B0–B6 修复主册与契约 | [0.2.0 修复施工计划](archive/施工计划.md) · [施工契约 v1](archive/plan/contracts.v1.md) · [B6 交接快照](archive/plan/handoff.md) |
| B0–B6 施工分册 | [01 物理状态](archive/plan/parts/01-physics-state.md) · [02 接触与力](archive/plan/parts/02-contact-force.md) · [03 运行时](archive/plan/parts/03-runtime.md) · [04 UI 与工具链](archive/plan/parts/04-ui-tooling.md) · [05 回归](archive/plan/parts/05-regression.md) · [06 计划复核](archive/plan/parts/06-review.md) |
| B1–B6 勘察与 0.3.0 M6 证据 | [0.3.0 验收归档](archive/plan/acceptance-0.3.0.md) · [b1 勘察](archive/plan/notes/b1-recon.md) · [b2 勘察](archive/plan/notes/b2-recon.md) · [b3 勘察](archive/plan/notes/b3-recon.md) · [b4 勘察](archive/plan/notes/b4-recon.md) · [b5 勘察](archive/plan/notes/b5-recon.md) · [b6 勘察](archive/plan/notes/b6-recon.md) · [浏览器复跑](archive/plan/notes/b6-verification.md) · [UI 稳定性](archive/plan/notes/b6-ui-stability.md) · [独立最终复核](archive/plan/notes/b6-final-review.md) |

---

## 5. 结构重整、UI 减债与 UI 重做（Wave 0 + Wave 1 已收口；UI 重做已收口）

| 文档 | 状态与范围 |
| --- | --- |
| [FS-01 全仓分波次结构重整施工计划](plan/repo-structure-reorg-plan.md) | **Wave 0 + Wave 1 已完成验收收口**（`7bf1984` → Wave 0 `8a0203e` [11 commits] → Wave 1 `f115da1` [9 commits]；不改变 `v5.4` 契约与 `golden/v0.8.0` 物理基线）。已落地归档封存至标签 `archive/v0.8.0-legacy`、`tools/lib/` 共享 CDP 底座（净减 1,770 行）、Store/DOM 双契约护栏、`docs/assets/` + `docs/archive/` 归档、`apps/web/src/{runtime,domain,platform,ui}/` 56 文件四域切分及全套 UI 减债，全链路门禁与 17 张视觉回归全绿；**Wave 2 / Wave 3 按需冻结**，留待 `0.9.0+` 渲染或物理扩展前触发 |
| [Web 工作台 UI 层重构：问题清单与施工建议](plan/ui-refactor-plan.md) | **A 档 + B 档（校准版）+ C-1 / C-3 已由 Wave 1 承接落地（`main @ f115da1`）**，明确否决 **C-2（全量 i18n）** 与 **C-4（全量 DOM `id` → `data-testid` 迁移）**。保留 `7bf1984` 基线 `UI-F01`～`UI-F16` 原始审计证据及 §5 逐项闭环台账 |
| [UI 重做截图基线与人工审阅清单](design/ui-screenshot-baseline.md) | **P0-4 产物**：17 张截图基线位置（`.tmp-review/ui-baseline/`，已 gitignore）、`save` / `compare` / `restore` 命令、重录纪律、17 张逐张人工审阅清单与 PR 描述模板。仓内无像素 diff 工具，`compare` 只比 sha256 / 字节 / 尺寸，视觉差异须人工审阅 |
| [FS-01 工作台 UI 重做施工计划（视觉 · 布局 · 解耦）](plan/ui-redesign-plan.md) | **已收口**（2026-12-06；基线 `main @ 4d43613` → P0～P4 与 P5 收口）。**6 期（P0～P5）**全量落地：P0 契约扩展与零依赖门禁 → P1 语义 Token 体系与排版基线（含 P1-0 视觉稿冻结、去装饰、中文化、独立焦点环、非 CSS 色板注入与 `error` 门禁）→ **P2 UI 层解耦**（`app/composition` 组合根外移、纯浏览器 CDP `ci:ui:harness`）→ P3 布局骨架（可拖拽持久化面板/示波坞、2D 近邻 3D 标签）→ P4 信息层级重排（7 PR：顶栏溢出菜单 / 调校意图分组与静态响应 / 右面板平衡结论与紧凑表 / 示波坞分层 220px / 异常底栏 / 全局 A/B / 引导层）→ P5 17 张截图基线重录与收口验收。**收口实测**：非 `tokens.css` 样式与组件裸色值 **`0`**（原 340 + 10）、跨层依赖违规 **`17 → 0`**、装饰性 kicker 命中 **`0`**、`createWorkbenchStore()` 顶层 key **`104 → 114`**；移动端断点冻结未改，不修改 `v5.4` 契约与 `golden/v0.8.0` 物理基线 |
| **[FS-01 工作台 UI 重做收口报告（P0–P5）](plan/ui-redesign-closure-report.md)** | **P5-5 收口总报告**（2026-12-06；`4d43613..8d0be9c` + P5-5 共 44 次提交）。完整汇总 Token 与样式尺度前后对比（含 §7 两项基线口径注记）、跨层依赖 `17 → 0` 清零、`WorkbenchStore` 顶层 key `104 → 114` 分期增量、全量串行 `npm run ci`（parity / wasm / r2 / r3 / r4 含 `ci:ui:harness` / r5）一次通过实测、17 张重录截图视觉终审（`16 PASS / 1 MINOR / 0 BLOCKER`）及 P5-4 清理与冻土区红线审计；正式取代期中交接 [`ui-redesign-handover.md`](plan/ui-redesign-handover.md) |

---

## 6. `v0.9.0` 桌面工作站重塑与多维分析交付（`M0`–`M6` 全量收口 ✓）

| 文档 | 状态与范围 |
| --- | --- |
| **[FS-01 下一代工作台重塑与功能强化设计方向（立项底稿）](plan/v2-workbench-and-sketch-direction.md)** | **`v0.9.0` 产品与设计总纲（2026-12-07，已落地 ✓）**。确立单一动态实验台三区工业布局、暖白底工程手稿示意卡体系、3D 双层受力拆解、四大边界自定义激励与双预设库、跨调校预设瞬算对比示波器及 PC 游戏级图形画质设置 |
| **[FS-01 `v0.9.0` 桌面实验台重塑与多维动力学分析施工计划](plan/v0.9.0-execution-plan.md)** | **`v0.9.0` 架构裁决与分阶段施工计划（`M0`～`M6` 全部交付 ✓；`M-Art` 独立异步支线保留）**。完整记录桌面工作站优先（`>= 1280×800`）、§1.3「正确性硬阻断 / 性能遥测化」治理策略、`72→84` 列尾部兼容扩展、11 子系统（17-OBB）与五大正交控制器拆解及全量验收闭环 |
| **[`v0.9.0` 产物体积与运行时帧耗时实测基线表](review/v0.9.0-performance-baseline.md)** | **`M6` 终验基线档案（2026-12-07）**。汇总 `v0.9.0` 全部产物体积（WASM / Web dist / 离线资产 / 子包 / Tauri `.deb`）、物理 `3,404,178` 项 0 分歧对拍与端到端运行遥测实测数据 |
