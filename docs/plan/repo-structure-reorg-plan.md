# FS-01 全仓分波次结构重整施工计划

| 项目 | 内容 |
| --- | --- |
| **适用范围** | 全仓活跃源码（约 17.0 万行：4 个 Rust crate、4 个 TS workspace 包、2 个应用、`tools/` 验收体系）及归档与文档层 |
| **代码基线** | 起点 `v0.8.0` 次世代全栈收口主线（`7bf1984`）→ **Wave 0 收口 `8a0203e`（11 commits）→ Wave 1 收口 `f115da1`（9 commits）** |
| **权威契约基线** | [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md)（现行 `v5.4`）· [`DESIGN.md`](../../DESIGN.md) §22–§23（`0.9.0+` 扩展口冻结） |
| **与 UI 提案的关系** | 本计划为全仓结构重整总蓝图；**Wave 1** 已完整承接并校准落地 [`ui-refactor-plan.md`](ui-refactor-plan.md)（修正示波器双实现归因、补全漏列 DOM 契约、调整 `B-3`/`A-2` 施工顺序、收敛 `B-1` 拆分粒度） |
| **状态** | **Wave 0 + Wave 1 已完成验收收口**（`main @ f115da1`，全量门禁与 17 张视觉回归全绿）；**Wave 2 / Wave 3 按需冻结**，留待 `0.9.0+` 渲染或物理扩展触发。本文档不构成契约或物理基线变更 |

---

## 0. 总原则与不可逾越的红线

### 0.1 核心裁决：不动宏观拓扑，只整内部结构与脚手架

全仓顶层依赖已经是完全无环的清晰 DAG：

```mermaid
flowchart LR
  subgraph Rust["Rust 物理与宿主层"]
    math["crates/fs01-math"] --> phys["crates/fs01-physics"]
    phys --> wasm["crates/fs01-wasm"]
    phys --> parity["crates/fs01-parity-cli"]
    phys --> tauri["apps/desktop/src-tauri (独立 workspace)"]
  end

  subgraph TS["TypeScript 应用层"]
    proto["@fs01/protocol"] --> rend["@fs01/renderer"]
    proto --> osc["@fs01/oscilloscope"]
    proto --> web["@fs01/web"]
    rend --> web
    osc --> web
  end

  subgraph Offline["离线构建层"]
    assets["@fs01/asset-pipeline (零内部依赖 · 自闭环)"]
  end

  wasm -. "WASM 二进制绑定" .-> web
  assets -. "冻结 GLB / KTX2 / Env 产物" .-> web
  web -. "前端产物" .-> tauri
```

因此本次重整确立五条铁律：

1. **顶层目录与包名不动**：保留 `crates/`、`packages/`、`apps/`、`tools/` 现有拓扑；`apps/desktop/src-tauri` 继续保持独立 Cargo workspace（隔离 Tauri 依赖树与 `opt-level = "z"` 体积配置），不强行并入根 [`Cargo.toml`](../../Cargo.toml)。
2. **严禁 Big-Bang 一锅端**：按 **Wave 0 → Wave 1 → Wave 2 → Wave 3** 逐波推进；每波内拆成可独立合入的小提交，**逻辑重构 commit 与纯文件搬运（`git mv`）commit 严格分离**，保证 `git log --follow` 追溯不断裂。
3. **五不混提交纪律**：工具链、UI、运行时、渲染、物理不混在同一提交；**重整期间不夹带视觉改版或物理模型改动**。
4. **门禁零放宽**：任何波次合入前，对应全链路自动化门禁必须全绿，不允许临时跳过或调松阈值。
5. **可随时止损**：做完 **Wave 0 + Wave 1** 即可拿到约 80% 的长期维护与协作收益；**Wave 2** 与 **Wave 3** 仅在明确启动 `0.9.0+` 渲染或物理新特性前按需触发。

### 0.2 冻土区（红线禁止触碰）

以下资产受到确定性哈希、跨语言二进制协议或回归基线强约束，**全流程严禁改动**：

| 冻土区 | 路径 | 约束来源 |
| --- | --- | --- |
| **冻结离线几何与贴图源** | `packages/asset-pipeline/src/legacy-geometry/`（含 `20-car.js` 4957 行、`10-scene.js` 3276 行） | 受 23 项依赖 `computeSourceHash()` 与 Node 22/24 跨进程字节全等锁死；除非彻底切换至外部 DCC/Blender 管线，否则不动 |
| **永久物理黄金真值包** | `crates/fs01-parity-cli/golden/v0.8.0/` | `fs01-parity-cli` 六组 `3,404,178` 项零分歧对拍基准 |
| **跨语言二进制布局与协议** | [`contracts.v5-nextgen.md`](contracts.v5-nextgen.md) §3–§8（`144 + 30` 实时帧、`72 × f64` 遥测采样） | `v5.4` 永久冻结偏移，只允许 `0.9.0+` 尾部版本化扩展 |
| **定量性能与样式红线** | `v5.4` §13 | 主线程遥测同步 `median <= 0.15 ms` / `p95 <= 0.35 ms`、`fs01-shell-ready p95 <= 220 ms`、示波/热力图 CPU `p95 <= 2.0 ms`、20 轮销毁/重建 `0` 泄漏、全 `*` `backdrop-filter === 0`、3D 纹理路径 `canvas2dTextureUploads === 0` |
| **PWA 与桌面跨窗路径契约** | `apps/web/public/sw.js` 模板占位符、`manifest.webmanifest`、`apps/web/vite.config.ts:135-147` 必需资产、`?window=oscilloscope`、窗口 label `main`/`oscilloscope` | `pwa-sw.test.ts`、`verify-r5-pwa.mjs`、`src-tauri/src/osc_bridge.rs` 强依赖 |

