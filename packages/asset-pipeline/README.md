# FS-01 R2 离线资产管线

本包把车身曲面、贴花、表面附着件、Canvas 纹理和软灯箱环境提前到构建期生成。它只在 Node 进程内运行（支持 Node `>= 22.15.0`，含 Node 22/24/26 LTS；`gzip -9` 统一经内嵌锁版本 Rust→WASM `flate2/miniz_oxide` 模块 `src/wasm-zlib/fs01-zlib.wasm` 完成，完全脱离宿主 C++ `node:zlib` 与根 `src/js/*` / `pnpm-lock.yaml`），不是浏览器运行时依赖。

## 使用方法

在仓库根目录执行：

~~~sh
pnpm install --frozen-lockfile
npm run build:assets
pnpm --dir packages/asset-pipeline verify
pnpm --dir packages/asset-pipeline verify:deterministic
~~~

- `build`：先写入临时 staging 目录、通过验证后再原子替换正式受控产物目录。
- `verify`：检查二进制格式、几何（含三射线奇偶量化穿透、切线正交与 81 组 GLB 读回变形对拍）、KTX2 容器与像素解码、环境包载荷、字节预算和 Meshopt 解码时间。
- `verify:deterministic`：在两个独立目录、两个独立子进程中并发完整重建（默认按 `concurrentBuilds=2` 均分 worker 预算），逐文件比较双构建及仓库已提交 `assets/` 目录的 `SHA-256`（二进制逐字节确定性门禁跨 Node 22 / Node 24 LTS 全等，且仅锁定 `@fs01/asset-pipeline` 自身源码、字体与依赖闭环）。
- `bench:glb`：在独立进程中输出冷态首次解码与预热后 60 次测量的中位数、p95、最大值及 runner 元数据。
- `test`：运行单元、契约漂移和损坏夹具负例测试。

也可以指定空输出目录：

~~~sh
node packages/asset-pipeline/src/build.mjs --output target/my-assets
node packages/asset-pipeline/src/verify-assets.mjs --assets target/my-assets
~~~

### 确定性并行烘焙（`FS01_ASSET_JOBS`）

`build` 默认使用有界 `node:worker_threads` 线程池并行编码 14 张 `.ktx2` 纹理与 `studio-env.bin` 环境行带，并与分批让出事件循环的 `bakeMesh` 并发重叠；并发度不影响编码参数、浮点归约顺序或最终二进制字节，`FS01_ASSET_JOBS=1` 与多线程产出保持 100% 逐字节 `SHA-256` 一致。

- **默认预算**：未设置 `FS01_ASSET_JOBS` 时，单路构建自动采用 `Math.max(1, Math.min(availableParallelism(), 6))`（将并发 BasisU WASM 堆控制在 `<= 6` 份）；`verify:deterministic` 双子进程并发重建时，每路按 `Math.max(1, Math.floor(globalCap / 2))` 均分 worker 预算。
- **显式覆写**：设置正整数 `FS01_ASSET_JOBS` 可固定单路构建的 worker 线程数（例如 `FS01_ASSET_JOBS=1` 强制单线程对照排查）：

~~~sh
FS01_ASSET_JOBS=1 node packages/asset-pipeline/src/build.mjs --output target/my-assets-single
FS01_ASSET_JOBS=6 npm run build:assets
~~~

## 产物与 R3 消费契约

完整冻结契约见 [`docs/plan/contracts.v5-nextgen.md`](../../docs/plan/contracts.v5-nextgen.md) §12。正式产物位于 `assets/`：

