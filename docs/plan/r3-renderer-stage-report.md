# R3 次世代 WebGPU / TSL 渲染管线阶段报告

## 1. 基线与交付范围

本阶段以提交 `6433d7735f2a5aafb27986893fb65493756607c2` 为基线，完成 **R3（R3-1 ~ R3-4）** 次世代渲染包 `packages/renderer` 与自动化无头 Chrome 156 CDP + 真实 WASM 物理验证闭环。核心设计约束遵循 [contracts.v5-nextgen.md](contracts.v5-nextgen.md) §11–§13 与 [rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) §4–§5。

主要交付与验证文件：

- 渲染引擎实现：`packages/renderer/src/`（`engine.ts`、`car.ts`、`bodyDeform.ts`、`materials.ts`、`environment.ts`、`venue.ts`、`postprocessing.ts`、`camera.ts`、`probes.ts`、`dispose.ts`、`fx/{index,brakeGlow,skidSparks,tireMarks,aeroStreamlines}.ts`）；
- 浏览器验证页面与真实 WASM 物理接线：[packages/renderer/test/browser/index.html](../../packages/renderer/test/browser/index.html)、[packages/renderer/test/browser/r3-browser.ts](../../packages/renderer/test/browser/r3-browser.ts)；
- 无头 Chrome 156 CDP 自动化门禁器：[tools/verify-r3-renderer.mjs](../../tools/verify-r3-renderer.mjs)；
- 原始实测 JSON 报告：`target/.tmp-review/r3-renderer-report.json`。

R2 受控资产中，因 `pnpm-lock.yaml` 新增 `packages/renderer` 依赖导致清单 `sourceHash` 更新为 `220006df8effc69cffda7f5627ef308276d4bf1fabd19823c2ee821b6946402e`，仅重新同步了 [manifest.v1.json](../../packages/asset-pipeline/assets/manifest.v1.json)；`fs01-2026-car.glb`、`studio-env.bin`、全部 20 张 `.ktx2`、`src/*` 与 `index.html` 零改动。

---

## 2. 测试环境与 §13 硬件 / 软件元数据

全部浏览器门禁测量与截图均由 [tools/verify-r3-renderer.mjs](../../tools/verify-r3-renderer.mjs) 于 `2026-12-01T03:35:16Z`–`03:39:21Z` 在同一受控环境采集：

| 元数据项 | 实测值 |
| --- | --- |
| CPU / 逻辑核数 | `AMD Ryzen 7 8700G w/ Radeon 780M Graphics`（`12` logical cores） |
| 系统内存 | `16,771,723,264 B`（`15.62 GiB`） |
| 操作系统与节点 | `Linux 6.18.58.1-microsoft-standard-WSL2 x86_64 GNU/Linux`、`Node v22.22.1` |
| 基线提交 | `6433d7735f2a5aafb27986893fb65493756607c2` |
| 浏览器 | `/usr/bin/google-chrome`（`Google Chrome 156.0.8078.47`，revision `@1d17a2e2ee147bb7d6ae2ab6abdb3a2510c17775`，V8 `15.6.75.19`） |
| 视口与缩放 | `1280 × 720`，`dpr = 1` |
| 节流策略 | `none (CPU/network unthrottled; software SwiftShader rasterizer in headless WSL2)` |
| Primary Run GPU 后端 | WebGPU fallback adapter（`vendor: "google"`，`architecture: "swiftshader"`，`isFallbackAdapter: true`；特性含 `timestamp-query`、`texture-compression-bc` 等）；同会话 WebGL2 检测：`ANGLE (Mesa, Vulkan 1.4.335 (llvmpipe (LLVM 21.1.8 256 bits) (0x00000000)), llvmpipe)`、`bptc: true`、`timerQuery: true` |
| Fallback Run GPU 后端 | 关闭 `--enable-unsafe-webgpu` 后 `navigator.gpu.requestAdapter() === null`，自动降级为 `webgl2`（`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)`，`bptc: true`、`timerQuery: true`） |

