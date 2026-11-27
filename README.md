# Formula Simulator · FS-01 动态实验台

P3 阶段交付（`0.7.0`）：一个可离线运行、可交互调参的 **F1 车辆动力学交互实验台（7-Post Shaker + Tire/Braking + Aerodynamics & Steady-State Trim Test Rig）**。入口是仓库根目录的 [`index.html`](index.html)，Three.js r149 已内嵌，不依赖网络、构建环境或本地服务器，直接用浏览器打开即可。

![FS-01 动态实验台总览](docs/01-overview.png)

0.7.0 施工契约见 [施工契约 v4](docs/plan/contracts.v4.md)（继承 [contracts.v3](docs/plan/contracts.v3.md) / [contracts.v2](docs/plan/contracts.v2.md)），最新验收记录见 [0.7.0 验收记录](docs/plan/acceptance.md)，面向 `0.8.0+`（P4 进阶专项）的演进规划见 [实验台分阶段施工计划](docs/plan/f1-test-rig-plan.md)；悬挂布置与包络专题见 [悬挂重构说明](docs/suspension-refactor.md)，全仓文档索引见 [文档索引](docs/README.md)。

## 本期完成内容（0.7.0 · P3 空气动力学、稳态配平与高速复合工况）

在 `0.5.0`（P1 五层架构 + 七柱悬架台 + 示波器 A/B 对比）与 `0.6.0`（P2 载荷敏感轮胎 + 四轮驱动制动 + 呼吸摩擦圆 + 试验场机动）基础上，`0.7.0` 完成空气动力学、稳态工作点配平与高速 F1 复合工况闭环，并 100% 自动化通过 `DESIGN.md` 第 17 节全部 11 条初版验收标准：

- **空气动力学模块（`src/js/07-aero.js`）**：按 `DESIGN.md` 第 11 节实现总下压力 $D = \frac{1}{2}\rho C_L(\text{aeroLevel}) A \|\mathbf{v}_{\mathrm{rel}}\|^2$ 与空气阻力 $\mathbf{F}_d = -\frac{1}{2}\rho C_D(\text{aeroLevel}) A \|\mathbf{v}_{\mathrm{rel}}\|\mathbf{v}_{\mathrm{rel}}$。下压力沿路面 $-\mathbf{n}$ 作用于由 `setup.aeroBalance` ($p_f$) 决定的车体纵轴压力中心 $x_{\mathrm{CoP}} = (p_f - 0.5)L$，阻力作用于质心，统一经单入口 `simApplyForceAt(..., 'aero')` 进入车体合力与 `momentParts.aero` 力矩桶，通过悬架压缩传递至四轮法向载荷（绝不重复直接叠加至轮载）。
- **完整运动工况稳态配平器（`src/js/08-trim.js`）**：
  - **高速直道巡航配平（`regime: 'cruise'`）**：给定 $v_0$（如 `300 km/h`），针对全量非线性悬架/轮胎/气动力求解稳态下沉车高、俯仰角、四轮转速与平衡风阻的后轮基准油门 $u_{\mathrm{throttle},0}$，零扰动运行 `1.0 s` 速度与姿态漂移 `< 10^{-8}`；暂停状态下拖动车速滑块可直接实时预览 `0 → 330 km/h` 气动下沉压缩。
  - **稳态定弯巡航配平（`regime: 'corner'`）**：给定 $(v_0, a_{y,\mathrm{target}})$ 或半径 `turnRadiusM`，通过同伦延拓 + 阻尼牛顿法联立 6-DOF（含陀螺力矩项）与四轮松弛态不动点，反解稳态前轮转角 $\delta_0$、巡航油门 $u_0$、稳态侧倾/俯仰角与质心侧偏角 $\beta_0$（`220 km/h · 2.0 G` 零扰动运行 `1.0 s` 速度与姿态漂移 `< 10^{-4}`）；超包线时二分收敛报告最大可达侧向加速度 `maxLatG` 与先饱和轴（`front` 推头饱和 vs `rear` 甩尾饱和）。
