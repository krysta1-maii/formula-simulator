# FS-01 0.7.0（P3 阶段）收口验收记录

| 项目 | 内容 |
| --- | --- |
| 报告状态 | **通过（P3 全部 4 个子批次 P3-0～P3-3 完成）**；完成 `DESIGN.md` 第 17 节全部 11 条初版验收闭环，作为 P4（`0.8.0+`）进阶专项基线 |
| 交付版本 | `0.7.0`（`package.json`、`APP_VERSION`、模板页脚、`_harness.mjs` 一致） |
| 契约依据 | [施工契约 v4](contracts.v4.md)（继承 [v3](contracts.v3.md) / [v2](contracts.v2.md)）、[实验台分阶段施工计划](f1-test-rig-plan.md)、[`DESIGN.md`](../../DESIGN.md) 第 11、17、21 节 |
| 单文件产物 | [index.html](../../index.html)（由 `npm run build` 生成，通过 `npm run build:check` 严格校验 `src/js/18-car-asset.js` 与 `index.html` SHA-256 一致性；P3-3 基线为 `1,352,352 B`，`f84bc3a` 合入离线高精曲面资产后约 `1.5 MiB`） |
| 验证环境 | Node v22.22.1；Google Chrome；linux/x64 |
| 验收日期 | 2026-11-23（P3-3 基线）；2026-11-27（高精视觉/交互升级与全面审查 Wave 1–3 增量加固） |
| 历史记录 | [0.3.0 M6 验收归档](acceptance-0.3.0.md)；[文档总索引](../README.md) |

---

## 1. P3 批次完成核对

| 批次 | 施工内容 | 主要交付文件 | 门禁验收结果 |
| --- | --- | --- | --- |
| **P3-0** | 冻结 `contracts.v4.md`（气动桶 `momentParts.aero`、`spec`/`setup`/`condition`/`view` 增量字段、`07-aero.js` 与 `08-trim.js` 接口、不可配平返回协议与三大高速复合实验） | `docs/plan/contracts.v4.md` | 独立提交 `bf55110` 冻结，字段、单位、坐标符号与所有权无歧义 |
| **P3-1** | 实现纯物理空气动力学模块 `07-aero.js`、直道/定弯全非线性稳态配平器 `08-trim.js`、整车 `simApplyForceAt(..., 'aero')` 接入与四大高速复合脚本 | `00-core.js`、`02-excitation.js`、`05-body-dynamics.js`、`06-driveline.js`、`07-aero.js`、`08-trim.js`、`40-app.js`、`tools/test-aero-trim.mjs` | 独立提交 `261d969`：`test-aero-trim.mjs` **20/20 PASS**（$v=0$ 下压力严格为 0；$D \propto v^2$ 精确比值 `4.000000 / 9.000000`；`aeroBalance` 仅改变 CoP 与俯仰力矩；`300 km/h` 巡航 `1.0 s` 漂移 `5.39e-9`；`220 km/h · 2.0 G` 定弯 `1.0 s` 漂移 `9.26e-5`；超包线准确判别前/后先饱和轴；500 组随机包线 `0` 失败） |
| **P3-2** | 静态调校特征卡点亮第三根标尺 `气动平衡`、3D 压力中心 CoP 标记与向下下压力矢量、前后翼襟翼仰角联动、暂停态车速/侧向 G 实时配平预览、四大高速复合实验按钮与浏览器回归 | `10-scene.js`、`20-car.js`、`22-car-dynamics.js`、`30-ui.js`、`index.template.html`、`styles.css`、`tools/test-ui-browser.mjs` | 独立提交 `45019cb`：无头 Chrome `test-ui-browser.mjs` **82/82 PASS**（含 5 项 P3 气动/CoP/暂停预览/重刹抱死/路肩触底检查；`xCoP -0.355 → 0.000 m`；暂停态 `0→300 km/h` 实时下沉 `-19.5 mm`；`300→80` 尾段抱死 `FL @ 197.7 km/h`；`290 km/h` 吃路肩触发触底告警） |
| **P3-3** | 新增 `DESIGN.md` 第 17 节初版 11 条 1:1 自动化验收套件 `test-v1-acceptance.mjs`、页面动态自检扩至 16 项（总 30 项）、`bench.mjs` 新增全链路气动/定弯单子步门禁（`≤ 0.08 ms`）、`capture-docs.mjs` 新增第 14 张高速定弯配平预览图、`0.7.0` 全仓文档与验收收口 | `README.md`、`DESIGN.md`、`docs/README.md`、`docs/plan/acceptance.md`、`tools/test-v1-acceptance.mjs`、`tools/bench.mjs`、`tools/capture-docs.mjs`、`index.html` | `npm run ci` 全绿、`npm run bench` 全绿（全链路气动/定弯单子步 **`p95 = 0.0226 ms`**）、14 张预览图自动生成并通过视觉复查 |

---

## 2. `DESIGN.md` 第 17 节初版 11 条验收全量闭环（`test-v1-acceptance.mjs`）

