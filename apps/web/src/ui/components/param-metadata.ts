import type { ChassisPreset, SetupV3, ViewV3 } from '@fs01/protocol';
import {
  CONDITION_NUMERIC_RANGES,
  INPUT_NUMERIC_RANGES,
  RIG_DEFAULTS,
  SETUP_NUMERIC_RANGES,
  SPEC_NUMERIC_RANGES,
  getSpecDefaultForPreset,
} from '../../domain/persistence/defaults';
import { formatSigned } from './format';

export type SpecSliderId =
  | 'dryMass'
  | 'wheelbase'
  | 'trackFront'
  | 'trackRear'
  | 'wheelRadius'
  | 'inertiaScale'
  | 'maxDriveTorque'
  | 'maxBrakeTorque'
  | 'aeroRefClA'
  | 'aeroRefCdA';

export type SetupSliderId = Exclude<keyof SetupV3, 'tireCompound'>;

export type ConditionSliderId = 'speedKph' | 'targetLatG' | 'slope' | 'bank' | 'surfaceGrip';

export type InputSliderId = keyof typeof INPUT_NUMERIC_RANGES;

export type ParamSliderId = SpecSliderId | SetupSliderId | ConditionSliderId | InputSliderId;

export type ParamLayer = 'spec' | 'setup' | 'condition' | 'input';

interface ParamSliderMetaBase<L extends ParamLayer, K extends ParamSliderId> {
  readonly id: K;
  readonly layer: L;
  readonly param?: string;
  readonly label: string;
  readonly note?: string;
  readonly desc?: string;
  readonly resetLabel?: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly isPercent?: boolean;
  readonly marksCustomChassis?: boolean;
  readonly format: (value: number) => string;
}

export type SpecParamSliderMeta = ParamSliderMetaBase<'spec', SpecSliderId>;
export type SetupParamSliderMeta = ParamSliderMetaBase<'setup', SetupSliderId>;
export type ConditionParamSliderMeta = ParamSliderMetaBase<'condition', ConditionSliderId>;
export type InputParamSliderMeta = ParamSliderMetaBase<'input', InputSliderId>;

export type ParamSliderMeta =
  | SpecParamSliderMeta
  | SetupParamSliderMeta
  | ConditionParamSliderMeta
  | InputParamSliderMeta;

function fmtSignedZeroDeg(value: number): string {
  return `${Math.abs(value) < 0.05 ? '0.0' : formatSigned(value, 1)}°`;
}

function fmtSignedZeroG(value: number): string {
  return `${Math.abs(value) < 0.05 ? '0.0' : formatSigned(value, 1)} G`;
}

function fmtPct1(value: number): string {
  return `${value.toFixed(1)}%`;
}

function fmtPctInt(value: number): string {
  return `${Math.round(value)}%`;
}

function fmtUnitPct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function fmtMmInt(value: number): string {
  return `${Math.round(value)} mm`;
}

function fmtKgInt(value: number): string {
  return `${Math.round(value)} kg`;
}

function fmtMeter3(value: number): string {
  return `${value.toFixed(3)} m`;
}

function fmtWheelRate(value: number): string {
  return `${Math.round(value)} N/mm`;
}

function fmtDamping(value: number): string {
  return `${value.toFixed(2)} ζ`;
}

function fmtTorque(value: number): string {
  return `${Math.round(value)} N·m`;
}

function fmtAeroArea(value: number): string {
  return `${value.toFixed(2)} m²`;
}

