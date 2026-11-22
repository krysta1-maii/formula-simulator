# 施工契约 v3（P2-0 冻结 · 0.6.0 轮胎制动与平面极限机动）

| 项 | 值 |
| --- | --- |
| 版本 | `contracts.v3`（P2 / `0.6.0`） |
| 冻结日期 | 2026-11-23 |
| 继承基线 | `0.5.0`（[contracts.v2](contracts.v2.md) 与 [contracts.v1](contracts.v1.md) 全部物理、API 与运行时不变量继续有效） |
| 设计依据 | [`DESIGN.md`](../../DESIGN.md) 第 18、21 节、[`f1-test-rig-plan.md`](f1-test-rig-plan.md) |
| 效力 | P2 阶段轮胎力学接口、四轮驱动/制动动力学、双场地与跟随相机枚举、标准平面机动脚本、呼吸摩擦圆及示波器轮速通道的唯一权威来源 |

---

## 0. 使用规则与零退化承诺

1. **只增不破**：`0.5.0` 与 `0.4.1` 全部既有公开 API、检查表 10 行 DOM ID 顺序、静力学基准以及只读 `0.2.0` 审计基线保持零退化。
2. **台架静驻车无缝衔接**：在七柱台架静止工况（`venue === 'rig'`、`regime === 'static'`、无油门/制动踏板与驾驶机动激励）下，系统继续执行已验证的 `HOLD / SLIP` 锁存驻车状态机，确保斜坡 `< 1 N` 静平衡与低速防反号截断测试 100% 保留；一旦切入试验场（`provingGround`）、巡航起点（`cruise`）、驾驶机动脚本或施加非零油门/制动，系统进入动态轮胎与四轮自转分支（`contact.branch === 'tire'`），并在制动至完全静止且满足驻车容量条件时平滑锁回 `HOLD` 零漂移驻车。
3. **单文件加载顺序**：`tools/build.mjs` 按文件名升序拼接 `src/js/*.js`，P2 新增：
   - `src/js/04-tire.js`（位于 `03-suspension.js` 与 `05-body-dynamics.js` 之间）
   - `src/js/06-driveline.js`（位于 `05-body-dynamics.js` 之后，向 `FS.driveline` 注册）
4. **性能门禁**：接入四轮动态轮胎与车轮转动积分后，Node 基准 `tools/bench.mjs` 单子步 `500 Hz` 耗时 **`p95 ≤ 0.06 ms`**，每子步 `suspEval` 仍为 `4.0`。

---

## 1. 五层参数 Schema 增量（扩展自 `contracts.v2`）

### 1.1 `spec` 新增字段（写入 `fs01.rig.setup.v2`）

| 字段 | 类型 / 单位 | 默认值 | 范围 | 变更触发行为 |
| --- | --- | --- | --- | --- |
| `maxDriveTorque` | number / N·m | `4200` | `[2000, 6000]` | 热重算 `retarget`（后轴总峰值驱动力矩） |
| `maxBrakeTorque` | number / N·m | `14000` | `[8000, 22000]` | 热重算 `retarget`（四轮总峰值制动力矩） |

底盘预设补充：
- `modern`：`maxDriveTorque: 4200, maxBrakeTorque: 14000`
- `lightweight`：`maxDriveTorque: 3600, maxBrakeTorque: 12000`

### 1.2 `setup` 新增字段（写入 `fs01.rig.setup.v2`）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 |
| --- | --- | --- | --- | --- |
| `tireCompound` | string | `'C3'` | `'C1' \| 'C3' \| 'C5' \| 'Inter'` | 热重算 `retarget`，同步更新 3D 胎壁色带材质 |
| `brakeBias` | number / % | `56` | `[48, 68]` | 热重算 `retarget`（前轴制动扭矩占比） |

### 1.3 `condition` 扩展字段（写入 `fs01.rig.condition.v2`）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 |
| --- | --- | --- | --- | --- |
| `venue` | string | `'rig'` | `'rig' \| 'provingGround'` | 切换七柱倾斜台架 / 无限平铺试验场与边界包络 |
| `regime` | string | `'static'` | `'static' \| 'cruise'` | `cruise` 下以 `speedKph` 配平初速与四轮同步角速度（不修改弹簧自由长 `refLength`） |
| `speedKph` | number / km/h | `0` | `[0, 330]` | `regime === 'cruise'` 时设定初始纵向速度 $v_0 = \text{speedKph} / 3.6$ |
| `speedHold` | boolean | `false` | `true \| false` | 可选定速巡航闭环，**仅通过真实后轮驱动力矩闭环调节**（绝不锁死车速分量） |