| 编号 | 验收条款（`DESIGN.md` §17） | 自动化验证结果 |
| --- | --- | --- |
| `17.01` | 水平路面静止总法向力与重力平衡，静态前后轮载符合质心位置 | **PASS**（`ΣN = 7825.71 N = mg`，前轴 `45.500%`） |
| `17.02` | 左右对称压缩理想防倾杆零附加力矩；左右反向压缩产生恢复作用 | **PASS**（同相 `|ARB| = 0.0e+0 N`，反相 `613 N`） |
| `17.03` | 车体俯仰和侧倾时，悬架杆件、摇臂与车轮保持合理几何连接 | **PASS**（`solverOk = true`，最大摇臂闭合残差 `2.22e-13 mm`） |
| `17.04` | 后轴扭矩只直接输入后轮，四轮可具有不同转速和滑移状态 | **PASS**（`drive = [0, 0, 2100, 2100] N·m`，起步 `ωF = 6.5` vs `ωR = 152.7 rad/s`） |
| `17.05` | 前轮转角产生与轮胎侧偏一致的侧向力 | **PASS**（`+6° → ay = -1.61 G`，`-6° → ay = +1.61 G` 镜像对称） |
| `17.06` | 后轮驱动与转向同时发生时，联合滑移限制防止纵横向力无限叠加 | **PASS**（纵横向同时受力下 `max(|F|/Fmax) = 1.000000 ≤ 1`） |
| `17.07` | 下压力在静止时为零，并随速度平方增长 | **PASS**（`D(0) = 0`，`D(70)/D(35) = 4.000000`） |
| `17.08` | 调整气动平衡时总下压力系数不变，仅压力中心与俯仰力矩改变 | **PASS**（`ClA = 2.700`、`D = 10584 N` 不变，`xCoP: -0.355 → 0.000 m`） |
| `17.09` | 下压力通过车体与悬架影响轮载，不存在重复添加等效前后轴下压力 | **PASS**（未压缩瞬时 `ΣN = 7826 N = mg`；配平压缩后 `ΣN = 19115 N = mg + D`） |
| `17.10` | 路面倾斜后重力仍沿世界竖直，轮胎力位于切平面内，坡面受力合理 | **PASS**（切向力法向分量为 `0`，`ΣN = 7691.8 N = mg cosβ`） |
| `17.11` | 物理结果不依赖渲染帧率，典型工况下无非预期数值发散 | **PASS**（`60 Hz` 与 `144 Hz` 高速气动重刹状态与四轮转速逐位一致） |

---

## 3. 全量验证结果（0.7.0）

统一验证命令：

```bash
npm run build
npm run docs:capture
npm run ci
npm run bench
```

| 验证项 | 结果 |
| --- | --- |
| `build:check`（默认严格模式） | **PASS**（同步校验 `tools/build-car-asset.mjs -> src/js/18-car-asset.js` 与 `src/* -> index.html` SHA-256 严格一致） |
| 静力核心 `test-core` | **51/51 PASS**（含版本 `0.7.0` 与 3000 组随机包线） |
| 动力学核心与整车闭环 `test-dynamics` | **127/127 PASS** |
| 物理不变量 `test-physics-invariants` | **34/34 PASS** |
| 七柱台与触底限位 `test-seven-post` | **18/18 PASS**（含 500 组随机组合） |
| 轮胎与驱动制动 `test-tire-driveline` | **13/13 PASS**（含 500 组随机摩擦椭圆包线） |
| 气动、稳态配平与高速复合 `test-aero-trim` | **20/20 PASS**（含 500 组随机气动/配平包线） |
| `DESIGN.md` §17 初版验收 `test-v1-acceptance` | **11/11 PASS** |
| 运行时与资源 `test-runtime` | **78/78 PASS**（含 16 项动态自检与分片保序） |
| dev-server 边界 `test-dev-server` | **20/20 PASS** |
| 构建与故障注入负例 `test-build` | **31/31 PASS** |
| 动态交互浏览器 `test-dynamics-browser` | **PASS**（含页面内置 30 项自检全通过） |
| 悬挂包络 `test-suspension-packaging` | **PASS**（各工况内部采样 `0` 越界） |
| 相机交互 `test-camera` | **PASS** |
| UI、可访问性与 P1/P2/P3 交互 `test-ui-browser` | **82/82 PASS** |
| 完整审计 `npm run audit` | **51/51 PASS** |
| 审计基线 `npm run audit:baseline` | **PASS / match**（历史 `0.2.0` 基线保持只读一致） |
| 预览截图 `npm run docs:capture` | **14 / 14 张自动生成**（`01-overview.png` ～ `14-aero-highspeed-trim.png`） |

性能基准复测（`npm run bench`，Node v22.22.1，samples=200）总体 **PASS**：

