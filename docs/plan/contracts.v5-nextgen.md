# 下一代跨语言施工契约 v5（R0-0 冻结）

| 项 | 值 |
| --- | --- |
| 契约 ID | `fs01.contracts.v5-nextgen` |
| 冻结与校准记录 | `v5.0` 2026-11-29（`R0-0` 冻结）；`v5.1` 2026-11-30（`R1.1-0` 标量扫掠与生命周期内存校准）；`v5.2` 2026-12-01（`R2-0` 离线资产预算、拓扑分类与跨阶段门禁归属校准）；`v5.3` 2026-12-01（`R4-0` `PhysicsBackend` 通道扩充、`100 Hz` 无损采样环、`.fs01replay` 确定性 gzip/Transferable、扫掠实态解耦、3D `Canvas2D` 作用域与 R4 定量门禁校准）；`v5.4` 2026-12-02（`R5-0` `tauri-hybrid` 跨引擎扫掠套用容差、原生文件 I/O 与副屏二进制桥契约、PWA 延迟注册/隔离规则、R5-3 受控资产 21+2 重锁细则及 Tauri TTI / 单架构安装包 / WASM 门禁校准）；`v5.5 / v6-ext` 2026-12-07（`M0.2` `v0.9.0` 向后兼容扩展冻结：11 逻辑子系统 `SubsystemId` 注册表、`PiecewiseCurveV1`/`ExcitationProgramV1` 四通道边界激励扩展、`DepartureDiagnosisV1` 与 `flags` bits `6..8` 失控诊断编码、`100 Hz` 遥测记录尾部扩列 `72 → 84 × f64 / 672 B` 及 `GraphicsSettingsV1`）；`v5.6 / v0.10.0-M0` 2026-12-07（`M0` 双状态机解耦与统一过程播控契约冻结：`FS02` 8 字节对齐纯二进制 `EpisodeBundleV1` 容器规范、零分配帧间姿态插值规范 `evaluateEpisodeFrameAtTime`、`hasActiveExcitation` 判定及 Worker 分片求解与双状态机共享类型，保持既有 `144+30` 渲染帧与 `84` 列遥测偏移 100% 不变）；`v5.7 / v0.11.0-M0` 2026-12-09（`M0` Clean Cut 规范协议重塑与三状态机契约冻结：彻底清退 `RigConfigV3`/`FlatStateV08`/`Venue`/`Regime` 输入/`turnRadiusM`/`ExcitationSpec`/`tailDurationS`/`CameraMode`/`portrait`/旧排他 `ReplayState`；确立规范四块物理输入 `PhysicsInputV1` 与第一性原理悬挂机构 `AxleMechanismSpecV1`、`SetupV1` 本体物理参数、严格 L1 数学良定性校验、L3 可行域与一维截面 `FeasibilityReportV1`、`FS02` v2 容器（单源 `TrackGeometrySnapshot` + 内生 `terminationKind`/`settlingTimeS`/`activeExcitationDurationS`）、`FS01RPL6` 去重回放容器、14 命名相机锚点与三态对齐契约、`PlaybackStateV1` + 9 布尔图层 `SceneOverlaysV1` 及 `fs01.worker.v6` 干净 RPC，100% 保持 `144+30` 渲染帧与 `84 × f64` 遥测偏移不变）；`v5.8 / v0.12.4-PR4` 2026-12-11（单宿主双核精简：退役 §6 `SharedArrayBuffer` 三重缓冲、§7 `Transferable` 双缓冲与 §17.7 `fs01.worker.v6` Worker RPC / `PhysicsBackend` / `PhysicsInit` / `TransportInit`）；`v5.9 / v0.13.1` 2026-12-11（清退残余 Worker/SAB 协议死代码：退役 `frame-view.ts`、`frame-io.ts`、`TelemetrySampleRing`、72-word V5 旧遥测布局 `TELEMETRY_SAMPLE_V5_*`、`BackendReady`/`BackendCapabilities`/`BackendKind`/`RevisionToken`/`FrameView`/`TelemetrySampleBatch`/`EpisodeEventSink`/`SweepCancelAck`/`EpisodeSolveComplete`/`EpisodeCancelRequest`、`E_SAB_UNAVAILABLE`/`E_BAD_SEQUENCE` 及对应零调用校验器，100% 保持 `144+30` 渲染帧、`84 × f64` 遥测、`FS02` v2、`FS01RPL6` 与 `PhysicsInputV1` 全部冻结锁不变）；`v5.10 / v0.14.0` 2026-12-13（架构理顺、马尔可夫同源配平、局部旋量试车手闭环与无损 v3 扫掠/自描述 Parquet 契约冻结：`100 Hz` 遥测记录尾部扩列 `84 → 87 × f64 / 696 B`（新增 `driver_steer_correction_deg` / `driver_pedal_correction` / `driver_passive_lateral_drift_m`）；冻结 `DriverRegulatorModeV1` / `DriverRegulatorParamsV1` / `DriverSpecV1` 与 `PhysicsInputV1.driver?`；同步 `FS02` 遥测步长至 `87` 并冻结 `SolvedEpisodeSnapshot`、`EpisodeTrackMetaV2`/`EpisodeTrackDataV2`/`EpisodeBundleMetaV2`/`EpisodeBundleV2`/`EpisodeSolveRequest` 演进字段及 `ManeuverSummaryV1` / `SweepCellEvent` / `SweepMetric` / `SweepResult`；新增 §18 硬件构型可行域 `evaluate_plant_feasibility`、单源 Rust 激励预映射 `evaluate_excitation_preview` / `ExcitationPreviewResult`、12 项瘦身 WASM 导出面、无损 `SWEEP_FINAL_FRAME_VERSION = 3`（`0x01`/`0x02`）+ `SweepCellOutcome`（`0..7`）及自描述 Parquet 元数据 `fs01.sweep_manifest.v1`）；`v5.11 / v0.14.1` 2026-12-14（深度审查整改与协议 `3.0` 清晰升版闭环：双端原子升版 `EPISODE_BUNDLE_VERSION = 3`、`FS01_REPLAY_FORMAT_MAJOR = 3`、`FS01_REPLAY_FORMAT_MINOR = 0`、`FS01_REPLAY_CONTRACT_ID = 'fs01.contracts.v0.14'`，Rust 新增 `EpisodeError::protocol_version` 与 TS 对齐在头部校验第一时间以 `E_PROTOCOL_VERSION` 拒收旧版 `2.0 / 84-stride` 回放与 `FS02` v2 容器；无条件校验全样本轨迹时基与 `packSolvedTrackToReplayContainer` 重打包头一致性、导出共享 `isValidSweepCellStatusOutcome`、`assertTrackGeometrySnapshotFields` 补齐 `driver` 校验、`normalizeDriverSpec` / `encode_driver` 规范化非 `custom` 试车手参数，保持 `PROTOCOL_VERSION = 6`、`144+30` 渲染帧与 `87 × f64` 遥测偏移 100% 不变）；`v5.12 / v0.15.0` 2026-12-15（呈现生命周期状态机、后处理异步预热与零定时器四分支因果亮窗：落地纯领域零定时器六态 `presentation-machine`（含同帧揭幕 `unveiling` 事务与 `dormant` 故障记忆）、`@fs01/renderer` 双遍异步预编译与 SMAA 贴图预解码 `precompileAsync` / 同步热刷 `renderPreparedFrameSync` / 无 `rAF` 依赖跨后端 `waitForGpuFrameFence` / 去重 `onContextLifecycle`、`ui/hooks/paint-commit.ts` 零定时器绘制提交屏障、`fs01-gpu-context-ready` / `fs01-first-frame-fence` / `fs01-boot-failed` 桌面因果里程碑（复用 `fs01_report_milestone`，维持 **15 项**生产 `APP_COMMANDS` 与 12 项精简 WASM 导出不变）及 Tauri `lib.rs` 四分支零定时器因果亮窗；100% 保持 `PROTOCOL_VERSION = 6`、`FS02` v3、`FS01RPL6 3.0`、`144+30` 渲染帧与 `87 × f64` 遥测偏移及全部物理真值零触碰） |
| 物理与迁移基线 | `v0.8.0`，提交 `3ef35ad` |
| 目标 | `v0.8.0` 架构重构收口（不升 `v1.0.0`）：Rust/WASM + TypeScript + Web/PWA + Tauri v2 |
| 上位文件 | `rust-webgpu-refactor-plan.md`、`DESIGN.md` §20–21、`contracts.v1.md` 至 `contracts.v4.md` |
| 本契约效力 | 五层配置、版本迁移、实时帧内存、Worker/后端协议、快照/回放、扫掠、离线资产和性能门禁的唯一跨语言来源 |
| 冻结范围 | 本文中的 MUST/MUST NOT/SHALL 均为强制要求；实现前不得改名、改单位、改序号或复用保留位 |

## 0. 继承、边界与规范用语

1. `contracts.v1` 至 `contracts.v4` 已冻结的坐标、力矩桶、轮胎、驱动、气动、配平和物理零退化规则继续有效。本契约不重写物理公式，不允许借重构改变运算顺序、接触分支或弹簧参考角语义。
2. `v0.8.0` 的 `src/js/*` 与 `tools/*` 在 `R5-3` 归档前是黄金真值源；`R5-3` 归档旧单页构建链后，已通过 `SHA256SUMS` 锁定的 `crates/fs01-parity-cli/golden/v0.8.0/` 成为永久跨语言黄金真值基线。实现差异先由 `fs01-parity-cli` 定位，不得以“Rust 更自然”为理由接受数值分叉。
3. 实时渲染路径禁止 JSON、`serde_wasm_bindgen` 大对象和逐帧结构化克隆。JSON 仅用于非实时的设置导入、诊断和 manifest；回放使用第 9.4 节规定的版本化格式。
4. 物理、视图和传输分离。`view` 永不反向写物理状态；新增制动盘温度只是回放可复原的展示状态，不进入当前 `v0.8.0` 架构重构版的制动力矩、轮胎摩擦或配平方程。
5. 所有数组角点顺序固定为 `[FL, FR, RL, RR]`；车轴数组固定为 `[front, rear]`。向量未特别说明时为 `[x,y,z]`，长度单位见各表，禁止依赖宿主语言默认顺序。
6. 坐标沿用 `v0.8.0`：路面系 `+X` 向车头、`+Y` 向上、`+Z` 向右；车体系到路面系的旋转为 \(R=R_y(\psi)R_z(\theta)R_x(\phi)\)。正俯仰抬车头，正侧倾压低右侧，正横摆使车头向左。
7. 所有跨语言 JSON 字段使用 lower camel case。Rust 内部使用 snake case，并由 serde 显式映射；特别地 `showCG` 不得自动变成 `showCg`。
8. 本文区分三个容量：核心实时帧 **144 f64 / 1152 B**，扩展遥测帧 **30 f64 / 240 B**，完整回放快照包含全部可变积分状态。三者不得互相冒充。

## 1. 通用标量、枚举和 Rust/TS 映射

| 语义 | Rust | TypeScript | 规则 |
| --- | --- | --- | --- |
| 连续物理量 | `f64` | `number` | IEEE-754 binary64；禁止用 `f32` 进入物理或快照 |
| 离散状态 | 有显式 serde 名的 Rust enum | 字符串字面量联合 | 配置/快照用字符串；核心帧中的轮胎状态用第 4.3 节整数 |
| 布尔 | `bool` | `boolean` | 只接受真正布尔值，不以 0/1 或字符串代替 |
| 序号/revision | 内部 `u64` | 安全整数 `number` | 范围为 `[0, 2^53-1]`；写入 f64 前检查，禁止精度 wrap |
| 可空对象 | `Option<T>` | `T \| null` | 只有 `input.excitation`、配平失败的可选字段等明确声明处可为 null |
| 定长角点数组 | `[f64;4]` / `[T;4]` | 运行时定长 `number[]` / `T[]` | TS 构造和反序列化必须检查长度恰为 4 |

规范枚举如下。Rust 使用显式 `#[serde(rename = "...")]`，不得依赖 case 转换猜测缩写：

```ts
export type ChassisPreset = 'modern' | 'lightweight' | 'custom';
export type TireCompound = 'C1' | 'C3' | 'C5' | 'Inter';
export type Venue = 'rig' | 'provingGround';
export type Regime = 'static' | 'cruise' | 'corner';
export type CameraMode = 'preset' | 'followOrbit' | 'chase';
export type LoadUnit = 'N' | 'kg';
export type PlaybackRate = 0.05 | 0.1 | 0.25 | 0.5 | 1 | 2;
export type RenderBackend = 'auto' | 'webgpu' | 'webgl2';
export type QualityPreset = 'ultra' | 'balanced' | 'performance';
export type ContactBranch = 'HOLD' | 'SLIP' | 'TIRE_DYNAMIC';
export type TireStatus = 'GRIP' | 'LIFT' | 'LOCK' | 'SPIN' | 'SLIDE';
```

五层根类型在两端一一对应：

```rust
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RigConfigV3 {
    pub spec: SpecV3,
    pub setup: SetupV3,
    pub condition: ConditionV3,
    pub input: InputV3,
    pub view: ViewV3,
}
```

```ts
export interface RigConfigV3 {
  spec: SpecV3;
  setup: SetupV3;
  condition: ConditionV3;
  input: InputV3;
  view: ViewV3;
}
```

下列各表中的 `number / f64`、`boolean / bool` 和枚举映射均为字段定义的组成部分。Rust 字段名是表中 lower camel case 的 snake case 形式，例如 `wheelRateF -> wheel_rate_f`、`aeroRefClA -> aero_ref_cl_a`、`showCG -> show_cg + serde rename`。serde 结构必须使用 `#[serde(rename_all = "camelCase")]`，并为 `aeroRefClA`、`aeroRefCdA`、`showCG` 单列精确 rename 测试。

## 2. 五层参数 Schema

### 2.1 `spec`：部件参数

所有字段持久化于 setup 存档。表中默认值为 `modern` 且 `fuelMass=0` 的当前 `v0.8.0` 默认，不回退到 v2 文档中的旧 `3.55 m` 几何。

| TS 字段 / Rust 映射 | TS / Rust 类型 | 单位 | 默认 | 合法范围/清洗 |
| --- | --- | --- | --- | --- |
| `chassisPreset` | `ChassisPreset` / enum | — | `modern` | 三枚举；载入预设后允许显式字段覆盖，最终重新探测 |
| `wheelbase` | number / f64 | m | 3.40 | [3.20, 3.90]，有限值 clamp |
| `trackFront` | number / f64 | m | 1.60 | [1.45, 1.75] |
| `trackRear` | number / f64 | m | 1.51 | [1.40, 1.72] |
| `wheelRadius` | number / f64 | m | 0.355 | [0.31, 0.39] |
| `tireWidthF` | number / f64 | m | 0.280 | [0.24, 0.50] |
| `tireWidthR` | number / f64 | m | 0.375 | [0.24, 0.50] |
| `dryMass` | number / f64 | kg | 798 | [580, 1000] |
| `inertiaScale` | number / f64 | 无量纲 | 1.00 | [0.80, 1.20] |
| `maxDriveTorque` | number / f64 | N·m，后轴总峰值 | 4200 | [2000, 6000] |
| `maxBrakeTorque` | number / f64 | N·m，四轮总峰值 | 14000 | [8000, 22000] |
| `aeroRefClA` | number / f64 | m² | 3.60 | [1.0, 6.0] |
| `aeroRefCdA` | number / f64 | m² | 1.10 | [0.4, 2.0] |

`lightweight` 的完整预设为：`3.30, 1.54, 1.50, 0.33, 0.285, 0.385, 660, 0.90, 3600, 12000, 3.00, 0.95`，字段顺序与上表第 2–13 行一致。`custom` 只是探测结果，不是可套用的硬件预设。预设探测容差沿用 `v0.8.0`：几何/轮宽 `1e-4`、干重 `0.5 kg`、惯量系数 `1e-3`、扭矩 `1 N·m`、气动面积 `1e-3 m²`；全部字段相符才返回对应预设，否则为 `custom`。

### 2.2 `setup`：调校设置

| TS 字段 / Rust 映射 | TS / Rust 类型 | 单位 | 默认 | 合法范围/清洗 |
| --- | --- | --- | --- | --- |
| `fuelMass` | number / f64 | kg | 0 | [0, 110] |
| `frontWeightPct` | number / f64 | % | 45.5 | [40, 55] |
| `cgHeight` | number / f64 | m | 0.30 | [0.15, 0.60] |
| `cgLateral` | number / f64 | m | 0.00 | [-0.12, 0.12] |
| `wheelRateF` | number / f64 | N/mm | 140 | [50, 320] |
| `wheelRateR` | number / f64 | N/mm | 160 | [50, 320] |
| `dampingF` | number / f64 | 阻尼比 ζ | 0.35 | [0.05, 1.20] |
| `dampingR` | number / f64 | 阻尼比 ζ | 0.38 | [0.05, 1.20] |
| `arbFront` | number / f64 | % | 60 | [0, 100] |
| `arbRear` | number / f64 | % | 60 | [0, 100] |
| `rideHeightF` | number / f64 | mm | 30 | [15, 60] |
| `rideHeightR` | number / f64 | mm | 45 | [20, 80] |
| `bumpStopGapF` | number / f64 | mm | 50 | [15, 55] |
| `bumpStopGapR` | number / f64 | mm | 55 | [15, 55] |
| `tireCompound` | `TireCompound` / enum | — | `C3` | `C1/C3/C5/Inter` |
| `brakeBias` | number / f64 | 前轴 % | 56 | [48, 68] |
| `aeroLevel` | number / f64 | % | 65 | [0, 100] |
| `aeroBalance` | number / f64 | 前轴 % | 44.0 | [38, 52] |

总质量只派生为 `mass = dryMass + fuelMass`，不在五层结构另存第三个真相源。旧扁平 `mass` 的迁移规则见 §2.7。

### 2.3 `condition`：运动工况

| TS 字段 / Rust 映射 | TS / Rust 类型 | 单位 | 默认 | 合法范围/清洗 |
| --- | --- | --- | --- | --- |
| `venue` | `Venue` / enum | — | `rig` | `rig/provingGround` |
| `regime` | `Regime` / enum | — | `static` | `static/cruise/corner` |
| `slope` | number / f64 | ° | 0 | [-10, 10] |
| `bank` | number / f64 | ° | 0 | [-10, 10] |
| `surfaceGrip` | number / f64 | 附着倍率 | 1.75 | [0.20, 2.20] |
| `speedKph` | number / f64 | km/h | 0 | [0, 330] |
| `targetLatG` | number / f64 | G | 0 | [-5.5, 5.5] |
| `turnRadiusM` | number / f64 | m | 0 | [0, 2000] |
| `speedHold` | boolean / bool | — | false | 仅通过真实后轮驱动力闭环 |

`condition` 只改变场地和 \(t=0\) 配平，不重算 `spec/setup` 决定的扭杆参考角。旧扁平 `friction` 与 `surfaceGrip` 同时出现时，以 `surfaceGrip` 为准。

### 2.4 `input`：输入激励

整个命名空间禁止自动持久化到 localStorage，不递增 setup/geometry revision，不使物理自检缓存失效；为复现实验而写入 replay/sweep 的显式 input 快照按 §8.4 纳入 experimentConfigHash。

| TS 字段 / Rust 映射 | TS / Rust 类型 | 单位 | 默认 | 合法范围/清洗 |
| --- | --- | --- | --- | --- |
| `steerDeg` | number / f64 | ° | 0 | [-18,18] |
| `steerHold` | boolean / bool | — | true | 松手是否保持 |
| `throttle` | number / f64 | 无量纲 | 0 | [0,1] |
| `brake` | number / f64 | 无量纲 | 0 | [0,1] |
| `excitationLoop` | boolean / bool | — | false | 后续创建的循环偏好；也可切换活动激励 |
| `excitation` | `ExcitationSpec \| null` / `Option<ExcitationSpec>` | — | null | 规范化输出；未知kind拒绝 |
| `program` | `ExcitationProgramV1 \| null` / `Option<ExcitationProgramV1>` | — | null | 可选 `v0.9.0`（v6 扩展）多通道边界激励程序（§15.2）；省略或 `null` 时 100% 等价 `v0.8.0` |

旧扁平 `steer` 是 `steerDeg` 别名；两者同时出现时以 `steerDeg` 为准。公开 patch 和规范化运行态分别使用以下类型：

```ts
export type ExcitationKind =
  | 'kerbStrike'|'kerbSawtooth'|'heaveSweep'|'rollWarp'
  | 'impulseHeave'|'impulseRoll'|'impulsePitch'
  | 'launch'|'heavyBrake'|'trailBrake'|'stepSteer'
  | 'chicaneFlick'|'exitPower'|'aeroHeavyBrake'
  | 'aeroHighSpeedKerb'|'aeroSlowSteer'|'aeroFastSteer';

export interface ExcitationParamsInput {
  amplitudeMm:number;     // [0,45]
  speedKph:number;        // [0,340]，激励波形等效速度
  side:'left'|'right';
  pulseLengthM:number;    // [0.6,8.0]
  freqHz:number;          // [1,20]
  cycles:number;          // 四舍五入整数，[1,16]
  fStartHz:number;        // [0.5,15]
  fEndHz:number;          // [0.5,15]
  sweepDuration:number;   // [0.2,duration]
  scale:number;           // [0.2,2.5]
  steerDeg:number;        // [-18,18]
  throttlePeak:number;    // [0,1]
  brakePeak:number;       // [0,1]
  speedHold:boolean;
}
export interface ExcitationParams extends ExcitationParamsInput {
  readonly impulseKind:'heave'|'roll'|'pitch'|null; // 仅规范化输出
}
export interface ExcitationSpecInput {
  kind:ExcitationKind;
  startTime:number|null;  // null=在effectiveStep对应的当前仿真时刻启动
  duration:number|null;   // null=preset默认；非null清洗到>=0.05
  loop:boolean|null;      // null=未显式指定，使用excitationLoop
  loopMode:'continuous'|'reset'|null; // null=preset默认
  cycleCount:number|null; // null=1；否则有限整数四舍五入且>=1
  params:Partial<ExcitationParamsInput>; // 缺省字段从kind preset补齐
}
export interface ExcitationSpec {
  kind:ExcitationKind;
  startTime:number;
  duration:number;
  loop:boolean;
  loopMode:'continuous'|'reset';
  cycleCount:number;
  params:ExcitationParams;
}
export interface InputPatch {
  steerDeg?:number;
  steerHold?:boolean;
  throttle?:number;
  brake?:number;
  excitationLoop?:boolean;
  excitation?:ExcitationSpecInput|null;
  program?:ExcitationProgramV1|null;
}
```

`impulseKind` 只由 kind 派生：`impulseHeave→heave`、`impulseRoll→roll`、`impulsePitch→pitch`，其余 kind 一律 null。它不属于 `ExcitationParamsInput`；反序列化公开 patch 时只要出现该键就返回 `E_BAD_CONFIG`，即使值恰好相同也不得作为外部输入接受。因此 `impulseHeave + roll` 不可能进入内核。回放中的规范化 `ExcitationParams` 必须带派生值，导入时逐 kind 重新计算并严格比较。

**循环开关与原子 patch 规则：**

1. 创建/替换激励时，若 `ExcitationSpecInput.loop` 是 boolean，则它只决定本次活动激励的 `excitation.loop`；为 null 时才使用同一 patch 的 `excitationLoop`，若 patch 未给则使用当前全局偏好。这与 v0.8 的 `params.loop` 优先语义一致。
2. 显式单次 `loop` 不改写全局 `excitationLoop` 偏好。同一 patch 同时给出二者且值不同不是错误：全局字段成为后续默认，本次活动激励采用显式 loop；InputAck 同时返回规范化 input 和 `effectiveLoop`，调用方无需猜测。
3. patch 不含 `excitation` 但含 `excitationLoop` 时，先更新全局偏好，再把活动 `sim.excitation.loop` 同步为该值。若关闭时 `sim.time>=startTime+duration`，在同一边界停止活动激励并清除 impulse；否则保留运行态，仅改变 loop。
4. patch 含 `excitation:null` 时停止并清除活动激励和 impulse；可同时更新全局偏好供下次使用。patch 含非 null excitation 时先完整校验并构造新运行态，再原子替换旧激励，禁止先清空旧态后因参数错误留下半状态。
5. 所有字段先在消息边界验证，再在同一个子步边界提交；任一字段非法则整个 input patch 不生效。不得由 Rust/TS 各自选择不同优先级。

具体 kind 只消费相关 params，但规范化后保存完整 `ExcitationParams`。默认表以 `v0.8.0 src/js/02-excitation.js` 为准，其中 `heavyBrake.duration=4.5 s`（不是 v3 文档旧值4.0 s），`aeroHighSpeedKerb` 为 `22 mm/290 km/h/1.8 s`，三类脉冲均为 `0.12 s`。迁移和 golden vector 必须覆盖全部17种kind。

### 2.5 `view`：观察偏好

全部字段只写 view 存档，不进入物理签名，不触发配平、自检或网格冷重建。新增字段只服务于下一代渲染器；旧 v0.8 读取不到它们并不构成物理迁移损失。

| TS 字段 / Rust 映射 | TS / Rust 类型 | 默认 | 范围/说明 |
| --- | --- | --- | --- |
| `units` | `LoadUnit` / enum | `N` | `N/kg` |
| `xray` | boolean / bool | false | 剖视 |
| `showLoads` | boolean / bool | true | 法向载荷 |
| `showTireForces` | boolean / bool | true | 轮胎切向力 |
| `showAeroCoP` | boolean / bool | true | CoP 与下压力矢量 |
| `showCG` | boolean / bool | true | 质心覆盖层；serde 名必须精确 |
| `showLabels` | boolean / bool | false | 标注 |
| `showParts` | boolean / bool | true | 内部机构 |
| `showTires` | boolean / bool | true | 轮胎显隐 |
| `cameraMode` | `CameraMode` / enum | `preset` | 三枚举 |
| `playbackRate` | `PlaybackRate` / f64 输入、enum 输出 | 1 | 最近档位；并列取较小档 |
| `renderBackend` | `RenderBackend` / enum | `auto` | v5 新增；`auto` 优先 WebGPU，可回退 WebGL2 |
| `qualityPreset` | `QualityPreset` / enum | `balanced` | v5 新增；`v0.12` 校准为 4 档内置画质（`performance` / `balanced` / `high` / `extreme`，另支持 `custom`） |
| `showBrakeGlow` | boolean / bool | true | v5 新增，关闭时不得创建对应 GPU pass |
| `showSparks` | boolean / bool | true | v5 新增 |
| `showTireMarks` | boolean / bool | true | v5 新增胎印与胎烟 |
| `showAeroFlow` | boolean / bool | true | v5 新增气流丝带 |

播放倍率只缩放墙钟输入，固定物理步长不随之变化。渲染质量和特效开关不得改变 `frame_seq`、物理时间或扫掠结果。

### 2.6 清洗、提交和 revision

1. **缺失/非法字段**：完整载入以 `RIG_DEFAULTS` 为 base；局部 patch 以当前值为 base。缺失、非有限数、类型不符和未知枚举保留 base，并返回清洗 warning；有限数值越界 clamp。不得因单个坏字段把整份配置恢复默认。
2. **v3 严格数值**：公开 v3 API 和 v3 存档只接受 JSON number。数字字符串、布尔和 null 不再隐式转数值。仅为 v1/v2 迁移保留 `v0.8.0 Number(...)` 后取有限值的兼容步骤。
3. **布尔**：仅真正 boolean 被接受。未知对象键忽略并记录路径，不合并原型键；`__proto__`、`constructor`、`prototype` 必须拒绝。
4. **预设顺序**：先应用有效 `chassisPreset`，再应用显式 spec 字段，最后探测 `modern/lightweight/custom`。这与输入对象键顺序无关。
5. **原子提交**：一次 configure 命令可包含 spec/setup/condition，多层先各自清洗，再作为一个新配置提交。Worker 不得发布半旧半新的帧。
6. **geometry revision**：仅 `wheelbase/trackFront/trackRear/wheelRadius/tireWidthF/tireWidthR` 的规范化值变化时递增。相同六维再次应用不递增。
7. **setup revision**：任何规范化后的 spec/setup/condition 变化时递增，等价于 `v0.8.0` 的物理/自检签名代际；名称虽为 setup，但明确包含 condition。input/view 不递增。
8. **提交效果**：几何变化更新 GPU uniform 和硬点代际，禁止 CPU 网格重建；spec/setup 变化重算静态参考并使相关自检失效；condition 变化只重算场地和配平；所有物理变化使不兼容的 A/B 示波序列和回放会话关闭。
9. **序号边界**：revision 和 `frame_seq` 到达 `2^53-1` 前必须开启新 session；禁止环绕到 0 后继续复用旧缓冲。

### 2.7 v0.8.0 / v1 / v2 到 v3 的无损迁移

v5 使用 `STORAGE_SCHEMA_VERSION=3`。旧键在全部新键写入并重新读取校验成功前不得删除或覆盖。wire format 必须忠实于 v0.8.0，尤其 condition/view 的 v2 值不是带版本 envelope：

| 层 | v0.8.0 来源和精确形状 | v5 目标 |
| --- | --- | --- |
| spec+setup | `fs01.rig.setup.v2` → `{schemaVersion,appVersion,spec,setup}` | `fs01.rig.setup.v3` → `{schemaVersion:3,appVersion,spec,setup}` |
| condition | `fs01.rig.condition.v2` → **直接扁平 Condition 对象** | `fs01.rig.condition.v3` → `{schemaVersion:3,condition}` |
| view | `fs01.rig.view.v2` → **直接扁平 View 对象** | `fs01.rig.view.v3` → `{schemaVersion:3,view}` |
| 更旧扁平 | `fs01.dynamic.setup.v1` → 扁平 state | 先映射五层，再写上述v3 |

**每个持久化键独立选择版本，禁止“发现任一v3就全局忽略v2”：**

