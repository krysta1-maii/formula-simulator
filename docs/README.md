# Formula Simulator 文档索引

本索引按**权威层级与时效**管理全仓文档：

- **根目录**：[`README.md`](../README.md)（项目总览与快速开始）、[`DESIGN.md`](../DESIGN.md)（物理与架构总纲，至 `v0.15.1`）
- **`docs/ci.md`**：[`CI 流水线、本地门禁与发版校验手册`](ci.md)
- **`docs/plan/`**：现行权威跨语言契约、底层架构总纲与 `v0.9.0`–`v0.15.1` / `v1.0+` 执行主册
- **`docs/review/`**：`v0.9.0`–`v0.15.1` 实测基线、首帧调查与硬件 GPU 验证证据、问题追踪台账与独立代码审查报告
- **`docs/design/`**：`v0.9.0+` 工作站交互原型与 13 张官方截图人工审阅规范
- **`docs/assets/`**：13 张 `1440×900`（含 1 张工程海报）官方高清预览图，由 `npm run docs:capture` 自动采集
- **`docs/archive/`**：只读历史归档（`v0.8.0/` 次世代重构过程档案与 `0.2.0`–`0.7.0` 单文件时代档案；旧单文件源码封存于 Git 标签 `archive/v0.8.0-legacy`）

> **当前主线基线（`v0.15.1`）**：在 `v0.15.0` 呈现生命周期状态机与 `v0.14.1` 物理真值/协议 `3.0` 冻结基线之上零触碰物理载荷，按 [`docs/plan/v0.15.1-remediation-plan.md`](plan/v0.15.1-remediation-plan.md)（`PR-1`–`PR-4` + `79bdf1a` 已全量交付 ✓，主理人签收 2026-12-15）闭环 `@fs01/renderer` 同尺寸 `resize()` 守卫 / 单调 `submittedRenderSeq` + `device.lost` 竞速 + WebGL2 退避栅栏看门狗（彻底清退 `MessageChannel` 轮询债 `1 -> 0`）/ `precompileGen` 与 `compileAsync` `try/finally` 及 `trackTimestamp` 隔离 / `postProcessing.render()` `nodeFrame.update()` / `isFallbackAdapter` 透传、决策 2 方案 A `sweep -> rig` 动静分治 + `paint-commit.ts` 双 `rAF` 降级与异常清理 + UI 覆盖层净空避让与 `.rig-cam-bar` 层叠恢复、决策 1 Tauri `lib.rs` 12 s `Condvar::wait_timeout_while` 启动看门狗 + `StartupWindowReveal` 主线程原子锁存与 `spawn_to_window_revealed_ms` + `main.tsx` 启动收口，并按决策 3 方案 A 在 Windows RTX 5070 Ti 实机完成 3/3 零丢帧真亮窗探针与未插桩硬 GPU 重标定（`APP_READY_P95_LIMIT_MS = 2800 ms`、`WARM_RELOAD_HW_GPU_APP_BUDGET_MS = 2000 ms`，证据见 [`review/evidence/v0.15.1-first-frame-verification/README.md`](review/evidence/v0.15.1-first-frame-verification/README.md)）；持续维持 **15 项生产 `APP_COMMANDS`**、12 项精简 `fs01-wasm` 导出、`87 × f64` 遥测、L1（20 项）/ L2（42 项）/ L3（`golden/canonical-v1` `14/14` `FS02` v3 + 闭环 `FS01RPL6 3.0` + 29 项协议负例）与 **31/31** 内置物理自检全通。

---

## 1. 核心入口、权威契约与工程手册