---

## 1. 全仓代码结构基线诊断（`7bf1984` 施工前实测数据）

> 统计口径：仅计活跃 `.rs/.ts/.tsx/.js/.mjs/.css` 源码（排除 `node_modules`、`target`、`dist`、`pkg`、`.cargo-home`、`golden` 与 `archive/`）。

| 模块 | 文件数 | 代码行数 | 主要结构性问题 | 归属波次 |
| --- | ---: | ---: | --- | :---: |
| **`tools/`** | 9 | 9,171 | 6 个脚本各自重复实现 Chrome 启动、CDP WebSocket、HTTP 静态服务、COOP/COEP 注入与报告器 | **Wave 0** |
| **`archive/v0.8.0-legacy/`** | 61 | 77,781 | 历史归档常驻主工作树，污染全文检索、索引与重构分析 | **Wave 0** |
| **`apps/web`** | 60 | 28,610 | 5 层混排；存在死入口 `main.ts` 与 `runtime.ts`/`runtime/` 重名；2098 行 god store、3581 行单体 CSS、1345 行手写滑块、主副屏示波器双实现且功能已分叉 | **Wave 1** |
| **`packages/renderer`** | 34 | 28,911 | 纵向胖文件集中：`engine.ts`(2425)、`suspension.ts`(1643)、`postprocessing.ts`(1581)、`venue.ts`(1294)、`camera.ts`(1103) | **Wave 2** |
| **`packages/oscilloscope`** | 12 | 8,664 | 算法、着色器与 WebGL2 生命周期混在单文件：`carpetPlot.ts`(1999)、`waveform.ts`(1994)、`frictionCircles.ts`(1273)，三者重复实现 Context Loss 监听 | **Wave 2** |
| **`crates/fs01-wasm`** | 13 | 11,862 | `instance.rs`(3563)、`replay_codec.rs`(2426) 过长，错误处理/环形缓冲/回放/扫掠/单测挤在单文件 | **Wave 3** |
| **`crates/fs01-physics`** | 22 | 23,329 | `suspension.rs`(3378)、`dynamics.rs`(3040)、`wire.rs`(2647)、`trim.rs`(2162)、`replay.rs`(2140) 为大单文件，但极度稳定 | **Wave 3** |
| **`packages/protocol`** | 26 | 6,750 | 结构健康（仅 `validation.ts` 1044 行、`worker-client.ts` 888 行，职责清晰） | 保持 |
| **`crates/fs01-math`** | 5 | 2,074 | 结构紧凑清晰 | 保持 |
| **`crates/fs01-parity-cli`** | 20 | 7,521 | 按对拍域已合理拆分 | 保持 |
| **`apps/desktop`** | 7 | 2,755 | `osc_bridge.rs`(1072) 与 `sweep_host.rs`(770) 职责单一，保持独立 workspace | 保持 |
| **`packages/asset-pipeline`** | 27 | 20,402 | 离线冻结自闭环（含 `legacy-geometry/`） | 冻土区 |

---

## 2. 四波次路线总览

```mermaid
flowchart LR
  W0["Wave 0 · 清障与护栏: 归档迁出 / 删死文件 / tools/lib / 双契约护栏"]
  W1["Wave 1 · apps/web 分层与 UI 减债: 样式 / 参数 / 示波器 / store / 四域归位"]
  STOP{"阶段性评估点 (约 80% 收益已落袋)"}
  W2["Wave 2 · 渲染与示波核心包解耦: renderer / oscilloscope"]
  W3["Wave 3 · Rust 模块目录化 (可选): fs01-wasm / fs01-physics"]

  W0 --> W1 --> STOP
  STOP -- "仅维护瘦身" --> DONE["结束 · 保持轻装"]
  STOP -- "推进 0.9.0+ 新特性" --> W2 --> W3
```

| 波次 | 目标 | 风险等级 | 预期收益 | 当前状态 |
| :---: | --- | :---: | --- | :---: |
| **Wave 0** | 消除噪声、收口 `tools/` 重复脚手架、锁死全部外部契约 | 极低 | 显著降低后续每波验证与排查成本，砍掉约 3,000+ 行测试样板 | **已完成**（`7bf1984..8a0203e`，11 commits） |
| **Wave 1** | 重整 `apps/web` 内部分层与 UI 全部核心债务 | 低–中 | 解决全仓最痛的日常维护瓶颈，消除示波器漂移与副屏无节流摘要缺陷 | **已完成**（`8a0203e..f115da1`，9 commits） |
| **Wave 2** | 拆解 `renderer` / `oscilloscope` 超级单文件 | 中 | 提升渲染与图表可读性，为 §23.4 插件化渲染预设铺路 | **按需冻结**（留待 `0.9.0+`） |
| **Wave 3** | Rust 物理核与 WASM 层目录化拆分 | 低（纯模块搬运） / 高（若误改浮点次序） | 为 §23.1（LSD / 海豚跳 / 热衰退）提供清晰挂载位 | **按需冻结**（仅在启动 §23.1 前） |