- **三联平衡尺、3D CoP 矢量与三大高速 F1 复合实验**：
  - 静态调校特征卡点亮第三根标尺 **`气动平衡`**（与 `静载前轴比`、`前侧倾刚度` 上下对齐）并展示 `300 km/h` 参考下压力；
  - 3D 场景新增可选的 **压力中心（CoP）标记与向下下压力矢量箭头**（与 CG 重力线同框对比纵向力臂），前后翼襟翼仰角随 `aeroLevel` 与 `aeroBalance` 实时联动反馈；
  - 内置三大高速复合实验预设：**`300→80 重刹`**（高下压力入刹不锁，下压力衰减尾段引发前轮抱死）、**`290 吃路肩`**（高速气动压缩叠加单侧 22 mm 路肩冲击触发触底告警）、**`90 慢弯阶跃` vs `240 快弯阶跃`**（对比低速机械平衡与高速气动平衡）。
- **视觉与交互升级（离线高精曲面、HDR 棚拍光影、三段页签与宽幅示波坞）**：
  - `tools/build-car-asset.mjs` 离线烘焙地面效应 F1 九分件高精曲面（22,188 三角面量化 Deflate 压缩至 `src/js/18-car-asset.js`，零外部请求），配合内存 3D 软灯箱 PMREM 浮点 HDR 环境贴图与动态接触阴影；
  - 左栏重构为三段 ARIA 页签（`工况激励` / `车房调校` / `规格视图`），支持非破坏性实验预设覆盖还原条、参数数值点击直输与滑块双击单项复位、981–1180 px 单侧面板互斥及 `Z` 键 Zen 纯净视口；
  - 底部中央独立可折叠宽幅示波坞（四轮完整游标读数、A/B 基准叠图与相机安全区联动），右栏新增 3 s 呼吸摩擦圆尾迹。
- **全自动化验证与性能门禁**：页面内置自检扩展至 **30 项**（14 项静力 + 16 项动力学，含 P1 触底限位、P2 轮胎/制动分配与 P3 气动平方律/平衡隔离/高速巡航与定弯配平）；覆盖 `test-aero-trim.mjs`（含 500 组随机气动/配平包线扫描）、`test-v1-acceptance.mjs`（`DESIGN.md` §17 初版 11/11 条全量自动化通过）、`test-review-*` 审查回归套件、`test-visual-stability.mjs` 视觉零跳动套件、无头 Chrome `test-ui-browser.mjs` 与只读 `0.2.0` 审计基线；性能基准 `npm run bench` 全链路气动/定弯单子步实测远优于 P3 `≤ 0.08 ms` 门禁；`npm run docs:capture` 自动生成全部 **14 张** 预览图。

![240 km/h 高速定弯稳态配平、CoP 三维下压力矢量与三联平衡尺](docs/14-aero-highspeed-trim.png)

![开阔试验场带刹入弯、呼吸摩擦圆与轮速抱死示波](docs/13-proving-ground-braking.png)

## 快速开始

最简单的方式是直接双击 `index.html`。页面通过本地文件加载，不需要服务器。

从源码构建、验证或预览：

```bash
# 重新烘焙离线高精车身压缩资产 src/js/18-car-asset.js（修改 build-car-asset.mjs 后执行）
npm run build:assets

# 重新生成自包含的 index.html，无第三方构建依赖
npm run build

# 静力与动力学核心验证（Node，无第三方依赖）
npm test

# 分别运行
npm run test:core
npm run test:dynamics

# 物理不变量、七柱台、轮胎制动、气动配平、初版 11 条与运行时专项
npm run test:invariants
npm run test:seven-post
npm run test:tire
npm run test:aero
npm run test:v1
npm run test:runtime

# 审查回归、文档截图单元、dev-server 与构建门禁负例（Node）
npm run test:review-physics
npm run test:review-render
npm run test:dev-server
npm run test:capture-docs
npm run test:build

# 性能预算基准（Node）
npm run bench

# 构建产物与高精资产一致性（默认严格校验，不写盘）
npm run build:check

# 完整门禁：严格构建校验、Node 套件、严格 Chrome 套件与审计基线
npm run ci

# 审计基线（核对全部 10 项审计与 0.2.0 只读基线一致）
npm run audit:baseline

# 无头 Chrome 交互、包络、相机、UI、审查回归与视觉稳定性测试（本地无 Chrome 时自动跳过）
npm run test:browser
npm run test:suspension
npm run test:camera
npm run test:ui
npm run test:review-ui
npm run test:visual-stability

# 重新生成 docs/ 下的 14 张预览截图（需要 Chrome）
npm run docs:capture

# 可选：本地静态服务器
npm run dev
# 打开 http://127.0.0.1:8731
```