1. setup 组：存在有效 `setup.v3` 时只使用它；否则回退 `setup.v2`。condition 组、view 组分别执行同样规则。于是 `setup.v3 + condition.v2 + view.v3`、`setup.v2 + condition.v3 + view.v2` 等部分写入后的混合版本都必须正常恢复。
2. 某组 v3 存在但 JSON 损坏、envelope/schemaVersion错误、对应层缺失或清洗后校验失败时，该组产生 `E_MIGRATION`。可为只读恢复继续尝试该组有效 v2，但不得把损坏 v3 描述成有效迁移成功，也不得自动覆盖损坏 v3 或旧 v2；只有用户显式确认修复/重置后才能重写。
3. 只有全部六个 v2/v3 分层键都不存在时，才整体回退 `fs01.dynamic.setup.v1`。只要存在任一分层键，缺失组使用其v2或默认值，不再把旧扁平 state 混入较新的分层状态。
4. 迁移写入可以逐键完成，不声称 localStorage 多键事务。每写一个新键立即重新读取并校验；中途失败会留下可恢复的混合版本，下次启动按第1条继续。旧 v2/v1 键始终保留，v3 已有效的组不重复从v2覆盖。
5. `schemaVersion<2` 且旧 `modern` 几何匹配 `3.55/1.62/1.58/0.36`，轮宽若存在则为 `0.305/0.405` 时，只把六项升级为 `3.40/1.60/1.51/0.355/0.280/0.375`。嵌套 spec 要求 `chassisPreset='modern'`；旧扁平允许缺省preset，但若存在且非modern则不得匹配。lightweight/custom 和已经 `schemaVersion>=2` 的值一律不改。
6. v1 扁平字段按v2契约映射：`friction→condition.surfaceGrip`，`mass` 进入质量拆分，其他字段进入对应层。v2 setup 从 envelope 取 spec/setup；v2 condition/view 直接把根对象当对应层。新增v5 view字段填默认值。
7. 只有旧 `mass` 被显式给出、且没有显式 `dryMass/fuelMass` 时，目标质量先clamp到[580,1110]。保持旧fuel求dry；dry低于580或高于1000时钳到边界，再反算并clamp fuel到[0,110]。否则dry/fuel各自清洗，质量取两者之和。局部patch同时给dry/fuel/mass时，mass是派生值，不覆盖前两者。
8. 所有 `steer/steerDeg/steerHold/throttle/brake/excitationLoop/excitation` 在自动存档载入后删除，input回默认值。它们不得写入localStorage v3；回放或扫掠为复现实验而显式记录的初始input不属于自动持久化，按§8.4、§9和§10处理。
9. 新写入执行“读旧—逐组迁移—清洗—再序列化—逐键重新读取校验”。校验失败保留全部旧键并报告`E_MIGRATION`；禁止静默默认覆盖。localStorage不可用时允许内存模式运行并给出非致命warning。
10. 自动测试必须独立覆盖：三个v2键的真实形状；每个键单独v3优先；六种以上混合版本组合；v3 setup损坏但v2 condition/view可用；v3 condition/view损坏；部分写入恢复；v1整体回退；损坏JSON、非法枚举、旧modern、自定义几何、质量上下限和迁移幂等。

迁移前后运行v0.8兼容投影，除明确的modern几何升级、input清除和新增view默认值外，所有共有物理字段必须相同。只向后迁移，不承诺v0.8读取v3；用户显式导出旧格式时可丢失新view偏好，但物理字段不得改变。

## 3. 实时帧的共同规则与 174 项冲突裁决

主册 §3.1 的显式清单展开后不是 144，而是：

| 区块 | 主册数量 |
| --- | ---: |
| Header | 5 |
| 刚体与运动 | 26 |
| 四角机构与弹性件 | 100 |
| ARB、轮胎、制动热态与气动 | 43 |
| **实际总计** | **174** |

因此不能把原清单直接声明为 144。冻结方案为 **144 项核心 + 30 项扩展**，原清单每一项恰好出现一次，不删除、不合并浮点数组、不以“保留区”掩盖差额：

- `FrameTransportBuffer` 严格为 `#[repr(C)]` 的 144 个 f64，1152 B，对齐 8 B，无尾部 padding。
- `FrameExtensionBuffer` 严格为 30 个 f64，240 B，对齐 8 B。它保存不适合最高频渲染读取的质心/投影/欧拉角、诊断残差、路高、轮胎滑移和 CoP/翼片遥测。
- 每次发布都成对写入同一物理子步的核心和扩展；核心的 `frame_seq` 是这对缓冲的唯一配对键。示波器仍在 100 Hz 采样，扩展并非可选数据源。
- 合计仍是 174 f64 / 1392 B。1152 B 限制只对应核心，不得宣称整个配对帧只有 1152 B。
- 核心没有保留 f64 槽，扩展也没有保留 f64 槽；只有 `solver_flags` 的高位有写零保留位；SAB 的 8 个控制字均有冻结定义。

### 3.1 Rust 与 TS 视图

```rust
#[repr(C)]
pub struct FrameTransportBuffer { pub words: [f64; 144] }
#[repr(C)]
pub struct FrameExtensionBuffer { pub words: [f64; 30] }

const _: () = assert!(core::mem::size_of::<FrameTransportBuffer>() == 1152);
const _: () = assert!(core::mem::align_of::<FrameTransportBuffer>() == 8);
const _: () = assert!(core::mem::size_of::<FrameExtensionBuffer>() == 240);
```

实现可用具名字段替代单一 `words`，但必须保持下表顺序，并用 `core::mem::offset_of!` 对每个非数组首元素和每个数组步长做编译期/单元测试。TS 只由一份生成的 offset 常量表创建视图，禁止在业务文件手抄数字：

```ts
const core = new Float64Array(buffer, coreByteOffset, 144);
const extension = new Float64Array(buffer, extensionByteOffset, 30);
// byteOffset 必须 8 字节对齐，byteLength 必须分别至少为 1152 和 240。
```

普通 WASM 的 `WebAssembly.Memory.buffer` 不能直接 detach/transfer，也不能把任意 SharedArrayBuffer 当作非共享 WASM 线性内存。基线实现因此允许 **Worker 内一次 1152 B + 240 B 拷贝**：Rust 先写自身线性内存中的 repr(C) 结构，再用预创建的 `Float64Array.set` 写入传输槽。主线程 SAB 读取仍为零拷贝，Transferable 仍为零新 backing store 分配。禁止承诺不存在的“普通 WASM buffer 直接移交”。

所有可能分配 WASM 线性内存的导出调用都由同一个 wrapper 包围，包括 `configure/trim/snapshot/replayOpen/replaySeek/scratch创建/CBOR编码/文件导入/sweepStart/sweepResult`，不能只检查 init。调用前保存 `before=wasm.memory.buffer`，调用返回或抛错后立即比较 identity；若不同，先重建**全部** WASM 内部 TypedArray/DataView（核心、扩展、scratch、快照、扫掠和编码 staging），再读取返回值或继续发布。旧 memory buffer 上的视图一律失效。传输 SAB/ArrayBuffer 在 WASM 外部，不受 grow 影响，其已有外部视图保持有效，但在内部视图刷新前不得向其中发布新帧。

固定步进、热渲染发布和每格积分的稳态热循环仍禁止 `memory.grow`，所需状态必须预分配；热循环检测到 identity 变化属于 `E_INTERNAL` 并停止该 session。非实时导出调用允许 grow，但必须按上段恢复，不能假设只有初始化会增长。

## 4. 核心 FrameTransportBuffer：144 字段精确偏移

byte offset 均相对本核心 buffer 的第 0 字节，含首尾字节。数组按角点优先、再分量排列，例如 `wheel_pos[i][axis]` 的 index 为 `22 + 3*i + axis`；`wheel_quat[i][component]` 为 `34 + 4*i + component`。其他 `[4]` 数组均为 `start+i`。

| 字段 | f64 index | byte offset | n | 类型 | 单位/编码 |
| --- | --- | --- | ---: | --- | --- |
| `frame_seq` | 0 | 0..7 | 1 | u64→f64 | 序号 |
| `sim_time` | 1 | 8..15 | 1 | f64 | s |
| `geometry_revision` | 2 | 16..23 | 1 | u64→f64 | revision |
| `setup_revision` | 3 | 24..31 | 1 | u64→f64 | revision |
| `solver_flags` | 4 | 32..39 | 1 | u64位掩码→f64 | bits |
| `body_pos[3]` | 5..7 | 40..63 | 3 | f64[3] | m |
| `body_quat[4]` | 8..11 | 64..95 | 4 | f64[4] | w,x,y,z |
| `vel_road[3]` | 12..14 | 96..119 | 3 | f64[3] | m/s |
| `omega_body[3]` | 15..17 | 120..143 | 3 | f64[3] | rad/s |
| `accel_g[2]` | 18..19 | 144..159 | 2 | f64[2] | G |
| `ride_height_mm[2]` | 20..21 | 160..175 | 2 | f64[2] | mm |
| `wheel_pos[4][3]` | 22..33 | 176..271 | 12 | f64[12] | m |
| `wheel_quat[4][4]` | 34..49 | 272..399 | 16 | f64[16] | w,x,y,z |
| `wheel_angle[4]` | 50..53 | 400..431 | 4 | f64[4] | rad |
| `wheel_omega[4]` | 54..57 | 432..463 | 4 | f64[4] | rad/s |
| `contact_road[4][3]` | 58..69 | 464..559 | 12 | f64[12] | m |
| `rocker_angle[4]` | 70..73 | 560..591 | 4 | f64[4] | rad |
| `torsion_twist_deg[4]` | 74..77 | 592..623 | 4 | f64[4] | deg |
| `torsion_torque_nm[4]` | 78..81 | 624..655 | 4 | f64[4] | N·m |
| `damper_len_m[4]` | 82..85 | 656..687 | 4 | f64[4] | m |
| `motion_ratio[4]` | 86..89 | 688..719 | 4 | f64[4] | 1，不可用时 quiet NaN |
| `spring_f[4]` | 90..93 | 720..751 | 4 | f64[4] | N |
| `damp_f[4]` | 94..97 | 752..783 | 4 | f64[4] | N |
| `bump_f[4]` | 98..101 | 784..815 | 4 | f64[4] | N |
| `arb_f[4]` | 102..105 | 816..847 | 4 | f64[4] | N |
| `normal_load[4]` | 106..109 | 848..879 | 4 | f64[4] | N |
| `rem_gap_mm[4]` | 110..113 | 880..911 | 4 | f64[4] | mm |
| `arb_twist_deg[2]` | 114..115 | 912..927 | 2 | f64[2] | deg |
| `arb_torque_nm[2]` | 116..117 | 928..943 | 2 | f64[2] | N·m |
| `tire_fx[4]` | 118..121 | 944..975 | 4 | f64[4] | N |
| `tire_fy[4]` | 122..125 | 976..1007 | 4 | f64[4] | N |
| `tire_fmax[4]` | 126..129 | 1008..1039 | 4 | f64[4] | N |
| `tire_usage[4]` | 130..133 | 1040..1071 | 4 | f64[4] | 1 |
| `tire_status_code[4]` | 134..137 | 1072..1103 | 4 | enum→f64[4] | code |
| `brake_disc_temp_c[4]` | 138..141 | 1104..1135 | 4 | f64[4] | °C |
| `aero_downforce_n` | 142 | 1136..1143 | 1 | f64 | N |
| `aero_drag_n` | 143 | 1144..1151 | 1 | f64 | N |

**核算：末字段从 1144 开始，占 8 B，结束于 1151；总计 144×8=1152 B。**

### 4.1 刚体与角点语义

1. `body_pos` 是车身设计参考点，不是质心；`vel_road` 是质心路面系速度。质心在扩展帧，禁止恢复早期“state 位置既当质心又当参考点”的双义性。
2. `body_quat` 与 `wheel_quat` 均为 **[w,x,y,z]**，从各自局部系旋转到路面系，且已归一化。轮子局部到路面的关系为 `q_wheel_road = q_body * q_wheel_body`。Three.js 的 `Quaternion` 参数为 (x,y,z,w)，适配层必须显式换序。
3. `omega_body=[ωx,ωy,ωz]` 为车体系 rad/s。`euler_deg` 在扩展中按 **[roll,pitch,yaw]**，与 `body_quat` 是同一姿态，不得使用 yaw-only 近似。
4. `accel_g=[long,lat]`，除以 `9.80665 m/s²`。HOLD 分支沿用 v0.8 的零值语义，不能把静止约束伪报成惯性加速度。
5. `ride_height_mm=[front,rear]` 使用当前 `DESIGN_RIDE_HEIGHT_F=30`、`DESIGN_RIDE_HEIGHT_R=45` 加四角 `cornerRelY` 的动态公式。
6. `wheel_pos` 和 `contact_road` 都是路面系。外倾、悬架失败投影和回退分支下，接地点不能简单由轮心沿路面 Y 减一个轮径得到，所以两者必须分别保留。
7. `motion_ratio` 是 `i=-dL/dδ`，与 v0.8 同号。只有该字段（Core `[86..89]`）和扩展的 `rocker_residual_mm`（Extension `[13..16]`，成对帧 `[157..160]`）允许 quiet NaN 表示“不可用”；不得用 Infinity、null 或任意负数代替。其他字段必须为有限值。
8. `spring_f/damp_f/bump_f/arb_f` 保留 v0.8 各自符号；`normal_load` 是用于轮胎和显示的非负接触法向力，不得用四个分力之和替代负载荷截断语义。`bump_f>=0`。
9. `tire_fx` 沿轮局部前向，`tire_fy` 沿轮局部右向；`tire_fmax>=0`，`tire_usage=hypot(fx,fy)/fmax`，当 `fmax<=1e-6` 时 usage 为 0。
10. `aero_downforce_n` 和 `aero_drag_n` 为非负标量幅值。静止时二者严格为 0；`aeroLevel=0` 时下压力为 0，但基础风阻按 v4 保留。

### 4.2 `solver_flags` 位编码

该 f64 必须是精确非负整数。当前只使用低 11 位，其他位写 0；TS 可用无符号 32 位位运算解码，未来若扩展到 31 位以上必须改用安全整数/BigInt 工具，不得有符号右移。

| bits | 名称 | 编码 |
| --- | --- | --- |
| 0..1 | solver 状态 | 0=ok，1=degraded，2=failed，3=非法 |
| 2 | bottomed | 任一角触底/限位 |
| 3 | lifted | 任一角卸载/悬空 |
| 4 | boundary | 试验台边界触发 |
| 5 | recovered | 数值恢复发生过 |
| 6 | finite | 1=有限，0=非有限；发布失败帧后必须停止积分 |
| 7..8 | contact branch | 0=HOLD，1=SLIP，2=TIRE_DYNAMIC，3=非法 |
| 9 | replay | 1=来自回放 scratch，0=实时 |
| 10 | configPending | 1=已收到配置命令但尚未到应用边界；正常已提交帧为 0 |
| 11..52 | reserved | 写 0，读取时忽略但协议一致性测试要求写者为 0 |

`failed > degraded > ok` 的显示优先级不变。`TIRE_DYNAMIC` 对应 v0.8 的 `useTireBranch && mode==='SLIP'`，不是第四套接触模型。

### 4.3 轮胎状态整数

| f64 整数值 | 状态 |
| ---: | --- |
| 0 | GRIP |
| 1 | LIFT |
| 2 | LOCK |
| 3 | SPIN |
| 4 | SLIDE |
| 5..2^53-1 | 非法，消费端标记协议错误，不得默认 GRIP |

## 5. 扩展 FrameExtensionBuffer：30 字段精确偏移

偏移相对独立扩展 buffer。核心 `frame_seq=N` 与本次同时发布的扩展 `N` 属于同一子步；扩展不重复占用 1 个序号槽。

| 字段 | f64 index | byte offset | n | 单位/语义 |
| --- | --- | --- | ---: | --- |
| `cg_world[3]` | 0..2 | 0..23 | 3 | m，路面系质心 |
| `proj_world[3]` | 3..5 | 24..47 | 3 | m，`[px,0,pz]`，质心沿归一化重力与 `y=0` 的交点 |
| `euler_deg[3]` | 6..8 | 48..71 | 3 | °，`[roll,pitch,yaw]` |
| `road_u_mm[4]` | 9..12 | 72..103 | 4 | mm，四角作动面高程 |
| `rocker_residual_mm[4]` | 13..16 | 104..135 | 4 | mm，不可用时 quiet NaN |
| `tire_alpha_deg[4]` | 17..20 | 136..167 | 4 | °，与 v0.8 低速归零规则一致 |
| `tire_kappa[4]` | 21..24 | 168..199 | 4 | 无量纲，已提交松弛纵滑状态 |
| `aero_cop_road[3]` | 25..27 | 200..223 | 3 | m，路面系压力中心 |
| `aero_flap_rad[2]` | 28..29 | 224..239 | 2 | rad，`[front,rear]`，仅显示反馈 |

**核算：按行求和为 3+3+3+4+4+4+4+3+2=30，30×8=240 B。** 自动门禁必须逐行解析 n 列并检查偏移连续性，不能只检查文件总字节数。

成对帧合计 `144+30=174`，与主册原始清单逐项对应如下：核心移出的 30 项正好是 `cg_world3 + proj_world3 + euler_deg3 + road_u_mm4 + rocker_residual_mm4 + tire_alpha_deg4 + tire_kappa4 + aero_cop_road3 + aero_flap_rad2 = 30`。不存在未安置字段。

## 6. SharedArrayBuffer 三重缓冲协议（已退役）

> **退役声明（`v0.12.4` PR-4）**：自单宿主双核精简移除业务物理 Web Worker 与 `COOP`/`COEP` 跨源隔离头依赖起，本节 `SharedArrayBuffer` 4240 B 三重缓冲协议已退役，`shared.ts` 已从 `@fs01/protocol` 删除；下文仅保留作历史审计参考。

### 6.1 单个共享分配的布局

v5 将控制区、三个核心和三个扩展放在同一个 SAB，保证一次发布同时覆盖核心和扩展。总长 **4240 B**：

| 区域 | byte offset（含首尾） | 长度 |
| --- | --- | ---: |
| control，BigInt64Array(8) | 0..63 | 64 B |
| slot 0 core | 64..1215 | 1152 B |
| slot 0 extension | 1216..1455 | 240 B |
| slot 1 core | 1456..2607 | 1152 B |
| slot 1 extension | 2608..2847 | 240 B |
| slot 2 core | 2848..3999 | 1152 B |
| slot 2 extension | 4000..4239 | 240 B |

通用地址为 `core=64+slot*1392`，`extension=core+1152`。控制字全部是 64 位有符号 BigInt，使用 `BigInt64Array` 和 BigInt 形式的 `Atomics.load/store`；不得把控制区重新解释为 Int32Array：

| 64-bit index | 名称 | 所有者/初值 |
| ---: | --- | --- |
| 0 | `PUBLISHED_SLOT` | 原子共享，初值 -1n；最新完整 slot |
| 1 | `CONSUMER_SLOT` | 单消费者持有，初值 -1n；已 claim 且尚未 release 的 slot |
| 2 | `EPOCH` | 从 1n 开始；fault/dispose 可递增，新 session 必须新建 SAB |
| 3 | `PRODUCER_STATE` | 0n=init，1n=ready，2n=stopped，3n=fault |
| 4 | `PUBLISHED_SERIAL` | 最新发布的代数，初值 0n；与核心 `frame_seq` 相同 |
| 5..7 | `SLOT_SERIAL[0..2]` | 每个槽最近写入的代数，初值 0n；永不回绕 |

代数范围为 `[1,2^53-1]`，达到上限前开启新 session，所以即使槽号重复也不会出现同 epoch 下的 `(slot,serial)` ABA。

### 6.2 带代数复查的 SPSC claim/release

只有一个 producer 和一个 consumer，不使用互斥锁，也不在主线程 `Atomics.wait`。以下“release/acquire”是最低内存序要求；JS Atomics 提供的更强顺序可以满足它。

**Producer 每次发布：**

1. acquire 读取 `EPOCH/PRODUCER_STATE/PUBLISHED_SLOT/CONSUMER_SLOT`，从上次写入槽的下一个开始扫描，选择同时不等于 published slot 和 consumer slot 的槽。选槽后本次写入不得变更。
2. 令 `s=上一次frame_seq+1`，写满核心和扩展，核心 index 0 写入 `s`。本次物理状态必须完整后才能继续。
3. 依次执行 `Atomics.store(SLOT_SERIAL[w],s)`、`Atomics.store(PUBLISHED_SERIAL,s)`，最后以 release 语义 `Atomics.store(PUBLISHED_SLOT,w)`。因此消费者一旦 acquire 读到新的 published slot，就能读到不小于该次发布的 serial 和完整数据。
4. 不等待消费者。物理积分继续；未读旧显示帧允许被取代，但 `CONSUMER_SLOT` 持有的槽不得覆写。

**Consumer 每次 rAF/采样读取：**

1. acquire 读取 `e=EPOCH`、`p=PUBLISHED_SLOT`。若 `p<0`，返回 null；否则读取 `s=PUBLISHED_SERIAL` 和 `ss=SLOT_SERIAL[p]`。若 `s<=0 || s!==ss`，不 claim，直接从最新帧重试。
2. 以 release 语义 `Atomics.store(CONSUMER_SLOT,p)` claim。然后必须再次 acquire 读取 `e2=EPOCH`、`p2=PUBLISHED_SLOT`、`s2=PUBLISHED_SERIAL`、`ss2=SLOT_SERIAL[p]`。**只有 `e2===e && p2===p && s2===s && ss2===s` 全部成立才允许读取 payload。**
3. 任一项不符时，不得读取核心或扩展的任何标量；先 `Atomics.store(CONSUMER_SLOT,-1n)` 清掉不当持有，再从第 1 步重新 claim 最新帧。若先前持有其他槽，本次 store 已经释放它，也不得回读旧槽。每次 rAF 最多尝试 3 次，仍不稳定则返回 null，下一 rAF 再试，避免持续发布导致无界循环。
4. 校验成功后，在同步 `FrameView.read` 作用域内读取两个 Float64Array。即使此后 `PUBLISHED_SLOT` 改为其他槽，producer 也会因为 `CONSUMER_SLOT===p` 而不得重写 p。不得 `await` 后继续使用视图。
5. 切换到新帧按同一 claim 流程先登记新槽；stop/dispose 最终写 `CONSUMER_SLOT=-1n`。frame_seq 跳号只累计 skipped 显示帧，不表示物理丢步。

**交错安全性证明：**

- producer 不可能在 p 仍是最新发布槽时选择重写 p。若它在消费者最初读到 p 后先发布 q、再选择旧 p，则消费者 claim 后的 `p2` 至少会暴露 q；若 producer 已完成重写并再次发布 p，则 `s2/ss2` 必然不同于最初的 s。两种情况都在 payload 读取前失败并释放 claim。
- 若 producer 在消费者 claim 后才选槽，它会读到 `CONSUMER_SLOT=p` 而排除 p。若它在 claim 前已经选中 p，则必定已先发布过别的槽，或者会以新 serial 再发布 p；上一项的 slot/serial 复查覆盖这两种情况。
- 若完整复查成功后 producer 才发布 q，旧 p 仍由 consumer 持有，后续任何写线程都不能重写 p。因此复查之后到 release 之前不存在 payload 撕裂窗口。
- epoch 改变使 claim 无条件失效。serial 不回绕，排除了“同槽、同序号但内容已换”的第三代 ABA。

### 6.3 启用与故障

`transport='auto'` 只有在 `crossOriginIsolated===true`、`SharedArrayBuffer/Atomics/BigInt64Array` 可用、SAB 长度和视图对齐全部通过时才选择 shared；否则明确降级 transferable。Tauri 不得仅凭宿主名称假定跨源隔离。shared 初始化失败可在尚未发布帧时回退；发布开始后不得原地换协议，必须新 session。

## 7. Transferable 双缓冲协议（已退役）

> **退役声明（`v0.12.4` PR-4 → `v0.13.1` 彻底清退）**：随自定义物理 Web Worker 移除，本节 `Transferable` 双缓冲通道（`transferable.ts`）以及残余只读帧视图/读写辅助（`frame-view.ts`、`frame-io.ts`、`FrameView`、`FrameViewLease`、`LeaseGate`）均已退役并从 `@fs01/protocol` 删除；下文仅保留作历史审计参考。

1. 初始化时主线程预分配 **2 个 1152 B core ArrayBuffer + 2 个 240 B extension ArrayBuffer**，成对移交 Worker。稳态禁止创建新的 backing store、第三对 buffer 或逐帧大对象克隆；消息小对象和接收后的视图对象允许存在。
2. Worker 只写自己拥有的一对空闲 buffer。一次 `frame` 消息必须同时在 transfer list 中携带 core 和 extension，并附带与核心第 0 槽相同的 `frameSeq`、两个 revision 和 epoch。
3. 每次发送或接收 transfer 后，接收方必须针对新的 ArrayBuffer 对象重建 `Float64Array/DataView`。发送方的 backing store 已 detach，其旧 buffer、旧 TypedArray/DataView 和任何缓存视图立即失效，禁止读取、写入或再次发送。**禁止的是稳态新 backing store，不是为新接收对象重建必要的 TypedArray 视图。**
4. 主线程收到新对时，先回收上一对再安装新对；消费完后通过 `recycle` 把两块 buffer 同时 transfer 回 Worker。每个 buffer 任一时刻只能有一个所有者，禁止重复 recycle、detach 后读取或只回收半对。
5. Worker 暂时没有空闲对时不阻塞物理、不分配第三对、不排无限队列；只保留 SimInstance 的最新状态。下一对回收到达时发布最新状态，因此允许 frame_seq 跳号。
6. `frameSeq` 与核心不一致、byteLength 错误、buffer detached、epoch 不符或 transfer list 缺一项均为 `E_BUFFER_DETACHED/E_BAD_MESSAGE`，停止该 session，不得回退成逐帧 JSON。
7. `readLatestFrame()` 对业务层返回统一 `FrameView`；shared 的 release 是释放持有槽，transferable 的 release 是 recycle 成对 buffer，业务物理数值语义完全一致。

## 8. PhysicsBackend、Worker 消息与错误

### 8.1 完整公开类型

Web 的实时物理和 Tauri 的实时交互都运行在 Physics Worker 的 WASM 实例；Tauri 原生只加速 sweep 和文件 I/O，避免逐帧 IPC。以下类型就是公开字段全集，不使用“至少包含”式开放约定；新增可选字段也必须升级契约 minor 并给默认值。

