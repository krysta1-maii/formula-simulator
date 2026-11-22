# FS-01 0.6.0（P2 阶段）收口验收记录

| 项目 | 内容 |
| --- | --- |
| 报告状态 | **通过（P2 全部 5 个子批次 P2-0～P2-4 完成）**；作为 `0.7.0`（P3 气动与稳态配平）开工基线 |
| 交付版本 | `0.6.0`（`package.json`、`APP_VERSION`、模板页脚、`_harness.mjs` 一致） |
| 契约依据 | [施工契约 v3](contracts.v3.md)（继承 [v2](contracts.v2.md)）、[实验台分阶段施工计划](f1-test-rig-plan.md)、[`DESIGN.md`](../../DESIGN.md) 第 21 节 |
| 单文件产物 | [index.html](../../index.html)，`1,285,302 B` |
| 产物 SHA-256 | `52e2ceb31df7cae2fe91c3d80befcd38fa8a368cb4fce9c423017ea943a64acc` |
| 验证环境 | Node v22.22.1；Google Chrome；linux/x64 |
| 验收日期 | 2026-11-23 |
| 历史记录 | [0.3.0 M6 验收归档](acceptance-0.3.0.md)；[文档总索引](../README.md) |

---

## 1. P2 批次完成核对

| 批次 | 施工内容 | 主要交付文件 | 门禁验收结果 |
| --- | --- | --- | --- |
| **P2-0** | 冻结 `contracts.v3.md`（轮胎配方与松弛长度摩擦椭圆、四轮驱动制动分配、双场地与相机枚举、六大机动脚本、呼吸摩擦圆与轮速示波通道） | `docs/plan/contracts.v3.md` | 独立提交 `05ecbc5` 冻结，字段、单位、坐标符号与所有权无歧义 |
| **P2-1** | 实现纯物理载荷敏感摩擦椭圆轮胎 `04-tire.js`、四轮驱动制动与防倒转 `06-driveline.js`、五层 Schema 增量及独立单元测试 | `00-core.js`、`04-tire.js`、`06-driveline.js`、`tools/test-tire-driveline.mjs` | `test-tire-driveline.mjs` **13/13 PASS**：500 组随机状态严格满足 $\sqrt{F_x^2+F_y^2} \le \mu(N_i)N_i$（`violations=0`）；载荷转移削减单轴峰值总抓地（`5600 → 5571 → 5394 N`）；配方分级 `C5 > C3 > C1 > Inter`；60 m/s 重刹抱死至 0 零轮速/车速反转；无驱动机械能严格单调耗散（`maxIncrease = 0 J`） |
| **P2-2** | 接入 `05-body-dynamics.js` 整车轮胎/自转闭环、`HOLD` 驻车无缝衔接与 `02-excitation.js` 六大标准机动脚本 | `02-excitation.js`、`05-body-dynamics.js`、`tools/test-dynamics.mjs` | `test-dynamics.mjs` **127/127 PASS**：全部既有静力/坡面驻车测试零退化；直线起步后蹲（`+pitch`、后轴荷增）；重刹点头与 `brakeBias` 切换前/后轴先抱死（`66% → FL`、`48% → RL`）并零倒转刹停回 `HOLD`；前硬防倾杆推头（`Δα = +1.56°`）对比后硬防倾杆甩尾（`Δα = -8.83°`）；出弯全油门触发后轮 `SPIN` 与动力甩尾横摆跃升（`38.4 → 130.0 °/s`）；`60/144 Hz` 带刹入弯逐位一致 |
| **P2-3** | 开阔无限平铺试验场、跟随/追尾相机、3D 轮胎切向力矢量、车轮与后半轴同步自转、胎壁配方色带、2×2 呼吸式摩擦圆、五通道示波器与六大机动按钮 UI | `10-scene.js`、`22-car-dynamics.js`、`30-ui.js`、`32-oscilloscope.js`、`40-app.js`、`index.template.html`、`styles.css`、`tools/test-ui-browser.mjs` | 无头 Chrome `test-ui-browser.mjs` **77/77 PASS**（含 6 项 P2 机动/摩擦圆/轮速/视角测试）；车轮 `spinner.rotation.z = -wheelAngle` 与前滚一致；悬挂包络 `0` 越界保持；踏板输入不污染 `setup.v2` 存档 |
| **P2-4** | 页面动态自检扩至 14 项（总 28 项）、`bench.mjs` 新增轮胎/自转单子步门禁（`≤ 0.06 ms`）、`capture-docs.mjs` 新增第 13 张试验场重刹预览图、`0.6.0` 文档与验收收口 | `README.md`、`DESIGN.md`、`docs/README.md`、`docs/plan/acceptance.md`、`tools/bench.mjs`、`tools/capture-docs.mjs`、`index.html` | `npm run ci` 全绿、`npm run bench` 全绿（轮胎/自转单子步 **`p95 = 0.0281 ms`**）、13 张预览图自动生成并通过视觉复查 |

