# fs01-wasm

该 crate 同时提供原生可调用的实例 API 和 wasm32 的 wasm-bindgen 导出。实时路径使用固定的 144 个核心 f64 与 30 个扩展 f64。步进和 export_frame 不经过 JSON，也不创建结构化克隆对象。

## 构建与验证

在仓库根目录执行：

```bash
crates/fs01-wasm/build.sh --check   # 原生测试 + wasm32 cargo check
crates/fs01-wasm/build.sh build     # release + 导出核验 + wasm-opt + JS 包 + 运行时冒烟
```

脚本依次查找 PATH 中的 wasm-bindgen、仓库的 target/wasm-tools/bin/wasm-bindgen。wasm-opt 可使用 PATH 中的命令，也可通过 pnpm exec wasm-opt 提供。缺少 target、Node.js、wasm-bindgen、wasm-opt 或 gzip 时脚本明确报错并失败。

默认 JS 包写入 crates/fs01-wasm/pkg。可用 FS01_WASM_OUT_DIR 修改目录，用 FS01_WASM_BINDGEN_TARGET 修改 bundler 目标。WASM_BINDGEN_BIN 和 WASM_OPT_BIN 可指定明确工具路径。构建末尾报告 raw/gzip 字节数和 targetMet；超过 120 KiB 时默认和 CI 硬失败。只有非 CI 功能诊断可用 FS01_WASM_ALLOW_OVER_BUDGET=1 继续，输出仍为 targetMet=false，不能作为合入通过。

Node.js 运行时冒烟测试：

```bash
target/wasm-tools/bin/wasm-bindgen \
  --target nodejs --out-name fs01_wasm \
  --out-dir crates/fs01-wasm/pkg-node \
  target/wasm32-unknown-unknown/release/fs01_wasm_opt.wasm
printf '{"type":"commonjs"}\n' > crates/fs01-wasm/pkg-node/package.json
node crates/fs01-wasm/smoke-node.cjs crates/fs01-wasm/pkg-node
```

冒烟测试真实执行完整 seed 边界、显式激励快照、固定步进、144/30 帧复制、配平、live-ring 回放、256 格扫掠、单格扫掠、预取消和 dispose。

## 低层接口

- `init()` 返回协议版本 5；`create_instance(configJson, stepHz, seed)` 接受 0..2^53-1 的安全整数 seed 并返回 handle。负数、NaN、Infinity 和超范围值被拒绝。`instance_info(handle)` 返回规范化配置、完整 seed、revision、哈希和输入事件序号。
- `configure(handle, patchJson, expectedGeometryRevision, expectedSetupRevision)` 原子提交 spec/setup/condition。版本不符返回 E_STALE_REVISION。物理配置变化时保留当前输入并创建新实验。
- `set_input(handle, patchJson)` 在子步边界提交完整输入时间线事件。
- `step(handle, substeps)` 执行固定 1/stepHz 子步。`plan_step(handle, frameDtSeconds)` 按 Sim::advance 的墙钟、backlog 和 128 子步上限规则规划并执行，返回实际子步数。
- `trim(handle)` 只计算配平结果，不修改实时 Sim。
- `export_frame(handle, core, extension)` 接受长度恰为 144 和 30 的预分配 Float64Array，返回 frameSeq。core_frame_ptr 和 extension_frame_ptr 另提供线性内存地址；内存增长后调用方必须重建视图。
- `capture_snapshot(handle)` 在非实时路径返回完整 ReplaySnapshot 和同一 instant 的帧。frame.coreBytes/extensionBytes 是权威小端 binary64 字节，可无损表示 NaN。激励快照包含真实预设默认值及完整 initParams，可复原 reset-loop；initParams.params 不包含派生 impulseKind。
- `run_sweep(handle, requestJson)` 调用真实扫掠核。`sweep_template` 只生成真实网格与哈希元数据；`run_sweep_cell(handle, requestJson, cellIndex)` 只执行一个独立 t=0 单元，两者都不修改 live Sim。结果的 metrics/cellTrim 使用 $f64 标签保留 NaN、±Infinity、-0，并附小端 binary64 字节。cancel(runId) 阻止新格派发；完成、失败和 dispose 清理会话状态。单 live 实例支持一条有界预取消。
- `open_replay(handle, requestJson)` 打开真实 live-ring，请求中由 adapter 补充 sessionId/replaySessionId；`seek_replay`、`step_forward`、`step_backward` 返回 ReplaySessionInfo，`close_replay` 返回逐位隔离报告并恢复实时帧。fs01replay 文件解码器尚不存在，返回 E_REPLAY_INCOMPATIBLE，不以 live-ring 冒充。
- `dispose(handle)` 幂等释放实例，并取消、清理该实例的活动扫掠。

配置、配平、快照和扫掠是非实时 JSON 边界。逐帧路径只允许预分配 TypedArray 或线性内存视图。