| 文档 | 用途 |
| --- | --- |
| [根 README](../README.md) | `v0.15.1` 桌面工作站总览、环境与构建说明（Node LTS `>=24.0.0 <27` / `.nvmrc` `24.22.1`）、标准 `vite preview` vs `build:harness` 与 Tauri v2 桌面单宿主入口、交互说明、Windows / Linux 验证矩阵与 13 张预览图 |
| [DESIGN](../DESIGN.md) | 总体物理与软件架构基线：§1–19 初版基线、§20 刚体与同轴扭杆动力学、§21 五层实验台裁决、§22 `v0.8.0` 次世代落地架构、§23 高阶扩展口冻结、§24 `v0.9.0` 桌面工作站、§25 `v0.10.0` 双状态机与播控、§26 `v0.10.1` 质量加固与 `v0.10.2` 渲染图层修复、§27 `v0.11.0` 三状态机正交化与第一性原理底座、§28 `v0.12.0` 新三层物理校准基线与三维 U 型因果传导、§29 `v0.12.1` 深度审阅 166 项缺陷全闭环与组合根解耦、§30 `v0.13.0` / `v0.13.1` 桌面单宿主双核收敛与五包 `Lock 1` & `Lock 10` 交付记录、§31 `v0.14.0` 三大状态不变量、马尔可夫同源配平、`driver.rs` 局部旋量试车手、异步硬件可行域、无损自描述扫掠与 `episode/` 拆分交付记录、§32 `v0.14.1` 深度审查整改、闭环控制律加固、协议 `3.0` 升版与双端收口交付记录、§33 `v0.15.0` 呈现生命周期状态机、后处理异步预热与零定时器四分支因果亮窗交付记录、**§34 `v0.15.1` 首帧呈现加固、渲染栅栏修复与硬件 GPU 重标定交付记录**（当前文档版本 `v0.15.1`） |
| **[下一代跨语言施工契约 v5（含 `v6`、`FS02 v3` 与 `FS01RPL6 3.0` / `v5.12 / v0.15.0`）](plan/contracts.v5-nextgen.md)** | **唯一权威跨语言契约（生效中）**。冻结 `PhysicsInputV1`（含 `DriverSpecV1`）、单源机构几何、`144+30` 实时帧、`87 × f64` 100 Hz 遥测、协议 `3.0`（`FS02` v3 与 `FS01RPL6 3.0` `fs01.contracts.v0.14`）、v3 无损扫掠帧、硬件可行域截面、镜头 14 锚点/播控契约、离线资产线与 Tauri 混合宿主规则 |
| **[CI 流水线、本地门禁与发版校验手册](ci.md)** | GitHub Actions 工作流拓扑（并发控制、缓存策略、4 组 Job / 5 路并行矩阵与 `.gitattributes` LF 检出约束）、根 `package.json` 全部 `ci:*` 脚本分层、本地三维资源感知 DAG 并行编排（`ci` / `ci:serial`）、分层 Vitest 与 `bench:glb` 基准治理、归档安全 `ci:docs` 守卫、Windows / Linux 桌面打包校验与 `Lock 1`–`Lock 11` 门禁映射 |
| [`crates/fs01-wasm` 说明](../crates/fs01-wasm/README.md) | Rust→WASM 精简微核构建流程（`512 KiB` 体积守卫与 Node 冒烟）与 12 项微核/离线测试规范导出接口（协议 v6、`FS02` v3 / `FS01RPL6 3.0`、硬件可行域、单源激励预映射、输入哈希、Episode 分片求解与 31 项自检；6 项扫参导出与 `run_preset_comparison` 锁定于 29 项禁止清单，双参扫掠全量收归原生 Rust Rayon） |
| [`packages/asset-pipeline` 说明](../packages/asset-pipeline/README.md) | 离线资产烘焙（1 `.glb` + 14 `.ktx2` + 1 `studio-env.bin` + 1 `manifest.v1.json`，共 17 项受控产物）、`fs01-zlib.wasm` 跨 Node 主版本基线硬 `SHA-256` 确定性与校验入口 |

---

## 2. 现行桌面工作站与演进文档（`v0.9.0` – `v0.15.1` & `v1.0+`）