- **`fs01-2026-car.glb`**：9 个核心车身分件（`closedShell`）、18 个逻辑贴花组（`decalPatch`）、4 类附着件（`detailMesh`）；启用 `EXT_meshopt_compression` 与 `KHR_mesh_quantization`、三平面 UV、MikkTSpace 切线、`_ZONE_ID`（`UNSIGNED_BYTE`，非归一化）与 `_ZONE_WEIGHT`（`FLOAT`）。
  - **前置解量化**：`quantize({ quantizationVolume: 'mesh' })` 为每个网格节点写入 `translation`/`scale`。R3 顶点着色器必须先乘 `node.getMatrix()` 还原米制坐标，再执行变形（见 `sourceStats.positionDequantization`）。
  - **UV 反量化规则**（`sourceStats.uvQuantizationByRole`）：`closedShell` 为 `originalUV = storedUV * 16 - 8`；`decalPatch` 按 glTF 顶向下 `TEXCOORD_0.y = 1 - v` 导出（`scale=[1,1], offset=[0,0]`）；`detailMesh` 按各节点动态 AABB `uvQuantization` 还原。
  - **变形分区与切线变换**：标准 7 区 `_ZONE_ID ∈ 0..6`；`rear-wing-decal` 使用 `zoneId = 255`（`coordinateSpace: "rear-wing-flap2-local"`，`parentNode: "rear-wing-flap2"`，枢轴元数据 `basePosition: [-2.248, 0.872, 0]`、`baseAngle: -0.34`、`aeroScale: 0.88`，完整世界变换 `T([basePosition[0]+dRear, ...]) · Rz(baseAngle + aeroAngle*aeroScale) · diag(1,1,rearSpanScale) · p_local`）；`rear-floor-stays` 使用 `zoneId = 254`（`deformationMode: "dual-anchor-sweep"`）配合逐顶点 `_ZONE_WEIGHT ∈ [0, 1]` 在 `bridge (6)`（`zInsetM = -0.004`）与 `bodyRearBridge (2)`（`refAbsZ = 0.3674762547016144`）双锚点标架间变换（完整位置/法线/切线公式见 `dualZone`）；切线由 `deformation.mjs` 导出的 `deformTangent` 按雅可比正交变换并保留 handedness $w$。
  - **贴花混合与百叶边界**：7 组文字贴花通过节点 `atlasBinding` 显式指向图集区域，GLB 材质声明 `alphaMode: "BLEND"`，清单 `renderHints` 标注 `blendMode: "straight-alpha"`、`premultipliedAlpha: false`、`depthWrite: false` 与 `polygonOffset: { factor: -1, units: -1 }`，R3 按 `atlasUV = uv * uvSize + uvTopLeft` 采样（可配 `uvClamp` 与 `maxSafeMipLevel: 4`）；11 组非文字贴花 `atlasBinding: null`、`alphaMode: "OPAQUE"`。17 组投射贴花经三射线奇偶校验、活动后翼贴花经 65 点解析底面校验，18/18 均满足 `quantizedBuriedVertices === 0`。`sidepod-louvers` 与 `engine-cover-louvers` 按 `bodyRearBridge` 连续拉伸（极限轴距最大偏离 `<= 7.0 mm`，实测 `6.83 mm`，已写入契约边界）。