### 1.4 `input` 扩展字段（**禁止持久化**，不递增 `setupRevision`）

| 字段 | 类型 / 单位 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- | --- |
| `throttle` | number / 无量纲 | `0` | `[0, 1]` | 油门踏板开度（手动微调或由机动脚本覆盖） |
| `brake` | number / 无量纲 | `0` | `[0, 1]` | 制动踏板开度（手动微调或由机动脚本覆盖） |

### 1.5 `view` 扩展字段（写入 `fs01.rig.view.v2`，不触发物理重算与自检失效）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 说明 |
| --- | --- | --- | --- | --- |
| `cameraMode` | string | `'preset'` | `'preset' \| 'followOrbit' \| 'chase'` | 固定预设 / 跟随车身环绕 / 追尾相机 |
| `showTireForces` | boolean | `true` | `bool` | 3D 轮胎接地点切向力矢量箭头显示开关 |

---

## 2. 轮胎力学契约（`src/js/04-tire.js`）

### 2.1 轮胎配方表（`TIRE_COMPOUNDS`）

基准参考法向载荷 $N_{\mathrm{ref}} = 2000\;\text{N}$，各配方以 `C3` 为 `gripScale = 1.00` 基准：

| 配方 | 标签 | 胎壁色 | `gripScale` | 载荷敏感指数 $k_N$ | 纵向刚度 $C_x$ | 侧偏刚度 $C_y$ | 松弛长 $L_x / L_y$ (m) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `C1` | 硬胎 Hard | `#e6ebf0` | `0.88` | `0.11` | `18.0` | `17.0` | `0.28 / 0.32` |
| `C3` | 中性胎 Medium | `#f2c94c` | `1.00` | `0.13` | `20.5` | `19.5` | `0.26 / 0.30` |
| `C5` | 软胎 Soft | `#ef4444` | `1.14` | `0.15` | `23.0` | `22.0` | `0.24 / 0.28` |
| `Inter` | 半雨胎 Inter | `#22c55e` | `0.78` | `0.09` | `15.0` | `14.5` | `0.32 / 0.35` |

### 2.2 载荷敏感性峰值摩擦与摩擦椭圆

对第 $i$ 个车轮（法向载荷 $N_i \ge 0$）：
1. **峰值摩擦系数**：
   $$\mu_i(N_i) = \mathrm{clamp}\!\left(\mu_{\mathrm{surface}} \cdot g_{\mathrm{compound}} \cdot \left(\frac{\max(N_i,\; 0.15\,N_{\mathrm{ref}})}{N_{\mathrm{ref}}}\right)^{-k_N},\; 0.15,\; 2.80\right)$$
   峰值抓地力容量 $F_{\max,i} = \mu_i(N_i)\, N_i$（$N_i \le 0$ 时严格为 `0`）。因 $0 < 1 - k_N < 1$，$F_{\max}(N)$ 关于 $N$ 严格凹，增大单轴横向载荷转移严格降低单轴峰值总侧向力。
2. **车轮局部坐标系与正则化滑移**：
   - 由悬架求解四元数合成路面系车轮姿态 $q_{w,i} = q_{\mathrm{body}} \otimes q_{\mathrm{wheel,body},i}$，投影局部 $+X$ 到路面 $(X, Z)$ 平面得单位前向轴 $\mathbf{e}_{\mathrm{fwd},i}$，右侧单位轴 $\mathbf{e}_{\mathrm{right},i} = \mathbf{e}_{\mathrm{fwd},i} \times (0, 1, 0)$。
   - 接地点切向速度分解：$v_{\mathrm{long}} = \mathbf{v}_{\mathrm{patch}} \cdot \mathbf{e}_{\mathrm{fwd},i}$，$v_{\mathrm{lat}} = \mathbf{v}_{\mathrm{patch}} \cdot \mathbf{e}_{\mathrm{right},i}$。
   - 低速正则化分母 $v_{\varepsilon} = 0.8\;\text{m/s}$：
     $$\kappa_{\mathrm{ss}} = \mathrm{clamp}\!\left(\frac{\omega_i R_w - v_{\mathrm{long}}}{\max(|v_{\mathrm{long}}|,\; |\omega_i R_w|,\; v_{\varepsilon})},\; -2.0,\; 2.0\right),\qquad \sigma_{y,\mathrm{ss}} = \mathrm{clamp}\!\left(\frac{-v_{\mathrm{lat}}}{\max(|v_{\mathrm{long}}|,\; v_{\varepsilon})},\; -2.5,\; 2.5\right)$$
   - 一阶松弛长度精确指数滤波（$|v_{\mathrm{roll}}| = \max(|v_{\mathrm{long}}|, |\omega_i R_w|, 0.5)$）：
     $$a_x = 1 - e^{-|v_{\mathrm{roll}}|\,dt / L_x},\quad \kappa_i^{\mathrm{next}} = \kappa_i + a_x(\kappa_{\mathrm{ss}} - \kappa_i)$$
     $$a_y = 1 - e^{-|v_{\mathrm{roll}}|\,dt / L_y},\quad \sigma_{y,i}^{\mathrm{next}} = \sigma_{y,i} + a_y(\sigma_{y,\mathrm{ss}} - \sigma_{y,i})$$