| 文档 | 状态与范围 |
| --- | --- |
| **[FS-01 `v0.14.1` 深度审查整改、闭环控制律加固与双端终验施工计划（衔接 `/correct` 与 DAG CI 重编排）](plan/v0.14.1-remediation-plan.md)** | **`v0.14.1`（`PR-1`–`PR-5` 已全量交付 ✓，主理人签收 2026-12-14）**。承接 `v0.14.0` 审查终报剩余 23 项整改，分 5 个 PR 依次闭环物理控制律修复（`d7e8dca`：外生制动切油与锁存 `v_star`、`steer_releases`、`wrap_pi`、真纵坡直道配平、8 轮胎松弛驻留与 `static_solver`/`feasibility` 去重）、`DriverRegulator::latch_boundary` 边界缓存优化与 `<= +5%` 门限（`65fc884`，步均开销 `-4.269%`）、协议 `3.0` 清晰升版与 14 场景单次 L3 统一重签（`ed808bf`）、`apps/web` 异步可行域/真 SHA-256 哈希/状态机收口与 `APP_COMMANDS` `16 -> 15` 精简（`fd9471d`），以及 `v0.14.1` 原子升版、文档与 13 张官图刷新、DAG `npm run ci`（`93d30ad`）、两项远端 CI 加固（`f798d75`、`2338478`）、远端 GitHub Actions 5/5 全绿（Run `49229310117`）、Windows RTX 5070 Ti 硬件 GPU 实测（`p95Ms = 0.534 ms`）、本机 `cargo-xwin` NSIS 正式包核验与主理人终审签收 |
| **[Formula Simulator · FS-01 `v0.14.0` 逐阶段只读代码与纪律审查及深度定性终报（2026-12-14）](review/v0.14.0-code-review-2026-12-14.md)** | `v0.14.0`（`efd3e8a..28ed4eb`）7 阶段只读代码/纪律审查 + 5 路 `Gemini 4 Carbon (High)` 深度复核与 `2fe9927` 接棒对账终报（**2 类 P0 走捷径 + 44 项确证问题/债务**，其中 21 项已由 `/correct` 与 DAG CI 重编排闭环，剩余 23 项归入 `v0.14.1` 整改台账） |
| **[FS-01 本地全量 CI 段内多核化与 DAG 并行重编排施工计划](plan/ci-parallel-orchestration-plan.md)** | **`PR-1`–`PR-3` 已交付 ✓**。在不削弱测试断言、保持 16 项二进制资产 `SHA-256` 逐字节全等与云端 GitHub Actions 拓扑不变的前提下，分 3 个 PR 完成 `@fs01/asset-pipeline` 有界线程池确定性烘焙（`FS01_ASSET_JOBS`）与 `fs01-wasm` 双路并行优化、`FS01_R4_DIST_DIR` 夹具产物目录隔离与 `ci:r3:browser` 单站点双槽并发会话，以及 `tools/run-ci-parallel.mjs` 三维资源感知 DAG 编排器（切换 `npm run ci`、保留 `npm run ci:serial`）、`shouldReuseExistingReleaseBinary` 新鲜编译守卫与 `default.toml` 内存快照幂等恢复 |
| **[FS-01 `v0.14.0` 架构理顺、马尔可夫同源配平与试车手闭环施工计划](plan/v0.14.0-architecture-realignment-plan.md)** | **`v0.14.0`（`PR-1`–`PR-7` 已交付（待人工签收）；硬件 WebGPU 计时/销毁与 Windows NSIS 物理真机安装器验收在 Linux WSL2 环境下标记为外部延期）**。确立硬件构型不变量、马尔可夫同源零激励驻留不变量与单一原子输出快照三大边界，分 7 个 PR 完成运行时安全与 WebGPU 销毁排空、热图套用守卫与对比挂起解锁、硬件可行域解绑与异步可取消双宿主通道、删除 `trim.rs` 平行力学与 `Sim` 历史锁并确立严格 `0.250 s` 驻留、新增 `driver.rs` 局部旋量试车手调节器与清退 925 行前端影子物理、原子 `SolvedEpisodeSnapshot` 同源零重算导出与无损 v3 扫掠/自描述 Parquet 归档，以及 `episode/` 四子模块拆分、分层 Vitest / `bench:glb` 门禁治理与 `v0.14.0` 全量终验 |
| **[FS-01 全界面加载态与切换过渡反馈施工计划](plan/ui-transitions-execution-plan.md)** | **`PR-1`–`PR-3` 已全量交付 ✓**。闭环 [`docs/TODO.md`](TODO.md) 第 2 项，落地冷启动双段式零遮挡揭幕、纯合成器 `LoadingSpinner` 与 `150/220 ms` 防闪烁滞回原语、画质/海报/工作区目标信号即时提交加单帧让步刷入调度，以及全工作台 `Suspense` 与异步操作内联转圈接线及 6/6 无头 Chrome 门禁收口（`47/47` 单测 `286/286` 全通、生产构建 `assets/*.js` `+10,479 B` / `assets/*.css` `+4,034 B`、`docs:capture` 13/13 零遮罩残留） |
| **[FS-01 `v0.13.1` 修复工程与双端收口施工计划（衔接 `/correct` 结构化治理）](plan/v0.13.1-remediation-plan.md)** | **`v0.13.1`（`Step 0` + `PR-1`–`PR-4` 已全量交付 ✓）**。闭环 `direct-wasm` 自适应分片与内存 `.csv` 零重算直出、扫参帧边界校验、`HARNESS_ENABLED` 默认剥离生产 `__FS01_*` 与 `HttpDevNativeSweepRunner`、Tauri CSP 收紧与双端生产二进制无后门扫描、GitHub Actions Node 24 原生锁定 SHA 升级与 5 项远端 CI 加固、跨包 684 项死导出清扫与五包 `Lock 1` / `Lock 10` 架构锁、`v0.13.1` 原子升版与资产 `sourceHash` 同步，以及远端 GitHub Actions 5/5 全绿（Run `48761262325`）、本机 Rust `1.100.1` 交叉构建与 Windows 物理真机自愈终验签收 |
| **[FS-01 桌面单宿主收敛施工计划（保留精简 WASM，移除 PWA 与 Web Worker 池）](plan/tauri-slim-wasm-execution-plan.md)** | **`v0.13.0`（`PR-1`–`PR-5` 已全量交付 ✓）**。冻结 Tauri 桌面单宿主（Windows NSIS + Linux `.deb`）与双核零重叠边界，剥离 PWA、macOS `.dmg`、6 项 WASM 扫参导出、`SweepWorkerPool`、全部业务 Web Worker RPC、`SharedArrayBuffer` 与 COOP/COEP，接入无头 Chrome 原生 Rayon `0x01`/`0x02` 二进制扫参桥接并焊死永久 `Lock 9` 防回潮锁 |
| **[FS-01 `v0.12.1` 代码审阅整改、治病型解耦与 `pstack` 工程治理分阶段施工计划](plan/v0.12.1-remediation-plan.md)** | **`Stage 1`–`Stage 4` 已全量交付 ✓（166/166 缺陷 + 23 处死代码全闭环）**。冻结七项跨阶段裁决与六大底层共享工程抽象，依次闭环前端测试底座通电归真与三大急诊、`WorkstationSourceMode` 总档位锁、物理单流水线并轨与一次性 `canonical-v1` 四宿主封签、3D 单源尺寸与品牌时间基、生产包剥离烟雾后门与架构锁钢钉，以及 `workstation.ts` 纯组合根物理瘦身与次级重视图 `lazy()` 分包 |
| **[Formula Simulator · FS-01 `v0.12.0` 全面深度代码与工程审阅报告（2026-12-10）](review/v0.12.0-code-review-2026-12-10.md)** | `v0.12.0`（`fc15f72`）16 路 Wave-1 并行审阅 + 5 路 Wave-2 Live 源码交叉核验终账（**2 P0 + 60 P1 + 104 P2 = 166 项** 确证缺陷 + 23 处零调用死代码 + 15 组实测门禁矩阵，对应 `v0.12.1` 整改总账） |
| **[FS-01 `v0.12.0` 新三层物理校准基线与三维机构-车体-轮胎 U 型传导施工计划](plan/v0.12.0-execution-plan.md)** | **`M1`–`M4` 已全量交付 ✓**。承接 `physics-truth-and-coupling-design.md`，落实现行源码四处断层审计与共轭分析力学账本、Wolfram Engine 离线真值卷与 `fs01-parity-cli` L1/L2/L3 校验器、`v0.8.0` 遗产与 `js-sys`/`fdlibm` 清退、U 型回路传导闭合（含摩擦自锁预检与 30 项自检精炼）及 Web/Node WASM ↔ Tauri Native `FS02` 逐字节 `SHA-256` 全等门禁 |
| **[物理真值新校准基线与三维机构-车体-轮胎传导补齐设计共识](plan/physics-truth-and-coupling-design.md)** | **`v0.12+` 架构设计底稿（已定稿共识）**。确立「`6+4` 自由度 + U 型五步因果回路」物理边界、退役 `v0.8.0` HTML 遗产与 `fs01-math` V8 模拟层、补齐三维机构雅可比速度-虚功共轭传导与倾斜车轮圆盘/外倾/阿克曼极简接地接口，以及基于 Wolfram Engine 离线裁判的 L1/L2/L3 三层校准基线 |
| **[Formula Simulator `v0.11.0` 全面施工审阅报告（2026-12-09）](review/v0.11.0-code-review-2026-12-09.md)** | `v0.11.0` 蜂群五路独立第一性原理审阅、12 项实测门禁与 live 源码核验终账（**0 P0 / 26 P1 / 46 P2**，含 6 项 `v0.10.1` 回归矩阵与三波次整改路线；前期静态初稿已归档至 [`archive/review/v0.11.0/`](archive/review/v0.11.0/v0.11.0-code-review-2026-12-09-static-draft.md)） |
| **[FS-01 `v0.11.0` 三状态机正交化、第一性原理物理底座与 UI 状态对齐施工计划](plan/v0.11.0-execution-plan.md)** | **`M0`–`M6` 已全量交付 ✓**。涵盖协议清退重塑、第一性原理五杆+弹减黑盒内核与内生 $T(u)$、全天球网格实验台与三态镜头引擎、示波器暂态置灰、三大独立状态机与分层缓存、双通道离散滑块与全界面固定目标胶囊重构及门禁收口 |
| **[物理状态机泛函架构与第一性原理悬挂内核设计共识](plan/physics-functional-and-suspension-foundation.md)** | **`v0.11+` / `v1.0` 架构设计底稿（已冻结共识）**。确立物理状态机纯泛函模型、动力学内生收敛周期时长 $T(u)$、零历史兼容正交输入空间、「外侧五杆导向 + 中轴面可移弹减黑盒」第一性原理悬挂几何底座、三层剪枝与松手/直输离散提交可行域显影及三级前缀缓存策略 |
| **[镜头状态机、播放控制状态机与 UI 状态对齐设计共识](plan/camera-playback-and-ui-alignment-design.md)** | **`v0.11+` / `v1.0` 架构设计底稿（已冻结共识）**。确立三状态机正交隔离铁律、全天球坐标网格实验台与镜头状态机三态物理到位对齐/三层边界剪枝、整车 6 向 + 8 微距检视库、播放控制状态机（含不可行暂态置灰挂起）及全界面固定目标胶囊对齐规范 |
| **[FS-01 `v0.10.1` 代码审查整改与工程真值加固施工计划](plan/v0.10.1-remediation-plan.md)** | **`WP-1`–`WP-6` 已全量交付 ✓（35/35 闭环）**。冻结 9 项跨模块边界裁决（`FS01RPL5 v1.1` 去重与 `6,001` 帧、台架负行程凹槽、PWA 两代哈希缓冲、原子写盘等）与 16 项全量门禁终验数据 |
| [Formula Simulator `v0.10.0` 代码审查报告（2026-12-07）](review/v0.10.0-code-review-2026-12-07.md) | `v0.10.0` 全栈独立代码审查基线记录（**8 P1 + 24 P2 + 3 P3 = 35 项**，对应 `v0.10.1` 整改账本） |
| **[FS-01 `v0.10.0` 双状态机解耦与统一过程播控重构施工计划](plan/v0.10.0-execution-plan.md)** | **`M0`–`M5` 已全量交付 ✓**。确立 `PhysicsEpisodeMachine`、`ViewportObserverMachine`、`TimelineTransportController` 与 `FS02` `EpisodeBundleV1`，根除 `E_BUSY` |
| [v0.9.1 手动测试问题记录与根因分析（2026-12-07）](review/v0.9.1-manual-test-issues-2026-12-07.md) | `ISSUE-01` / `ISSUE-02`（`v0.9.2` 闭环）与 `ISSUE-03`（`v0.10.0` 闭环）根因核实与闭环追踪台账 |
| **[`v0.9.0` 产物体积与运行时帧耗时实测基线表](review/v0.9.0-performance-baseline.md)** | **`M6` 终验实测基线档案**。汇总 WASM/Web/离线资产/子包/Tauri `.deb` 体积、`3,404,178` 项 0 分歧对拍与 Web/Desktop 渲染、示波、扫掠实测数据 |
| [FS-01 `v0.9.0` 桌面实验台重塑与多维动力学分析施工计划](plan/v0.9.0-execution-plan.md) | **`M0`–`M6` 已全量交付 ✓**；保留独立异步 3D 烘焙手稿支线 `M-Art`（按需随时执行）与 §1.3 门禁分级治理原则 |
| [FS-01 下一代工作台重塑与功能强化设计方向（立项底稿）](plan/v2-workbench-and-sketch-direction.md) | `v0.9.0+` 产品与交互设计总纲（单一实验台三区工业布局、`#FAF8F2` 手稿体系、双层受力、四边界激励与双预设库） |
| [FS-01 次世代技术路线重构与分阶段施工计划](plan/rust-webgpu-refactor-plan.md) | 底层 Rust/WASM + WebGPU/TSL + 离线资产 + SolidJS + Tauri v2 核心架构总纲（`R0`–`R5` 已完成 ✓，同时作为资产分区契约漂移测试锚点保留） |
| [FS-01 动态实验台演进与分阶段施工计划](plan/f1-test-rig-plan.md) | `P1 (0.5.0)` → `P3 (0.7.0)` → `0.8.0` 物理演进依据，以及后续 `v1.0+`（原 P4：LSD、车高敏感气动图谱、抗俯冲/抗后蹲载荷分流）高阶物理选装蓝图 |

