# R3 / R3.1 次世代 WebGPU / TSL 渲染管线阶段报告

## 1. 基线与交付范围

本报告汇总 **R3（R3-1 ~ R3-4，初版提交 `bc4bf44`）** 与 **R3.1（R3.1-1 ~ R3.1-6 审阅整改与门禁收口）** 的完整交付边界、审阅发现闭环（`R3-F01`～`R3-F30`）与全量自动化门禁实测结果。核心设计约束严格遵循 [contracts.v5-nextgen.md](contracts.v5-nextgen.md) §11–§13、[rust-webgpu-refactor-plan.md](rust-webgpu-refactor-plan.md) §4–§5 及 [r3.1-remediation-plan.md](r3.1-remediation-plan.md)。

- 审阅基线提交：`bc4bf44`（初版交付）、`b6d0972`（R3 审阅报告与 R3.1 整改计划归档）；
- R3.1 已合入前置批次：`a656d03`（`R3.1-1`）、`5e00414`（`R3.1-2`）、`e4bad3f`（`R3.1-3`）、`5956d84`（`R3.1-4`）、`9dd6def`（`R3.1-5`），叠加本轮 `R3.1-6` 门禁去假绿、堆斜率根治、三项视觉精修与 CI 接线。

### 完整交付文件清单

- **渲染包构建与类型配置**：
  - [packages/renderer/package.json](../../packages/renderer/package.json)、[packages/renderer/tsconfig.json](../../packages/renderer/tsconfig.json)、[packages/renderer/vite.config.ts](../../packages/renderer/vite.config.ts)、[packages/renderer/vitest.config.ts](../../packages/renderer/vitest.config.ts)
- **渲染引擎核心与着色器源码（`packages/renderer/src/`）**：
  - 入口与引擎：[index.ts](../../packages/renderer/src/index.ts)、[engine.ts](../../packages/renderer/src/engine.ts)、[assets.ts](../../packages/renderer/src/assets.ts)、[environment.ts](../../packages/renderer/src/environment.ts)、[materials.ts](../../packages/renderer/src/materials.ts)、[lifecycle.ts](../../packages/renderer/src/lifecycle.ts)、[types.ts](../../packages/renderer/src/types.ts)、[three-webgpu.d.ts](../../packages/renderer/src/three-webgpu.d.ts)
  - 车身、悬架、场地、相机、后处理与探针：[car.ts](../../packages/renderer/src/car.ts)、[carGeometry.ts](../../packages/renderer/src/carGeometry.ts)、[suspension.ts](../../packages/renderer/src/suspension.ts)、[venue.ts](../../packages/renderer/src/venue.ts)、[postprocessing.ts](../../packages/renderer/src/postprocessing.ts)、[camera.ts](../../packages/renderer/src/camera.ts)、[probes.ts](../../packages/renderer/src/probes.ts)
  - TSL 着色器：[shaders/bodyDeform.ts](../../packages/renderer/src/shaders/bodyDeform.ts)、[shaders/torsionBar.ts](../../packages/renderer/src/shaders/torsionBar.ts)
  - 物理同源特效：`packages/renderer/src/fx/`（[index.ts](../../packages/renderer/src/fx/index.ts)、[brakeGlow.ts](../../packages/renderer/src/fx/brakeGlow.ts)、[skidSparks.ts](../../packages/renderer/src/fx/skidSparks.ts)、[tireMarks.ts](../../packages/renderer/src/fx/tireMarks.ts)、[aeroStreamlines.ts](../../packages/renderer/src/fx/aeroStreamlines.ts)）
