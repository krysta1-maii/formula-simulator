# 施工契约 v4（P3-0 冻结 · 0.7.0 空气动力学、稳态配平与高速复合工况）

| 项 | 值 |
| --- | --- |
| 版本 | `contracts.v4`（P3 / `0.7.0`） |
| 冻结日期 | 2026-11-23 |
| 继承基线 | `0.6.0`（[contracts.v3](contracts.v3.md)、[contracts.v2](contracts.v2.md) 与 [contracts.v1](contracts.v1.md) 全部物理、API 与运行时不变量继续有效） |
| 设计依据 | [`DESIGN.md`](../../DESIGN.md) 第 11、17、21 节、[`f1-test-rig-plan.md`](f1-test-rig-plan.md) |
| 效力 | P3 阶段空气动力学模块、稳态工作点配平器（高速巡航 / 稳态定弯）、不可配平返回协议、压力中心 3D 矢量与三联平衡尺、三大高速复合实验预设及初版 11 条验收闭环的唯一权威来源 |

---

## 0. 使用规则与零退化承诺

1. **只增不破**：`0.6.0`、`0.5.0` 与 `0.4.1` 全部既有公开 API、检查表 10 行 DOM ID 顺序、静力学基准以及只读 `0.2.0` 审计基线保持零退化。
2. **静止零气动与真空刚体隔离**：
   - 当相对空气速度 $\|\mathbf{v}_{\mathrm{rel}}\| = 0$ 时，下压力 $D$、气动阻力 $\mathbf{F}_d$ 与气动力矩 $\mathbf{M}_a$ 严格为 `0`，确保七柱静止台架与斜坡静平衡零退化。
   - 当参考模型被自由刚体真空测试显式中和（`reference.suspension === null && reference.frame.gravityLocal.y === 0` 或 `reference.aero.enabled === false`）时，跳过气动力注入，保证真空刚体动量与能量守恒不变。
3. **单文件加载顺序**：`tools/build.mjs` 按文件名升序拼接 `src/js/*.js`，P3 新增：
   - `src/js/07-aero.js`（位于 `06-driveline.js` 之后，向 `FS.aero` 注册）
   - `src/js/08-trim.js`（位于 `07-aero.js` 之后，向 `FS.trim` 注册）
4. **性能门禁**：全链路接入轮胎、四轮自转与空气动力学后，Node 基准 `tools/bench.mjs` 单子步 `500 Hz` 耗时 **`p95 ≤ 0.08 ms`**，每子步 `suspEval` 仍为 `4.0`。

---

## 1. 五层参数 Schema 增量（扩展自 `contracts.v3`）

### 1.1 `spec` 新增字段（写入 `fs01.rig.setup.v2`）

| 字段 | 类型 / 单位 | 默认值 | 范围 | 变更触发行为 |
| --- | --- | --- | --- | --- |
| `aeroRefClA` | number / m² | `3.60` | `[1.0, 6.0]` | 热重算 `retarget`（100% 翼片挡位下的基准最大下压力面积 $C_{L,0} A$） |
| `aeroRefCdA` | number / m² | `1.10` | `[0.4, 2.0]` | 热重算 `retarget`（100% 翼片挡位下的基准最大阻力面积 $C_{D,0} A$） |

底盘预设补充：
- `modern`：`aeroRefClA: 3.60, aeroRefCdA: 1.10`
- `lightweight`：`aeroRefClA: 3.00, aeroRefCdA: 0.95`

### 1.2 `setup` 新增字段（写入 `fs01.rig.setup.v2`）

| 字段 | 类型 / 单位 | 默认值 | 范围 | 变更触发行为 |
| --- | --- | --- | --- | --- |
| `aeroLevel` | number / % | `65` | `[0, 100]` | 热重算 `retarget`，同步更新前后翼襟翼视觉仰角；`0%` 时下压力严格为 `0` |
| `aeroBalance` | number / % | `44.0` | `[38, 52]` | 热重算 `retarget`（前轴气动下压力占比 $p_f$），实时刷新静态调校特征卡第 3 根标尺与 3D 压力中心（CoP）纵向位置 |

