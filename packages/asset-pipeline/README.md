# FS-01 R2 离线资产管线

本包把车身曲面、贴花、表面附着件、Canvas 纹理和软灯箱环境提前到构建期生成。它只在 Node 进程内运行，不是浏览器运行时依赖。

## 使用方法

在仓库根目录执行：

~~~sh
pnpm install
npm run build:assets:r2
pnpm --dir packages/asset-pipeline verify
pnpm --dir packages/asset-pipeline verify:deterministic
~~~

- build：生成正式受控产物。
- verify：检查二进制格式、几何、纹理、环境、字节预算和 Meshopt 解码时间。
- verify:deterministic：在两个独立目录、两个新进程中完整重建，再逐文件比较 SHA-256。
- bench:glb：按 30 次预热、30 次正式测量输出运行环境和中位数、p95、最大值。
- test：运行单元、契约漂移和损坏夹具测试。

也可以指定空输出目录：

~~~sh
node packages/asset-pipeline/src/build.mjs --output target/my-assets
node packages/asset-pipeline/src/verify-assets.mjs --assets target/my-assets
~~~

## 产物

正式产物位于 assets/：

- fs01-2026-car.glb：9 个核心车身分件、18 个逻辑贴花组、4 类附着件；使用 Meshopt、网格量化、三平面 UV、MikkTSpace 切线和 _ZONE_ID。
- textures/*.ktx2：原 25 个逻辑纹理源及新增碳纤维 PBR 通道。字标合并为 POT 图集；清单保存源到图集区域的映射。
- studio-env.bin：确定性 CPU 软灯箱积分和 PMREM 数据。使用 gzip 封装，浏览器 DecompressionStream 与 Node zlib 均可解码。
- manifest.v1.json：文件哈希、字节数、源码哈希、工具版本、节点角色、枢轴、纹理尺寸、mip、GPU 格式和色彩空间。

文字贴花保留原始 UV，并通过节点 atlasBinding 显式指向图集区域。R3 按 atlasUV = uv * uvSize + uvTopLeft 重映射，不依赖隐式材质名称。11 个非文字贴花的 atlasBinding 明确为 null。核心和附着件统一使用 unmapped-ref-source 坐标；后翼贴花保留活动襟翼局部节点和解析净空验证数据。

字体固定保存在 fonts/，许可证见 fonts/LICENSE.txt。构建不访问 CDN、远程字体、远程 HDR 或在线转码服务。

## 验证边界

R2 只负责离线资产闭环。浏览器启动时 Canvas2D/PMREM/Raycaster 计数、WebGPU 渲染、PWA/Tauri 断网运行分别属于 R3 和 R5，不在本包中冒充已通过。

性能时间不包含 Three.js 场景对象分配或 GPU 上传。绝对耗时门禁仍以固定参考 runner 为准；功能测试不会通过修改阈值绕过失败。
