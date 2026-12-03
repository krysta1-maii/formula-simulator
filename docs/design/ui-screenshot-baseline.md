# UI 重做截图基线与人工审阅清单（P0-4）

| 项目 | 内容 |
| --- | --- |
| **适用范围** | `docs/assets/*.png`（17 张，由 `npm run docs:capture` 产出） |
| **基线存放** | `.tmp-review/ui-baseline/`（**已被 `.gitignore` 忽略**，不污染 Git 历史） |
| **基线清单** | `.tmp-review/ui-baseline/manifest.json`（每张：字节数 / sha256 / 宽高） |
| **工具** | `tools/ui-screenshot-baseline.mjs`（零依赖，无新增 devDependency） |
| **上游计划** | [`docs/plan/ui-redesign-plan.md`](../plan/ui-redesign-plan.md) §4.2 P0-4、§5.4、§9.1 P5-1 |

---

## 1. 为什么需要这条流程

- 仓内**没有像素 diff 工具**（未引入 `pixelmatch` / `pngjs` / `sharp`，本计划也不新增依赖）；
- 17 张截图此前由 `npm run docs:capture` 产出后**纯人工审阅**，没有可复跑的"改前 / 改后"对照载体；
- P1～P4 每一步都会改动视觉，若不先固定基线与重录流程，后续每个 PR 都会陷入"脚本改错了 vs UI 改坏了"无法区分的状态。

因此 P0 先把**基线快照 + 比对命令 + 人工审阅清单**固化下来；像素级差异仍由人看，脚本只负责"哪些文件变了、尺寸/字节是否变化"。

---

## 2. 命令

```bash
# 1) 固化当前 docs/assets 为基线（P0 开工时执行一次）
node tools/ui-screenshot-baseline.mjs save

# 2) 重录后比对（有差异时退出码 1；仅需清单时加 --allow-diff）
node tools/ui-screenshot-baseline.mjs compare
node tools/ui-screenshot-baseline.mjs compare --allow-diff

# 3) 从任意 git ref 重建基线（例如计划基线 main @ 4d43613）
node tools/ui-screenshot-baseline.mjs restore 4d43613

# 4) 查看基线清单
node tools/ui-screenshot-baseline.mjs list
```

> `restore` 等价于对每张执行 `git show <ref>:docs/assets/<name>`，因此**基线随时可重建，不依赖工作树是否干净**。

---

## 3. 重录流程（每个改视觉的 PR）

```bash
pnpm -r typecheck && pnpm -r test && pnpm -r build      # 单元门禁
npm run ci:r4:workbench && npm run ci:r4:oscilloscope && npm run ci:r4:sweep
npm run ci:r5:pwa && npm run ci:r5:desktop             # 5 个 CDP 门禁
npm run docs:capture                                    # 重录 17 张 → docs/assets
node tools/ui-screenshot-baseline.mjs compare           # 列出变更文件与尺寸/字节变化
# → 按 §4 清单逐张人工审阅，把结论写进 PR 描述（§5 模板）
```

**纪律**：

1. **先 `save` 再改代码**：任何改视觉的 PR 开工前，工作树必须已有基线（`compare` 报 0 差异）。
2. **重录与代码改动分开提交**：`docs/assets/*.png` 的重录单独成一个 commit，不与逻辑/样式改动混在一起（沿用"五不混提交"）。
3. **只重录、不手改**：截图只能由 `npm run docs:capture` 产出，禁止手工裁剪或替换。
4. **P5-1 统一重录**：P1～P4 期间按 PR 重录；P5 收口时再全量重录一次并更新 `README.md` / `docs/README.md` 引用。

---

## 4. 人工审阅清单（17 张）

**通用要点（每张都要过一遍）**