---

## 3. Wave 0｜清障、验收底座收口与契约护栏（已完成 · `7bf1984..8a0203e`）

> **目标**：不改一行产品业务逻辑，先清掉仓库噪声、统一 CDP 验证基础设施，并把所有隐式外部契约固化为自动化单测。

### W0-1｜清理死文件与历史归档

1. **删除零引用死入口**：移除 `apps/web/src/main.ts`（9 行旧占位入口；全仓检索 0 引用，实际入口为 `apps/web/src/main.tsx`）。
2. **封存并移出 `archive/v0.8.0-legacy/`（需先决策）**：
   - 打只读归档 tag（如 `archive/v0.8.0-legacy`）或保留独立归档分支后，从 `main` 移除 61 个归档文件（77,781 行）；
   - 同步更新 `README.md`、`DESIGN.md`、`docs/README.md` 中的只读归档指向，说明通过该 tag 检出历史单文件源码。
   - *备选*：若团队希望保留在本地目录但隔离搜索，改为在 `.rgignore` / IDE 排除配置中显式忽略，不从工作树删除。

### W0-2｜`tools/` 验收基础设施收口至 `tools/lib/`

- **现状**：`verify-r3-renderer.mjs`、`verify-r4-workbench.mjs`、`verify-r4-oscilloscope.mjs`、`verify-r4-sweep.mjs`、`verify-r5-pwa.mjs`、`capture-docs-nextgen.mjs` 各自独立实现了 `launchCdpChrome` / `launchChromeSession` / `launchCdpSession`、静态 HTTP Server、COOP/COEP 响应头、WebSocket CDP 客户端及结果汇总器。
- **目标结构**：
  ```text
  tools/
  ├── lib/
  │   ├── chrome.mjs          # Chrome 可执行文件解析、headless 旗标、子进程与临时 profile 清理
  │   ├── cdp.mjs             # 统一 WebSocket CDP 客户端（复用并吸收 browser-runner.mjs 核心能力）
  │   ├── static-server.mjs   # 隔离本地静态服务器（MIME、COOP/COEP/CORP 头、端口分配）
  │   └── gate-report.mjs     # 统一 check 记账、统计分位数与退出码汇报
  ├── browser-runner.mjs      # 保留兼容导出（委托至 tools/lib/）
  ├── verify-r3-renderer.mjs  # 仅保留 R3 领域场景与断言
  ├── verify-r4-workbench.mjs # 仅保留 R4 工作台场景与断言
  ├── verify-r4-oscilloscope.mjs
  ├── verify-r4-sweep.mjs
  ├── verify-r5-pwa.mjs
  ├── verify-r5-desktop.mjs
  ├── test-wasm-browser.mjs
  └── capture-docs-nextgen.mjs
  ```
- **约束**：根 [`package.json`](../../package.json) 全部 `ci:*` 与 `docs:capture` 脚本名及命令行行为**100% 保持不变**；按脚本逐个迁移（每次迁 1–2 个脚本并立跑对应门禁）。

### W0-3｜双契约护栏先行（Wave 1 开工的硬前置）

1. **Store 对外形状快照测试（吸收原 `B-0`）**：
   - 在 `apps/web/test/` 新增 `workbench-contract.test.ts`，锁定 `createWorkbenchStore()` 返回对象的完整顶层键集合、`telemetry` 键集合，以及 `window.__FS01_WORKBENCH__` / `__FS01_OSC__` / `__FS01_SWEEP__` / `__FS01_DESKTOP__` 挂载字段。
2. **DOM 契约自动守卫（修正 `ui-refactor-plan.md` §2.1 遗漏）**：
   - 固化对 `tools/verify-r4-*.mjs`、`tools/verify-r5-*.mjs`、`tools/capture-docs-nextgen.mjs` 所有 `getElementById` / `querySelector` / `data-*` 依赖的核对清单，**补齐原 UI 报告遗漏的关键契约**：
     - 右面板遥测对拍 13 项 id（`verify-r4-workbench.mjs:898-907`）：`dynHeave`、`dynRoll`、`dynPitch`、`dynYawRate`、`dynRhF`、`dynRhR`、`dynSpeedKph`、`dynAeroDown`、`dynAeroDrag`、`loadFL`、`loadFR`、`loadRL`、`loadRR`；
     - `ParamSlider` 输出值拼接约定（`verify-r4-workbench.mjs:1199`）：`${id}Out`（如 `wheelRateFOut`）；
     - 副屏独立窗口 id：`detachedOscRoot`、`detachedOscWaveform`、`detachedOscFriction`、`detachedOscStats`、`btnDetachedRedock`。

