# R1 Rust / WASM 阶段报告

## 1. 范围与代码位置

本轮按用户要求，在 R1 代码完成后停止，不继续 R2 及后续阶段。基线提交为 `3ef35ad`，当前代码提交为 `fe92f0c`。本报告记录这一范围内的实现和验证结果，供后续维护者接续使用。

“R1 代码完成”不等于全部定量门禁通过。WASM 体积、完整扫掠性能和严格内存三项仍未达标，详见第 3 节；不能用对拍或功能测试通过替代这些结论。

## 2. 提交记录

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

因此，trim 核的代码起点在 `2c000a5`，不能把它误记为 `60639c9` 才首次出现；后者的主要增量是真实配平对拍和专项测试。

## 3. 未达门禁：三项均未通过

**以下三项是明确的失败项。本阶段不得据此宣称 R1 全门禁通过。**

### 3.1 WASM 体积门禁失败

最新默认构建的 `WASM_SIZE` 为 **raw 895104 B、gzip 339850 B**，门限为 **gzip 122880 B（120 KiB）**。结果为 `targetMet=false`，默认 `build.sh build` **退出码为 1**。

`FS01_WASM_ALLOW_OVER_BUDGET=1` 只允许非 CI 环境在超限后继续功能验证，输出仍须保持 `targetMet=false`。它不是体积豁免，也不能作为合入门禁通过的证据；CI 严格模式仍会失败。

### 3.2 原生完整扫掠性能门禁失败

最新 **1024 × 3000、8 线程**完整扫掠耗时为 **1756.231422 ms**，目标为 **150 ms**，所以 `targetMet=false`，`benchmark-sweep` **退出码为 1**。

当前纯步进约 **2.765 us**。即使只按纯步进估算，理想 8 线程也仍需约 **1062 ms**，尚未计入配平、采样、指标和调度等完整流程开销。完整扫掠与纯步进必须分别报告，不能用后者冒充前者，也不能虚报已经达到 150 ms。

### 3.3 浏览器严格内存门禁失败

最新浏览器报告的严格内存差值为 **JS heap +15600 B、UA memory +16 B**，因此 `report.ok=false`，严格内存门禁未通过。

同一次报告中，Worker、client、DOM、listener 等对象计数均为零增长。这些结果说明相应对象计数未见滞留，但单次正的字节差值也不足以证明存在持续泄漏。维护者既不能声称“已证明持续泄漏”，也不能声称“严格内存门禁通过”；应保留原始差值并另行排查。

## 4. 已交付的功能边界

Rust 物理核已经覆盖五层配置的清洗、规范化与旧版迁移，并以 V8 兼容数学层对齐 JavaScript 的数值行为。模块范围包括静力、四角悬架、轮胎、路面与驾驶激励、传动、气动和稳态配平。

整车部分实现 **6DOF** 四元数刚体动力学、**30 项内置自检**以及 **100 Hz、6000 帧**环形快照回放。回放打开、定位和关闭均与实时物理状态隔离。

配置与请求身份使用规范 **CBOR + SHA256**。WASM 侧是真实 Rust 导出，不是 JavaScript 模拟实现；逐帧路径使用预分配 TypedArray 或线性内存视图。Web 侧支持 **SharedArrayBuffer（SAB）/ Transferable** 两种传输方式，以及多实例 `WorkerPool`。

扫掠路径已经提供 `reset`、`sweepApply`、运行中取消、原生 `rayon` 与 WASM Worker Pool 调度，并可输出 **Parquet**。这些属于 R1 的内核与桥接能力，不代表 R4 的可视化工作台已经完成。

## 5. 对拍与自动化验证结果

### 5.1 六组黄金对拍

下表的计数是报告中的 `compared`。六组在 debug 和 release 下均为 **0 分歧**；最新结果均为 **`maxAbs=0`**。

| 对拍命令 | compared | debug | release | 最新 maxAbs |
| --- | ---: | --- | --- | ---: |
| `verify-static` | 289089 | 0 分歧 | 0 分歧 | 0 |
| `verify-suspension` | 125624 | 0 分歧 | 0 分歧 | 0 |
| `verify-excitation-driveline` | 183300 | 0 分歧 | 0 分歧 | 0 |
| `verify-tire-aero` | 93860 | 0 分歧 | 0 分歧 | 0 |
| `verify-trim` | 81160 | 0 分歧 | 0 分歧 | 0 |
| `verify-dynamics` | 2631145 | 0 分歧 | 0 分歧 | 0 |

