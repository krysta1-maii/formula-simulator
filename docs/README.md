# Formula Simulator 文档索引

本索引按**权威层级与时效**分类管理全仓文档。

- **当前已交付主页面基线（`0.8.0` · 2026 FIA F1 重塑、同轴扭杆悬架与 100 Hz 三维瞬态回放，含 P1–P3 完整基线）**：以根目录 [`README.md`](../README.md) 与 [`DESIGN.md`](../DESIGN.md)（特别是第 20–21 节）为当前 `0.8.0` 单文件交付唯一事实来源；P1–P3 阶段冻结契约与 `0.7.0` 基线验收记录见 [`施工契约 v4`](plan/contracts.v4.md)（继承 [v3](plan/contracts.v3.md) / [v2](plan/contracts.v2.md)）及 [`0.7.0 基线验收记录`](plan/acceptance.md)。
- **次世代 `v0.8.0` 架构重构主线（Rust/WASM + WebGPU + SolidJS + Tauri，并轨推进中；完成重构后仍维持 `v0.8.0`，不升 `v1.0.0`）**：以 **[`次世代技术路线重构与分阶段施工计划`](plan/rust-webgpu-refactor-plan.md)** 与 **[`下一代跨语言施工契约 v5`（现行 `v5.4`）](plan/contracts.v5-nextgen.md)** 为唯一权威契约来源；其中 `R0`、`R1`（含 `R1.1`）、`R2`（含 `R2.1`）、`R3`（含 `R3.1`）、`R4`（含 `R4.1` 整改收口）与 **`R5-0`（契约 `v5.4` 门禁与底座校准）** 已全部闭环（见 [`R1 阶段实测报告`](plan/r1-rust-wasm-stage-report.md)、[`R1.1 修复归档计划`](plan/r1.1-remediation-plan.md)、[`R2 资产管线阶段报告`](plan/r2-asset-pipeline-stage-report.md)、[`R3 阶段报告`](plan/r3-renderer-stage-report.md)、[`R3 审阅报告`](review/r3/r3-review-2026-12-01.md)、[`R3.1 整改计划`](plan/r3.1-remediation-plan.md)、[`R4 门禁预审备忘录`](review/r4/r4-gate-review-2026-12-01.md)、[`R4 工作台/示波器/热力图阶段报告`](plan/r4-workbench-stage-report.md)、[`R4 审阅报告（2026-12-02）`](review/r4/r4-review-2026-12-02.md)、[`R4.1 审阅整改与收口归档计划`](plan/r4.1-remediation-plan.md) 与 **[`R5 门禁可行性与契约校准预审备忘录（2026-12-02）`](review/r5/r5-gate-review-2026-12-02.md)**），当前推进 `R5-1`～`R5-3`（Tauri v2 桌面宿主、PWA 与 `v0.8.0` 切换收口）。原 P4 高阶物理选装规划见 [`FS-01 动态实验台演进与分阶段施工计划`](plan/f1-test-rig-plan.md)，将于本轮 `v0.8.0` 架构重构收口后在 `0.9.0+` 承接。
- **历史归档材料**：保留各历史基线（`0.2.0`、`0.3.0`、`0.4.0`）当时的审查、计划、契约与测试计数，只读归档，不作为 `0.5.0+` 施工契约。

---

## 1. 当前有效设计与交付基线（`0.8.0`）

| 文档 | 用途 |
| --- | --- |
| [根 README](../README.md) | 当前交付版本（`0.8.0`）运行方式、2026 FIA F1 3D 资产、同轴扭杆悬架、三层扭转可视化、`0.05×–2×` 播控与 100 Hz 三维瞬态回放、`#elasticCard` 遥测、验证命令与模型边界 |
| [DESIGN](../DESIGN.md) | 总体物理与软件架构基线（`v0.8.0`）：第 1–19 节初版基线、第 20 节刚体与同轴扭杆动力学实现、**第 21 节 `0.5.0+` 实验台架构裁决及 `P1–P3` / `0.8.0` 交付记录** |
| [施工契约 v4（P3 冻结）](plan/contracts.v4.md) | `0.7.0` 空气动力学、力矩桶 `aero`、直道/定弯稳态配平器、不可配平返回协议、CoP 三维矢量与三大高速复合实验契约 |
| [施工契约 v3（P2 冻结）](plan/contracts.v3.md) | `0.6.0` 轮胎配方、松弛长度摩擦椭圆、四轮驱动制动、双场地/跟随相机、六大机动脚本与呼吸摩擦圆契约 |
| [施工契约 v2（P1 冻结）](plan/contracts.v2.md) | `0.5.0` 五层参数 Schema、旧 API 兼容映射、七柱路面激励、触底限位与示波器数据结构契约 |
| [0.7.0 基线验收记录](plan/acceptance.md) | `0.7.0`（P3 阶段）单文件产物校验、P3-0～P3-3 交付核对、初版 11 条全量核对与全面审查加固基线记录（`0.8.0` 新增项详见根 README 与 `DESIGN.md` §21.5） |
| [0.7.0 代码审查报告（2026-11-24）](review/0.7.0/code-review-2026-11-24.md) | `0.7.0` 专项代码审查发现（F-01～F-19）及对应回归验证依据（已于 `13cae18` 闭环） |
| [悬挂重构说明（0.4.0 专题）](suspension-refactor.md) | 前推后拉内置卧式悬挂布置、单源硬点力链路与车体包络验证说明；测试计数与螺旋弹簧参数属 `0.4.0` 基线，现行 `0.8.0` 同轴扭杆悬架以 `README.md` 与 `DESIGN.md` §20.3/§21.5 为准 |