构建脚本把 `src/index.template.html`、`src/styles.css`、`src/js/*.js`（含由 `tools/build-car-asset.mjs` 烘焙生成的 `src/js/18-car-asset.js`）和 `vendor/three.min.js` 合并成单个 `index.html`。这也是入口文件体积约 1.5 MiB 的原因（精确大小与 SHA-256 由 `npm run build:check` 严格校验）。

Node 版本有两档约束。`package.json` 的 `engines.node` 为 `>=18`，该下限覆盖全部非浏览器命令：`npm run build:assets`、`npm run build`、`npm run build:check`、`npm run ci:node`（含 `test:core`、`test:dynamics`、`test:invariants`、`test:seven-post`、`test:tire`、`test:aero`、`test:v1`、`test:runtime`、`test:review-physics`、`test:review-render`、`test:dev-server`、`test:capture-docs`、`test:build`）、`npm run bench` 与 Node 侧审计脚本。浏览器命令（`npm run test:ui`、`npm run test:review-ui`、`npm run test:visual-stability`、`npm run test:browser`、`npm run test:suspension`、`npm run test:camera`、`npm run docs:capture` 以及 `npm run audit` 的 browser 组）通过 CDP 连接 Chrome，依赖 Node 21+ 提供的全局 `WebSocket`；在 Node 18/20 上不能运行这些命令，也不能把 `engines >=18` 解读为浏览器测试的版本下限。统一 `npm run ci` 和 `npm run ci:browser` 将缺少 Chrome 或 WebSocket 视为失败；本地单独运行浏览器套件仍可按提示跳过。当前验证环境为 Node v22.22.1 与 Google Chrome，仓库工作流使用 Node 22 和稳定版 Chrome。

## 页面操作

| 操作 | 说明 |
| --- | --- |
| 拖动画面 | 环绕观察；滚轮以光标为中心缩放；右键、中键或 Shift+拖动平移；双击重置 |
| 画布键盘 | 聚焦三维画布后，方向键环绕旋转，`Shift+方向键` 平移，`+ / −` 或 `PageUp / PageDown` 缩放 |
| 1 – 5 | 三分之四、侧视、前视、后视、顶视；三视和顶视为正交投影 |
| O / R / H / Z | 切换透视与正交 / 重置相机 / 路面恢复水平 / 切换 Zen 纯净视口 |
| X / F / G / ? | 车身剖视 / 轮载矢量 / 质心与重力线 / 打开模型说明与 30 项自检弹窗 |
| M | 依次进入转向、传动、前防倾杆、后防倾杆剖视 |
| 空格 / I | 暂停或继续仿真（焦点不在控件上时） / 施加垂向脉冲 |
| 参数精调 | 点击任意参数数值直接键入精调（Enter 提交、Escape 或空串失焦取消）；双击滑块轨道单项恢复默认值 |
| 左栏三段页签 | **工况激励**（场地与配平工况、回放倍率、七柱台架激励/脉冲、试验场极限机动与高速气动实验、踏板与坡度）、**车房调校**（轮胎配方、制动分配、气动、悬架刚度/阻尼/车高/限位、质量/载油与质心）、**规格视图**（底盘原型、尺寸、惯量集中系数、驱动/制动扭矩上限、基准 ClA/CdA、相机模式与三维显示开关）；支持方向键/`Home`/`End` 切换页签及临时预设非破坏还原条 |
| 右栏遥测面板 | 静态调校特征卡（三联平衡尺：静载/侧倾刚度/气动平衡 + 运动比曲线）、六自由度姿态条、动态车高与气动载荷、四角载荷与行程余量、2×2 呼吸摩擦圆（含 3 s 尾迹与推头/甩尾平衡条）、轴荷分配、单行健康状态栏（可展开 10 项校核、详细状态与水平基准） |
| 底部宽幅示波坞 | 独立可折叠多通道时域示波器（姿态/轮载/力元/行程/轮速）、四轮完整游标读数（支持鼠标、触屏与方向键/`Home`/`End`）、锁定基准 A 虚实叠图与自动成绩单；窄/矮屏可通过顶栏「示波」按钮随时展开 |
| 窄屏与移动端 | `981–1180 px` 桌面自动启用左右侧栏互斥；`≤ 980 px` 竖屏/横屏以抽屉面板与遮罩开关 |

遥测面板可在 N 和 kg 等效之间切换；kg 值按 g = 9.80665 m/s² 换算，不是 kgf 的精确工程定义。