- **`textures/*.ktx2`**：14 张 POT 完整 mip 链 KTX2（含 1 个 GLB、14 张 `.ktx2`、1 个 `studio-env.bin` 与 1 份 `manifest.v1.json`，共 17 项受控资产；原室外试验场 `provingGround.ktx2` 已随 `v0.9.0` 单台架收敛移除，5 张未引用遗留场馆纹理 `asphalt`/`floor`/`floorGlow`/`shadow`/`baseGauge` 已随 `v0.11.1 RO-P2-1` 移除，零消费 `padPlate` 已随 `v0.12.1 G-P2-18` 移除），统一顶左纹素（`texelOrigin: "top-left"`、`flipY: false`）。对于非 GLB 运行时底向上 UV 网格（如 `steeringOled`、`vernierDial`、`tyreSidewall`、`tyreSidewallSub`），R3 消费时必须显式应用 `v' = 1.0 - v`。
  - 5 张双轴平铺纹理（`carbon`/`carbonBump`/`rubber`/`rubberBump`/`radiatorCore`）声明 `sampler.wrapS = wrapT = "repeat"`，`torsionStripe` 保持 `wrapS = "repeat"` / `wrapT = "clamp-to-edge"`，其余为 `"clamp-to-edge"`。
  - `decalAtlas.ktx2`（`1024×2048`，UASTC+Zstd）含 7 个子区（合并同构左右 `sidepod-26`，已移除零消费 `padPlate`），提供 `>= 16 px` 外边距与 `>= 32 px` 区间隔离带（4×4 块对齐、零边界裁切），清单记录 `sourceWidth`/`sourceHeight` 与打包区域尺寸。
  - `carbonNormal.ktx2`：Linear UASTC+Zstd，`gpuFormat: { desktop: "BC7", mobile: "ASTC_4x4" }`、`isNormalMap: true`、`normalYConvention: "opengl"`（`+Y = up`），单频 `cell=16` 织纹与 `carbon`/`carbonBump` 同源。
  - `carbonPbr.ktx2`：Linear UASTC+Zstd，`R = anisotropy`、`G = roughness`、`B = metallic`（`pbrEncoding: "gltf-roughness-g-metallic-b-anisotropy-r"`、`valueSpace: "absolute"`，`metallic ∈ [0.06, 0.10]` 匹配原 `0.08`，`roughness ∈ [0.24, 0.51]`），同源 `cell=16` 织纹。
- **`studio-env.bin`**：确定性 CPU 软灯箱积分与 11 级 PMREM CubeUV + 二阶 SH9 环境包。
  - **二进制线协议（`wireProtocol`）**：RFC 1952 `gzip`（`mtime=0`, Unix `OS=3`），浏览器 `DecompressionStream` 与 Node `zlib` 解压逐字节一致。解压后依次为：`0..7` 魔数 `"FS01ENV1"`、`8..11` `uint32LE` `headerLen`、`12..12+headerLen-1` UTF-8 JSON 头、4 字节对齐填充、`6,291,456 B` `RGBA16F` Float16 CubeUV（7-bit 显式尾数舍入 + `0x7bff` 饱和钳制，Alpha 恒为 `1.0` / `0x3c00`，`+Y` 顶棚 > `-Y` 地面）、`108 B` `Float32LE` 9 系数 RGB 球谐（物理量 `quantity: "radiance"`）。
  - **Three.js r180 WebGPU 消费规则（`webgpuConsumer`）**：创建 `DataTexture`（`RGBAFormat`, `HalfFloatType`, `linear-srgb`, `CubeUVReflectionMapping`, `flipY = false`, `generateMipmaps = false`, `LinearFilter`），必须设置 `texture.isPMREMTexture = true` 且遵循 `forbidPMREMNode: true`（严禁直挂 `scene.environment` / `material.envMap` 走 r180 `PMREMNode`，因其会对 `uvNode.y` 取反）；R3 必须通过自定义 TSL `environmentNode` 直接以世界方向调用 `textureCubeUV`（`orientation: "world-y-up"`、`samplingMode: "tsl-textureCubeUV-world-dir"`，不翻转 `sampleDir.y`）。
- **`manifest.v1.json`**：记录文件哈希、字节数、源码哈希、工具版本、节点角色、枢轴、双锚点/解量化规则、纹理尺寸/mip/GPU 格式/色彩空间/采样器与环境线协议（不再输出冗余的顶层 `attachments: []`）。

字体固定保存在 `fonts/`，完整许可证（含 Bitstream Vera 与 Arev Fonts 声明）见 `fonts/LICENSE.txt`。构建不访问 CDN、远程字体、远程 HDR 或在线转码服务。

## 验证边界

R2 只负责离线资产闭环。浏览器启动时 Canvas2D/PMREM/Raycaster 计数、WebGPU 渲染、内部悬架包络探针、PWA/Tauri 断网运行分别属于 R3 和 R5，不在本包中冒充已通过。

性能时间不包含 Three.js 场景对象分配或 GPU 上传。绝对耗时门禁仍以固定参考 runner 为准；功能测试不会通过修改阈值绕过失败。
