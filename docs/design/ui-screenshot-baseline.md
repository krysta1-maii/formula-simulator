# 桌面工作站截图基线与人工审阅清单

| 项目 | 内容 |
| --- | --- |
| **适用范围** | `docs/assets/*.png`（**13 张**官方桌面工作站预览图，由 `npm run docs:capture` 产出） |
| **基线存放** | `.tmp-review/ui-baseline/`（已被 `.gitignore` 忽略，不污染 Git 历史） |
| **基线清单** | `.tmp-review/ui-baseline/manifest.json`（逐张记录字节数 / SHA-256 / 宽高） |
| **工具脚本** | [`tools/ui-screenshot-baseline.mjs`](../../tools/ui-screenshot-baseline.mjs)（零依赖，`EXPECTED_COUNT = 13`）与 [`tools/capture-docs-nextgen.mjs`](../../tools/capture-docs-nextgen.mjs) |

> 原 `v0.8.0` 的 17 张截图中，移动端竖屏 `05-mobile.png`、旧侧视 `11-suspension-normal.png` / `12-suspension-xray.png` 与室外试验场 `13-proving-ground-braking.png` 已随 `v0.9.0` 单一台架与桌面工作站优先架构正式退役。

---

## 1. 基线管理命令

```bash
# 1) 固化当前 docs/assets 为本地对比基线
node tools/ui-screenshot-baseline.mjs save

# 2) 重录后比对（有差异时退出码 1；仅输出清单时加 --allow-diff）
node tools/ui-screenshot-baseline.mjs compare
node tools/ui-screenshot-baseline.mjs compare --allow-diff

# 3) 从任意历史 Git ref 重建基线（不依赖工作树是否干净）
node tools/ui-screenshot-baseline.mjs restore <git-ref>

# 4) 查看本地基线清单
node tools/ui-screenshot-baseline.mjs list
```

---

## 2. 视觉改动重录流程

```bash
npm run ci:r3:unit                                      # 类型检查、单测与生产构建（生成 apps/web/dist）
npm run ci:r4:browser                                   # 工作站 / 示波器 / 热力图 / UI 夹具 CDP 门禁
npm run docs:capture                                    # 重录全部 13 张官方图 → docs/assets/*.png
node tools/ui-screenshot-baseline.mjs compare           # 查看字节、尺寸与 SHA-256 差异
```

重录纪律：

1. **只重录、不手改**：`docs/assets/*.png` 必须由 `npm run docs:capture` 基于最新 `apps/web/dist` 生成，禁止手工裁剪或替换。
2. **先基线后改动**：涉及 UI 或 3D 渲染改动前先执行 `save`（或 `restore HEAD`），改完重录后再 `compare` 并按第 3 节清单人工目检。
3. **版本对齐**：发版前确认 `docs/assets/*.png` 顶部栏版本号与根 `package.json` 保持一致。

---

## 3. 人工审阅清单（13 张）

### 通用要点

- [ ] 桌面三区骨架（左上 3D 实验台 + 停靠于台架底沿的 `TimelineTransportBar`、左下 `➕` 按需调校/激励工作台、右侧全高多栏示波器）在 `1440×900` 与 `1280×800` 下比例均衡，无控件遮挡、裁断或横向溢出；
- [ ] `TimelineTransportBar` 状态徽章、求解按钮、标准播控、进度条与等宽时间读数对齐清晰，无旧版顶栏 `▶ 注入激励` 残留；
- [ ] 数值读数统一采用等宽数字（`tabular-nums`），语言以中文为主、工程缩写规范；
- [ ] 3D 车体、外露悬挂、滚动转鼓与七柱托盘接触与透视关系自洽，无穿模或错误透明淡化。

### 逐张审阅表

| 文件 | 尺寸 | 场景 | 重点审阅项 |
| --- | --- | --- | --- |
| `01-overview.png` | `1440×900` | 默认桌面工作站总览 | 顶栏版本号与单行排布、左上 3D 单台架 + 底沿独立播控栏、左下调校/激励页签与手稿占位卡、右侧示波器与状态图 |
| `02-tilt.png` | `1440×900` | 倾斜路面稳态载荷转移 | 纵横坡度下车体静平衡姿态、四轮法向载荷箭头与示波/摘要读数一致 |
| `03-xray.png` | `1440×900` | X-Ray 车身剖视与双层受力 | 车身半透明剖视可见车内扭杆/减震/防倾杆；外露双叉臂与推拉杆保持清晰不透明；双层受力着色与图例准确 |
| `04-export.png` | `774×384`（动态海报） | 按需导出的工程遥测海报 PNG | 海报锁定已求解聚焦轨配置与同帧姿态，文字、曲线、配色清晰无截断 |
| `06-steering.png` | `1440×900` | 前悬与转向机构微距视图 | 齿轮齿条、横拉杆与前轮立柱连接闭合无穿模 |
| `07-arb-front.png` | `1440×900` | 前防倾杆微距视图 | 车内前 ARB 扭杆、杠杆臂、叶片与连接杆可见且连接准确 |
| `08-arb-rear.png` | `1440×900` | 后防倾杆与传动半轴微距视图 | 车内后 ARB、差速器法兰与后半轴连接闭合无穿模 |
| `09-dynamics.png` | `1440×900` | 七柱路肩冲击与多栏示波对比 | 动态周期就绪态播控条进度显示、激励段/衰减段区分及右侧多栏波形同步 |
| `10-selftests.png` | `1440×900` | 30 项动力学模型自检弹窗 | `30/30` 项全部通过、版本号与当前版本一致、弹窗层级清晰 |
| `14-aero-highspeed-trim.png` | `1440×900` | 260 km/h 高速配平与风洞流线 | CoP 三维下压力矢量、气动流线丝带与高速配平车高/姿态清晰 |
| `15-nextgen-workbench.png` | `1440×900` | 工作站与图形画质弹窗 | `GraphicsSettingsModal` 五档画质、Render Scale、阴影/GTAO/Bloom 与 GPU 遥测排版完整 |
| `16-nextgen-oscilloscope.png` | `1440×900` | 多栏示波、跨预设对比与 G-G 包络 | 2～4 套预设叠加波形、`3D 聚焦:` 切换胶囊、双游标读数与底部摩擦圆/G-G 图完整 |
| `17-nextgen-sweep.png` | `1440×900` | 平级双参数调校热力图室 | 17 轴选择、热力图着色 + Marching Squares 等高线、色标与点击格点信息清晰 |

---

## 4. 已知限制

- 仓内不引入额外像素 diff 第三方依赖；`compare` 仅检测文件集合、字节数、尺寸与 SHA-256 变化，视觉语义正确性仍需人工复核。
- 本地基线 `.tmp-review/` 位于 `.gitignore` 忽略目录；跨机器复核请通过 `restore <git-ref>` 重建。