## 动态试验

左栏 **「工况激励」** 页签顶部按场地模式提供以下控制与激励：

| 操作 | 作用 |
| --- | --- |
| 暂停 / 继续 | 冻结或恢复固定步长积分。暂停时仍可观察当前姿态和载荷 |
| 重置姿态 | 把车体放回当前路面和参数下的静力平衡姿态，并清零速度 |
| 垂向脉冲 | 在质心处施加 0.12 s 的向下 6800 N 力，激励升沉；作用线通过质心，不产生附加绕质心力矩 |
| 侧倾脉冲 | 在右侧 0.90 m 处施加 0.12 s 的向下 4200 N 力，激励侧倾 |
| 俯仰脉冲 | 在车身参考点前方 0.95 m 处施加 0.12 s 的向下 6200 N 力；绕质心力臂为 `offset − cgBody`，零姿态俯仰力矩为 −6880.45 N·m |
| 回到平衡 | 重置姿态并运行 2 s，让阻尼把残余振动衰减掉 |

“低附着滑移”路面预设把纵坡、横坡都设为 10°，附着系数设为 0.20。此时 `μ_req = tan(β) ≈ 0.251 > 0.20`，静摩擦不足以维持驻车，车体会沿坡面滑移；这是阶段二用来验证平面三个自由度和动摩擦分支的工况。滑到试验台边界时平面速度归零，警告区提示边界状态。

![七柱路肩冲击与示波器 A/B 对比](docs/09-dynamics.png)

## 动力学模型

### 坐标与姿态

路面局部坐标取 x 向前、y 沿法向、z 向右。重力始终沿世界竖直方向；路面倾斜后，重力在路面坐标中的分量随倾角变化。车体参考点取设计状态下的台面中心，质心在车体坐标中为 `(x_CG, h_CG, z_CG)`。

车体姿态用四元数 `q` 表示，从车体坐标旋转到路面坐标；显示用欧拉角按

```
R = R_y(yaw) · R_z(pitch) · R_x(roll)
```

提取。正俯仰抬车头，正侧倾压低右侧，正横摆使车头向左。平动状态以质心 `r_CG` 为积分变量，车身参考点由 `p = r_CG − R(q)c` 派生（`c` 为质心在车体系中的位置）；两者之间的偏移自动计入力矩。

### 六自由度刚体方程

记车体质量 `m`、质心转动惯量 `I_CG`、车体角速度 `ω`，每个接地点受到法向力 `N_i`、切向摩擦力 `f_i` 和脉冲力 `F_impulse`：

```
m · dv/dt = m·g + Σ N_i e_y + Σ f_i + F_impulse
I_CG · dω/dt + ω × (I_CG ω) = Σ (r_i − r_CG) × F_i
```

四元数按 `q̇ = ½ q ⊗ (0, ω)` 推进，每步归一化。当前惯量由与质量、轴距、轮距和车高相关的等效长方体估算，默认约 `I_xx = 265`、`I_yy = 1417`、`I_zz = 1250 kg·m²`，并可在「规格视图」页签通过 `inertiaScale`（惯量集中系数 `0.80×–1.20×`）整体缩放。

### 四角弹簧—阻尼器

每个角由完整的双横臂—推/拉杆—摇臂—卧式弹簧/阻尼器机构支撑。前轴推杆从下部轮架斜向上进入单体壳，后轴拉杆从上部轮架斜向下进入变速箱承载结构。弹簧、阻尼器、摇臂和防倾杆均在车体内，普通视图隐藏、剖视显示。硬点固定，车体位姿给定后，以轮架三个转角为未知量反解上下横臂、横拉杆和接地点约束，得到轮架位姿、推/拉杆端点、摇臂角与线圈长度 `L(δ)`；运动比不再是输入，而是机构在当前位置的导数：

```
i(δ) = −dL/dδ
F_s  = k_s (L − L_ref) + c_s L̇
N_i  = F_s · i(δ) + F_arb,i
```

设计位置的轮心刚度 `k_w` 与运动比 `i_0` 决定线圈刚度、轴端阻尼和预载：

```
k_s = k_w / i_0²
c_s = c_w / i_0²,  c_w = 2 ζ √(k_w · m_i)
L_ref = L_0 + N_0 / (k_s · i_0)
```

