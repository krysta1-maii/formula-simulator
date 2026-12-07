# 三维工程手稿说明图离线烘焙工作流（`tools/bake-sketch-plates`）

本文档定义如何基于仓库既有 3D 资产与确定性物理核，离线超采样烘焙 11 个可调子系统（`FS01-SK-01` ～ `FS01-SK-11`）的暖白底工程手稿风说明图片与精确三维投射矢量标注。设计背景见 [下一代工作台设计方向](../plan/v2-workbench-and-sketch-direction.md) §2.2 与 [`v0.9.0` 施工计划](../plan/v0.9.0-execution-plan.md) `M-Art` 支线。

---

## 1. 架构原理与既有资产复用边界

### 1.1 双源三维几何与物理闭合真值

仓库中的整车机械模型由两部分共同构成，烘焙器直接在 `@fs01/renderer` 场景上下文内完成统一装配：

1. **受控离线车壳（[`packages/asset-pipeline/assets/fs01-2026-car.glb`](../../packages/asset-pipeline/assets/fs01-2026-car.glb)）**：提供单体壳、侧箱、引擎盖、变速箱壳、前后静翼与文丘里底板等外包络曲面，并保留 7 分区参数化变形钩子（[`car.ts`](../../packages/renderer/src/car.ts)）。
2. **高精 CNC 程序化悬挂与传动总成（[`suspension.ts`](../../packages/renderer/src/suspension.ts) + [`carGeometry.ts`](../../packages/renderer/src/carGeometry.ts)）**：开启 `geometryTier: 'highPoly'`（48–64 段真圆管件、CNC 倒角夹块与六活塞卡钳、内六角螺栓、圆环轴承耳片、游标度盘、同轴扭杆、7 段卧式减振筒、U 型防倾杆与活动翼片）。
3. **单源物理核配平位姿（[`crates/fs01-wasm`](../../crates/fs01-wasm/README.md)）**：由 Node 端直接调用 `crates/fs01-wasm/pkg-node` 按各子系统展示工况（如 `260 km/h` 高速下压配平、`14°` 侧倾反相轮跳、制动俯冲与前轮转向）求解 `174 × f64` 闭合几何帧，经 [`canonicalize.ts`](../../packages/renderer/src/canonicalize.ts) 锚定至实验台原点后驱动全车硬点，杜绝手工摆位穿模或杆件脱节。

### 1.2 双通道 TSL G-Buffer 手稿合成管线

无头 Chrome（复用 [`tools/lib/chrome.mjs`](../../tools/lib/chrome.mjs) 与 [`tools/lib/cdp.mjs`](../../tools/lib/cdp.mjs)）以 **`2560 × 1440`（相对 `640 × 360` 标准图框的 `4×` SSAA 超采样）** 运行正交轴测渲染，再高质量下采样至 `1280 × 720`（`@2x`）：

| 角色编码 `PartRoleCode` | 视觉语义 | 渲染通道与笔触规则 |
| :---: | :--- | :--- |
| `3` | **当前被调目标部件** | 进入 `solidPass`：填充 `#FCE9A6` 浅琥珀暖黄体块，背光面与 `GTAO` 凹槽叠加 `#B67900` 金色阶跃平行斜排线，外轮廓与零件接缝描 **`#B57600` 醒目重线**。 |
| `2` | **周边机械参照部件** | 进入 `solidPass`：填充 `#FAF8F2` 纸白底色（完全遮挡底层图纸网格），暗部叠加 `#686E75` `-45°` 平行斜排线与深暗部 `-15°` 菱形交叉排线，描 **`#1E2124` 细钢笔线**。 |
| `1` | **半剖空间参照外壳** | 进入独立 `ghostPass`（如包裹前内悬的单体壳鼻锥、包裹卡钳的轮胎外廓）：仅提取外轮廓渲染为 **`#9A9181` 工程虚线**与极淡纸色底晕，既交代安装方位又对内部零件零遮挡。 |
| `0` | **无关遮挡部件** | 顶点直接折叠剔除，保持微距画面干净。 |

轮廓检测同时融合三类几何信号：**正交斜面补偿深度跳变**（外轮廓剪影）、**离散 `partId` 跳变**（捕获花键套筒、六角螺栓头、轴承环等紧贴共面零件的装配接缝）与**视空间法线折角**（捕获 CNC 倒角内棱线）。合批网格 `internalKit` 与 `uprightKit` 在烘焙侧按静态局部坐标与材质顶点色自动拆分为独立子部件标签，无需侵入运行时渲染器源码。

### 1.3 三维投射矢量标注与“极简白话”规范

同一正交相机矩阵下将 3D 铰点、旋转轴圆弧与风压中心/重心坐标精确投射至 `640 × 360` 视口，生成带 `#FAF8F2` 纸白断线光晕（Halo）的 SVG 矢量层。所有说明文案遵循三条克制铁律：

