# R1 Rust / WASM 阶段报告

## 1. 范围与代码位置

本轮严格遵循用户指令，在 R1 交付基线 `c5cfc80`（R1 功能终点 `fe92f0c`，物理真值基线 `v0.8.0` / `3ef35ad`）上完成 **R1.1 修复与门禁收敛整改**（`0f649ba..2dae8f9` 及本报告提交），暂不开启 R2 及后续阶段。

经 R1.1 全套整改与严格模式实测，**此前未达标的 WASM 体积、原生 8 核完整扫掠耗时与 Chrome 严格内存三项门禁（及 Web 4-Worker Pool `32 × 32 × 3000` 扫掠、长会话幂等缓存与跨 Worker 模块共享）已全部达标并通过**，全部 17 项严格验收命令退出码均为 `0`。

## 2. 提交记录

### 2.1 R1 基础阶段（`3ef35ad..fe92f0c`）

下表按 `git log --reverse 3ef35ad..fe92f0c` 整理。

| 提交 | 内容 |
| --- | --- |
| `73ce014` | 冻结 v1 Rust/WebGPU 跨语言契约。 |
| `5c4001b` | 建立 Rust 与 pnpm 双工作区及协议底座。 |
| `57fcdc1` | 建立确定性黄金向量与 Rust 对拍护栏。 |
| `e373d02` | 修正随机静力黄金真值来源。 |
| `89e42a3` | 移植 V8 兼容数学、五层配置与静力求解核。 |
| `0ecfde2` | 补齐悬架降级夹具的初始状态。 |
| `ac46b6c` | 完成四角悬架解析反解与全包线对拍。 |
| `3f6d9c3` | 移植激励、轮胎、传动与气动模块。 |
| `2c000a5` | 移植整车 6DOF 动力学与隔离回放；trim 核因初始化依赖随本提交引入。 |
| `60639c9` | 增加真实配平黄金对拍、全包线定界验证与配平专项测试。 |
| `fe92f0c` | 交付真实 WASM 桥、双传输模式、Worker Pool 与确定性扫掠。 |

### 2.2 R1.1 修复与门禁收敛（`c5cfc80..2dae8f9`）