默认前/后轮心率 140 / 160 N/mm、阻尼比 0.35 / 0.38，机构反解得到的设计运动比约 1.27 / 1.01，对应线圈刚度约 87 / 158 N/mm。这里的 `i` 定义为弹簧行程变化量与轮跳之比，和把轮跳放在分子上的文献定义互为倒数。运动比随行程和转向连续变化，遥测面板给出当前前后轴的平均值；弹簧压缩量就是画面中线圈长度的变化，两者由同一次反解产生。力链路回退时通过 `coilSource` 明确标记；轮架与接地点投影回路面后重新闭合摇臂，力、遥测和画面使用同一个投影长度，不再混用估算长度与未收敛画面。

### 防倾杆

前后防倾杆各是一根横向扭杆。左右摇臂同向等量运动时，扭杆在轴承中自由转动，不产生扭转；左右行程不同时，扭杆受扭，对左右轮心施加等大反向的附加力。设左右车体法向位移之差为 `Δ = δ_L − δ_R`，等效轮心刚度为 `k_a`：

```
F_arb,L = −k_a · Δ
F_arb,R = +k_a · Δ
```

两根防倾杆的力都不改变整车法向合力，只改变左右载荷分配和侧倾力矩。0–100% 硬度按叶片绕纵轴转角映射：100% 为叶片立起（强轴受弯，最硬），0% 为叶片放平（弱轴受弯，最软）；页面使用等效轮心刚度，不计算叶片梁应力。

### 接触、驻车与滑移

四轮接触点始终位于倾斜平面内，轮心在平面上方一个轮胎半径处。接触法向力取悬挂力在零以下截断：

```
N_contact,i = max(0, N_i)
```

当车体平面速度近似为零、且维持平衡所需的切向力不超过 `μΣN_contact` 时，按各轮法向力的比例分配静摩擦：

```
f_i = −F_t · N_contact,i / ΣN_contact
```

并把平面速度和横摆角速度约束为零。这个分配与静力模型中的重力线投影一致，因此倾斜路面上的动态平衡载荷会收敛到 `computeStatic` 的解。当所需切向力超过容量，或车辆已经在运动时，改用动摩擦 `μN_contact` 沿接地点滑移速度的反方向作用，车体可以在平面内纵移、横移和横摆。

在七柱倾斜台模式（`venue: 'rig'`）下，上述切向模型负责坡面驻车与低附着滑移，车体平面位置被限制在试验台范围内（x = ±4.2 m，z = ±2.6 m），越界时平面速度与横摆归零并给出提示；切换至开阔试验场模式（`venue: 'provingGround'`）后，切向力由 `src/js/04-tire.js`（载荷敏感轮胎配方 `C1/C3/C5/Inter`、松弛长度与联合摩擦椭圆）与 `src/js/06-driveline.js`（四轮独立自转、后轴等扭矩驱动与前后制动分配）接管，支持起步、重刹、带刹入弯、阶跃转向及高速气动复合实验。

### 数值积分

积分采用固定步长 `1/500 s` 的半隐式欧拉格式：先由当前状态计算力和力矩，更新线速度、角速度，再用新速度更新位置和四元数。渲染循环使用时间累加器：单帧接受的实际耗时上限为 0.5 s，每帧最多执行 128 个 2 ms 子步；积压上限为 0.5 s，可跨帧排空，超过上限的输入才丢弃并计入 `droppedTime`；低于 4 Hz 时进入慢动作（2 Hz 实测约 0.512×），固定步长意义下的状态一致性不变。

## 静力参考

阶段一的静力求解器仍保留，作为设计基准、动态自检和“水平路面基准”的数据源。0.4.1 在创建和重置时先安装最终齿条，再以实际接地点、质心力臂和摩擦残差求解初始姿态；在线调整质心时保持车身参考点的位置、姿态和速度连续，设置对象按快照冻结。水平路面上动态解严格回到设计姿态：四角载荷等于由质心位置分配的静态角重量，总法向力等于 `mg`。倾斜路面上，动态解与静力解的法向载荷差小于 1 N（默认参数和 ±10° 包线内实测最大约 0.8 N），总法向力收敛到 `mg cosβ`。

## 自检与验收

页面内置 **30 项自检**：14 项静力/边界检查和 16 项动力学检查。动力学自检在首次打开或参数 revision 变化后按需分片运行，同 revision 复用缓存；参数继续变化会取消旧任务，旧结果不会作为当前设置的结果提交。