---

## 2. 全量验证结果（0.6.0）

统一验证命令：

```bash
npm run build
npm run docs:capture
npm run ci
npm run bench
```

| 验证项 | 结果 |
| --- | --- |
| `build:check --strict` | **PASS**（`1,285,302 B`，SHA-256 严格一致） |
| 静力核心 `test-core` | **51/51 PASS**（含版本 `0.6.0` 与 3000 组随机包线） |
| 动力学核心与整车闭环 `test-dynamics` | **127/127 PASS** |
| 物理不变量 `test-physics-invariants` | **34/34 PASS** |
| 七柱台与触底限位 `test-seven-post` | **18/18 PASS**（含 500 组随机组合） |
| 轮胎与驱动制动 `test-tire-driveline` | **13/13 PASS**（含 500 组随机摩擦椭圆包线） |
| 运行时与资源 `test-runtime` | **78/78 PASS**（含 14 项动态自检与分片保序） |
| dev-server 边界 `test-dev-server` | **20/20 PASS** |
| 构建与故障注入负例 `test-build` | **31/31 PASS** |
| 动态交互浏览器 `test-dynamics-browser` | **PASS**（含页面内置 28 项自检全通过） |
| 悬挂包络 `test-suspension-packaging` | **PASS**（各工况内部采样 `0` 越界） |
| 相机交互 `test-camera` | **PASS** |
| UI、可访问性与 P1/P2 交互 `test-ui-browser` | **77/77 PASS** |
| 完整审计 `npm run audit` | **51/51 PASS** |
| 审计基线 `npm run audit:baseline` | **PASS / match**（历史 `0.2.0` 基线保持只读一致） |
| 预览截图 `npm run docs:capture` | **13 / 13 张自动生成**（`01-overview.png` ～ `13-proving-ground-braking.png`） |

性能基准复测（`npm run bench`，Node v22.22.1，samples=200）总体 **PASS**：

| 指标 | mean / median / p95（ms） | 预算 | 结果 |
| --- | --- | --- | --- |
| 单子步（七柱台架） | `0.0077 / 0.0066 / 0.0175` | `median ≤ 0.05` | **PASS** |
| 单子步（轮胎/自转/转向） | `0.0202 / 0.0281 / 0.0281` | `p95 ≤ 0.06`（P2 门禁） | **PASS（余量 > 2×）** |
| 每子步 `suspEval` | `4.000 / 4.000 / 4.000` | `≤ 30` | **PASS** |
| 热稳定 `simBuildModel` | `0.0130 / 0.0111 / 0.0234` | `≤ 0.05` | **PASS** |
| `computeStatic` | `0.0548 / 0.0440 / 0.1094` | `≤ 8` | **PASS** |
| `simCreate`（settle 1.5 s） | `5.6522 / 5.3704 / 7.5788` | `≤ 60` | **PASS** |
| 静态自检缓存命中 | `0` 次重跑（miss `1.24 ms`） | `0` 次重跑 | **PASS** |
| 动态自检（按需 14 项） | `128.42 ms` | 不进入帧循环 | **PASS** |

---

## 3. 模型边界声明（P2 生效）

1. **未建模物理项**：空气动力学下压力、空气阻力、压力中心 CoP 与高速/稳态定弯完整配平（P3 `0.7.0`）；限滑差速器 LSD、车高敏感地面效应气动图谱（海豚跳）、非簧载高频轮跳质量、轮胎回正力矩与叉臂几何抗俯冲/抗后蹲分流（P4）。
2. **向后兼容**：`0.5.0` 与 `0.4.1` 全部既有公开 API、检查表 10 行 ID 顺序及只读 `0.2.0` 审计基线保持零退化。
3. **签署**：**`0.6.0`（P2 阶段）收口验收通过**，可作为 P3（`0.7.0` 空气动力学与完整稳态配平）开工基线。
