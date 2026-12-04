# UI 重做交接文档（P0 完成 · P1 进行中）

> 生成时间：2026-12-04。分支 `main`，HEAD = `8181256`，工作树干净。
> **全部提交仅在本地，未 push。**

## 1. 状态一览

| 阶段 | 状态 |
| --- | --- |
| P0（5 项） | 全部完成并提交 |
| P1-0 视觉稿冻结 | 已评审通过（`docs/design/ui-redesign-mockup.html`） |
| P1-1 ~ P1-5 | 已完成并提交 |
| P1-6 / P1-7 / P1-8 | 未开始 |

提交序列（`4d43613..HEAD`，15 个）：

| commit | 内容 |
| --- | --- |
| `2bed624` | 施工计划 v3 + 静态视觉稿 + 文档索引 |
| `2eceb51` | P0-1 依赖方向门禁 |
| `6003e22` | P0-2 token 纪律门禁（warn 模式） |
| `93a3dfe` | P0-3 断点单一真源断言 |
| `43cc2d0` | P0-4 截图基线流程 |
| `f7e85af` | P0-5 基线脚本 |
| `733e268` | P1-1 重写 `tokens.css` 为语义 token 体系 |
| `7a97ad4` | P1-2 `layout.css` |
| `a6624bb` | P1-2 `panels.css` |
| `7576546` | P1-2 `modals.css` |
| `c428fa3` | P1-2 `oscilloscope.css` |
| `ef7fa54` | P1-2 `responsive.css` |
| `d14aa10` | P1-3 删装饰文案与无信息徽标 |
| `65a2a0b` | P1-4 语言统一 |
| `8181256` | P1-5 焦点环独立色 + `base.css` 收口 |

## 2. 剩余三项：精确落点与验收

### P1-6 · 组件内硬编码色清零

落点：`KinematicsChart.tsx`、`OscilloscopeView.tsx`。

token 门禁 warn 报告实测的 10 处裸色值（行号为当前 HEAD）：