静力检查：

1. 水平总法向力 = mg。
2. 水平前轴荷比 = 质心设定。
3. 水平横向载荷跟随质心。
4. 倾斜总法向力 = mg cosβ。
5. 倾斜力矩平衡。
6. 上坡时载荷后移。
7. 右倾时载荷右移。
8. 质量缩放保持载荷比例。
9. 水平路面防倾杆无预载。
10. 防倾杆降低侧倾角。
11. 防倾杆前后分配侧倾载荷转移。
12. 低附着工况触发附着警告。
13. 超包线输入触发负载荷保护。
14. 常规工况四轮保持接地。

动力学检查（16 项）：

1. 水平路面动态解收敛到设计姿态。
2. 倾斜路面动态解收敛到静力解。
3. 四角载荷非负且有限。
4. 垂向脉冲后按阻尼衰减。
5. 防倾杆抑制侧倾。
6. 固定步长结果可重复。
7. 渲染帧率不改变物理状态。
8. 低附着工况下六自由度滑移。
9. 低速驻车。
10. 滑移不反向。
11. 触底限位非负耗散。
12. 七柱台路肩轴距延迟与阻尼单调性。
13. 制动分配切换前后先抱死。
14. 轮胎载荷敏感与摩擦椭圆有界。
15. 气动下压力平方律与平衡隔离。
16. 高速稳态巡航与定弯配平。

自动化验证覆盖 `npm run ci:node` 全部 12 项 Node 套件（静力核心、动力学与整车闭环、物理不变量、七柱台/触底限位、轮胎与驱动制动、气动与稳态配平、`DESIGN.md` §17 初版 11 条验收、运行时与生命周期、物理/渲染审查回归、dev-server、文档截图单测与构建/门禁负例）以及 `npm run ci:browser` 全部 6 项无头 Chrome 套件（动态交互、悬挂包络与高精资产、相机、UI/可访问性/三段页签/示波坞、UI 审查回归、视觉稳定性零跳动），外加 10 项 `audit:baseline` 审计基线与 `npm run bench` 性能预算。`npm run test:suspension` 按真实网格检查内部件包络、卧式倾角、普通/剖视可见性，以及 18° 转向叠加脉冲和 3.20/3.70/3.90 m 轴距重建时的杆件闭合、高精 9 分件解码和画面—力遥测一致性。默认配置下 30 根连杆、68 个端点；悬架杆长偏差 0.000 mm，横拉杆长度偏差 0.000 mm。

阶段二验收对照：

| 设计文档要求 | 本演示 |
| --- | --- |
| 车体六自由度 | 位置、速度、四元数、角速度完整积分；平面运动与横摆可被低附着工况激励 |
| 四角弹簧—阻尼器 | 设计位置轮心刚度与阻尼比可调；运动比由机构反解并随行程变化；脉冲响应按阻尼比衰减 |
| 前后防倾杆动态 | 左右行程差驱动等大反向力；硬度改变侧倾峰值和前后载荷转移 |
| 悬架运动学与视觉 | 同一次机构反解驱动车轮位姿、摇臂、线圈长度、推/拉杆端点和力；±25 mm 行程闭合误差 < 10⁻⁵ mm；内部件通过真实网格包络检查 |
| 物理时间语义 | 固定 2 ms 步长；单帧接受 ≤0.5 s、每帧 ≤128 子步、积压 ≤0.5 s 跨帧排空；超出丢弃并计 `droppedTime`；低于 4 Hz 为慢动作（2 Hz 约 0.512×） |
| 倾斜路面与静力一致性 | 静力/动力学联合验证；倾斜载荷差 <1 N，总法向收敛到 mg cosβ |
| 数值稳定与可复现 | 120 组随机参数工况无 NaN/负法向载荷；相同输入 bit-identical |

## 截图与数据

- “保存截图”导出当前 3D 视角的 PNG，画布叠加标题、日期、四角动态载荷、总法向力、车身姿态和仿真状态；不包含网页 UI。
- “复制参数”输出包含当前 setup、动态摘要和仿真状态的 JSON。
- 参数保存在浏览器 localStorage 中；可在“恢复默认”中重置。
- 页面自检和动力学测试的结果可以直接通过 `window.FSApp.getSnapshot()`、`window.FSApp.runDynamicSelfTests()` 读取，供无头测试使用。
- `window.FSApp.getSuspensionPackaging()` 返回内部件顶点包络、关键硬点、弹簧轴线倾角、推/拉杆类型和普通/剖视可见性，供装配检查使用。