- **单元测试、浏览器真实 WASM 验证与 CI 门禁**：
  - Vitest 5 套单元测试：`packages/renderer/test/{r3-core,r3-car,r3-pbr,r3-venue,r3-fx}.test.ts` 与 [asset-pipeline-deformation.d.ts](../../packages/renderer/test/asset-pipeline-deformation.d.ts)；
  - 浏览器验证页面与真实 WASM 物理接线：[packages/renderer/test/browser/index.html](../../packages/renderer/test/browser/index.html)、[packages/renderer/test/browser/r3-browser.ts](../../packages/renderer/test/browser/r3-browser.ts)；
  - 无头 Chrome 156 CDP 自动化门禁器：[tools/verify-r3-renderer.mjs](../../tools/verify-r3-renderer.mjs)；
  - 根 CI 与工作流接线：[package.json](../../package.json)、[.github/workflows/ci.yml](../../.github/workflows/ci.yml)；
  - 原始实测报告与截图输出：`target/.tmp-review/r3-renderer-report.json`、`target/.tmp-review/r3-screenshots/r3-*.png`。

### 受控资产与红线隔离状态

- R2 受控清单 [manifest.v1.json](../../packages/asset-pipeline/assets/manifest.v1.json) 实测 `sourceHash` 为 `2a949e83c2f72ad93b23d64e3bc545461c31dabfcb137363d536e2b7bc44c145`；`npm run ci:r2` 三方 SHA-256 与双进程确定性校验全部通过；
- 全部 22 项二进制 R2 资产（`fs01-2026-car.glb`、`studio-env.bin`、20 张 `.ktx2`）、`src/*`、`index.html`、`crates/*` 与 `packages/protocol/src/schema.ts` 冻结字段全程零改动。

---

## 2. 测试环境与 §13 硬件 / 软件元数据

全部浏览器门禁测量与截图均由 [tools/verify-r3-renderer.mjs](../../tools/verify-r3-renderer.mjs) 在同一受控环境采集（`2026-12-01T16:42:19Z`–`16:56:27Z`，串联于全仓 `npm run ci`）：

| 元数据项 | 实测值 |
| --- | --- |
| CPU / 物理核与逻辑核 | `AMD Ryzen 7 8700G w/ Radeon 780M Graphics`（`6` physical cores / `12` logical cores） |
| 系统内存 | `16,771,723,264 B`（`15.62 GiB`） |
| 操作系统与 Node | `Linux 6.18.58.1-microsoft-standard-WSL2 x86_64 GNU/Linux`、`Node v22.22.1` |
| 基线提交 | `9dd6defc0a3262802d769574a37a3c1354d15a11`（+ `R3.1-6` 工作区改动） |
| 浏览器 | Google Chrome `156.0.0.0`（Headless Chrome / V8 `15.6`） |
| 视口与缩放 | `1280 × 720`（另含 `1920 × 1080` `balanced` 专项采样），`dpr = 1` |
| 节流策略 | `CPU/network unthrottled (CDP throttling disabled); software fallback adapter (google/swiftshader) in headless WSL2` |
| Primary Run GPU 后端 | WebGPU fallback adapter（`vendor: "google"`，`architecture: "swiftshader"`，`isFallbackAdapter: true`；支持 `timestamp-query`、`texture-compression-bc` 等特性）；同会话 WebGL2 检测：`ANGLE (Mesa, Vulkan 1.4.335 (llvmpipe), llvmpipe)`、`bptc: true`、`timerQuery: true` |
| Fallback Run GPU 后端 | 关闭 `--enable-unsafe-webgpu` 后 `navigator.gpu.requestAdapter() === null`，自动降级为 `webgl2`（`bptc: true`、`timerQuery: true`） |

> **硬件约束诚实声明（§13，`hardwareGpuGateStatus: "DEFERRED_NO_HW_GPU"`）**：当前无头 WSL2 宿主机无硬件 GPU 直通，WebGPU 运行于 SwiftShader 软件回退适配器（`isFallbackAdapter: true`）。为避免 Dawn `TimestampQueryPool` 在 SwiftShader 下的已知崩溃，WebGPU GPU 时间戳查询在 `isFallbackAdapter === true` 时受保护关闭（`timerQuerySupported = false`、`gpuFrame = null`）。因此 `1920×1080` `Balanced` 档实机硬件 GPU `p95 <= 3.5 ms` 指标在本报告与 JSON 中显式标注为 **`DEFERRED_NO_HW_GPU`**，留待具备实体 GPU 的宿主/CI 补测，绝不以软件提交耗时替代硬件 GPU 耗时。