### 1.3 `condition` 扩展字段（写入 `fs01.rig.condition.v2`）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 |
| --- | --- | --- | --- | --- |
| `regime` | string | `'static'` | `'static' \| 'cruise' \| 'corner'` | 新增 `'corner'`（稳态定弯巡航配平）；`cruise` / `corner` 下调用 `computeTrim` 求解 $t=0$ 平衡初值 $(\mathbf{x}_0, \mathbf{u}_0)$，**不修改弹簧参考长 `refLength`** |
| `targetLatG` | number / G | `0` | `[-4.5, 4.5]` | `regime === 'corner'` 时的目标稳态侧向加速度（正值向右弯 `accelLatG > 0`、负值向左弯 `accelLatG < 0`；默认切入 `corner` 时建议 `2.0 G`） |
| `turnRadiusM` | number / m | `0` | `[0, 2000]` | 可选定弯半径输入；当 `|targetLatG| < 1e-4` 且 `turnRadiusM > 1` 时由 $a_y = v_0^2 / R$ 换算目标侧向加速度 |

### 1.4 `view` 扩展字段（写入 `fs01.rig.view.v2`，不触发物理重算与自检失效）

| 字段 | 类型 / 单位 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- | --- |
| `showAeroCoP` | boolean | `true` | `bool` | 3D 压力中心（CoP）标记与下压力矢量箭头显示开关 |

---

## 2. 空气动力学契约（`src/js/07-aero.js`）

### 2.1 常量与有效面积映射

- 标准空气密度：$\rho = 1.225\;\text{kg/m}^3$（`AERO_RHO`）
- 令翼片开度系数 $w = \mathrm{clamp}(\text{aeroLevel} / 100,\; 0,\; 1)$：
  $$C_L A = C_{L,0} A \cdot w, \qquad C_D A = C_{D,0} A \cdot (0.55 + 0.45\, w)$$
  - `aeroLevel = 0%` 时 $C_L A = 0$（下压力严格为 0），保留 $0.55\,C_{D,0}A$ 的底盘基础风阻；
  - 默认 `modern` + `aeroLevel = 65%` 时 $C_L A = 2.34\;\text{m}^2$、$C_D A = 0.927\;\text{m}^2$（$L/D = 2.52$）；`300 km/h` 下压力 $\approx 9,953\;\text{N}$（$\approx 1.27\;\text{G}$）、风阻 $\approx 3,943\;\text{N}$。

### 2.2 总下压力、压力中心与阻力

1. **相对空气速度**：首版无风，$\mathbf{v}_{\mathrm{rel}} = (v_x, v_y, v_z)$（路面系质心速度），速率 $v = \|\mathbf{v}_{\mathrm{rel}}\|$。
2. **总下压力与方向**（严格遵循 `DESIGN.md` 第 11.1–11.3 节）：
   $$D = \frac{1}{2}\rho\, C_L A\, v^2, \qquad \mathbf{F}_a = (0,\; -D,\; 0)\;\text{（路面系，沿 }-\mathbf{n}\text{ 指向路面内部）}$$
3. **压力中心（CoP）**：
   - 设前轴气动占比 $p_f = \mathrm{clamp}(\text{aeroBalance}/100,\; 0.38,\; 0.52)$，轴距为 $L$，则距前轴距离 $s_a = L(1 - p_f)$，在车体系（原点为轴距中点）中：
     $$\mathbf{r}_{\mathrm{CoP,body}} = \big((p_f - 0.5)L,\; h_{\mathrm{CG}},\; 0\big)$$
   - 路面系作用点：$\mathbf{r}_{\mathrm{CoP,road}} = \mathbf{p}_{\mathrm{body}} + R(q)\,\mathbf{r}_{\mathrm{CoP,body}}$。
   - **唯一力汇总入口**：通过 `simApplyForceAt(sim, copRoad, [0, -D, 0], 'aero')` 写入合外力与新增力矩桶 `accum.momentParts.aero`；**严禁**将等效前后轴下压力 $D_f = p_f D$、$D_r = (1 - p_f)D$ 直接叠加至轮胎法向力。