export const PARAM_SLIDER_METADATA: readonly ParamSliderMeta[] = Object.freeze([
  // ==================== SETUP: AERO & TIRE ====================
  {
    id: 'brakeBias',
    layer: 'setup',
    label: '前轴制动分配',
    note: 'Brake Bias',
    desc: '前轴制动力占总制动力的百分比。增大使制动更偏前轴、车尾更稳但前轮更易锁死；减小可辅助带刹入弯，但过小易导致后轮抱死甩尾。',
    min: SETUP_NUMERIC_RANGES.brakeBias[0],
    max: SETUP_NUMERIC_RANGES.brakeBias[1],
    step: 0.5,
    format: fmtPct1,
  },
  {
    id: 'aeroLevel',
    layer: 'setup',
    label: '翼片下压力',
    desc: '前后翼片气动负荷挡位（0–100%）。提高同时增大下压力（ClA）与空气阻力（CdA），利于高速弯抓地；降低可减小阻力以提升直道极速。',
    min: SETUP_NUMERIC_RANGES.aeroLevel[0],
    max: SETUP_NUMERIC_RANGES.aeroLevel[1],
    step: 1,
    format: fmtPctInt,
  },
  {
    id: 'aeroBalance',
    layer: 'setup',
    label: '前气动平衡',
    desc: '气动压力中心（CoP）分配至前轴的下压力占比。高于静载前轴比时高速偏转向过度、车头更锐利；低于静载前轴比时高速车尾更稳定。',
    min: SETUP_NUMERIC_RANGES.aeroBalance[0],
    max: SETUP_NUMERIC_RANGES.aeroBalance[1],
    step: 0.5,
    format: fmtPct1,
  },

  // ==================== SETUP: SUSPENSION ====================
  {
    id: 'wheelRateF',
    layer: 'setup',
    label: '前轮心率',
    desc: '前轮轮心处等效垂向弹簧刚度（N/mm）。增大可抑制刹车点头并提高垂向固有频率，同时拉高前侧倾刚度比，使稳态弯道更偏转向不足。',
    min: SETUP_NUMERIC_RANGES.wheelRateF[0],
    max: SETUP_NUMERIC_RANGES.wheelRateF[1],
    step: 1,
    format: fmtWheelRate,
  },
  {
    id: 'wheelRateR',
    layer: 'setup',
    label: '后轮心率',
    desc: '后轮轮心处等效垂向弹簧刚度（N/mm）。增大可加强加速与高速下压力支撑，同时降低前侧倾刚度比，使弯中平衡更偏向转向过度。',
    min: SETUP_NUMERIC_RANGES.wheelRateR[0],
    max: SETUP_NUMERIC_RANGES.wheelRateR[1],
    step: 1,
    format: fmtWheelRate,
  },
  {
    id: 'dampingF',
    layer: 'setup',
    label: '前阻尼比',
    desc: '前悬架垂向临界阻尼比 ζ。增大可加快冲击与俯仰收敛、提升入弯瞬态响应；过小易产生余振，过大则吃路肩时轮载波动加剧。',
    min: SETUP_NUMERIC_RANGES.dampingF[0],
    max: SETUP_NUMERIC_RANGES.dampingF[1],
    step: 0.01,
    format: fmtDamping,
  },
  {
    id: 'dampingR',
    layer: 'setup',
    label: '后阻尼比',
    desc: '后悬架垂向临界阻尼比 ζ。控制后轴在过路肩、加速抬头与高速起伏中的能量耗散，适当高于前轴有助于稳定出弯姿态。',
    min: SETUP_NUMERIC_RANGES.dampingR[0],
    max: SETUP_NUMERIC_RANGES.dampingR[1],
    step: 0.01,
    format: fmtDamping,
  },
  {
    id: 'arbFront',
    layer: 'setup',
    label: '前防倾杆',
    desc: '前防倾杆（ARB）刚度挡位，仅在左右轮反相侧倾时生效。调硬提高前侧倾刚度比并增大外侧前轮载荷转移，趋向稳态转向不足。',
    min: SETUP_NUMERIC_RANGES.arbFront[0],
    max: SETUP_NUMERIC_RANGES.arbFront[1],
    step: 1,
    format: fmtPctInt,
  },
  {
    id: 'arbRear',
    layer: 'setup',
    label: '后防倾杆',
    desc: '后防倾杆（ARB）刚度挡位，抵抗后轴侧倾而不改变同相升沉刚度。调硬降低前侧倾刚度比、增强弯中旋转性，过硬会削弱出弯牵引。',
    min: SETUP_NUMERIC_RANGES.arbRear[0],
    max: SETUP_NUMERIC_RANGES.arbRear[1],
    step: 1,
    format: fmtPctInt,
  },
  {
    id: 'rideHeightF',
    layer: 'setup',
    label: '前静态车高',
    desc: '静止水平状态下前底板基准离地间隙（mm）。降低可压低重心并增强地面效应，但压缩行程缩短，重刹或吃路肩时更易触底。',
    min: SETUP_NUMERIC_RANGES.rideHeightF[0],
    max: SETUP_NUMERIC_RANGES.rideHeightF[1],
    step: 1,
    format: fmtMmInt,
  },
  {
    id: 'rideHeightR',
    layer: 'setup',
    label: '后静态车高',
    desc: '静止水平状态下后底板基准离地间隙（mm）。与前车高之差形成静态前倾角（Rake），适当抬高可为高速下压力预留压缩余量。',
    min: SETUP_NUMERIC_RANGES.rideHeightR[0],
    max: SETUP_NUMERIC_RANGES.rideHeightR[1],
    step: 1,
    format: fmtMmInt,
  },
  {
    id: 'bumpStopGapF',
    layer: 'setup',
    label: '前限位间隙',
    desc: '前悬架从静平衡位置到接触缓冲限位块的自由压缩行程（mm）。过小会导致重刹或高速下压时过早顶死限位块，引发前轮载荷突增。',
    min: SETUP_NUMERIC_RANGES.bumpStopGapF[0],
    max: SETUP_NUMERIC_RANGES.bumpStopGapF[1],
    step: 1,
    format: fmtMmInt,
  },
  {
    id: 'bumpStopGapR',
    layer: 'setup',
    label: '后限位间隙',
    desc: '后悬架从静平衡位置到接触缓冲限位块的自由压缩行程（mm）。决定高速下压力叠加路肩冲击时的底板保护与后轴刚度突变边界。',
    min: SETUP_NUMERIC_RANGES.bumpStopGapR[0],
    max: SETUP_NUMERIC_RANGES.bumpStopGapR[1],
    step: 1,
    format: fmtMmInt,
  },

  // ==================== MASS & CG ====================
  {
    id: 'dryMass',
    layer: 'spec',
    label: '干重',
    desc: '不含燃油的整车干重（kg）。增大使四角静态基载等比上升、固有频率按 1/√m 下降，并加重加速、制动与过弯惯性负荷。',
    min: SPEC_NUMERIC_RANGES.dryMass[0],
    max: SPEC_NUMERIC_RANGES.dryMass[1],
    step: 1,
    format: fmtKgInt,
  },
  {
    id: 'fuelMass',
    layer: 'setup',
    label: '载油量',
    desc: '随车燃油质量（kg），叠加于总质量之上。载油增加会抬高四角静载、降低垂向固有频率并拉长制动距离，用于对比满油与轻油工况。',
    min: SETUP_NUMERIC_RANGES.fuelMass[0],
    max: SETUP_NUMERIC_RANGES.fuelMass[1],
    step: 1,
    format: fmtKgInt,
  },
  {
    id: 'frontWeightPct',
    layer: 'setup',
    label: '前轴静载比',
    note: 'CG 纵向位置',
    desc: '静态水平状态下前轴承担的整车质量百分比。增大使质心前移、前轴基载更高；其与前侧倾刚度比、气动平衡的差值决定稳态转向倾向。',
    min: SETUP_NUMERIC_RANGES.frontWeightPct[0],
    max: SETUP_NUMERIC_RANGES.frontWeightPct[1],
    step: 0.1,
    format: fmtPct1,
  },
  {
    id: 'cgHeight',
    layer: 'setup',
    label: '质心高度',
    desc: '整车质心距地面的垂向高度（m）。质心越高，制动俯仰与过弯侧倾的载荷转移力臂越大，外侧轮负荷加重并削弱总体机械抓地力。',
    min: SETUP_NUMERIC_RANGES.cgHeight[0],
    max: SETUP_NUMERIC_RANGES.cgHeight[1],
    step: 0.005,
    format: fmtMeter3,
  },
  {
    id: 'cgLateral',
    layer: 'setup',
    label: '质心横偏',
    desc: '整车质心相对车身纵向对称面的横向偏移（m，正右负左）。用于评估左右配重不均对四角静态载荷与左右弯对称性的影响。',
    min: SETUP_NUMERIC_RANGES.cgLateral[0],
    max: SETUP_NUMERIC_RANGES.cgLateral[1],
    step: 0.005,
    format: (v) => `${formatSigned(v, 3)} m`,
  },

  // ==================== SPEC: CHASSIS GEOMETRY & POWERTRAIN ====================
  {
    id: 'wheelbase',
    layer: 'spec',
    label: '轴距',
    desc: '前轴中心至后轴中心的纵向距离（m）。加长轴距可提高俯仰刚度与高速直行稳定性，缩短轴距则降低横摆惯量、提升低速弯敏捷性。',
    min: SPEC_NUMERIC_RANGES.wheelbase[0],
    max: SPEC_NUMERIC_RANGES.wheelbase[1],
    step: 0.01,
    marksCustomChassis: true,
    format: fmtMeter3,
  },
  {
    id: 'trackFront',
    layer: 'spec',
    label: '前轮距',
    desc: '前轴左右轮胎接地中心横向间距（m）。加宽前轮距按轮距平方比例增大前侧倾刚度，减少前轴横向载荷转移。',
    min: SPEC_NUMERIC_RANGES.trackFront[0],
    max: SPEC_NUMERIC_RANGES.trackFront[1],
    step: 0.005,
    marksCustomChassis: true,
    format: fmtMeter3,
  },
  {
    id: 'trackRear',
    layer: 'spec',
    label: '后轮距',
    desc: '后轴左右轮胎接地中心横向间距（m）。加宽后轮距按轮距平方比例增大后侧倾刚度，增强后轴抗侧倾与弯中支撑。',
    min: SPEC_NUMERIC_RANGES.trackRear[0],
    max: SPEC_NUMERIC_RANGES.trackRear[1],
    step: 0.005,
    marksCustomChassis: true,
    format: fmtMeter3,
  },
  {
    id: 'wheelRadius',
    layer: 'spec',
    label: '轮胎半径',
    desc: '轮胎有效滚动半径（m）。决定轮速与线速度的换算比例，以及驱动与制动扭矩在接地点转化为纵向轮胎力的力臂长度。',
    min: SPEC_NUMERIC_RANGES.wheelRadius[0],
    max: SPEC_NUMERIC_RANGES.wheelRadius[1],
    step: 0.005,
    marksCustomChassis: true,
    format: fmtMeter3,
  },
  {
    id: 'inertiaScale',
    layer: 'spec',
    label: '惯量集中系数',
    desc: '车身侧倾/横摆/俯仰转动惯量的缩放倍率。增大使车身姿态响应更平缓、侧倾/俯仰固有频率降低；减小则转向与俯仰瞬态更敏捷。',
    min: SPEC_NUMERIC_RANGES.inertiaScale[0],
    max: SPEC_NUMERIC_RANGES.inertiaScale[1],
    step: 0.01,
    format: (v) => `${v.toFixed(2)}×`,
  },
  {
    id: 'maxDriveTorque',
    layer: 'spec',
    label: '后轴驱动扭矩',
    desc: '后轴最大可用驱动扭矩上限（N·m）。与油门开度共同决定后轮加速推力，扭矩过高或附着不足时易触发后轮空转。',
    min: SPEC_NUMERIC_RANGES.maxDriveTorque[0],
    max: SPEC_NUMERIC_RANGES.maxDriveTorque[1],
    step: 100,
    format: fmtTorque,
  },
  {
    id: 'maxBrakeTorque',
    layer: 'spec',
    label: '峰值制动矩',
    desc: '整车峰值制动扭矩上限（N·m），按前轴制动分配拆至前后轴。增大可缩短制动距离，但超过轮胎附着极限会引发车轮抱死。',
    min: SPEC_NUMERIC_RANGES.maxBrakeTorque[0],
    max: SPEC_NUMERIC_RANGES.maxBrakeTorque[1],
    step: 500,
    format: fmtTorque,
  },
  {
    id: 'aeroRefClA',
    layer: 'spec',
    label: '基准 ClA',
    desc: '整车参考下压力面积系数 Cl·A（m²）。与翼片下压力挡位共同决定 300 km/h 基准下压力及高速行驶时的动态法向载荷增益。',
    min: SPEC_NUMERIC_RANGES.aeroRefClA[0],
    max: SPEC_NUMERIC_RANGES.aeroRefClA[1],
    step: 0.05,
    format: fmtAeroArea,
  },
  {
    id: 'aeroRefCdA',
    layer: 'spec',
    label: '基准 CdA',
    desc: '整车参考气动阻力面积系数 Cd·A（m²）。增大提高高速空气阻力与收油减速度，直接影响升阻比（L/D）与直道尾速。',
    min: SPEC_NUMERIC_RANGES.aeroRefCdA[0],
    max: SPEC_NUMERIC_RANGES.aeroRefCdA[1],
    step: 0.02,
    format: fmtAeroArea,
  },

  // ==================== INPUT: REALTIME CONTROLS ====================
  {
    id: 'steerDeg',
    layer: 'input',
    param: 'steer',
    label: '前轮转角',
    note: '实时输入',
    desc: '前轮实时转向角输入（°，正右负左）。勾选“定角”可锁定转角观察稳态侧倾与载荷转移，取消则松手自动回零。',
    min: INPUT_NUMERIC_RANGES.steerDeg[0],
    max: INPUT_NUMERIC_RANGES.steerDeg[1],
    step: 0.5,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'throttle',
    layer: 'input',
    label: '油门',
    desc: '实时油门开度（0–100%），按比例输出后轴驱动扭矩。用于观察起步抬头、后轴加载及大油门出弯时的后轮抓地极限。',
    min: INPUT_NUMERIC_RANGES.throttle[0],
    max: INPUT_NUMERIC_RANGES.throttle[1],
    step: 0.01,
    isPercent: true,
    format: fmtUnitPct,
  },
  {
    id: 'brake',
    layer: 'input',
    label: '制动',
    desc: '实时制动踏板开度（0–100%），按前后制动分配施加制动力矩。用于观察重刹点头、前车高压缩触底与抱死临界点。',
    min: INPUT_NUMERIC_RANGES.brake[0],
    max: INPUT_NUMERIC_RANGES.brake[1],
    step: 0.01,
    isPercent: true,
    format: fmtUnitPct,
  },

  // ==================== CONDITION: TRIM & ROAD ====================
  {
    id: 'speedKph',
    layer: 'condition',
    label: '巡航车速',
    desc: '稳态巡航或试验场目标车速（km/h）。气动下压力与阻力随车速平方增长；勾选“定速”由后轮闭环维持当前目标车速。',
    min: CONDITION_NUMERIC_RANGES.speedKph[0],
    max: CONDITION_NUMERIC_RANGES.speedKph[1],
    step: 5,
    format: (v) => `${Math.round(v)} km/h`,
  },
  {
    id: 'targetLatG',
    layer: 'condition',
    label: '定弯目标侧向 G',
    note: '正右 / 负左',
    desc: '稳态定弯工况下的目标侧向加速度（G，正右弯 / 负左弯）。用于直接配平恒定离心力作用下的稳态侧倾角与左右载荷转移。',
    resetLabel: '目标侧向 G',
    min: CONDITION_NUMERIC_RANGES.targetLatG[0],
    max: CONDITION_NUMERIC_RANGES.targetLatG[1],
    step: 0.1,
    format: fmtSignedZeroG,
  },
  {
    id: 'slope',
    layer: 'condition',
    label: '纵坡角',
    desc: '台架或路面纵向坡度角（°，正上坡 / 负下坡）。通过重力纵向分量模拟静态前后轴荷转移与俯仰平衡变化。',
    min: CONDITION_NUMERIC_RANGES.slope[0],
    max: CONDITION_NUMERIC_RANGES.slope[1],
    step: 0.1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'bank',
    layer: 'condition',
    label: '横坡角',
    desc: '台架或路面横向倾斜角（°）。通过重力横向分量模拟持续侧向载荷偏移与静态侧倾响应。',
    min: CONDITION_NUMERIC_RANGES.bank[0],
    max: CONDITION_NUMERIC_RANGES.bank[1],
    step: 0.1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'surfaceGrip',
    layer: 'condition',
    param: 'friction',
    label: '路面附着系数',
    note: 'μ',
    desc: '路面与轮胎之间的峰值摩擦附着系数 μ。直接缩放轮胎摩擦圆上限，调低可模拟湿地或低附着路面下的滑移与锁死边界。',
    min: CONDITION_NUMERIC_RANGES.surfaceGrip[0],
    max: CONDITION_NUMERIC_RANGES.surfaceGrip[1],
    step: 0.01,
    format: (v) => v.toFixed(2),
  },
]);