---

## 3. R3.1 整改闭环汇总（`R3-F01`～`R3-F30`）

| 批次 | 提交 / 状态 | 关闭的审阅发现 | 核心技术闭环 |
| --- | --- | --- | --- |
| `R3.1-1` | `a656d03` ✓ | `R3-F07`, `R3-F11`, `R3-F30`（部分） | 开启 `noImplicitAny: true` 与 `tsc --skipLibCheck false` 零错误；补齐 `vite.config.ts` 库构建；同步 `DEFAULT_RIG_CONFIG` 与 `packages/protocol` 唯一真源；移除未用依赖 `meshoptimizer` 并同步 `manifest.v1.json#sourceHash` |
| `R3.1-2` | `5e00414` ✓ | `R3-F03`（引擎部分）, `R3-F04`（引擎部分）, `R3-F05`（引擎/生命周期部分）, `R3-F12`, `R3-F25`, `R3-F30`（部分） | 单帧 `drawCallBreakdown`（`mainScene / shadow / postProcessing`）与双后端热切灯光/阴影重建一致；补齐后处理懒建材质与阴影贴图释放、失败回滚与释放后守卫；修正相机偏航/有限数防线/安全区/`roadGroup` 坡度横坡旋转、随车阴影与 `sampleStudioEnvCpu` mip 偏移 |
| `R3.1-3` | `e4bad3f` ✓ | `R3-F02`, `R3-F08`, `R3-F09`, `R3-F10`, `R3-F22`（几何/方向盘/阴影部分）, `R3-F26`, `R3-F30`（部分） | 修正翼面拱度、`rear-wing-flap2` 增量角、前 ARB 闭链与后轮羊角/半轴防尘套几何；拆分方向盘随转向旋转与贴花 `uvClamp`；升级 `sceneProbe` 与 `suspensionPackagingProbe` 为全量真实网格/包络探针（18,532 采样点） |
| `R3.1-4` | `5956d84` ✓ | `R3-F01`, `R3-F14`, `R3-F15`, `R3-F16`, `R3-F17`, `R3-F21`, `R3-F22`（材质部分）, `R3-F28`, `R3-F30`（部分） | `cloneNodeMaterialWithPbr` 保留全部非 Node PBR 标量；裁剪 29 项未用预置材质；修正 `carbonNormal` Y 极性与碳纤底板光学；原生 `scene.backgroundNode` + 线性空间 `bottomWarm`；GTAO 接 `DenoiseNode` + 透明物 MRT `normal` 隔离 + 可逆 `customProgramCacheKey` + LDR 后置 `SMAA`；试验场接地阴影、低 IBL 校准与单一动态 Contact Shadow |
| `R3.1-5` | `9dd6def` ✓ | `R3-F13`, `R3-F18`, `R3-F27` | FX 跨 `reset`/`seek` 自动清场、暂停 `simDt === 0` 严格冻结、`0.05×–2×` 倍速与仿真时间同步；流线相位单调积分防重刹倒流；局部标架胎烟/火花方向、四角滑块非对称映射与 `instancedMesh.count` 收紧；软粒子胎烟与高速拉丝火花 |
| `R3.1-6` | 本次收口 ✓ | `R3-F03`（门禁部分）, `R3-F04`（门禁部分）, `R3-F05`（60 轮 `balanced` 门禁与堆斜率根治）, `R3-F06`, `R3-F19`, `R3-F20`, `R3-F23`, `R3-F24`, `R3-F29`, 视觉复验 3 项精修 | 浏览器/CDP 探针去假绿（`rAF` + WebGPU/WebGL2 底层 Draw 计数 + 全流程末尾 CDP 快照与双会话属性强判 + PNG 像素核验 + 零 404）；根治 60 轮 `balanced` 生命周期堆泄漏（`KTX2Loader` 有界复用、`GPUDevice` 销毁、TSL 单例/缓存解绑、原型零去优化，斜率 **`-601.1 B/cycle < 512`**）；加固 5 套 Vitest 负例；三项视觉精修（侧箱清漆零 Bloom 白晕 + `559°C` 盘辉光平衡、水平碳纤底板暗缎织纹、连续无断珠飘散胎烟与清晰双肩胎痕）；全量接入 `npm run ci` 与 `.github/workflows/ci.yml` |