| 提交 | 内容 |
| --- | --- |
| `0f649ba` | `docs(contract)`: 校准 [contracts.v5-nextgen.md](file:///home/andyk/.gemini/antigravity/worktrees/formula-simulator/commit_execution_issues/docs/plan/contracts.v5-nextgen.md) v5.1 标量扫掠门禁（6C/12T 8 线程 `<= 850 ms`，Web 4-Worker Pool `<= 2200 ms`）与浏览器生命周期内存协议，并归档 [r1.1-remediation-plan.md](file:///home/andyk/.gemini/antigravity/worktrees/formula-simulator/commit_execution_issues/docs/plan/r1.1-remediation-plan.md)。 |
| `e1cbad7` | `fix(physics)`: 统一回放 53 位安全整数种子并去重 `fs01-math` / `tire` / `trim` 三份 V8 数学核。 |
| `5168a65` | `perf(physics)`: 启用硬件 `sqrt`、四轮锁步 AoSoA 求解、`evaluate_sim_into` / `solve_corner_into` 就地求值、样本边界缓存复用与跨格悬架几何共享。 |
| `e1a2f2e` | `refactor(wasm)`: 从 WASM 目标彻底剥离 `serde`/`serde_json`，改为轻量 `json_lite`（`ryu` + `itoa`）编解码并修整 `build.sh` 与函数体积轮廓。 |
| `119c3e1` | `perf(wasm)`: 实现 Web 扫掠池 `prepare_sweep_grid_detached` / `run_sweep_cell_into` O(1) 定长 `Float64Array` 二进制单格执行路径。 |
| `2dae8f9` | `fix(runtime)`: 限制命令幂等缓存上限（`MAX_CACHED_RESPONSES = 128`）、主线程预编译并跨 Worker 共享 `WebAssembly.Module`、去栈帧优化 `js_hypot2/3/4`、添加尾部收敛批量调度并收口浏览器严格门禁。 |

## 3. 核心门禁实测结果（严格模式全通过）

### 3.1 WASM 体积门禁通过

默认严格执行 `crates/fs01-wasm/build.sh build`（未设置任何超限豁免变量），实测 `WASM_SIZE` 为 **raw `269187` B、gzip `122484` B**（门限 `122880` B / `120 KiB`），结果为 `targetMet = true`，退出码为 `0`（Vite 产物中独立 `.wasm` 资源为 `269.19 kB` / `gzip 122.54 kB`，浏览器报告 Node `zlib` 统计为 `122536` B）。

### 3.2 原生 8 核完整扫掠性能门禁通过

运行 `cargo run --release -p fs01-parity-cli --locked -- benchmark-sweep --threads 8`（测试环境：`6C/12T`，`availableParallelism = 12`）：

- 工作负载：`32 × 32` 网格、`6.0 s` / `500 Hz`（`totalSteps = 3000`、`sampleStride = 5`、`sampleCount = 600`），总积分步数 **`3,072,000`**。
- 实测耗时：**`666.739833 ms`**（较基线 `1756.23 ms` 提速 2.63 倍），严格低于 v5.1 校准门限 `<= 850.0 ms`（`targetMet = true`），退出码 `0`。
- 确定性核验：`completedCount = 1024`、`nonFiniteCells = 0`、`metricChecksum = 81919.99462762664`（与基线逐位一致）。

### 3.3 浏览器严格内存、模块共享与 Web 扫掠门禁通过

在 **Google Chrome 156（`156.0.8078.47`）** 下运行 `node tools/test-wasm-browser.mjs`，18 项检查全部通过，`report.ok = true`，退出码 `0`：

- **生命周期对象与 DOM/Listener 零增长**：经 `20` 轮预热与 `40` 轮实测创建/导出帧/销毁循环，活动 `Worker = 0`（`created === terminated`），`workerObjects = 0`、`clientObjects = 0`，`documents` / `nodes` / `jsEventListeners` 增量均为 `0`。
- **生命周期堆内存斜率达标**：初始化清空 `ResourceTiming` 并采用对称的 `M20 -> M60`（均紧邻主动运行后等待 `500 ms` + 双次 CDP `HeapProfiler.collectGarbage`）协议后，40 轮实测增量为 **`JS heap +2776 B`（斜率 `69.4 B/轮` < `512 B/轮`）**、**`UA memory +2396 B`（斜率 `59.9 B/轮` < `512 B/轮`）**，总波动远低于 `65536 B` 上限。
- **跨 Worker WASM 模块共享**：主线程按文档加载编译共享 `WebAssembly.Module`，全流程（`/` 与 `/?lifecycle` 两次页面导航）仅请求 `.wasm` **`2`** 次（`network/shared-wasm-module-no-refetch` 通过），消除每个 Worker 重复拉取与编译。
- **单会话有界缓存**：同一 `PhysicsWorkerClient` 连续发送 `2000` 次命令后，`cachedResponseCount = 128`（严守 `<= 128` 上限）。
- **Web 4-Worker Pool `32 × 32 × 3000` 扫掠**：经 `16 × 16` 预热后，4 线程 Worker 池执行完整 `1024` 格 × `3000` 步扫掠耗时 **`2145.115 ms`**（`<= 2200 ms` 门限），同步前台 `rAF` 共计 **`130` 帧**、最大帧间隔 **`16.67 ms`**、**`droppedFrames = 0`**。

## 4. 已交付的功能边界

Rust 物理核已经覆盖五层配置的清洗、规范化与旧版迁移，并以 V8 兼容数学层对齐 JavaScript 的数值行为。模块范围包括静力、四角悬架、轮胎、路面与驾驶激励、传动、气动和稳态配平。

整车部分实现 **6DOF** 四元数刚体动力学、**30 项内置自检**以及 **100 Hz、6000 帧**环形快照回放；回放与 `ExperimentIdentity` 支持完整 53 位安全整数种子（`[0, 2^53 - 1]`），回放打开、定位和关闭均与实时物理状态隔离。

配置与请求身份使用规范 **CBOR + SHA256**。WASM 侧采用零 `serde_json` 的 `json_lite` 与预分配 `Float64Array`（逐帧及 O(1) 定长扫掠槽）导出，不是 JavaScript 模拟实现。Web 侧支持 **SharedArrayBuffer（SAB）/ Transferable** 双传输模式，并在 `SweepWorkerPool` 启用自适应尾部分段批量调度与有界幂等缓存。

扫掠路径提供 `reset`、`sweepApply`、运行中取消、原生 `rayon` 与 WASM Worker Pool 调度，并可输出 **Parquet**。这些属于 R1 / R1.1 的内核与桥接能力，不代表 R4 的可视化工作台已经完成。

## 5. 对拍与自动化验证结果

### 5.1 六组黄金对拍与扫掠一致性

下表计数来自本次最终 Release 对拍输出。六组均保持 **`0` 分歧、`maxAbs = 0.0`、`maxRel = 0.0`**。

| 对拍命令 | compared | divergences | maxAbs |
| --- | ---: | ---: | ---: |
| `verify-static` | 289089 | 0 | 0 |
| `verify-suspension` | 125624 | 0 | 0 |
| `verify-excitation-driveline` | 183300 | 0 | 0 |
| `verify-tire-aero` | 93860 | 0 | 0 |
| `verify-trim` | 81160 | 0 | 0 |
| `verify-dynamics` | 2631145 | 0 | 0 |

`verify-sweep` 覆盖 **17 个数值调校轴、`16 × 16 = 256` 格**；顺序重复执行与原生 `rayon` 并行执行逐位一致，Parquet 输出经回读核验为 **`256 × 21`**，`sweepRequestHash = d7ceb9f953b48359cd65ef5a3bb453e874059e67af68c580305cca2bba9734bc`。

### 5.2 黄金包与测试套件（17 条严格验收命令全部退出 0）

黄金包 `crates/fs01-parity-cli/golden/v0.8.0` 未发生任何改动，其中 `SHA256SUMS` 的 SHA256 为：

```text
40409d5c06e4bbc4ed63a2bb09985143f5e05596ea6058064d5c3b763799f2f8
```

| 验证范围 | 最新严格实测结果 |
| --- | --- |
| 黄金向量 | `npm run test:golden`：**`94/94`** 通过。 |
| `@fs01/protocol` | `pnpm -r test`：**`39`** 项（9 个测试文件）通过；含 600 条命令幂等缓存 FIFO 上限测试与契约防漂移守卫。 |
| `@fs01/web` | `pnpm -r test`：**`25`** 项（5 个测试文件）通过；含 Worker `responses` 有界测试及 4-Worker `MessageChannel` 逐位一致测试。 |
| `fs01-wasm` | **`24`** 项单元测试、原始/绑定导出核验及 `smoke-node.cjs` 冒烟全部通过。 |
| Rust 默认测试 | `cargo test --workspace --locked` 全部通过（`fs01-math` 13、`fs01-parity-cli` 44、`fs01-physics` 95、`fs01-wasm` 24，其余仅 `--ignored` 大规模长程项见下行）。 |
| Rust Release 完整测试 | `cargo test --workspace --release --locked -- --include-ignored` 全部通过（含 `thousand_random_dynamic_cases_match_checkpoints_finals_and_events`、`benchmark_runs_full_workload` 与 `profile_native_sweep`）。 |
| 既有 Node 回归 | `npm run ci:node` 在 Node 22 下全部通过（53 + 157 + 37 + 18 + 27 + 11 + 99 + 25 + 41 + 38 + 15 + 50）。 |
| pnpm 工作区检查与构建 | `pnpm -r typecheck`、`pnpm -r test`、`pnpm -r build` 全部通过。 |

## 6. Chrome 156 浏览器验证

在 **Chrome `156.0.8078.47`** 的真实 WASM 与 Worker 环境中，实测全部 **18** 项检查通过：

- `auto` 模式自动选择 SAB 并传输 **60 帧**；显式 SAB 传输 **4 帧**；Transferable 传输 **60 帧**。
- 多实例创建与销毁、输入更新、配平和快照均通过真实 WASM 导出执行。
- live-ring 回放的 open、seek、**±10 ms** 前后步进和 close 均通过，关闭后对实时状态**零污染**。
- `2000` 次命令有界缓存（`128`）、4-Worker Pool `32 × 32 × 3000` 扫掠（`2145.115 ms`，`droppedFrames = 0`）、跨 Worker `.wasm` 共享（`2` 次请求）及 `M20 -> M60` 生命周期堆斜率（`+2776 B` / `69.4 B/轮`）均严格通过。

**`.fs01replay` 文件解码明确留到 R4-2。** 当前仅支持 live-ring 回放，文件解码请求返回 `E_REPLAY_INCOMPATIBLE`，不得宣称已经支持 `.fs01replay` 文件回放。

## 7. 常用复现命令（默认严格模式全部退出 0）

以下命令均在仓库根目录执行，不依赖任何跳过或放宽环境变量。

### 7.1 Rust、黄金与 pnpm 工作区

```bash
cargo test --workspace --locked
cargo test --workspace --release --locked -- --include-ignored
npm run test:golden
pnpm -r typecheck
pnpm -r test
pnpm -r build
```

### 7.2 六组对拍与扫掠

```bash
cargo run --release -p fs01-parity-cli --locked -- verify-static
cargo run --release -p fs01-parity-cli --locked -- verify-suspension
cargo run --release -p fs01-parity-cli --locked -- verify-excitation-driveline
cargo run --release -p fs01-parity-cli --locked -- verify-tire-aero
cargo run --release -p fs01-parity-cli --locked -- verify-trim
cargo run --release -p fs01-parity-cli --locked -- verify-dynamics
cargo run --release -p fs01-parity-cli --locked -- verify-sweep
cargo run --release -p fs01-parity-cli --locked -- benchmark-sweep --threads 8
```

去掉上述对拍命令中的 `--release` 可复现 debug 对拍；`benchmark-sweep --threads 8` 当前在默认严格模式下以 **`<= 850.0 ms`** 门限退出 `0`。

### 7.3 WASM、Node 22 与真实浏览器

```bash
crates/fs01-wasm/build.sh build
npm run ci:node
node tools/test-wasm-browser.mjs
```

测试日志、浏览器报告、WASM 包和其他验证生成物位于 `target/`、`target/.tmp-review/`、`crates/fs01-wasm/pkg/` 等 Git 忽略目录。这些生成物不进 Git，维护者不应把它们作为源码变更提交。

## 8. 后续边界

**R2 资产管线、R3 渲染、R4 UI 与文件回放、R5 桌面与 CI 切换均未施工。** 本轮没有为这些阶段新增实现，也没有把浏览器测试页解释为 R4 工作台。