4. **空气阻力**（`DESIGN.md` 第 11.4 节）：
   $$\mathbf{F}_d = -\frac{1}{2}\rho\, C_D A\, v\,\mathbf{v}_{\mathrm{rel}}$$
   作用于质心 $\mathbf{r}_{\mathrm{CG}}$，通过 `simApplyForceAt(sim, cg, dragRoad, 'aero')` 注入（附加俯仰力矩严格为 0）。
5. **纯函数与零分配接口**：
   - `aeroConfigFromSource(source, dims)`：返回 `{ enabled, rho, clA, cdA, aeroLevel, aeroBalancePct, frontShare, xCoP, yCoP, zCoP, copBody }`。
   - `aeroEvaluate(aeroCfg, bodyPos, q, cg, velocity, out)`：填充复用输出对象 `{ speed, qBar, downforceN, downforceFrontEqN, downforceRearEqN, dragN, downforceRoad: [0,-D,0], dragRoad: [fx,fy,fz], copRoad: [x,y,z] }`，零临时对象分配。

### 2.3 力矩桶扩展（`simEvaluate`）

`sim._evalAccum.momentParts` 新增 `'aero'` 桶：
```js
momentParts: {
  normal: [0, 0, 0],
  friction: [0, 0, 0],
  impulse: [0, 0, 0],
  aero: [0, 0, 0]
}
```
总力矩恒满足 $\mathbf{M} = \mathbf{M}_{\mathrm{normal}} + \mathbf{M}_{\mathrm{friction}} + \mathbf{M}_{\mathrm{impulse}} + \mathbf{M}_{\mathrm{aero}}$。

---

## 3. 稳态工作点配平器契约（`src/js/08-trim.js`）

### 3.1 函数签名与不变量

```js
computeTrim(source, reference = null, options = {}) -> TrimResult
simApplyTrim(sim, trimResult = null) -> TrimResult
```

- **弹簧自由长红线**：`computeTrim` 只读取 `reference` 中由 `spec / setup` 决定的弹簧刚度、阻尼、参考长 `refLength` 与硬点，**绝不修改 `refLength`**。
- **两阶段动力学语义**：配平求解 $(\mathbf{x}_0, \mathbf{u}_0)$ 后由 `simApplyTrim` 写入 `sim.state`、`sim.tireState`、`sim.rackShift` 与 `sim.trim`；进入 $t > 0$ 自由积分时，驱动/转向输入按 $\mathbf{u}(t) = \mathbf{u}_0 + \Delta\mathbf{u}(t)$ 叠加（机动脚本覆盖或手动施加制动 `brake > 1e-3` 时自动切断巡航基准油门 `u0.throttle`）。

### 3.2 三种工况求解规则

1. **`regime === 'static'`**：返回静力平衡 $(\mathbf{x}_0, \mathbf{u}_0 = \mathbf{0})$，`feasible: true`。
2. **`regime === 'cruise'`（高速直道巡航配平）**：
   - **适用域为对称平路**：仅支持 `slope = 0`、`bank = 0`、`cgLateral = 0`。任一字段非零时返回 `feasible: false, reason: 'unsupported', limitAxle: null`，并在 `limitLabel` 中列出具体不支持的坡度、横坡或横向质心偏移；零目标侧向加速度的 `corner` 也按同一适用域处理。
   - 给定 $v_0 = \text{speedKph}/3.6$，先求解 4 元候选方程组 $[h,\; \theta,\; \phi,\; u_{\mathrm{th}}]$，使 $F_x = 0,\; F_y = 0,\; M_x = 0,\; M_z = 0$（直接针对 `simEvaluate` 全量机构 + 轮胎 + 气动力求解）。
   - **完整可行判定**：四元候选收敛并不等于可标记为 `feasible`。最终候选还必须满足六分量残差 $[F_x,F_y,F_z,M_x,M_y,M_z]$ 的最大绝对值小于 `0.5`，因此未参与牛顿求解的 $F_z$ 与 $M_y$ 也经过检查；任一分量非有限时残差范数为 `Infinity`，不得接受该候选。四元求解收敛但六分量未收敛时返回 `reason: 'residual'`。
   - 四轮角速度 $\omega_{i,0}$ 与松弛滑移 $\kappa_{i,0}$ 精确满足单轮力矩平衡 $T_{\mathrm{drive},i} - F_{x,i} R_w - T_{\mathrm{rr},i} = 0$。低速轮速反解分别生成 $\max(|v_{\mathrm{long}}|,|v_{\mathrm{wheel}}|,v_\varepsilon)$ 各分片候选并代回验证分母条件，不把越过分片边界的候选当作精确解。
   - 若所需驱动力矩超出当前车速下后轴恒功率上限或后轮附着极限，返回 `feasible: false, reason: 'power' | 'traction', limitAxle: 'rear'`，并以最大可达油门/车速给出有效稳态初值。