> **硬件约束诚实声明（§13）**：当前无头 WSL2 宿主机无可用硬件 GPU 直通，WebGPU 仅运行于 SwiftShader 软件适配器（`isFallbackAdapter: true`）。为避免 Dawn `TimestampQueryPool` 在 SwiftShader 回退适配器上的已知崩溃，WebGPU GPU 时间戳查询在 `isFallbackAdapter === true` 时受保护关闭（`timerQuerySupported = false`、`gpuFrameMs = null`），因此 `Balanced` 档实机硬件 GPU `<= 3.5 ms` 的硬件采样需在具备实体 GPU 的宿主/CI 上补测，不在本报告中伪报。

---

## 3. R3-1 ~ R3-4 出口门禁逐项实测结果

### 3.1 R3-1：WebGPU 初始化、环境贴图、自动降级、CDP 运行时零绘制与生命周期防泄漏

| 检查项 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| WebGPU 初始化与预烘焙环境 | `backend === "webgpu"`、`scene.environment === null`、`studioEnv.texture.isPMREMTexture === true`、`flipY === false`、`generateMipmaps === false` | `backend: "webgpu"`，首帧 `drawCalls: 21`、`triangles: 220,657` | PASS |
| `studio-env.bin` 光照方向校验 | `+Y` 顶灯平均亮度 `> -Y` 地面亮度 | `+Y = 4.8931` vs `-Y = 0.1173`（`ratio = 41.72x`） | PASS |
| 运行时 `PMREMGenerator` 次数 | 首帧运行期 `= 0` | `pmremCalls: 0` | PASS |
| 构建/变形期 `Raycaster` 次数 | `buildCar / updateDims = 0` | `raycasterBuildCalls: 0` | PASS |
| 相机预设与交互模式 | 全部预设 + `orbit` / `chase` 可切换 | `presetCount: 10`（`threeQuarter`、`side`、`front`、`rear`、`top`、`portrait`、`inspectSteering`、`inspectDrivetrain`、`inspectArb`、`inspectArbRear`）+ `orbit` / `chase` | PASS |
| 双后端热切换 | `webgpu ↔ webgl2 ↔ webgpu` 无报错 | 切至 `webgl2`（`triangles: 220,651`）并切回 `webgpu`（`triangles: 154,679`），`ok: true` | PASS |
| 无 WebGPU 时自动降级 | 自动回退至 `webgl2` 并正常出图 | `backend: "webgl2"`、`visibleDrawCalls: 20`、`triangles: 220,657`、`leakCount: 0` | PASS |
| `20×` 销毁/重建资源泄漏 | `geometries / materials / textures / renderTargets` 净泄漏 `=== 0` | 20 轮 `maxLeak: 0`；末轮销毁前 `totalActive: 191`（`geometries: 59, materials: 94, textures: 22, renderTargets: 12, gpuPasses: 4`），销毁后全部归 `0`（`totalDisposed: 191, leakCount: 0`） | PASS |
| CDP `Canvas2D` 纹理绘制拦截（Primary & Fallback） | 运行期 `Canvas2D` 上下文/绘制/纹理上传 `=== 0` | `canvas2dContexts: 0`、`canvas2dDrawCalls: 0`、`canvas2dTextureUploads: 0`、`offscreen2dContexts: 0` | PASS |
| 交换链与 DOM/网络纯洁性 | `alphaMode: "opaque"`、`alpha: false`、`preserveDrawingBuffer: false`、零外部请求、零页面/WebGPU 校验错误 | 全部满足；Primary & Fallback 浏览器错误 `0`，SwiftShader 下 Dawn MRT 校验零报错 | PASS |

### 3.2 R3-2：TSL GPU 参数化变形、零 CPU 重建、几何/悬架包络探针与 Draw Call 预算