---

## 4. R3-1 ~ R3-4 出口门禁逐项实测结果（26/26 PASS）

### 4.1 R3-1：WebGPU 初始化、预烘焙环境、双后端切换、降级、CDP 拦截与 `20 -> 60` 双次 GC 生命周期

| 检查项 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| WebGPU 初始化与预烘焙环境 | `backend === "webgpu"`、`scene.environment === null`、`studioEnv.texture.isPMREMTexture === true`、`flipY === false`、`generateMipmaps === false` | `backend: "webgpu"`，首帧 `triangles: 242,501`，`gpuPasses: 21`，`gpuTotalDraws: 49`（`mainScene: 25, shadow: 5, post: 19`） | PASS |
| `studio-env.bin` 光照方向校验 | `+Y` 顶灯平均亮度 `> -Y` 地面亮度 | `+Y = 4.8931` vs `-Y = 0.1173`（`ratio = 41.72x`） | PASS |
| 运行时 `PMREMGenerator` / 构建期 `Raycaster` | 均 `=== 0` | `pmremCalls: 0`、`raycasterBuildCalls: 0` | PASS |
| 相机预设与交互模式 | 全部 10 预设 + `followOrbit` / `chase` | `presetCount: 10`（透视/正交坐标全部有限且准确）+ `followOrbit` / `chase` | PASS |
| 双后端热切换（`webgpu ↔ webgl2 ↔ webgpu`） | 切换前后三角形与阴影 Draw 数 100% 一致 | `triangles: 242,501 -> 242,501 -> 242,501`；`shadowDraws: 5 -> 5 -> 5`；`webgl2TotalDrawsMid: 49` | PASS |
| 无 WebGPU 时自动降级与切档 | 自动降级 `webgl2` 且 `balanced <-> performance <-> balanced` 稳定无泄漏 | `backend: "webgl2"`、`visibleDrawCalls: 24`、`triangles: 242,501 -> 242,495 -> 242,501`、`passCount: 18 -> 13 -> 18`、`glDraws: 49 -> 43 -> 49`、`leakCount: 0` | PASS |
| `balanced` 60 轮原型级 GPU 资源与 DOM/事件泄漏 | `protoActiveDelta === 0`、`domNodeDelta === 0`、`eventListenerDelta === 0`、`maxLeak === 0` | 60 轮累计创建并完全释放 `geometries: 25,320`、`materials: 5,280`（+60 WeakMap ShadowMaterial）、`textures: 2,880`（+1,080 模板纹理）、`renderTargets: 1,080`；末轮 `192 -> 0`，`protoActiveDelta.total = 0`，`domNodeDelta = 0`，`eventListenerDelta = 0` | PASS |
| `20 -> 60` 轮双次 GC JS 堆斜率（§13） | `heapSlopeBytesPerCycle < 512 B/cycle` | `heapAt20Bytes = 9,341,200 B`、`heapAt60Bytes = 9,317,156 B`、`heapDeltaBytes = -24,044 B`、**`heapSlopeBytesPerCycle = -601.1 B/cycle`** | PASS |
| CDP 全流程 `Canvas2D` / 交换链 / 网络 / 校验错误 | `canvas2dContexts/offscreen2dContexts/drawCalls/uploads/exports/bitmaps === 0`；`alphaMode: "opaque"`；`alpha: false, preserveDrawingBuffer: false`；零外部请求、零 404、零错误 | Primary（63 次 WebGPU configure 全 `opaque`、1 次 WebGL2 合规）& Fallback 均 `0` Canvas2D、`0` 外部请求、`0` HTTP 404、`0` 页面报错、`0` Dawn 校验错误 | PASS |