![倾斜路面](docs/02-tilt.png)

![车身剖视](docs/03-xray.png)

转向机构剖视：转向机、转向柱与左右转向横拉杆。

![转向机构剖视](docs/06-steering.png)

前防倾杆剖视：横向扭杆、叶片式杠杆臂和连接杆。

![前防倾杆剖视](docs/07-arb-front.png)

后防倾杆、差速器与半轴。

![后防倾杆与传动](docs/08-arb-rear.png)

![导出的截图](docs/04-export.png)

竖屏移动端的默认取景使用更长距离、更靠前的视角，以便完整看到赛车：

![移动端竖屏](docs/05-mobile.png)

页面自检列表（14 项静力 + 16 项动力学，共 30 项）：

![模型自检](docs/10-selftests.png)

## 文件结构

```
index.html                 自包含入口（构建产物，可直接打开）
DESIGN.md                  项目设计文档
src/
  index.template.html      HTML 模板、三段页签左栏、右栏遥测与底部宽幅示波坞结构
  styles.css               界面、呼吸摩擦圆、三联平衡尺、三段页签与宽幅示波坞样式
  js/
    00-core.js             五层状态体系、底盘原型、静力与静态特征卡求解、自检
    02-excitation.js       七柱台路面激励、参数化脉冲、平面机动与高速复合实验脚本
    03-suspension.js       共享悬挂硬点、零分配热路径反解、摇臂闭合与运动学扫描
    04-tire.js             轮胎配方、载荷敏感峰值摩擦、松弛长度与联合摩擦椭圆
    05-body-dynamics.js    六自由度刚体、弹簧—阻尼器、防倾杆、触底限位、轮胎/气动与驻车积分
    06-driveline.js        四轮转动惯量、后轴等扭矩驱动、前后制动分配与防倒转钳位
    07-aero.js             空气动力学下压力、空气阻力与纵轴压力中心（CoP）
    08-trim.js             高速直道巡航与稳态定弯牛顿配平器及超包线限制轴判别
    10-scene.js            Three.js 场景、内存 HDR 棚拍光影、倾斜台/试验场、跟随/追尾相机、法向/切向/CoP 矢量
    18-car-asset.js        离线烘焙量化压缩的高精地面效应 F1 九分件车身网格包（由 build:assets 生成）
    20-car.js              高精车身装配与回退路径、前后翼襟翼、轮毂/刹车盘合批、材质与贴花
    22-car-dynamics.js     车轮/半轴自转、襟翼仰角联动、悬架、弹簧、防倾杆与更新循环
    30-ui.js               五层控件、三段页签、行内直输/双击复位、三联平衡卡、遥测、健康栏、自检与移动端
    32-oscilloscope.js     原生 Canvas 五通道宽幅示波器、A/B 叠图、3 s 尾迹呼吸摩擦圆、成绩单与运动比图
    40-app.js              启动、五层 API 编排、配平预览、生命周期与熔断、渲染循环与截图导出
vendor/
  three.min.js             Three.js r149（MIT）
  three.LICENSE
tools/
  build-car-asset.mjs      离线高精 F1 曲面烘焙与量化 Deflate 压缩生成器（导出 renderCarAssetModule）
  build.mjs                单文件构建（含 </style> 与 </script> 防逃逸及单遍占位替换）
  check-build.mjs          默认严格校验 18-car-asset.js 与 index.html 一致性
  bench.mjs                物理与热路径性能预算基准（Node）
  test-core.mjs            静力核心验证（Node）
  test-dynamics.mjs        动力学核心与整车闭环验证（Node）
  test-physics-invariants.mjs 物理不变量验证（Node）
  test-seven-post.mjs      七柱台、车高、触底限位与 500 组随机包线验证（Node）
  test-tire-driveline.mjs  轮胎摩擦椭圆、载荷敏感性与驱动制动防倒转验证（Node）
  test-aero-trim.mjs       空气动力学、直道/定弯配平、高速复合实验与 500 组随机包线验证（Node）
  test-v1-acceptance.mjs   DESIGN.md 第 17 节初版全部 11 条验收标准自动化核对（Node）
  test-runtime.mjs         帧时间、几何代际、30 项自检、资源与主循环生命周期验证（Node）
  test-review-physics.mjs  物理审查专项回归（Node）
  test-review-render.mjs   渲染材质所有权、高精资产与几何审查专项回归（Node）
  test-dev-server.mjs      dev-server 路径、安全头与集成测试（Node）
  test-capture-docs.mjs    截图校验与原子发布单元测试（Node）
  test-build.mjs           构建、高精资产一致性、门禁与故障注入负例（Node）
  test-dynamics-browser.mjs 动态交互冒烟测试（headless Chrome，本地自动跳过）
  test-suspension-packaging.mjs 悬挂包络、高精资产解码与动态网格一致性（headless Chrome）
  test-camera.mjs          相机交互与示波坞安全区冒烟测试（headless Chrome，本地自动跳过）
  test-ui-browser.mjs      UI 可访问性、三段页签、示波坞、呼吸摩擦圆、CoP 与气动复合实验测试（headless Chrome）
  test-review-ui.mjs       UI 审查专项回归（headless Chrome）
  test-visual-stability.mjs 视觉防闪烁与防跳动专项回归（headless Chrome）
  browser-runner.mjs       Chrome/CDP 启动、断连清理、信号回收与严格模式
  capture-docs.mjs         14 张预览截图自动生成（复用 browser-runner，headless Chrome）
  dev-server.mjs           可选本地静态服务器（回环默认、Host 白名单与安全头）
  audit/                   Node 侧审计脚本、聚合运行器与只读 0.2.0 基线
  audit-browser/           浏览器侧合同与 UI 审计脚本
.github/workflows/ci.yml  Node 22 + Chrome 的统一 CI 与性能基准工作流
docs/                      文档索引、施工计划、contracts.v2–v4、验收记录、审查报告与 14 张预览图
```