### W0-4｜`docs/` 目录卫生整理（可放在 Wave 0 末或 Wave 1 末）

- 将 17 张次世代 PNG 归入 `docs/assets/`（同步更新 `tools/capture-docs-nextgen.mjs`、`README.md`、`docs/README.md`）；
- 将 `0.2.0`–`0.7.0` 历史评审/施工分册归入 `docs/archive/`；
- `docs/README.md` 保持全仓唯一文档索引。

### Wave 0 实际收口实绩（11 commits：`7bf1984..8a0203e`）

- **W0-1（`17796d8`、`6b77157`、`8672dd6`）**：移除死入口 `apps/web/src/main.ts`（9 行）；创建附注只读标签 `archive/v0.8.0-legacy`（指向 `7bf1984`）后从 `main` 移出 `archive/v0.8.0-legacy/`（62 文件 / 77,802 行），同步更新 `README.md`、`DESIGN.md`、`docs/README.md` 归档检出指引。
- **W0-2（`e80b437`、`5aab5a9`、`06a861d`、`763d0a2`、`963d99d`）**：抽出共享底座 `tools/lib/{chrome,cdp,static-server,gate-report}.mjs`，完成全部 8 个门禁/截图脚本迁移及 `browser-runner.mjs` 兼容委托，削减 **3,146 行重复样板代码**（`tools/` 净减 **1,770 行**），根 `package.json` 命令行契约 100% 不变。
- **W0-3（`9127c7b`）**：新增 `apps/web/test/workbench-contract.test.ts` 与 `apps/web/test/dom-contract.test.ts`，锁定 Store 返回键集合、四个 `__FS01_*` 全局及全部 DOM `id` / `${id}Out` / `data-*` 外部契约。
- **W0-4（`0817ba0`、`8a0203e`）**：17 张次世代截图归入 `docs/assets/`、`0.2.0`–`0.7.0` 历史文档归入 `docs/archive/`，同步更新 `tools/capture-docs-nextgen.mjs` 与全仓文档链接。
- **门禁验收**：Wave 0 退出门禁全绿。

### Wave 0 退出门禁

```bash
pnpm -r typecheck && pnpm -r test && pnpm -r build
npm run ci:wasm:browser
npm run ci:r3:browser
npm run ci:r4:workbench
npm run ci:r4:oscilloscope
npm run ci:r4:sweep
npm run ci:r5:pwa
npm run ci:r5:desktop
```

---

## 4. Wave 1｜`apps/web` 分层重整与 UI 减债（已完成 · `8a0203e..f115da1`）

> **目标**：把 `apps/web` 从“平铺杂烩”整理为单向依赖的四域分层，同时落地经源码校准后的全套 UI 减债。

### 4.1 目标分层结构（已采纳方案 1A 落地）

- **方案 1A（推荐默认：应用内四域，零新增包）**：
  ```text
  apps/web/src/
  ├── runtime/                # WASM 绑定、Worker 宿主/客户端、SweepWorkerPool（消除 runtime.ts 与 runtime/ 同名冲突）
  │   ├── worker-client.ts    # 原 runtime.ts
  │   ├── worker-runtime.ts   # 原 worker-runtime.ts
  │   ├── sweep-worker-pool.ts
  │   ├── workers/physics.worker.ts
  │   └── wasm/{adapter.ts, replay-codec.ts, sweep-pool-adapter.ts}
  ├── domain/                 # 纯领域逻辑与状态控制器（无 DOM 视图依赖）
  │   ├── persistence/{defaults.ts, storage.ts}
  │   ├── rules/              # 下沉的配平阈值、平衡判定、前轴载荷占比、倍速步进、扫掠告警
  │   ├── replay/controller.ts
  │   ├── sweep/{catalog.ts, controller.ts}
  │   └── export/poster.ts
  ├── platform/               # 运行宿主适配层
  │   ├── desktop/{index.ts, tauri-ipc.ts, osc-bridge.ts, file-dialogs.ts, native-sweep.ts, smoke-driver.ts, detached-osc-controller.ts}
  │   └── pwa/{index.ts, headers.ts, host.ts, precache.ts, register.ts}
  ├── ui/                     # 纯 SolidJS 视图、交互、样式
  │   ├── stores/{workbench.ts, telemetry-store.ts, layout-store.ts, viewport-input.ts, webgpu-probe.ts}
  │   ├── hooks/{useFocusTrap.ts, breakpoints.ts}
  │   ├── components/         # TopBar / LeftPanel / RightPanel / OscilloscopeView / OscilloscopeDock / DetachedOscilloscopeApp / ...
  │   └── styles/{index.css, tokens.css, base.css, layout.css, panels.css, oscilloscope.css, modals.css, responsive.css}
  ├── App.tsx
  ├── main.tsx
  └── index.ts                # 保持全部对外重导出兼容
  ```
  单向依赖约束：`ui/` → `domain/` & `platform/` & `runtime/`；`domain/` → `runtime/`（仅通过接口）；`runtime/` 不反向依赖 `ui/`。

