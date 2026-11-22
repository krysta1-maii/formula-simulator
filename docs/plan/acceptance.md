# FS-01 0.5.0（P1 阶段）收口验收记录

| 项目 | 内容 |
| --- | --- |
| 报告状态 | **通过（P1 全部 5 个子批次 P1-0～P1-4 完成）**；作为 `0.6.0`（P2 轮胎制动）开工基线 |
| 交付版本 | `0.5.0`（`package.json`、`APP_VERSION`、模板页脚、`_harness.mjs` 一致） |
| 契约依据 | [施工契约 v2](contracts.v2.md)、[实验台分阶段施工计划](f1-test-rig-plan.md)、[`DESIGN.md`](../../DESIGN.md) 第 21 节 |
| 单文件产物 | [index.html](../../index.html)，`1,199,253 B` |
| 产物 SHA-256 | `f6180988314b6bab74b7f8a8dede2523a3ea04e9b0579373f232600c236be5d2` |
| 验证环境 | Node v22.22.1；Google Chrome；linux/x64 |
| 验收日期 | 2026-11-23 |
| 历史记录 | [0.3.0 M6 验收归档](acceptance-0.3.0.md)；[文档总索引](../README.md) |

---

## 1. P1 批次完成核对

| 批次 | 施工内容 | 主要交付文件 | 门禁验收结果 |
| --- | --- | --- | --- |
| **P1-0** | 冻结 `contracts.v2.md`（五层 Schema、旧 API 兼容表、路面位移签名、触底限位公式与示波器数据结构） | `docs/plan/contracts.v2.md` | 契约独立提交冻结，字段、单位与所有权无歧义 |
| **P1-1** | `03-suspension.js` 热路径标量缓冲池零分配重构；五层状态拆分（`spec/setup/condition/input/view`）、`FS` 模块注册表与旧 `getState/setState` 兼容层 | `00-core.js`、`03-suspension.js`、`30-ui.js`、`40-app.js` | `0.4.1` 全量 CI 零退化；单子步 `p95` 从 `0.0238 ms` 降至 **`0.0136 ms`**（远优于 `≤ 0.04 ms` 门禁）；修改 `view` 或 `input.steerDeg` 不递增 `setupRevision` 且不写入 `setup.v2` |
| **P1-2** | 静态车高 `rideHeightF/R`、C¹ 渐进非负触底限位 `bumpStopGapF/R`、七柱台四角路面激励发生器 `02-excitation.js` 与 3D 液压垫块 | `02-excitation.js`、`03-suspension.js`、`05-body-dynamics.js`、`10-scene.js`、`22-car-dynamics.js`、`tools/test-seven-post.mjs` | `test-seven-post.mjs` **18/18 PASS**：同相扫频共振峰随阻尼单调下降（`39.76 > 18.38 > 12.67 mm`）且 `|ARB| = 0 N`；反相激发 ARB（`1233 N`）；路肩冲击前后延迟精确 `120.0 ms = L/v`；触底限位非负且能量耗散至 `9.45e-11 J`；确定性 `maxDiff = 0`；500 组随机包线 `0` 失败 |
| **P1-3** | 原生 Canvas `100 Hz` 示波器、A/B 基准虚实叠图与悬停差值、`CPLV`/触底/悬空成绩单、静态调校特征卡（含 `±30 mm` 运动比曲线）、五层双面板重排与单行可展开健康栏 | `32-oscilloscope.js`、`30-ui.js`、`index.template.html`、`styles.css`、`tools/test-ui-browser.mjs` | 无头 Chrome `test-ui-browser.mjs` **71/71 PASS**：包含工况触发、Pin A / Compare B `CPLV` 差值展示、四通道切换、健康栏正常收拢与触底越界自动展开、1280/844/667/390/320 全视口无溢出 |
| **P1-4** | 页面内置动态自检扩至 12 项（总 26 项）、`docs/11-*.png` 与 `12-*.png` 纳入 `capture-docs.mjs`、`0.5.0` 版本与文档收口 | `README.md`、`DESIGN.md`、`docs/README.md`、`tools/capture-docs.mjs`、`index.html` | `npm run ci` 全绿、`npm run bench` 全绿、12 张预览图自动生成并通过视觉复查 |