### 4.2 R3-2：TSL GPU 参数化变形、零 CPU 重建、全量探针与 Draw Call 预算

| 检查项 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| 动态尺寸扫掠（`wheelbase 3.20..3.90`、轮距、轮径、胎宽） | `0` 次 CPU 网格重建、Uniform `< 16`、`Raycaster = 0`、每次扫掠真实 WebGPU 提交 | `uniformCount: 12`、`geometryBuilds: 21 -> 21`（`0` 重建）、`updateDimsCalls: 5`、`raycasterCalls: 0`、`sweepGpuDraws: [49, 49, 49, 49, 49]`、单次耗时 `[0.65, 0.505, 1.08, 0.39, 0.525] ms` | PASS |
| 极端参数 × 动态工况全量场景与悬架包络探针（`min` / `default` / `max`） | `rearBodyGapMm / rearWingPylonOverlapMm / floorWheelPenetrations / floorStayMisses / quantizedDecalBuriedVertices = 0`，内部悬架 `outside === 0` | 三档全部零穿模零埋点：`outside = 0 / 18,532 checkedPoints`（较初版 862 点扩展 21.5× 覆盖全内部构件），最小净空 `0.08 mm`（`min`）、`0.00 mm`（`default`）、`0.03 mm`（`max`） | PASS |
| 常态 & 剖视（`xray`）主场景 Draw Calls | 均 `<= 28` | 常态 `normalVisible = 24`（底层 GPU `mainSceneDraws = 25, shadowDraws = 5, postDraws = 19, total = 49`，车身估算 `17`）；`xray` `xrayVisible = 23`（底层 GPU `mainSceneDraws = 25, shadowDraws = 3, postDraws = 19, total = 47`，车身估算 `16`） | PASS |

### 4.3 R3-3：三档质量预设拓扑差异、`1080p` 采样与零全屏 CSS 合成层

每档预热 30 帧后以真实 `requestAnimationFrame` 采样 30 帧：

| 质量预设 / 分辨率 | 三角形数 | Pass / GPU Pass / MRT | GTAO 缩放 & 采样 / DPR 上限 | CPU 提交耗时（`mean / p50 / p95 / max`，SwiftShader） | GPU 时间戳门禁状态 |
| --- | ---: | --- | --- | --- | --- |
| `balanced`（`1280×720`） | `242,501` | `18 / 21 / MRT 2` | `0.5× / 8` · `dprCap = 1.5`（`1920×1080` @2×） | `7.945 / 7.165 / 10.090 / 13.760 ms` | `null`（`timerQuerySupported: false`） |
| `performance`（`1280×720`） | `242,495` | `13 / 15 / MRT 1` | `关闭 / 0` · `dprCap = 1.0`（`1280×720` @2×） | `7.275 / 6.055 / 14.530 / 16.590 ms` | `null`（`timerQuerySupported: false`） |
| `ultra`（`1280×720`） | `242,501` | `18 / 21 / MRT 2` | `1.0× / 16` · `dprCap = 2.0`（`2560×1440` @2×） | `8.951 / 8.485 / 11.520 / 15.180 ms` | `null`（`timerQuerySupported: false`） |
| `balanced`（`1920×1080`） | `242,501` | `18 / 21 / MRT 2` | `0.5× / 8` · `dpr = 1` | `8.102 / 8.070 / 10.225 / 12.980 ms` | **`DEFERRED_NO_HW_GPU`** |

- 全屏 DOM 叠层审查（含负例自检）：`domOverlays.ok = true, inspectedElements = 11, canvasCount = 1, canvasCoversViewport = true, selfTestDetectedViolation = true, violations = []`。

### 4.4 R3-4：真实 WASM 物理驱动特效与单源只读隔离证明

通过 `apps/web` 的真实 `PhysicsWorkerClient`（500 Hz，`dtS = 0.002`）驱动 `packages/renderer`：