```ts
export type TransportMode = 'shared' | 'transferable';
export type BackendKind = 'wasm-worker' | 'tauri-hybrid';
export type StepHz = 500 | 1000 | 2000;
export type Sha256Hex = string; // 必须匹配 /^[0-9a-f]{64}$/

export type TransportInit =
  | { mode:'shared'; buffer:SharedArrayBuffer } // 恰为§6的4240 B
  | { mode:'transferable';
      core:[ArrayBuffer,ArrayBuffer];
      extension:[ArrayBuffer,ArrayBuffer] }; // 分别1152/240 B

export interface PhysicsInit {
  protocolVersion: 5;
  sessionId: string;       // 非空，单次后端生命周期唯一
  epoch: number;           // 安全整数>=1；shared须等于控制区EPOCH
  config: RigConfigV3;     // 完整五层；Worker只消费spec/setup/condition/input
  stepHz: StepHz;
  seed: number;            // 安全整数[0,2^53-1]
  transport: TransportInit;
  recordReplay: boolean;   // false时live-ring回放不可用并返回E_UNSUPPORTED
}

export interface BackendCapabilities {
  sharedTransport: boolean;
  transferableTransport: boolean;
  nativeSweep: boolean;
  workerPoolSweep: boolean;
  maxSweepWorkers: number; // 整数>=1
}

export interface RevisionToken {
  geometryRevision: number;
  setupRevision: number;
}

export interface ConfigWarning {
  path: string;            // 如 setup.wheelRateF
  code: 'missing' | 'invalidType' | 'invalidEnum' | 'clamped' | 'unknownField' | 'unsafeInteger';
  message: string;         // 仅诊断，不作机器分支
}

export interface KinematicsSamplePoint {
  bumpMm: number;
  motionRatio: number | null;
  camberDeltaDeg: number;
  bumpSteerDeg: number;
  ok: boolean;
}

export interface SuspKinematicsSweep {
  front: KinematicsSamplePoint[]; // ±30 mm, 12 步共 13 点（FL）
  rear: KinematicsSamplePoint[];  // ±30 mm, 12 步共 13 点（RL）
}

export interface StaticFeatures {
  frontWeightPct: number;
  frontRollStiffnessPct: number;
  aeroBalancePct: number;
  aeroLevel: number;
  aeroClA: number;
  aeroCdA: number;
  downforceAt300N: number;
  dragAt300N: number;
  frequencies: { heave: number; roll: number; pitch: number };
  heaveDampingRatio: number;
  dampingRatio: { front: number; rear: number };
  rideHeightStaticMm: { front: number; rear: number };
  bumpStopGapMm: { front: number; rear: number };
  levelLoads: number[];           // 4 项 [FL,FR,RL,RR]，单位 N
  suspKinematicsSweep: SuspKinematicsSweep;
}

export interface BackendReady {
  protocolVersion: 5;
  sessionId: string;
  epoch: number;
  backend: BackendKind;
  transport: TransportMode;
  capabilities: BackendCapabilities;
  config: RigConfigV3;     // 完整规范化结果，含未被Worker消费的view
  revisions: RevisionToken;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  effectiveStep: 0;
  inputEventSeq: 0;          // 实验起点的输入事件序号
  staticFeatures: StaticFeatures;
  warnings: ConfigWarning[];
}

export type BackendCommand =
  | 'configure' | 'input' | 'play' | 'pause' | 'resume'
  | 'stepForward' | 'stepBackward' | 'reset' | 'resetDynamics'
  | 'stopExcitation' | 'setPlaybackRate' | 'trim' | 'snapshot'
  | 'replayOpen' | 'replaySeek' | 'replayClose' | 'replayExport' | 'replaySeries'
  | 'selfTests' | 'sweepApply' | 'dispose';

export interface CommandAck {
  sessionId: string;
  epoch: number;
  requestId: string;
  command: BackendCommand;
  applied: boolean;        // 本次是否实际执行；重复requestId返回false
  effectiveStep: number;   // 命令生效前的下一个子步号，整数>=0
  inputEventSeq: number;   // 最新已应用输入/重置时间线事件；实验起点为0
  frameSeq: number | null; // 生效后已发布帧；尚未发布为null
  revisions: RevisionToken;
  warnings: ConfigWarning[];
}

export interface ConfigAck extends CommandAck {
  command: 'configure';
  config: RigConfigV3;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  staticFeatures: StaticFeatures;
}

export interface InputAck extends CommandAck {
  command: 'input';
  input: InputV3;              // 本事件后的完整currentInput
  effectiveLoop: boolean | null; // 无活动激励为null
  inputEventSeq: number;       // 本input事件的新序号
  experimentConfigHash: Sha256Hex; // 保持实验起点身份，不因本命令改变
}

export interface SweepApplyAck extends CommandAck {
  command: 'sweepApply';
  cellIndex?: number;
  metrics?: number[];
  trim?: SweepResultV1['cellTrim'][number];
  totalSteps?: number;
  activeSteps?: number;
  tailSteps?: number;
  sampleCount?: number;
  staticFeatures?: StaticFeatures;
}

export interface FrameView {
  readonly transport: TransportMode;
  readonly frameSeq: number;
  readonly simTime: number;             // s
  readonly revisions: RevisionToken;
  readonly released: boolean;
  read<T>(reader: (core:Float64Array, extension:Float64Array) => T): T;
  release(): void;                     // 幂等；必须在同步finally中调用
}

export interface TelemetrySampleBatch {
  experimentConfigHash: Sha256Hex;
  reset: boolean;          // 自上次 drain 后是否发生实验重置（消费方须先清示波缓冲）
  sampleCount: number;     // 整数 >= 0（仅 reset===true 时允许为 0）
  droppedCount: number;    // 超过 6000 帧未消费时的溢出计数；正常实时消费恒为 0
  words: Float64Array;     // 长度 === sampleCount * 72（§9.2.1 冻结布局）
}

export type OpenReplayRequest =
  | { source:'live-ring'; initialSampleIndex:number | null } // null=最新帧
  | { source:'fs01replay'; data:ArrayBuffer;
      expectedPhysicsConfigHash:Sha256Hex | null;
      expectedExperimentConfigHash:Sha256Hex | null }; // null=仅检查文件内一致性

export interface ReplaySessionInfo {
  replaySessionId: string;
  sessionId: string;
  source: 'live-ring' | 'fs01replay';
  active: boolean;
  sampleIndex: number;     // 当前ordinal，[0,sampleCount)
  sampleCount: number;     // [1,6000]
  segment: number;         // reset-loop段号，>=0
  t: number;               // s，当前快照时间
  liveTime: number;        // s，进入回放时实时时钟
  stepCount: number;       // 当前segment内子步号
  inputEventSeq: number;   // 当前快照对应的输入时间线位置
  revisions: RevisionToken;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
}

export type ReplayExportFormat = 'fs01replay' | 'csv';
export type ReplayCompression = 'none' | 'gzip';

export interface ExportReplayOptions {
  format?: ReplayExportFormat;        // 默认 'fs01replay'
  compression?: ReplayCompression;    // 仅 format==='fs01replay' 生效，默认 'gzip'
  source?: 'live-ring' | 'active-replay'; // 默认 'live-ring'
  replaySessionId?: string | null;    // source==='active-replay' 时必填
}

export interface ReplayExportResult {
  format: ReplayExportFormat;
  compression: ReplayCompression;
  mimeType: string;
  suggestedFileName: string;
  byteLength: number;
  sampleCount: number;     // [1,6000]
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  data: ArrayBuffer;       // Transferable 移交主线程；csv 为 UTF-8 字节
}

export interface ReplaySeriesData {
  replaySessionId: string;
  source: 'live-ring' | 'fs01replay';
  stepHz: StepHz;
  sampleHz: 100;
  sampleCount: number;     // [1,6000]
  stride: TelemetrySampleStride; // 72（§9.2.1 v5）或 84（§9.2.2 v6 尾部扩展）
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  initialInput: InputV3;
  inputEvents: InputTimelineEvent[];
  summary: ManeuverSummaryV1 | null;
  words: ArrayBuffer;      // Transferable，byteLength === sampleCount * stride * 8
}

export interface SelfTestExpected {
  revisions?: RevisionToken;
  physicsConfigHash?: Sha256Hex;
}

export interface SelfTestItem {
  id: string;              // 'static-01'..'static-14' | 'dynamic-01'..'dynamic-16'
  group: 'static' | 'dynamic';
  name: string;
  ok: boolean;
}

export interface SelfTestReport {
  revisions: RevisionToken;
  physicsConfigHash: Sha256Hex;
  total: 30;
  passed: number;          // [0, 30]
  allPass: boolean;        // passed === 30
  staticCount: 14;
  dynamicCount: 16;
  durationMs: number;      // Worker 内执行耗时（ms）
  tests: SelfTestItem[];   // 固定 30 项：前 14 项 static，后 16 项 dynamic
}

export interface SweepProgressEvent {
  runId: string;
  completedCount: number;
  total: number;
  lastCellIndex: number | null;
}
export interface SweepCellEvent {
  runId: string;
  cellIndex: number;
  metrics: number[];       // 严格按SweepRequestV1.metrics顺序
  status: 0 | 1 | 2 | 3 | 4 | 5;
}
export interface SweepEventSink {
  onProgress(event:SweepProgressEvent): void;
  onCell(event:SweepCellEvent): void;
}

export interface ProtocolError {
  code: string;            // §8.5冻结集合
  sessionId: string | null;
  requestId: string | null;
  fatal: boolean;
  message: string;
  details: Record<string, unknown> | null;
}

export interface PhysicsBackend {
  init(options:PhysicsInit): Promise<BackendReady>;
  configure(
    patch:{ spec?:Partial<SpecV3>; setup?:Partial<SetupV3>; condition?:Partial<ConditionV3> },
    expected:RevisionToken,
  ): Promise<ConfigAck>;
  setInput(patch:InputPatch): Promise<InputAck>;
  control(command:'play'|'pause'|'resume'|'stepForward'|'stepBackward'|
    'reset'|'resetDynamics'|'stopExcitation'): Promise<CommandAck>;
  setPlaybackRate(rate:number): Promise<void>;
  computeTrim(expected?:RevisionToken): Promise<TrimResponse>;
  readLatestFrame(): FrameView | null;
  drainTelemetrySamples(): TelemetrySampleBatch | null;
  captureSnapshot(): Promise<TelemetrySnapshotV1>;
  openReplay(request:OpenReplayRequest): Promise<ReplaySessionInfo>;
  seekReplay(replaySessionId:string, sampleIndex:number): Promise<ReplaySessionInfo>;
  closeReplay(replaySessionId:string): Promise<void>;
  exportReplay(options?:ExportReplayOptions): Promise<ReplayExportResult>;
  readReplaySeries(replaySessionId:string): Promise<ReplaySeriesData>;
  runSelfTests(expected?:SelfTestExpected): Promise<SelfTestReport>;
  startSweep(request:SweepRequestV1, sink:SweepEventSink): Promise<SweepResultV1>;
  cancelSweep(runId:string): Promise<void>;
  applySweepCell(request:SweepCellApplyRequest): Promise<CommandAck>;
  dispose(): Promise<void>;
}
```

`FrameView.read` 是同步函数，实现必须在调用 reader 前检查 `released=false`，并在返回前保持槽/buffer所有权。**同一 backend 同时只允许一个 outstanding FrameView lease**：前一个视图未 release 时，再次调用 `readLatestFrame()` 必须同步抛出带 `code='E_BUSY'` 的 ProtocolError，即使当前没有新帧也不得发第二个视图；reader 执行期间重入 `readLatestFrame()`、嵌套调用任一 `FrameView.read` 或重入 release 同样抛 `E_BUSY`。因此 SAB 不会出现两个独立 claim，Transferable 也不会出现两个可独立 recycle 的视图。

reader 不得返回 Promise、不得把 core/extension 或其 subarray 保存到返回值、闭包或全局对象；若需要持久数据，只能在 reader 内显式复制。调用方必须按 `const v=readLatestFrame(); try { v.read(...) } finally { v?.release() }` 使用；reader 抛错时 lease 仍由外层 finally 释放。release 后 read 抛 `E_DISPOSED`；release 幂等，第二次及以后只返回，不再次清 SAB claim、不再次 transfer/recycle。

`stepForward/stepBackward` 每步固定 ±10 ms；默认 500 Hz 时分别 5 个子步。回放 backward 使用快照索引/确定性重建，不倒积分。dispose 后除 dispose 幂等返回外均给 `E_DISPOSED`。重复 requestId 返回首次响应且 `applied=false`，不得重复执行副作用。

### 8.2 TrimResult 与响应

`TrimResult` 精确保留 v4 §3.3 的字段和单位；v5 不删除不可配平时的安全极限初态：

```ts
export interface TrimResult {
  regime:'static'|'cruise'|'corner';
  feasible:boolean;
  reason:null|'power'|'traction'|'grip'|'steer'|'lift'|'speed'|'unsupported'|'residual';
  limitAxle:null|'front'|'rear';
  limitLabel:string;
  speedKph:number;
  targetLatG:number;
  achievedLatG:number;
  maxLatG:number;
  turnRadiusM:number;
  u0:{ steerDeg:number; throttle:number; brake:number; rackShift:number };
  x0:{
    heave:number; pitch:number; roll:number;
    betaRad:number; betaDeg:number; yawRate:number;
    wheelOmega:number[]; kappa:number[]; sigmaY:number[]; // 各4项
  };
  aero:{ downforceN:number; dragN:number; downforceFrontEqN:number;
    downforceRearEqN:number; xCoP:number };
  rideHeightMm:{ front:number; rear:number };
  bottomed:boolean;
  residual:number; // 六分量最大绝对残差；非有限时为Infinity，仅此处允许
  iterations:number; // 整数>=0
}
export interface TrimResponse {
  requestId:string;
  result:TrimResult;
  revisions:RevisionToken;
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  effectiveStep:number;
}
```

不可配平不是传输错误：返回 `feasible:false` 和安全极限初态。只有求解器非法数值或内部失败才使用 `E_NUMERICS/E_INTERNAL`。

### 8.3 命令和事件信封

除 `frame/recycle` 的二进制 payload 外，每条 Worker 消息都有：

```ts
interface Envelope {
  protocol:'fs01.worker.v5';
  sessionId:string;
  seq:number;          // 主到Worker命令严格+1；Worker事件使用独立eventSeq
  requestId:string|null;
  epoch:number;
}
```

| 方向 | type | 请求与响应的一一对应 |
| --- | --- | --- |
| M→W | `init` | PhysicsInit → BackendReady 或 ProtocolError |
| M→W | `configure` | patch+expected revisions → ConfigAck；stale时不提交 |
| M→W | `input` | InputPatch → InputAck；Worker按§2.4完成清洗、规范化和impulseKind派生，在下个子步边界生效 |
| M→W | `control` | 播控命令 → CommandAck |
| M→W | `setPlaybackRate` | `{ rate }`（`[0.05, 2.0]` 有限数）→ `playbackRateSet`（同步 Worker 步进倍速，不改变固定子步 `dt` 确定性） |
| M→W | `trim` | expected revisions → TrimResponse |
| M→W | `snapshot` | 空payload → TelemetrySnapshotV1，不在rAF热路径调用 |
| M→W | `replayOpen` | OpenReplayRequest → ReplaySessionInfo；`source==='fs01replay'` 时**强制**通过 `Transferable` 移交 `data`，且**绕过** `MAX_CACHED_RESPONSES = 128` 幂等响应缓存 |
| M→W | `replaySeek` | replaySessionId+sampleIndex → ReplaySessionInfo和成对帧 |
| M→W | `replayClose` | replaySessionId → 空响应或ProtocolError |
| M→W | `replayExport` | ExportReplayOptions → `replayExported`（`ReplayExportResult`）；`data` **强制**通过 `Transferable` 移交主线程，且**绕过** `MAX_CACHED_RESPONSES = 128` 缓存 |
| M→W | `replaySeries` | `{ replaySessionId }` → `replaySeriesResult`（`ReplaySeriesData`）；`words` **强制**通过 `Transferable` 移交主线程，且**绕过** `MAX_CACHED_RESPONSES = 128` 缓存 |
| M→W | `selfTests` | `{ expected: SelfTestExpected \| null }` → `selfTestReport`（30 项自检：14 静力 + 16 动态，不污染实时 `Sim` 状态） |
| M→W | `sweepStart` | §10 SweepRequestV1 → SweepResultV1，另发sink事件 |
| M→W | `sweepCancel` | runId → §10 cancelled结果或空响应 |
| M→W | `sweepRegisterResult` | `{ request: SweepRequestV1, result: SweepResultV1, crossBackend?: boolean }` → `sweepResultRegistered`（将外部 Worker Pool 或 Tauri 原生 `rayon` 完成的聚合结果串行注册至实时实例以供 `sweepApply`，**绕过** `MAX_CACHED_RESPONSES = 128` 缓存） |
| M→W | `sweepApply` | SweepCellApplyRequest → SweepApplyAck（兼容 CommandAck）；原子校验并按§10.3套用/实跑 |
| M→W | `recycle` | Transferable成对buffer、frameSeq、epoch，无独立ack |
| M→W | `dispose` | 空payload → disposed事件 |
| W→M | `ack/event/disposed/playbackRateSet` | 上述响应、health变化、清洗warning、倍速生效确认 |
| W→M | `frame` | 仅Transferable；shared通过rAF拉取 |
| W→M | `telemetrySamples` | `requestId: null`，`{ experimentConfigHash, segment, sampleCount, reset, words: ArrayBuffer }`；在 `shared` 与 `transferable` 两种模式下均以 `Transferable` 移交每个已提交 `100 Hz` 采样边界的定长 72-f64 批量数据，客户端写入定长 6,000 帧无损环并由 `drainTelemetrySamples()` 拉取 |
| W→M | `snapshot/replayOpened/replayClosed/replayExported/replaySeriesResult/selfTestReport/sweepResultRegistered` | 与requestId对应的非实时响应（大载荷二进制与扫掠注册强制 `Transferable`/旁路 128 条缓存） |
| W→M | `sweepProgress/sweepCell/sweepResult` | runId隔离，可丢弃已取消任务迟到事件 |
| W→M | `error` | ProtocolError；requestId可空表示非特定请求错误 |

Worker 在消息边界串行处理命令，在子步边界应用配置/input。`configure` 的 expected 不符时不得提交任何一层，返回 `E_STALE_REVISION` 和当前 revisions。旧 session/epoch 的事件直接丢弃。**大载荷缓存旁路铁律（v5.3 / v5.4）**：`replayOpen`、`replayExport`、`replaySeries`、`sweepRegisterResult` 与内部高速扫掠 `sweepCellFast` 必须在客户端与 Worker 双端**严格绕过 `MAX_CACHED_RESPONSES = 128` 幂等响应缓存**，并在所有含 `ArrayBuffer` 载荷的跨线程消息中显式传递 `Transferable` 列表，严禁在响应缓存中滞留多 MB 缓冲区或已 detached 的 `ArrayBuffer`。

### 8.4 配置哈希与确定性编码

三个名称不得混用：

1. **`physicsConfigHash`**：`SHA-256("FS01-PHYSICS-CONFIG-V1" || 0x00 || encode({spec,setup,condition,stepHz}))`。覆盖完全规范化后的三层物理配置和积分频率；不含 view、input、seed、revision、appVersion。
2. **`experimentConfigHash`**：`SHA-256("FS01-EXPERIMENT-CONFIG-V1" || 0x00 || encode({physicsConfigHash,initialInput,seed,thermalModel:"brake-disc-v1"}))`。`initialInput` 是**实验起点**的完整规范化 InputV3，包含 `excitationLoop`、完整 `excitation`（含派生只读impulseKind）或null。该hash是固定实验身份，普通input、stopExcitation、reset/reset-loop和trimApply事件都不重新计算它；后续输入由时间线表达。
3. **`sweepRequestHash`**：`SHA-256("FS01-SWEEP-REQUEST-V1" || 0x00 || encode({experimentConfigHash,baseInput:base.input,axes,metrics,durationS,totalSteps,activeSteps,tailSteps,sampleStride,tailPolicy}))`。axes使用实际端点、count和展开的values，metrics保留请求顺序；在 `v5.3` 中 `base.input` 允许由扫掠工作台独立指定 `startTime === 0 && loop === false && excitationLoop === false` 的目标预设工况，扫掠的 `experimentConfigHash` 相应基于 `request.base`（即 `{physicsConfigHash,initialInput:base.input,seed,thermalModel:"brake-disc-v1"}`）计算而非锁死实时车当前输入；所有§10.2派生步数均纳入。

其中 `0x00` 是单个零字节，不是字符 `'0'` 或反斜杠。`encode` 是 **FS01 deterministic CBOR profile**：定长 map/array；map 键为 UTF-8 文本并按原始 UTF-8 字节字典序排序；字符串不带 tag；数组保持本契约顺序；布尔和 null 用 CBOR 标准值；**所有 number 一律编码为 CBOR float64（0xfb 后跟 8 字节 big-endian IEEE-754 binary64），即使数值是整数也不得缩短为 CBOR integer**。不得使用 NaN/Infinity、undefined、浮点 map key 或额外 map 字段。SHA-256 输出小写 64 字符 hex。

`configure` 若实际改变物理配置，会结束旧实验、清空旧live ring，并以变更后的物理配置和**当时的currentInput作为新initialInput**创建新实验，inputEventSeq归0，因此ConfigAck返回新的physicsConfigHash和experimentConfigHash；无实际变化的configure不重建实验。`input` 响应保持experimentConfigHash不变，只追加时间线并返回最新inputEventSeq。replay header和每个快照同时校验前两者；sweep同时携带三者。view永远不进入这些hash。


**初始身份 + 输入时间线**使用以下公开事件。事件序号0表示实验起点initialInput，不占events数组；之后每个事件严格eventSeq+1：

```ts
export interface InputTimelineEvent {
  segment:number;                 // 所属segment，>=0
  effectiveStep:number;           // 该segment内生效子步；reset新段固定0
  eventSeq:number;                // 全实验严格递增，>=1
  kind:'input'|'stopExcitation'|'reset'|'resetLoop'|'trimApply';
  resultingInput:InputV3;         // 事件后的完整规范化currentInput
  trim:TrimResult|null;           // reset/trimApply给应用结果，其他kind为null
}
```

普通input/stopExcitation在当前segment的effectiveStep追加上述事件并更新currentInput；play/pause和纯computeTrim不改变输入基线，不产生事件。完整reset、resetDynamics、trimApply和自动reset-loop只要改变状态或后续输入基线，就必须记录事件及完整resultingInput。reset/reset-loop令segment+1、effectiveStep=0，并保留全实验递增的eventSeq；新段实际初始输入必须等于该reset事件的resultingInput，不得错误地再次使用文件头initialInput。

因此文件头initialInput只描述segment 0起点，其他segment由时间线中的reset事件重定基线；experimentConfigHash仍保持整个实验不变。导入校验必须从initialInput开始按eventSeq应用事件，逐段核对actual initial input。配置变更不走reset事件，而是按上段另起新实验，故一个文件不会混入不同物理配置。

### 8.5 冻结错误码

| code | fatal | 含义/恢复 |
| --- | --- | --- |
| `E_PROTOCOL_VERSION` | 是 | major 不匹配，重建兼容 session |
| `E_BAD_MESSAGE` | 否/可升级 | 信封、字段、长度或 seq 非法；重复出现则停止 session |
| `E_BAD_CONFIG` | 否 | 配置结构非法；保留当前配置 |
| `E_STALE_REVISION` | 否 | expected 代际过期；调用方刷新后重试 |
| `E_BAD_SEQUENCE` | 否 | seq/requestId 顺序错误 |
| `E_NOT_READY` | 否 | init 完成前调用 |
| `E_DISPOSED` | 否 | 已销毁；调用方不得复用实例 |
| `E_BUSY` | 否 | 同一资源只允许一个任务 |
| `E_UNSUPPORTED` | 否 | 后端能力或 kind/metric 不支持 |
| `E_WASM_INIT` | 是 | WASM 编译/实例化失败 |
| `E_SAB_UNAVAILABLE` | 否 | shared 不可用，可在首帧前回退 |
| `E_BUFFER_DETACHED` | 是 | buffer 所有权、长度或配对破坏 |
| `E_NUMERICS` | 是（当前积分） | 非有限状态或不可恢复求解；停止积分并保留最后健康快照 |
| `E_SNAPSHOT_INVALID` | 否 | 快照缺字段、非有限值或序号不连续 |
| `E_REPLAY_INCOMPATIBLE` | 否 | 物理/实验hash、stepHz、格式major不兼容 |
| `E_SWEEP_INVALID` | 否 | 轴、网格、metric、工况、步数或尾段非法 |
| `E_CANCELLED` | 否 | 用户取消的结果状态；事件流正常收尾 |
| `E_MIGRATION` | 否 | 迁移校验失败；旧存档必须保留 |
| `E_IO` | 否 | 导入导出或 Tauri 文件错误 |
| `E_INTERNAL` | 是 | 未分类不变量破坏；必须带Rust panic/JS stack诊断引用 |

错误字符串是稳定 API，message 仅供人读，不作为分支条件。Tauri 把 anyhow/io/cancel 错误映射到同一集合。

### 8.6 Tauri v2 混合宿主、原生文件 I/O、副屏二进制桥与 PWA 离线规则（v5.4 / R5-0 校准）

1. **混合双引擎职责边界（`tauri-hybrid`）**：Tauri 桌面端的实时自由积分、100 Hz 示波采样与回放定格继续运行在前端 `PhysicsWorker` 内的 `fs01-wasm` 实例中（零逐帧跨进程 IPC）；后台重算力双参数扫掠通过 Tauri v2 二进制 `ipc::Channel` 直接调用宿主进程原生链接的 `fs01-physics` + `rayon` 线程池，并在扫掠完成后经 `sweepRegisterResult`（显式标记 `crossBackend: true`）注册回实时 `PhysicsWorker`，由实时 Worker 统一执行原子 `sweepApply`。
2. **原生文件对话框读写对称性与 `.parquet` 契约范围**：
   - **打开对话框（Open Dialog）**：严格限定为 **`.fs01replay`**（原始 `FS01RPL5` 或 RFC 1952 `gzip`）回放文件与五层调车单 **`.json`**。由于 `.parquet` 与 `.csv` 仅含统计/显示序列而不含 §9.1 `ReplaySnapshotV1` 完整积分检查点，**严禁**将 `.parquet` 或 `.csv` 作为回放导入源。
   - **保存对话框（Save Dialog）**：支持将示波/回放时域缓冲（上限为 §9.2 冻结的 `6,000` 帧 / `60.0 s`）导出为 **`.fs01replay`** 或 **`.csv`**，并将已完成的双参数扫掠网格 `SweepResultV1` 原生落盘为 **`.parquet`**（复用 `crates/fs01-physics/src/sweep.rs` `write_parquet` 冻结列：`run_id, cell_index, ix, iy, x_value, y_value, status, achieved_lat_g, max_lat_g, limit_axle` 及按请求顺序排列的 `SweepMetric` `Float64` 列；时域 72 列 `.parquet` 为可选扩展，不作 R5 硬阻断）。
3. **独立副屏示波坞跨窗二进制桥（严禁大数组 JSON `emit`）**：当底部示波坞弹出为独立 Tauri `WebviewWindow` 时，两窗口运行于隔离 JS 堆，不得假定共享 Dedicated `Worker` 或 `SharedArrayBuffer`。同步 `100 Hz × 72 f64` 增量采样批次、满环 `6,000 × 72 f64`（`3,456,000 B`）初始快照及 `Pin A` 基准波形时，**严禁**经 Tauri `emit()` 将浮点数组序列化为 JSON（违背 §0.3 且触发 `> 50 ms` 长任务），必须通过二进制 `InvokeBody::Raw`（`ArrayBuffer`/`Uint8Array`）经宿主内存环与二进制 `ipc::Channel` 转发；仅游标索引、通道切换、播控与窗口开关等小标量控制信令允许走轻量事件信封。
4. **PWA Service Worker 延迟注册与宿主互斥**：Web 端 Service Worker **必须在 `fs01-app-ready` 达成后的空闲期（如 `requestIdleCallback` / 延迟宏任务）注册**，严禁抢占 `fs01-shell-ready` 冷启动关键路径带宽与主线程时间；SW 缓存命中及离线回退响应必须保留 `COOP: same-origin`、`COEP: require-corp`、`CORP: same-origin` 头以维持 `SharedArrayBuffer`（不支持安全头的静态托管环境按 §6.3 自动降级 `transferable`）。在 Tauri 宿主协议（`tauri://` 或 `http://tauri.localhost`）下**必须显式跳过** Service Worker 注册。

## 9. 快照、100 Hz 环形缓冲与回放

### 9.1 完整跨步状态审计

`FramePair` 只是显示遥测视图，不足以恢复积分。v0.8 的 `simCaptureReplaySnapshot` 已覆盖许多状态，但**没有包含 `solverFailureSteps`、`_rackSlope`、previousVisual 和完整调度器，不能称为完整检查点**。v5 以“从该点继续运行会与原实例逐位一致”为标准：

```ts
export interface ReplaySnapshotV1 {
  t:number;                         // s
  stepCount:number;                 // 当前segment内整数>=0
  geometryRevision:number;
  setupRevision:number;
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex; // 整个文件不变，标识initialInput
  currentInput:InputV3;            // 此快照时刻的完整规范化输入
  inputEventSeq:number;            // 最后已应用事件；initialInput起点为0
  state:{
    x:number;y:number;z:number;     // m，质心
    vx:number;vy:number;vz:number;  // m/s
    qw:number;qx:number;qy:number;qz:number;
    wx:number;wy:number;wz:number;  // rad/s，车体系
    wheelOmega:number[];            // 4项rad/s
    wheelAngle:number[];            // 4项rad
  };
  tireState:{ kappa:number[];sigmaY:number[] }; // 各4项
  driverInput:{ throttle:number;brake:number };
  rackShift:number;                 // m
  steerApplied:number;              // deg
  rackSlope:number|null;            // v0.8 _rackSlope，m/rad；未估计为null
  contact:{
    mode:'HOLD'|'SLIP'; branch:ContactBranch;
    dwell:number; since:number; changes:number; lastChangeStep:number;
    reason:string|null; slipSpeed:number; usage:number;
  };
  maneuverAlteredSpeed:boolean;
  trim:TrimResult|null;
  excitation:ExcitationRuntimeState|null;
  impulse:ImpulseRuntimeState|null;
  roadHeight:number[];              // 4项m
  roadVel:number[];                 // 4项m/s
  flags:{ holding:boolean;sliding:boolean;finite:boolean;boundary:boolean;recovered:boolean };
  solverDegraded:boolean;
  solverFailed:boolean;
  solverFailureSteps:number;        // 连续degraded子步，整数>=0；到10触发failed
  cornerSeed:Array<{thL:number;thU:number;spin:number;rockerAngle:number}|null>; // 4项
  cornerRatio:Array<number|null>;   // 4项
  previousVisual:{                  // v0.8 prevVisual，影响插值和连续循环平移
    x:number;y:number;z:number;
    qw:number;qx:number;qy:number;qz:number;
    wheelAngle:number[];            // 4项rad
    time:number;                    // s
  };
  scheduler:{                       // 恢复live和继续单步所需，不用于scratch推进
    running:boolean;
    accumulator:number;             // s，>=0
    lastSubsteps:number;            // 整数>=0
    droppedTime:number;             // s，>=0
    lastFrameDt:number;             // s，>=0
    lastAdvance:number;             // s
    timeScale:number;
    resetCount:number;              // 整数>=0
    advanceCarry:number;            // s，advanceSimulation不足一子步余量
  };
  brakeDiscTempC:number[];          // 4项°C，§11展示热积分状态
}
```

`reference`、几何硬点、弹簧设计行和 `initialResidual` 由 physicsConfigHash 对应的不可变配置重建；`_evalAccum` 只在一次 simEvaluate 内创建并删除，`_evalCorners` 等临时输出池不跨子步保存真相；`onSample/onExcitationCycle` 是宿主回调，不序列化，恢复live时重新绑定。其余跨步可变字段必须在上表有归属，新增内核字段时先扩展本表和隔离测试。

激励与脉冲运行态的完整互通结构为：