- **方案 1B（仅当 `0.9.0+` 明确需要 headless CLI / 多端复用时）**：在 1A 完成后，将 `runtime/` + `domain/persistence` 升格为独立包 `packages/runtime`（`@fs01/runtime`），由 `apps/web` 消费。

### 4.2 施工子步（严格按依赖顺序，每步独立 PR/提交）

#### W1-1｜样式体系收口 + 公共 UI 基础工具（原 `A-3` + `C-3`）

1. **CSS 清理与拆文件（不迁 CSS Modules / Tailwind）**：
   - 删除 7 组零引用死规则（`is-placeholder`、`placeholder-tag`、`proj-label`、`part-label`、`tool-btn-accent`、`panel-foot-4`、`trim-status`）；
   - 核实 `ViewportOverlay.tsx` 使用的 `load-label`（补齐样式或移除冗余类名）；
   - 去掉 `App.tsx` 与 `main.tsx` 对 `workbench.css` 的重复导入；
   - 收敛 13 处裸 `z-index` 为 `--z-*` token；抽离断点单一常量模块（`1360` / `980` 等）并修正 `workbench.ts:292/1244` 的过期 `1280px` 注释与 `:287` 的过期 R4-2/R4-3 占位注释；
   - 将 3581 行 `workbench.css` 拆分为 7 个原生 CSS 文件，由 `styles/index.css` 统一 `@import`；严格保持全 `*` `backdrop-filter === 0` 与 0 `.scene-wash`/`.grain`。
2. **统一三份 `formatSigned` 与焦点陷阱**：
   - 合并 `OscilloscopeDock.tsx`、`DetachedOscilloscopeApp.tsx`、`format.ts` 三份格式化实现，统一零值符号规则并补单测；
   - 抽出 `useFocusTrap` hook 统一 `SelfTestModal.tsx` 与 `SweepModal.tsx`（统一 selector、焦点恢复，并修复 `SweepModal` 在 `onMount` 与 `createEffect` 重复 focus 两次的隐患）。

#### W1-2｜业务规则下沉 + 参数单源化（前置 `B-3` + 改进版 `A-2`）

> **顺序校准说明**：先做业务规则下沉，再重构 `LeftPanel`，避免把跨字段配平逻辑硬塞进滑块声明表。

1. **业务规则下沉至 `domain/rules/` 并补纯函数单测**：
   - 场地/工况切换与配平联动（原 `LeftPanel.tsx:109-128` 及 `speedKph`/`targetLatG` 的 `onInput` 联动 `:919-952`）；
   - 机械/气动平衡判定（原 `RightPanel.tsx:27-38`）；
   - 前轴载荷占比计算（消除 `TopBar.tsx:38-42` 与 `RightPanel.tsx:47-50` 重复实现）；
   - 播放倍速步进与循环（原 `TopBar.tsx:44-59`）；
   - 低速扫掠告警判定（原 `SweepModal.tsx:96-100`）。
2. **参数元数据单源化**：
   - 在 `persistence/defaults.ts` 补齐缺失的 **`INPUT_NUMERIC_RANGES`**（`steerDeg: [-18, 18]`、`throttle: [0, 1]`、`brake: [0, 1]`）；
   - 废弃 `components/format.ts` 中重复的 `PARAM_DEFAULTS`，默认值一律从 `RIG_DEFAULTS`（或当前 `CHASSIS_PRESETS`，见第 8 节决策）派生；
   - 建立统一参数元数据表（`id`、`param` 别名如 `steer`/`friction`、`layer`、`min/max/step`、`format`、`isPercent`、`resetLabel`、`marksCustomChassis` 等），使用轻量 `<BoundParamSlider>` 包装组件保留清晰的 section 与 `.split-2` 布局语义，将 `LeftPanel.tsx` 从 1345 行压至约 500 行。

#### W1-3｜示波器 Controller / View 统一（校准版 `A-1`）

> **设计校准说明**：副屏运行在独立 Tauri WebviewWindow（独立 JS 堆），天然需要本地状态镜像；问题在于传输/镜像状态与 JSX 混写，且副屏功能已发生漂移（仅 3 项 KPI、无缩放按钮、无事件胶囊、无摩擦圆利用率%），同时副屏每次 `live-batch` 均**无节流**调用 `computeSeriesSummary`。

1. **拆分副屏控制器**：从 `DetachedOscilloscopeApp.tsx` 抽出 `detached-osc-controller.ts`，承接二进制 `ipc::Channel` 帧、`OscilloscopeSeries`、渲染器生命周期与控制回传，并**补齐与 `replay/controller.ts:228-243` 等价的摘要计算节流**。
2. **定义统一 `OscilloscopeViewModel`**：让主窗 `replay/controller.ts` 与副屏 `detached-osc-controller.ts` 输出同一只读视图协议。
3. **抽出共享 `OscilloscopeView.tsx`**：
   - 通过 `variant`（`'dock' | 'detached'`）与参数化 `ids` 保留主窗全部契约 id（`#oscDock`、`#oscWaveformCanvas`、`#oscFrictionCanvas` 等）与副屏 id；
   - 按第 8 节拍板结果统一副屏功能集（全功能对齐或显式 `compact` 模式），并补齐副屏 canvas 与 tablist 的无障碍属性（原 `UI-F10`）。