`verify-sweep` 覆盖 **17 个数值调校轴、16 × 16 = 256 格**。顺序重复执行、顺序与 `rayon` 并行执行均逐位一致；Parquet 输出经回读核验为 **256 × 21**。

### 5.2 黄金包与测试套件

黄金包 `crates/fs01-parity-cli/golden/v0.8.0` 共 **76 个文件、32690918 B**。其中 `SHA256SUMS` 文件自身的 SHA256 为：

```text
40409d5c06e4bbc4ed63a2bb09985143f5e05596ea6058064d5c3b763799f2f8
```

| 验证范围 | 已记录结果 |
| --- | --- |
| 黄金向量 | `test:golden` **94/94** 通过。 |
| `@fs01/protocol` | **38** 项通过。 |
| `@fs01/web` | **23** 项通过。 |
| `fs01-wasm` | **23** 项通过。 |
| Rust 默认测试 | `cargo test --workspace --locked` 通过。 |
| Rust release 完整测试 | `cargo test --workspace --release --locked -- --include-ignored` 通过。 |
| 既有 Node 回归 | 在 **Node 22** 下完整 `npm run ci:node` 通过。 |
| pnpm 工作区 | `pnpm -r typecheck`、`pnpm -r test`、`pnpm -r build` 通过。 |

这些结果不与第 3 节冲突：它们证明相应功能和对拍通过，不覆盖体积、完整扫掠耗时及严格内存三项失败结论。

## 6. Chrome 156 浏览器验证

在 **Chrome 156** 的真实 WASM 与 Worker 环境中，已验证：

- `auto` 模式自动选择 SAB 并传输 **60 帧**；显式 SAB 传输 **4 帧**；Transferable 传输 **60 帧**。
- 多实例创建与销毁、输入更新、配平和快照均通过真实导出执行。
- live-ring 回放的 open、seek、**±10 ms** 前后步进和 close 均通过，关闭后对实时状态**零污染**。
- Worker、client、DOM、listener 对象计数零增长；严格内存字节门禁仍然失败，结论以第 3.3 节为准。

**`.fs01replay` 文件解码明确留到 R4-2。** 当前仅支持 live-ring 回放，文件解码请求返回 `E_REPLAY_INCOMPATIBLE`，不得宣称已经支持 `.fs01replay` 文件回放。

## 7. 常用复现命令

以下命令均在仓库根目录执行。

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

去掉上述对拍命令中的 `--release` 可复现 debug 对拍。`verify-dynamics` 包含较长的随机轨迹；性能命令在当前代码上预期因未达到 150 ms 而退出 1，这不是命令写法错误。

### 7.3 WASM、Node 22 与真实浏览器

```bash
# 默认构建：执行真实导出、wasm-opt、Node 冒烟和体积门禁；当前预期退出 1。
crates/fs01-wasm/build.sh build

# 仅用于非 CI 功能诊断：允许超限后继续，不改变 targetMet=false。
FS01_WASM_ALLOW_OVER_BUDGET=1 crates/fs01-wasm/build.sh build

# 使用 Node 22 运行既有完整 Node 回归。
npm run ci:node

# 在已有真实 WASM 构建产物后运行 Chrome 浏览器验证。
node tools/test-wasm-browser.mjs
```

测试日志、浏览器报告、WASM 包和其他验证生成物位于 `target/`、`target/.tmp-review/`、`crates/fs01-wasm/pkg/` 等 Git 忽略目录。这些生成物不进 Git，维护者不应把它们作为源码变更提交。

## 8. 后续边界

**R2 资产管线、R3 渲染、R4 UI 与文件回放、R5 桌面与 CI 切换均未施工。** 本轮没有为这些阶段新增实现，也没有把浏览器测试页解释为 R4 工作台。

WASM 体积、1024 × 3000 完整扫掠性能、严格内存三项未达指标，需要后续专项处理。在专项结果重新验证前，应继续保留本报告的失败结论。
