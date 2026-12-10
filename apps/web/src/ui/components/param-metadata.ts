import { createSignal, type Accessor } from 'solid-js';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  FIELD_PATH_TO_SUBSYSTEM,
  type SceneOverlaysV1,
  type SubsystemFieldPath,
  type SubsystemId,
} from '@fs01/protocol';
import {
  BOUNDARY_NUMERIC_RANGES,
  SETUP_NUMERIC_RANGES,
  VEHICLE_NUMERIC_RANGES,
  type BoundaryNumericKey,
  type SetupNumericKey,
  type VehicleNumericKey,
} from '../../domain/machines';
import type { WorkstationStore } from '../../domain/workstation';
import { formatSigned } from './format';

export type VehicleSliderId = VehicleNumericKey;
export type SetupSliderId = SetupNumericKey;
export type BoundarySliderId = BoundaryNumericKey;
export type ParamSliderId = VehicleSliderId | SetupSliderId | BoundarySliderId;
export type ParamLayer = 'vehicle' | 'setup' | 'boundary';

interface ParamSliderMetaBase<L extends ParamLayer, K extends ParamSliderId> {
  readonly id: K;
  readonly path: `${L}.${K}`;
  readonly layer: L;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly note?: string;
  readonly desc: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly decimals: number;
  readonly format: (value: number) => string;
}

export type VehicleParamSliderMeta = ParamSliderMetaBase<'vehicle', VehicleSliderId>;
export type SetupParamSliderMeta = ParamSliderMetaBase<'setup', SetupSliderId>;
export type BoundaryParamSliderMeta = ParamSliderMetaBase<'boundary', BoundarySliderId>;

export type ParamSliderMeta =
  | VehicleParamSliderMeta
  | SetupParamSliderMeta
  | BoundaryParamSliderMeta;

function fmtSignedZeroDeg(value: number): string {
  return `${Math.abs(value) < 0.05 ? '0.0' : formatSigned(value, 1)}°`;
}