3. **`regime === 'corner'`（稳态定弯巡航配平）**：
   - 给定 $(v_0, a_{y,\mathrm{target}})$（或由 `turnRadiusM` 换算 $a_y = v_0^2 / R$），目标横摆角速度 $r_0 = -a_y / v_0$；
   - 采用从 `0 G` 到 `targetLatG` 的同伦延拓 + 阻尼牛顿法求解 6 元方程组 $[h,\; \theta,\; \phi,\; \beta,\; r_{\mathrm{rack}},\; u_{\mathrm{th}}]$，同时满足：
     - $\mathbf{F} = m\,(\boldsymbol{\omega}_{\mathrm{road}} \times \mathbf{v}_{\mathrm{road}})$（三维力平衡）
     - $\mathbf{M}_{\mathrm{road}} = R(q)\,(\boldsymbol{\omega}_{\mathrm{body}} \times (\mathbf{I}\,\boldsymbol{\omega}_{\mathrm{body}}))$（含陀螺项三维力矩平衡）
     - 四轮松弛态 $(\kappa_i, \sigma_{y,i})$ 与转速 $\omega_i$ 处于精确不动点；
   - **不可配平返回协议**：当目标侧向加速度超出轮胎抓地力极限、转向角限位（`±18°`）或动力上限时，在最后可行点与失效点之间二分收敛定位最大可达侧向加速度 `maxLatG`（精度 `≤ 0.02 G`），根据临界态前后轴平均轮胎利用率与侧偏角判定先饱和轴：
     - `limitAxle: 'front'`（推头饱和 · 前轴先达抓地极限或转向满舵）
     - `limitAxle: 'rear'`（甩尾饱和 · 后轴先达纵横联合抓地极限或动力上限）
     - 返回 `feasible: false`，并输出在安全极限点（`achievedLatG`）上的有效物理初态 $(\mathbf{x}_0, \mathbf{u}_0)$，确保暂停预览或继续运行均无数值爆炸。

### 3.3 `TrimResult` 返回结构

```js
{
  regime: 'static' | 'cruise' | 'corner',
  feasible: boolean,
  reason: null | 'power' | 'traction' | 'grip' | 'steer' | 'lift' | 'speed' | 'unsupported' | 'residual',
  limitAxle: null | 'front' | 'rear',
  limitLabel: string,
  speedKph: number,
  targetLatG: number,
  achievedLatG: number,
  maxLatG: number,
  turnRadiusM: number,
  u0: { steerDeg: number, throttle: number, brake: number, rackShift: number },
  x0: {
    heave: number, pitch: number, roll: number,
    betaRad: number, betaDeg: number, yawRate: number,
    wheelOmega: [4], kappa: [4], sigmaY: [4]
  },
  aero: { downforceN: number, dragN: number, downforceFrontEqN: number, downforceRearEqN: number, xCoP: number },
  rideHeightMm: { front: number, rear: number },
  bottomed: boolean,
  residual: number,
  iterations: number
}
```

`cruise` 与 `corner` 的 `residual` 是完整六分量稳态残差的最大绝对值；任一残差为 `NaN` 或正负 `Infinity` 时，该字段为 `Infinity`。`static` 沿用静力参考解的垂向力、俯仰和侧倾力矩残差。

### 3.4 漂移验收门槛

配平可行态（`feasible === true`）在零输入扰动下按 `500 Hz` 自由运行 `1.0 s`（500 步）：
- 速度相对漂移 $|\|\mathbf{v}(1)\| - v_0| / \max(v_0, 1) < 10^{-3}$
- 升沉漂移 $|h(1) - h_0| < 10^{-3}\;\text{m}$（`1 mm`）
- 俯仰 / 侧倾角漂移 $|\theta(1) - \theta_0| < 10^{-3}\;\text{rad}$、$|\phi(1) - \phi_0| < 10^{-3}\;\text{rad}$