#### W1-4｜`workbench.ts` 克制拆解（修正版 `B-1`）

- 鉴于 `replay/controller.ts`（1278 行）与 `sweep/controller.ts`（1208 行）已独立，不强拆 6 个相互引用的 slice，优先抽离 4 块边界最清晰的模块：
  1. `viewport-input.ts`：迁出 `bindViewportInteractions()`（~150 行纯指针/滚轮/焦点释放逻辑），补独立 DOM 事件单测；
  2. `telemetry-store.ts`：迁出 60 Hz 遥测信号定义、`createCornerSignals` 与 `syncTelemetryFromBuffers()`；**铁律：保持原 `batch()` 与零堆分配路径，绝不套响应式 Proxy**；
  3. `layout-store.ts`：迁出断点、左右面板互斥与移动抽屉状态；
  4. `webgpu-probe.ts`：迁出 `evaluateWebGpuAdapterInfo` / `detectSoftwareGpuFallback`。
- `workbench.ts` 收敛为 ~800–1000 行的主编排层；所有 B-0 快照与 `workbench-store.test.ts` 零改动通过。
- *关于原 `B-2`（Context 注入）*：明确在 SolidJS 中传 `store` 引用**不会**引起粗粒度重渲染；仅在确实需要为组件补充独立挂载测试时，再以轻量 Context 提供领域 slice 访问器，不作为性能项强推。

#### W1-5｜`apps/web/src/` 四域纯目录归位（单独 `git mv` 提交）

- 在 W1-1～W1-4 全绿稳定后，单独做一次纯文件移动与路径更新提交（不混入任何逻辑修改），消除 `runtime.ts` 与 `runtime/` 同名并存问题；
- 保持 `apps/web/src/index.ts` 与 `apps/web/src/main.tsx` 对外导出不变，同步更新 `apps/web/test/*.ts` 相对路径。

### Wave 1 实际收口实绩（9 commits：`8a0203e..f115da1`）

- **W1-1（`674c0cc`、`19a1609`、`def47a3`）**：将 3,581 行 `workbench.css` 拆分为 7 个原生 CSS 文件（`tokens`、`base`、`layout`、`panels`、`oscilloscope`、`modals`、`responsive`）由 `styles/index.css` 聚合；13 处裸 `z-index` 收敛为 `--z-*` token，清零 7 组死规则、冗余 `load-label` 与重复 CSS 导入；新增 `breakpoints.ts`、`useFocusTrap.ts`、统一格式化实现与 `ui-utils.test.ts`（479 行）。
- **W1-2（`9763dd5`、`3671cdd`、`def47a3`）**：抽离 5 个纯业务规则模块至 `domain/rules/`（`condition-trim`、`balance`、`axle-load`、`playback-rate`、`sweep-warning`）并新增 `domain-rules.test.ts`；在 `defaults.ts` 补齐 `INPUT_NUMERIC_RANGES`，建立 `param-metadata.ts` + `<BoundParamSlider>` 并移除重复 `PARAM_DEFAULTS`，`LeftPanel.tsx` 由 **1,345 行压至 670 行**；落地双击 `spec` 滑块按当前所选底盘预设恢复默认（`custom` 时回退 `modern`）。
- **W1-3（`054bc7e`、`2dff348`、`def47a3`）**：抽出 `detached-osc-controller.ts`（补齐 `160 ms` 节流摘要刷新，配 611 行单测 `detached-osc-controller.test.ts`）与统一只读 `OscilloscopeViewModel`；抽出共享 `OscilloscopeView.tsx` 统一主副屏视图（`OscilloscopeDock.tsx` 605→164 行、`DetachedOscilloscopeApp.tsx` 619→47 行），按 **D-4 选项 A** 完成副屏全功能对齐并补齐 `UI-F10` 无障碍属性。
- **W1-4（`763a2f1`、`def47a3`）**：从 `workbench.ts` 抽离 `viewport-input.ts`（配 609 行单测 `viewport-input.test.ts`）、`telemetry-store.ts`、`layout-store.ts`、`webgpu-probe.ts` 4 个模块，`workbench.ts` 由 **2,098 行压至 1,384 行**（`def47a3` 接线后终态 1,386 行）；完整保留零堆分配 `batch()` 遥测热路径，实测 `fs01-ui-telemetry` 为 **`0.085 ms`（median）/ `0.33 ms`（p95）**（优于 `v5.4` §13 `<= 0.15 ms / <= 0.35 ms` 门禁）。
- **W1-5（`f115da1`）**：纯目录归位提交执行 **56 次 `git mv`**，建立 `apps/web/src/{runtime,domain,platform,ui}/` 单向四域分层，彻底消除 `runtime.ts`/`runtime/` 重名冲突并保持 `index.ts`/`main.tsx` 对外导出不变。
- **门禁与视觉验收**：Wave 1 全量 `typecheck` / `test` / `build`、`ci:r4:*`、`ci:r5:*` 及 `npm run docs:capture` 17 张次世代截图视觉回归全绿。