### 2.1 首帧呈现专题调查、生命周期架构设计与施工计划（2026-12-15）

| 文档 | 状态与范围 |
| --- | --- |
| [FS-01 Windows 首帧加载停滞调查报告（2026-12-15）](review/v0.14.1-first-frame-presentation-investigation-2026-12-15.md) | **调查定稿**。三次 Windows 实测、首帧时间线、CPU 画像、跨宿主对照与复现说明；证据归档于 `review/evidence/first-frame-presentation-2026-12-15/`，探针见 `tools/first-frame-probe/`。 |
| **[FS-01 呈现生命周期状态机与零定时器回执架构设计](plan/presentation-lifecycle-design.md)** | **架构设计修订定稿**。确立“呈现真值与等待反馈解耦”和“正向状态零时间推导（`Lock 11`）”两条公理，定义带同帧揭幕事务与休眠故障记忆的六态纯领域 `presentation-machine`、全栈 `PostProcessing` 双遍异步预热 + SMAA 贴图预解码、同步热刷两阶段呈现回执（无 `rAF` 依赖跨后端 GPU 栅栏 + `rAF -> MessageChannel + visibilitychange`）与 Tauri 四分支因果亮窗契约。 |
| **[FS-01 `v0.15.0` 呈现生命周期状态机、后处理异步预热与零定时器过渡施工计划](plan/v0.15.0-execution-plan.md)** | **`v0.15.0`（`PR-1`–`PR-4` 已全量交付 ✓，主理人签收 2026-12-15）**。消解对抗审阅检出的 9 项设计/时序缺陷，分 4 个独立可绿 PR 依次落地纯状态机 + 全栈异步预热/同步热刷/无 `rAF` 栅栏 + `Lock 11` 自检硬化（`PR-1` `cd63010`）、零定时器绘制屏障与两阶段回执/R4 预算校准（`PR-2` `86ce9f3`，压降遗留定时器债 `13 -> 4`）、遮罩移出 underlay 与四层 `z-index` 硬化及退役工作区过渡胶囊（`PR-3` `349d36a`），以及 Tauri 四分支因果亮窗、像素级首帧门禁与 `v0.15.0` 发版收口（`PR-4` `7dc41e7`，Windows RTX 5070 Ti 3/3 探针 `first3d = 1,954–2,070 ms` / `blank3d = 0`、Linux `ci:r5:desktop` 与全量 14/14 DAG `npm run ci` 全绿，主理人已实机复核签收）。 |
| **[Formula Simulator · FS-01 `v0.15.0` 施工深度审阅报告：偷懒做法、捷径绕路与隐蔽缺陷台账（2026-12-15）](review/v0.15.0-code-review-2026-12-15.md)** | `v0.15.0`（`3082be9..eef0af3`）6 路并行只读审计 + 双路对抗复核与源码抽检终报（**1 `CRITICAL` + 14 `HIGH` + 13 `MEDIUM` + 6 `LOW`**，去重 25 项独立问题；含主理人冻结的三项 `v0.15.1` 整改裁决及 `/correct` vs `v0.15.1` 分工总账）。 |
| **[FS-01 `v0.15.1` 首帧呈现加固、渲染栅栏修复与硬件 GPU 重标定施工计划（衔接 `/correct` 4 类结构化防回潮治理）](plan/v0.15.1-remediation-plan.md)** | **`v0.15.1`（`PR-1`–`PR-4` + `79bdf1a` 已全量交付 ✓，主理人签收 2026-12-15）**。承接 `/correct` 4 类结构化防回潮治理（`Step 0`），分 4 个串行 PR 依次交付 `@fs01/renderer` 同尺寸守卫/栅栏令牌/预编译隔离/清退 `MessageChannel` 轮询债（`PR-1` `5d99098`）、决策 2 方案 A 动静分治 `sweep -> rig` 与绘制屏障/UI 覆盖层及三浮层互斥修复（`PR-2` `47a444b` + `79bdf1a`）、决策 1 Tauri 12 s `Condvar` 启动看门狗与 `StartupWindowReveal`/`main.tsx` 启动收口（`PR-3` `eb3a2be`），以及决策 3 方案 A Windows RTX 5070 Ti 实机零丢帧探针与未插桩硬 GPU 重标定（`APP_READY_P95_LIMIT_MS = 2800 ms`、`WARM_RELOAD_HW_GPU_APP_BUDGET_MS = 2000 ms`）、`v0.15.1` 原子升版、13 张刷新官图与全量 14/14 DAG `npm run ci` 全绿（`PR-4` `09f0974`，主理人已实机复核签收）。 |
| **[FS-01 `v0.15.1` Windows 硬件 GPU 首帧验证与未插桩重标定证据（2026-12-15）](review/evidence/v0.15.1-first-frame-verification/README.md)** | **`v0.15.1` 真机实测归档**。归档 Windows 11 + NVIDIA GeForce RTX 5070 Ti 洁净生产包 `fs01-desktop.exe`（`9,165,824 B`）的 3 轮无丢帧双通道真亮窗探针（`3/3 PASS`、`dropped = 0`、`unveilGap = 17 ms`、`blank3d = 0`、`appReady -> first3d = 25–26 ms`、亮窗后 `0 ms` 可见冻结）、10 轮未插桩硬 GPU R5 TTI（`spawnToAppReadyMs p95 = 2457.52 ms`）+ 全链路 E2E，以及 2 轮 Windows 原生硬件 GPU Chrome R4 热重载实测（`1463.0–1516.9 ms` 及如实披露的非启动项 D3D12 交互长任务观测）。 |