| 位置 | 色值 | 备注 |
| --- | --- | --- |
| `KinematicsChart.tsx:53` | `#070c12` | 可对应 `--viz-canvas-bg` |
| `KinematicsChart.tsx:91` | `rgba(130, 144, 163, 0.16)` | 现有线色只有 `--line-subtle`(0.07) / `--line-strong`(0.14)，0.16 落在两档之间，需裁决 |
| `KinematicsChart.tsx:132` | `#45d9c8` | `--data` |
| `KinematicsChart.tsx:133` | `#ff865d` | 比 `--accent`(#ff6738) 更浅的橙，无精确对应 token，需裁决 |
| `KinematicsChart.tsx:136` | `#9aa8ba` | 接近 `--muted`(#8b9aae)，非精确 |
| `KinematicsChart.tsx:152` | `#45d9c8` | `--data` |
| `KinematicsChart.tsx:154` | `#c8d2de` | 接近 `--text-soft`(#c5cfdc)，非精确 |
| `KinematicsChart.tsx:156` | `#ff865d` | 同上 |
| `KinematicsChart.tsx:158` | `#c8d2de` | 同上 |
| `OscilloscopeView.tsx:437` | `#45d9c8` | **与 P1-7 重叠，见下** |

注意事项：

- 计划原文写「`KinematicsChart.tsx` 8 处」，门禁实测 **9 处**，以门禁为准。
- **canvas/SVG 绘制路径不得引入每帧 `getComputedStyle`**——必须一次性读取并缓存。
- 4 个色值（`rgba(130,144,163,0.16)` / `#ff865d` / `#9aa8ba` / `#c8d2de`）与现有 token 不是精确相等。
  需要裁决：吸附到最近 token（会轻微改变观感）还是新增 token（会越出 P1-6 的「2 个组件」落点）。
  P1-2 时的先例是**吸附到现有语义 token**，并在提交信息里写明差异。

### P1-7 · 非 CSS 绘制面色板对齐

落点：`packages/oscilloscope/src/index.ts`（新增导出）、`OscilloscopeView.tsx`、
`domain/export/poster.ts:95-225`（产出 `04-export.png`）、`app/composition/**`。

- 在 `@fs01/oscilloscope` **新增导出调色板常量**（如 `OSCILLOSCOPE_PALETTE`），覆盖波形 /
  摩擦圆 / 热力图底色 `#070c12` 与曲线色。硬编码色板当前在 `packages/oscilloscope/src/series.ts`。
- 由 `apps/web` **在组合根注入**到示波器视图与海报导出；`apps/web` 内不得散落绘制库内部色值。
- **只允许新增导出常量，不得改动渲染算法与性能路径**（示波器单帧 `p95 <= 2.0 ms` 红线）。
- 风险：触碰 `packages/oscilloscope` 波及 R4 示波器门禁 → **先跑 `ci:r4:oscilloscope`**。

**P1-6 与 P1-7 在 `OscilloscopeView.tsx:437` 重叠**（`corner()?.color ?? '#45d9c8'`）。
建议：P1-6 只清 `KinematicsChart` 的 9 处，把这一行留给 P1-7（它才是调色板注入的落点）。
P1-8 的门禁在 P1-7 之后才切 error，所以 P1-6 之后残留 1 处裸色值是可接受的中间态。

### P1-8 · token 门禁切 error

落点：`apps/web/test/ui-token-contract.test.ts` 的 `gateMode()` 返回值 `'warn'` → `'error'`。

切 error 前必须清零的项（warn 报告在 HEAD `8181256` 实测）：

| 类别 | 处数 | 位置 | 处理 |
| --- | --- | --- | --- |
| 裸色值 | 10 | `KinematicsChart.tsx` ×9、`OscilloscopeView.tsx:437` | 由 P1-6 / P1-7 清零 |
| 圆角 | 3 | `modals.css:326 .sweep-progress-track i`、`panels.css:1127 .corner-bar i`、`panels.css:1323 .dist-track i`，均为 `border-radius: inherit` | `ALLOWED_RADIUS_LITERALS = {0, 0px, 4px, 6px, 10px, 50%, 999px}` **不含 `inherit`**，必须改写为显式 `var(--r-sm)` 或 `0`（或显式扩白名单，但优先改写） |
| 旧 token 引用 | 2 | `SelfTestModal.tsx:76`、`:109` 的 `var(--danger)` | → `var(--state-danger)` |
| 旧 token 声明 | 12 | `tokens.css` 末尾「P1-1 过渡别名」整块 | 整块删除（`--bg --line --panel --teal --teal-bright --blue --gold --accent-bright --ok --warn --danger --radius`） |
| 字号 / 阴影 / 间距 / 控件高度 / 边框 alpha | 0 | — | 已清零 |

验收：17 张截图重录并**人工审阅**（对照 `.tmp-review/ui-baseline/`）；性能复测——纯遥测 Signal 段
`median <= 0.15 ms` / `p95 <= 0.35 ms` 不退化，示波器单帧 `p95 <= 2.0 ms` 不退化，`long task === 0`。

## 3. 已裁决事项（不要再问）

- **P1-2 类别色**：6 处用色相区分「类别」的元素（`.ruler-fill.is-weight/is-roll/is-aero`、
  `.dist-track.front-rear/.left-right`、`.btn-exc/.btn-aero/.btn-maneuver`、
  `.elastic-arb-item.is-arb-pos/neg`、`.osc-baseline-pill`、`.aero-strip em`）**全部收敛到语义 token**
  （青 = 实时读数、橙 = 当前操作、黄/红 = 异常）。化合物图例保留 `--compound-c1/c3/c5/inter` 四个标识色；
  `--carpet-0/1/2` 与 `--viz-canvas-bg` 承接色带与画布底色。
- **P1-4 摩擦圆角标**：保持英文。由 `packages/oscilloscope/src/frictionCircles.ts` 产出，
  而 P1-7 限定该包「只允许新增导出常量」。
- **P1-4 清单外英文文案**：一并中文化，但保留技术标识
  `WebGL2 / Transferable / SAB / WebGPU / FPS / Hz`。
- **P1-4 保留英文的其他项**：协议枚举 `TireStatus`（`packages/protocol/src/schema.ts`，冻土区）；
  扫参格点状态徽标（`cell().status.toUpperCase()`，同一批原始码也出现在扫参错误串里）；
  扫参 hover KPI 缩写 `CPLV / Bottom / MinRH / PeakLat`（该行在 1440px 已宽度饱和，
  `PeakLat` 的尾随 `G` 已被截断，中文化会加剧截断）；色图名 `Viridis / Turbo`；化合物码 `Inter`；
  场景标注 `CG / CoP / FL / FR / RL / RR`；`domain/sweep/catalog.ts` 的双语标签惯例
  （8 条 maneuver 预设全部「中文 + 英文」，落点在 `domain/`、不在 P1-4 的「各组件」，且门禁输出引用了 `6s`/`Benchmark`）。
- **P1-2 已知中间态已消除**：11px 字号下限曾撑宽 `.brand-kicker`，导致回放模式 transport 左缘在
  1440px 被 `.topbar-center { overflow: hidden }` 裁切；P1-3 删除该 kicker 后已恢复，截图确认。

## 4. 约束提醒

**冻土区（红线）**：

- v5.4 §13 性能与样式红线：全 `apps/web` `backdrop-filter === 0`；禁用 `.scene-wash` / `.grain` /
  `feTurbulence`；`canvas2dTextureUploads === 0`；示波器单帧 `p95 <= 2.0 ms`；纯遥测段
  `median <= 0.15 ms` / `p95 <= 0.35 ms`；`long task === 0`。
- DOM 契约：51 tool-probed id、35 ParamSlider id + `${id}Out`、13 parity id、5 副屏 id、3 `data-*`、
  5 正向 class（`carpet-colorbar-gradient` / `inline-num-edit` / `osc-x-tick` / `osc-y-tick` /
  `panel-scroll`）、3 禁用选择器。
- store 形状 104 顶层 key；跨语言协议；`crates/`、golden、asset-pipeline；PWA/桌面跨窗契约；
  **断点取值冻结（1360 / 1080 / 980 / 680）**；`packages/renderer` 零 Raycaster。

**P1 约束**：不改 DOM 结构 / class 名 / id / `data-*`；不改布局尺寸与断点（面板宽、`--osc-dock-h`、
四档断点全部留给 P3）；`backdrop-filter` 保持 0；13 个 parity id 的 `textContent` 首个数字必须仍是
该物理量；`carpet-colorbar-gradient` 必须保持**垂直**渐变（禁止 `to right`）。

**工程约束**：零新增依赖（含 devDependency）；不改 `vitest.config.ts`；门禁零放宽；先证据后改动；
基线数字必须由脚本产出；不静默改文档。

**提交纪律**：每个计划项一个独立 commit；逻辑改动与纯搬运严格分离；token / 解耦 / 布局骨架 /
信息层级不混提交；提交信息用英文（conventional commit + 多段正文）。

## 5. 验证命令（均已实测可用）

```bash
# 环境：Node v24.22.3、pnpm 12.5.1、/usr/bin/google-chrome
pnpm -r typecheck && pnpm -r test && pnpm -r build

cd apps/web && npx tsc -p tsconfig.json --noEmit
cd apps/web && npx vitest run --config vitest.config.ts test/ui-token-contract.test.ts \
  --silent=false --reporter=verbose   # 看 token 门禁 warn 报告

npm run ci:r4:workbench      # 23 项
npm run ci:r4:oscilloscope   # 10 项
npm run ci:r4:sweep          # 9 项
npm run ci:r5:pwa            # 10 项
npm run ci:r5:desktop        # 宿主 E2E（无硬件 GPU 时 DEFERRED_NO_HW_GPU）

node tools/ui-baseline-report.mjs
node tools/capture-docs-nextgen.mjs --output-dir .tmp-review/<dir> [--only a.png,b.png]
node .tmp-review/crop.mjs <src.png> <out.png> <x> <y> <w> <h> <scale>
```

## 6. 基线数字现状（`node tools/ui-baseline-report.mjs` 在 HEAD `8181256` 实测）

| 指标 | 计划 §1 | 实测 |
| --- | --- | --- |
| 样式裸 hex 种类 | 58 | **0** |
| 样式裸 rgba 种类 | 132 | **0** |
| 样式裸色值处数（除 `tokens.css`） | 340 | **0** |
| 圆角取值数 | 17 | 5（`0 / 50% / 999px / inherit / var`） |
| 阴影取值数 | 14 | 6 |
| 字号档数 | 12 | 4（`--fs-11 / --fs-12 / --fs-15 / --fs-18`） |
| 间距取值数 | 77 | 35 |
| 按钮高度档数 | 7 | chrome 口径 4 / 全控件口径 3 |
| 边框 alpha 档数 | 18 | 0 |
| 组件内联 `style={{}}` 处数 | 29 | 29 ✅ 一致 |
| 跨层依赖违规 | 14 处 / 9 文件 | 14 处 / 9 文件 ✅ 一致 |

口径提醒：基线报告**只统计样式文件**（不含组件）；token 门禁统计样式 + 组件字符串/模板字面量。
所以基线报告「样式裸色值 0」与门禁「裸色值 10 处」并不矛盾——那 10 处全在组件里。

观察：`--fs-13` 已在 `tokens.css` 定义但当前无任何引用（字号档数实测 4）。不是门禁违规
（门禁校验的是**已用取值** ⊆ 白名单），但如果 P1-8 想让 5 档全部落地，需要显式决定是否补引用。

## 7. §1 待回填项（P5-2）

对账结果 2 项一致 / 14 项不一致。其中两项是**基线期就无法复现**的数字，需在 P5-2 回填 §1：

- 间距取值：计划 77 / 实测 35（按「去重后的完整声明取值」统计；任何文件子集与是否纳入组件内联样式
  都无法得到 77，组件内联仅 +1）。
- 边框 alpha：计划 18（0.08 → 0.72）/ 实测全量口径 0 档。18 档只在「仅 `layout.css` 的
  `border` / `border-color`」口径下成立，且下限为 0.1 而非 0.08。

其余 12 项不一致是 P1 收敛的**预期结果**（计划给的是改造前基线，实测是改造后现状）。

## 8. 草稿工具与已知坑

`.tmp-review/` 已被 `.gitignore:50` 忽略，草稿工具不入库。

- 长 heredoc 直接放进 `tools.bash` 的 `command` 曾报 `unexpected end of string` →
  先 `tools.write` 写消息文件，再 `git commit -F <file>`。
- `run_code` 里含未转义反引号的嵌套模板字符串会报 `unexpected end of string`；写含 `\n` 的字符串进
  模板字面量会变成真实换行导致 `SyntaxError` → 用 `tools.write` 写整文件，或 `['...'].join('\n')` 数组拼接。
- `tools.todowrite` 需要 `content` 字段（不是 `subject`），否则 `PTC_ARGUMENT_VALIDATION_FAILED`。
- `ask_user` 的 `description` / `title` 值必须加引号，否则报 `is not defined`。
- 自写 CDP 探针曾挂起超时（300s）→ 改用 `crop.mjs` 裁剪放大截图做视觉比对。
- `crop.mjs` 的坐标有偏移（headless 窗口 chrome），裁剪结果需目视核对，必要时直接读整图。
- 不要在 warn 模式下断言计数 > 0（P1-2 后计数会归零，P1-8 才切 error）。
- 后台门禁任务完成会自动唤醒会话；**不要连续重复轮询同一 `task_output`**（会触发 runaway guard）。
- 迁移器/检查器/截图/裁剪脚本一律放 `.tmp-review/`。

## 9. 下一步建议

1. **P1-6**：先裁决 4 个非精确色值（吸附 vs 新增 token），再改 `KinematicsChart.tsx` 9 处；
   记住 canvas/SVG 路径只能一次性读 `getComputedStyle` 并缓存。`OscilloscopeView.tsx:437` 留给 P1-7。
2. **P1-7**：先跑 `ci:r4:oscilloscope` 建立基线，再在 `@fs01/oscilloscope` 只新增导出常量；
   调色板由 `apps/web` 组合根注入，注入后重跑 `ci:r4:oscilloscope` 与 `ci:r4:workbench`（海报导出走 workbench 门禁）。
3. **P1-8**：改 3 处 `border-radius: inherit`、2 处 `var(--danger)`、删 `tokens.css` 别名块，
   然后 `gateMode()` 切 `'error'`；最后重录 17 张截图人工审阅 + 性能复测。