```ts
export interface ExcitationRuntimeState {
  kind:ExcitationKind;
  label:string;
  category:'road'|'impulse'|'maneuver';
  startTime:number;                 // s
  duration:number;                  // s
  tailDuration:number;              // s：road=.6、maneuver=.4、impulse=1.4
  loop:boolean;
  loopMode:'continuous'|'reset';
  cycleCount:number;                // 整数>=1
  tailEntered:boolean;              // v0.8 _tailEntered
  defaultVenue:Venue|null;
  defaultRegime:Regime|null;
  defaultSpeedKph:number;
  defaultSpeedHold:boolean;
  params:ExcitationParams;          // 含已校验的派生impulseKind
  initParams:{                      // reset-loop重启所需的规范化覆盖值
    duration:number|null;
    loop:boolean|null;
    loopMode:'continuous'|'reset'|null;
    cycleCount:number|null;
    params:ExcitationParamsInput;   // 完整参数，不是任意对象
  };
}
export interface ImpulseRuntimeState {
  kind:'heave'|'roll'|'pitch';
  label:string;
  forceRoad:number[];               // 3项N，已含scale
  atCg:boolean;
  offset:number[];                  // 3项m，相对车身参考点
  until:number;                     // s；sim.time>=until后清除
}
export interface FramePairSnapshot {
  frameSeq:number;
  core:ArrayBuffer;                 // 恰1152 B，小端144×binary64
  extension:ArrayBuffer;            // 恰240 B，小端30×binary64
}
export interface ManeuverSummaryV1 {
  samples:number;
  cplvN:number;minGapMm:number;minRideHeightMm:number;
  bottomMs:number;liftMs:number;
  peakHeaveMm:number;peakRollDeg:number;peakPitchDeg:number;settleS:number;
  brakeDistM:number;peakDecelG:number;peakLatG:number;
  firstLockup:{ wheel:'FL'|'FR'|'RL'|'RR';speedKph:number;tRel:number }|null;
  yawDelayMs:number;steadyUndersteerDeg:number;
  departure?:DepartureDiagnosisV1|null;
}
export interface TelemetrySnapshotV1 {
  replay:ReplaySnapshotV1;
  frame:FramePairSnapshot;
  diagnostics:{
    fallbackReason:Array<string|null>; // 4项
    motionRatioState:Array<'ok'|'unavailable'>; // 4项
    rockerFeasible:boolean[];          // 4项
    solverOk:boolean;
  };
  summary:ManeuverSummaryV1|null;
  warnings:ConfigWarning[];
}
```

### 9.2 采样和容量

1. 采样率固定100 Hz，容量固定 **6000帧/60.0 s**。stepHz=500/1000/2000分别每5/10/20个已提交子步采样一次；在步末核心/扩展对应的同一instant捕获。
2. 环形缓冲使用预分配定长存储或struct-of-arrays，枚举intern成整数。不得用Array.shift，不得在游标拖动时创建6000个对象。
3. 每次捕获深拷贝全部数组和可变对象。核心/扩展和ReplaySnapshot的t/revisions及experimentConfigHash必须一致；snapshot.currentInput/inputEventSeq与该时刻最后事件一致。live ring除6000个样本外还保存当前实验的完整inputEvents，样本回卷不得删除校验保留样本所需的输入时间线。
4. 非循环成绩单尾段沿用road 0.6 s、maneuver 0.4 s、impulse 1.4 s；滚动窗口始终保留最近60 s。
5. Pin A深拷贝配置头、样本、完整快照索引、inputEvents和成绩单。A/B先比较physicsConfigHash、experimentConfigHash和stepHz，再取相同时间/segment范围起点的currentInput；起点输入必须相同，且范围内input/reset/trim事件按(segment,effectiveStep,事件先后)规范化后的kind/resultingInput/trim逐项一致。只比较初始hash或只看范围内事件而忽略起点currentInput都不允许叠图。
6. **无损 `100 Hz` 遥测采样流与定长环（v5.3）**：为防止 `60 Hz` 最新帧传输在 `0.05×–2×` 倍速下跳过 `100 Hz` 采样边界，Worker 必须在每个已提交 `100 Hz` 采样边界将样本追加至内部批量队列，并在每个 Worker 调度周期及离散步进/套用命令后通过 `telemetrySamples` 事件以 `Transferable` `ArrayBuffer` 移交主线程；`PhysicsWorkerClient` 维护固定容量 **6,000 帧（`3,456,000 B`）** 预分配定长环形缓冲，由 `drainTelemetrySamples()` 按序无损拉取（在 `shared` 与 `transferable` 两种传输模式下行为完全一致）。`readReplaySeries(replaySessionId)` 复用完全相同的 **72 f64（`576 B`）** 采样布局返回打开回放会话的完整波形与 `ManeuverSummaryV1` 成绩单。

#### 9.2.1 `100 Hz` 示波遥测采样记录布局：72 字段精确偏移（`576 B`，已退役）

> **退役声明（`v0.13.1` / `v0.14.0` 校准）**：`72 × f64`（`576 B`）旧 V5 遥测布局（`TELEMETRY_SAMPLE_V5_*`）及跨线程采样环 `TelemetrySampleRing` 已从 `@fs01/protocol` 彻底移除（现网唯一权威布局为 §9.2.2 的 `87 × f64` v6 布局与 v6 `flags` 位编解码纯函数）；下表前 72 列仅作为 §9.2.2 前缀偏移历史对照保留。

每条 `100 Hz` 遥测记录固定 **72 个小端 IEEE-754 `f64`（`576 B`）**，顺序、长度与字节偏移冻结如下：

| 字段 | f64 index | byte offset | n | 语义与单位 |
| --- | --- | --- | --- | --- |
| `sample_seq` | 0 | 0..7 | 1 | 实验内单调递增 `100 Hz` 样本序号（1-based 安全整数；新实验归 1，reset-loop 不归零） |
| `t` | 1 | 8..15 | 1 | 仿真时钟，s |
| `step_count` | 2 | 16..23 | 1 | 当前 segment 内子步号（安全整数 `>= 0`） |
| `segment` | 3 | 24..31 | 1 | reset-loop / 显式 reset 段号（安全整数 `>= 0`） |
| `flags` | 4 | 32..39 | 1 | 标志位整数：`bit0=bottomed`、`bit1=lifted`、`bit2=excitationActive`、`bits3..5=lockWheelCode`（`0=无, 1=FL, 2=FR, 3=RL, 4=RR`） |
| `heave_mm` | 5 | 40..47 | 1 | 车身垂向位移 `refPos.y × 1000`，mm |
| `pitch_deg` | 6 | 48..55 | 1 | 俯仰角，deg |
| `roll_deg` | 7 | 56..63 | 1 | 侧倾角，deg |
| `rh_f_mm` | 8 | 64..71 | 1 | 前车高，mm |
| `rh_r_mm` | 9 | 72..79 | 1 | 后车高，mm |
| `pos_x_m` | 10 | 80..87 | 1 | 路面系纵向位置 `state.x`，m |
| `pos_z_m` | 11 | 88..95 | 1 | 路面系横向位置 `state.z`，m |
| `loads[4]` | 12..15 | 96..127 | 4 | 四角法向轮载 `[FL,FR,RL,RR]`，N |
| `road_mm[4]` | 16..19 | 128..159 | 4 | 四角路面激励高度 `[FL,FR,RL,RR]`，mm |
| `travel_mm[4]` | 20..23 | 160..191 | 4 | 四角车轮行程 `[FL,FR,RL,RR]`（`-cornerRelY × 1000`），mm |
| `rem_gap_mm[4]` | 24..27 | 192..223 | 4 | 四角缓冲块剩余间隙 `[FL,FR,RL,RR]`，mm |
| `spring_f[4]` | 28..31 | 224..255 | 4 | 四角弹簧力 `[FL,FR,RL,RR]`，N |
| `damper_f[4]` | 32..35 | 256..287 | 4 | 四角减振器力 `[FL,FR,RL,RR]`，N |
| `arb_f[4]` | 36..39 | 288..319 | 4 | 四角防倾杆力 `[FL,FR,RL,RR]`，N |
| `bump_f[4]` | 40..43 | 320..351 | 4 | 四角缓冲块力 `[FL,FR,RL,RR]`，N |
| `speed_kph` | 44 | 352..359 | 1 | 车体平面车速，km/h |
| `wheel_kph[4]` | 45..48 | 360..391 | 4 | 四角车轮圆周速度 `[FL,FR,RL,RR]`，km/h |
| `accel_long_g` | 49 | 392..399 | 1 | 纵向加速度，g |
| `accel_lat_g` | 50 | 400..407 | 1 | 横向加速度，g |
| `yaw_rate_deg` | 51 | 408..415 | 1 | 横摆角速度 `omegaRoad.y`，deg/s |
| `understeer_deg` | 52 | 416..423 | 1 | 稳态转向不足角，deg |
| `steer_deg` | 53 | 424..431 | 1 | 实际施加转角 `steerApplied`，deg |
| `downforce_n` | 54 | 432..439 | 1 | 气动总下压力，N |
| `drag_n` | 55 | 440..447 | 1 | 气动总阻力，N |
| `tire_fx[4]` | 56..59 | 448..479 | 4 | 四角轮胎纵向力 `[FL,FR,RL,RR]`，N |
| `tire_fy[4]` | 60..63 | 480..511 | 4 | 四角轮胎侧向力 `[FL,FR,RL,RR]`，N |
| `tire_fmax[4]` | 64..67 | 512..543 | 4 | 四角摩擦圆极限力 `[FL,FR,RL,RR]`，N |
| `tire_usage[4]` | 68..71 | 544..575 | 4 | 四角摩擦圆利用率 `[FL,FR,RL,RR]` |

#### 9.2.2 `v0.9.0`–`v0.14.0`（v6 尾部扩展）`100 Hz` 示波遥测采样记录布局：87 字段精确偏移（`696 B`）

向后兼容尾部扩展：前 `0..71` 列（`0..575 B`）与 §9.2.1 逐字完全一致；`flags`（列 `4`）保留 `bits 0..5` 并在高位 `bits 6..8` 编码 `departureCode`（`0=none, 1=wheel_lockup, 2=rear_oversteer_spin, 3=front_understeer_plough, 4=bottoming_instability`，未激活失控诊断时恒为 `0`）；`72..83` 为 `v0.9.0` 追加的 12 列（`96 B`），`84..86` 为 `v0.14.0`（PR-5 局部旋量试车手闭环）追加的 3 列（`24 B`）。单条记录总计 **87 个小端 IEEE-754 `f64`（`696 B`）**，满环 6,000 帧占用 `4,176,000 B`。

> **现网权威口径（`v0.14.0`）**：`@fs01/protocol` 中 `TELEMETRY_SAMPLE_LAYOUT === TELEMETRY_SAMPLE_V6_LAYOUT`、`TELEMETRY_SAMPLE_V6_WORD_COUNT = 87`、`TELEMETRY_SAMPLE_V6_BYTE_LENGTH = 696`，与 `crates/fs01-physics/src/telemetry.rs` 的 `TELEMETRY_SAMPLE_SCALAR_COUNT = 87` 逐列对齐并受 `contract-drift.test.ts` 强断言保护。

| 字段 | f64 index | byte offset | n | 语义与单位 |
| --- | --- | --- | --- | --- |
| `sample_seq` | 0 | 0..7 | 1 | 实验内单调递增 `100 Hz` 样本序号（1-based 安全整数；新实验归 1，reset-loop 不归零） |
| `t` | 1 | 8..15 | 1 | 仿真时钟，s |
| `step_count` | 2 | 16..23 | 1 | 当前 segment 内子步号（安全整数 `>= 0`） |
| `segment` | 3 | 24..31 | 1 | reset-loop / 显式 reset 段号（安全整数 `>= 0`） |
| `flags` | 4 | 32..39 | 1 | 标志位整数：`bit0=bottomed`、`bit1=lifted`、`bit2=excitationActive`、`bits3..5=lockWheelCode`、`bits6..8=departureCode`（`0=none, 1=wheel_lockup, 2=rear_oversteer_spin, 3=front_understeer_plough, 4=bottoming_instability`） |
| `heave_mm` | 5 | 40..47 | 1 | 车身垂向位移 `refPos.y × 1000`，mm |
| `pitch_deg` | 6 | 48..55 | 1 | 俯仰角，deg |
| `roll_deg` | 7 | 56..63 | 1 | 侧倾角，deg |
| `rh_f_mm` | 8 | 64..71 | 1 | 前车高，mm |
| `rh_r_mm` | 9 | 72..79 | 1 | 后车高，mm |
| `pos_x_m` | 10 | 80..87 | 1 | 路面系纵向位置 `state.x`，m |
| `pos_z_m` | 11 | 88..95 | 1 | 路面系横向位置 `state.z`，m |
| `loads[4]` | 12..15 | 96..127 | 4 | 四角法向轮载 `[FL,FR,RL,RR]`，N |
| `road_mm[4]` | 16..19 | 128..159 | 4 | 四角路面激励高度 `[FL,FR,RL,RR]`，mm |
| `travel_mm[4]` | 20..23 | 160..191 | 4 | 四角车轮行程 `[FL,FR,RL,RR]`（`-cornerRelY × 1000`），mm |
| `rem_gap_mm[4]` | 24..27 | 192..223 | 4 | 四角缓冲块剩余间隙 `[FL,FR,RL,RR]`，mm |
| `spring_f[4]` | 28..31 | 224..255 | 4 | 四角弹簧力 `[FL,FR,RL,RR]`，N |
| `damper_f[4]` | 32..35 | 256..287 | 4 | 四角减振器力 `[FL,FR,RL,RR]`，N |
| `arb_f[4]` | 36..39 | 288..319 | 4 | 四角防倾杆力 `[FL,FR,RL,RR]`，N |
| `bump_f[4]` | 40..43 | 320..351 | 4 | 四角缓冲块力 `[FL,FR,RL,RR]`，N |
| `speed_kph` | 44 | 352..359 | 1 | 车体平面车速，km/h |
| `wheel_kph[4]` | 45..48 | 360..391 | 4 | 四角车轮圆周速度 `[FL,FR,RL,RR]`，km/h |
| `accel_long_g` | 49 | 392..399 | 1 | 纵向加速度，g |
| `accel_lat_g` | 50 | 400..407 | 1 | 横向加速度，g |
| `yaw_rate_deg` | 51 | 408..415 | 1 | 横摆角速度 `omegaRoad.y`，deg/s |
| `understeer_deg` | 52 | 416..423 | 1 | 稳态转向不足角，deg |
| `steer_deg` | 53 | 424..431 | 1 | 实际施加转角 `steerApplied`，deg |
| `downforce_n` | 54 | 432..439 | 1 | 气动总下压力，N |
| `drag_n` | 55 | 440..447 | 1 | 气动总阻力，N |
| `tire_fx[4]` | 56..59 | 448..479 | 4 | 四角轮胎纵向力 `[FL,FR,RL,RR]`，N |
| `tire_fy[4]` | 60..63 | 480..511 | 4 | 四角轮胎侧向力 `[FL,FR,RL,RR]`，N |
| `tire_fmax[4]` | 64..67 | 512..543 | 4 | 四角摩擦圆极限力 `[FL,FR,RL,RR]`，N |
| `tire_usage[4]` | 68..71 | 544..575 | 4 | 四角摩擦圆利用率 `[FL,FR,RL,RR]` |
| `torsion_torque_nm[4]` | 72..75 | 576..607 | 4 | 四角同轴扭杆实时扭矩 `[FL,FR,RL,RR]`，N·m（v6 尾部扩展） |
| `arb_torque_nm[2]` | 76..77 | 608..623 | 2 | 前后防倾杆实时扭矩 `[front,rear]`，N·m（v6 尾部扩展） |
| `grip_scale[4]` | 78..81 | 624..655 | 4 | 四轮解耦抓地倍率 `[FL,FR,RL,RR]`（默认 `1.0`，v6 尾部扩展） |
| `sideslip_deg` | 82 | 656..663 | 1 | 车体侧偏角 $\beta$，deg（v6 尾部扩展） |
| `aero_balance_dyn_pct` | 83 | 664..671 | 1 | 动态气动前轴下压力占比，%（v6 尾部扩展） |
| `driver_steer_correction_deg` | 84 | 672..679 | 1 | 局部旋量试车手闭环附加转向修正量，deg（`v0.14.0` 尾部扩展） |
| `driver_pedal_correction` | 85 | 680..687 | 1 | 局部旋量试车手闭环纵向踏板修正量（无量纲，`v0.14.0` 尾部扩展） |
| `driver_passive_lateral_drift_m` | 86 | 688..695 | 1 | 开环保持模式下相对初始参考轨迹的横向漂移，m（`v0.14.0` 尾部扩展） |

### 9.3 隔离seek和恢复

1. openReplay暂停实时累加器，记录liveTime、实时ReplaySnapshot和墙钟清算点；实时SimInstance在回放期间不推进。
2. seek把选中的ReplaySnapshot克隆到独立scratch SimInstance，在scratch上重算机构、轮胎显示、气动和FramePair。禁止临时改写live实例。
3. 任意往复seek、±10 ms、Pin A/B和关闭回放后，live全部可变状态必须与进入前逐位一致，包括`currentInput/inputEventSeq/solverFailureSteps/rackSlope/previousVisual/scheduler.advanceCarry/brakeDiscTempC`；恢复首帧wall dt=0。
4. scratch只置replay位，不写live ring、自检缓存或扫掠统计。seek使用快照中已有制动温度，不因拖动时间轴额外加热或冷却。
5. 自动验证对进入前和close后live快照做规范化逐字节比较，新增字段必须逐一断言，不能用前几个刚体字段相同代替完整隔离。

### 9.4 `.fs01replay` samples envelope、确定性 gzip 封装与互通校验（v5.3）

未压缩规范载荷（raw `.fs01replay`）前 8 字节为 ASCII `FS01RPL5`（`[0x46,0x53,0x30,0x31,0x52,0x50,0x4c,0x35]`），后接以下对象的确定性 CBOR。为防止 6,000 帧完整回放（未压缩约 `28–34 MB`）造成主线程阻塞与磁盘冗余，**v5.3 冻结以下封装与异步传输规则**：

1. **可选确定性 RFC 1952 `gzip` 外层封装**：导出 `.fs01replay` 允许默认（`compression: 'gzip'`）或按需（`compression: 'none'`）输出。`gzip` 模式以标准 RFC 1952 头（魔数 `0x1f 0x8b`、`CM = 8`、`FLG = 0`、固定 `MTIME = 0`、Unix `OS = 3`，与 §12.1 `studio-env.bin` 一致）包裹完整的 `FS01RPL5` + 确定性 CBOR 字节流；原始模式直接以 `FS01RPL5` 开头。
2. **无歧义自动识别与双格式互通**：因为 `0x1f 0x8b` 与 `0x46 0x53`（`"FS"`）严格互斥，任意导入器（Web Worker / Node / Tauri）读取 `.fs01replay` 时必须先检测前 2 字节：
   - 若为 `0x1f 0x8b`：在 Worker / 后台线程内异步执行 `gzip` 解压（强制设置解压上限 `<= 64 MiB` 防炸弹 OOM，超限返 `E_REPLAY_INCOMPATIBLE`），随后校验解压载荷前 8 字节为 `FS01RPL5` 再进入 CBOR 校验；
   - 若前 8 字节直接为 `FS01RPL5`：直接进入 CBOR 校验；
   - 其他任意魔数或截断文件：立即拒绝并返回 `E_REPLAY_INCOMPATIBLE`，不得污染实时仿真状态。
3. **Worker 异步编解码、`Transferable` 移交与缓存旁路**：所有 `.fs01replay` CBOR/gzip 编解码与 `.csv` 文本序列化**必须在 Worker（或 Tauri 原生后台线程）内完成**，严禁在主线程同步执行；跨线程载荷（`openReplay` 的 `data`、`exportReplay` 的 `data`、`readReplaySeries` 的 `words`）**必须通过 `Transferable` 移交**，且两端均**严格绕过 `MAX_CACHED_RESPONSES = 128` 幂等响应缓存**。

map/array和键排序沿用§8.4 profile；唯一非有限CBOR浮点例外是v4允许的`TrimResult.residual=Infinity`，核心/扩展中的允许NaN位于byte string内部。

```ts
export interface ReplaySampleEnvelopeV1 {
  ordinal:number;                 // 从0开始，必须等于数组下标
  segment:number;                 // 初始0；reset-loop/显式reset后+1
  frameSeq:number;                // 全局发布序号，严格递增但不要求相邻
  snapshot:ReplaySnapshotV1;      // 可继续积分的完整状态
  core:ArrayBuffer;               // CBOR中为恰1152 B byte string
  extension:ArrayBuffer;          // CBOR中为恰240 B byte string
}
export interface ReplayFileV1 {
  formatMajor:1;
  formatMinor:0;
  contract:'fs01.contracts.v5-nextgen';
  appVersion:string;
  createdAt:string;               // ISO 8601，仅元数据，不进hash
  stepHz:StepHz;
  sampleHz:100;
  seed:number;
  config:{ spec:SpecV3;setup:SetupV3;condition:ConditionV3 };
  initialInput:InputV3;            // segment 0实际初始输入，参与固定实验hash
  inputEvents:InputTimelineEvent[];// 全实验完整输入/reset/trim时间线
  initialTrim:TrimResult|null;
  thermalModel:'brake-disc-v1';
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  samples:ReplaySampleEnvelopeV1[]; // 长度[1,6000]，按录制先后排列
}
```

每个samples元素同时保存完整ReplaySnapshot和该instant的核心/扩展：snapshot用于继续计算，core+extension用于快速显示和逐字节对拍。导入器必须执行：

1. 按§4解码小端binary64。`core[0]`等于envelope `frameSeq`，`core[1]`等于`snapshot.t`，`core[2]/core[3]`分别等于`snapshot.geometryRevision/setupRevision`。`snapshot.stepCount`没有核心槽位，权威路径为`samples[i].snapshot.stepCount`。
2. TelemetrySnapshot的`frame.frameSeq`也必须与envelope相同。核心和扩展来自同一次发布；扩展没有独立时间或revision路径，禁止与另一个ordinal的snapshot拼合。
3. 四角数组按[FL,FR,RL,RR]，车轴按[front,rear]，四元数按§4.1顺序。长度、字节数、非法tire status或reserved bits均严格校验。
4. `ordinal===i`，`segment>=0`且只能不变或增加1，frameSeq全文件严格递增。同一segment内stepCount按sampleStride=stepHz/100严格递增，且`abs(t-stepCount/stepHz)<=1e-9`。reset-loop可在新segment把stepCount/t归零，因此不要求全文件stepCount单调。
5. 每个snapshot和文件头的physicsConfigHash、experimentConfigHash、stepHz一致，并按§8.4从config、initialInput、seed和thermalModel重算；currentInput不参与该hash。expected hash非null时还与OpenReplayRequest比较。
6. inputEvents按eventSeq从1连续排列，从initialInput开始应用并逐事件核对完整resultingInput。每个snapshot.inputEventSeq必须指向同一envelope segment内、effectiveStep不晚于snapshot.stepCount的最后事件，且重放到该序号后的输入必须逐字段等于snapshot.currentInput；继续仿真直接使用currentInput，不得由steerApplied反推。
7. segment 0起点必须等于initialInput；每个后续segment必须由同序reset/resetLoop事件在effectiveStep=0创建，其实际初始currentInput等于该事件resultingInput。缺少重定基线事件、事件跨段乱序或文件头initialInput与第0段不符均拒绝。
8. ExcitationRuntimeState逐kind验证category、默认tailDuration、params范围、派生impulseKind、cycleCount和tailEntered；ImpulseRuntimeState验证3向量、until和kind。无效状态不得载入后默认修补。

major更高、hash不符或任一样本损坏返回`E_REPLAY_INCOMPATIBLE/E_SNAPSHOT_INVALID`，不得部分载入后冒充完整回放。
## 10. 双参数扫掠契约

### 10.1 请求、完整调校轴和网格

主册中的轴组合只是示例。v1 必须开放 setup 的全部17个数值字段，不得静默裁剪为少数示例：

`fuelMass/frontWeightPct/cgHeight/cgLateral/wheelRateF/wheelRateR/dampingF/dampingR/arbFront/arbRear/rideHeightF/rideHeightR/bumpStopGapF/bumpStopGapR/brakeBias/aeroLevel/aeroBalance`。

唯一排除项是非数值 `tireCompound`。两个path仍不得相同；若未来需要限制任一字段，必须先修订主册和本契约，不能在Worker内另行过滤。

```ts
export type NumericSetupPath = `setup.${Exclude<keyof SetupV3,'tireCompound'>}`;
export interface SweepAxis {
  path:NumericSetupPath;
  start:number;
  end:number;
  count:number; // 整数[16,48]
}
export interface ResolvedSweepAxis extends SweepAxis {
  values:number[]; // 长度count，含端点
}
export type SweepMetric =
  | 'cplvN'|'minGapMm'|'minRideHeightMm'|'bottomMs'|'liftMs'
  | 'brakeDistM'|'peakDecelG'|'peakLatG'|'maxLatG'
  | 'yawDelayMs'|'steadyUndersteerDeg';
export interface SweepRequestV1 {
  runId:string;
  base:{ spec:SpecV3;setup:SetupV3;condition:ConditionV3;input:InputV3 };
  baseRevisions:RevisionToken; // 捕获base时的expected revisions
  baseInputEventSeq:number;    // 捕获base.currentInput时的时间线序号
  axes:[SweepAxis,SweepAxis];
  metrics:SweepMetric[];       // 至少1项、不重复，顺序就是输出顺序
  durationS:number;            // 默认6.0，(0,60]，是含激励和尾段的总积分时长
  stepHz:StepHz;
  seed:number;
  tailPolicy:'preset';         // 当前重构版（v0.8.0）固定
}
export interface SweepMetricSeries {
  metric:SweepMetric;
  values:Float64Array;         // 长度xCount*yCount
}
export interface SweepTrimCell {
  achievedLatG:number;
  maxLatG:number;
  limitAxle:null|'front'|'rear';
}
export interface SweepResultV1 {
  runId:string;
  status:'completed'|'cancelled'|'failed';
  axes:[ResolvedSweepAxis,ResolvedSweepAxis];
  metrics:SweepMetricSeries[]; // 与request.metrics一一同序
  cellStatus:Uint16Array;      // 同网格长度：0 ok/1 trim/2 numerics/3 cancelled/4 invalid/5 internal
  cellTrim:SweepTrimCell[];    // 同网格长度；不可配平时给安全极限值
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  sweepRequestHash:Sha256Hex;
  durationS:number;
  stepHz:StepHz;
  seed:number;
  totalSteps:number;
  activeSteps:number;
  tailSteps:number;
  sampleStride:number;
  completedCount:number;
  error:ProtocolError|null;    // completed为null；failed给具体错误
  baseRevisions:RevisionToken; // 从request原样回显，供套用前置校验
  baseInputEventSeq:number;    // 从request原样回显
}
export interface SweepApplyPrecondition {
  revisions:RevisionToken;
  physicsConfigHash:Sha256Hex; // 必须等于当前 live 及 sweep 捕获的 physicsConfigHash
  experimentConfigHash?:Sha256Hex; // 可选诊断回显；v5.3 不再锁死 live initialInput
  inputEventSeq?:number;       // 可选诊断回显；v5.3 不再锁死 live inputEventSeq / stepCount
}
export interface SweepCellApplyRequest {
  runId:string;                // 后端必须仍保留其完整request/result
  cellIndex:number;            // [0,xCount*yCount)，且该格status=0
  expected:SweepApplyPrecondition;
}
```

start/end必须有限且已经位于该setup字段的§2.2合法范围内，count合法且两轴不同；扫掠轴**不得clamp或静默收窄**，越界直接`E_SWEEP_INVALID`。允许start<end或start>end，每轴值为`v_i=start+(end-start)*i/(count-1)`，含两个端点。X/Y扁平索引固定`index=ix*yCount+iy`，与并行完成顺序无关。

每格从独立SimInstance的**t=0**开始：应用基准配置和该格patch，执行同一trim，施加同一激励，运行相同totalSteps，使用共享Rust成绩统计函数。禁止从上一格继承接触锁存、轮胎松弛、制动温度、激励时钟、scheduler或cornerSeed。**实态解耦规则（v5.3）**：`SweepRequestV1.base.input` 允许由扫掠工作台独立指定任意满足 §2.4 与 §10.2（`excitation === null` 或 `startTime === 0 && loop === false && excitationLoop === false`）的预设工况，**不再要求等于前台实时车的 `currentInput`**；扫掠结果的 `experimentConfigHash` 基于 `request.base` 计算（`{ physicsConfigHash, initialInput: request.base.input, seed, thermalModel: "brake-disc-v1" }`）。`startSweep` 核对 `baseRevisions`、`request.base.{spec,setup,condition}`、`stepHz` 与 `seed` 与当前实时实例一致（否则 `E_STALE_REVISION`）；`baseRevisions` / `baseInputEventSeq` 仅作为会话前置审计元数据，不进入跨会话确定性的 `sweepRequestHash`。实时车继续步进、`setInput` 或 `reset`（只要未通过 `configure` 变更 `spec/setup/condition`）**不得**清除已保留的 `completedSweep` 状态。

### 10.2 duration、step、采样和尾段闭合

所有后端先用同一规则验证工作量，再启动任务：

1. `sampleStride=stepHz/100`（5/10/20）。`durationS*stepHz`必须是数学整数，允许计算误差`1e-9`后取最近整数为`totalSteps`；并且`totalSteps % sampleStride===0`。禁止一端round、另一端floor/ceil。
2. `base.input.excitation`为null时activeSteps=tailSteps=0。非null时首先要求`base.input.excitation.startTime===0`，非零一律E_SWEEP_INVALID，**不得隐式rebase**；同时要求`loop=false`且`base.input.excitationLoop=false`，v1扫掠不接受循环/reset-loop。`activeSteps=base.input.excitation.duration*stepHz`按同一整数校验；这里的duration明确属于激励，不是request.durationS。`tailDuration`不得从`ExcitationSpec`读取，而应先按`kind`取得§2.4冻结的预设`category`，再取固定映射`road→0.6 s`、`maneuver→0.4 s`、`impulse→1.4 s`；随后计算`tailSteps=tailDuration*stepHz`并按同一整数校验。二者还必须能被sampleStride整除，使激励结束和尾段结束落在采样边界。
3. 要求`totalSteps>=activeSteps+tailSteps`，且`sampleCount=totalSteps/sampleStride>=2`。激励和尾段短于总时长时，剩余时间按无激励自由积分；不会额外把tail再加到duration之外。过短、非整数步、非整数采样或尾段越界均在启动前返回`E_SWEEP_INVALID`。
4. 样本在step=sampleStride,2*sampleStride,...,totalSteps采集，不额外把trim的t=0计入sampleCount。所有格和Web/native使用相同sampleCount、激励边界和尾段边界。
5. 性能基准`durationS=6.0,stepHz=500`严格对应`totalSteps=3000,sampleStride=5,sampleCount=600`，1024格即3,072,000个积分子步。trim只执行一次且不消耗这3000步；性能总耗时可包含trim/调度/统计，但不得再添加额外尾段步数。