---

## 3. 视觉预览图集与设计规范（`docs/assets/` & `docs/design/`）

- **13 张官方桌面工作站预览图（`docs/assets/*.png`）**：`01-overview.png` ～ `17-nextgen-sweep.png`（已移除退役的移动端竖屏 `05-mobile.png`、旧侧视 `11/12` 与室外试验场 `13-proving-ground-braking.png`），全部由 `npm run docs:capture`（[`tools/capture-docs-nextgen.mjs`](../tools/capture-docs-nextgen.mjs)）基于 `apps/web/dist` 在无头 Chrome `1440×900` 下自动采集并校验 PNG 完整性。
- **[桌面工作站截图基线与人工审阅清单](design/ui-screenshot-baseline.md)**：说明 13 张官方截图的重录流程、`tools/ui-screenshot-baseline.mjs`（`save` / `compare` / `restore` / `list`）用法及逐张人工视觉验收清单。
- **[三维工程手稿说明图离线烘焙工作流](design/sketch-plate-workflow.md)**：说明 `npm run sketches:bake`（[`tools/bake-sketch-plates/`](../tools/bake-sketch-plates/bake.mjs)）如何复用物理核闭合帧与 `highPoly` CNC 几何，通过双通道 TSL G-Buffer 超采样产出 11 子系统手稿底图与极简白话矢量标注。
- **[`v0.9.0` 工作站高保真交互原型](design/v0.9.0-workstation-mockup.html)**：三区工业桌面工作站视觉与布局参考原型。