3. **$\tanh$ 平滑饱和 + 联合摩擦椭圆**：
   $$s_x = C_x \kappa_i,\qquad s_y = C_y \sigma_{y,i},\qquad s = \sqrt{s_x^2 + s_y^2},\qquad F_{\mathrm{comb}} = F_{\max,i}\tanh(s)$$
   $$F_{x,i} = F_{\mathrm{comb}}\frac{s_x}{s},\qquad F_{y,i} = F_{\mathrm{comb}}\frac{s_y}{s}$$
   恒满足 $\sqrt{F_{x,i}^2 + F_{y,i}^2} \le F_{\max,i} = \mu_i(N_i) N_i$；路面系切向力 $\mathbf{f}_i = F_{x,i}\,\mathbf{e}_{\mathrm{fwd},i} + F_{y,i}\,\mathbf{e}_{\mathrm{right},i}$ 经 `simApplyForceAt(..., 'friction')` 统一汇入车体合力与力矩。
4. **饱和状态判定（`status`）**：
   - `'LIFT'`：$N_i \le 1\;\text{N}$
   - `'LOCK'`：$|v_{\mathrm{long}}| > 1.5\;\text{m/s}$ 且 $\kappa_i < -0.25$（或制动时 $\omega_i R_w < 0.72 |v_{\mathrm{long}}|$）
   - `'SPIN'`：$\kappa_i > 0.22$（或驱动时 $\omega_i R_w > |v_{\mathrm{long}}| + 2.0$）
   - `'SLIDE'`：`usage = hypot(Fx, Fy) / Fmax >= 0.90`
   - `'GRIP'`：其余情况。

### 2.3 纯读只读性（O1）
`tireEvaluateCorner(...)` 为无副作用纯计算函数（可接受复用输出对象），仅在 `simIntegrate` 提交步末时写入 `sim.tireState.kappa[i]` 与 `sim.tireState.sigmaY[i]`；`simBuildModel` / `simEvaluate` 读取遥测绝不推进松弛态或车轮角速度。

---

## 3. 四轮自转、驱动与制动分配契约（`src/js/06-driveline.js`）

### 3.1 车轮转动状态（`sim.state` 扩展）

- `wheelOmega: [FL, FR, RL, RR]`（rad/s，前滚为正，巡航初值 $\omega_{i,0} = v_0 / R_w$）
- `wheelAngle: [FL, FR, RL, RR]`（rad，累计转角；3D 渲染 `corner.spinner.rotation.z = -wheelAngle[i]`，后半轴 `shaft.rotation.y = -zSign * wheelAngle[i]`）
- 转动惯量：`WHEEL_INERTIA = [1.15, 1.15, 1.45, 1.45]`（kg·m²）

### 3.2 扭矩分配与过零防倒转积分

1. **驱动扭矩（后轴等分 + 高速恒功率上限）**：
   - `T_drive_total = u_throttle * maxDriveTorque`；当后轮转速超过拐点 $\omega_{\mathrm{knee}} = 150\;\text{rad/s}$ 时按恒功率包线 $P_{\max} = T_{\mathrm{drive,max}} \cdot \omega_{\mathrm{knee}}$ 平滑衰减；
   - `T_drive = [0, 0, 0.5 * T_drive_eff, 0.5 * T_drive_eff]`。
   - 若开启 `condition.speedHold` 且 `u_brake <= 1e-3`、`regime === 'cruise'`，由比例闭环 `u_cruise = clamp(0.08 + 0.18 * (vTarget - vBodyLong), 0, 1)` 计算等效油门并经真实后轮驱动力矩输出。
2. **制动扭矩（按 `setup.brakeBias` 分配）**：
   - 前轴单轮容量 $T_{b,F} = \frac{1}{2} (\text{brakeBias}/100)\, u_{\mathrm{brake}}\, T_{\mathrm{brake,max}}$；
   - 后轴单轮容量 $T_{b,R} = \frac{1}{2} (1 - \text{brakeBias}/100)\, u_{\mathrm{brake}}\, T_{\mathrm{brake,max}}$。