function fmtSignedZeroMm(value: number): string {
  return `${Math.abs(value) < 0.05 ? '0.0' : formatSigned(value, 1)} mm`;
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

function fmtMmInt(value: number): string {
  return `${Math.round(value)} mm`;
}

function fmtKgInt(value: number): string {
  return `${Math.round(value)} kg`;
}

function fmtMeter3(value: number): string {
  return `${value.toFixed(3)} m`;
}

function fmtTorsionRate(value: number): string {
  return `${Math.round(value)} N·m/rad`;
}

function fmtDamperRate(value: number): string {
  return `${Math.round(value)} N·s/m`;
}

function fmtTorque(value: number): string {
  return `${Math.round(value)} N·m`;
}

function fmtAeroArea(value: number): string {
  return `${value.toFixed(2)} m²`;
}

export const PARAM_SLIDER_METADATA: readonly ParamSliderMeta[] = Object.freeze([
  {
    id: 'brakeBias',
    path: 'setup.brakeBias',
    layer: 'setup',
    label: '前轴制动分配',
    shortLabel: '前制动比',
    unit: '%',
    note: 'Brake Bias',
    desc: '前轴制动力占总制动力的百分比。增大使制动更偏前轴、车尾更稳但前轮更易锁死；减小可辅助带刹入弯，但过小易导致后轮抱死甩尾。',
    min: SETUP_NUMERIC_RANGES.brakeBias[0],
    max: SETUP_NUMERIC_RANGES.brakeBias[1],
    step: 0.5,
    decimals: 1,
    format: fmtPct1,
  },
  {
    id: 'aeroLevel',
    path: 'setup.aeroLevel',
    layer: 'setup',
    label: '翼片下压力挡位',
    shortLabel: '翼片下压',
    unit: '%',
    desc: '前后翼片气动负荷挡位（0–100%）。提高同时增大下压力（ClA）与空气阻力（CdA），利于高速弯抓地；降低可减小阻力以提升直道极速。',
    min: SETUP_NUMERIC_RANGES.aeroLevel[0],
    max: SETUP_NUMERIC_RANGES.aeroLevel[1],
    step: 1,
    decimals: 0,
    format: fmtPctInt,
  },
  {
    id: 'aeroBalance',
    path: 'setup.aeroBalance',
    layer: 'setup',
    label: '前气动平衡 CoP',
    shortLabel: '前气动平衡',
    unit: '%',
    desc: '气动压力中心（CoP）分配至前轴的下压力占比。高于静载前轴比时高速偏转向过度、车头更锐利；低于静载前轴比时高速车尾更稳定。',
    min: SETUP_NUMERIC_RANGES.aeroBalance[0],
    max: SETUP_NUMERIC_RANGES.aeroBalance[1],
    step: 0.5,
    decimals: 1,
    format: fmtPct1,
  },
  {
    id: 'torsionRateF',
    path: 'setup.torsionRateF',
    layer: 'setup',
    label: '前扭杆刚度 K_tbF',
    shortLabel: '前扭杆刚度',
    unit: 'N·m/rad',
    desc: '前车内弹减黑盒同轴扭杆本体扭转刚度（N·m/rad），经前推杆摇臂传递比自然涌现出等效轮心率。增大可抑制刹车点头并提高前侧倾刚度比。',
    min: SETUP_NUMERIC_RANGES.torsionRateF[0],
    max: SETUP_NUMERIC_RANGES.torsionRateF[1],
    step: 10,
    decimals: 0,
    format: fmtTorsionRate,
  },
  {
    id: 'torsionRateR',
    path: 'setup.torsionRateR',
    layer: 'setup',
    label: '后扭杆刚度 K_tbR',
    shortLabel: '后扭杆刚度',
    unit: 'N·m/rad',
    desc: '后车内弹减黑盒同轴扭杆本体扭转刚度（N·m/rad），经后拉杆摇臂传递比决定后轴等效轮心率。增大可加强高速下压支撑并降低前侧倾刚度比。',
    min: SETUP_NUMERIC_RANGES.torsionRateR[0],
    max: SETUP_NUMERIC_RANGES.torsionRateR[1],
    step: 10,
    decimals: 0,
    format: fmtTorsionRate,
  },
  {
    id: 'damperRateF',
    path: 'setup.damperRateF',
    layer: 'setup',
    label: '前减振阻尼 C_dampF',
    shortLabel: '前减振阻尼',
    unit: 'N·s/m',
    desc: '前车内卧式液压减振筒元件本体阻尼系数（N·s/m）。增大可加快冲击与俯仰余振收敛；过大则吃路肩时前轮载荷波动加剧。',
    min: SETUP_NUMERIC_RANGES.damperRateF[0],
    max: SETUP_NUMERIC_RANGES.damperRateF[1],
    step: 50,
    decimals: 0,
    format: fmtDamperRate,
  },
  {
    id: 'damperRateR',
    path: 'setup.damperRateR',
    layer: 'setup',
    label: '后减振阻尼 C_dampR',
    shortLabel: '后减振阻尼',
    unit: 'N·s/m',
    desc: '后车内卧式液压减振筒元件本体阻尼系数（N·s/m）。控制后轴在过路肩、加速抬头与高速起伏中的能量耗散与稳态收敛耗时。',
    min: SETUP_NUMERIC_RANGES.damperRateR[0],
    max: SETUP_NUMERIC_RANGES.damperRateR[1],
    step: 200,
    decimals: 0,
    format: fmtDamperRate,
  },
  {
    id: 'arbRateF',
    path: 'setup.arbRateF',
    layer: 'setup',
    label: '前防倾杆刚度 K_arbF',
    shortLabel: '前防倾杆',
    unit: 'N·m/rad',
    desc: '前防倾杆（ARB）本体扭转刚度（N·m/rad），仅在左右轮反相侧倾时生效。调硬提高前侧倾刚度比并增大外侧前轮载荷转移，趋向稳态转向不足。',
    min: SETUP_NUMERIC_RANGES.arbRateF[0],
    max: SETUP_NUMERIC_RANGES.arbRateF[1],
    step: 10,
    decimals: 0,
    format: fmtTorsionRate,
  },
  {
    id: 'arbRateR',
    path: 'setup.arbRateR',
    layer: 'setup',
    label: '后防倾杆刚度 K_arbR',
    shortLabel: '后防倾杆',
    unit: 'N·m/rad',
    desc: '后防倾杆（ARB）本体扭转刚度（N·m/rad），抵抗后轴侧倾而不改变同相升沉刚度。调硬降低前侧倾刚度比、增强弯中旋转性。',
    min: SETUP_NUMERIC_RANGES.arbRateR[0],
    max: SETUP_NUMERIC_RANGES.arbRateR[1],
    step: 10,
    decimals: 0,
    format: fmtTorsionRate,
  },
  {
    id: 'rodLengthDeltaMmF',
    path: 'setup.rodLengthDeltaMmF',
    layer: 'setup',
    label: '前推杆螺套微调 ΔL_f',
    shortLabel: '前推杆螺套',
    unit: 'mm',
    desc: '前推杆连杆螺套长度微调量（mm）。调长抬高前静态车高并改变前倾角（Rake），调短压低前底板增强地面效应但更易重刹触底。',
    min: SETUP_NUMERIC_RANGES.rodLengthDeltaMmF[0],
    max: SETUP_NUMERIC_RANGES.rodLengthDeltaMmF[1],
    step: 0.5,
    decimals: 1,
    format: fmtSignedZeroMm,
  },
  {
    id: 'rodLengthDeltaMmR',
    path: 'setup.rodLengthDeltaMmR',
    layer: 'setup',
    label: '后拉杆螺套微调 ΔL_r',
    shortLabel: '后拉杆螺套',
    unit: 'mm',
    desc: '后拉杆连杆螺套长度微调量（mm）。通过调整后静态车高控制整车前倾差（Rake），并为高速下压力预留后底板压缩余量。',
    min: SETUP_NUMERIC_RANGES.rodLengthDeltaMmR[0],
    max: SETUP_NUMERIC_RANGES.rodLengthDeltaMmR[1],
    step: 0.5,
    decimals: 1,
    format: fmtSignedZeroMm,
  },
  {
    id: 'tieRodDeltaMmF',
    path: 'setup.tieRodDeltaMmF',
    layer: 'setup',
    label: '前转向拉杆微调 ΔL_tieF',
    shortLabel: '前束拉杆',
    unit: 'mm',
    desc: '前转向横拉杆螺套微调量（mm），直接决定前轮静态前束角（Toe）。微调可改变入弯初段指向灵敏度与直道轮胎滚阻温升。',
    min: SETUP_NUMERIC_RANGES.tieRodDeltaMmF[0],
    max: SETUP_NUMERIC_RANGES.tieRodDeltaMmF[1],
    step: 0.2,
    decimals: 1,
    format: fmtSignedZeroMm,
  },
  {
    id: 'tieRodDeltaMmR',
    path: 'setup.tieRodDeltaMmR',
    layer: 'setup',
    label: '后束角拉杆微调 ΔL_tieR',
    shortLabel: '后束拉杆',
    unit: 'mm',
    desc: '后轴前束控制拉杆螺套微调量（mm），决定后轮静态前束角。适度后轮内束可提升重刹与出弯尾部的直行安定性。',
    min: SETUP_NUMERIC_RANGES.tieRodDeltaMmR[0],
    max: SETUP_NUMERIC_RANGES.tieRodDeltaMmR[1],
    step: 0.2,
    decimals: 1,
    format: fmtSignedZeroMm,
  },
  {
    id: 'camberShimDegF',
    path: 'setup.camberShimDegF',
    layer: 'setup',
    label: '前外倾垫片 Δγ_f',
    shortLabel: '前外倾垫片',
    unit: '°',
    desc: '前立柱上球头外倾角垫片偏置（°）。增加负外倾可提升弯中外侧前轮侧向附着力，但过大会削弱直线重刹接地面积。',
    min: SETUP_NUMERIC_RANGES.camberShimDegF[0],
    max: SETUP_NUMERIC_RANGES.camberShimDegF[1],
    step: 0.1,
    decimals: 1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'camberShimDegR',
    path: 'setup.camberShimDegR',
    layer: 'setup',
    label: '后外倾垫片 Δγ_r',
    shortLabel: '后外倾垫片',
    unit: '°',
    desc: '后立柱外倾角垫片偏置（°）。平衡高速弯后轴侧向支撑与出弯大油门牵引力的接地印迹分布。',
    min: SETUP_NUMERIC_RANGES.camberShimDegR[0],
    max: SETUP_NUMERIC_RANGES.camberShimDegR[1],
    step: 0.1,
    decimals: 1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'bumpStopGapF',
    path: 'setup.bumpStopGapF',
    layer: 'setup',
    label: '前限位间隙',
    shortLabel: '前限位间隙',
    unit: 'mm',
    desc: '前悬架从静平衡位置到接触缓冲限位块的自由压缩行程（mm）。过小会导致重刹或高速下压时过早顶死限位块，引发前轮载荷突增。',
    min: SETUP_NUMERIC_RANGES.bumpStopGapF[0],
    max: SETUP_NUMERIC_RANGES.bumpStopGapF[1],
    step: 1,
    decimals: 0,
    format: fmtMmInt,
  },
  {
    id: 'bumpStopGapR',
    path: 'setup.bumpStopGapR',
    layer: 'setup',
    label: '后限位间隙',
    shortLabel: '后限位间隙',
    unit: 'mm',
    desc: '后悬架从静平衡位置到接触缓冲限位块的自由压缩行程（mm）。决定高速下压力叠加路肩冲击时的底板保护与后轴刚度突变边界。',
    min: SETUP_NUMERIC_RANGES.bumpStopGapR[0],
    max: SETUP_NUMERIC_RANGES.bumpStopGapR[1],
    step: 1,
    decimals: 0,
    format: fmtMmInt,
  },
  {
    id: 'dryMass',
    path: 'vehicle.dryMass',
    layer: 'vehicle',
    label: '整备干重',
    shortLabel: '整备干重',
    unit: 'kg',
    desc: '不含燃油的整车干重（kg）。增大使四角静态基载等比上升、固有频率按 1/√m 下降，并加重加速、制动与过弯惯性负荷。',
    min: VEHICLE_NUMERIC_RANGES.dryMass[0],
    max: VEHICLE_NUMERIC_RANGES.dryMass[1],
    step: 2,
    decimals: 0,
    format: fmtKgInt,
  },
  {
    id: 'fuelMass',
    path: 'setup.fuelMass',
    layer: 'setup',
    label: '载油量',
    shortLabel: '载油量',
    unit: 'kg',
    desc: '随车燃油质量（kg），叠加于总质量之上。载油增加会抬高四角静载、降低垂向固有频率并拉长制动距离，用于对比满油与轻油工况。',
    min: SETUP_NUMERIC_RANGES.fuelMass[0],
    max: SETUP_NUMERIC_RANGES.fuelMass[1],
    step: 1,
    decimals: 0,
    format: fmtKgInt,
  },
  {
    id: 'frontWeightPct',
    path: 'setup.frontWeightPct',
    layer: 'setup',
    label: '前轴静载比',
    shortLabel: '前轴静载比',
    unit: '%',
    note: 'CG 纵向位置',
    desc: '静态水平状态下前轴承担的整车质量百分比。增大使质心前移、前轴基载更高；其与前侧倾刚度比、气动平衡的差值决定稳态转向倾向。',
    min: SETUP_NUMERIC_RANGES.frontWeightPct[0],
    max: SETUP_NUMERIC_RANGES.frontWeightPct[1],
    step: 0.1,
    decimals: 1,
    format: fmtPct1,
  },
  {
    id: 'cgHeight',
    path: 'setup.cgHeight',
    layer: 'setup',
    label: '质心高度 h_cg',
    shortLabel: '质心高度',
    unit: 'm',
    desc: '整车质心距地面的垂向高度（m）。质心越高，制动俯仰与过弯侧倾的载荷转移力臂越大，外侧轮负荷加重并削弱总体机械抓地力。',
    min: SETUP_NUMERIC_RANGES.cgHeight[0],
    max: SETUP_NUMERIC_RANGES.cgHeight[1],
    step: 0.005,
    decimals: 3,
    format: fmtMeter3,
  },
  {
    id: 'cgLateral',
    path: 'setup.cgLateral',
    layer: 'setup',
    label: '质心横偏',
    shortLabel: '质心横偏',
    unit: 'm',
    desc: '整车质心相对车身纵向对称面的横向偏移（m，正右负左）。用于评估左右配重不均对四角静态载荷与左右弯对称性的影响。',
    min: SETUP_NUMERIC_RANGES.cgLateral[0],
    max: SETUP_NUMERIC_RANGES.cgLateral[1],
    step: 0.005,
    decimals: 3,
    format: (v) => `${formatSigned(v, 3)} m`,
  },
  {
    id: 'wheelRadius',
    path: 'vehicle.wheelRadius',
    layer: 'vehicle',
    label: '轮胎半径 R',
    shortLabel: '轮胎半径',
    unit: 'm',
    desc: '轮胎有效滚动半径（m）。决定轮速与线速度的换算比例，以及驱动与制动扭矩在接地点转化为纵向轮胎力的力臂长度。',
    min: VEHICLE_NUMERIC_RANGES.wheelRadius[0],
    max: VEHICLE_NUMERIC_RANGES.wheelRadius[1],
    step: 0.005,
    decimals: 3,
    format: fmtMeter3,
  },
  {
    id: 'tireWidthF',
    path: 'vehicle.tireWidthF',
    layer: 'vehicle',
    label: '前胎宽 Wf',
    shortLabel: '前胎宽',
    unit: 'm',
    desc: '前轮轮胎名义胎冠宽度（m）。加宽前胎面提升前轮接地印迹载荷灵敏度参考值，增强弯中与重刹前轴峰值附着潜力。',
    min: VEHICLE_NUMERIC_RANGES.tireWidthF[0],
    max: VEHICLE_NUMERIC_RANGES.tireWidthF[1],
    step: 0.005,
    decimals: 3,
    format: fmtMeter3,
  },
  {
    id: 'tireWidthR',
    path: 'vehicle.tireWidthR',
    layer: 'vehicle',
    label: '后胎宽 Wr',
    shortLabel: '后胎宽',
    unit: 'm',
    desc: '后轮轮胎名义胎冠宽度（m）。加宽后胎面提升后轮纵向驱动牵引与高速侧向抓地余量。',
    min: VEHICLE_NUMERIC_RANGES.tireWidthR[0],
    max: VEHICLE_NUMERIC_RANGES.tireWidthR[1],
    step: 0.005,
    decimals: 3,
    format: fmtMeter3,
  },
  {
    id: 'inertiaScale',
    path: 'vehicle.inertiaScale',
    layer: 'vehicle',
    label: '惯量集中系数',
    shortLabel: '惯量倍率',
    unit: '×',
    desc: '车身侧倾/横摆/俯仰转动惯量的缩放倍率。增大使车身姿态响应更平缓、侧倾/俯仰固有频率降低；减小则转向与俯仰瞬态更敏捷。',
    min: VEHICLE_NUMERIC_RANGES.inertiaScale[0],
    max: VEHICLE_NUMERIC_RANGES.inertiaScale[1],
    step: 0.01,
    decimals: 2,
    format: (v) => `${v.toFixed(2)}×`,
  },
  {
    id: 'maxDriveTorque',
    path: 'vehicle.maxDriveTorque',
    layer: 'vehicle',
    label: '后轴驱动扭矩',
    shortLabel: '驱动扭矩',
    unit: 'N·m',
    desc: '后轴最大可用驱动扭矩上限（N·m）。与油门开度共同决定后轮加速推力，扭矩过高或附着不足时易触发后轮空转。',
    min: VEHICLE_NUMERIC_RANGES.maxDriveTorque[0],
    max: VEHICLE_NUMERIC_RANGES.maxDriveTorque[1],
    step: 50,
    decimals: 0,
    format: fmtTorque,
  },
  {
    id: 'maxBrakeTorque',
    path: 'vehicle.maxBrakeTorque',
    layer: 'vehicle',
    label: '峰值制动扭矩',
    shortLabel: '制动扭矩',
    unit: 'N·m',
    desc: '整车峰值制动扭矩上限（N·m），按前轴制动分配拆至前后轴。增大可缩短制动距离，但超过轮胎附着极限会引发车轮抱死。',
    min: VEHICLE_NUMERIC_RANGES.maxBrakeTorque[0],
    max: VEHICLE_NUMERIC_RANGES.maxBrakeTorque[1],
    step: 200,
    decimals: 0,
    format: fmtTorque,
  },
  {
    id: 'aeroRefClA',
    path: 'vehicle.aeroRefClA',
    layer: 'vehicle',
    label: '基准下压力 ClA',
    shortLabel: '基准 ClA',
    unit: 'm²',
    desc: '整车参考下压力面积系数 Cl·A（m²）。与翼片下压力挡位共同决定 300 km/h 基准下压力及高速行驶时的动态法向载荷增益。',
    min: VEHICLE_NUMERIC_RANGES.aeroRefClA[0],
    max: VEHICLE_NUMERIC_RANGES.aeroRefClA[1],
    step: 0.05,
    decimals: 2,
    format: fmtAeroArea,
  },
  {
    id: 'aeroRefCdA',
    path: 'vehicle.aeroRefCdA',
    layer: 'vehicle',
    label: '基准风阻 CdA',
    shortLabel: '基准 CdA',
    unit: 'm²',
    desc: '整车参考气动阻力面积系数 Cd·A（m²）。增大提高高速空气阻力与收油减速度，直接影响升阻比（L/D）与直道尾速。',
    min: VEHICLE_NUMERIC_RANGES.aeroRefCdA[0],
    max: VEHICLE_NUMERIC_RANGES.aeroRefCdA[1],
    step: 0.02,
    decimals: 2,
    format: fmtAeroArea,
  },
  {
    id: 'speedKph',
    path: 'boundary.speedKph',
    layer: 'boundary',
    label: '初始车速 v0',
    shortLabel: '初速 v0',
    unit: 'km/h',
    desc: '初始稳态边值车速（km/h，>= 0）。v0 = 0 时自动规范归零侧向加速度与定速开关；气动下压力随车速平方增长。',
    min: BOUNDARY_NUMERIC_RANGES.speedKph[0],
    max: BOUNDARY_NUMERIC_RANGES.speedKph[1],
    step: 5,
    decimals: 0,
    format: (v) => `${Math.round(v)} km/h`,
  },
  {
    id: 'targetLatG',
    path: 'boundary.targetLatG',
    layer: 'boundary',
    label: '稳态侧向加速度 ay0',
    shortLabel: '目标侧向 G',
    unit: 'G',
    note: '正右 / 负左',
    desc: '初始稳态定弯目标侧向加速度（G，正右弯 / 负左弯）。需受当前车速下的轮胎与气动附着椭圆包络约束；v0 = 0 时恒为 0。',
    min: BOUNDARY_NUMERIC_RANGES.targetLatG[0],
    max: BOUNDARY_NUMERIC_RANGES.targetLatG[1],
    step: 0.1,
    decimals: 1,
    format: fmtSignedZeroG,
  },
  {
    id: 'slopeDeg',
    path: 'boundary.slopeDeg',
    layer: 'boundary',
    label: '纵坡角',
    shortLabel: '纵坡角',
    unit: '°',
    desc: '台架或路面纵向坡度角（°，正上坡 / 负下坡）。通过重力纵向分量改变静态前后轴荷转移与俯仰平衡。',
    min: BOUNDARY_NUMERIC_RANGES.slopeDeg[0],
    max: BOUNDARY_NUMERIC_RANGES.slopeDeg[1],
    step: 0.5,
    decimals: 1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'bankDeg',
    path: 'boundary.bankDeg',
    layer: 'boundary',
    label: '横坡角',
    shortLabel: '横坡角',
    unit: '°',
    desc: '台架或路面横向倾斜角（°）。通过重力横向分量模拟持续侧向载荷偏移与静态侧倾响应。',
    min: BOUNDARY_NUMERIC_RANGES.bankDeg[0],
    max: BOUNDARY_NUMERIC_RANGES.bankDeg[1],
    step: 0.5,
    decimals: 1,
    format: fmtSignedZeroDeg,
  },
  {
    id: 'surfaceGrip',
    path: 'boundary.surfaceGrip',
    layer: 'boundary',
    label: '基础路面附着 μ0',
    shortLabel: '路面附着 μ0',
    unit: 'μ',
    desc: '路面与轮胎之间的基础摩擦附着系数 μ0。直接缩放轮胎摩擦圆上限，调低模拟湿地或低附着路面下的滑移与锁死边界。',
    min: BOUNDARY_NUMERIC_RANGES.surfaceGrip[0],
    max: BOUNDARY_NUMERIC_RANGES.surfaceGrip[1],
    step: 0.05,
    decimals: 2,
    format: (v) => v.toFixed(2),
  },
]);

export const PARAM_SLIDER_BY_ID: Readonly<Record<ParamSliderId, ParamSliderMeta>> = Object.freeze(
  Object.fromEntries(PARAM_SLIDER_METADATA.map((item) => [item.id, item])) as Record<
    ParamSliderId,
    ParamSliderMeta
  >,
);

export const PARAM_SLIDER_BY_PATH: Readonly<Record<string, ParamSliderMeta>> = Object.freeze(
  Object.fromEntries(PARAM_SLIDER_METADATA.map((item) => [item.path, item])),
);

export function resolveParamSliderDefault(id: ParamSliderId): number {
  const meta = PARAM_SLIDER_BY_ID[id];
  switch (meta.layer) {
    case 'vehicle':
      return DEFAULT_VEHICLE_SPEC_V1[meta.id];
    case 'setup':
      return DEFAULT_SETUP_V1[meta.id];
    case 'boundary':
      return DEFAULT_BOUNDARY_CONDITION_V1[meta.id];
  }
}

export type SceneOverlayKey = keyof SceneOverlaysV1;

export interface SceneOverlayToggleMeta {
  readonly id: SceneOverlayKey;
  readonly title: string;
  readonly desc: string;
}

export const SCENE_OVERLAY_TOGGLES: readonly SceneOverlayToggleMeta[] = Object.freeze([
  { id: 'opaqueBody', title: '不透明车身轮廓', desc: '关闭进入 X 光剖视，直接透视车内弹减与连杆机构' },
  { id: 'opaqueWheels', title: '不透明车轮与刹车总成', desc: '关闭进入 X 光透视，透视轮胎、轮辋/轮毂与刹车盘卡钳，保留立柱与悬架杆系实体' },
  { id: 'elasticLayer', title: '弹性体应力着色', desc: '高亮扭杆、减振筒、防倾杆与缓冲限位块实时载荷' },
  { id: 'linkageLayer', title: '五杆与推拉杆轴力', desc: '按拉压轴力着色外侧导向杆系与推/拉杆' },
  { id: 'showLoads', title: '轮载法向矢量', desc: '显示四角法向力箭头与接地载荷分布' },
  { id: 'showTireForces', title: '轮胎切向力矢量', desc: '接地点驱动、制动与侧偏合力矢量' },
  { id: 'showAeroCoP', title: '气动压力中心 CoP', desc: '显示下压力作用点与压力中心标注' },
  { id: 'showCG', title: '质心与重力线 CG', desc: '世界竖直投影线与 CG 高度标注' },
  { id: 'showAeroFlow', title: '三维气动流线', desc: '前后翼与扩散器动态气流丝带' },
  { id: 'showLabels', title: '三维浮动载荷标注', desc: '轻量 HUD 实时数值与部件名称标注' },
]);

const BOUNDARY_ELEMENT_IDS: Readonly<Record<string, string>> = Object.freeze({
  'boundary.speedKph': 'condSpeedInput',
  'boundary.targetLatG': 'condLatGInput',
  'boundary.slopeDeg': 'condSlopeInput',
  'boundary.bankDeg': 'condBankInput',
  'boundary.surfaceGrip': 'condGripInput',
  'boundary.speedHold': 'condSpeedHoldBtn',
});

export interface ParameterNavigationTarget {
  readonly path: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly benchMode: 'setup' | 'excitation';
  readonly subsystemId: SubsystemId | null;
  readonly elementId: string | null;
  readonly editable: boolean;
}

function resolveExcitationDimensionFromPath(path: string): 'road' | 'grip' | 'aero' | 'driver' | null {
  if (path === 'excitation.road' || path.startsWith('excitation.road.')) return 'road';
  if (path === 'excitation.grip' || path.startsWith('excitation.grip.')) return 'grip';
  if (path === 'excitation.aero' || path.startsWith('excitation.aero.')) return 'aero';
  if (path === 'excitation.driver' || path.startsWith('excitation.driver.')) return 'driver';
  return null;
}

export function getParameterDisplayLabel(path: string): string {
  const direct = PARAM_SLIDER_BY_PATH[path];
  if (direct) return direct.shortLabel;
  if (path === 'setup.tireCompound') return '轮胎配方';
  if (path === 'boundary.speedHold') return '巡航定速';
  if (path.startsWith('vehicle.frontSuspension')) return '前悬机构几何';
  if (path.startsWith('vehicle.rearSuspension')) return '后悬机构几何';
  if (path === 'excitation.road' || path.startsWith('excitation.road.')) return '路面高程激励';
  if (path === 'excitation.grip' || path.startsWith('excitation.grip.')) return '路面附着激励';
  if (path === 'excitation.aero' || path.startsWith('excitation.aero.')) return '气动扰动激励';
  if (path === 'excitation.driver' || path.startsWith('excitation.driver.')) return '车手操控激励';
  if (path === 'excitation.span') return '激励跨度';
  if (path === 'excitation.domain') return '激励域';
  if (path === 'excitation' || path.startsWith('excitation.')) return '激励编排';
  const dot = path.lastIndexOf('.');
  return dot >= 0 ? path.slice(dot + 1) : path;
}

export function resolveParameterNavigationTarget(path: string): ParameterNavigationTarget {
  const direct = PARAM_SLIDER_BY_PATH[path];
  if (path.startsWith('boundary.')) {
    return {
      path,
      label: direct?.label ?? getParameterDisplayLabel(path),
      shortLabel: direct?.shortLabel ?? getParameterDisplayLabel(path),
      benchMode: 'excitation',
      subsystemId: null,
      elementId: BOUNDARY_ELEMENT_IDS[path] ?? null,
      editable: true,
    };
  }
  if (path === 'excitation' || path.startsWith('excitation.')) {
    const label = getParameterDisplayLabel(path);
    return {
      path,
      label,
      shortLabel: label,
      benchMode: 'excitation',
      subsystemId: null,
      elementId: 'modeExcitationBtn',
      editable: true,
    };
  }
  if (path === 'setup.tireCompound') {
    return {
      path,
      label: '轮胎配方 Compound',
      shortLabel: '轮胎配方',
      benchMode: 'setup',
      subsystemId: 'brakesAndTires',
      elementId: 'scrubber-tireCompound',
      editable: true,
    };
  }
  if (path.startsWith('vehicle.frontSuspension') || path.startsWith('vehicle.rearSuspension')) {
    return {
      path,
      label: getParameterDisplayLabel(path),
      shortLabel: getParameterDisplayLabel(path),
      benchMode: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      elementId: 'lockedSuspensionGeometryCard',
      editable: false,
    };
  }
  const subsystemId = (FIELD_PATH_TO_SUBSYSTEM as Record<string, SubsystemId | undefined>)[
    path as SubsystemFieldPath
  ] ?? null;
  const fieldKey = direct?.id ?? (path.includes('.') ? path.slice(path.indexOf('.') + 1) : path);
  return {
    path,
    label: direct?.label ?? getParameterDisplayLabel(path),
    shortLabel: direct?.shortLabel ?? getParameterDisplayLabel(path),
    benchMode: 'setup',
    subsystemId,
    elementId: direct ? `scrubber-${fieldKey}` : null,
    editable: Boolean(direct),
  };
}

const [highlightedParamPathSignal, setHighlightedParamPathSignal] = createSignal<string | null>(null);
let highlightClearTimer: ReturnType<typeof setTimeout> | null = null;

export const highlightedParamPath: Accessor<string | null> = highlightedParamPathSignal;

export function clearHighlightedParamPath(): void {
  if (highlightClearTimer !== null) {
    clearTimeout(highlightClearTimer);
    highlightClearTimer = null;
  }
  setHighlightedParamPathSignal(null);
}

export function jumpToParameterPath(
  store: Pick<WorkstationStore, 'setLeftBenchMode' | 'setupTabs'>
    & Partial<Pick<WorkstationStore, 'workspaceMode' | 'setWorkspaceMode' | 'excitationTabs'>>,
  path: string,
): ParameterNavigationTarget {
  const target = resolveParameterNavigationTarget(path);
  if (store.workspaceMode && store.workspaceMode() !== 'rig') {
    store.setWorkspaceMode?.('rig');
  }
  if (target.benchMode === 'setup') {
    store.setLeftBenchMode('setup');
    if (target.subsystemId) {
      store.setupTabs.openTab(target.subsystemId);
    }
  } else {
    store.setLeftBenchMode('excitation');
    const dim = resolveExcitationDimensionFromPath(path);
    if (dim && store.excitationTabs?.openTabs().includes(dim)) {
      store.excitationTabs.activateDimension(dim);
    }
  }

  if (highlightClearTimer !== null) {
    clearTimeout(highlightClearTimer);
  }
  setHighlightedParamPathSignal(path);
  highlightClearTimer = setTimeout(() => {
    if (highlightedParamPathSignal() === path) {
      setHighlightedParamPathSignal(null);
    }
    highlightClearTimer = null;
  }, 2600);

  if (target.elementId && typeof document !== 'undefined') {
    const baseId = target.elementId;
    queueMicrotask(() => {
      const inputEl = document.getElementById(`${baseId}-input`);
      const containerEl = document.getElementById(baseId);
      const scrollEl = containerEl ?? inputEl;
      const prefersReducedMotion =
        typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      scrollEl?.scrollIntoView?.({ block: 'nearest', behavior: prefersReducedMotion ? 'auto' : 'smooth' });
      if (inputEl && typeof (inputEl as HTMLInputElement).focus === 'function' && !(inputEl as HTMLInputElement).disabled) {
        (inputEl as HTMLInputElement).focus();
        (inputEl as HTMLInputElement).select?.();
      } else if (containerEl && typeof containerEl.focus === 'function') {
        containerEl.focus();
      }
    });
  }

  return target;
}