---

## 4. 历史归档：`v0.8.0` 次世代重构、结构重整与旧壳 UI 重做（只读）

以下文档记录 `v0.8.0` 时代 `R1`–`R5` 阶段验收、Wave 0–1 仓库结构重整与旧壳 UI 重做（P0–P5）的完整历史证据，已全量闭环收口并归档至 `docs/archive/v0.8.0/`（不作为当前施工入口）。

### 4.1 `R1 – R5` 阶段报告与整改计划

| 文档 | 归档范围 |
| --- | --- |
| [R1 Rust / WASM 阶段实测报告](archive/v0.8.0/plan/r1-rust-wasm-stage-report.md) · [R1.1 整改计划](archive/v0.8.0/plan/r1.1-remediation-plan.md) | `R1` / `R1.1` 物理核与 WASM 六组黄金 0 分歧交付记录 |
| [R2 离线资产管线阶段报告](archive/v0.8.0/plan/r2-asset-pipeline-stage-report.md) · [R2 审阅报告](archive/v0.8.0/review/r2/r2-review-2026-12-01.md) | `R2` / `R2.1` 离线烘焙、81 组变形矩阵与 `R2-F01`～`R2-F31` 闭环记录 |
| [R3 WebGPU / TSL 渲染管线阶段报告](archive/v0.8.0/plan/r3-renderer-stage-report.md) · [R3 审阅报告](archive/v0.8.0/review/r3/r3-review-2026-12-01.md) · [R3.1 整改计划](archive/v0.8.0/plan/r3.1-remediation-plan.md) | `R3` / `R3.1` 渲染管线交付、零泄漏实测与 `R3-F01`～`R3-F30` 闭环记录 |
| [R4 工作台与示波热力图阶段报告](archive/v0.8.0/plan/r4-workbench-stage-report.md) · [R4 门禁预审](archive/v0.8.0/review/r4/r4-gate-review-2026-12-01.md) · [R4 审阅报告](archive/v0.8.0/review/r4/r4-review-2026-12-02.md) · [R4.1 整改计划](archive/v0.8.0/plan/r4.1-remediation-plan.md) | `R4` / `R4.1` SolidJS 工作台、WebGL2 示波与扫掠交付及 `R4-F01`～`R4-F44` 闭环记录 |
| [R5 桌面端、PWA 与 `v0.8.0` 架构切换阶段报告](archive/v0.8.0/plan/r5-desktop-cutover-stage-report.md) · [R5 门禁预审](archive/v0.8.0/review/r5/r5-gate-review-2026-12-02.md) · [`v0.8.0` 次世代全栈独立审查收口报告](archive/v0.8.0/review/r5/v0.8.0-nextgen-audit-2026-12-02.md) | `R5-0`～`R5-3` 收口总报告、旧单文件归档说明与 66 项独立审查闭环记录 |