| 检查项 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| 动态尺寸扫掠（`wheelbase 3.20..3.90`、轮距、轮径、胎宽） | `0 ms` / `0` 次 CPU 网格重建、Uniform 数量 `< 16`、`Raycaster = 0` | `uniformCount: 12`（`< 16`）、`geometryBuilds: 17 -> 17`（`0` 次重建）、`updateDimsCalls: 5`、`raycasterCalls: 0`、单次更新 `[0.235, 0.070, 0.095, 0.115, 0.065] ms` | PASS |
| 极端参数 × 转向 `0° / +18° / -18°` 场景与悬架包络探针（`min` / `default` / `max`） | `rearBodyGapMm / rearWingPylonOverlapMm / floorWheelPenetrations / floorStayMisses / quantizedDecalBuriedVertices = 0`，内部悬架 `outside === 0` | 三档全部零误差零穿模：`outside = 0 / 862 checkedPoints`，最小净空分别 `3.32 mm`（`min`）、`3.54 mm`（`default`）、`4.69 mm`（`max`） | PASS |
| 常态 & 剖视（`xray`）总 Draw Calls | 均 `<= 28` | 常态 `visible = 20`（renderer 提交 `27`，车身估算 `13`）；`xray` `visible = 22`（renderer 提交 `28`，车身估算 `15`） | PASS |

### 3.3 R3-3：三档质量预设、零全屏 CSS 合成层与帧耗时采集

每档在 `1280 × 720`（`dpr = 1`）下预热 30 帧后采样 30 帧：

| 质量预设 | 三角形数 | CPU 提交耗时（`mean / p50 / p95 / max`，软件光栅化） | GPU 时间戳查询（SwiftShader） | Dawn 校验错误 |
| --- | ---: | --- | --- | ---: |
| `balanced` | `220,657` | `3.136 / 3.015 / 3.890 / 5.910 ms` | `null`（`timerQuerySupported: false`） | `0` |
| `performance` | `220,651` | `2.681 / 2.595 / 3.515 / 4.490 ms` | `null`（`timerQuerySupported: false`） | `0` |
| `ultra` | `220,657` | `2.989 / 2.905 / 3.790 / 4.550 ms` | `null`（`timerQuerySupported: false`） | `0` |

- 全屏 DOM 叠层审查：`domOverlays.ok = true, violations = []`（`backdrop-filter` / `mix-blend-mode` 全屏合成遮罩为 `0`）。

### 3.4 R3-4：真实 WASM 物理驱动特效与单源隔离证明

通过 `apps/web` 的真实 `PhysicsWorkerClient`（500 Hz，`dtS = 0.002`）驱动 `packages/renderer`：

| 检查项 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| 静止状态（`restFx`） | 全特效静默、零激活发射 | `activePassCount: 5, activeDrawCalls: 0`，`brakeGlowIntensities: [0, 0, 0, 0]`，`activeSparks / activeTireMarks / activeSmokePuffs / activeStreamlines = 0` | PASS |
| `300 -> 80` 重刹（`aeroHeavyBrake`，320 WASM 子步） | 前盘温 `> 350 °C` 触发热辐射发光 + 抱死胎烟/胎痕 + 流线 | `maxFrontTempC: 559.02 °C`、`maxBrakeGlow: 0.28`、`peakSmoke: 128`、`peakMarks: 512`、`peakStreamlines: 12`、`peakLockOrSlide: true`；采样帧 `activeDrawCalls: 3`、`brakeGlowIntensities: [0.2398, 0.2398, 0.2802, 0.2802]` | PASS |
| `290 km/h` 高速过路肩（`aeroHighSpeedKerb`，150 WASM 子步） | `bumpStopForce > 0` 触发底板钛合金触底火花 | `maxBumpForceN: 7,565.4 N`、`peakSparks: 256` | PASS |
| 特效开关严格隔离与物理逐位一致 | 关闭 FX 时 FX GPU Pass `= 0`，且 50 步 WASM 帧缓冲与回放快照逐位一致 | `fxOnPassCount: 5 -> fxOffPassCount: 0`，`bitExactFrames: 50`，`replaySnapshotBitExact: true` | PASS |

---

## 4. 视觉截图核验（1280 × 720 同摄影棚主题无裁切全窗）