### 10.3 结果、进度与取消

每格全部metric要么一起提交，要么一起失败；未完成项为NaN且status 3，禁止半格更新。progress只带runId、completedCount、total和lastCellIndex；onCell按请求metrics顺序给该格读数。并行只改变完成先后，不改变数组顺序或浮点归约顺序。

取消立即阻止新格调度，在格边界收尾并返回`status='cancelled'`的部分结果。迟到事件通过runId丢弃。Web Worker Pool和Tauri Rayon都不读写live SimInstance、不修改localStorage。

**点击套用使用原子sweepApply命令，不是无保护的另一次configure。** 后端按runId取回完整base request/result，并在同一消息边界验证（v5.3 实态解耦口径）：

1. `expected.revisions` 与当前实时 `revisions` 相等且等于 `request.baseRevisions`；`expected.physicsConfigHash` 与当前实时 `physicsConfigHash` 相等且等于 `result.physicsConfigHash`（若调用方额外传入可选 `expected.experimentConfigHash`，仅核对其等于 `result.experimentConfigHash`，不与前台实时车的初始输入 hash 强制相等）。
2. 当前实时物理配置仍等于 `request.base.{spec,setup,condition}`，包括全部非轴字段和当前轴值。扫掠运行期间或结束后，**前台实时车继续推进 `stepCount`、修改实时 `currentInput`/`inputEventSeq` 或执行 `reset` 不使已完成的扫掠失效**（显式移除未文档化的 live `step_count == base_effective_step` 与 `live.current_input == base.input` 相等锁）；唯有 `configure` 变更 `spec/setup/condition` 会使后续套用失效。
3. 任一条件不符或cellIndex无效（或该格 `cellStatus !== 0`），返回 `E_STALE_REVISION` / `E_SWEEP_INVALID`，且**不得修改当前车配置、输入或运行态**。校验与写入在同一Worker消息边界完成，无check-then-act竞态。
4. 成功后配置patch只写该格两个轴的值，其他 `spec/setup/condition` 字段保持 `base`；随后在实时实例上原子重置至 `t=0`、将 `request.base.input` 作为新实验 `initialInput`、执行同构 `trim` 并按同一 `totalSteps/activeSteps/tailSteps/sampleStride` 与采样路径完成单次实跑（清空旧实验 live ring 并记录该次实跑的 `100 Hz` 样本）。新实验 `revisions`/`physicsConfigHash`/`experimentConfigHash` 同步刷新。

同一后端、同一构建、同一sweepRequestHash重复扫掠逐位一致。**`sweepApply` 同后端与跨引擎复核规则（v5.4 校准）**：① 当注册结果来自同后端 WASM Worker Pool（`crossBackend !== true`）时，`sweepApply` 对该格全部指标与 `achievedLatG`/`maxLatG` 强制执行 `to_bits()` 逐位全等（`0 ULP`）复核并承诺套用后单次实跑逐位一致；② 当注册结果来自 `tauri-hybrid` 原生 `rayon` 宿主（`crossBackend === true`，因 Linux `webkit2gtk` / macOS `WKWebView` JavaScriptCore 系统 `libm` 与原生内置 V8 `fdlibm` 在超越函数上存在 `1–2 ULP` 平台差异）时，`sweepApply` 按跨 Web/native 容差核验每个有限 metric 及 `achievedLatG`/`maxLatG` 的绝对差 **`< 1e-6`**（各自单位，`NaN` 同位、`limitAxle` 与 `cellStatus === 0` 严格相等），通过后以实时 Worker 自身单次实跑结果作为新实验权威轨迹；超差或中途修改配置必须拒绝并返回 `E_SWEEP_INVALID` / `E_STALE_REVISION`。不可配平用cellStatus表达，不以0冒充有效成绩。

## 11. 制动盘展示热模型（R1-3 / R3-4）

该模型是确定性、可回放的展示积分，不是P4热物理选装包。所有温度输出只进入`brake_disc_temp_c`、快照和渲染，**不得反向修改制动力矩、轮胎摩擦、配平、solver flags或物理hash**。

1. **常量与初值**：环境/初始温度`T_ambient=20°C`。每轮等效热容量按车轴固定为前`C_F=900 J/K`、后`C_R=750 J/K`，包含该轮制动盘和等效摩擦材料；v1不暴露为setup参数。四角初值均为20°C。
2. **实际摩擦功率**：`drivelineStepWheel`继续返回实际`appliedBrake>=0`（不是brakeCap或踏板请求）。令制动前后轮速为`ω0/ω1`，则每轮子步输入热量使用
   `P_heat=max(0,appliedBrake)*0.5*(abs(ω0)+abs(ω1))`，单位W。
   非tire分支、HOLD或已锁止且两轮速均为0时功率为0；负轮速只取绝对值，不产生负热功率。appliedBrake非有限属于E_NUMERICS，不得静默替换为0。
3. **冷却**：取该子步刚体积分后的路面系平面风速`v_air=hypot(vx,vz)`（m/s）。前后轴冷却系数分别为`h_F=8+2.8*sqrt(v_air)`、`h_R=7+2.4*sqrt(v_air)`，单位W/K。温差使用`ΔT=T_C-20`，摄氏温差与开尔文温差等价。
4. **顺序与积分**：每个物理子步先完成原有力/轮速/刚体积分，再按上式从本步实际制动结果计算四角P_heat，最后在`sim.time+=dt`之前一次性更新四个温度。使用同一dt=1/stepHz的半隐式更新：
   `T_next=(T+dt*(P_heat/C+h*20/C))/(1+dt*h/C)`。
   四轮顺序固定FL/FR/RL/RR，但彼此无耦合。pause、纯simEvaluate和seek不推进温度。
5. **有限性和限幅**：输入非有限时停止积分并报告E_NUMERICS。正常计算后钳到`[20,1400]°C`，保证核心帧和回放有限；上限只表示展示模型饱和，不影响物理状态。热状态必须在100 Hz采样前写入核心帧。
6. **reset/trim/replay/sweep**：simCreate、完整reset、resetDynamics和simApplyTrim建立新工作点时全部复位20°C；computeTrim纯求解和preview的scratch不改live温度。连续speedHold不重置。ReplaySnapshot保存/恢复四角精确温度，seek不额外积分，close后live温度逐位不变。每个sweep cell从20°C开始并独立推进。
7. **R3-4颜色输入**：渲染直接读取摄氏温度，`u=clamp((T_C-350)/850,0,1)`控制发光强度，黑体色温使用`clamp(T_C+273.15,673.15,1673.15) K`，由暗红过渡到亮橙；T<=350°C时发光为0。关闭showBrakeGlow时不创建该GPU pass，但物理Worker中的确定性温度积分和回放记录仍继续，保证视图开关无物理/回放副作用。

## 12. 离线资产契约与自动门禁（v5.2 / R2-0 校准）

### 12.1 产物、坐标与 R3 消费线协议

资产管线只写受控 `.glb/.ktx2/studio-env.{bin,ktx2}/manifest.v1.json`，客户端不得运行时烘焙。glTF 使用米、弧度、右手 FS 坐标（`+X` 车头、`+Y` 上、`+Z` 右），节点层级、局部枢轴与图元角色（`closedShell | decalPatch | detailMesh`）由 `manifest.v1.json` 的 `nodes` 明确（不维护冗余的顶层 `attachments` 数组）。材质严格区分 `sRGB`（BaseColor/Emissive/拉花图集）与 `linear`（Normal 及允许通道合并打包的 Roughness/Metallic/Anisotropy）。允许将多张高 DPI 字标/铭牌合并为 2 的幂次（POT）图集以消除 NPOT mip 4×4 块对齐边界；离线烘焙必须使用仓库自带开源字体与纯 CPU 确定性光栅/软灯箱积分算法，禁止依赖宿主系统字体或 GPU 驱动光栅。环境包允许采用 `KTX2`（`RGB9E5` / `RGBA16F` + Zstd）或支持浏览器原生零依赖 `DecompressionStream` / Node `zlib` 解压的受控压缩 `studio-env.bin`。

**GLB 量化、变形与贴花消费契约（R2.1 冻结）**：

1. **`KHR_mesh_quantization` 前置解量化**：`quantize({ quantizationVolume: 'mesh' })` 为各网格节点写入独立 `translation`/`scale` 并以 `INT16 normalized` 存储 `POSITION`。R3 TSL 顶点着色器必须先乘节点解量化矩阵 `node.getMatrix()` 还原米制坐标，再执行参数化变形（清单记录于 `sourceStats.positionDequantization`）。
2. **分角色 `uvQuantization` 规则**（`sourceStats.uvQuantizationByRole`）：
   - `closedShell`：固定可逆三平面量化 `originalUV = storedUV * 16 - 8`（`scale: [16, 16], offset: [-8, -8]`）；
   - `decalPatch`：`scale: [1, 1], offset: [0, 0]`，导出为 glTF 标准顶向下 `TEXCOORD_0.y = 1 - v`（`uvTopDown: true`），使 `atlasUV = uv * uvSize + uvTopLeft` 与顶左 KTX2 严格对齐；
   - `detailMesh`：逐节点动态 AABB 量化，R3 按各节点清单中的 `uvQuantization.scale/offset` 还原（GLB 不启用 `KHR_texture_transform`）。
3. **七变形区、专用分区与切线变换**：标准 `_ZONE_ID`（`aZoneId`，未归一化 `UNSIGNED_BYTE` / `5121`）取 `0..6`（`front`/`rear`/`bodyRearBridge`/`gearbox`/`frontSpan`/`rearSpan`/`bridge`），并冻结两项专用分区值与切线变换规则：
   - `zoneId = 255`（`rearWingFlap2Local`）：`rear-wing-decal` 声明 `coordinateSpace: "rear-wing-flap2-local"`、`parentNode: "rear-wing-flap2"`、`deformationMode: "rear-wing-flap2-local"`；清单于 `activeNodes` 及节点 `activePivot` 冻结 `rear-wing-flap2` 枢轴元数据与完整世界变换公式（`basePosition: [-2.248, 0.872, 0]`、`baseAngle: -0.34`、`aeroScale: 0.88`、`localDeformationRule: "z*=rearSpanScale"`，`p_world = T([basePosition[0] + dRear, basePosition[1], basePosition[2]]) · Rz(baseAngle + aeroAngle * aeroScale) · diag(1, 1, rearSpanScale) · p_local`），局部系仅沿 Z 缩放，不得沿旋转后的局部 X 叠加 `dRear`；
   - `zoneId = 254`（`dual:bridge+bodyRearBridge`）：`rear-floor-stays` 声明 `deformationMode: "dual-anchor-sweep"`，携带逐顶点 `_ZONE_WEIGHT`（`SCALAR`、`FLOAT` / `5126`、4 字节步长、`w ∈ [0, 1]`，`0 = stayA(bridge)`，`1 = stayB(bodyRearBridge)`）与 `dualZone` 完整双锚点/局部标架/位置/法线/切线变换公式（含 `stayA` `zInsetM = -0.004`、`stayB` `refAbsZ = 0.3674762547016144`、`upHint = [0, 1, 0]`）；
   - 切线随变形雅可比同步变换（`deformTangent`）：$t' = \mathrm{normalize}(J t - (n' \cdot J t) n')$，保持 handedness $w$。
4. **贴花渲染提示与百叶形变边界**：7 组文字贴花（`atlasBinding !== null`）在 GLB 材质声明 `alphaMode: "BLEND"`，并在清单 `renderHints` 给出 `alphaMode: "BLEND"`、`blendMode: "straight-alpha"`（`SRC_ALPHA, ONE_MINUS_SRC_ALPHA`）、`premultipliedAlpha: false`、`depthWrite: false`、`polygonOffset: { factor: -1, units: -1 }`；11 组非文字涂装贴花（`atlasBinding: null`）声明 `alphaMode: "OPAQUE"`、`depthWrite: true`、`polygonOffset: { factor: -1, units: -1 }`。`sidepod-louvers`（22 片）与 `engine-cover-louvers`（20 片）作为 `bodyRearBridge` 连续 `detailMesh` 随车身纵向拉伸（`deformationApproximation: { mode: "bodyRearBridge-continuous", boundMm: 7.0 }`，极限轴距 `L = 3.90 m` 下相对原刚体放置最大偏离 `<= 7.0 mm`），属明确接受的 R2/R3 几何近似边界。

**纹理、图集与碳纤维 PBR 消费契约（R2.1 冻结）**：

- 受控 `.ktx2` 纹理（`v0.12` 现行 **14 张 `.ktx2`**，连同 `.glb`、`studio-env.bin` 与 `manifest.v1.json` 合计 **17/17 受控离线资产**）统一保持 glTF 顶左纹素布局（`isYFlip: false`），并在清单显式写入 `texelOrigin: "top-left"` 与 `flipY: false`；对于**非 GLB 运行时程序化网格**（如 `steeringOled`、`vernierDial`、`baseGauge`、`tyreSidewall`、`tyreSidewallSub`）若沿用传统底向上 UV，由于压缩 KTX2 不支持 `flipY = true`，R3 消费时**必须显式执行 V 轴翻转 `v' = 1.0 - v`**（在网格 UV 生成阶段或着色器采样阶段完成）。7 张双轴平铺纹理（`asphalt`/`provingGround`/`carbon`/`carbonBump`/`rubber`/`rubberBump`/`radiatorCore`）统一输出 `sampler.wrapS = wrapT = "repeat"`，`torsionStripe` 沿周向保持 `wrapS = "repeat"` / `wrapT = "clamp-to-edge"`，其余为 `"clamp-to-edge"`。
- `decalAtlas.ktx2`（`1024×2048` POT，UASTC+Zstd）合并同构左右侧箱标为单一 `sidepod-26`，共 7 个子区（`v0.12.1` 清除零消费 `padPlate`），全部满足 `>= 16 px` 外边距与 `>= 32 px` 区间隔离带（4×4 块对齐、零边界裁切），清单输出 `sourceWidth`/`sourceHeight`、打包后区域尺寸、`uvTopLeft`、`uvSize`、半纹素内缩 `uvClamp`、`gutterPx: 16`、`maxSafeMipLevel: 4` 与 `uvTransform: "uv*uvSize+uvTopLeft"`。
- `carbonNormal.ktx2` 采用 Linear UASTC+Zstd，`gpuFormat: { desktop: "BC7", mobile: "ASTC_4x4" }`（与 UASTC RGB DFD 及 Three.js r180 `KTX2Loader` 实测路径一致），`isNormalMap: true`，遵循 glTF 2.0 §3.9.3.1 OpenGL 法线约定 `normalYConvention: "opengl"`（`+Y = up`），采用与 `carbon`/`carbonBump` 同源的 `cell = 16` 单频织纹高度场。
- `carbonPbr.ktx2` 采用 Linear UASTC+Zstd，通道排布为 `R = anisotropy`、`G = roughness`、`B = metallic`、`A = unused`（`pbrEncoding: "gltf-roughness-g-metallic-b-anisotropy-r"`、`valueSpace: "absolute"`），直接兼容 glTF/Three.js `roughnessMap`（`.g`）与 `metalnessMap`（`.b`）；其中 `metallic ∈ [0.06, 0.10]`（对应原碳纤维 `0.08`）、`roughness ∈ [0.24, 0.51]`，同源 `cell = 16` 织纹。

**`studio-env.bin` 二进制线协议与 Three.js r180 WebGPU 消费契约（R2.1 冻结）**：

- **封装与字节布局（`wireProtocol`）**：外层为 RFC 1952 `gzip`（固定 `mtime = 0`、Unix `OS = 3`），解压载荷依次为：
  1. Offset `0..7`：8 字节 ASCII 魔数 `"FS01ENV1"`；
  2. Offset `8..11`：`uint32LE` 头字节长度 `headerLen`；
  3. Offset `12..12+headerLen-1`：UTF-8 JSON 头（含 `wireProtocol`、`sphericalHarmonics`、`webgpuConsumer` 等元数据）；
  4. 补零填充至 4 字节对齐边界（`dataAlignment: 4`）；
  5. `6,291,456 B`（`768 × 1024 × 4 × 2 B`）`RGBA16F` Float16 CubeUV 数据（`layout: "three-r149-cubeuv-full-texture-bottom-up"`，面序 `['+X','+Y','+Z','-X','-Y','-Z']`，`+Y` 顶棚灯箱亮度严格大于 `-Y` 地面反光，Alpha 恒为 Float16 `1.0` / `0x3c00`，7-bit 显式尾数舍入并做 `0x7bff` 饱和钳制）；
  6. 紧接于数据偏移 `6,291,456` 的 `108 B`（`9 × 3 × 4 B`）`Float32LE` 二阶三带 9 系数 RGB 球谐（`layout: "coefficient-major-RGB"`，物理量语义明确为 `quantity: "radiance"`，非余弦核卷积后 irradiance）。
- **Three.js r180 `WebGPURenderer` 消费规则（`webgpuConsumer`）**：解压后以 `DataTexture` 上传（`RGBAFormat`、`HalfFloatType`、`colorSpace = 'linear-srgb'`、`mapping = CubeUVReflectionMapping`、`flipY = false`、`generateMipmaps = false`、`minFilter = magFilter = LinearFilter`、`cubeUvTexelWidth = 1/768`、`cubeUvTexelHeight = 1/1024`、`cubeUvMaxMip = 8`）；**必须设置 `texture.isPMREMTexture = true` 且遵循 `forbidPMREMNode: true`**——**严禁**将此纹理直接挂入 `scene.environment` 或 `material.envMap` 经 r180 内置 `PMREMNode` 消费（因 `PMREMNode.setup` 会无条件执行 `uvNode.y.negate()` 导致光照上下倒置）；R3 必须通过自定义 TSL `environmentNode` 直接以世界方向调用 `textureCubeUV`（`orientation: "world-y-up"`、`samplingMode: "tsl-textureCubeUV-world-dir"`，不翻转 `sampleDir.y`），并在 R3 自动化断言 `+Y` 采样命中顶棚亮灯箱。

`manifest.v1.json` 记录每个产物的 `sha256/bytes/gzipBytes(仅GLB)/sourceHash/toolVersions/primitiveRole/vertexCount/triangleCount/textureDimensions/mipLevels/gpuFormat/sRGB` 及上述消费契约字段。所有 URL 必须为同源本地资源；禁止 CDN、远程字体、远程 HDR 或在线转码。

### 12.2 离线资产门禁（R2 阻断）与关联下游运行门禁（R3 / R5 阻断）

| 门禁 | 冻结阈值 | 阻断阶段 | 自动验证方法 |
| --- | --- | --- | --- |
| 车身GLB体积 | 原始 `.glb <= 600 KiB` 且 `gzip -9 <= 280 KiB` | R2-1 | 启用 `EXT_meshopt_compression` + `KHR_mesh_quantization`；精确字节数，`KiB = 1024` |
| 分件、变形区与表面附着件 | 9个命名核心车身网格（保留4个`envelope-*`名）+ `aZoneId ∈ 0..6`（7变形区，另冻结专用分区 `254`/`255`）；18处贴花与4处表面附着件全离线化 | R2-1 | 解析 GLB 节点/图元、`_ZONE_ID` 与 `_ZONE_WEIGHT`；后底板拉杆（双锚点 `zoneId=254`）、车鼻皮托管、侧箱/引擎盖百叶窗完成离线烘焙导出；`rear-wing-decal` 保持 `rear-wing-flap2` 活动襟翼局部节点坐标（`zoneId=255`） |
| 分类几何健康 | `closedShell` 源流形100%水密且 `signedVolume > 0`，导出0退化面、0倒置面、0跨轴撕裂UV；`decalPatch` 0投射漏点、0埋入；`detailMesh` 0退化面、0倒置面、切线正交且锚点误差达标 | R2-1 | `closedShell` 在分裂/量化前验水密半边配对与正体积，导出 `.glb` 验法向/切线单位有限、`dot(n_face, n_vert_avg) > 0` 与三平面同轴 UV；`decalPatch` 豁免闭合体积与外周边界配对，验 `rayMisses === 0`、朝外法向及相对量化宿主壳体的真实正净空（`quantizedBuriedVertices === 0`）；`detailMesh` 验实几何存在（4 类无绕过）、非零有限包围盒、0退化/倒置面、`max|N·T| <= 0.05` 及双锚点拉杆 `<= 0.5 mm` 读回误差 |
| 切线/分区属性 | MikkTSpace `TANGENT`、预分裂 `TEXCOORD_0`、`_ZONE_ID` (`aZoneId`) 齐全 | R2-1 | accessor 长度、原始类型/非归一化校验、`EXT_meshopt_compression` 与未压缩 `bufferView` 4字节对齐 stride/offset、`max|N·T| <= 0.05` 及 `aZoneId` 白名单（`0..6` 及 `254`/`255`）与节点一致断言 |
| Meshopt解码 | `< 5.0 ms` | R2-1 | 固定参考 runner 预热 `MeshoptDecoder` 后测 GLB 容器解析 + 顶点/索引缓冲区解码 `p95`，另报冷 decoder 首次值（不含 Three.js 场景对象分配与 GPU 上传） |
| 纹理与环境总量 | 全部 `.ktx2`（覆盖25项程序化贴图及新增碳纤维PBR通道）+ `studio-env` + `manifest <= 1,400 KiB` | R2-2 | 白名单递归求和精确磁盘字节（`KiB = 1024`），不含 `.glb`/decoder/WASM |
| LDR显存下降 | LDR `.ktx2` 同尺寸同 mip 相对 `RGBA8` 基线 `>= 65%` | R2-2 | 按标准桌面（`BC7/BC5/BC3/BC1`）与移动（`ASTC_4x4/ETC2`）目标压缩格式逐面逐 mip 独立查表求和；浮点 HDR `studio-env` 独立核算不混入 LDR `RGBA8` 分母；无硬件块压缩的虚拟化软件光栅环境豁免运行时压缩格式断言 |
| 编码选择 | 法向/高精刻度/字标图集用 `UASTC+Zstd`；漫反射用 `ETC1S` 或 `UASTC+Zstd` | R2-2 | KTX2 header/DFD/`supercompressionScheme`（ETC1S=`1` BasisLZ，UASTC+Zstd=`2` ZSTD）、POT/完整 mip 链、Zstd/BasisLZ 可解压性、DFD Alpha 与 `sampler.wrap` / `texelOrigin` / sRGB 双向断言；允许线性粗糙度/金属度/各向异性合并通道打包 |
| 可重复构建 | 两次产物 `SHA-256` 完全一致（且与仓库已提交资产目录一致，`17/17` 受控资产） | R2-1 / R2-2 / R5-3 | 仓库自带字体 + 纯 CPU 确定性烘焙 + 单线程确定性编码参数，在锁定 OS/架构下跨 Node `22.22.1` 与 `.nvmrc` `24.22.1` 双独立进程重建并硬阻断逐项比对已提交目录 **17/17 受控资产**（14 张 `.ktx2` + `fs01-2026-car.glb` + `studio-env.bin` + `manifest.v1.json`）`SHA-256` 100% 逐字节全等 |
| 参数矩阵变形与包络 | 合法尺寸下0接缝、0底板/翼柱穿模、0贴花埋入；内部悬架越界 `= 0` | R2-1（离线）/ R3-2（浏览器） | R2-1 离线遍历 81 组尺寸矩阵并同步对烘焙量化读回 GLB 执行变形对拍，断言 `rearBodyGapMm === 0`、`rearWingPylonOverlapMm === 0`、`floorWheelPenetrations === 0`（含 `0°/±18°` 转向）、`floorStayMisses === 0`、`rearWingDecalMaxErrMm <= 0.5`、`rearFloorStaysMaxErrMm <= 0.5`、`quantizedDecalBuriedVertices === 0`、`bargeboardMaxAbsZ <= frontWingMaxAbsZ + 1e-4`；内部悬架 `outside === 0` 浏览器 `scene probe` 于 R3-2 阻断 |
| 零运行时烘焙 | `packages/renderer` 3D 场景纹理上传 `canvas2dTextureUploads === 0` 且首屏启动期 3D 贴图烘焙 `Canvas2D === 0`；首帧运行时 `PMREM = 0`；`buildCar/updateDims Raycaster = 0` | R3-1 / R3-2 / R4-1 | Playwright `initScript` / 渲染器探针精确统计 3D 贴图/材质上传路径（明确豁免 UI 工程截图海报导出 `exportScreenshot`、非 3D 贴图用途的 2D 图表/文字层如 `#kinematicsCanvas` 或示波器文字图集，以及按需诊断探针 `sceneProbe` / `suspensionPackagingProbe` 与交互拾取射线） |
| 断网离线运行 | warmed PWA 和 Tauri 断网核心功能可用 | R5-1 / R5-2 | Web 端在 `fs01-app-ready` 后完成 SW 预缓存，阻断外网状态下离线 `reload` 核心功能可用；Tauri 桌面端禁用 SW、阻断外网独立启动冒烟通过（按宿主实际能力自适应 `webgpu/webgl2` 与 `shared/transferable`） |

未通过 R2 阻断校验的资产不得入库。修改建模或贴图烘焙脚本必须重跑完整离线验证；常规 CI 可消费受控产物和纯 Node/WASM 解码器。

## 13. 性能、加载和质量门禁（`v0.12` 现行真值校准）

绝对耗时门禁只在固定版本、固定电源策略的参考runner作为merge gate。报告必须含CPU/物理核、内存、OS、浏览器、GPU/driver、DPR、分辨率、构建hash和节流状态。除冷启动外先预热至少30轮；未明确统计量的耗时按p95，并同时报告中位数和最大值。**软光栅与无头单屏分级验证规则（v5.3 / v5.4）**：在无实体 GPU 的 CI / WSL2 软件光栅环境（浏览器 `SwiftShader` 或桌面端 `xvfb` / `llvmpipe` / `lavapipe` / `WARP`）下，诚实标记 `DEFERRED_NO_HW_GPU` 豁免依赖硬件光栅的墙钟 `rAF` 间隔与 Web/Tauri `fs01-app-ready`（及无实体显示服务器下的进程冷启）绝对墙钟耗时，无头单屏环境同步豁免独立副屏窗口的并发墙钟 `rAF` 帧率；但仍强制拦截纯 CPU 数据准备耗时、主线程 `long task (> 50 ms) === 0`、零泄漏、协议一致与数值对拍。

| 维度 | 冻结门禁 | 自动验证定义 |
| --- | --- | --- |
| WASM体积 | 单包 `wasm-opt -Oz` 后 `gzip -9 <= 512 KiB`（`524,288 B`）；`v0.12` 实测约 `215 KiB`（`~220 KB`） | 确定性 `gzip -9 -cn <` 计最终 `.wasm` 字节，`crates/fs01-wasm/build.sh` 超限硬阻断（含 30 项自检、`FS02`/`FS01RPL6` 编解码、可行域截面、`staticFeatures` 与 2D 扫掠） |
| Web TTI（两级） | ① `fs01-shell-ready`：本地/高速网冷启动 `p95 <= 220 ms`；② `fs01-app-ready`：实体 GPU 参考机冷启动 `<= 600 ms`、热缓存重载 `<= 250 ms` | ① `navigationStart` 至 SolidJS 工作台可交互 + `PhysicsWorker` `BackendReady`；② 至 14 张 `.ktx2`（`17/17` 受控资产）转码 + WebGPU 首帧 TSL 编译输出首个有效 3D 帧（无头 `SwiftShader` 标记 `DEFERRED_NO_HW_GPU` 豁免绝对冷启耗时） |
| Tauri TTI（两级） | ① `fs01-shell-ready`：实体参考机独立进程 `spawn` 冷启动 `p95 <= 450 ms`；② `fs01-app-ready`：实体 GPU 参考机独立进程 `spawn` 冷启动 `p95 <= 950 ms`、热驱动缓存进程重启 `p95 <= 650 ms` | 至少 10 轮独立进程 `spawn` 按 nearest-rank `p95` 阻断（另报 `median`/`max`）；无实体 GPU 的 CI / WSL2（`xvfb` / `llvmpipe` / `WARP`）标记 `DEFERRED_NO_HW_GPU` 豁免绝对墙钟耗时，仍强核双里程碑就绪与 0 错误 |
| 原生单子步 | 500 Hz全链路 `<= 2.5 μs` | 固定golden，预热后>=100,000步，测完整step |
| WASM Worker单子步 | `<= 5.0 μs`，主线程物理占用 `0 ms` | Worker performance.now；主线程trace无evaluate/integrate |
| 8核原生扫掠 | 32×32、6 s、1024×3000步 `<= 850 ms`（6C/12T参考机）/ `<= 750 ms`（8P核） | §10.2标量保序工作量；含调度/trim/统计，不含Parquet写盘 |
| Web扫掠 | ① 纯 `SweepWorkerPool` 4-Worker 内核基准：`<= 2,200 ms` 且 `droppedFrames === 0`；② R4-3 完整 3D 工作台并发：6C/12T 实体 GPU 参考机 `<= 2,800 ms`、前台 `rAF p95 <= 20.0 ms`、`long task === 0`（`> 33.4 ms` 偶发帧 `<= 2` 帧） | ① `test-wasm-browser.mjs` 标量保序基准；② 完整工作台允许自适应 3-Worker 为前台 3D 留核；无头 `SwiftShader` 仅核功能正确性与主线程 `long task === 0`（`DEFERRED_NO_HW_GPU` 豁免墙钟帧率） |
| GLB解码 | `< 5 ms` | §12.2方法（GLB解析+Meshopt缓冲区解码p95，R2-1阻断） |
| 常态/剖视Draw Calls | `<= 28` | renderer.info或等效pass统计，阴影/后处理另列 |
| 参数化几何CPU重建 | `0 ms`、`0`次rebuild | builder计数不增加，只更新<16 float uniform |
| GPU帧 | 1080p/1440p `<= 3.5 ms` | timestamp query，Balanced参考档 |
| 主线程UI | 纯遥测 Signal 同步段 `median <= 0.15 ms`、`p95 <= 0.35 ms` | 仅计 `performance.mark('fs01-ui-telemetry-start/end')` 包裹的纯主线程 Signal 脚本段（不含 3D 渲染、示波器绘制与异步 Layout），预热 30 帧后采 300 帧，另报 `p99`/`max` 供诊断 |
| 示波器 | 6,000 帧满缓冲 + A/B 缩放拖动：单帧 CPU 提交 `p95 <= 2.0 ms`（有硬件 GPU 时间戳时 GPU `p95 <= 1.5 ms`）、`long task === 0`、实体 GPU 维持原生刷新率 | 实体 GPU 参考机：`60 Hz` 屏 `rAF p95 <= 18.5 ms`、`120 Hz` VSync 屏单列 `rAF p95 <= 9.5 ms`；无头 `SwiftShader` 标记 `DEFERRED_NO_HW_GPU` 仅核单帧纯 CPU 数据准备耗时与 `long task === 0`；大文件导入/导出在 Worker 异步处理，主线程单任务阻塞 `< 50 ms` |
| 生命周期 | 20次destroy/rebuild泄漏 `= 0`，20→60轮斜率 `< 512 B/轮` | 几何、材质、纹理、RenderTarget、Worker、Client、DOM/listener和buffer增量===0；禁ResourceTiming干扰后双次GC堆斜率<512 B/轮且波动<=64 KiB；常规命令缓存 `<= 128` 条（`replayOpen`/`replayExport`/`replaySeries`/`sweepRegisterResult`/`sweepCellFast` 旁路缓存，二进制载荷强制 `Transferable`） |
| 画质档位 | 4 档内置画质（`performance` / `balanced` / `high` / `extreme`）+ `custom` | `packages/protocol/src/graphics.ts` 与 `packages/renderer/src/engine.ts` 单源同步阴影分辨率、抗锯齿、GTAO 与几何档位 |
| 桌面安装包 | 单架构系统 WebView 原生安装包 `<= 80 MB`（`80,000,000 B`） | 考核启用 `strip = "symbols"` 后的 Linux `.deb`/`.rpm`、Windows NSIS `-setup.exe`、macOS 单架构 `.dmg`（`MB = 1,000,000`）；显式排除捆绑完整 WebKitGTK 运行时的 Linux `.AppImage` 与双架构 Universal 包；默认生产包严禁包含 `fs01_finish_smoke` 后门符号；由 `tools/verify-desktop-bundle.mjs` 与 `tools/verify-r5-desktop.mjs` 自动阻断 |
| 数值正确性 | L1 Wolfram 离线真值 + L2 渐近自洽 + L3 `golden/canonical-v1` 四宿主 `FS02` `SHA-256` 逐字节全等 100% PASS | `fs01-parity-cli` 串行执行 `verify-l1-truth`、`verify-l2-consistency`、`verify-l3-canonical`（基于 `crates/fs01-parity-cli/golden/canonical-v1/`，已正式替代退役的 `golden/v0.8.0`）与 `verify-sweep`，并与 Node WASM、Browser Worker WASM 及 Tauri Native 逐字节对拍 |