### Wave 1 退出门禁

```bash
pnpm -r typecheck && pnpm -r test && pnpm -r build
npm run ci:r4:workbench
npm run ci:r4:oscilloscope
npm run ci:r4:sweep
npm run ci:r5:pwa
npm run ci:r5:desktop
npm run docs:capture
```

额外验收指标：
- `fs01-ui-telemetry` 仍满足 `median <= 0.15 ms`、`p95 <= 0.35 ms`；
- 17 张次世代预览图逐张视觉比对无异常回归；
- B-0 快照与 DOM 契约单测全绿。

---

## 5. Wave 2｜渲染器与示波器核心包内部解耦（按需触发）

> **触发时机**：准备实施 [`DESIGN.md`](../../DESIGN.md) §23.4（插件化渲染预设与后处理管线）或扩展新图表视图时启动；若目标仅为日常维护瘦身，可在 Wave 1 后直接收口。
> **外部契约**：`packages/renderer/src/index.ts` 与 `packages/oscilloscope/src/index.ts` 对外导出签名 **100% 保持兼容**。

### W2-1｜`packages/renderer` 胖文件模块拆解

| 原文件（行数） | 拆分方案 | 收益 |
| --- | --- | --- |
| `engine.ts`（2425） | 抽离 `engine/backend.ts`（WebGPU/WebGL2 探测、重试、Context Loss 恢复与优雅销毁）、`engine/lights.ts`（`createSceneLights` 与阴影 draw call 统计）、`engine/projection.ts`（`projectWorldPointToScreen` 与有限性校验），`engine.ts` 退回主场景协调器 | 隔离 WebGPU 后端初始化复杂度与逐帧渲染循环 |
| `postprocessing.ts`（1581） | 拆分为 `postprocessing/{pipeline.ts, passes.ts, presets.ts}` | 直接承接 §23.4 插件化渲染预设扩展口 |
| `suspension.ts`（1643） | 拆分为 `suspension/{geometry.ts, links.ts, torsion-visuals.ts}` | 隔离三层扭转可视化与连杆几何更新 |
| `venue.ts`（1294） | 拆分为 `venue/{rig-platform.ts, proving-ground.ts, markings.ts}` | 隔离七柱倾斜台与开阔试验场两套场地构建 |

### W2-2｜`packages/oscilloscope` 算法与 WebGL2 渲染解耦

| 原文件（行数） | 拆分方案 | 收益 |
| --- | --- | --- |
| 公共底座 | 新增 `webgl/context-lifecycle.ts` | 收口 `waveform.ts`、`carpetPlot.ts`、`frictionCircles.ts` 三处重复实现的 `getWebGL2Context` / `attachContextLifecycleListeners` / Context Loss 重置逻辑 |
| `waveform.ts`（1994） | 拆分为 `waveform/{math.ts, shaders.ts, gpu-cache.ts, renderer.ts}` | 坐标映射、缩放平移、轴刻度算法脱离 WebGL2，支持纯单测 |
| `carpetPlot.ts`（1999） | 拆分为 `carpet/{metrics.ts, colormap.ts, marching-squares.ts, renderer.ts}` | 指标注册表、色带 LUT、Marching Squares 等高线独立成纯模块 |
| `frictionCircles.ts`（1273） | 拆分为 `friction/{state.ts, shaders.ts, renderer.ts}` | 统一渲染器风格与生命周期管理 |

### Wave 2 退出门禁

```bash
pnpm -r typecheck && pnpm -r test && pnpm -r build
npm run ci:r3
npm run ci:r4
npm run docs:capture
```

重点校验：R3 20 轮销毁/重建 `0` 显存与监听器泄漏、示波/热力图 CPU `p95 <= 2.0 ms`、`canvas2dTextureUploads === 0`。

---

## 6. Wave 3｜Rust 物理核与 WASM 层模块目录化（可选，最低优先级）

> **触发时机**：仅在正式启动 [`DESIGN.md`](../../DESIGN.md) §23.1（后轴 LSD、车高敏感气动/海豚跳、轮胎热衰退、多体柔度）之前执行。
> **不可退让铁律**：**仅做纯 Rust 模块目录化搬运（`foo.rs` → `foo/mod.rs` + 子文件），严格禁止修改任何数学公式、迭代顺序、浮点加乘结合顺序、公开 `pub` 符号及 `v5.4` 二进制布局**；保持 `unsafe_code = "forbid"`。

### W3-1｜`crates/fs01-wasm` 模块化

- `src/instance.rs`（3563 行）→ `src/instance/{mod.rs, error.rs, json_helpers.rs, sample_ring.rs, replay.rs, sweep.rs, tests.rs}`；
- `src/replay_codec.rs`（2426 行）→ `src/replay_codec/{mod.rs, header.rs, binary.rs, csv.rs, tests.rs}`。

### W3-2｜`crates/fs01-physics` 模块化

