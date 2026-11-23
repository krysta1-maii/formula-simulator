# 施工契约 v2（P1-0 冻结 · 0.5.0 动态实验台）

| 项 | 值 |
| --- | --- |
| 版本 | `contracts.v2`（P1 / `0.5.0`） |
| 冻结日期 | 2026-11-23 |
| 继承基线 | `0.4.1`（[contracts.v1](contracts.v1.md) 全部物理与运行时不变量继续有效） |
| 设计依据 | [`DESIGN.md`](../../DESIGN.md) 第 21 节、[`f1-test-rig-plan.md`](f1-test-rig-plan.md) |
| 效力 | P1 阶段五层参数 Schema、旧版兼容适配器、七柱路面激励接口、触底限位力元、示波器与成绩单数据结构的唯一权威来源 |

---

## 0. 使用规则

1. **只增不破**：`0.4.1` 全部既有公开 API（`window.FSApp.getState/setState/getSnapshot/reset/resetDynamics/impulse/advanceSimulation/getSceneProbe/getSuspensionPackaging/runSelfTests/runDynamicSelfTests/dispose`）与节点导出保持向后兼容，确保 `0.4.1` 全部自动化测试与审计基线零退化。
2. **单源真相**：物理层（`00-core.js`、`02-excitation.js`、`03-suspension.js`、`05-body-dynamics.js`）、渲染层（`10-scene.js`、`20-car.js`、`22-car-dynamics.js`）与遥测/示波层（`30-ui.js`、`32-oscilloscope.js`）共享同一份五层配置与 `simBuildModel` 派生模型。
3. **内部模块命名空间**：在 `00-core.js` 建立全局内部注册表 `FS`（`{ version, core, excitation, suspension, dynamics, scene, car, ui, osc, app }`），各文件将公开入口挂载到对应子命名空间，同时保留顶层声明以兼容既有 Node 测试加载器。

---

## 1. 五层参数 Schema 与所有权

全局配置 `RIG_CONFIG` 由五个正交命名空间组成：`{ spec, setup, condition, input, view }`。

### 1.1 `spec`（部件参数：底盘先天骨架与硬件包线）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 | 持久化 |
| --- | --- | --- | --- | --- | --- |
| `chassisPreset` | string | `'modern'` | `'modern' \| 'lightweight' \| 'custom'` | 切换预设写入对应几何与空车参数并触发 `rebuild` | `setup.v2` |
| `wheelbase` | number / m | `3.55` | `[3.20, 3.90]` | 几何键 → 触发冷重建 `rebuild` | `setup.v2` |
| `trackFront` | number / m | `1.62` | `[1.45, 1.75]` | 几何键 → 触发冷重建 `rebuild` | `setup.v2` |
| `trackRear` | number / m | `1.58` | `[1.40, 1.72]` | 几何键 → 触发冷重建 `rebuild` | `setup.v2` |
| `wheelRadius` | number / m | `0.36` | `[0.31, 0.39]` | 几何键 → 触发冷重建 `rebuild` | `setup.v2` |
| `tireWidthF` | number / m | `0.305` | `[0.24, 0.50]` | 几何键 → 触发冷重建 `rebuild` | `setup.v2` |
| `tireWidthR` | number / m | `0.405` | `[0.24, 0.50]` | 几何键 → 触发冷重建 `rebuild` | `setup.v2` |
| `dryMass` | number / kg | `798` | `[580, 1000]` | 热重算 `retarget` 与静力参考 | `setup.v2` |
| `inertiaScale` | number / 无量纲 | `1.00` | `[0.80, 1.20]` | 热重算 `retarget`（三轴惯量整体缩放） | `setup.v2` |

底盘原型预设表（`CHASSIS_PRESETS`）：
- `modern`（现代地面效应 F1）：`wheelbase: 3.55, trackFront: 1.62, trackRear: 1.58, wheelRadius: 0.36, tireWidthF: 0.305, tireWidthR: 0.405, dryMass: 798, inertiaScale: 1.00`
- `lightweight`（轻量化短轴 F1）：`wheelbase: 3.30, trackFront: 1.54, trackRear: 1.50, wheelRadius: 0.33, tireWidthF: 0.285, tireWidthR: 0.385, dryMass: 660, inertiaScale: 0.90`

### 1.2 `setup`（调校设置：赛前/车房调车单）