### 4.2 仓库结构重整与 `v0.8.0` 旧壳 UI 重做（Wave 0–1 & P0–P5）

| 文档 | 归档范围 |
| --- | --- |
| [FS-01 全仓分波次结构重整施工计划](archive/v0.8.0/plan/repo-structure-reorg-plan.md) | Wave 0 + Wave 1 结构重整验收收口（旧单文件封存至 `archive/v0.8.0-legacy`、`tools/lib/` 共享 CDP 底座、`apps/web/src/` 单向四域切分） |
| [Web 工作台 UI 层重构：问题清单与施工建议](archive/v0.8.0/plan/ui-refactor-plan.md) | `UI-F01`～`UI-F16` 原始审计证据与 Wave 1 闭环台账 |
| [FS-01 工作台 UI 重做施工计划（P0–P5）](archive/v0.8.0/plan/ui-redesign-plan.md) · [期中交接稿](archive/v0.8.0/plan/ui-redesign-handover.md) · [收口报告](archive/v0.8.0/plan/ui-redesign-closure-report.md) · [旧壳静态视觉稿](archive/v0.8.0/design/ui-redesign-mockup.html) | `v0.8.0` 旧壳 Token 化、五层零跨层违规解耦（`app/composition` 外移）与 44 提交收口记录 |