“主线程物理0 ms”不包括视图读取和recycle；“0 ms几何重建”指重建没有发生。

## 14. 自动契约验证、变更程序与已知边界

### 14.1 必须实现的静态/动态验证

1. **布局解析器**：核心index 0..143、byte=index×8、n求和144、末字节1151；扩展0..29、求和30、末字节239；原174字段无重复/遗漏。
2. **Rust/TS静态断言**：size/align、字段offset、数组stride、reserved bits、enum值和公开TS类型serde映射。
3. **二进制golden**：固定非对称帧在Rust/WASM/TS导出的1392 B一致；非法enum、不安全revision和未允许NaN失败。
4. **SAB定向交错与压力测试**：除>=100,000次随机让帧外，必须用barrier/模型检查强制覆盖：(a)消费者读旧p后，producer发布q并已开始重写p，再执行消费者claim；(b)producer完成重写并以新serial再次发布同一个p后才让消费者复查；(c)复查成功后producer发布q，已claim的p必须保持不变；(d)claim与复查之间改变epoch；(e)旧槽释放和新槽claim交错。任一不当持有都必须清为-1n且payload读取次数为0；验证无撕裂、无半对、无重复所有权。
5. **Transferable压力测试**：允许每次接收重建视图，检查稳态backing store始终只有两对；发送侧detached视图访问必须被守卫拒绝，不得复用。
6. **WASM grow测试**：在snapshot、replayOpen/seek、scratch、CBOR、import和sweep导出中分别注入memory.grow，验证返回前全部内部视图刷新且外部传输槽identity不变；热循环grow必须E_INTERNAL。
7. **迁移golden**：逐键v3优先、混合版本、损坏v3只读恢复且不覆盖、v2扁平condition/view和全部§2.7用例，在兼容适配器、Rust和TS中结果一致。
8. **快照/回放**：逐字段覆盖currentInput/inputEventSeq、solverFailureSteps、rackSlope、previousVisual、scheduler.advanceCarry和制动温度；6000帧回卷、随机seek和close后live逐位一致。文件round-trip验证每个envelope的core+extension、ordinal/segment、时间、stepCount、revisions、激励/脉冲运行态及三个hash路径；从initialInput重放inputEvents，逐快照核对currentInput，并覆盖普通input、stop、trimApply、手动reset和自动reset-loop的新段基线。A/B还须测试相同初始hash但窗口起点currentInput不同、窗口内事件流不同均拒绝叠图。
9. **扫掠一致性**：遍历全部17个允许path，越界轴和excitation.startTime!=0不得clamp/rebase；验证非法短时长、非整数步、非整数采样和tail越界均E_SWEEP_INVALID。小网格验证索引/取消/失败格，再运行32×32性能档；6 s必须恰好3000步/600样本。套用测试分别验证：① 前台实时推进 `stepCount` 或改变实时 `currentInput` 后（`spec/setup/condition` 未改），`sweepApply` 原子成功且单次实跑与该格逐位一致；② 注入 `configure` 变更 `spec/setup/condition` 或 `revisions`/`physicsConfigHash` 过期时，严格返回 `E_STALE_REVISION` 且当前车逐位不变。
10. **热模型**：无制动温升为0，实际appliedBrake与轮速决定非负功率，前后冷却速度项正确，暂停/纯评估/seek不推进，reset/trim回20°C，限幅和有限性通过；开关showBrakeGlow前后温度序列逐位一致且物理轨迹不变。
11. 自动化验证命令归口为 `cargo test --workspace --locked`、`cargo run --release -p fs01-parity-cli`、`pnpm -r typecheck`、`pnpm -r test`（含 `packages/protocol/test/contract-drift.test.ts` 与 `packages/asset-pipeline/test/contract-drift.test.mjs` 双漂移守卫）、`npm run ci:r2`、`npm run ci:r3` 与 `npm run ci:r4`（在 `R5-3` 归档旧单页构建链前同时保持 `npm run build:check`、`npm run ci:node`、`npm run ci:browser` 与 `npm run audit:baseline` 绿灯；`R5-3` 切换归档后退役旧单页脚本链，由 `fs01-parity-cli` 静态 `golden/v0.8.0` 对拍与 `ci:r2/r3/r4/r5` 统一承接）。

### 14.2 冻结后的修改

任何字段、顺序、单位、默认、枚举、位、revision、buffer所有权、快照语义、扫掠索引或门禁变化，先新增更高版本契约和迁移，再改代码。只允许修正不改变字节和数值语义的文档错误。

### 14.3 与主册的明确解释和剩余风险

1. **174对144**由144核心+30扩展解决，总遥测仍174项；若要求所有遥测只能一个1152 B分配，则必须先修订主册。
2. **普通WASM直接Transferable不可行**，Worker内1392 B拷贝是基线；零拷贝限定为主线程SAB读取和Transferable所有权移交。
3. **绝对性能依赖固定硬件（v5.1 勘误校准）**，§0 严格标量求值顺序下 `3,072,000 × 2.5 μs / 8 = 960 ms` 与早期 `150 ms` / `600 ms` 存在算术冲突；标量保序合并门禁校准为 6C/12T 参考机 8 线程原生扫掠 `<= 850 ms`（8P 核 `<= 750 ms`）、Web 4-Worker Pool `<= 2200 ms`，生命周期门禁以确定性对象/句柄零增长配合清除 ResourceTiming 干扰后的多轮双次 GC 堆斜率（`< 512 B/轮`）及单会话缓存上限（`<= 128`）校验。
4. **v0.8快照并非完整检查点**；v5显式补入solverFailureSteps、rackSlope、previousVisual、scheduler和制动温度，回放不能只用144/30显示帧恢复积分。
5. **历史文档与v0.8源码有旧值差异**，迁移以3ef35ad源码和本文为准，不能回退旧几何或旧heavyBrake时长。
6. **离线资产预算、拓扑分类与阶段门禁归属（v5.2 / R2-0 校准；R2.1 消费协议补全）**：`v0.8.0` 无 UV/切线/贴花的 9 分件裸 `deflate` 资产已为 `154.27 KiB`，且 `EXT_meshopt_compression` 不含熵编码，补齐三平面分裂 UV、MikkTSpace 切线、`aZoneId`、18 处贴花与 4 处表面附着件后，车身 `.glb` 校准为原始 `<= 600 KiB` 且 `gzip -9 <= 280 KiB`；全仓 25 项程序化贴图离线化（含 POT 拉花图集与通道合并）加确定性压缩软灯箱环境包与 `manifest.v1.json` 总预算校准为 `<= 1,400 KiB`；几何健康区分 `closedShell` 闭合流形、`decalPatch` 开放贴花片与 `detailMesh` 附着件；R2.1 进一步在 §12.1/§12.2 冻结 `studio-env.bin` 二进制线协议与 WebGPU `PMREMNode` 消费规则、`KHR_mesh_quantization` 前置解量化、三类 `uvQuantization`、`deformTangent`、专用分区 `254`/`255`、碳纤维 PBR/法线约定以及百叶窗 `bodyRearBridge` 连续拉伸边界（`<= 7.0 mm`），不改变任何已冻结的体积、显存或解码耗时门限；浏览器零启动烘焙/内部悬架包络与 PWA/Tauri 断网门禁分别归口 R3 与 R5 阻断，确保 R2 纯离线独立闭环。
7. **R4 通道扩充、实态扫掠解耦与定量门禁校准（v5.3 / R4-0 校准，依据 `docs/review/r4/r4-gate-review-2026-12-01.md` `R4-G01`–`R4-G08`）**：① 扩充 `PhysicsBackend` 与 Worker 协议增补 `setPlaybackRate`、`drainTelemetrySamples`（固定 72-f64 布局、6,000 帧无损环）、`exportReplay`、`readReplaySeries`、`runSelfTests`（30 项自检）及 `BackendReady`/`ConfigAck` 附带的 `staticFeatures`（含 `levelLoads` 与 `±30 mm` `suspKinematicsSweep`），避免主线程执行任何物理计算并消除 `0.05×–2×` 倍速下 `100 Hz` 丢帧；② 规定 `.fs01replay` 编解码与 `.csv` 导出全程在 Worker 异步完成，支持可选确定性 RFC 1952 `gzip`（`0x1f 0x8b`）与原始 `FS01RPL5` 双格式无歧义互通，大载荷二进制消息强制走 `Transferable` 并绕过 `MAX_CACHED_RESPONSES = 128` 响应缓存；③ 解耦 `SweepRequestV1.base.input` 与前台实时步数/输入锁，使扫掠期间前台实时仿真可自由运行且 `sweepApply` 仅校验 `revisions` + `physicsConfigHash` + `spec/setup/condition` 未变；④ 明确 `Canvas2D === 0` 作用域仅限 3D 场景纹理烘焙/上传路径，按硬件物理下限校准 `.wasm` 体积（`<= 144 KiB` / 备选 `120+48 KiB`）、两级 Web TTI、纯遥测 Signal 段、示波器单帧提交预算、完整工作台并发扫掠及 `SwiftShader` `DEFERRED_NO_HW_GPU` 软光栅分级豁免规则。
8. **R5 桌面混合宿主、离线边界、旧链切换与定量门禁校准（v5.4 / R5-0 校准，依据 `docs/review/r5/r5-gate-review-2026-12-02.md` `R5-G01`–`R5-G08`）**：① 消除 `Tauri TTI <= 300 ms`（含 10 次 `max`）相对 Web `fs01-app-ready <= 600 ms` 的跨端倒挂，叠加 OS 进程与多进程系统 WebView 冷拉起开销校准为两级 `p95`（`shell-ready <= 450 ms` / 实体 GPU `app-ready` 冷启 `<= 950 ms`、热重启 `<= 650 ms`），并将无实体 GPU 的桌面 `xvfb/llvmpipe/WARP` 与单屏副窗并发帧率纳入 `DEFERRED_NO_HW_GPU` 豁免；② 鉴于 Linux `.AppImage` 捆绑完整 WebKitGTK 运行时（空壳 `75–95 MB`）及 `arrow/parquet` + `4.77 MB` 高熵压缩前端资产的物理下限，桌面体积门禁精确限定为启用 `strip = "symbols"` 后的单架构系统 WebView 原生安装包 `<= 15 MB`（`15,000,000 B`）；③ 针对 Linux `webkit2gtk` / macOS `WKWebView`（JavaScriptCore 系统 `libm`）与原生 `rayon`（内置 V8 `fdlibm`）的 `1–2 ULP` 平台差异，为 `sweepRegisterResult` 增补 `crossBackend` 标记使 `tauri-hybrid` 下 `sweepApply` 复核对齐 §10.3 `< 1e-6` 容差（同后端维持 `0 ULP` `to_bits()`），并将单包 WASM 上限微调至 `gzip <= 148 KiB`（`151,552 B`）消除 `517 B` 临界悬崖；④ 明确原生文件“打开”仅限 `.fs01replay`/`.json`、“保存”覆盖 `6,000` 帧 `.fs01replay`/`.csv` 与扫掠网格 `.parquet`，独立副屏示波坞跨窗波形同步强制走 `InvokeBody::Raw` + 二进制 `ipc::Channel`（禁大数组 JSON `emit`），PWA Service Worker 延迟至 `fs01-app-ready` 后空闲注册且在 Tauri 宿主下禁用；⑤ 解除 `R5-3` 三重自锁：归档 `src/js/*` 前先行内聚 `asset-pipeline` 造型/贴图源并解耦 `browser-runner.mjs`，切换锁版本确定性 WASM `zlib` 时允许一次性受控重刷 `studio-env.bin` 与 `manifest.v1.json` 哈希（强锁 `.glb` 原始字节与 20 张 `.ktx2` 共 21 项二进制 `SHA-256` 100% 不变），并在归档后以 `fs01-parity-cli` 静态 `golden/v0.8.0` 对拍与 `ci:r2/r3/r4/r5` 正式替代旧单页 `ci:node/ci:browser/bench`。

## 15. `v0.9.0`（v6 向后兼容扩展）冻结协议（M0.2）

本章定义 `v0.9.0` 桌面实验台与多维动力学分析新增的跨语言共享协议类型。所有扩展均严格向后兼容 `v5`：当 `InputV3.program` 缺省或为 `null` 时，物理内核与默认 `golden/v0.8.0` 基线保持 `0` 分歧；`Venue` 枚举继续保留 `rig | provingGround` 供底层物理核、自检与旧存档无损反序列化。

### 15.1 11 个逻辑可调子系统（`SubsystemId` 与 `SpecV3 + SetupV3` 100% 覆盖分区）

`SpecV3`（13 字段）与 `SetupV3`（18 字段）共 31 项整车参数被无重无漏划分为 11 个逻辑子系统，供 3D 实验台 17-OBB 解析拾取、`SetupTabsController` 按需标签页与 `SketchPlateRegistry` 手稿映射共享唯一真值：

| `SubsystemId` | 图号 | `spec` 字段 | `setup` 字段 |
| --- | --- | --- | --- |
| `chassisAndDrivetrain` | `S01` | `chassisPreset, wheelbase, trackFront, trackRear, inertiaScale, maxDriveTorque` | — |
| `frontTorsion` | `S02` | — | `wheelRateF` |
| `rearTorsion` | `S03` | — | `wheelRateR` |
| `frontArb` | `S04` | — | `arbFront` |
| `rearArb` | `S05` | — | `arbRear` |
| `frontDamper` | `S06` | — | `dampingF` |
| `rearDamper` | `S07` | — | `dampingR` |
| `rideAndBumpStop` | `S08` | — | `rideHeightF, rideHeightR, bumpStopGapF, bumpStopGapR` |
| `aeroWings` | `S09` | `aeroRefClA, aeroRefCdA` | `aeroLevel, aeroBalance` |
| `massAndCg` | `S10` | `dryMass` | `fuelMass, frontWeightPct, cgHeight, cgLateral` |
| `brakesAndTires` | `S11` | `wheelRadius, tireWidthF, tireWidthR, maxBrakeTorque` | `tireCompound, brakeBias` |

```ts
export type SubsystemId =
  | 'chassisAndDrivetrain'
  | 'frontTorsion'
  | 'rearTorsion'
  | 'frontArb'
  | 'rearArb'
  | 'frontDamper'
  | 'rearDamper'
  | 'rideAndBumpStop'
  | 'aeroWings'
  | 'massAndCg'
  | 'brakesAndTires';

export type SubsystemCategory = 'chassis' | 'suspension' | 'aero' | 'mass' | 'brakesAndTires';
export type SpecFieldPath = `spec.${keyof SpecV3}`;
export type SetupFieldPath = `setup.${keyof SetupV3}`;
export type SubsystemFieldPath = SpecFieldPath | SetupFieldPath;

export interface SubsystemMetadata {
  readonly id: SubsystemId;
  readonly code: string;
  readonly category: SubsystemCategory;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly shortLabelZh: string;
  readonly specFields: readonly (keyof SpecV3)[];
  readonly setupFields: readonly (keyof SetupV3)[];
  readonly fieldPaths: readonly SubsystemFieldPath[];
}
```

### 15.2 分段波形与四通道可叠加边界激励程序（`PiecewiseCurveV1` / `ExcitationProgramV1`）

四大边界通道全部独立可空（`null` 表示保持稳态基线值）；角点数组严格按 `[FL, FR, RL, RR]` 排序；`road` 单位为 `mm`，`grip` 为无量纲倍率（默认 `1.0`，范围 `[0.05, 2.0]`），`aero.clScale` 为下压力倍率（默认 `1.0`，范围 `[0, 2.5]`），`aero.copDeltaPct` 为前轴压力中心动态偏移百分点（默认 `0.0`，范围 `[-25, 25]`），`driver` 对应 `steerDeg`（`[-18, 18]`°）、`throttle`（`[0, 1]`）与 `brake`（`[0, 1]`）。

```ts
export type CurveSegmentKind = 'smooth' | 'linear' | 'bump' | 'sawtooth' | 'chirp';
export type ExcitationDomain = 'distance_x' | 'time_t';
export type WheelDispatchMode = 'all' | 'left' | 'right' | 'antiPhase' | 'independent';

export interface CurveKeyframeV1 {
  x: number;
  y: number;
}

export interface CurveSegmentV1 {
  kind: CurveSegmentKind;
  amplitude?: number;
  cycles?: number;
  freqStart?: number;
  freqEnd?: number;
}

export interface PiecewiseCurveV1 {
  keyframes: CurveKeyframeV1[];
  segments: CurveSegmentV1[];
  clampOutside?: boolean;
}

export interface RoadHeightChannelV1 {
  dispatchMode?: WheelDispatchMode;
  corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
}

export interface DecoupledGripChannelV1 {
  dispatchMode?: WheelDispatchMode;
  corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
}

export interface AeroDisturbanceChannelV1 {
  clScale: PiecewiseCurveV1 | null;
  copDeltaPct: PiecewiseCurveV1 | null;
}

export interface DriverInputChannelV1 {
  steerDeg: PiecewiseCurveV1 | null;
  throttle: PiecewiseCurveV1 | null;
  brake: PiecewiseCurveV1 | null;
}

export interface ExcitationProgramV1 {
  version: 1;
  domain: ExcitationDomain;
  startTime: number | null;
  span: number;
  tailDurationS: number;
  road: RoadHeightChannelV1 | null;
  grip: DecoupledGripChannelV1 | null;
  aero: AeroDisturbanceChannelV1 | null;
  driver: DriverInputChannelV1 | null;
}
```

### 15.3 失控包线诊断（`DepartureDiagnosisV1`）与遥测标志位 `bits 6..8`

遥测记录 `flags`（列 `4`）高位 `bits 6..8` 固定编码 `departureCode`：`0 = none`、`1 = wheel_lockup`、`2 = rear_oversteer_spin`、`3 = front_understeer_plough`、`4 = bottoming_instability`。完整诊断摘要可附加于 `ManeuverSummaryV1.departure`：

```ts
export type DepartureKind =
  | 'none'
  | 'wheel_lockup'
  | 'rear_oversteer_spin'
  | 'front_understeer_plough'
  | 'bottoming_instability';

export interface DepartureDiagnosisV1 {
  kind: DepartureKind;
  triggerTimeS: number | null;
  triggerDistanceM: number | null;
  wheel: 'FL' | 'FR' | 'RL' | 'RR' | null;
  reason: string;
  detail: string | null;
}
```

### 15.4 桌面工作站图形画质协议（`GraphicsSettingsV1`）

面向桌面 WebGPU 宿主的图形画质设置契约，支持 `50%–200%` 超采样（运行时由渲染器读取 `device.limits.maxTextureDimension2D` 动态钳制）、PassNode 抗锯齿、标准/高精倒角几何、`1K–8K` 台架阴影、GTAO 分级、物理 Bloom 强度与高刷 VSync/帧率上限控制：

```ts
export type GraphicsPresetTier = 'performance' | 'balanced' | 'high' | 'extreme' | 'custom';
export type AntiAliasingMode = 'off' | 'smaa' | 'msaa_smaa';
export type GeometryTier = 'standard' | 'highPoly';
export type ShadowResolution = 1024 | 2048 | 4096 | 8192;
export type GtaoTier = 'off' | 'half_16' | 'full_16' | 'full_32';
export type FpsCapMode = 'vsync' | '60' | '120' | '144' | '240' | 'uncapped';

export interface GraphicsSettingsV1 {
  preset: GraphicsPresetTier;
  renderScalePct: number;
  antiAliasing: AntiAliasingMode;
  geometryTier: GeometryTier;
  shadowResolution: ShadowResolution;
  gtaoTier: GtaoTier;
  bloomIntensity: number;
  fpsCap: FpsCapMode;
}
```

---

## 16. `v0.10.0` 双状态机、`EpisodeBundleV1`（`FS02`）与帧间插值冻结协议（M0）

本章冻结 `v0.10.0` 双状态机解耦（状态机 A 物理周期求解器 `PhysicsEpisodeMachine` + 状态机 B 纯只读 3D 观测器 `ViewportObserverMachine` + 主线程统一时间游标 `TimelineTransportController`）所需的纯二进制轨迹容器、帧间插值规则与共享跨线程契约。所有既有 `144+30` 渲染帧偏移（§4、§5）与 `84 × f64` 100 Hz 遥测偏移（§9.2.2）**100% 冻结不变**。

### 16.1 `EpisodeBundleV1` 纯二进制容器规范（Magic `FS02`，8 字节对齐，小端序）

`FS02` 容器由 Web WASM Worker 与 Tauri v2 原生 `rayon` 宿主共享同一套二进制布局，同时承载单车实验（`trackCount = 1`）与多预设对比（`trackCount = 2..4`），以及稳态配平（`mode = 'steady_trim'`, `sampleCount = 1`, `totalDurationS = 0`）、动态周期（`mode = 'dynamic'`, `sampleCount ∈ [1, 6001]`）与外部 `.fs01replay` 只读快照导入（`sourceKind = 'imported-file'`）。

#### 固定二进制文件头（`48 B`，`12 × u32` 小端序，8 字节对齐）

| 字段 | byte offset | 大小 | 类型 | 规范值与不变量 |
| --- | --- | ---: | --- | --- |
| `magic` | 0..3 | 4 | `[u8; 4]` / `u32 LE` | ASCII `"FS02"`（`[0x46, 0x53, 0x30, 0x32]`，LE `0x32305346`） |
| `version` | 4..7 | 4 | `u32 LE` | `1`（更高或非 `1` 版本返回 `E_PROTOCOL_VERSION`） |
| `trackCount` | 8..11 | 4 | `u32 LE` | `1..=4`（兼容单车与 2–4 套预设对比） |
| `frameStride` | 12..15 | 4 | `u32 LE` | `174`（`CORE 144 + EXTENSION 30`） |
| `telemetryStride` | 16..19 | 4 | `u32 LE` | `84`（`TELEMETRY_SAMPLE_V6_WORD_COUNT`） |
| `sampleHz` | 20..23 | 4 | `u32 LE` | `100`（100 Hz 固定采样率） |
| `stepHz` | 24..27 | 4 | `u32 LE` | `500 \| 1000 \| 2000` |
| `flags` | 28..31 | 4 | `u32 LE` | `bit 0`: `mode`（`0 = steady_trim`, `1 = dynamic`）；`bit 1`: `sourceKind`（`0 = live-experiment`, `1 = imported-file`）；`bits 2..31`: 保留位 MUST 写 `0` |
| `metaJsonByteLength` | 32..35 | 4 | `u32 LE` | UTF-8 JSON 元数据区精确字节数（`> 0`） |
| `payloadByteOffset` | 36..39 | 4 | `u32 LE` | `((48 + metaJsonByteLength + 7) & !7)`，严格 8 字节对齐 |
| `totalFrameWords` | 40..43 | 4 | `u32 LE` | `∑ track[i].sampleCount × 174` |
| `totalTelemetryWords` | 44..47 | 4 | `u32 LE` | `∑ track[i].sampleCount × 84` |

#### 分段排列、对齐填充与零拷贝不变量

1. **`[48 .. 48 + metaJsonByteLength)`**：合法 UTF-8 编码的 `EpisodeBundleMetaV1` JSON 文本（小驼峰字段名，零浮点大数组；Rust 侧沿用零 serde `JsonWriter` 输出）。`meta.mode`、`meta.sourceKind`、`meta.stepHz`、`meta.sampleHz`、`meta.tracks.length` MUST 与二进制文件头严格一致。
2. **`[48 + metaJsonByteLength .. payloadByteOffset)`**：`0..7` 字节对齐填充区，**所有填充字节 MUST 为 `0x00`**；解码器遇非零填充立即拒绝（`E_BAD_MESSAGE`）。
3. **`[payloadByteOffset .. totalBytes)`**：连续小端 IEEE-754 binary64 数值载荷区，总字节数严格等于 `payloadByteOffset + (totalFrameWords + totalTelemetryWords) × 8`（禁止截断或尾部冗余字节）。按 Track 下标 `i = 0 .. trackCount - 1` 顺序连续紧排：
   - Track `i` 的 `framesF64`：起始词偏移 `frameWordOffset`（相对 `payloadByteOffset`，单位 `f64` 词 = 8 B），长度 `sampleCount_i × 174` 词；每采样点 `k` 为 `144` 词 `Core` + `30` 词 `Extension`；
   - 紧随其后为 Track `i` 的 `telemetryF64`：起始词偏移 `telemetryWordOffset = frameWordOffset + sampleCount_i × 174`，长度 `sampleCount_i × 84` 词（`TELEMETRY_SAMPLE_V6_LAYOUT`）；
   - 下一条 Track 紧接在 `telemetryWordOffset + sampleCount_i × 84` 开始，无间隙、无重叠，Track `id` 在容器内唯一且非空。
4. **零拷贝与非法输入拒绝规则**：
   - 解码器直接以 `new Float64Array(buffer, baseOffset + payloadByteOffset + wordOffset * 8, wordLen)` 创建零拷贝子视图（大端宿主回退按小端 `DataView` 读出）；
   - 若输入为 `Uint8Array` 且 `input.byteOffset % 8 !== 0`（无法构造 8 字节对齐零拷贝 `Float64Array` 视图），或 backing buffer 已 detached，或 `payloadByteOffset % 8 !== 0`，或 `sampleCount > 6001`，或 `steady_trim` 且无 `failureReason` 时 `sampleCount !== 1`，或 `divergedAtSample` 超出 `[0, sampleCount]`，MUST 立即抛出 `ProtocolException`（`E_BUFFER_DETACHED` / `E_PROTOCOL_VERSION` / `E_BAD_MESSAGE`）。

### 16.2 零分配帧间姿态插值规范（`evaluateEpisodeFrameAtTime`）

主线程时间游标通过纯函数 `evaluateEpisodeFrameAtTime(framesF64, sampleCount, sampleHz, tSec, snapToSample, outCore, outExt)` 直接写入调用方预分配的 `outCore (144 × f64)` 与 `outExt (30 × f64)`，**热路径严格零堆分配**（禁止 `new Float64Array` / `subarray` / 临时对象）：

1. **边界钳制与定格吸附**：
   - `sampleCount === 1`、`Number.isNaN(tSec)`、`tSec <= 0`（含 `-Infinity`）→ 原样整帧拷贝第 `0` 样本；
   - `tSec >= (sampleCount - 1) / sampleHz`（含 `+Infinity`）→ 原样整帧拷贝第 `sampleCount - 1` 样本；
   - `snapToSample === true` → 原样整帧拷贝最近样本 `clamp(Math.round(tSec * sampleHz), 0, sampleCount - 1)`；
   - `snapToSample === false` 且 `|tSec * sampleHz - Math.round(tSec * sampleHz)| <= 1e-11` → 原样整帧拷贝该整数样本（消除 `29 / 100 * 100` 类浮点舍入导致离散标志位退格及 `0 * NaN` 污染）。
2. **离散/枚举/版本号字段（MUST 保持左端 `idx0` 原值，严禁插值）**：
   - Core `[0]` `frame_seq`（`readFrameHeader` 强校验安全正整数）
   - Core `[2]` `geometry_revision`
   - Core `[3]` `setup_revision`
   - Core `[4]` `solver_flags`
   - Core `[134..137]` `tire_status_code[0..3]`
   - Extension `[0..29]` 无离散字段。