- `src/suspension.rs`（3378 行）→ `src/suspension/{mod.rs, geometry.rs, kinematics.rs, jacobian.rs, rocker.rs, solver.rs}`；
- `src/dynamics.rs`（3040 行）→ `src/dynamics/{mod.rs, state.rs, quat.rs, contact.rs, forces.rs, step.rs}`；
- `src/wire.rs`（2647 行）、`src/trim.rs`（2162 行）、`src/replay.rs`（2140 行）按开发触达顺序按需拆分，不在无需求时全量硬拆。

### Wave 3 退出门禁

```bash
cargo test --workspace
cargo clippy --workspace --all-targets
npm run ci:parity
npm run ci:wasm
npm run ci:wasm:browser
npm run ci:r5:desktop
```

核心判据：`fs01-parity-cli` 全部 7 项命令（含六组黄金对拍 `3,404,178` 项比较）保持 **0 分歧**。

---

## 7. 明确不建议做的事

1. **不要重写顶层目录或重命名 workspace 包**：当前 DAG 已无环，改包名只制造路径与脚本雪崩。
2. **不要把 `apps/desktop/src-tauri` 强并进根 `Cargo.toml`**：会拖慢日常物理核 `cargo test` 并冲突 release profile。
3. **不要触碰 `packages/asset-pipeline/src/legacy-geometry/`**：除非彻底弃用离线程序化几何改走外部 Blender GLB。
4. **不要迁移 CSS Modules / Tailwind 或更换 SolidJS**：现有全局 CSS + token 化分文件已足够清晰，且直接兼容 `backdrop-filter` 门禁。
5. **不要做全量 i18n 文案抽离（原 `C-2`）**：`DESIGN.md` §23 冻结的 `0.9.0+` 规划无多语言需求，提前抽 400+ 中文字符串会显著劣化 JSX 可读性。
6. **不要把全部 DOM `id` 迁移成 `data-testid`（原 `C-4`）**：大量 `id` 同时承载 `<label for>` 与 `aria-controls` 无障碍语义，配合 W0-3 契约守卫单测即可，投入产出比远高于通改所有验收脚本。

---

## 8. 架构决策与落地状态（已拍板并收口）

以下 4 项核心决策及 1 项微决策均已拍板并在 Wave 0 + Wave 1 中落地：

| 编号 | 决策项 | 选项 | 采纳与落地状态 |
| :---: | --- | --- | --- |
| **D-1** | **重整终局目标** | A. 只做 **Wave 0 + Wave 1**（仓库清爽 + UI 减债，拿到 ~80% 收益）<br/>B. 一路做完 **Wave 0–2**（同时为 `0.9.0+` 渲染扩展铺路）<br/>C. 全量 **Wave 0–3** | **已采纳选项 A**：阶段性止损于 **Wave 0 + Wave 1**（均已完成验收收口）；**Wave 2 / Wave 3 保持按需冻结**，留待 `0.9.0+` 渲染或物理扩展触发 |
| **D-2** | **`archive/v0.8.0-legacy/` 处置** | A. 打 Git tag 封存后从 `main` 移出<br/>B. 保留目录，仅通过 `.rgignore`/工具排除 | **已采纳选项 A（W0-1 已落地）**：已创建附注只读标签 `archive/v0.8.0-legacy`（指向 `7bf1984`）并从 `main` 移除 62 个归档文件（`6b77157`、`8672dd6`） |
| **D-3** | **`apps/web` 运行时分层** | A. 方案 **1A**：`apps/web/src/` 内分四域，零新增包<br/>B. 方案 **1B**：抽出独立 `@fs01/runtime` 包 | **已采纳选项 A / 方案 1A（W1-5 已落地）**：经 56 次 `git mv` 完成 `apps/web/src/{runtime,domain,platform,ui}/` 四域归位，零新增 workspace 包（`f115da1`） |
| **D-4** | **副屏示波器功能口径（W1-3）** | A. 对齐主窗完整功能（6 项成绩单 + 缩放 + 利用率徽标 + 事件胶囊）<br/>B. 保留精简模式（通过 `OscilloscopeView` 的 `variant="compact"` 显式表达） | **已采纳选项 A（W1-3 已落地）**：通过共享 `OscilloscopeView` 完成副屏全功能对齐与 `UI-F10` 无障碍补齐，彻底消除主副屏漂移（`054bc7e`、`2dff348`） |

> 附带微决策（W1-2，**已采纳并落地于 `3671cdd`**）：用户选中 `lightweight` 轻量化短轴预设后，双击 `spec` 滑块恢复默认时已改为**跟随当前底盘预设值**（`custom` 时回退 `modern`）。

---

## 9. 施工与回滚纪律

1. **单波次、小步合入**：每个编号任务（如 `W0-2`、`W1-1`、`W1-2`）对应一个独立可审阅的提交或 PR，禁止把多个子任务打包成一个难以二分定位的大提交。
2. **重命名与改逻辑分离**：目录搬迁（如 `W1-5`、`W2-1`、`W3-1`）单独提交，避免 diff 淹没逻辑变更。
3. **最终全量总验**：每个 Wave 收口时至少执行对应退出门禁；全流程收口执行根 [`package.json`](../../package.json) 完整 `npm run ci && npm run docs:capture`。