- [ ] 3D 视口仍是视觉主角，面板 / 示波坞 / 底栏未遮挡视口中心；
- [ ] 颜色只承担语义：橙 = 当前操作 / 主按钮，青 = 实时读数，黄 / 红仅异常态，焦点环为独立第三种表现（不是青）；
- [ ] 字号 5 档（最小 11px）、圆角 3 档、阴影 2 档、按钮高度 2 档（28px 常规 / 24px 紧凑），同屏无第二套尺度；
- [ ] 标签小字无衬线、数值等宽 + `tabular-nums`，层级靠字重与对齐而非颜色与阴影；
- [ ] 无装饰残留：`brand-kicker` / `panel-kicker` / `TELEMETRY · 60 HZ FINE-GRAINED` / `02 · AERO & TIRE` / `KINEMATICS` / 阶段编号 kicker / 无信息徽标均已删除；
- [ ] 文案以中文为主，术语白名单保持英文（`ARB` / `CoP` / `F` `R` / `WebGPU` / `SAB` / `WASM` / `GLB` / `KTX2` / `JSON` / `CSV` / `Parquet` / `FPS` / `Hz`）；
- [ ] 契约区域未缺失：右面板 13 个 parity 数值、四轮载荷、运动学曲线（**默认展开**）、示波坞波形与摩擦圆、底栏 `#healthBar` 系列 id 仍在；
- [ ] 数值格式未变：13 个 parity id 的 `textContent` 首个数字仍是该物理量（delta 必须在兄弟元素）。

**逐张要点**

| 文件 | 场景 | 本计划重点审阅项 |
| --- | --- | --- |
| `01-overview.png` | 默认总览 | 顶栏 / 左面板 / 右面板 / 底栏整体层级；装饰文案与徽标清理 |
| `02-tilt.png` | 倾斜台 | 面板折叠态与视口占比；焦点环颜色 |
| `03-xray.png` | X-Ray 扭杆剖视 | 3D 标签细线引出与极小字；`showLabels` 默认关闭 |
| `04-export.png` | 工程海报导出 | **P1-7 色板对齐**：海报底色 / 曲线色与新 token 一致 |
| `05-mobile.png` | 移动端竖屏 390×844 | **断点冻结**：骨架与工具栏裁断行为不变（范围外，仅确认未回归） |
| `06-steering.png` | 转向机构剖视 | 剖视标签与面板叠放层级 |
| `07-arb-front.png` | 前 ARB 剖视 | 同上；A/B 对比控件样式 |
| `08-arb-rear.png` | 后 ARB 剖视 | 同上 |
| `09-dynamics.png` | 七柱路肩 + 示波器 A/B | 示波坞控件分层、Pin A / Clear A / 对比按钮高度（紧凑 24px） |
| `10-selftests.png` | 30 项自检弹窗 | `SelfTestModal` kicker 删除；状态色仅异常态出现 |
| `11-suspension-normal.png` | 侧视常态 | 面板浮层与视口关系 |
| `12-suspension-xray.png` | 侧视剖视 | 剖视开关与标签 |
| `13-proving-ground-braking.png` | 试验场带刹入弯 | 遥测读数（青）与状态色区分 |
| `14-aero-highspeed-trim.png` | 240 km/h 高速定弯配平 | 数值对齐与 `tabular-nums` 稳定跳动 |
| `15-nextgen-workbench.png` | 次世代工作台全景 | **主审阅图**：40+ 控件同屏时主操作可一眼定位 |
| `16-nextgen-oscilloscope.png` | 60 s GPU 示波坞定格 | 示波坞 220px 布局、波形 / 摩擦圆色板与 token 对齐 |
| `17-nextgen-sweep.png` | 双参数调校热力图 | `SweepModal` 阶段编号 kicker 删除；`carpet-colorbar-gradient` 保持**垂直**渐变 |

---

## 5. PR 描述模板（复制到 PR 正文）

```markdown
### 截图基线

- [ ] 开工前已 `node tools/ui-screenshot-baseline.mjs save`（或 `restore <ref>`），`compare` 报 0 差异
- [ ] `npm run docs:capture` 已重录；`node tools/ui-screenshot-baseline.mjs compare` 输出已粘贴在下方
- [ ] 17 张已按 `docs/design/ui-screenshot-baseline.md` §4 逐张人工审阅
- [ ] 审阅结论：<写明哪几张有预期内变化、哪几张必须零变化>

```text
<粘贴 compare 输出>
```
```

---

## 6. 已知限制

- **无像素 diff**：`compare` 只能发现"文件变了 / 尺寸变了 / 字节变了"，无法判断视觉是否**符合预期**；像素级判断必须人工看图。
- **基线不入 Git**：`.tmp-review/` 被忽略，因此基线只存在于本机；换机器或清空工作树后用 `restore <ref>` 重建。
- **截图依赖生产构建**：`docs:capture` 基于 `apps/web/dist`，未构建时无法重录。