---

## 2. 全量验证结果（0.5.0）

统一验证命令：

```bash
npm run build
npm run ci
npm run bench
npm run docs:capture
```

| 验证项 | 结果 |
| --- | --- |
| `build:check --strict` | **PASS**（`1,199,253 B`，SHA-256 严格一致） |
| 静力核心 `test-core` | **51/51 PASS**（含版本 `0.5.0` 与 3000 组随机包线） |
| 动力学核心 `test-dynamics` | **121/121 PASS** |
| 物理不变量 `test-physics-invariants` | **34/34 PASS** |
| 七柱台与触底限位 `test-seven-post` | **18/18 PASS**（含 500 组随机七柱/车高/限位组合） |
| 运行时与资源 `test-runtime` | **78/78 PASS**（含 12 项动态自检与分片保序） |
| dev-server 边界 `test-dev-server` | **20/20 PASS** |
| 构建与故障注入负例 `test-build` | **31/31 PASS** |
| 动态交互浏览器 `test-dynamics-browser` | **PASS**（含页面内置 12 项动态自检全通过） |
| 悬挂包络 `test-suspension-packaging` | **PASS**（各工况内部采样 `0` 越界） |
| 相机交互 `test-camera` | **PASS** |
| UI、可访问性与 P1 示波器 `test-ui-browser` | **71/71 PASS** |
| 完整审计 `npm run audit` | **51/51 PASS** |
| 审计基线 `npm run audit:baseline` | **PASS / match**（历史 0.2.0 基线保持只读一致） |
| 预览截图 `npm run docs:capture` | **12 / 12 张自动生成**（`01-overview.png` ～ `12-suspension-xray.png`） |

性能基准复测（`npm run bench`，Node v22.22.1，samples=200）总体 **PASS**：

| 指标 | mean / median / p95（ms） | 预算 | 较 0.4.1 变化 |
| --- | --- | --- | --- |
| 单子步 `simStep` | `0.0068 / 0.0059 / 0.0136` | `p95 ≤ 0.04`（脚本门禁 `0.05`） | 提速约 **2.8×** |
| 每子步 `suspEval` | `4.000 / 4.000 / 4.000` | `≤ 30` | 持平 |
| 热稳定 `simBuildModel` | `0.0119 / 0.0099 / 0.0244` | `≤ 0.05` | 提速约 **2.0×** |
| `computeStatic` | `0.0567 / 0.0443 / 0.1298` | `≤ 8` | 提速约 **1.7×** |
| `simCreate`（settle 1.5 s） | `4.7141 / 4.5648 / 5.3519` | `≤ 60` | 提速约 **2.8×** |
| 静态自检缓存命中 | `0` 次重跑（miss `1.10 ms`） | `0` 次重跑 | 提速约 **3.6×** |
| 动态自检（按需 12 项） | `90.46 ms` | 不进入帧循环 | 增至 12 项仍提速 **2.7×** |

---

## 3. 模型边界声明（P1 生效）

1. **未建模物理项**：轮胎侧偏/纵滑与载荷敏感性（P2）、四轮自转与驱动/制动分配（P2）、空气动力学下压力与高速配平（P3）、限滑差速器/海豚跳气动图谱/非簧载高频轮跳质量与叉臂抗俯冲分流（P4）。
2. **向后兼容**：`0.4.1` 全部既有公开 API、检查表 10 行 ID 顺序及审计基线保持零退化。
3. **签署**：**`0.5.0`（P1 阶段）收口验收通过**，可作为 P2（`0.6.0` 轮胎制动与平面极限机动）开工基线。