---

## 2. 次世代 `v0.8.0` 架构重构主线与后续演进施工入口

| 文档 | 状态与范围 |
| --- | --- |
| **[FS-01 次世代技术路线重构与分阶段施工计划](plan/rust-webgpu-refactor-plan.md)** | **当前主施工入口（`R0` / `R1` / `R1.1` / `R2` / `R2.1` / `R3` / `R3.1` / `R4` / `R4.1` / `R5-0` ✓，推进 `R5-1`～`R5-3`）**。定义方案 B（Rust/WASM 双目标物理核 + `.glb/.ktx2` 离线资产 + Three.js WebGPU/TSL + SolidJS + Tauri v2）的 `R0–R5` 分阶段路线与 `v5.4` 门禁基线 |
| **[下一代跨语言施工契约 v5](plan/contracts.v5-nextgen.md)** | **生效中（现行 `v5.4`，含 `v5.1` R1.1 标量扫掠/内存校准、`v5.2` R2-0 离线资产校准、`v5.3` R4-0 协议/回放/扫掠/门禁校准与 `v5.4` R5-0 桌面混合宿主/跨引擎容差/切换门禁校准）**。五层配置、实时帧二进制布局（144+30）、100 Hz 遥测采样布局（72 f64）、Worker 协议、回放/扫掠、离线资产与性能门禁的唯一跨语言契约 |
| [R1 Rust / WASM 阶段实测报告](plan/r1-rust-wasm-stage-report.md) | `R1` 与 `R1.1` 阶段交付边界、六组黄金对拍零分歧证明与 17 项严格验收命令实测记录 |
| [R1.1 修复与门禁收敛施工计划](plan/r1.1-remediation-plan.md) | `R1.1-0` 至 `R1.1-5` 整改账本、技术裁决与收口归档记录 |
| [R2 离线资产管线阶段报告](plan/r2-asset-pipeline-stage-report.md) | R2-1 / R2-2 实现边界、36 源子壳、18/32 贴花、25 纹理源、环境包、体积/显存/性能与双进程确定性实测记录 |
| [R2 离线资产管线审阅报告（2026-12-01）](review/r2/r2-review-2026-12-01.md) | `76bfdc0` / `b468722` 独立全面审阅与 Node 22/24 双环境复验结论（R2-F01～R2-F31：5 P0 / 11 P1 / 11 P2 / 4 P3，有条件阻塞及 R2.1 整改门禁） |
| [R3 WebGPU / TSL 渲染管线阶段报告](plan/r3-renderer-stage-report.md) | R3-1 ~ R3-4 次世代渲染引擎交付边界、无头 Chrome 156 CDP + 真实 WASM 验证与全仓回归实测记录 |
| [R3 WebGPU / TSL 渲染引擎审阅报告（2026-12-01）](review/r3/r3-review-2026-12-01.md) | `bc4bf44` 六路并行独立审阅与交叉复核结论（R3-F01～R3-F30：5 P0 / 15 P1 / 9 组 P2 / P3，有条件阻塞 `NO-GO for R4` 及 R3.1 整改清单） |
| **[R3.1 WebGPU / TSL 渲染引擎审阅整改施工计划](plan/r3.1-remediation-plan.md)** | **`R3.1-1` 至 `R3.1-6` 整改账本（100% 映射 `R3-F01`～`R3-F30`）、零门禁放宽裁决与放行 `R4` 收口判据** |
| [R4 门禁可行性与契约校准预审备忘录（2026-12-01）](review/r4/r4-gate-review-2026-12-01.md) | `R4-G01`～`R4-G08` 门禁可行性预审结论与 `R4-0`（契约 `v5.3`）校准依据（已正式合入 `contracts.v5-nextgen.md` `v5.3` 与主册 §4/§5） |
| [R4 SolidJS 工作台、GPU 示波器与双参数热力图阶段报告](plan/r4-workbench-stage-report.md) | `R4-0`～`R4-3` 与 `R4.1` 整改收口完整交付边界、`v5.3` 全量串行门禁终验数据、`DEFERRED_NO_HW_GPU` 声明与 `R5` 移交记录 |
| [R4 SolidJS 工作台、GPU 示波器与双参数热力图审阅报告（2026-12-02）](review/r4/r4-review-2026-12-02.md) | `29aef07` 六路并行独立审阅、交叉复核与 `Node v22.22.1` 全量复跑结论（`R4-F01`～`R4-F44`：5 P0 / 21 P1 / 19 项去重 P2 / P3，已于 `R4.1` 100% 闭环） |
| **[R4.1 审阅整改与收口归档计划](plan/r4.1-remediation-plan.md)** | **`R4.1-1` 至 `R4.1-4` 整改账本（100% 映射 `R4-F01`～`R4-F44`）、零门限放宽裁决、12 项全量串行门禁终验数据与放行 `R5` 判据** |
| **[R5 门禁可行性与契约校准预审备忘录（2026-12-02）](review/r5/r5-gate-review-2026-12-02.md)** | **`R5-G01`～`R5-G08` 门禁可行性与契约/代码自锁审查结论及 `R5-0`（契约 `v5.4`）校准依据（已正式合入 `contracts.v5-nextgen.md` `v5.4`、主册与协议/WASM 底座）** |
| [FS-01 动态实验台演进与分阶段施工计划](plan/f1-test-rig-plan.md) | `P1 (0.5.0 ✓) → P2 (0.6.0 ✓) → P3 (0.7.0 ✓) → 0.8.0 (✓)` 架构依据，及后续 `0.9.0+`（原 P4 高阶物理选装包）设计蓝图 |