---

## 5. 历史归档：`0.2.0 – 0.7.0` 单文件时代（只读）

### 5.1 `0.5.0 – 0.7.0` 单文件时代契约与验收归档

| 文档 | 说明 |
| --- | --- |
| [施工契约 v4（P3 冻结）](archive/plan/contracts.v4.md) | `0.7.0` 空气动力学、力矩桶 `aero`、直道/定弯稳态配平器与三大高速复合实验契约 |
| [施工契约 v3（P2 冻结）](archive/plan/contracts.v3.md) | `0.6.0` 轮胎配方、松弛长度摩擦椭圆、四轮驱动制动、双场地与呼吸摩擦圆契约 |
| [施工契约 v2（P1 冻结）](archive/plan/contracts.v2.md) | `0.5.0` 五层参数 Schema、旧 API 兼容映射、七柱路面激励与触底限位契约 |
| [0.7.0 基线验收记录](archive/plan/acceptance.md) | `0.7.0`（P3 阶段）单文件产物校验、初版 11 条全量核对与加固基线记录 |
| [0.7.0 代码审查报告（2026-11-24）](archive/review/0.7.0/code-review-2026-11-24.md) | `0.7.0` 专项代码审查发现（`F-01`～`F-19`）及回归验证依据（已于 `13cae18` 闭环） |
| [悬挂重构说明（0.4.0 专题）](archive/suspension-refactor.md) | 前推后拉内置卧式悬挂布置与单源硬点力链路专题说明（属 `0.4.0` 基线） |

### 5.2 `0.4.0` 早期路线讨论归档

- [下一阶段演进意见与第三阶段详细规划建议](archive/formula_simulator_next_stage_roadmap.md)：基于 `0.4.0` 的早期讨论草案；已被 [实验台施工计划](plan/f1-test-rig-plan.md) 与 [次世代重构计划](plan/rust-webgpu-refactor-plan.md) 正式取代。

### 5.3 `0.3.0` 对抗评审归档

- [0.3.0 发现到 0.4.x 的状态映射](archive/review/0.3.0/status-mapping.md)：阅读 `0.3.0` 原评审报告前请先核对本表。
- 原始报告：[总报告](archive/review/0.3.0/00-summary.md) · [01 物理](archive/review/0.3.0/01-physics.md) · [02 视觉](archive/review/0.3.0/02-visual.md) · [03 UI](archive/review/0.3.0/03-ui.md) · [04 运行时](archive/review/0.3.0/04-runtime.md) · [05 功能与文档](archive/review/0.3.0/05-features-docs.md) · [06 机构与车体包络](archive/review/0.3.0/06-body-mechanism-fit.md)（配图位于 `archive/review/0.3.0/evidence/`）。

### 5.4 `0.2.0 → 0.3.0` B0–B6 缺陷修复与验收归档

| 类别 | 归档文件 |
| --- | --- |
| 0.2.0 审查与失败基线 | [代码审查 A](archive/code-review.md) · [代码审查 B](archive/code-review-k3.1-pro.md) · [B0 审计基线](archive/audit-baseline-0.2.0.md) |
| B0–B6 修复主册与契约 | [0.2.0 修复施工计划](archive/施工计划.md) · [施工契约 v1](archive/plan/contracts.v1.md) · [B6 交接快照](archive/plan/handoff.md) |
| B0–B6 施工分册 | [01 物理状态](archive/plan/parts/01-physics-state.md) · [02 接触与力](archive/plan/parts/02-contact-force.md) · [03 运行时](archive/plan/parts/03-runtime.md) · [04 UI 与工具链](archive/plan/parts/04-ui-tooling.md) · [05 回归](archive/plan/parts/05-regression.md) · [06 计划复核](archive/plan/parts/06-review.md) |
| B1–B6 勘察与 0.3.0 M6 证据 | [0.3.0 验收归档](archive/plan/acceptance-0.3.0.md) · [b1 勘察](archive/plan/notes/b1-recon.md) · [b2 勘察](archive/plan/notes/b2-recon.md) · [b3 勘察](archive/plan/notes/b3-recon.md) · [b4 勘察](archive/plan/notes/b4-recon.md) · [b5 勘察](archive/plan/notes/b5-recon.md) · [b6 勘察](archive/plan/notes/b6-recon.md) · [浏览器复跑](archive/plan/notes/b6-verification.md) · [UI 稳定性](archive/plan/notes/b6-ui-stability.md) · [独立最终复核](archive/plan/notes/b6-final-review.md) |