| 字段 | 类型 / 单位 | 默认值 | 范围 | 变更触发行为 | 持久化 |
| --- | --- | --- | --- | --- | --- |
| `fuelMass` | number / kg | `0` | `[0, 110]` | 热重算 `retarget`（总质量 `mass = dryMass + fuelMass`） | `setup.v2` |
| `frontWeightPct` | number / % | `45.5` | `[40, 55]` | 热重算 `retarget` | `setup.v2` |
| `cgHeight` | number / m | `0.30` | `[0.15, 0.60]` | 热重算 `retarget` | `setup.v2` |
| `cgLateral` | number / m | `0.00` | `[-0.12, 0.12]` | 热重算 `retarget` | `setup.v2` |
| `wheelRateF` | number / (N/mm) | `140` | `[50, 320]` | 热重算 `retarget` | `setup.v2` |
| `wheelRateR` | number / (N/mm) | `160` | `[50, 320]` | 热重算 `retarget` | `setup.v2` |
| `dampingF` | number / ζ | `0.35` | `[0.05, 1.20]` | 热重算 `retarget` | `setup.v2` |
| `dampingR` | number / ζ | `0.38` | `[0.05, 1.20]` | 热重算 `retarget` | `setup.v2` |
| `arbFront` | number / % | `60` | `[0, 100]` | 热重算 `retarget` | `setup.v2` |
| `arbRear` | number / % | `60` | `[0, 100]` | 热重算 `retarget` | `setup.v2` |
| `rideHeightF` | number / mm | `30` | `[15, 60]` | 热重算 `retarget`（更新静态设计姿态与 `refLength`） | `setup.v2` |
| `rideHeightR` | number / mm | `45` | `[20, 80]` | 热重算 `retarget`（更新静态设计姿态与 `refLength`） | `setup.v2` |
| `bumpStopGapF` | number / mm | `50` | `[15, 55]` | 热重算 `retarget`（行程末端渐进限位间隙） | `setup.v2` |
| `bumpStopGapR` | number / mm | `55` | `[15, 55]` | 热重算 `retarget`（行程末端渐进限位间隙） | `setup.v2` |

设计中性车高基准：`DESIGN_RIDE_HEIGHT_F = 30 mm`、`DESIGN_RIDE_HEIGHT_R = 45 mm`。默认值下静态设计偏置严格为 `0`（与 `0.4.1` 水平基准逐位一致）。

### 1.3 `condition`（运动工况：场地与起点边界）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 | 持久化 |
| --- | --- | --- | --- | --- | --- |
| `venue` | string | `'rig'` | `'rig'`（P2 扩展 `'provingGround'`） | 更新场地边界 | `condition.v2` |
| `regime` | string | `'static'` | `'static'`（P2/P3 扩展 `'cruise' \| 'corner'`） | 更新配平初值 | `condition.v2` |
| `slope` | number / ° | `0` | `[-10, 10]` | 热重算路面姿态与重力分量，**不改变车上弹簧自由长 `refLength`** | `condition.v2` |
| `bank` | number / ° | `0` | `[-10, 10]` | 同上 | `condition.v2` |
| `surfaceGrip` | number / μ | `1.40` | `[0.20, 1.80]` | 热重算摩擦容量 | `condition.v2` |

### 1.4 `input`（输入激励：叠加在工况上的时间维扰动）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 | 持久化 |
| --- | --- | --- | --- | --- | --- |
| `steerDeg` | number / ° | `0` | `[-18, 18]` | 仅重标定齿条位移 `rackShift`，**不修改 `setupRevision`、不重跑自检** | **禁止持久化** |
| `steerHold` | boolean | `true` | `true \| false` | `false` 时交互松手自动回零 | **禁止持久化** |
| `excitation` | object \| null | `null` | 见第 3 节 | 驱动 `02-excitation.js` 路面位移或车体脉冲 | **禁止持久化** |

### 1.5 `view`（观察偏好：纯视图与回放控制）

| 字段 | 类型 / 单位 | 默认值 | 范围 / 枚举 | 变更触发行为 | 持久化 |
| --- | --- | --- | --- | --- | --- |
| `units` | string | `'N'` | `'N' \| 'kg'` | 纯 UI/标注刷新，**不触发物理重算与自检失效** | `view.v2` |
| `xray` | boolean | `false` | `bool` | 纯材质/显隐刷新 | `view.v2` |
| `showLoads` | boolean | `true` | `bool` | 纯矢量覆盖层刷新 | `view.v2` |
| `showCG` | boolean | `true` | `bool` | 纯质心覆盖层刷新 | `view.v2` |
| `showLabels` | boolean | `false` | `bool` | 纯 DOM 标注刷新 | `view.v2` |
| `showParts` | boolean | `true` | `bool` | 纯机构标注刷新 | `view.v2` |
| `playbackRate` | number | `1` | `1 \| 0.25 \| 0.1` | 缩放每帧送入 `simAdvance` 的墙钟时间增量，**不改变固定步长 `SIM_DT = 1/500 s`** | `view.v2` |