---

## 3. 预览图片目录（`docs/*.png`）

- `01-overview.png` ～ `14-aero-highspeed-trim.png`（共 14 张）：全部由 `npm run docs:capture`（[`tools/capture-docs.mjs`](../tools/capture-docs.mjs)）基于当前 `v0.8.0` [`index.html`](../index.html) 自动生成，无裁剪与孤立脚本。

---

## 4. 历史归档材料（只读，非当前施工入口）

### 4.1 `0.4.0` 早期路线讨论归档

- [下一阶段演进意见与第三阶段详细规划建议](formula_simulator_next_stage_roadmap.md)：基于 `0.4.0` 的早期讨论草案；其中 P0 清债项已在 `0.4.1` 闭环，后续排期与参数架构已被 [实验台施工计划](plan/f1-test-rig-plan.md) 正式取代。

### 4.2 `0.3.0` 对抗评审归档

- [0.3.0 发现到 0.4.x 的状态映射](review/0.3.0/status-mapping.md)：阅读 `0.3.0` 原评审报告前请先核对本表，区分 `0.4.0` / `0.4.1` 已关闭项与仍有效的模型边界。
- 原始报告：[总报告](review/0.3.0/00-summary.md) · [01 物理](review/0.3.0/01-physics.md) · [02 视觉](review/0.3.0/02-visual.md) · [03 UI](review/0.3.0/03-ui.md) · [04 运行时](review/0.3.0/04-runtime.md) · [05 功能与文档](review/0.3.0/05-features-docs.md) · [06 机构与车体包络](review/0.3.0/06-body-mechanism-fit.md)（配图位于 `review/0.3.0/evidence/`）。

### 4.3 `0.2.0 → 0.3.0` B0–B6 缺陷修复与验收归档

| 类别 | 归档文件 |
| --- | --- |
| 0.2.0 审查与失败基线 | [代码审查 A](code-review.md) · [代码审查 B](code-review-k3.1-pro.md) · [B0 审计基线](audit-baseline-0.2.0.md) |
| B0–B6 修复主册与契约 | [0.2.0 修复施工计划](施工计划.md) · [施工契约 v1](plan/contracts.v1.md) · [B6 交接快照](plan/handoff.md) |
| B0–B6 施工分册 | [01 物理状态](plan/parts/01-physics-state.md) · [02 接触与力](plan/parts/02-contact-force.md) · [03 运行时](plan/parts/03-runtime.md) · [04 UI 与工具链](plan/parts/04-ui-tooling.md) · [05 回归](plan/parts/05-regression.md) · [06 计划复核](plan/parts/06-review.md) |
| B1–B6 勘察与 0.3.0 M6 证据 | [0.3.0 验收归档](plan/acceptance-0.3.0.md) · [b1 勘察](plan/notes/b1-recon.md) · [b2 勘察](plan/notes/b2-recon.md) · [b3 勘察](plan/notes/b3-recon.md) · [b4 勘察](plan/notes/b4-recon.md) · [b5 勘察](plan/notes/b5-recon.md) · [b6 勘察](plan/notes/b6-recon.md) · [浏览器复跑](plan/notes/b6-verification.md) · [UI 稳定性](plan/notes/b6-ui-stability.md) · [独立最终复核](plan/notes/b6-final-review.md) |
