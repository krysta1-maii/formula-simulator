# R2 离线资产管线阶段报告（含 R2.1 整改闭环）

## 1. 基线与交付范围

本阶段以提交 `76bfdc03254ab9a392df12dec905493eb97803aa`（R2-0、契约 v5.2）为基线，完成 R2-1 / R2-2 离线资产管线并在 R2.1 整改中完成全部 31 项审阅发现（`R2-F01`–`R2-F31`）闭环与 `Node v22.22.1` 基线统一，未修改任何已冻结的体积、显存或解码耗时门禁。

入口说明见 [asset-pipeline README](../../packages/asset-pipeline/README.md)，冻结消费契约与二进制线协议见 [contracts.v5-nextgen.md](contracts.v5-nextgen.md) §12。正式产物包括：

- [fs01-2026-car.glb](../../packages/asset-pipeline/assets/fs01-2026-car.glb)；
- 20 张 `textures/*.ktx2`；
- [studio-env.bin](../../packages/asset-pipeline/assets/studio-env.bin)；
- [manifest.v1.json](../../packages/asset-pipeline/assets/manifest.v1.json)。

本阶段只完成纯离线资产闭环。R3 的浏览器渲染、启动烘焙计数、运行时 Raycaster 与内部悬架包络门禁，以及 R5 的 PWA/Tauri 断网门禁，不在本报告中提前声明通过。

## 2. R2-1：车身 GLB

### 2.1 曲面、分区、解量化与切线

[原车身生成器](../../tools/build-car-asset.mjs) 新增只读源分件导出，旧 FS01 生成路径保持兼容。[mesh-baker.mjs](../../packages/asset-pipeline/src/mesh-baker.mjs) 复用原放样、翼型、镜像和闭合校验，不另写一套曲面方程。

36 个独立闭合子壳全部水密且 `signedVolume > 0`；最小值为 `5.587266151884086e-5 m³`。九个核心分件和四个 `envelope-*` 名称均保留。`_ZONE_ID` 是未归一化 `UNSIGNED_BYTE (5121)`：标准七区 `front`/`rear`/`bodyRearBridge`/`gearbox`/`frontSpan`/`rearSpan`/`bridge` 对应 `0..6`，R2.1 新增两项专用分区值 `254`（`dual:bridge+bodyRearBridge`）与 `255`（`rearWingFlap2Local`）。

