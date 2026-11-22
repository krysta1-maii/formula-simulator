# Formula Simulator 文档索引

本索引按**权威层级与时效**分类管理全仓文档。

- **当前已交付代码状态（`0.4.1`）**：以根目录 [`README.md`](../README.md)、[`DESIGN.md`](../DESIGN.md) 第 1–20 节及 [`0.4.1 验收记录`](plan/acceptance.md) 为唯一事实来源。
- **下一阶段演进架构与施工入口（`0.5.0+`）**：以 [`DESIGN.md`](../DESIGN.md) 第 21 节和 **[`FS-01 动态实验台演进与分阶段施工计划`](plan/f1-test-rig-plan.md)** 为唯一有效依据。
- **历史归档材料**：保留各历史基线（`0.2.0`、`0.3.0`、`0.4.0`）当时的审查、计划、契约与测试计数，只读归档，不作为 `0.5.0+` 施工契约。

---

## 1. 当前有效设计与交付基线（`0.4.1`）

| 文档 | 用途 |
| --- | --- |
| [根 README](../README.md) | 当前交付版本（`0.4.1`）运行方式、功能操作、验证命令、已知限制与后续路线概览 |
| [DESIGN](../DESIGN.md) | 总体物理与软件架构基线：第 1–19 节初版基线、第 20 节阶段二实现记录、**第 21 节 `0.5.0+` 实验台演进架构裁决** |
| [0.4.1 当前验收记录](plan/acceptance.md) | `0.4.1` 单文件产物校验、缺陷关闭映射、实测性能数据与当前验证边界 |
| [悬挂重构说明（0.4.0 专题）](suspension-refactor.md) | 前推后拉内置卧式悬挂布置、单源硬点力链路与车体包络验证说明；测试计数属 `0.4.0` 基线，以最新验收为准 |

---

## 2. 下一阶段唯一施工入口（`0.5.0+` 准入主计划）

| 文档 | 状态与范围 |
| --- | --- |
| **[FS-01 动态实验台演进与分阶段施工计划](plan/f1-test-rig-plan.md)** | **生效中（`0.5.0+` 施工主册）**。定义 F1 动态实验台定位、`{ spec, setup, condition, input, view }` 五层参数体系、工作点配平（Trim）与自由积分边界、四层非动画遥测输出，以及 `P1 (0.5.0) → P2 (0.6.0) → P3 (0.7.0) → P4 (0.8.0+)` 批次拆解与验收门禁 |

> 后续各阶段开工前冻结的新契约（`plan/contracts.v2.md` 等）统一挂载于本区，与 `0.3.0` 时期的历史契约隔离。

---

## 3. 预览图片目录（`docs/*.png`）

- `01-overview.png` ～ `10-selftests.png`：由 `npm run docs:capture`（[`tools/capture-docs.mjs`](../tools/capture-docs.mjs)）基于当前 `index.html` 自动生成。
- `11-suspension-normal.png`、`12-suspension-xray.png`：0.4.0 悬挂重构专题对比图（生成逻辑位于 [`tools/test-suspension-packaging.mjs`](../tools/test-suspension-packaging.mjs)，计划于 `P1-4` 统一收口进 `capture-docs.mjs`）。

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
