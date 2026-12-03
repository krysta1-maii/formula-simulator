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
    min: SETUP_NUMERIC_RANGES.brakeBias[0],
    max: SETUP_NUMERIC_RANGES.brakeBias[1],
    step: 0.5,
    format: fmtPct1,
  },
  {
    id: 'aeroLevel',
    layer: 'setup',
    label: '翼片下压力',
    min: SETUP_NUMERIC_RANGES.aeroLevel[0],
    max: SETUP_NUMERIC_RANGES.aeroLevel[1],
    step: 1,
    format: fmtPctInt,
  },
  {
    id: 'aeroBalance',
    layer: 'setup',
    label: '前气动平衡',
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
    min: SETUP_NUMERIC_RANGES.wheelRateF[0],
    max: SETUP_NUMERIC_RANGES.wheelRateF[1],
    step: 1,
    format: fmtWheelRate,
  },
  {
    id: 'wheelRateR',
    layer: 'setup',
    label: '后轮心率',
    min: SETUP_NUMERIC_RANGES.wheelRateR[0],
    max: SETUP_NUMERIC_RANGES.wheelRateR[1],
    step: 1,
    format: fmtWheelRate,
  },
  {
    id: 'dampingF',
    layer: 'setup',
    label: '前阻尼比',
    min: SETUP_NUMERIC_RANGES.dampingF[0],
    max: SETUP_NUMERIC_RANGES.dampingF[1],
    step: 0.01,
    format: fmtDamping,
  },
  {
    id: 'dampingR',
    layer: 'setup',
    label: '后阻尼比',
    min: SETUP_NUMERIC_RANGES.dampingR[0],
    max: SETUP_NUMERIC_RANGES.dampingR[1],
    step: 0.01,
    format: fmtDamping,
  },
  {
    id: 'arbFront',
    layer: 'setup',
    label: '前防倾杆',
    min: SETUP_NUMERIC_RANGES.arbFront[0],
    max: SETUP_NUMERIC_RANGES.arbFront[1],
    step: 1,
    format: fmtPctInt,
  },
  {
    id: 'arbRear',
    layer: 'setup',
    label: '后防倾杆',
    min: SETUP_NUMERIC_RANGES.arbRear[0],
    max: SETUP_NUMERIC_RANGES.arbRear[1],
    step: 1,
    format: fmtPctInt,
  },
  {
    id: 'rideHeightF',
    layer: 'setup',
    label: '前静态车高',
    min: SETUP_NUMERIC_RANGES.rideHeightF[0],
    max: SETUP_NUMERIC_RANGES.rideHeightF[1],
    step: 1,
    format: fmtMmInt,
  },
  {
    id: 'rideHeightR',
    layer: 'setup',
    label: '后静态车高',
    min: SETUP_NUMERIC_RANGES.rideHeightR[0],
    max: SETUP_NUMERIC_RANGES.rideHeightR[1],
    step: 1,
    format: fmtMmInt,
  },
  {
    id: 'bumpStopGapF',
    layer: 'setup',
    label: '前限位间隙',
    min: SETUP_NUMERIC_RANGES.bumpStopGapF[0],
    max: SETUP_NUMERIC_RANGES.bumpStopGapF[1],
    step: 1,
    format: fmtMmInt,
  },
  {
    id: 'bumpStopGapR',
    layer: 'setup',
    label: '后限位间隙',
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
    min: SPEC_NUMERIC_RANGES.dryMass[0],
    max: SPEC_NUMERIC_RANGES.dryMass[1],
    step: 1,
    format: fmtKgInt,
  },
  {
    id: 'fuelMass',
    layer: 'setup',
    label: '载油量',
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
    min: SETUP_NUMERIC_RANGES.frontWeightPct[0],
    max: SETUP_NUMERIC_RANGES.frontWeightPct[1],
    step: 0.1,
    format: fmtPct1,
  },
  {
    id: 'cgHeight',
    layer: 'setup',
    label: '质心高度',
    min: SETUP_NUMERIC_RANGES.cgHeight[0],
    max: SETUP_NUMERIC_RANGES.cgHeight[1],
    step: 0.005,
    format: fmtMeter3,
  },
  {
    id: 'cgLateral',
    layer: 'setup',
    label: '质心横偏',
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
    min: SPEC_NUMERIC_RANGES.inertiaScale[0],
    max: SPEC_NUMERIC_RANGES.inertiaScale[1],
    step: 0.01,
    format: (v) => `${v.toFixed(2)}×`,
  },
  {
    id: 'maxDriveTorque',
    layer: 'spec',
    label: '后轴驱动扭矩',
    min: SPEC_NUMERIC_RANGES.maxDriveTorque[0],
    max: SPEC_NUMERIC_RANGES.maxDriveTorque[1],
    step: 100,
    format: fmtTorque,
  },
  {
    id: 'maxBrakeTorque',
    layer: 'spec',
    label: '峰值制动矩',
    min: SPEC_NUMERIC_RANGES.maxBrakeTorque[0],
    max: SPEC_NUMERIC_RANGES.maxBrakeTorque[1],
    step: 500,
    format: fmtTorque,
  },
  {
    id: 'aeroRefClA',
    layer: 'spec',
    label: '基准 ClA',
    min: SPEC_NUMERIC_RANGES.aeroRefClA[0],
    max: SPEC_NUMERIC_RANGES.aeroRefClA[1],
    step: 0.05,
    format: fmtAeroArea,
  },
  {
    id: 'aeroRefCdA',
    layer: 'spec',
    label: '基准 CdA',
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
    min: INPUT_NUMERIC_RANGES.steerDeg[0],
    max: INPUT_NUMERIC_RANGES.steerDeg[1],
    step: 0.5,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'throttle',
    layer: 'input',
    label: '油门',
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
    min: CONDITION_NUMERIC_RANGES.slope[0],
    max: CONDITION_NUMERIC_RANGES.slope[1],
    step: 0.1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'bank',
    layer: 'condition',
    label: '横坡角',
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
  readonly hint: string;
  readonly items: readonly ViewToggleMeta[];
}

export const VIEW_TOGGLE_SECTIONS: readonly ViewToggleSectionMeta[] = Object.freeze<readonly ViewToggleSectionMeta[]>([
  Object.freeze<ViewToggleSectionMeta>({
    title: '次世代物理同源 3D 特效',
    hint: '05 · FX (R3-4)',
    items: Object.freeze<readonly ViewToggleMeta[]>([
      { id: 'showBrakeGlow', title: '制动盘热辐射', desc: '热模型驱动暗红→亮橙黑体自发光' },
      { id: 'showSparks', title: '底板擦地火花', desc: 'bumpStopForce > 0 触发钛合金滑块火花' },
      { id: 'showTireMarks', title: '动态胎印与锁死青烟', desc: '轮胎 LOCK / SPIN / SLIDE 驱动胎印与青烟' },
      { id: 'showAeroFlow', title: '三维气动流线', desc: '前后翼 / 扩散器 CoP 动态气流丝带' },
    ]),
  }),
  Object.freeze<ViewToggleSectionMeta>({
    title: '工程矢量与剖视叠加层',
    hint: '05 · OVERLAY',
    items: Object.freeze<readonly ViewToggleMeta[]>([
      { id: 'xray', title: '车身 X-Ray 透视剖视', desc: '透明车壳，检查摇臂、扭杆、减震筒与 ARB' },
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
