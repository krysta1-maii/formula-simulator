# R2 离线资产管线阶段报告

## 1. 基线与交付范围

本阶段以提交 76bfdc03254ab9a392df12dec905493eb97803aa（R2-0、契约 v5.2）为基线，完成 R2-1 和 R2-2，不修改冻结门禁。

入口说明见 [asset-pipeline README](../../packages/asset-pipeline/README.md)。正式产物包括：

- [fs01-2026-car.glb](../../packages/asset-pipeline/assets/fs01-2026-car.glb)；
- 20 张 textures/*.ktx2；
- [studio-env.bin](../../packages/asset-pipeline/assets/studio-env.bin)；
- [manifest.v1.json](../../packages/asset-pipeline/assets/manifest.v1.json)。

本阶段只完成纯离线资产闭环。R3 的浏览器渲染、启动烘焙计数和运行时 Raycaster 门禁，以及 R5 的 PWA/Tauri 断网门禁，不在本报告中提前声明通过。

## 2. R2-1：车身 GLB

### 2.1 曲面、分区和属性

[原车身生成器](../../tools/build-car-asset.mjs) 新增只读源分件导出，旧 FS01 生成路径保持兼容。[mesh-baker.mjs](../../packages/asset-pipeline/src/mesh-baker.mjs) 复用原放样、翼型、镜像和闭合校验，不另写一套曲面方程。

36 个独立闭合子壳全部水密且 signedVolume > 0；最小值为 5.587266151884086e-5 m³。九个核心分件和四个 envelope-* 名称均保留。_ZONE_ID 是未归一化 Uint8，front/rear/bodyRearBridge/gearbox/frontSpan/rearSpan/bridge 对应 0..6。

编码实现核验了 glTF Transform 的 [meshopt 接口](https://gltf-transform.dev/modules/functions/functions/meshopt) 与 [MikkTSpace tangents 接口](https://gltf-transform.dev/modules/functions/functions/tangents)，KTX2 使用本地 [ktx2-encoder](https://github.com/gz65555/ktx2-encoder) WASM 编码器。

[deformation.mjs](../../packages/asset-pipeline/src/deformation.mjs) 保留七区映射、底板非线性映射和解析法向。核心 GLB 使用未映射 REF 源坐标，避免底板在 REF 下二次变形。固定三平面 UV 分裂后再生成 MikkTSpace 切线。UV 使用可逆量化：originalUV = storedUV × 16 - 8。

### 2.2 贴花与附着件

原源码有 17 个投射贴花调用点，展开左右后为 31 个投射贴片；再加一个解析活动后翼贴片，共 32 个物理贴片。GLB 保存 18 个逻辑组及 patchIds 0..31。

rear-wing-decal 仍是 rear-wing-flap2 的子节点，保留活动襟翼局部枢轴，不并入静态尾翼。

原前翼端板在 REF 左右上后角各有一个漏点。离线 VM 装配将覆盖上限 y=0.360 收窄至 0.358，重新投射后 rayMisses=0。旧 src/js/20-car.js 未被改写。

四类附着件均有实际 detailMesh 和数量断言：拉杆 2 根、皮托管 1 组、侧箱百叶 22 片、引擎盖百叶 20 片。

导出和附着件统一使用未映射 REF 坐标；rear-floor-stays 的最小 x 在未映射导出和真实矩阵中分别为 -1.153220773 m、-1.115254760 m，证明两种模式没有混用。

活动后翼的 65 个顶点按解析底面逐点验证。源网格最大垂直残差为 1.00621e-9 m，最小法向净空为 0.002727322 m；量化读回后分别为 0.0000481694 m 和 0.002681585 m，漏点和埋入均为 0。另有腐坏顶点负例证明检查会拒绝错误几何。

7 个文字贴花通过 atlasBinding 显式绑定图集区域，11 个非文字贴花明确为 null。R3 使用 atlasUV = uv * uvSize + uvTopLeft；sidepod 左右实例保留备用区域，padPlate 不绑定到车身。独立终审已复核上述三项闭环，无遗留 blocker。

### 2.3 GLB 实测

| 项目 | 实测 | 门限 |
| --- | ---: | ---: |
| 原始字节 | 606,064 B（591.859 KiB） | <= 614,400 B |
| gzip -9 | 284,681 B（278.010 KiB） | <= 286,720 B |
| 图元 | 31 | 9 核心 + 18 逻辑贴花 + 4 附着件 |
| 顶点 / 三角形 | 47,533 / 75,968 | 属性计数一致 |
| 退化面 / 倒置面 | 0 / 0 | 0 / 0 |
| 跨轴 UV / 漏投射 / 埋入 | 0 / 0 / 0 | 0 / 0 / 0 |
| 必需扩展 | Meshopt + KHR_mesh_quantization | 声明并真实读回 |

属性编码诊断为：POSITION 201,542 B、NORMAL 55,452 B、TEXCOORD_0 126,973 B、TANGENT 47,907 B、_ZONE_ID 4,055 B、共享 INDICES 81,749 B。没有删除几何来通过体积门禁。

### 2.4 参数矩阵与解码时间

矩阵覆盖 3 个轴距、3 组轮距、3 个轮径和 3 组轮宽，共 81 组尺寸；每组包含原探针的 0°、+18°、-18° 转向检查。failures=[]，车身接缝、翼柱干涉、底板穿轮、漏投射、埋入、导流板越界和附着件缺失均为 0。

最大 bargeboardMaxAbsZ=0.9727793932，frontWingMaxAbsZ=0.9792640209，满足米单位 +1e-4 的边界。

原始计时只含 GLB 容器解析和 Meshopt buffer 解码，不含 NodeIO 文档对象、Three.js 场景对象或 GPU 上传。最终双进程复建验收采用 30 次预热、30 次正式测量：

- 首次解码 1.790 ms，单列；
- median 1.808 ms；
- p95 2.586 ms，严格小于 5.0 ms；
- max 6.490 ms，作为波动记录，不冒充 p95。

环境为 Linux x64、Node v24.22.1。浏览器、GPU/driver、DPR 和分辨率对这一纯 Node 测量不适用。

## 3. R2-2：纹理与环境

### 3.1 源覆盖、图集与 PBR

[raster.mjs](../../packages/asset-pipeline/src/raster.mjs) 在 Node VM 中执行原绘制函数，使用固定 CPU Canvas 和包内 DejaVu Sans / Mono。字体[许可证](../../packages/asset-pipeline/fonts/LICENSE.txt)随包保存，不依赖系统私有字体、远程字体、GPU 光栅或在线转码。

25 个逻辑源由 10-scene.js 的 14 项与 20-car.js 的 11 项组成。场景第 14 项是 createMaterials 内独立的 padPlate 路径，不是虚构的第十四个 create*Texture 函数。sidepod 左右实例分别保留图集区域。

原 25 项合并为 18 张 KTX2，再新增 carbonNormal 和 carbonPbr，共 20 张。字标图集为 1024×2048 POT，含 9 个区域；原 512×96、512×384、512×192 NPOT 图不直接输出。区域、UV 和 4×4 块对齐均写入清单。

carbonNormal 使用 Linear + UASTC+Zstd，目标为 BC5 / ASTC_4x4。carbonPbr 使用 Linear + UASTC+Zstd，R/G/B 分别保存 roughness、metallic、anisotropy。所有 KTX2 都由 ktx-parse 读回 Header、DFD、scheme、尺寸和完整 mip 链。

### 3.2 确定性环境包

[environment-baker.mjs](../../packages/asset-pipeline/src/environment-baker.mjs) 使用 8 个矩形灯箱、1 个 32 段圆形地面反光和背景做 CPU 积分与经纬两趟高斯卷积，不调用 GPU PMREMGenerator。

studio-env.bin 使用 fs01-studio-env.v1 头和固定 gzip 参数。浏览器 DecompressionStream 与 Node zlib 的解压结果逐字节一致。主要参数：

- 768×1024、Linear RGBA16F、Three r149 风格 CubeUV；
- 11 个内部 LOD，generateMipmaps=false；
- cubeSize=256、初始 sigma=0.032、near=0.1、far=100；
- 固定 sizeLods 和 11 个 sigma；
- CubeUV 6,291,456 B，另有 9 系数 RGB 球谐 108 B；
- 解压总大小 6,293,848 B，所有 CubeUV alpha 均为 Float16 1。

RGBA16F 使用有记录的 6 位显式尾数舍入，属于有损存储，不声称无损或与任一 GPU 驱动逐像素一致。

### 3.3 字节与显存

| 项目 | 实测 |
| --- | ---: |
| 20 张 KTX2 | 866,933 B |
| studio-env.bin | 320,221 B |
| manifest.v1.json | 98,111 B |
| 合计（不含 GLB） | 1,285,265 B |
| 上限 / 余量 | 1,433,600 B / 148,335 B |
| LDR RGBA8 同尺寸同 mip 基线 | 41,069,208 B |
| 桌面 BC7/BC5/BC3/BC1 | 9,088,144 B |
| 移动 ASTC_4x4/ETC2 | 9,088,144 B |
| 桌面 / 移动下降 | 77.871% / 77.871% |

两端相同是因为所选格式具有相同块码率，不是复制结果。浮点环境没有混入 LDR 分母。

## 4. 可重复构建与产物身份

verify:deterministic 在两个独立目录中启动两个新 Node 进程，完整重建全部资产。最终 23 个文件路径一致，SHA-256 差异集合为空。

| 文件 | SHA-256 |
| --- | --- |
| fs01-2026-car.glb | e9c59900d9bf64daf1ed1794074ec4549cb4cd9e7d527c3ec82b33bb98685bab |
| studio-env.bin | bfd54190294c8acd1077e99ac45010a86068eb2f972869f53957bc68751bfb00 |
| manifest.v1.json | 8ef75c1a736bd2a964dd7785dbaba3358092dfb70d71e9b5ec0124d793b82342 |

当前施工源码哈希为 25aaa815ea9c0b43691af353dcfc321c7ba197cead749d16c1a03b0d551e38cc。验证器要求它与当前管线源码一致，防止旧资产冒充新构建。

## 5. 既有生成物修复

本机首次严格构建发现旧 18-car-asset.js 与生成器不一致，随后发现 index.html 未同步。本阶段重新生成两个既有产物，并比较前后九分件解码数据：

- 前后均为 9 件、540,874 B 解码原始数据；
- 位置、法线和索引的组合 SHA-256 均为 e3cc892eb0b8aa50cfa5c0ea9a8fbe26c6992bb955d396d3cc79e6276f774255；
- 修复后旧模块为 240,524 B，index.html 为 1,999,618 B；
- 严格 build:check 和既有 ci:node 均通过。

这项处理只同步生成物，不改变旧几何或物理真值。

## 6. 验证记录与复现

| 命令 | 结果 |
| --- | --- |
| FS01_BAKE_TEST=1 node --test packages/asset-pipeline/test/mesh-baker.test.mjs | 10/10 通过，0 跳过 |
| npm run ci:r2 | 类型、资产测试、统一验收和双进程确定性全部通过 |
| npm run ci | 根 CI 已接入 ci:r2；旧 Node、六组浏览器和 51 项审计全部通过 |
| cargo test --workspace --locked | 通过 |
| pnpm -r typecheck | 通过 |
| pnpm -r build | 通过 |
| npm run build:check | 通过 |
| npm run test:golden | 94/94 通过 |
| npm run ci:node | 既有 Node 套件全部通过 |

常规包测试中的 GLB 大集成用例保留显式开发开关；阶段出口已通过显式集成、正式 build、verify 和双进程复建覆盖，不依赖跳过该用例。

旧 UI 套件曾在机构标签 DOM 条件上出现两次 2 秒等待竞争。诊断运行和延长等待后的复跑均为 125/125 通过。最终只把 [test-ui-browser.mjs](../../tools/test-ui-browser.mjs) 的等待上限从 2 秒改为 5 秒，原断言和测试数量不变，产品逻辑未因此修改。

复现命令：

~~~bash
npm run build:assets:r2
npm run ci:r2
pnpm --dir packages/asset-pipeline bench:glb
~~~

修改建模、贴图或环境生成源码后，必须重新运行完整 R2 验收和确定性复建。超限、哈希不一致、几何失败或解码失败都会使命令非零退出。