| 检查项 | 门限 | 实测结果 | 状态 |
| --- | --- | --- | --- |
| 静止状态（`restFx`） | 全特效静默、零激活绘制 | `activePassCount: 5, activeDrawCalls: 0`，`brakeGlowIntensities: [0, 0, 0, 0]`，全粒子与胎痕 `= 0` | PASS |
| `300 -> 80` 重刹（`aeroHeavyBrake`，320 步） | 前盘温 `> 350 °C` 触发热发光 + 抱死胎烟/胎痕 + 流线 | `maxFrontTempC: 559.02 °C`、`maxBrakeGlow: 0.28`、`peakSmoke: 256`、`peakMarks: 512`、`peakStreamlines: 12`、`peakLockOrSlide: true`；采样帧 `activeDrawCalls: 3`、`brakeGlowIntensities: [0.2398, 0.2398, 0.2802, 0.2802]` | PASS |
| `290 km/h` 高速过路肩（`aeroHighSpeedKerb`，150 步） | `bumpStopForce > 0` 触发非对称钛合金火花 | `maxBumpForceN: 7,565.4 N`、`peakSparks: 158` | PASS |
| 特效开关严格隔离与物理逐位一致 | 关闭 FX 时 FX GPU Pass `= 0`，50 步 WASM 帧与快照逐位一致 | `fxOnPassCount: 5 -> fxOffPassCount: 0`，`bitExactFrames: 50`，`replaySnapshotBitExact: true` | PASS |

---

## 5. 视觉截图核验（1280 × 720，4/4 PASS）

以下 4 张截图由 `tools/verify-r3-renderer.mjs` 在最终 `npm run ci` 中自动生成，均通过 Node 端 PNG 像素分布/区域对比度/互异哈希核验及人工逐张目视复验（无个人绝对路径）：

| 场景 | 相对路径与像素摘要 | 目视复验结论 | 状态 |
| --- | --- | --- | --- |
| 默认整车总览 | `target/.tmp-review/r3-screenshots/r3-default-overview.png`（`triangles: 228,685`、`lumaMean: 18.61`、`lumaStdDev: 27.81`、`regionalContrast: 21.62`、`sha256: 0715554b...`） | 午夜蓝（`0x0a1830`）与冰川白清漆漆面锐利，**侧箱肩部零白晕 Bloom 过曝**；水平碳纤底板呈深暗缎面织纹；前后翼端板与贴花零穿模；底边暖光红斑消除；台面投影与外圈摄影棚圆环清晰，GTAO 平滑无噪点 | **PASS** |
| `xray` 内部透视剖视图 | `target/.tmp-review/r3-screenshots/r3-xray-cutaway.png`（`triangles: 224,089`、`lumaMean: 19.07`、`lumaStdDev: 23.19`、`regionalContrast: 22.79`、`sha256: e4b1dca2...`） | 蓝图青（`0x86b5ff`）半透明车壳深度叠序稳定、零 GTAO 噪点；前后摇臂、推/拉杆、扭杆、防倾杆、转向柱、传动轴、重心标靶与四角载荷箭头清晰可辨 | **PASS** |
| 重刹热盘发光 + 抱死胎烟/胎痕 | `target/.tmp-review/r3-screenshots/r3-heavy-brake-fx.png`（`triangles: 269,411`、`brakeGlow: [0.24, 0.24, 0.28, 0.28]`、`activeSmokePuffs: 256`、`activeTireMarks: 232`、`activeStreamlines: 12`、`sha256: 2c972016...`） | `559°C` 前制动盘呈温暖红橙 HDR 发光与柔和辉光；胎烟连续丝缕飘散（彻底消除分粒“棉球串”与前导流板穿模）；暗色沥青上前后抱死双肩胎痕清晰可见；试验场地面真阴影、低 IBL 暗雾与红白路肩锐利 | **PASS** |
| 高速路肩触底钛合金火花 | `target/.tmp-review/r3-screenshots/r3-kerb-sparks-fx.png`（`triangles: 224,275`、`activeSparks: 156`、`activeStreamlines: 12`、`lumaMean: 35.98`、`maxGridContrast: 61.39`、`sha256: 2a39a817...`） | 细长高速拉丝金白钛合金火花尾迹伴随暖琥珀辉光；暗色碳纤底板、清晰红白路肩、真实地面投影、平滑暗雾与青色气动流线表现完整 | **PASS** |