以下 4 张截图由 `tools/verify-r3-renderer.mjs` 自动采集并经人工视觉审阅确认非空白、光照与物理特效表现正常：

| 场景 | 截图文件 | 渲染实测摘要 |
| --- | --- | --- |
| 默认整车总览 | `/home/andyk/.gemini/antigravity/brain/dfa499b2-d60e-473d-b4f8-9bcbfd4ba5db/r3-default-overview.png` | `triangles: 206,841`，摄影棚柔和暗角背景、高对比拉花与碳纤纹理、胎壁字标与地面接触阴影清晰 |
| `xray` 内部透视剖视图 | `/home/andyk/.gemini/antigravity/brain/dfa499b2-d60e-473d-b4f8-9bcbfd4ba5db/r3-xray-cutaway.png` | `triangles: 146,113`，透明车壳下前后推杆/摇臂/扭杆/防倾杆、重心标记及四角载荷箭头完整可见 |
| 重刹热盘发光 + 抱死胎烟/胎痕 | `/home/andyk/.gemini/antigravity/brain/dfa499b2-d60e-473d-b4f8-9bcbfd4ba5db/r3-heavy-brake-fx.png` | `brakeGlowIntensities: [0.24, 0.24, 0.28, 0.28]`、`activeSmokePuffs: 128`、`activeTireMarks: 236`、`activeStreamlines: 12` |
| 高速路肩触底钛合金火花 | `/home/andyk/.gemini/antigravity/brain/dfa499b2-d60e-473d-b4f8-9bcbfd4ba5db/r3-kerb-sparks-fx.png` | `activeSparks: 256`、`activeStreamlines: 12`，车尾底部高速亮金白色触底火花拖尾清晰 |

---

## 5. 全仓回归与工作区隔离验证

所有改动完成后执行全仓回归（无跳过门禁、无修改 `src/*` 与 `index.html`）：

| 命令 | 实测结果 |
| --- | --- |
| `node /home/andyk/projects/formula-simulator/tools/verify-r3-renderer.mjs` | 退出码 `0`（`RESULT PASS`，全部 R3-1 ~ R3-4 及 CDP/Fallback 门禁通过） |
| `pnpm -r typecheck` | 通过（`packages/asset-pipeline` 18 模块语法检查、`packages/protocol`、`apps/web`、`packages/renderer` 零错误） |
| `pnpm -r test` | 通过：`packages/protocol` `9 files / 39 tests` 通过；`packages/renderer` `5 files / 52 tests` 通过；`apps/web` `5 files / 25 tests` 通过；`packages/asset-pipeline` `52 pass / 0 fail / 1 skipped`（显式 opt-in `FS01_BAKE_TEST=1`） |
| `cargo test --workspace --locked` | 通过：全 workspace 单元测试与集成测试合计 `176 passed; 0 failed; 5 ignored`（5 项为 `fs01-parity-cli` 显式长跑压测/性能剖析） |
| `npm run ci:r2` | 通过：`typecheck`、`test`、`verify` 与 `verify:deterministic` 全部通过（23/23 受控资产文件 SHA-256 三方一致） |
| `npm run build:check` | 通过：`18-car-asset.js`（`230,508 B`）与 `index.html`（`1,989,602 B`）与源码严格一致 |
| `npm run ci:node` | 通过：全部 12 套传统 Node 套件通过（`53/53`、`157/157`、`37/37`、`18/18`、`27/27`、`11/11 DESIGN.md §17`、`99/99`、`25/25`、`41 review-render`、`38 dev-server`、`15 capture-docs`、`50 tooling`） |

---

## 6. 复现命令（锁定 `Node v22.22.1`）

```bash
export PATH="$HOME/.cargo/bin:$HOME/.local/share/pnpm/bin:$PATH"
node tools/verify-r3-renderer.mjs
pnpm -r typecheck && pnpm -r test
cargo test --workspace --locked
npm run ci:r2 && npm run build:check && npm run ci:node
```