| 指标 | mean / median / p95（ms） | 预算 | 结果 |
| --- | --- | --- | --- |
| 单子步（七柱台架） | `0.0075 / 0.0065 / 0.0162` | `median ≤ 0.05` | **PASS** |
| 单子步（轮胎/自转） | `0.0187 / 0.0271 / 0.0271` | `p95 ≤ 0.06`（P2 门禁） | **PASS（余量 > 2.2×）** |
| 单子步（全链路气动/定弯） | `0.0097 / 0.0226 / 0.0226` | `p95 ≤ 0.08`（P3 门禁） | **PASS（余量 > 3.5×）** |
| 每子步 `suspEval` | `4.000 / 4.000 / 4.000` | `≤ 30` | **PASS** |
| 热稳定 `simBuildModel` | `0.0149 / 0.0121 / 0.0322` | `≤ 0.05` | **PASS** |
| `computeStatic` | `0.0715 / 0.0506 / 0.1376` | `≤ 8` | **PASS** |
| `simCreate`（settle 1.5 s） | `5.5124 / 5.3868 / 6.3156` | `≤ 60` | **PASS** |
| 静态自检缓存命中 | `0` 次重跑（miss `1.14 ms`） | `0` 次重跑 | **PASS** |
| 动态自检（按需 16 项） | `165.71 ms` | 不进入帧循环 | **PASS** |

---

## 4. 模型边界声明（P3 生效）

1. **未建模物理项（留待 P4 `0.8.0+` 模块化选装）**：后轴限滑差速器（LSD）、车高敏感地面效应气动图谱与海豚跳（Porpoising）失速机理、叉臂几何抗俯冲/抗后蹲载荷分流与阻尼全导数、非簧载高频轮跳质量及轮胎热衰减/回正力矩。
2. **向后兼容**：`0.6.0`、`0.5.0` 与 `0.4.1` 全部既有公开 API、检查表 10 行 ID 顺序及只读 `0.2.0` 审计基线保持零退化。
3. **签署**：**`0.7.0`（P3 阶段）收口验收通过**，已完成 `DESIGN.md` 初版全部 11 条验收标准与完整底盘—轮胎—气动交互实验台闭环。

---

## 5. `0.7.0` 增量演进与全面审查加固记录（2026-11-24 ～ 2026-11-27）

在 P3-3（`03673ed`）基线之上，仓库依次完成了 2026-11-24 代码审查闭环（`13cae18`）、视觉防闪烁与防跳动专项治理（`618a326`～`abfd803`，接入 `test:visual-stability`）、离线高精地面效应 F1 曲面/HDR 棚拍与三段页签+底部宽幅示波坞重构（`f84bc3a`），以及 2026-11-27 全仓多维深度审查 Wave 1–3 加固：

1. **物理与求解器**：
   - 修复低附着坡面制动零穿越误粘死，对齐试验场 `HOLD` 容量与真实轮胎峰值抓地力；
   - 优化转向斜坡 `suspRackForSteer` 暖启动割线路径（`suspEval` 降幅 > 20×）并隔离静止台架垂向气动；
   - 加固跨工况 `sim.trim` 清理、斜坡定弯拦截、巡航线搜索与倒车制动锁死判别，完善车轮自转阻尼与稳态配平一致性。
2. **渲染与高精资产**：
   - `tools/build-car-asset.mjs` 导出纯函数 `renderCarAssetModule()`（`isMain` 守卫）并纳入 `check-build.mjs` 严格门禁；
   - 补齐 `18-car-asset.js` 版本校验（`buf[4] === 1`）、stored-block 解压修复与 `makeAssetMesh` 异常回退全量几何；
   - 修正前翼主翼/襟翼迎角符号与活动襟翼鼻锥避让、CG 投影十字共面与法向抬升、侧箱字标与百叶窗外露、试验场接触阴影与正交视锥边界。
3. **UI、示波器与运行时**：
   - 修复 `#steer`/`#friction` 滑块与 `lowGrip` 预设别名回滚；完善底部宽幅示波坞窄/矮屏入口、Zen 模式 `inert`、行内数值直输空串/Escape 保护、环形缓冲与 3s 真实时间归一化摩擦圆尾迹；
   - 主循环接入 `visibilitychange`、`webglcontextlost/restored` 与连续异常熔断；分层持久化防止临时预设穿透 `localStorage`。
4. **工具链、安全与 CI 门禁**：
   - `build.mjs` 增补 `</style>` 逃逸检测与单遍占位符替换；`check-build.mjs` 默认严格模式；
   - 修复单脚本 `--expect-baseline` 跳过假绿、浏览器测试 `/tmp` 临时文件泄漏与 `browser-runner`/`capture-docs` 断连清理；
   - `dev-server.mjs` 补齐 UTF-8 MIME、`X-Content-Type-Options: nosniff`、`PORT=0` 支持、I/O 500 区分与信号优雅关闭；
   - `package.json` `ci` 去重双跑审计，`.github/workflows/ci.yml` 增加 `toolchain` 15 分钟超时门禁；
   - 全量回归覆盖 `npm run ci`（含 `build:check`、`ci:node` 12 项、`ci:browser` 6 项、`audit:baseline`）与 `npm run bench`。