export const PARAM_SLIDER_BY_ID: Readonly<Record<ParamSliderId, ParamSliderMeta>> = Object.freeze(
  Object.fromEntries(PARAM_SLIDER_METADATA.map((item) => [item.id, item])) as Record<
    ParamSliderId,
    ParamSliderMeta
  >,
);

/**
 * Resolves the single-source default value for a parameter slider.
 * For `spec` parameters, restores the active chassis preset's value
 * (falling back to `modern` when `chassisPreset === 'custom'`).
 */
export function resolveParamSliderDefault(
  id: ParamSliderId,
  chassisPreset: ChassisPreset = 'modern',
): number {
  const meta = PARAM_SLIDER_BY_ID[id];
  switch (meta.layer) {
    case 'spec':
      return getSpecDefaultForPreset(meta.id, chassisPreset);
    case 'setup':
      return RIG_DEFAULTS.setup[meta.id];
    case 'condition':
      return RIG_DEFAULTS.condition[meta.id];
    case 'input':
      return RIG_DEFAULTS.input[meta.id];
  }
}

export type BooleanViewKey = keyof {
  [K in keyof ViewV3 as ViewV3[K] extends boolean ? K : never]: true;
};

export interface ViewToggleMeta {
  readonly id: BooleanViewKey;
  readonly title: string;
  readonly desc: string;
}