---

## 6. R3.1 §5 全量收口验收实测清单（9/9 零豁免 PASS）

以下全部 9 项验收命令均在默认严格模式（锁定 `Node v22.22.1`，零跳过/豁免环境变量）下退出码 `0`：

| # | 验收命令 | 实测结果 | 退出码 |
| --- | --- | --- | ---: |
| 1 | `node -v` | `v22.22.1` | `0` |
| 2 | `cargo test --workspace --locked` | 全 workspace 通过：合计 `176 passed; 0 failed; 5 ignored`（`fs01-math` 13、`fs01-physics` 95、`fs01-parity-cli` 44 + 5 显式长跑压测、`fs01-wasm` 24） | `0` |
| 3 | `crates/fs01-wasm/build.sh build` | Raw/Bound 全部导出核验通过；体积 `rawBytes: 269,187 B`、`gzipBytes: 122,484 B <= 122,880 B`（`targetMet: true`） | `0` |
| 4 | `pnpm -r typecheck`（另叠加 `tsc -p packages/renderer/tsconfig.json --noEmit --skipLibCheck false`） | `packages/protocol`、`packages/asset-pipeline`（18 模块语法校验）、`packages/renderer`（含 `--skipLibCheck false` 严格库校验）、`apps/web` 全零错误 | `0` |
| 5 | `pnpm -r test` | `packages/protocol` `9 files / 39 passed`；`packages/renderer` `5 files / 83 passed`；`apps/web` `5 files / 25 passed`；`packages/asset-pipeline` `52 pass / 0 fail / 1 skipped`（显式 opt-in `FS01_BAKE_TEST=1`） | `0` |
| 6 | `pnpm -r build` | `packages/protocol`、`packages/renderer`（Vite 库产物）与 `apps/web` 全部构建通过 | `0` |
| 7 | `node tools/verify-r3-renderer.mjs` | `RESULT PASS`（26/26 门禁通过，`ok: true`，`heapSlopeBytesPerCycle = -601.1 B/cycle < 512`，`http404Count = 0`，4/4 截图像素与目视核验通过） | `0` |
| 8 | `node tools/test-wasm-browser.mjs` | `RESULT PASS`（18/18 协议、4-Worker 扫掠、60 轮生命周期零泄漏与堆斜率门禁全通过） | `0` |
| 9 | `npm run ci` | 全链通过：`build:check`（`18-car-asset.js` `230,508 B` & `index.html` `1,989,602 B` 与源码一致）+ `ci:r2`（52 pass + 23/23 SHA-256 三方一致 + 双进程确定性通过）+ `ci:r3`（`ci:r3:unit` + `ci:r3:browser` 26/26 PASS）+ `ci:node`（12 套传统 Node 套件全通过：`53/53`、`157/157`、`37/37`、`18/18`、`27/27`、`11/11 §17`、`99/99`、`25/25`、`41 review-render`、`38 dev-server`、`15 capture-docs`、`50 tooling`）+ `ci:browser`（`test:browser`、`test:suspension`、`test:camera`、`125 ui`、`31 review-ui`、`12 visual-stability` 全通过）+ `audit:baseline`（`51/51 checks`，`baseline: match`） | `0` |

---

## 7. 复现命令（锁定 `Node v22.22.1`）

```bash
export PATH="$HOME/.local/share/pnpm/bin:$HOME/.cargo/bin:$PATH"
node -v
cargo test --workspace --locked
crates/fs01-wasm/build.sh build
pnpm -r typecheck
pnpm -r test
pnpm -r build
node tools/verify-r3-renderer.mjs
node tools/test-wasm-browser.mjs
npm run ci
```