3. **最短弧归一化四元数插值 `nlerp`（`[w, x, y, z]`，当 `dot(a, b) < 0` 时对 `b` 取反后线性混合并单位化）**：
   - Core `[8..11]` `body_quat`
   - Core `[34..37]` `wheel_quat[0]`（FL）
   - Core `[38..41]` `wheel_quat[1]`（FR）
   - Core `[42..45]` `wheel_quat[2]`（RL）
   - Core `[46..49]` `wheel_quat[3]`（RR）
4. **跨 `±180°` 最短角插值与 `NaN` 容忍字段**：
   - Extension `[6..8]` `euler_deg[0..2]`（`[roll, pitch, yaw]`）按 `(-180, 180]` 最短角差插值并规约回 `(-180, 180]`；`wheel_angle[4]` 为累计连续转角，保持普通线性 `lerp`。
   - 其余连续物理量执行 `va + (vb - va) * alpha`；对允许 quiet `NaN` 的诊断槽（Core `motion_ratio[4]` `[86..89]` 与 Extension `rocker_residual_mm[4]` `[13..16]`，成对帧 `[86..89]` 与 `[157..160]`）及任意非有限端点，任一端非有限时保持左端 `va` 不传播污染。

### 16.3 双状态机、激励激活判定与 Worker 分片求解共享契约

- **纯函数 `hasActiveExcitation(program)`**：当且仅当 `program` 非空且至少存在一条非 `null` 叶子曲线（`road.corners[0..3]`、`grip.corners[0..3]`、`aero.clScale`、`aero.copDeltaPct`、`driver.steerDeg`、`driver.throttle`、`driver.brake`）时返回 `true`；仅含全 `null` 通道外壳时返回 `false`，进入 `SteadyTrim` 快速路径。
- **Worker 消息与缓存旁路扩展**：新增请求类型 `'episodeSolve' | 'episodeCancel' | 'episodeDecodeReplay'` 与响应类型 `'episodeProgress' | 'episodeComplete' | 'episodeCancelled'`；其中 `'episodeSolve'` 与 `'episodeDecodeReplay'` 携带多 MB `Transferable` `ArrayBuffer`，MUST 加入 `CACHE_BYPASS_REQUEST_TYPES` 严格绕过 `MAX_CACHED_RESPONSES = 128` 响应缓存。
- **状态机 B 几何快照完备性**：`TrackGeometrySnapshot` 严格覆盖 `@fs01/renderer` 读取的全部已求解车辆/环境只读字段（完整 `SpecV3`、`SetupV3` 7 项渲染字段 `fuelMass / frontWeightPct / cgHeight / cgLateral / arbFront / arbRear / tireCompound`、`slope / bank / venue` 及可选 `configSnapshot` 供外部回放克隆编辑），彻底隔绝草稿 `RigConfigV3` 与 `input.steerDeg`。

```ts
export type EpisodeMode = 'steady_trim' | 'dynamic';
export type EpisodeSourceKind = 'live-experiment' | 'imported-file';
export type EpisodeStatus = 'ready' | 'solving' | 'dirty' | 'partial_diverged' | 'error';
export type EpisodePlayState = 'paused' | 'playing';

export type ViewportCameraPreset =
  | 'threeQuarter'
  | 'side'
  | 'front'
  | 'rear'
  | 'top'
  | 'portrait'
  | 'inspectSteering'
  | 'inspectDrivetrain'
  | 'inspectArb'
  | 'inspectArbRear';

export type ViewportCameraProjection = 'perspective' | 'orthographic';

export interface TrackSetupRenderSnapshot {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  arbFront: number;
  arbRear: number;
  tireCompound: TireCompound;
}

export interface EpisodeTrackConfigSnapshot {
  spec: SpecV3;
  setup: SetupV3;
  condition: ConditionV3;
  input?: InputV3 | null;
}

export interface TrackGeometrySnapshot {
  spec: SpecV3;
  setup: TrackSetupRenderSnapshot;
  slope: number;
  bank: number;
  venue: Venue;
  configSnapshot?: EpisodeTrackConfigSnapshot | null;
}

export interface EpisodeTrackSpec {
  id: string;
  label: string;
  spec: SpecV3;
  setup: SetupV3;
}

export interface ViewportOverlayVisibility {
  opaqueBody: boolean;
  opaqueWheels: boolean;
  elasticLayer: boolean;
  linkageLayer: boolean;
  showLabels: boolean;
  showLoads: boolean;
  showTireForces: boolean;
  showCG: boolean;
  showAeroCoP: boolean;
  showAeroFlow: boolean;
}

export interface ViewportObserverState extends ViewportOverlayVisibility {
  cameraMode: CameraMode;
  cameraPreset: ViewportCameraPreset | null;
  cameraProjection: ViewportCameraProjection;
  showBrakeGlow: boolean;
  showSparks: boolean;
  showTireMarks: boolean;
  units: LoadUnit;
  graphics: GraphicsSettingsV1;
}

export interface TimelineTransportState {
  playState: EpisodePlayState;
  cursorTimeS: number;
  cursorSampleIndex: number;
  durationS: number;
  activeDurationS: number;
  loop: boolean;
  playbackRate: PlaybackRate;
  focusTrackId: string | null;
}

export interface EpisodeTrackMetaV1 {
  id: string;
  label: string;
  sampleCount: number;
  frameWordOffset: number;
  telemetryWordOffset: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop: boolean;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
}

export interface EpisodeBundleMetaV1 {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  tracks: EpisodeTrackMetaV1[];
}

export interface EpisodeTrackDataV1 {
  id: string;
  label: string;
  sampleCount: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop: boolean;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleV1 {
  version: 1;
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  frameStride: 174;
  telemetryStride: 84;
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
  tracks: EpisodeTrackDataV1[];
}

export interface EpisodeTrackEncodeInput {
  id: string;
  label: string;
  sampleCount: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop: boolean;
  truncatedDistanceM?: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleEncodeInput {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz?: 100;
  tracks: readonly EpisodeTrackEncodeInput[];
}

export interface EpisodeSolveRequest {
  episodeEpoch: number;
  tracks: EpisodeTrackSpec[];
  condition: ConditionV3;
  program: ExcitationProgramV1 | null;
  input?: InputV3 | null;
  durationS?: number | null;
  stepHz: StepHz;
  seed: number;
  chunkSamples?: number;
}

export interface EpisodeProgressChunk {
  episodeEpoch: number;
  trackIndex: number;
  trackId: string;
  startSampleIndex: number;
  chunkSampleCount: number;
  solvedSampleCount: number;
  totalSampleCount: number;
  progress: number;
  framesBuffer?: ArrayBuffer | null;
  telemetryBuffer?: ArrayBuffer | null;
}

export interface EpisodeSolveComplete {
  episodeEpoch: number;
  status: 'ready' | 'partial_diverged';
  bundleBuffer: ArrayBuffer;
  solveDurationMs?: number;
}

export interface EpisodeCancelRequest {
  episodeEpoch: number;
}

export interface EpisodeCancelAck {
  episodeEpoch: number;
  cancelled: boolean;
}

export interface EpisodeDecodeReplayRequest {
  episodeEpoch: number;
  data: ArrayBuffer;
  fileName?: string | null;
}
```


---

## 17. `v0.11.0` 三状态机正交化、第一性原理物理输入与规范契约冻结（M0 · Clean Cut）

本章为 `v0.11.0` 起并经 `v0.14.0` 校准的唯一权威跨语言契约（**Clean Cut，零历史向后兼容**）。第 4 节 `FrameTransportBuffer`（`144 × f64 / 1152 B`）、第 5 节 `FrameExtensionBuffer`（`30 × f64 / 240 B`）、第 9.2.2 节 `100 Hz` 遥测采样记录（`87 × f64 / 696 B`）以及第 16.2 节零分配帧间姿态插值规范 `evaluateEpisodeFrameAtTime` **100% 冻结**；第 1–2 节旧五层配置、第 8 节旧实时命令/排他回放协议与第 16.3 节旧状态机结构正式退役。

### 17.1 历史清退边界与跨语言通用不变量

1. **彻底移除的历史类型与字段**：`RigConfigV3`（含 `view: ViewV3`）、`SpecV3`、`ChassisPreset`、`SetupV3`、`ConditionV3`（含 `venue`、`regime` 输入字段、`turnRadiusM`）、`InputV3`、`InputPatch`、旧 17 枚举 `ExcitationSpec` / `ExcitationKind`、`ExcitationProgramV1.tailDurationS`、`FlatStateV08`、`CameraMode`（`'preset' | 'followOrbit' | 'chase'`）、`'portrait'` 预设、旧排他 `ReplayState` Worker 协议（`replayOpen / replaySeek / replayClose / replayExport / replaySeries`、`ReplaySnapshotV1`、`ReplayFileV1`）以及 `E_MIGRATION` 迁移代码。
2. **坐标与数组顺序不变量**：路面系与车体系均为右手系 `+X` 向前、`+Y` 向上、`+Z` 向右；四轮数组严格 `[FL, FR, RL, RR]`；前后轴数组严格 `[front, rear]`；三维向量统一为 `Vec3Tuple = [x, y, z]`（单位 `m`）。
3. **Rust / TypeScript Serde 精确映射规则**：
   - 所有跨语言结构体在 Rust 侧使用 `#[serde(rename_all = "camelCase")]`；
   - 含连续大写或特殊大小写缩写的字段 MUST 编写显式 `#[serde(rename = "...")]` 与跨语言回归单测：
     - `aero_ref_cl_a` ↔ `aeroRefClA`
     - `aero_ref_cd_a` ↔ `aeroRefCdA`
     - `aero_cl_a` ↔ `aeroClA`
     - `aero_cd_a` ↔ `aeroCdA`
     - `x_cop` ↔ `xCoP`
     - `show_cg` ↔ `showCG`
     - `show_aero_cop` ↔ `showAeroCoP`
     - `box_x` / `box_y` / `box_z` ↔ `boxX` / `boxY` / `boxZ`
     - `torsion_rate_f` / `torsion_rate_r` ↔ `torsionRateF` / `torsionRateR`
     - `damper_rate_f` / `damper_rate_r` ↔ `damperRateF` / `damperRateR`
     - `arb_rate_f` / `arb_rate_r` ↔ `arbRateF` / `arbRateR`
     - `bump_stop_gap_f` / `bump_stop_gap_r` ↔ `bumpStopGapF` / `bumpStopGapR`
     - `rod_length_delta_mm_f` / `rod_length_delta_mm_r` ↔ `rodLengthDeltaMmF` / `rodLengthDeltaMmR`
     - `tie_rod_delta_mm_f` / `tie_rod_delta_mm_r` ↔ `tieRodDeltaMmF` / `tieRodDeltaMmR`
     - `camber_shim_deg_f` / `camber_shim_deg_r` ↔ `camberShimDegF` / `camberShimDegR`
     - `wheel_rate_n_per_mm` ↔ `wheelRateNPerMm`
     - `settling_time_s` ↔ `settlingTimeS`
     - `active_excitation_duration_s` ↔ `activeExcitationDurationS`
   - 所有枚举使用显式 `#[serde(rename = "...")]` 与 TypeScript 字符串字面量联合一一对应。
4. **L1 协议良定性校验原则**：`packages/protocol/src/validation.ts` 与 Rust `wire` 层**仅执行 L1 数学与数据结构良定性校验**（有限 IEEE-754 binary64、正定长度/质量、非负物理率、合法枚举、分段曲线节点横坐标严格递增 `x[i] > x[i-1]`、正跨度 `span > 0`、精确 4 角点元组、拒绝未知字段与 `__proto__ / constructor / prototype` 原型污染键），**严禁内嵌 2026 F1 产品盒区间钳制**（L2 产品包络盒归属 `apps/web/src/domain`；L3 几何装配与力学耦合约束归属 `fs01-physics` 超图求解器）。

### 17.2 规范四块物理输入 `PhysicsInputV1` 与第一性原理悬挂几何

#### 核心枚举与通用标量

```ts
export type Vec3Tuple = [number, number, number];
export type TireCompound = 'C1' | 'C3' | 'C5' | 'Inter';
export type ActuationMode = 'pushrod' | 'pullrod';
export type LoadUnit = 'N' | 'kg';
export type RenderBackend = 'auto' | 'webgpu' | 'webgl2';
export type QualityPreset = 'ultra' | 'balanced' | 'performance';
export type ContactBranch = 'HOLD' | 'SLIP' | 'TIRE_DYNAMIC';
export type TireStatus = 'GRIP' | 'LIFT' | 'LOCK' | 'SPIN' | 'SLIDE';
export type MotionClassification = 'static' | 'cruise' | 'corner';
export type DriverRegulatorModeV1 = 'open_loop_hold' | 'f1_benchmark' | 'custom';
```

#### `vehicle`：`VehicleSpecV1`、`AxleMechanismSpecV1` 与 `InboardCartridgeSpecV1`

单轴机构几何统一定义在右侧（`+Z`）半轴，左侧（`-Z`）关于车体纵对称面 `Z = 0` 精确镜像。轴距 `wheelbase`、前轮距 `trackFront`、后轮距 `trackRear` 由 `frontSuspension` 与 `rearSuspension` 在设计轮心高 `y = wheelRadius` 处的五杆空间求交纯函数 `deriveVehicleDimensions(spec)` 唯一派生，**不再双源存储**。

| TS 字段 / Rust snake_case | 类型 | 单位 | 2026 F1 基准默认值 | L1 良定性约束 |
| --- | --- | --- | --- | --- |
| `dryMass` / `dry_mass` | `number / f64` | `kg` | `798` | 有限且 `> 0` |
| `inertiaScale` / `inertia_scale` | `number / f64` | 无量纲 | `1` | 有限且 `> 0` |
| `wheelRadius` / `wheel_radius` | `number / f64` | `m` | `0.355` | 有限且 `> 0` |
| `tireWidthF` / `tire_width_f` | `number / f64` | `m` | `0.28` | 有限且 `> 0` |
| `tireWidthR` / `tire_width_r` | `number / f64` | `m` | `0.375` | 有限且 `> 0` |
| `maxDriveTorque` / `max_drive_torque` | `number / f64` | `N·m` | `4200` | 有限且 `>= 0` |
| `maxBrakeTorque` / `max_brake_torque` | `number / f64` | `N·m` | `14000` | 有限且 `>= 0` |
| `aeroRefClA` / `aero_ref_cl_a` | `number / f64` | `m²` | `3.6` | 有限且 `>= 0` |
| `aeroRefCdA` / `aero_ref_cd_a` | `number / f64` | `m²` | `1.1` | 有限且 `>= 0` |
| `frontSuspension` / `front_suspension` | `AxleMechanismSpecV1` | `m` / 枚举 | `F1_2026_DEFAULT_MECHANISM.front`（`pushrod`） | L1 良定机构 |
| `rearSuspension` / `rear_suspension` | `AxleMechanismSpecV1` | `m` / 枚举 | `F1_2026_DEFAULT_MECHANISM.rear`（`pullrod`） | L1 良定机构 |

`F1_2026_DEFAULT_MECHANISM` 在 `wheelRadius = 0.355 m` 下经 `deriveVehicleDimensions` 精确还原：`wheelbase = 3.40 m`、`trackFront = 1.60 m`、`trackRear = 1.51 m`、前静外倾 `-1.15°`、后静外倾 `-0.80°`、前后静前束 `0°`，与 `crates/fs01-physics` 既有基准一致。

#### `setup`：`SetupV1`（元件本体物理量与螺套/垫片微调）

| TS 字段 / Rust snake_case | 类型 | 单位 | 2026 F1 基准默认值 | L1 良定性约束 |
| --- | --- | --- | --- | --- |
| `fuelMass` / `fuel_mass` | `number / f64` | `kg` | `0` | 有限且 `>= 0` |
| `frontWeightPct` / `front_weight_pct` | `number / f64` | `%` | `45.5` | 有限 |
| `cgHeight` / `cg_height` | `number / f64` | `m` | `0.3` | 有限 |
| `cgLateral` / `cg_lateral` | `number / f64` | `m` | `0` | 有限 |
| `torsionRateF` / `torsion_rate_f` | `number / f64` | `N·m/rad` | `1453.9448099993863`（折算 `140 N/mm`） | 有限且 `>= 0` |
| `torsionRateR` / `torsion_rate_r` | `number / f64` | `N·m/rad` | `1732.251503009199`（折算 `160 N/mm`） | 有限且 `>= 0` |
| `damperRateF` / `damper_rate_f` | `number / f64` | `N·s/m`（减振筒轴向） | `2412.1709361161275`（折算 `ζ = 0.35`） | 有限且 `>= 0` |
| `damperRateR` / `damper_rate_r` | `number / f64` | `N·s/m`（减振筒轴向） | `17963.410389863555`（折算 `ζ = 0.38`） | 有限且 `>= 0` |
| `arbRateF` / `arb_rate_f` | `number / f64` | `N·m/rad`（摇臂差动） | `446.7438641913031`（折算 `42 kN/m`） | 有限且 `>= 0` |
| `arbRateR` / `arb_rate_r` | `number / f64` | `N·m/rad`（摇臂差动） | `566.6439660800547`（折算 `54 kN/m`） | 有限且 `>= 0` |
| `bumpStopGapF` / `bump_stop_gap_f` | `number / f64` | `mm` | `50` | 有限且 `>= 0` |
| `bumpStopGapR` / `bump_stop_gap_r` | `number / f64` | `mm` | `55` | 有限且 `>= 0` |
| `rodLengthDeltaMmF` / `rod_length_delta_mm_f` | `number / f64` | `mm` | `0` | 有限 |
| `rodLengthDeltaMmR` / `rod_length_delta_mm_r` | `number / f64` | `mm` | `0` | 有限 |
| `tieRodDeltaMmF` / `tie_rod_delta_mm_f` | `number / f64` | `mm` | `0` | 有限 |
| `tieRodDeltaMmR` / `tie_rod_delta_mm_r` | `number / f64` | `mm` | `0` | 有限 |
| `camberShimDegF` / `camber_shim_deg_f` | `number / f64` | `°` | `0` | 有限 |
| `camberShimDegR` / `camber_shim_deg_r` | `number / f64` | `°` | `0` | 有限 |
| `tireCompound` / `tire_compound` | `TireCompound` | 枚举 | `'C3'` | `C1 / C3 / C5 / Inter` |
| `brakeBias` / `brake_bias` | `number / f64` | `%` | `56` | 有限 |
| `aeroLevel` / `aero_level` | `number / f64` | `%` | `65` | 有限 |
| `aeroBalance` / `aero_balance` | `number / f64` | `%` | `44` | 有限 |

#### `boundary`：`BoundaryConditionV1`

不变量：`normalizeBoundaryCondition` 在 `speedKph === 0` 时规范化为 `targetLatG = 0, speedHold = false`；`classifyBoundaryCondition` 纯函数派生 `'static' | 'cruise' | 'corner'`（绝不作为输入字段存储）。

| TS 字段 / Rust snake_case | 类型 | 单位 | 默认值 | L1 良定性约束 |
| --- | --- | --- | --- | --- |
| `speedKph` / `speed_kph` | `number / f64` | `km/h` | `0` | 有限且 `>= 0` |
| `targetLatG` / `target_lat_g` | `number / f64` | `G` | `0` | 有限 |
| `slopeDeg` / `slope_deg` | `number / f64` | `°` | `0` | 有限 |
| `bankDeg` / `bank_deg` | `number / f64` | `°` | `0` | 有限 |
| `surfaceGrip` / `surface_grip` | `number / f64` | 无量纲 | `1.75` | 有限且 `>= 0` |
| `speedHold` / `speed_hold` | `boolean / bool` | — | `false` | 严格布尔 |

#### `excitation`：`ExcitationFunctionsV1 | null`

彻底移除手填 `tailDurationS`、`startTime` 与 `version`；轨迹总时长 $T(u)$ 完全由动力学内生确定。

| TS 字段 / Rust snake_case | 类型 | 单位 | L1 良定性约束 |
| --- | --- | --- | --- |
| `domain` / `domain` | `ExcitationDomain` | 枚举 | `'time_t' \| 'distance_x'` |
| `span` / `span` | `number / f64` | `s` 或 `m` | 有限且 `> 0` |
| `road` / `road` | `RoadHeightChannelV1 \| null` | `mm` | `null` 或精确 4 角点元组 |
| `grip` / `grip` | `DecoupledGripChannelV1 \| null` | 无量纲倍率 | `null` 或精确 4 角点元组 |
| `aero` / `aero` | `AeroDisturbanceChannelV1 \| null` | 倍率 / `%` | `null` 或合法双曲线通道 |
| `driver` / `driver` | `DriverInputChannelV1 \| null` | `°` / `[0,1]` | `null` 或合法三曲线通道 |

#### `driver`：`DriverSpecV1`

局部旋量 $(v^*, \kappa^*)$ 试车手调节器配置（`v0.14.0` PR-5 冻结）；在 `PhysicsInputV1` 中作为可选块 `driver?: DriverSpecV1` 传入，缺省等价于 `DEFAULT_DRIVER_SPEC_V1`（`mode: 'open_loop_hold'` + `DEFAULT_F1_BENCHMARK_DRIVER_PARAMS`）。

| TS 字段 / Rust snake_case | 类型 | 默认值 | L1 良定性约束 |
| --- | --- | --- | --- |
| `mode` / `mode` | `DriverRegulatorModeV1` | `'open_loop_hold'` | `'open_loop_hold' \| 'f1_benchmark' \| 'custom'` |
| `params` / `params` | `DriverRegulatorParamsV1` | `DEFAULT_F1_BENCHMARK_DRIVER_PARAMS` | 5 项有限正标量且落入下表物理域区间 |

##### `DriverRegulatorParamsV1`

| TS 字段 / Rust snake_case | 类型 | 单位 | 基准默认值 | 允许区间 |
| --- | --- | --- | --- | --- |
| `previewTimeS` / `preview_time_s` | `number / f64` | `s` | `0.25` | `[0.05, 1.50]` |
| `yawDampingRatio` / `yaw_damping_ratio` | `number / f64` | 无量纲 | `0.85` | `[0.20, 2.50]` |
| `actuatorLagS` / `actuator_lag_s` | `number / f64` | `s` | `0.025` | `[0.005, 0.300]` |
| `maxSteerRateDegS` / `max_steer_rate_deg_s` | `number / f64` | `deg/s` | `800` | `[120, 1800]` |
| `speedTimeConstantS` / `speed_time_constant_s` | `number / f64` | `s` | `0.60` | `[0.15, 4.00]` |

```ts
export interface DriverRegulatorParamsV1 {
  readonly previewTimeS: number;
  readonly yawDampingRatio: number;
  readonly actuatorLagS: number;
  readonly maxSteerRateDegS: number;
  readonly speedTimeConstantS: number;
}

export interface DriverSpecV1 {
  readonly mode: DriverRegulatorModeV1;
  readonly params: DriverRegulatorParamsV1;
}

export interface InboardCartridgeSpecV1 {
  boxX: number;
  boxY: number;
  boxZ: number;
  actuationMode: ActuationMode;
}

export interface AxleMechanismSpecV1 {
  lowerFrontInner: Vec3Tuple;
  lowerRearInner: Vec3Tuple;
  upperFrontInner: Vec3Tuple;
  upperRearInner: Vec3Tuple;
  tieRodInner: Vec3Tuple;
  lowerFrontLen: number;
  lowerRearLen: number;
  upperFrontLen: number;
  upperRearLen: number;
  tieRodLen: number;
  lowerBallJoint: Vec3Tuple;
  upperBallJoint: Vec3Tuple;
  tieRodBallJoint: Vec3Tuple;
  rodOuterMount: Vec3Tuple;
  rodLength: number;
  cartridge: InboardCartridgeSpecV1;
}

export interface SuspensionMechanismSpecV1 {
  front: AxleMechanismSpecV1;
  rear: AxleMechanismSpecV1;
}

export interface VehicleSpecV1 {
  dryMass: number;
  inertiaScale: number;
  wheelRadius: number;
  tireWidthF: number;
  tireWidthR: number;
  maxDriveTorque: number;
  maxBrakeTorque: number;
  aeroRefClA: number;
  aeroRefCdA: number;
  frontSuspension: AxleMechanismSpecV1;
  rearSuspension: AxleMechanismSpecV1;
}

export interface SetupV1 {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  torsionRateF: number;
  torsionRateR: number;
  damperRateF: number;
  damperRateR: number;
  arbRateF: number;
  arbRateR: number;
  bumpStopGapF: number;
  bumpStopGapR: number;
  rodLengthDeltaMmF: number;
  rodLengthDeltaMmR: number;
  tieRodDeltaMmF: number;
  tieRodDeltaMmR: number;
  camberShimDegF: number;
  camberShimDegR: number;
  tireCompound: TireCompound;
  brakeBias: number;
  aeroLevel: number;
  aeroBalance: number;
}

export interface BoundaryConditionV1 {
  speedKph: number;
  targetLatG: number;
  slopeDeg: number;
  bankDeg: number;
  surfaceGrip: number;
  speedHold: boolean;
}

export interface ExcitationFunctionsV1 {
  domain: ExcitationDomain;
  span: number;
  road: RoadHeightChannelV1 | null;
  grip: DecoupledGripChannelV1 | null;
  aero: AeroDisturbanceChannelV1 | null;
  driver: DriverInputChannelV1 | null;
}

export interface PhysicsInputV1 {
  vehicle: VehicleSpecV1;
  setup: SetupV1;
  boundary: BoundaryConditionV1;
  excitation: ExcitationFunctionsV1 | null;
  driver?: DriverSpecV1;
}
```

### 17.3 11 逻辑子系统无漏分区（覆盖 100% `VehicleSpecV1 + SetupV1`）

| `SubsystemId` | 图号 | `vehicle` 字段 | `setup` 字段 |
| --- | --- | --- | --- |
| `chassisAndDrivetrain` | `S01` | `inertiaScale, maxDriveTorque, frontSuspension, rearSuspension` | — |
| `frontTorsion` | `S02` | — | `torsionRateF` |
| `rearTorsion` | `S03` | — | `torsionRateR` |
| `frontArb` | `S04` | — | `arbRateF` |
| `rearArb` | `S05` | — | `arbRateR` |
| `frontDamper` | `S06` | — | `damperRateF` |
| `rearDamper` | `S07` | — | `damperRateR` |
| `rideAndBumpStop` | `S08` | — | `rodLengthDeltaMmF, rodLengthDeltaMmR, tieRodDeltaMmF, tieRodDeltaMmR, camberShimDegF, camberShimDegR, bumpStopGapF, bumpStopGapR` |
| `aeroWings` | `S09` | `aeroRefClA, aeroRefCdA` | `aeroLevel, aeroBalance` |
| `massAndCg` | `S10` | `dryMass` | `fuelMass, frontWeightPct, cgHeight, cgLateral` |
| `brakesAndTires` | `S11` | `wheelRadius, tireWidthF, tireWidthR, maxBrakeTorque` | `tireCompound, brakeBias` |

```ts
export type VehicleFieldPath = `vehicle.${keyof VehicleSpecV1}`;
export type SetupFieldPath = `setup.${keyof SetupV1}`;
export type SubsystemFieldPath = VehicleFieldPath | SetupFieldPath;

export interface SubsystemMetadata {
  readonly id: SubsystemId;
  readonly code: string;
  readonly category: SubsystemCategory;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly shortLabelZh: string;
  readonly vehicleFields: readonly (keyof VehicleSpecV1)[];
  readonly setupFields: readonly (keyof SetupV1)[];
  readonly fieldPaths: readonly SubsystemFieldPath[];
}
```

### 17.4 L3 物理可行域报告与一维局部截面契约（`FeasibilityReportV1`）

原子约束超图输出有向违背余量 $g_j(u) \in \mathbb{R}$（$g_j \le 0$ 满足，$g_j > 0$ 违背）。`feasible === true` 当且仅当 `violations.length === 0`；`slices` 中各参数 `intervals` 严格升序且两两不重叠（`lo <= hi`），空数组 `[]` 表示高阶耦合深水区并由 `bestApproachValue`（$x_k^*$）与 `minViolationMargin` 指示最佳减压方向。

```ts
export interface ConstraintViolationV1 {
  id: string;
  margin: number;
  unit: string;
  message: string;
  involvedPaths: string[];
}

export interface ParameterFeasibilitySliceV1 {
  path: string;
  intervals: [number, number][];
  bestApproachValue: number;
  minViolationMargin: number;
}

export interface FeasibilityReportV1 {
  feasible: boolean;
  violations: ConstraintViolationV1[];
  slices: ParameterFeasibilitySliceV1[];
}

export interface ParameterRangeSpecV1 {
  path: string;
  min: number;
  max: number;
}

export interface FeasibilityEvalRequest {
  input: PhysicsInputV1;
  parameterRanges: ParameterRangeSpecV1[];
}
```

### 17.5 升级版 `FS02` v3 容器、单源 `TrackGeometrySnapshot`、内生终止语义与 `FS01RPL6` 去重回放

#### `FS02` v3 固定二进制文件头（`48 B`，`12 × u32` 小端序，8 字节对齐）