---

## 4. 三大高速 F1 复合实验预设（`src/js/02-excitation.js` 扩展）

`excitationEvaluate` 扩展为允许同一预设同时输出路面位移 `roadY / roadVelY` 与驾驶控制量 `controls`（`hasRoad: boolean`），支持高速巡航与路肩冲击叠加：

| `kind` | 中文名 | 默认工况起点 | 时长 (s) | 核心物理验证现象 |
| --- | --- | --- | --- | --- |
| `aeroHeavyBrake` | `300→80 高速重刹` | `provingGround`, `cruise`, `300 km/h` | `3.2` | 高速高下压力稳态制动不抱死，随车速衰减下压力骤降导致恒定刹车尾段前轮抱死 |
| `aeroHighSpeedKerb` | `290 高速吃路肩` | `provingGround`, `cruise`, `290 km/h`, `speedHold: true` | `1.8` | 高速气动下沉叠加单侧 22 mm 路肩冲击触发触底限位告警（低速同路肩不触底） |
| `aeroSlowSteer` | `90 km/h 慢弯阶跃` | `provingGround`, `cruise`, `90 km/h`, `speedHold: true` | `3.2` | 低速由机械平衡（静态配重 + 侧倾刚度比）主导的阶跃转向基准 |
| `aeroFastSteer` | `240 km/h 快弯阶跃` | `provingGround`, `cruise`, `240 km/h`, `speedHold: true` | `3.2` | 高速由气动平衡（`aeroBalance`）主导的阶跃转向，与 `aeroSlowSteer` 形成快/慢弯 A/B 对比 |

---

## 5. 遥测、3D 矢量与 UI 增量契约

1. **`getSnapshot()` 新增字段**：
   - `aero`: `{ enabled, clA, cdA, aeroLevel, aeroBalancePct, downforceN, downforceFrontEqN, downforceRearEqN, dragN, xCoP, copRoad: [x, y, z] }`
   - `trim`: `TrimResult` 快照（含 `regime, feasible, limitAxle, maxLatG, achievedLatG, u0, rideHeightMm, bottomed`）
   - `staticFeatures.aeroBalancePct`: 实时数值（不再为 `null`），点亮静态调校特征卡第 3 根标尺 `Aero Balance %`
2. **`FSApp` 新增接口**：
   - `computeTrim(patch?)`：纯只读求解给定工况/调校的稳态配平结果（不修改运行态），供脚本与测试验证；
   - `previewTrim()`：在暂停或静止状态下以当前 `condition` 刷新 `simApplyTrim` 稳态姿态与 3D 渲染，用于暂停态拖动车速/翼片/侧向 G 实时观察气动下沉与侧倾。
3. **`getSceneProbe()` 新增字段**：
   - `aeroCopPos`: 压力中心 3D 标记路面系坐标 `[x, y, z]`
   - `aeroArrowLen`: 下压力 3D 矢量箭头当前长度（m）
   - `aeroFlapAngles`: `{ front: number, rear: number }`（襟翼视觉仰角 rad）
4. **静态调校特征卡三联标尺**：
   - 标尺 1：`静载前轴比`（`frontWeightPct`）
   - 标尺 2：`前侧倾刚度`（`frontRollStiffnessPct`）
   - 标尺 3：`气动平衡`（`aeroBalance`，点亮紫色/天蓝高亮条，移除 `is-dim` 与 `P3 接入` 占位文案）
   - 并行展示当前工况下 `300 km/h` 满速参考下压力与配平状态提示（超包线时明示 `maxLatG` 与先饱和轴）。
5. **模型健康栏与说明弹窗**：
   - 底部单行健康栏在 `trim && !trim.feasible` 时提示超包线状态；
   - 模型说明弹窗明确声明 P3 模型边界（固定 $C_L/C_D$ 压力中心、不含地面效应车高失速/海豚跳、不含后轴 LSD 与叉臂抗俯冲分流，以上归属 P4 选装）。