export interface ViewToggleSectionMeta {
  readonly title: string;
  readonly items: readonly ViewToggleMeta[];
}

export const VIEW_TOGGLE_SECTIONS: readonly ViewToggleSectionMeta[] = Object.freeze<readonly ViewToggleSectionMeta[]>([
  Object.freeze<ViewToggleSectionMeta>({
    title: '次世代物理同源 3D 特效',
    items: Object.freeze<readonly ViewToggleMeta[]>([
      { id: 'showBrakeGlow', title: '制动盘热辐射', desc: '热模型驱动暗红→亮橙黑体自发光' },
      { id: 'showSparks', title: '底板擦地火花', desc: 'bumpStopForce > 0 触发钛合金滑块火花' },
      { id: 'showTireMarks', title: '动态胎印与锁死青烟', desc: '轮胎锁死 / 空转 / 滑移驱动胎印与青烟' },
      { id: 'showAeroFlow', title: '三维气动流线', desc: '前后翼 / 扩散器 CoP 动态气流丝带' },
    ]),
  }),
  Object.freeze<ViewToggleSectionMeta>({
    title: '工程矢量与剖视叠加层',
    items: Object.freeze<readonly ViewToggleMeta[]>([
      { id: 'xray', title: '车身透视剖视', desc: '透明车壳，检查摇臂、扭杆、减震筒与 ARB' },
      { id: 'showLoads', title: '轮载法向矢量', desc: '显示四角法向力箭头' },
      { id: 'showTireForces', title: '轮胎切向力矢量', desc: '接地点驱动、制动与侧偏合力' },
      { id: 'showAeroCoP', title: '气动压力中心 CoP', desc: '显示下压力作用点与压力中心标注' },
      { id: 'showCG', title: '质心与重力线 CG', desc: '世界竖直投影线与 CG 高度标注' },
      { id: 'showLabels', title: '三维浮动载荷标注', desc: '无模糊轻量 HUD 实时数值标签' },
      { id: 'showParts', title: '机构名称标注', desc: '剖视时显示转向、传动与 ARB 标注' },
      { id: 'showTires', title: '渲染轮胎与轮辋', desc: '关闭可无遮挡观察悬架立柱与制动卡钳' },
    ]),
  }),
]);