### 1.6 向后兼容扁平映射（`state` 与 `FSApp.getState/setState`）

| 扁平键 | 映射到五层路径 | 说明 |
| --- | --- | --- |
| `wheelbase / trackFront / trackRear / wheelRadius / tireWidthF / tireWidthR` | `spec.*` | 修改几何键若偏离预设则自动将 `spec.chassisPreset` 置为 `'custom'` |
| `dryMass / inertiaScale / chassisPreset` | `spec.*` | P1 新增，也可通过扁平 `setState` 写入 |
| `mass` | 派生 / 双向映射 `spec.dryMass + setup.fuelMass` | `setState({ mass: M })` 时保持 `fuelMass` 不变并调整 `dryMass = clamp(M - fuelMass, 580, 1000)`（若超下限再回退 `fuelMass`），确保 `getState().mass === M` |
| `fuelMass / frontWeightPct / cgHeight / cgLateral / wheelRateF / wheelRateR / dampingF / dampingR / arbFront / arbRear / rideHeightF / rideHeightR / bumpStopGapF / bumpStopGapR` | `setup.*` | 写入 `setup.v2`；全部计入 `SETUP_KEYS` 签名 |
| `slope / bank` | `condition.slope / condition.bank` | 计入物理/自检签名，写入 `condition.v2` |
| `friction` / `surfaceGrip` | `condition.surfaceGrip` | 双向同步别名 |
| `steer` / `steerDeg` | `input.steerDeg` | 双向同步别名；**绝不写入 `localStorage` 且不改变 `setupRevision`** |
| `steerHold` | `input.steerHold` | 不写入 `localStorage` |
| `units / xray / showLoads / showCG / showLabels / showParts / playbackRate` | `view.*` | 写入 `view.v2`；**绝不触发物理重算与自检失效** |

存储键规范：
- `STORAGE_KEY_SETUP = 'fs01.rig.setup.v2'`（保存 `spec` 与 `setup`）
- `STORAGE_KEY_CONDITION = 'fs01.rig.condition.v2'`（保存 `condition`）
- `STORAGE_KEY_VIEW = 'fs01.rig.view.v2'`（保存 `view`）
- 首次启动若无 `v2` 键但存在旧版 `fs01.dynamic.setup.v1`，按上述映射表自动一次性迁移（忽略其中的 `steer`）。

---

## 2. 静态车高、触底限位块与路面位移约束契约

### 2.1 静态车高（`setup.rideHeightF / rideHeightR`）

- 相对设计基准偏置：$\Delta h_F = (\text{rideHeightF} - 30) / 1000$，$\Delta h_R = (\text{rideHeightR} - 45) / 1000$（单位 m）。
- 静态设计目标姿态：$h_{\text{design}} = \frac{1}{2}(\Delta h_F + \Delta h_R)$，$p_{\text{design}} = \mathrm{atan2}(\Delta h_F - \Delta h_R, L)$，$r_{\text{design}} = 0$。
- `computeStatic` 在该设计姿态下求解四角机构线圈长 $L_{0,i}$ 与运动比 $i_i$，据此标定 $L_{\text{ref},i} = L_{0,i} + \frac{N_{i0}}{k_{s,i} |i_i|}$。
- 当 `rideHeightF = 30` 且 `rideHeightR = 45` 时，$h_{\text{design}} = 0$、$p_{\text{design}} = 0$，与 `0.4.1` 逐位一致。
- 实测动态前后车高（mm）：
  - `rideHeightDynamicF = DESIGN_RIDE_HEIGHT_F + 0.5 * ((cornerRelY[0] + cornerRelY[1]) * 1000)`
  - `rideHeightDynamicR = DESIGN_RIDE_HEIGHT_R + 0.5 * ((cornerRelY[2] + cornerRelY[3]) * 1000)`
  其中 `cornerRelY[i] = cornerY[i] - roadY[i]`。

### 2.2 触底限位块（`setup.bumpStopGapF / bumpStopGapR`）