修改 `tools/build-car-asset.mjs` 后执行 `npm run build:assets` 重新生成 `src/js/18-car-asset.js`；修改源码后执行 `npm run build` 重新生成 `index.html`。不要直接改 `index.html` 或 `src/js/18-car-asset.js`，它们会被构建覆盖。

## 已知限制与后续

当前 `0.7.0`（P3 阶段）已打通五层架构、七柱悬架台、载荷敏感轮胎、四轮驱动制动、空气动力学与直道/定弯稳态配平完整实验闭环，但仍明确声明以下留待 P4 的未建模边界：

- 空气动力学当前采用固定 $C_L/C_D$ 与纵轴压力中心（不含车高敏感地面效应气动图谱与海豚跳 Porpoising 自激振荡，留待 P4-B 选装）。
- 后轴限滑差速器（LSD）内部左右转速差锁止约束（当前后轴为左右等扭矩分配，留待 P4-A 选装）。
- 叉臂几何抗俯冲/抗后蹲载荷分流与阻尼速度对完整车身广义速度的全导数（当前阻尼采用瞬时运动比乘相对轮心速度近似，留待 P4-C 选装）。
- 非簧载高频轮跳质量与真实车轮离地动力学、轮胎回正力矩与热衰减、杆件柔性及衬套弹性。

按 [DESIGN.md](DESIGN.md) 第 21 节与 [实验台分阶段施工计划](docs/plan/f1-test-rig-plan.md)，演进路线如下：

- **P1（`0.5.0`，已完成）**：五层状态架构重构、悬架求解零分配优化、静态车高与触底限位、七柱悬架台架路面激励（压路肩/正弦扫频）、原生 Canvas 时域示波器与 A/B 基准对比。
- **P2（`0.6.0`，已完成）**：载荷敏感轮胎配方（`C1/C3/C5/Inter`）、四轮自转、后轴驱动与前后制动比（`Brake Bias`）、开阔平铺试验场与跟随/追尾相机、呼吸式摩擦圆、轮速示波通道及六大标准开环机动脚本。
- **P3（`0.7.0`，已完成）**：空气动力学（下压力、阻力、压力中心 CoP）、高速直道巡航与稳态定弯牛顿配平器、三联平衡尺、CoP 三维矢量、暂停态配平预览、三大高速复合实验及初版 11 条全量自动化闭环。
- **P4（`0.8.0+`，按需独立选装）**：限滑差速器（LSD）、地面效应气动图谱（海豚跳机理）与叉臂抗俯冲几何等模块化进阶专项。

## 第三方

Three.js r149，MIT License。版权声明随库保留在 `vendor/three.min.js` 和 `vendor/three.LICENSE` 中。
