# FS-01 工程待办与演进追踪

本文件承接早期原型设计愿景，并纳入 [`tools/verify-docs-and-versions.mjs`](../tools/verify-docs-and-versions.mjs)（`npm run ci:docs`）受控文档守卫。

## 已完成核心里程碑（`v0.11` – `v0.12`）

- [x] **物理内核耦合与三维悬挂硬点真值**：完成 `6 + 4 = 10` 自由度耦合动力学、四组合推/拉杆模板与 `L1 / L2 / L3` 三层校准基线（详见 [`docs/plan/physics-truth-and-coupling-design.md`](plan/physics-truth-and-coupling-design.md)）。
- [x] **UI 状态控制与真值对齐**：实现按钮激活态与底层状态机目标真值严格对齐（详见 [`docs/plan/camera-playback-and-ui-alignment-design.md`](plan/camera-playback-and-ui-alignment-design.md)）。
- [x] **三大正交状态机**：落地物理状态机（`physics-machine.ts`）、镜头状态机（`camera.ts`）与播放控制状态机（`playback` + `WorkstationSourceMode` 唯一总档位锁）。
- [x] **工程手稿风格插图与离线烘焙链路**：落地受控手稿视窗与离线烘焙工具 [`tools/bake-sketch-plates/bake.mjs`](../tools/bake-sketch-plates/bake.mjs)。

## 当前迭代追踪

- `v0.12.1` 代码审阅缺陷闭环、组合根解耦与发版施工清单统一维护于 [`docs/plan/v0.12.1-remediation-plan.md`](plan/v0.12.1-remediation-plan.md)。
- 外部发版基础设施项（商业 OS 代码签名证书与远程自动更新分发服务，`HOST-02`）登记于 [`docs/ci.md`](ci.md)。