- 角点相对静态设计位置的压缩行程（m）：
  $$\delta_{\text{comp},i} = \max\big(0,\; h_{\text{design},i} - (y_{\text{corner},i} - u_{\text{road},i})\big)$$
  其中 $h_{\text{design},i} = h_{\text{design}} + x_i \sin(p_{\text{design}})$（默认中性车高时为 $0$）。
- 剩余自由压缩间隙（m）：$g_{\text{rem},i} = g_{\text{gap},i} - \delta_{\text{comp},i}$。
- 当渗透量 $p_i = \max(0, -g_{\text{rem},i}) > 0$ 时，产生平滑渐进非负限位力（作用方向严格向上 $+y$，并带单向压缩接触阻尼确保能量耗散有界）：
  $$F_{\text{bump},i} = \max\Big(0,\; k_{\text{bs}} \frac{p_i^2}{p_i + p_{\text{ref}}} + c_{\text{bs}} \frac{p_i}{p_i + p_{\text{ref}}} \dot{\delta}_{\text{comp},i}\Big)$$
  标定常量：$k_{\text{bs}} = 4.2 \times 10^5\;\text{N/m}$，$p_{\text{ref}} = 0.012\;\text{m}$，$c_{\text{bs}} = 4.5 \times 10^3\;\text{N}\cdot\text{s/m}$。
- 物理保证：
  1. $p_i = 0$ 时 $F_{\text{bump},i} \equiv 0$ 且关于 $p_i$ 一阶连续（$C^1$）；
  2. $F_{\text{bump},i} \ge 0$（限位块只能受压推起车身，永不产生向下拉力）；
  3. 接触阻尼项只耗散能量，不向系统注入能量；
  4. `rawForce[i] = springForce[i] + dampingForce[i] + bumpStopForce[i] + arbForce[i]`，经 `simApplyForceAt(..., 'normal')` 统一进入合力与力矩。

### 2.3 角点路面高度输入签名（`03-suspension.js`）

```js
suspEval(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin, roadY = 0)
suspSolveRaw(corner, bodyPos, bodyQuat, rackShift, seed, cold, roadY = 0)
suspSolveCorner(corner, bodyPos, bodyQuat, rackShift, seed, withRatio, roadY = 0)
```

- 接地高度约束修改为：$n_b \cdot C - R \sqrt{1 - (n_b \cdot a)^2} - (u_{\text{road}} - y_{\text{body}}) = 0$，即 `cb = roadY - bodyPos.y`。
- `contactRoad.y` 满足 `Math.abs(contactRoad.y - roadY) < 1e-6`。
- `roadY = 0` 时与 `0.4.1` 完全等价。
- **热路径零分配要求**：`suspEval`、`suspJacobianAnalytic`、`suspMotionRatioAnalytic` 与 `suspSolveCorner` 内部计算使用模块级复用标量/定长缓冲池，消除每次调用中的 `new THREE.Vector3()` / `new THREE.Quaternion()` / `.clone()` 临时分配；对外返回字段的数值与几何接口保持不变。

---

## 3. 七柱台路面激励接口（`02-excitation.js`）

### 3.1 激励描述与求解签名

```js
excitationCreate(kind, startTime, params = {})
excitationEvaluate(excitation, simTime, context = {})
// context: { wheelbase, cgBody, mass }
// returns:
// {
//   active: boolean,
//   done: boolean,
//   progress: number,            // [0, 1]
//   roadY: [FL, FR, RL, RR],     // m, 路面局部 +Y 向上
//   roadVelY: [FL, FR, RL, RR],  // m/s, 解析一阶导数
//   bodyForceRoad: [Fx, Fy, Fz] | null,
//   bodyForceOffset: [x, y, z] | null,
//   bodyForceAtCg: boolean
// }
```

`roadVelY` 必须与实际返回的 `roadY` 使用同一段函数求导。`kerbSawtooth` 的非负截断写成 $y=\max(0,y_{\mathrm{raw}})$：在 $y_{\mathrm{raw}}\le 0$ 的截断平台区，`roadY = 0` 且 `roadVelY = 0`；在未截断区才返回原波形及其解析导数。回归测试应在完整周期内比较中心差分，并单独覆盖全部截断平台；截断折点本身按分段导数处理。

### 3.2 内置标准激励类型