| 字段 | byte offset | 大小 | 类型 | 规范值与不变量 |
| --- | --- | ---: | --- | --- |
| `magic` | 0..3 | 4 | `[u8; 4]` / `u32 LE` | ASCII `"FS02"`（LE `0x32305346`） |
| `version` | 4..7 | 4 | `u32 LE` | `3`（非 `3` 返回 `E_PROTOCOL_VERSION`） |
| `trackCount` | 8..11 | 4 | `u32 LE` | `1..=4` |
| `frameStride` | 12..15 | 4 | `u32 LE` | `174`（`CORE 144 + EXTENSION 30`） |
| `telemetryStride` | 16..19 | 4 | `u32 LE` | `87`（`TELEMETRY_SAMPLE_V6_WORD_COUNT`） |
| `sampleHz` | 20..23 | 4 | `u32 LE` | `100` |
| `stepHz` | 24..27 | 4 | `u32 LE` | `500 \| 1000 \| 2000` |
| `flags` | 28..31 | 4 | `u32 LE` | `bit 0`: `mode`（`0 = steady_trim`, `1 = dynamic`）；`bit 1`: `sourceKind`（`0 = live-experiment`, `1 = imported-file`）；`bits 2..31` MUST 写 `0` |
| `metaJsonByteLength` | 32..35 | 4 | `u32 LE` | UTF-8 `EpisodeBundleMetaV2` JSON 精确字节数（`> 0`） |
| `payloadByteOffset` | 36..39 | 4 | `u32 LE` | `((48 + metaJsonByteLength + 7) & !7)`，严格 8 字节对齐，填充区 MUST 全 `0x00` |
| `totalFrameWords` | 40..43 | 4 | `u32 LE` | `∑ track[i].sampleCount × 174` |
| `totalTelemetryWords` | 44..47 | 4 | `u32 LE` | `∑ track[i].sampleCount × 87` |

#### `FS01RPL6` 纯净去重回放容器（`.fs01replay`，零历史兼容）

- **外层可选确定性 RFC 1952 `gzip`**（魔数 `0x1f 0x8b`，解压硬上限 `64 MiB`）；
- **未压缩规范布局**：
  - `0..7`：ASCII `"FS01RPL6"`（`[0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x36]`）；
  - `8..11`：`u32 LE` `headerJsonByteLength`（`> 0`）；
  - `12..15`：`u32 LE` `payloadByteOffset = ((16 + headerJsonByteLength + 7) & !7)`；
  - `16..16 + headerJsonByteLength`：UTF-8 `ReplayHeaderV2` JSON（`formatMajor = 3`、`formatMinor = 0`、`contract = 'fs01.contracts.v0.14'`，旧版 `2.0` 返回 `E_PROTOCOL_VERSION`；单份完整 `PhysicsInputV1`，彻底杜绝逐帧曲线冗余）；
  - 对齐填充区（`0x00`）；
  - `payloadByteOffset..end`：单轨 8 字节对齐 `FS02` v3 二进制载荷（零拷贝 `Float64Array` 视图）。

```ts
export type EpisodeMode = 'steady_trim' | 'dynamic';
export type EpisodeSourceKind = 'live-experiment' | 'imported-file';
export type EpisodeStatus = 'ready' | 'solving' | 'infeasible' | 'partial_diverged' | 'error';

export type EpisodeTerminationKind =
  | 'steady_point'
  | 'settled'
  | 'stopped_and_settled'
  | 'departed_cutoff'
  | 'unsettled_tail_cap'
  | 'global_time_cap'
  | 'diverged';

export type CornerKey = 'FL' | 'FR' | 'RL' | 'RR';

export interface CompiledChassisDimsV1 {
  wheelbase: number;
  trackFront: number;
  trackRear: number;
  frontAxleX: number;
  rearAxleX: number;
  wheelRadius: number;
  tireWidthF: number;
  tireWidthR: number;
}

export interface CompiledCornerHardpointsV1 {
  key: CornerKey;
  front: boolean;
  zSign: -1 | 1;
  lowerFrontInner: Vec3Tuple;
  lowerRearInner: Vec3Tuple;
  upperFrontInner: Vec3Tuple;
  upperRearInner: Vec3Tuple;
  tieRodInner: Vec3Tuple;
  rockerPivot: Vec3Tuple;
  damperInner: Vec3Tuple;
  diffInner: Vec3Tuple;
  lowerBallJoint: Vec3Tuple;
  upperBallJoint: Vec3Tuple;
  tieRodBallJoint: Vec3Tuple;
  rodOuterMount: Vec3Tuple;
  driveOuterMount: Vec3Tuple;
  rockerPushArm: Vec3Tuple;
  rockerDamperArm: Vec3Tuple;
  rockerArbArm: Vec3Tuple;
  rockerBaseAngleRad: number;
  rockerGainRadPerM: number;
  restHubCenter: Vec3Tuple;
  staticCamberRad: number;
  camberShimRad: number;
  staticToeRad: number;
  rodLength: number;
  tieRodLength: number;
}

export interface CompiledInboardCartridgeV1 {
  axle: 'front' | 'rear';
  actuationMode: ActuationMode;
  boxCenter: Vec3Tuple;
  boxHalfWidthZ: number;
  arbBarCenter: Vec3Tuple;
  arbArmZ: number;
  arbArmLength: number;
  arbPlanarLinkLength: number;
  arbLinkZSpan: number;
  damperMidpointLeft: Vec3Tuple;
  damperMidpointRight: Vec3Tuple;
}

export interface TrackSetupRenderSnapshot {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  arbRateF: number;
  arbRateR: number;
  tireCompound: TireCompound;
  aeroLevel: number;
  aeroBalance: number;
}

export interface TrackGeometrySnapshot {
  dims: CompiledChassisDimsV1;
  corners: [
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
  ];
  cartridges: [CompiledInboardCartridgeV1, CompiledInboardCartridgeV1];
  setup: TrackSetupRenderSnapshot;
  slopeDeg: number;
  bankDeg: number;
  inputSnapshot?: PhysicsInputV1 | null;
}

export interface EpisodeTrackSpec {
  id: string;
  label: string;
  vehicle: VehicleSpecV1;
  setup: SetupV1;
}

export interface EpisodeTrackMetaV2 {
  id: string;
  label: string;
  sampleCount: number;
  frameWordOffset: number;
  telemetryWordOffset: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  inputHash?: Sha256Hex;
  initialTrim?: TrimResult | null;
  departureReason?: string | null;
}

export interface EpisodeBundleMetaV2 {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  appVersion?: string;
  protocolVersion?: number;
  seed?: number;
  frameStride?: 174;
  telemetryStride?: 87;
  tracks: EpisodeTrackMetaV2[];
}

export interface EpisodeTrackDataV2 {
  id: string;
  label: string;
  sampleCount: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  inputHash?: Sha256Hex;
  initialTrim?: TrimResult | null;
  departureReason?: string | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleV2 {
  version: 3;
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  frameStride: 174;
  telemetryStride: 87;
  appVersion?: string;
  protocolVersion?: number;
  seed?: number;
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
  tracks: EpisodeTrackDataV2[];
}

export interface EpisodeSolveRequest {
  episodeEpoch: number;
  tracks: EpisodeTrackSpec[];
  boundary: BoundaryConditionV1;
  excitation: ExcitationFunctionsV1 | null;
  driver?: DriverSpecV1;
  stepHz: StepHz;
  seed: number;
  chunkSamples?: number;
}

export interface EpisodeProgressChunk {
  episodeEpoch: number;
  trackIndex: number;
  trackId: string;
  startSampleIndex: number;
  chunkSampleCount: number;
  solvedSampleCount: number;
  totalSampleCount: number;
  progress: number;
  framesBuffer?: ArrayBuffer | null;
  telemetryBuffer?: ArrayBuffer | null;
}

export interface EpisodeCancelAck {
  episodeEpoch: number;
  cancelled: boolean;
}

export interface EpisodeDecodeReplayRequest {
  episodeEpoch: number;
  data: ArrayBuffer;
  fileName?: string | null;
}

export interface EpisodeExportReplayRequest {
  input: PhysicsInputV1;
  stepHz: StepHz;
  seed: number;
  format: ReplayExportFormat;
  compression: ReplayCompression;
  appVersion?: string;
  createdAt?: string;
}

export interface ReplayHeaderV2 {
  formatMajor: 3;
  formatMinor: 0;
  contract: typeof FS01_REPLAY_CONTRACT_ID;
  appVersion: string;
  createdAt: string;
  stepHz: StepHz;
  sampleHz: 100;
  seed: number;
  input: PhysicsInputV1;
  inputHash: Sha256Hex;
  terminationKind: EpisodeTerminationKind;
  activeExcitationDurationS: number;
  totalDurationS: number;
  settlingTimeS: number | null;
  sampleCount: number;
  thermalModel: 'brake-disc-v1';
  initialTrim: TrimResult | null;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
}

export interface DecodedReplayContainerV2 {
  header: ReplayHeaderV2;
  bundle: EpisodeBundleV2;
}

export interface SolvedEpisodeSnapshot {
  readonly episodeEpoch: number;
  readonly solvedInput: PhysicsInputV1;
  readonly inputHash: string;
  readonly stepHz: StepHz;
  readonly seed: number;
  readonly bundle: EpisodeBundleV2;
  readonly trackHeaders: Readonly<Record<string, ReplayHeaderV2>>;
}
```

### 17.6 镜头状态机（14 命名锚点与三态对齐）、播控状态机与 9 布尔图层契约

- 全天球极角范围 $\phi \in [0.002, \pi - 0.002]$，方位角 $\theta \in (-\pi, \pi]$ 模归一化；
- 6 整车标准锚点：`threeQuarter / front / rear / side / top / bottom`；
- 8 机械/气动微距锚点：`macroFrontOutboard / macroFrontInboard / macroSteeringRack / macroFrontUnderfloor / macroRearOutboard / macroRearInboard / macroUnderfloorDiffuser / macroAeroWings`；
- 三态严格由 `evaluateCameraAnchorAlignment(snapshot, anchorPose)` 判定：拖拽中或 `goal` 不匹配锚点为 `'idle'`；`goal` 与 `current`（含 `projection`）均在容差内且 `!transitioning` 为 `'aligned'`；否则为 `'transitioning'`。

```ts
export type CameraProjectionMode = 'perspective' | 'orthographic';

export type StandardCameraAnchorId =
  | 'threeQuarter'
  | 'front'
  | 'rear'
  | 'side'
  | 'top'
  | 'bottom';

export type MacroCameraAnchorId =
  | 'macroFrontOutboard'
  | 'macroFrontInboard'
  | 'macroSteeringRack'
  | 'macroFrontUnderfloor'
  | 'macroRearOutboard'
  | 'macroRearInboard'
  | 'macroUnderfloorDiffuser'
  | 'macroAeroWings';

export type CameraAnchorId = StandardCameraAnchorId | MacroCameraAnchorId;

export type CameraAnchorAlignmentState = 'idle' | 'transitioning' | 'aligned';

export interface CameraPoseV1 {
  theta: number;
  phi: number;
  zoom: number;
  target: Vec3Tuple;
  projection: CameraProjectionMode;
}

export interface CameraPoseSnapshotV1 {
  current: CameraPoseV1;
  goal: CameraPoseV1;
  position: Vec3Tuple;
  transitioning: boolean;
  dragging: boolean;
  poseRevision: number;
}

export interface CameraAnchorSpecV1 {
  readonly id: CameraAnchorId;
  readonly group: 'standard' | 'macro';
  readonly labelZh: string;
  readonly labelEn: string;
  readonly theta: number;
  readonly phi: number;
  readonly zoom: number;
  readonly fitWidth: number | null;
  readonly target: readonly [number, number, number];
  readonly projection: CameraProjectionMode;
  readonly arc: number;
}

export type PlaybackRate = 0.1 | 0.25 | 0.5 | 1 | 2;
export type PlaybackMode = 'paused' | 'playing';

export interface PlaybackStateV1 {
  mode: PlaybackMode;
  cursorTimeS: number;
  cursorSampleIndex: number;
  durationS: number;
  activeExcitationDurationS: number;
  loop: boolean;
  rate: PlaybackRate;
  focusTrackId: string | null;
  suspended: boolean;
}

export interface SceneOverlaysV1 {
  opaqueBody: boolean;
  opaqueWheels: boolean;
  elasticLayer: boolean;
  linkageLayer: boolean;
  showLabels: boolean;
  showLoads: boolean;
  showTireForces: boolean;
  showCG: boolean;
  showAeroCoP: boolean;
  showAeroFlow: boolean;
}

export interface DisplayPreferencesV1 {
  showBrakeGlow: boolean;
  showSparks: boolean;
  showTireMarks: boolean;
  units: LoadUnit;
  graphics: GraphicsSettingsV1;
}
```

### 17.7 直接运行时后端与 `SweepRequest` 契约（原 `fs01.worker.v6` Worker RPC / `PhysicsBackend` 已退役）

自 `v0.12.4`（单宿主双核精简 PR-4）起，自定义物理 Web Worker RPC 通道（`fs01.worker.v6` / `WORKER_PROTOCOL` / `WorkerEnvelope` / `WorkerRequestType` / `WorkerResponseType` / `CACHE_BYPASS_REQUEST_TYPES`）、`PhysicsBackend`、`PhysicsInit`、`TransportInit` 与 `SharedArrayBuffer` / `Transferable` 跨线程帧通道全部退役并从 `@fs01/protocol` 删除。

保留 `PROTOCOL_VERSION = 6` 以及直接同步 WASM 微核（`direct-wasm`）与 Tauri 原生混合宿主（`tauri-hybrid`）共享的核心数据结构冻结契约（以下 `ts` 代码块受 `contract-drift.test.ts` TypeScript 编译器 AST 冻结锁保护）：

```ts
export type TransportMode = 'tauri-hybrid' | 'direct-wasm';

export interface StaticFeatures {
  frontWeightPct: number;
  frontRollStiffnessPct: number;
  aeroBalancePct: number;
  aeroLevel: number;
  aeroClA: number;
  aeroCdA: number;
  downforceAt300N: number;
  dragAt300N: number;
  frequencies: { heave: number; roll: number; pitch: number };
  heaveDampingRatio: number;
  dampingRatio: { front: number; rear: number };
  wheelRateNPerMm: { front: number; rear: number };
  motionRatio: { front: number; rear: number };
  rideHeightStaticMm: { front: number; rear: number };
  bumpStopGapMm: { front: number; rear: number };
  staticCamberDeg: { front: number; rear: number };
  staticToeDeg: { front: number; rear: number };
  levelLoads: [number, number, number, number];
  suspKinematicsSweep: SuspKinematicsSweep;
}

export interface TrimResult {
  classification: MotionClassification;
  feasible: boolean;
  reason: null | 'power' | 'traction' | 'grip' | 'steer' | 'lift' | 'speed' | 'unsupported' | 'residual';
  limitAxle: null | 'front' | 'rear';
  limitLabel: string;
  speedKph: number;
  targetLatG: number;
  achievedLatG: number;
  maxLatG: number;
  cornerRadiusM: number;
  u0: { steerDeg: number; throttle: number; brake: number; rackShift: number };
  x0: {
    heave: number;
    pitch: number;
    roll: number;
    betaRad: number;
    betaDeg: number;
    yawRate: number;
    wheelOmega: [number, number, number, number];
    kappa: [number, number, number, number];
    sigmaY: [number, number, number, number];
  };
  aero: {
    downforceN: number;
    dragN: number;
    downforceFrontEqN: number;
    downforceRearEqN: number;
    xCoP: number;
  };
  rideHeightMm: { front: number; rear: number };
  bottomed: boolean;
  residual: number;
  iterations: number;
}

export interface ManeuverSummaryV1 {
  samples: number;
  cplvN: number;
  minGapMm: number;
  minRideHeightMm: number;
  bottomMs: number;
  liftMs: number;
  peakHeaveMm: number;
  peakRollDeg: number;
  peakPitchDeg: number;
  settleS: number;
  brakeDistM: number;
  peakDecelG: number;
  peakLatG: number;
  firstLockup: { wheel: 'FL' | 'FR' | 'RL' | 'RR'; speedKph: number; tRel: number } | null;
  yawDelayMs: number;
  steadyUndersteerDeg: number;
  departure?: DepartureDiagnosisV1 | null;
  peakSteerCorrectionDeg?: number;
  peakLateralDriftM?: number;
}

export type NumericSetupPath = `setup.${Exclude<keyof SetupV1, 'tireCompound'>}`;

export interface SweepAxis {
  path: NumericSetupPath;
  start: number;
  end: number;
  count: number;
}

export interface ResolvedSweepAxis extends SweepAxis {
  values: number[];
}

export type SweepCellOutcome =
  | 'settled'
  | 'stopped_and_settled'
  | 'unsettled_tail_cap'
  | 'global_time_cap'
  | 'departed_cutoff'
  | 'trim_unreachable'
  | 'plant_infeasible'
  | 'numerics_diverged';

export type SweepCellOutcomeCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type SweepMetric =
  | 'cplvN'
  | 'minGapMm'
  | 'minRideHeightMm'
  | 'bottomMs'
  | 'liftMs'
  | 'brakeDistM'
  | 'peakDecelG'
  | 'peakLatG'
  | 'trimLatGAbs'
  | 'yawDelayMs'
  | 'steadyUndersteerDeg'
  | 'settlingTimeS'
  | 'peakSteerCorrectionDeg'
  | 'peakLateralDriftM';

export interface SweepRequest {
  runId: string;
  base: PhysicsInputV1;
  axes: [SweepAxis, SweepAxis];
  metrics: SweepMetric[];
  stepHz: StepHz;
  seed: number;
}

export interface SweepCellEvent {
  runId: string;
  cellIndex: number;
  metrics: number[];
  status: 0 | 1 | 2 | 3 | 4 | 5;
  outcome?: SweepCellOutcomeCode;
}

export interface SweepResult {
  runId: string;
  status: 'completed' | 'cancelled' | 'failed';
  axes: [ResolvedSweepAxis, ResolvedSweepAxis];
  metrics: SweepMetricSeries[];
  cellStatus: Uint16Array;
  cellOutcome: Uint8Array;
  cellTrim: SweepTrimCell[];
  inputHash: Sha256Hex;
  sweepRequestHash: Sha256Hex;
  stepHz: StepHz;
  seed: number;
  completedCount: number;
  error: ProtocolError | null;
}

export type ProtocolErrorCode =
  | 'E_PROTOCOL_VERSION' | 'E_BAD_MESSAGE' | 'E_BAD_CONFIG' | 'E_INFEASIBLE'
  | 'E_STALE_REVISION' | 'E_NOT_READY' | 'E_DISPOSED'
  | 'E_BUSY' | 'E_UNSUPPORTED' | 'E_WASM_INIT'
  | 'E_BUFFER_DETACHED' | 'E_NUMERICS' | 'E_SNAPSHOT_INVALID'
  | 'E_REPLAY_INCOMPATIBLE' | 'E_SWEEP_INVALID' | 'E_CANCELLED'
  | 'E_IO' | 'E_INTERNAL';
```

**已退役接口（`v0.12.4` PR-4 至 `v0.13.1` 移出 `@fs01/protocol`，不再受 AST 冻结锁约束）**：

- Worker RPC 信封与消息类型：`WORKER_PROTOCOL`（`fs01.worker.v6`）、`WorkerEnvelope`、`WorkerRequestType`、`WorkerResponseType`、`WorkerRequest`、`WorkerResponse`、`WorkerRequestPayload`、`WorkerResponsePayload`、`CACHE_BYPASS_REQUEST_TYPES`、`FrameMessagePayload`、`RecycleMessagePayload`、`TelemetrySamplesPayload`、`SweepGridPreparePayload`、`SweepGridPreparedResult`、`SweepCellFastPayload`、`SweepCellFastResult`、`SweepGridDisposePayload`、`EpisodeSolveComplete`、`EpisodeCancelRequest`、`SweepCancelAck`、`EpisodeEventSink`、`TelemetrySampleBatch`。
- Worker 后端、旧帧租约与零调用校验器：`PhysicsInit`、`TransportInit`、`PhysicsBackend`、`PHYSICS_BACKEND_METHODS`、`BackendKind`、`BackendCapabilities`、`BackendReady`、`RevisionToken`、`FrameView`、`TelemetrySampleRing`、`TELEMETRY_SAMPLE_V5_*`（72-word 旧布局）、`E_SAB_UNAVAILABLE`、`E_BAD_SEQUENCE`、`validateTransportInit`、`validatePhysicsInit`、`validateWorkerEnvelope`、`validateTelemetrySamplesPayload`、`validateBackendReady`、`validateSweepProgress`、`validateSweepCell`、`validateSweepCancelAck`、`validateEpisodeProgressChunk`、`validateEpisodeSolveComplete`、`validateEpisodeCancelRequest`、`validateEpisodeCancelAck`。
- 跨线程传输与 Worker 客户端模块：`shared.ts`、`transferable.ts`、`frame-view.ts`、`frame-io.ts`、`worker-lifecycle.ts`、`worker-client.ts`。

---

## 18. `v0.14.0` 硬件构型可行域、单源激励预映射与无损 v3 扫掠/自描述 Parquet 契约

本章冻结 `v0.14.0` 新增的跨语言入口与二进制/归档规范，并确立协议 `3.0` 清晰升版口径：`PROTOCOL_VERSION = 6`、`EPISODE_BUNDLE_VERSION = 3`、`FS01_REPLAY_FORMAT_MAJOR = 3`、`FS01_REPLAY_FORMAT_MINOR = 0`、`FS01_REPLAY_CONTRACT_ID = 'fs01.contracts.v0.14'`（Rust 与 TS 解码旧版 `FS02` v2 或 `FS01RPL6` `2.0 / 84-stride` 回放时均第一时间返回 `E_PROTOCOL_VERSION`）。

### 18.1 硬件构型可行域（`evaluate_plant_feasibility`）与单源激励预映射（`evaluate_excitation_preview`）

1. **硬件构型不变量（$\mathcal{I}_{\text{plant}}(\theta)$）**：`evaluate_plant_feasibility`（WASM 同步分片）与 Tauri 原生命令 `fs01_evaluate_plant_feasibility` / `fs01_cancel_plant_feasibility` 仅检验车辆本体与调校构型 $\theta = (\text{vehicle}, \text{setup})$ 的五杆装配闭合、悬架行程可达性、摩擦自锁与水平静载离地间隙，返回 §17.4 冻结的 `FeasibilityReportV1`。其结果与车速、弯道曲率、激励曲线及试车手模式严格正交。
2. **单源 Rust 激励预映射（`evaluate_excitation_preview`）**：取代前端影子物理估算，由 `crates/fs01-physics/src/premapper.rs`（`write_excitation_preview_json`）唯一产出 `ExcitationPreviewResult` JSON，前端 `apps/web/src/domain/machines/envelope.ts` 按以下冻结类型消费（受 `contract-drift.test.ts` AST 与 Rust 键名三方一致锁保护）：

```ts
export type DistanceMapTermination =
  | 'reached_target'
  | 'truncated_by_stop'
  | 'truncated_by_time_limit';

export interface PremapperPreviewSample {
  readonly t: number;
  readonly x: number;
  readonly speedKph: number;
}

export interface ExcitationPreviewResult {
  readonly domain: ExcitationDomain;
  readonly span: number;
  readonly targetDistanceM: number;
  readonly activeDurationS: number;
  readonly maxDecayTailS: number;
  readonly maxEstimatedDurationS: number;
  readonly reachedDistanceM: number;
  readonly coveredSpanM: number;
  readonly uncoveredSpanStartM: number | null;
  readonly termination: DistanceMapTermination;
  readonly truncatedByStop: boolean;
  readonly truncatedByTimeLimit: boolean;
  readonly stopDistanceM: number | null;
  readonly stopTimeS: number | null;
  readonly startSpeedKph: number;
  readonly endSpeedKph: number;
  readonly rearDelayAtStartS: number | null;
  readonly samples: readonly PremapperPreviewSample[];
}
```

### 18.2 瘦身 WASM 导出面（`crates/fs01-wasm`，12 项）

`crates/fs01-wasm/src/bindings.rs` 仅暴露以下 12 个生产 `#[wasm_bindgen(js_name = ...)]` 符号（与 `Lock 9` 瘦身 WASM 导出白名单及 `contract-drift.test.ts` 严格一致）：

| 导出符号 | 职责 |
| --- | --- |
| `init` | 返回当前 `PROTOCOL_VERSION`（`6`） |
| `evaluate_feasibility_and_slices` | 评估完整工况可行域与一维参数截面（`FeasibilityReportV1`） |
| `evaluate_plant_feasibility` | 评估纯硬件构型不变量 $\mathcal{I}_{\text{plant}}(\theta)$ 可行域与一维截面 |
| `evaluate_excitation_preview` | 单源 Rust 激励预映射，返回 `ExcitationPreviewResult` JSON |
| `compute_input_hash` | 计算规范输入 + `stepHz` + `seed` 的确定性 SHA-256 摘要 |
| `create_episode_job` | 创建可取消/分片的单车或多轨轨迹求解作业句柄 |
| `step_episode_job` | 分片推进求解并写入 174-word 渲染帧与 87-word 遥测视图 |
| `finish_episode_job` | 完成作业并封包返回 8 字节对齐 `FS02` v3 二进制载荷 |
| `cancel_episode_job` | 取消并释放指定作业句柄 |
| `export_episode_replay` | 导出确定性 `FS01RPL6`（可选 gzip）回放容器 |
| `decode_replay_to_episode_bundle` | 解码并校验 `FS01RPL6` 回放容器为单轨 `FS02` v3 载荷 |
| `run_self_tests` | 运行内置物理核自检套件并返回诊断 JSON |

### 18.3 无损 v3 扫掠二进制帧（`SWEEP_FINAL_FRAME_VERSION = 3`）与 `SweepCellOutcome` 终止状态编码

Tauri 原生扫掠通道与开发期二进制扫掠桥共用以下二进制帧常量（Rust `crates/fs01-physics/src/sweep.rs` 与 TS `apps/web/src/platform/desktop/native-sweep.ts` 双端冻结）：

- 帧类型字节：`SWEEP_FRAME_CELL_BATCH = 0x01`（增量单元格批次帧）、`SWEEP_FRAME_FINAL_RESULT = 0x02`（最终结果汇总帧）；
- 最终帧版本号：`SWEEP_FINAL_FRAME_VERSION = 3`（非 `3` 必须拒绝并返回 `E_PROTOCOL_VERSION`）；未完成占位码 `SWEEP_CELL_OUTCOME_PENDING = 0xFF`。
- **`0x01` 批次帧布局**：16 B 小端头（`type: u8 = 0x01`, `pad: u8`, `cellCount: u16`, `completedCount: u32`, `totalCount: u32`, `metricCount: u32`），后接 `cellCount` 条记录；每条记录为 `cellIndex: u32` + `status: u16` + `outcome: u8` + `pad: u8` + `metrics: [f64; metricCount]`（无损传递单格终止原因与全部指标）。
- **`0x02` 最终结果帧（v3）布局**：32 B 小端头（`type: u8 = 0x02`, `status: u8`, `version: u16 = 3`, `nx: u32`, `ny: u32`, `metricCount: u32`, `completedCount: u32`, `stepHz: u32`, `metaLen: u32`, `reserved: u32`），后接 8 字节对齐的 UTF-8 元数据 JSON、双轴 `f64[nx + ny]`、`cellStatus: u16[total]` 与 `cellOutcome: u8[total]`（8 字节对齐）、`cellTrim`（`achievedLatG/maxLatG` `f64[2*total]` + `limitAxleCode: u8[total]`，8 字节对齐）以及列主序指标矩阵 `f64[metricCount * total]`。

`SweepCellOutcome` 8 态编码在 `crates/fs01-physics/src/sweep.rs`、`packages/protocol/src/sweep.ts` 与二进制帧 `cellOutcome`（`Uint8Array`）中严格一一对应：

| `code`（`u8`） | `SweepCellOutcome` | 语义 |
| ---: | --- | --- |
| 0 | `settled` | 轨迹在动态激励后于稳态窗口内正常收敛 |
| 1 | `stopped_and_settled` | 车辆刹停并在停稳窗口内收敛 |
| 2 | `unsettled_tail_cap` | 触及最大衰减尾段上限仍未完全收敛 |
| 3 | `global_time_cap` | 触及全局 60 s 仿真时长硬上限 |
| 4 | `departed_cutoff` | 发生失控截断（保留失控前合法指标与诊断） |
| 5 | `trim_unreachable` | 目标工况初始配平不可达 |
| 6 | `plant_infeasible` | 硬件构型不变量 $\mathcal{I}_{\text{plant}}(\theta)$ 不可行 |
| 7 | `numerics_diverged` | 数值积分发散或产生非法非有限值 |

### 18.4 自描述 Parquet 扫掠归档元数据（`fs01.sweep_manifest.v1`）

原生扫掠 Parquet 导出必须在文件级 Key-Value 元数据写入键 `fs01.sweep_manifest.v1`（`SWEEP_PARQUET_MANIFEST_KEY`），其值为 `SweepParquetManifestV1` 的 `camelCase` JSON 序列化字符串，使任意导出的 `.parquet` 文件脱离 UI 会话即可完整复现扫掠请求与输入哈希：

| JSON 字段 | Rust 字段 | 类型 | 语义 |
| --- | --- | --- | --- |
| `schemaVersion` | `schema_version` | `u32` | 清单架构版本（当前 `1`） |
| `appVersion` | `app_version` | `string` | 产出该归档的应用语义版本（`CARGO_PKG_VERSION`） |
| `protocolVersion` | `protocol_version` | `u32` | 产出该归档的协议版本号（`PROTOCOL_VERSION`） |
| `runId` | `run_id` | `string` | 本次扫掠运行 ID |
| `xAxis` | `x_axis` | `SweepAxis` | X 轴调校路径、起止值与网格点数 |
| `yAxis` | `y_axis` | `SweepAxis` | Y 轴调校路径、起止值与网格点数 |
| `baseInput` | `base_input` | `PhysicsInputV1` | 完整基准物理输入快照 |
| `driver` | `driver` | `DriverSpecV1` | 局部旋量试车手模式与参数快照 |
| `stepHz` | `step_hz` | `u32` | 物理积分步频（`500 \| 1000 \| 2000`） |
| `seed` | `seed` | `u64` | 确定性随机种子 |
| `metrics` | `metrics` | `SweepMetric[]` | 导出指标有序列表 |
| `inputHash` | `input_hash` | `Sha256Hex` | 基准物理输入 SHA-256 摘要 |
| `sweepRequestHash` | `sweep_request_hash` | `Sha256Hex` | 完整扫掠请求 SHA-256 摘要 |