3. **半隐式稳定与严格防倒转钳位**：
   - 结合轮胎局部切线刚度 $J_\omega = \frac{F_{\max} C_x \operatorname{sech}^2(s) a_x R_w^2}{v_{\mathrm{den},x}}$ 与滚动阻力矩 $T_{\mathrm{rr}} = 0.012\, N_i R_w \tanh(\omega_i / 0.5)$：
     $$\omega^* = \omega_i + \frac{(T_{\mathrm{drive},i} - F_{x,i} R_w - T_{\mathrm{rr},i})\,dt}{I_{w,i} + J_\omega\,dt + 0.02\,dt}$$
   - 无驱动时若 $\omega^*$ 相对 $\omega_i$ 过零且 $|v_{\mathrm{long}}| < 0.05$ 则钳位至 `0`；
   - 施加制动容量 $\Delta\omega_b = T_{b,i} dt / I_{w,i}$：若 $|\omega^*| \le \Delta\omega_b$ 则直接锁死为 `0`（绝不倒转），否则 $\omega_{i,\mathrm{next}} = \omega^* - \mathrm{sign}(\omega^*) \Delta\omega_b$。

---

## 4. 标准平面极限机动脚本（`src/js/02-excitation.js` 扩展）

`category: 'maneuver'` 的 6 个标准开环脚本，返回 `{ steerDeg, throttle, brake, speedHold }` 时间序列控制量：

| `kind` | 中文名 | 建议起点工况 | 时长 (s) | 核心物理验证现象 |
| --- | --- | --- | --- | --- |
| `launch` | 起步加速 | `provingGround`, `static`, `0 km/h` | `3.8` | 后蹲（正俯仰）、后轮空转 `SPIN`、配方抓地力对比 |
| `heavyBrake` | 定初速重刹 | `provingGround`, `cruise`, `200 km/h` | `4.0` | 点头（负俯仰）、`brakeBias` 决定前/后轴先抱死、零倒转刹停 |
| `trailBrake` | 带刹入弯 | `provingGround`, `cruise`, `160 km/h` | `3.5` | 摩擦椭圆纵横联合耦合、带刹转向内侧前轮极限 |
| `stepSteer` | 定速阶跃转向 | `provingGround`, `cruise`, `140 km/h`, `speedHold: true` | `3.5` | 横摆响应延迟、ARB/配重改变推头/甩尾平衡 $\alpha_F - \alpha_R$ |
| `chicaneFlick` | S 弯快速翻身 | `provingGround`, `cruise`, `150 km/h`, `speedHold: true` | `3.4` | 左右快速换向载荷转移、阻尼与防倾杆瞬态抑制 |
| `exitPower` | 慢弯出弯给油 | `provingGround`, `cruise`, `85 km/h` | `3.2` | 弯中全油门饱和后轮摩擦圆引发动力甩尾 |

---

## 5. 遥测、摩擦圆、示波器与成绩单增量

1. **`getSnapshot()` 新增字段**：
   - `wheelOmega: [4]`（rad/s）、`wheelAngle: [4]`（rad）、`wheelSpeedKph: [4]`（km/h）
   - `speedKph: number`、`accelG: { long, lat }`
   - `tires: [{ key, fx, fy, fMax, muEff, usage, kappa, alphaDeg, status, wheelSpeedKph }]`（长度 4）
   - `balance: { alphaFrontDeg, alphaRearDeg, understeerDeg, label }`
   - `camera.mode: 'preset' | 'followOrbit' | 'chase'`
   - `venue: 'rig' | 'provingGround'`
2. **`32-oscilloscope.js` 新增通道与成绩单字段**：
   - 新增通道组 `'wheelSpeed'`（`车速/轮速`）：`V_car` 及四轮等效线速度 $\omega_i R_w \times 3.6$（km/h）；
   - `OscSample` 新增：`speedKph`、`wheelKph: [4]`、`accelLongG`、`accelLatG`、`yawRateDeg`、`understeerDeg`、`lockWheel`、`steerDeg`；
   - `ManeuverSummary` 新增：`brakeDistM`、`peakDecelG`、`peakLatG`、`firstLockup`（`{ wheel, speedKph, tRel } | null`）、`yawDelayMs`、`steadyUndersteerDeg`。
3. **`window.FSApp` 新增接口**：
   - `setCameraMode(mode)`：切换 `'preset' | 'followOrbit' | 'chase'`
   - `runManeuver(kind, params)`：自动切换 `provingGround` + 对应初速配平起点，重置至起点并运行开环机动与录波（同时 `runExcitation(kind, params)` 兼容直接调用全部 `road / impulse / maneuver` 预设）。