| `kind` | 中文名 | 波形与物理语义 | 默认参数 |
| --- | --- | --- | --- |
| `kerbStrike` | 单侧吃路肩 | 左侧单凸包（半周期升余弦平滑阶跃），FL 先触发，RL 延迟 $\Delta t = L / v_{\text{eq}}$ | `amplitudeMm: 25`, `speedKph: 120`, `side: 'left'`, `pulseLengthM: 2.2`, `duration: 1.8` |
| `kerbSawtooth` | 连续锯齿路肩 | 左侧连续 6 齿平滑锯齿（窗函数平滑起止），前后轴按 $\Delta t = L / v_{\text{eq}}$ 相位延迟 | `amplitudeMm: 18`, `freqHz: 8`, `speedKph: 110`, `side: 'left'`, `duration: 2.2` |
| `heaveSweep` | 同相升沉扫频 | 四轮同相正弦扫频（1 → 8 Hz），带起止平滑包络 | `amplitudeMm: 10`, `fStartHz: 1.0`, `fEndHz: 8.0`, `duration: 4.0` |
| `rollWarp` | 反相侧倾激励 | 左/右反相正弦扫频（FL/RL 与 FR/RR 反号，1 → 6 Hz），直接激励侧倾与防倾杆 | `amplitudeMm: 12`, `fStartHz: 1.0`, `fEndHz: 6.0`, `duration: 3.5` |
| `impulseHeave` | 垂向脉冲 | 兼容 `simApplyImpulse(sim, 'heave')`，支持幅值倍率 `scale` | `scale: 1.0`, `duration: 0.12` |
| `impulseRoll` | 侧倾脉冲 | 兼容 `simApplyImpulse(sim, 'roll')`，支持幅值倍率 `scale` | `scale: 1.0`, `duration: 0.12` |
| `impulsePitch` | 俯仰脉冲 | 兼容 `simApplyImpulse(sim, 'pitch')`，支持幅值倍率 `scale` | `scale: 1.0`, `duration: 0.12` |

3D 场景表现：四个轮胎接地面下方增设独立液压作动垫块（`S.shakerPads[0..3]`），其高度实时跟随 `model.roadY[i]`；静止无路面激励（`roadY === 0`）时与台面齐平。

---

## 4. 时域示波器、A/B 基准对比与工况成绩单（`32-oscilloscope.js`）

### 4.1 采样环形缓冲

- 采样率：`100 Hz`（固定步长 `500 Hz` 每 5 步采集 1 点），缓冲容量 `600` 点（`6.0 s` 历史窗口）。
- 每帧采样数据结构 `OscSample`：

```js
{
  t: number,                // s，相对本次激励起点的相对时间或仿真时钟
  heaveMm: number,          // 车体参考点升沉 (mm)
  pitchDeg: number,         // 俯仰角 (°)
  rollDeg: number,          // 侧倾角 (°)
  rhF: number,              // 前轴动态车高 (mm)
  rhR: number,              // 后轴动态车高 (mm)
  loads: [4],               // 四角法向载荷 N [FL, FR, RL, RR]
  roadMm: [4],              // 四角路面激励位移 mm
  travelMm: [4],            // 四角相对压缩行程 mm
  remGapMm: [4],            // 四角限位剩余间隙 mm
  springF: [4],             // 四角弹簧力 N
  damperF: [4],             // 四角阻尼力 N
  arbF: [4],                // 四角防倾杆力 N
  bumpF: [4],               // 四角触底限位力 N
  lifted: boolean,          // 存在任一轮卸载
  bottomed: boolean         // 存在任一轮触及限位块或车高 <= 0
}
```

### 4.2 通道组（`OSC_CHANNELS`）

| 组 ID | 标题 | 曲线列表 | 辅助基准线 |
| --- | --- | --- | --- |
| `'attitude'` | 姿态与车高 | 前动态车高 `RH-F`、后动态车高 `RH-R`、俯仰 `θ`、侧倾 `φ` | 车高触底线 `0 mm` |
| `'loads'` | 四角轮载 | `FL`、`FR`、`RL`、`RR` 法向力（遵循 `view.units`） | 腾空零线 `0` |
| `'forces'` | 弹簧/阻尼/ARB | 前左弹簧 Δ`Fs`、阻尼 `Fd`、防倾杆 `Farb`、限位 `Fbump` | 零力线 `0 N` |
| `'road'` | 路面与行程 | 路面 `u_FL`、`u_RL`、轮跳 `δ_FL`、剩余间隙 `gap_FL` | 限位触发线 `0 mm` |

### 4.3 工况自动成绩单（`ManeuverSummary`）与 A/B 对比

每次激励运行（从触发至结束后额外记录 `0.8 s` 衰减尾段，或当前窗口）自动统计：