编码实现使用 glTF Transform 的 [meshopt 接口](https://gltf-transform.dev/modules/functions/functions/meshopt) 与 [MikkTSpace tangents 接口](https://gltf-transform.dev/modules/functions/functions/tangents)，KTX2 使用本地 [ktx2-encoder](https://github.com/gz65555/ktx2-encoder) WASM 编码器。

[deformation.mjs](../../packages/asset-pipeline/src/deformation.mjs) 保留七区映射、底板非线性映射、解析法向并补齐雅可比切线变换 `deformTangent`。核心 GLB 使用未映射 REF 源坐标，避免底板在 REF 下二次变形；`KHR_mesh_quantization` 前置节点矩阵解量化（`node.getMatrix()`）与三类 `uvQuantization` 规则（`closedShell`: `originalUV = storedUV * 16 - 8`；`decalPatch`: 顶向下 `1 - v` 无需缩放；`detailMesh`: 逐节点动态 AABB 量化）均写入 `manifest.v1.json` 的 `sourceStats`。扫描体端盖（`nose-pitot`、`rear-floor-stays`）已补齐平面 UV 并做切线正交化，全部 31 个图元满足 `max|N·T| <= 0.05`。

### 2.2 贴花与附着件

原源码有 17 个投射贴花调用点，展开左右后为 31 个投射贴片；再加一个解析活动后翼贴片，共 32 个物理贴片。GLB 保存 18 个逻辑组及 `patchIds 0..31`（不再输出冗余顶层 `attachments: []`）。

- **文字贴花 V 轴对齐与混合提示**：全部 18 个 `decalPatch` 导出为 glTF 标准顶向下 `TEXCOORD_0.y = 1 - v`（`uvTopDown: true`），与顶左 KTX2（`texelOrigin: "top-left"`、`flipY: false`）一致。7 组文字贴花通过 `atlasBinding` 显式绑定合并后的 8 区图集（`sidepod-decal` 直接绑定单一 `sidepod-26`，无 `alternateRegions`），GLB 材质声明 `alphaMode: "BLEND"`，清单 `renderHints` 标注 `blendMode: "straight-alpha"`、`premultipliedAlpha: false`、`depthWrite: false` 与 `polygonOffset: { factor: -1, units: -1 }`，R3 按 `atlasUV = uv * uvSize + uvTopLeft` 采样；11 组非文字贴花 `atlasBinding: null`、`alphaMode: "OPAQUE"`；`padPlate` 不绑定到车身。
- **活动后翼贴花（`zoneId = 255`）**：`rear-wing-decal` 挂于 `rear-wing-flap2` 活动襟翼节点，声明 `coordinateSpace: "rear-wing-flap2-local"` 与 `deformationMode: "rear-wing-flap2-local"`，并在 `activeNodes` / `activePivot` 冻结枢轴元数据（`basePosition: [-2.248, 0.872, 0]`、`baseAngle: -0.34`、`aeroScale: 0.88`，完整世界公式 `T([basePosition[0] + dRear, ...]) · Rz(baseAngle + aeroAngle * aeroScale) · diag(1, 1, rearSpanScale) · p_local`）。65 点解析底面验证：源网格最大垂直残差 `1.00621e-9 m`、最小法向净空 `0.002727322 m`；量化读回最大垂直残差 `0.0000481694 m`、最小法向净空 `0.002681586 m`（下界 `0.002648238 m`），漏点和埋入均为 0。
- **量化穿透消除**：R2.1 通过量化宿主壳体法向重投影消除了 `shark-fin-trim` 相对 13-bit 量化 `envelope-engine-cover` 的 5 顶点穿透；17 组投射贴花经 Möller–Trumbore 三射线奇偶校验 + `rear-wing-decal` 65 点解析校验，全部 18/18 贴花满足 `quantizedBuriedVertices === 0`。原前翼端板 REF 右/左上后角漏点在离线 VM 装配中将 `y = 0.360` 收窄至 `0.358` 后 `rayMisses = 0`，旧 `src/js/20-car.js` 未被改写。
- **四类附着件（`detailMesh`）**：拉杆 2 根、皮托管 1 组、侧箱百叶 22 片、引擎盖百叶 20 片，均采用显式计数与健康门禁校验。`rear-floor-stays` 升级为 `zoneId = 254`（`deformationMode: "dual-anchor-sweep"`）配合逐顶点 `_ZONE_WEIGHT`（`FLOAT 5126`）在 `bridge (6)` 与 `bodyRearBridge (2)` 双锚点间变换。`sidepod-louvers` / `engine-cover-louvers` 按 `bodyRearBridge` 连续拉伸（极限轴距 `L = 3.90 m` 下相对刚体放置最大偏离 `6.83 mm <= 7.0 mm` 契约边界）。

### 2.3 GLB 实测

| 项目 | 实测（Node v22.22.1） | 门限 |
| --- | ---: | ---: |
| 原始字节 | 597,744 B（583.734 KiB，余量 +16,656 B） | <= 614,400 B |
| gzip -9 | 282,465 B（275.845 KiB，余量 +4,255 B） | <= 286,720 B |
| 图元 | 31 | 9 核心 + 18 逻辑贴花 + 4 附着件 |
| 顶点 / 三角形 | 47,533 / 75,968 | 属性计数一致 |
| 退化面 / 倒置面 | 0 / 0 | 0 / 0 |
| 跨轴 UV / 漏投射 / 量化埋入 | 0 / 0 / 0 | 0 / 0 / 0 |
| 最大切线法向点积 `max\|N·T\|` | <= 0.05（全部 31 图元通过） | <= 0.05 |
| 必需扩展 | `EXT_meshopt_compression` + `KHR_mesh_quantization` | 声明、4B 对齐并真实读回 |

31 个图元、157 个 Meshopt 视图的属性编码字节精确合计为（解压 `1,597,464 B`，压缩 `518,314 B`）：`POSITION 201,582 B`、`NORMAL 55,490 B`、`TEXCOORD_0 127,193 B`、`TANGENT 47,902 B`、`_ZONE_ID 4,055 B`、`_ZONE_WEIGHT 446 B`、共享 `INDICES 81,646 B`（合计 `518,314 B`，无删减几何）。

### 2.4 参数矩阵与解码时间（§13 完整性能元数据）

矩阵覆盖 3 个轴距、3 组轮距、3 个轮径和 3 组轮宽，共 81 组尺寸；每组包含 `0°`、`+18°`、`-18°` 转向检查，并**直接对烘焙量化读回的 GLB 顶点执行变形对拍**（`bakedGlbVerified = true`）。实测 `failures = []`：

- `rearBodyGapMm = 0`、`rearWingPylonOverlapMm = 0`、`floorWheelPenetrations = 0`、`floorStayMisses = 0`、`missingAttachments = 0`、`decalRayMisses = 0`、`quantizedDecalBuriedVertices = 0`；
- 烘焙 GLB 变形读回误差：`rearWingDecalMaxErrMm = 0.0823 mm`（`<= 0.5 mm`）、`rearFloorStaysMaxErrMm = 0.1117 mm`（`<= 0.5 mm`）；
- 最大 `bargeboardMaxAbsZ = 0.9727793932`，`frontWingMaxAbsZ = 0.9792640209`，`bargeboardFrontExcessM = 0`。

原始计时只含 GLB 容器解析和 Meshopt buffer 解码，不含 NodeIO 文档对象、Three.js 场景对象或 GPU 上传。通过独立进程 `pnpm --dir packages/asset-pipeline bench:glb`（`measurementMode: "cold-standalone-process"`，`warmup: 30`，`samples: 60`）实测：

| 指标 / 元数据项 | 实测值 |
| --- | --- |
| `coldReadyMs` | `0.638 ms` |
| `firstDecodeMs`（真冷态首次解码，单列） | `4.247 ms` |
| `median`（预热 30 次、正式 60 次） | `1.340 ms` |
| **`p95`**（门限 `< 5.0 ms`） | **`1.892 ms`** |
| `max`（波动记录，不冒充 `p95`） | `2.068 ms` |
| CPU / 逻辑核数 | `AMD Ryzen 7 8700G w/ Radeon 780M Graphics`（`12` logical cores） |
| 内存（RAM） | `16,771,723,264 B`（`15.62 GiB`） |
| 操作系统与运行时 | `linux x64`、`Node v22.22.1`、`pnpm@12.5.1` |
| 浏览器 / GPU / Driver / DPR / 分辨率 | `not applicable (Node buffer decode)` |
| 基线提交与构建哈希 | `gitBase: 2342b2f`、`sourceHash: 220006df8effc69cffda7f5627ef308276d4bf1fabd19823c2ee821b6946402e` |
| 电源策略与节流状态 | `powerPolicy: unspecified`、`throttling: none requested by this runner` |

## 3. R2-2：纹理与环境

### 3.1 源覆盖、图集与碳纤维 PBR

[raster.mjs](../../packages/asset-pipeline/src/raster.mjs) 在隔离的 Node VM 中执行原绘制函数，使用固定 CPU Canvas 和包内 DejaVu Sans / Mono。完整字体[许可证](../../packages/asset-pipeline/fonts/LICENSE.txt)（含 Bitstream Vera 与 Arev Fonts 版权声明）随包保存，不依赖系统私有字体、远程字体、GPU 光栅或在线转码。

- **25 项逻辑源覆盖**：`10-scene.js` 的 14 项（含 `padPlate`）与 `20-car.js` 的 11 项全部覆盖，合并为 18 张 KTX2 再新增 `carbonNormal` 与 `carbonPbr`，共 20 张 POT 完整 mip 链 KTX2；全部写入 `texelOrigin: "top-left"`、`flipY: false` 与 `isNormalMap`。
- **采样器与 V 轴约定**：7 张双轴平铺纹理（`asphalt`/`provingGround`/`carbon`/`carbonBump`/`rubber`/`rubberBump`/`radiatorCore`）统一输出 `wrapS = wrapT = "repeat"`，`torsionStripe` 沿周向保持 `wrapS = "repeat"` / `wrapT = "clamp-to-edge"`，其余为 `"clamp-to-edge"`。非 GLB 运行时网格消费独立 KTX2 时遵循契约 §12.1 执行 `v' = 1.0 - v`。
- **8 区拉花图集（`decalAtlas.ktx2`）**：`1024×2048` POT UASTC+Zstd，合并同构左右侧箱标为单一 `sidepod-26`（8 区总计），提供 `>= 16 px` 外边距与 `>= 32 px` 区间隔离带（4×4 块对齐、零边界裁切），清单输出 `sourceWidth`/`sourceHeight`、`uvClamp`、`gutterPx: 16` 与 `maxSafeMipLevel: 4`。
- **碳纤维法线与 PBR**：`carbonNormal.ktx2`（Linear UASTC+Zstd）采用 `gpuFormat: { desktop: "BC7", mobile: "ASTC_4x4" }`、`normalYConvention: "opengl"`（`+Y = up`）；`carbonPbr.ktx2`（Linear UASTC+Zstd）采用 `R = anisotropy`、`G = roughness`（`[0.24..0.51]`）、`B = metallic`（`[0.06..0.10]`，均值 `~0.08`），两者均与 `carbon`/`carbonBump` 共享单频 `cell = 16` 斜纹高度场。
- **深度校验**：`verify-assets.mjs` 对全部 20 张 KTX2 执行 POT/完整 mip 链、双向 sRGB、DFD Alpha、`zstdDecompressSync` / BasisLZ 载荷切片与非零内容校验，单元测试并通过 Basis WASM RGBA32 解码验证像素方向、图集零渗色与法线相关性。

### 3.2 确定性环境包（`studio-env.bin`）

[environment-baker.mjs](../../packages/asset-pipeline/src/environment-baker.mjs) 使用 8 个矩形灯箱、1 个 32 段圆形地面反光和背景做 CPU 积分与经纬两趟高斯卷积，不调用 GPU `PMREMGenerator`。

`studio-env.bin` 遵循契约 §12.1 冻结的二进制线协议（RFC 1952 `gzip`，`mtime = 0`、`OS = 3`；解压后依次为 8 B `"FS01ENV1"` 魔数、`uint32LE` 头长、UTF-8 JSON 头、4 B 对齐填充、`6,291,456 B` RGBA16F CubeUV、`108 B` `Float32LE` SH9）：

- `768×1024` Linear `RGBA16F` 世界 `+Y` 朝上 CubeUV（`+Y` 顶棚灯箱亮度严格大于 `-Y` 地面反光，Alpha 恒为 Float16 `1.0` / `0x3c00`，11 个内部 LOD，`generateMipmaps = false`）；
- R2.1 将 Float16 尾数由 6-bit 升级为 **7-bit 显式尾数舍入**（最大相对误差 `0.390625%`）并增加 `0x7bff`（`65504`）饱和钳制与子正规数精确处理，消除清漆暗部色带风险；
- 尾部 `108 B` 9 系数二阶 RGB 球谐通过 `DataView.setFloat32(..., true)` 显式小端写入，标注物理量 `quantity: "radiance"`；解压总大小为 `6,295,104 B`；
- Three.js r180 WebGPU 消费契约冻结于头与清单 `webgpuConsumer`：上传为 `DataTexture` 并必须设 `isPMREMTexture = true` 且遵循 `forbidPMREMNode: true`（禁止经 r180 `PMREMNode` 消费以免 Y 轴倒置，统一经自定义 TSL `textureCubeUV(worldDir)` 采样）。

### 3.3 字节与显存

| 项目 | 实测（Node v22.22.1） |
| --- | ---: |
| 20 张 KTX2 | 870,559 B |
| `studio-env.bin`（7-bit Float16 + SH9） | 416,514 B |
| `manifest.v1.json` | 123,317 B |
| 合计（不含 GLB） | **1,410,390 B** |
| 上限 / 余量 | 1,433,600 B / **+23,210 B** |
| LDR RGBA8 同尺寸同 mip 基线 | 41,069,208 B |
| 桌面 BC7/BC3/BC1 | 9,088,144 B |
| 移动 ASTC_4x4/ETC2 | 9,088,144 B |
| 桌面 / 移动下降 | **77.8711% / 77.8711%**（门限 `>= 65%`） |

两端相同是因为桌面/移动所选目标格式逐图独立查表后具有相同块码率，不是复制结果。浮点环境没有混入 LDR 分母。

## 4. 可重复构建与产物身份

`verify:deterministic`（[reproduce.mjs](../../packages/asset-pipeline/src/reproduce.mjs)）在锁定 `Node v22.22.1` + `pnpm-lock.yaml` 环境下启动两个新进程构建到两个独立目录，并**同时比对双构建产物与仓库已提交的 `packages/asset-pipeline/assets/` 目录**。最终 23/23 个文件路径与 `SHA-256` 差异集合均为空（二进制逐字节确定性门禁针对固定 OS/架构、Node `22.22.1` 与锁定 lockfile 环境）。

| 文件 | SHA-256 |
| --- | --- |
| `fs01-2026-car.glb` | `5b010b10cb81edbf506f5cf72b25d88aa0c4a5b163e22619c8cf291c30430b75` |
| `studio-env.bin` | `770233a7ae2ed878631e8ff7eb6fcffa8be466c893231ab8f2bde173189f9643` |
| `manifest.v1.json` | `a706d670703fc606013ba98aec10930466962b7f8014d68f643e7398456b34a3` |

当前施工源码哈希 `sourceHash` 为 `220006df8effc69cffda7f5627ef308276d4bf1fabd19823c2ee821b6946402e`（纳入根 `package.json#engines.node`）。`manifest.v1.json` 中的 `toolVersions` 从 `packages/asset-pipeline/package.json` 动态读取并将 `node` 锁定为 `engines.node`（与宿主 `process.version` 解耦），由验证器强制核对非空且与源码一致。

## 5. 既有生成物与 Node 22 基线对齐（R2-F01 纠偏说明）

初版 R2 提交（`b468722`）曾在 nvm `Node v24.22.1` 环境下执行构建，而仓库 `package.json#engines.node` 与 `.github/workflows/ci.yml` 锁定基线为 `Node v22.22.1`。Node 24 与 Node 22 内置 `zlib` 压缩流存在字节差异，初版报告曾将该差异误判为“旧 `18-car-asset.js` 与生成器不一致”，并将 Node 24 压缩产物（`18-car-asset.js` `240,524 B` / `index.html` `1,999,618 B`）写回仓库，导致标准 `Node v22.22.1` 基线环境下 `npm run build:check` 与 `verify-assets.mjs` 失败。

R2.1 已统一切回锁定基线 **`Node v22.22.1`** 重建全部产物，将既有生成物完整恢复至 `76bfdc0` Node 22 确定性基线：

- `src/js/18-car-asset.js`：9 分件、540,874 B 原始解码数据（位置/法线/索引组合 SHA-256 `e3cc892eb0b8aa50cfa5c0ea9a8fbe26c6992bb955d396d3cc79e6276f774255` 不变），Node `v22.22.1` Deflate 压缩净荷 `157,971 B`，模块体积 **`230,508 B`**（SHA-256 `ad0a262b235255b6464feff5fbf445f2d8b049145b913c436f6541eeb5005b47`）；
- `index.html`：**`1,989,602 B`**（SHA-256 `4754534d50ea983b6480c608a15a813e6cb192daa026e2245534375dde7ce5e9`）；
- `npm run build:check`（`node tools/check-build.mjs --strict`）在 Node `v22.22.1` 下零偏差通过，且 `.github/workflows/ci.yml` 已同步锁定 `Node 22.22.1`、`pnpm@12.5.1` 与 `pnpm install --frozen-lockfile`。

该恢复仅修正构建所用 Node 基线版本，不改变旧几何或物理真值。

## 6. 验证记录与复现

在锁定环境 `Node v22.22.1` + `pnpm@12.5.1` 下已完成 R2.1 资产构建、专项单测与 R2 全套门禁验收（全仓 `npm run ci` 交由独立终审执行）：

| 命令 | 结果 |
| --- | --- |
| `npm run build:check` | 通过（`18-car-asset.js` `230,508 B`、`index.html` `1,989,602 B`，与 `76bfdc0` 零偏差） |
| `npm run build:assets:r2` | 通过（`46.88 s`，staging 构建 + 校验 + 原子替换 `assets/`） |
| `FS01_BAKE_TEST=1 node --test packages/asset-pipeline/test/mesh-baker.test.mjs packages/asset-pipeline/test/binary.test.mjs` | 16/16 通过，0 跳过（81 组烘焙 GLB 矩阵 0 失败） |
| `node --test packages/asset-pipeline/test/texture-baker.test.mjs` | 8/8 通过，0 跳过（含 Basis WASM 解码、图集零渗色与环境方向断言） |
| `npm run ci:r2` | 通过：`typecheck` 18/18 模块、`test` 52 pass / 0 fail / 1 skipped（显式 opt-in）、`verify` ok、`verify:deterministic` 23/23 SHA-256 三方一致 |
| `pnpm --dir packages/asset-pipeline bench:glb` | 通过：`coldReady 0.638 ms`、`firstDecode 4.247 ms`、`median 1.340 ms`、`p95 1.892 ms`（`< 5.0 ms`）、`max 2.068 ms` |

常规包测试中的 GLB 大集成用例保留显式开发开关 `FS01_BAKE_TEST=1`；阶段出口已通过显式集成、正式 `build`、`verify` 与双进程复建覆盖，不依赖跳过该用例。

旧 UI 套件曾在机构标签 DOM 条件上出现两次 2 秒等待竞争，已将 [test-ui-browser.mjs](../../tools/test-ui-browser.mjs) 的等待上限从 2 秒改为 5 秒，原断言和测试数量不变，产品逻辑未因此修改。

复现命令（锁定 `Node v22.22.1`）：

~~~bash
pnpm install --frozen-lockfile
npm run build:assets:r2
npm run ci:r2
pnpm --dir packages/asset-pipeline bench:glb
npm run ci
~~~

修改建模、贴图或环境生成源码后，必须重新运行完整 R2 验收和确定性复建。超限、哈希不一致、几何失败或解码失败都会使命令非零退出。