1. **只标被调部件本身**：严禁给周边灰色参照件或虚线剖视外壳贴标签，每张图仅保留 **1～2 个**琥珀色被调部件名称。
2. **大白话替代公式与术语墙**：图内仅用 **1～2 个** `3～6` 字直白动作短词（如 `车轮上顶`、`拧紧回弹`、`卡钳夹紧`）配合红/蓝箭头说明受力与部件作用，不写希腊字母与数学公式。
3. **底栏一句话讲清调校体感**：用一句通俗对比说明“调硬 / 调软 / 调大 / 调小”对车辆动态的直观影响。

---

## 2. 目录结构与产物矩阵

烘焙工具位于 [`tools/bake-sketch-plates/`](../../tools/bake-sketch-plates/bake.mjs)：

- [`tools/bake-sketch-plates/bake.mjs`](../../tools/bake-sketch-plates/bake.mjs)：Node CLI 编排入口（WASM 姿态求解、Vite 临时打包、无头 CDP 渲染、PNG 像素分布质检与可选 `cwebp` 编码）。
- [`tools/bake-sketch-plates/recipes.mjs`](../../tools/bake-sketch-plates/recipes.mjs)：11 个 `SubsystemId`（`FS01-SK-01` ～ `FS01-SK-11`）的物理工况、正交镜头、四态部件角色映射与三维白话标注配方表。
- [`tools/bake-sketch-plates/baker-client.ts`](../../tools/bake-sketch-plates/baker-client.ts)：浏览器端高精几何解构、双 Pass TSL 手稿后处理与 3D→2D SVG 矢量投射器。
- [`tools/bake-sketch-plates/types.ts`](../../tools/bake-sketch-plates/types.ts)：配方载荷与输出结构类型定义。
- [`tools/bake-sketch-plates/index.html`](../../tools/bake-sketch-plates/index.html)：无头渲染宿主页面。

每次执行默认输出至 `target/sketch-plates/`（受 `.gitignore` 忽略，避免污染受控 `docs/assets/` 目录），每个子系统产出双形态文件以便后续按需接入工作台或文档：

| 产物文件名 | 分辨率 / 格式 | 用途 |
| :--- | :--- | :--- |
| `<id>-base.png`（及 `.webp`） | `1280 × 720` | **工作台内嵌纯净底图**：不含顶栏/底栏文字框，可直接置于 [`SketchPlateViewer.tsx`](../../apps/web/src/ui/components/SketchPlateViewer.tsx) 的 `.plate-canvas` 底层。 |
| `<id>-overlay.svg` | `viewBox 0 0 640 360` | **工作台透明矢量叠层**：仅含精确对齐底图的红蓝力学箭头、引线与白话胶囊标签，支持叠加 CSS 脉冲/流动动效。 |
| `<id>-annotated.png`（及 `.webp`） | `1280 × 720` | **独立完整说明图**：一次性叠印顶栏图号标题、内框手稿、矢量箭头标签与底栏调校体感说明，供技术文档或外发手册直接使用。 |
| `<id>-standalone.svg` | `viewBox 0 0 640 360` | 含完整外框、顶底栏与内裁切区的独立矢量叠加源文件。 |
| `manifest.json` | UTF-8 JSON | 汇总渲染后端、单张耗时、文件体积、纸底/墨线/琥珀高亮像素占比统计及投射后的 2D 锚点坐标。 |

---

## 3. 常用命令与逐张调优工作流

运行前需确保已生成 WASM 物理核（`npm run ci:wasm`）且本机具备 Chrome / Chromium（若 `PATH` 中装有 `cwebp` 将自动同步产出 `.webp`）：

```bash
npm run sketches:bake -- --list

npm run sketches:bake -- --only FS01-SK-02,FS01-SK-04

npm run sketches:bake

npm run sketches:bake -- --only frontArb --output-dir target/sketch-tuning --no-webp
```

### 逐张精细调优步骤

1. 在 [`tools/bake-sketch-plates/recipes.mjs`](../../tools/bake-sketch-plates/recipes.mjs) 中定位目标图号（支持按 `FS01-SK-XX`、`subsystemId` 或文件 `id` 过滤）：
   - 调整 `solvePose(...)` 工况参数，使机构呈现最具代表性的受载变形；
   - 微调 `camera.position`、`camera.target` 与 `camera.orthoHeight` 控制轴测俯仰角与留白比例；
   - 在 `roles` 中将主角部件设为 `3`、关联参照件设为 `2`、遮挡外壳设为 `1`（虚线）或 `0`（隐藏）；
   - 调整 `callouts`、`linearArrows`、`arcArrows` 的三维锚点与 `textPos` / `labelOffset` 避让位置。
2. 执行 `npm run sketches:bake -- --only <图号>`（单张增量烘焙约 `3.5～5 s`），检查 `target/sketch-plates/<id>-annotated.png`。
3. 校验器 `verifyManuscriptPng` 会自动断言输出尺寸为 `1280 × 720`，且暖白纸底像素占比 `>= 25%`、深色钢笔墨线占比 `>= 0.4%`、琥珀黄主角高亮占比 `>= 0.2%`，防止镜头偏离或空白帧静默混入。