| 字段 | 单位 | 定义 |
| --- | --- | --- |
| `cplvN` | N | 接地载荷波动均方根（Contact Patch Load Variation）：$\sqrt{\frac{1}{4N}\sum_{k,i}(N_{i,k} - \bar{N}_i)^2}$ |
| `minGapMm` | mm | 四角剩余限位间隙最小值（`<= 0` 表示触及限位块） |
| `minRideHeightMm` | mm | 动态前后车高最小值 |
| `bottomMs` | ms | 任一角触及限位块或车高 `<= 0` 的累计时长 |
| `liftMs` | ms | 任一角法向载荷 `<= 1 N`（腾空/卸载）的累计时长 |
| `peakHeaveMm` | mm | 相对静态平衡的最大垂向位移幅值 |
| `peakRollDeg` | ° | 相对静态平衡的最大侧倾角幅值 |
| `peakPitchDeg` | ° | 相对静态平衡的最大俯仰角幅值 |
| `settleS` | s | 激励结束后姿态波动收敛至峰值 10% 以内耗时 |

A/B 对比契约：
- 点击「锁定为基准 A」（或调用 `FSApp.pinBaselineA()`）：深拷贝当前采样序列与 `ManeuverSummary` 为 `baselineA`；
- 示波器同屏以半透明虚线绘制 `baselineA`，以实线绘制当前曲线 `B`，鼠标悬停按同一相对时刻 $t$ 读出 `A / B / Δ(B-A)`；
- 成绩单同步显示每项指标的 `Δ(B-A)` 及优劣方向着色（`CPLV`、触底时长、悬空时长越小越优，最小剩余间隙越大越优）。

---

## 5. 新增公开 API 与 DOM/验收兼容承诺

### 5.1 `window.FSApp` 新增接口

| 方法 | 签名 / 返回 | 说明 |
| --- | --- | --- |
| `getRigConfig()` | `→ { spec, setup, condition, input, view }` | 返回五层配置的深拷贝 |
| `setSpec(patch, options)` | `→ snapshot` | 更新部件参数（几何键触发 `rebuild`） |
| `setSetup(patch)` | `→ snapshot` | 更新车房调校（热重算 `retarget`，写入 `setup.v2`） |
| `setCondition(patch)` | `→ snapshot` | 更新运动工况（不重算弹簧自由长 `refLength`） |
| `setInput(patch)` | `→ snapshot` | 更新实时输入（不写入持久化、不递增 `setupRevision`） |
| `setView(patch)` | `→ snapshot` | 更新视图偏好与 `playbackRate`（不触发物理重算与自检失效） |
| `applyChassisPreset(name)` | `→ snapshot` | 切换底盘原型预设（`'modern' \| 'lightweight'`） |
| `runExcitation(kind, params)` | `→ snapshot` | 触发七柱台路面激励或车体脉冲并启动录波 |
| `stopExcitation()` | `→ snapshot` | 立即中止当前路面激励 |
| `getOscilloscopeState()` | `→ { channel, samplesCount, hasBaselineA, summary, baselineA }` | 查询示波器与 A/B 对比状态 |
| `pinBaselineA()` / `clearBaselineA()` | `→ oscState` | 冻结 / 清除 A 基准波形 |
| `setOscChannel(group)` | `→ oscState` | 切换示波器通道组 |
| `getStaticFeatures()` | `→ object` | 返回静态调校特征卡数据（三联平衡比、固有频率、有效阻尼比、静态车高/余量与 `±30 mm` 运动学曲线） |

### 5.2 0.4.1 既有 DOM 与测试契约保护

- 右侧面板底部健康状态栏默认收拢为单行绿灯摘要条（正常时紧凑呈现），点击可展开完整 10 行 `#checkList`（行 ID 保持冻结顺序：`sim, contact, links, steer, arb, friction, rockerResidual, motionRatio, staticTests, dynamicTests`）；一旦出现任一项异常（求解降级/失败、车轮卸载、触底、丢帧、自检失败）自动展开，同时保留 `#checkList .check-item` 在 DOM 中供无头测试与 MutationObserver 审计零节点重建验证。
- `getSnapshot()` 保留全部 `0.4.1` 字段，并新增：`rigConfig`、`roadY`、`roadVelY`、`bumpStopForce`、`bumpStopGapMm`、`remainingGapMm`、`rideHeightDynamicMm`、`excitation`、`staticFeatures`、`osc`。
