import {
  TELEMETRY_RING_CAPACITY,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  TELEMETRY_SAMPLE_WORD_COUNT,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  type DepartureKind,
  type EpisodeTerminationKind,
  type TelemetryLockWheel,
  type TelemetrySampleStride,
} from '@fs01/protocol';

export const OSCILLOSCOPE_CAPACITY = TELEMETRY_RING_CAPACITY;
export const OSCILLOSCOPE_SAMPLE_V6_STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;
export const OSCILLOSCOPE_SAMPLE_STRIDE: TelemetrySampleStride = TELEMETRY_SAMPLE_WORD_COUNT;
export const OSCILLOSCOPE_SAMPLE_DT = 0.01;
export const GRAVITY_MPS2 = 9.80665;

export type ForceUnit = 'N' | 'kg';
export type CornerKey = 'FL' | 'FR' | 'RL' | 'RR';

export const OSCILLOSCOPE_CORNER_KEYS: readonly [CornerKey, CornerKey, CornerKey, CornerKey] = Object.freeze([
  'FL',
  'FR',
  'RL',
  'RR',
] as const);

export type ChannelGroupCategory = 'chassis' | 'suspension' | 'tires' | 'aero' | 'excitation';

export type OscilloscopeChannelGroupId =
  | 'loads'
  | 'ride'
  | 'forces'
  | 'speed'
  | 'aero'
  | 'tires'
  | 'forces_fl'
  | 'forces_fr'
  | 'forces_rl'
  | 'forces_rr'
  | 'forces_all'
  | 'gap'
  | 'travel'
  | 'road'
  | 'torsion'
  | 'grip'
  | 'handling'
  | 'aero_balance'
  | 'tire_forces'
  | 'driver';

export const LEGACY_CHANNEL_GROUP_IDS: readonly OscilloscopeChannelGroupId[] = Object.freeze([
  'loads',
  'ride',
  'forces',
  'speed',
  'aero',
  'tires',
] as const);

export const OSCILLOSCOPE_CHANNEL_GROUP_IDS: readonly OscilloscopeChannelGroupId[] = Object.freeze([
  'loads',
  'ride',
  'forces',
  'speed',
  'aero',
  'tires',
  'forces_fl',
  'forces_fr',
  'forces_rl',
  'forces_rr',
  'forces_all',
  'gap',
  'travel',
  'road',
  'torsion',
  'grip',
  'handling',
  'aero_balance',
  'tire_forces',
  'driver',
] as const);

export const DEFAULT_WORKSTATION_LANE_GROUPS: readonly OscilloscopeChannelGroupId[] = Object.freeze([
  'speed',
  'gap',
  'loads',
  'torsion',
] as const);

export interface DashedStyleConfig {
  readonly alpha: number;
  readonly widthPx: number;
  readonly dashPx: number;
  readonly gapPx: number;
}

export interface ChannelTraceDef {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly rgba: readonly [number, number, number, number];
  readonly wordOffset: number;
  readonly scale: number;
  readonly unit: string;
  readonly isForce: boolean;
  readonly relativeToFirst: boolean;
  readonly requiresV6: boolean;
  readonly dashedBaselineStyle: DashedStyleConfig;
}

export interface ChannelGroupDef {
  readonly id: OscilloscopeChannelGroupId;
  readonly label: string;
  readonly unit: string;
  readonly category: ChannelGroupCategory;
  readonly forceUnits: boolean;
  readonly zeroLine: number | null;
  readonly minSpan: number;
  readonly minSpanKg: number;
  readonly requiresV6: boolean;
  readonly corner?: CornerKey;
  readonly traces: readonly ChannelTraceDef[];
}

export interface TelemetrySampleView {
  index: number;
  sampleSeq: number;
  t: number;
  tRel: number;
  stepCount: number;
  segment: number;
  flags: number;
  bottomed: boolean;
  lifted: boolean;
  excitationActive: boolean;
  lockWheel: TelemetryLockWheel;
  departureKind: DepartureKind;
  hasV6Extension: boolean;
  heaveMm: number;
  pitchDeg: number;
  rollDeg: number;
  rhF: number;
  rhR: number;
  posX: number;
  posZ: number;
  loads: [number, number, number, number];
  roadMm: [number, number, number, number];
  travelMm: [number, number, number, number];
  remGapMm: [number, number, number, number];
  springF: [number, number, number, number];
  damperF: [number, number, number, number];
  arbF: [number, number, number, number];
  bumpF: [number, number, number, number];
  speedKph: number;
  wheelKph: [number, number, number, number];
  accelLongG: number;
  accelLatG: number;
  yawRateDeg: number;
  understeerDeg: number;
  steerDeg: number;
  downforceN: number;
  dragN: number;
  tireFx: [number, number, number, number];
  tireFy: [number, number, number, number];
  tireFmax: [number, number, number, number];
  tireUsage: [number, number, number, number];
  torsionTorqueNm: [number, number, number, number];
  arbTorqueNm: [number, number];
  gripScale: [number, number, number, number];
  sideslipDeg: number;
  aeroBalanceDynPct: number;
  driverSteerCorrectionDeg: number;
  driverPedalCorrection: number;
  driverPassiveLateralDriftM: number;
}

export interface ChannelTraceReadout {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly unit: string;
  readonly valueB: number;
  readonly valueA: number | null;
  readonly delta: number | null;
}

export interface ChannelCursorReadout {
  readonly groupId: OscilloscopeChannelGroupId;
  readonly sampleIndex: number;
  readonly t: number;
  readonly tRel: number;
  readonly tAligned?: number;
  readonly stepCount: number;
  readonly bottomed: boolean;
  readonly lifted: boolean;
  readonly lockWheel: TelemetryLockWheel;
  readonly departureKind?: DepartureKind;
  readonly traces: readonly ChannelTraceReadout[];
}

export interface DeltaTraceResult {
  readonly key: string;
  readonly times: Float64Array;
  readonly values: Float64Array;
  readonly validCount: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly rms: number;
}

export interface FlatWordsSeriesOptions {
  readonly stride?: TelemetrySampleStride;
  readonly totalSampleCount?: number;
  readonly sampleHz?: number;
  readonly totalDurationS?: number | null;
  readonly activeExcitationDurationS?: number | null;
  readonly terminationKind?: EpisodeTerminationKind | null;
  readonly settlingTimeS?: number | null;
}

export interface OscilloscopeSeriesCheckpoint {
  readonly storage: Float64Array;
  readonly capacity: number;
  readonly sampleStride: TelemetrySampleStride;
  readonly isFlatBacked: boolean;
  readonly head: number;
  readonly count: number;
  readonly version: number;
  readonly epochGeneration: number;
  readonly totalAppended: number;
  readonly droppedCount: number;
  readonly hasV6Tail: boolean;
  readonly totalSampleCount: number;
  readonly sampleHz: number;
  readonly explicitTotalDurationS: number | null;
  readonly activeExcitationDurationS: number | null;
  readonly terminationKind: EpisodeTerminationKind | null;
  readonly settlingTimeS: number | null;
  readonly excitationCacheVersion: number;
  readonly overwrittenStartWord: number;
  readonly overwrittenWords: Float64Array | null;
}

const DEFAULT_DASHED_STYLE: DashedStyleConfig = Object.freeze({
  alpha: 0.48,
  widthPx: 1.25,
  dashPx: 5.0,
  gapPx: 3.5,
});

export function parseHexColor(hex: string, alpha = 1): readonly [number, number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16) / 255;
    const g = Number.parseInt(clean.slice(2, 4), 16) / 255;
    const b = Number.parseInt(clean.slice(4, 6), 16) / 255;
    return Object.freeze([r, g, b, alpha] as const);
  }
  return Object.freeze([1, 1, 1, alpha] as const);
}

function makeTrace(spec: {
  key: string;
  label: string;
  color: string;
  wordOffset: number;
  unit: string;
  scale?: number;
  isForce?: boolean;
  relativeToFirst?: boolean;
  requiresV6?: boolean;
}): ChannelTraceDef {
  return Object.freeze({
    key: spec.key,
    label: spec.label,
    color: spec.color,
    rgba: parseHexColor(spec.color, 1),
    wordOffset: spec.wordOffset,
    scale: spec.scale ?? 1,
    unit: spec.unit,
    isForce: spec.isForce ?? false,
    relativeToFirst: spec.relativeToFirst ?? false,
    requiresV6: spec.requiresV6 ?? spec.wordOffset >= TELEMETRY_SAMPLE_V6_OFFSETS.torsion_torque_nm,
    dashedBaselineStyle: DEFAULT_DASHED_STYLE,
  });
}

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

function makeCornerForceTraces(cornerIdx: 0 | 1 | 2 | 3, corner: CornerKey): readonly ChannelTraceDef[] {
  return Object.freeze([
    makeTrace({
      key: `spring_${corner.toLowerCase()}`,
      label: `ΔFs(${corner})`,
      color: '#45d9c8',
      wordOffset: O.spring_f + cornerIdx,
      unit: 'N',
      isForce: true,
      relativeToFirst: true,
    }),
    makeTrace({
      key: `damper_${corner.toLowerCase()}`,
      label: `Fd(${corner})`,
      color: '#6eb2ff',
      wordOffset: O.damper_f + cornerIdx,
      unit: 'N',
      isForce: true,
    }),
    makeTrace({
      key: `arb_${corner.toLowerCase()}`,
      label: `Farb(${corner})`,
      color: '#ddb573',
      wordOffset: O.arb_f + cornerIdx,
      unit: 'N',
      isForce: true,
    }),
    makeTrace({
      key: `bump_${corner.toLowerCase()}`,
      label: `Fbump(${corner})`,
      color: '#ff7474',
      wordOffset: O.bump_f + cornerIdx,
      unit: 'N',
      isForce: true,
    }),
  ]);
}

const ALL_CORNER_FORCE_COLORS = Object.freeze([
  '#45d9c8', '#2bb5a5', '#7beee1', '#1f8a7d',
  '#6eb2ff', '#4a90e2', '#9ccbff', '#2d6cb5',
  '#ff865d', '#e56338', '#ffad91', '#c24822',
  '#ddb573', '#c69546', '#f2d39c', '#9e7028',
] as const);

const ALL_CORNER_FORCE_TRACES: readonly ChannelTraceDef[] = Object.freeze(
  OSCILLOSCOPE_CORNER_KEYS.flatMap((corner, cIdx) => {
    const baseColorIdx = cIdx * 4;
    const lc = corner.toLowerCase();
    return [
      makeTrace({
        key: `spring_${lc}`,
        label: `ΔFs(${corner})`,
        color: ALL_CORNER_FORCE_COLORS[baseColorIdx]!,
        wordOffset: O.spring_f + cIdx,
        unit: 'N',
        isForce: true,
        relativeToFirst: true,
      }),
      makeTrace({
        key: `damper_${lc}`,
        label: `Fd(${corner})`,
        color: ALL_CORNER_FORCE_COLORS[baseColorIdx + 1]!,
        wordOffset: O.damper_f + cIdx,
        unit: 'N',
        isForce: true,
      }),
      makeTrace({
        key: `arb_${lc}`,
        label: `Farb(${corner})`,
        color: ALL_CORNER_FORCE_COLORS[baseColorIdx + 2]!,
        wordOffset: O.arb_f + cIdx,
        unit: 'N',
        isForce: true,
      }),
      makeTrace({
        key: `bump_${lc}`,
        label: `Fbump(${corner})`,
        color: ALL_CORNER_FORCE_COLORS[baseColorIdx + 3]!,
        wordOffset: O.bump_f + cIdx,
        unit: 'N',
        isForce: true,
      }),
    ];
  }),
);

export const OSCILLOSCOPE_CHANNEL_GROUPS: Readonly<Record<OscilloscopeChannelGroupId, ChannelGroupDef>> =
  Object.freeze({
    loads: Object.freeze({
      id: 'loads',
      label: '四角轮载',
      unit: 'N',
      category: 'tires',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'fl', label: 'FL', color: '#45d9c8', wordOffset: O.loads + 0, unit: 'N', isForce: true }),
        makeTrace({ key: 'fr', label: 'FR', color: '#6eb2ff', wordOffset: O.loads + 1, unit: 'N', isForce: true }),
        makeTrace({ key: 'rl', label: 'RL', color: '#ff865d', wordOffset: O.loads + 2, unit: 'N', isForce: true }),
        makeTrace({ key: 'rr', label: 'RR', color: '#ddb573', wordOffset: O.loads + 3, unit: 'N', isForce: true }),
      ]),
    }),
    ride: Object.freeze({
      id: 'ride',
      label: '姿态车高',
      unit: 'mm / °×10',
      category: 'chassis',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 10,
      minSpanKg: 10,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'rhF', label: 'RH-F', color: '#45d9c8', wordOffset: O.rh_f_mm, unit: 'mm' }),
        makeTrace({ key: 'rhR', label: 'RH-R', color: '#ddb573', wordOffset: O.rh_r_mm, unit: 'mm' }),
        makeTrace({ key: 'pitch', label: 'θ×10', color: '#ff6738', wordOffset: O.pitch_deg, unit: '°', scale: 10 }),
        makeTrace({ key: 'roll', label: 'φ×10', color: '#6eb2ff', wordOffset: O.roll_deg, unit: '°', scale: 10 }),
      ]),
    }),
    forces: Object.freeze({
      id: 'forces',
      label: '力元分解 (FL)',
      unit: 'N',
      category: 'suspension',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      corner: 'FL',
      traces: Object.freeze([
        makeTrace({
          key: 'spring',
          label: 'ΔFs(FL)',
          color: '#45d9c8',
          wordOffset: O.spring_f + 0,
          unit: 'N',
          isForce: true,
          relativeToFirst: true,
        }),
        makeTrace({ key: 'damper', label: 'Fd(FL)', color: '#6eb2ff', wordOffset: O.damper_f + 0, unit: 'N', isForce: true }),
        makeTrace({ key: 'arb', label: 'Farb(FL)', color: '#ddb573', wordOffset: O.arb_f + 0, unit: 'N', isForce: true }),
        makeTrace({ key: 'bump', label: 'Fbump(FL)', color: '#ff7474', wordOffset: O.bump_f + 0, unit: 'N', isForce: true }),
      ]),
    }),
    speed: Object.freeze({
      id: 'speed',
      label: '车速轮速',
      unit: 'km/h',
      category: 'chassis',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 20,
      minSpanKg: 20,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'vCar', label: '车速', color: '#e9edf2', wordOffset: O.speed_kph, unit: 'km/h' }),
        makeTrace({ key: 'wFL', label: 'FL', color: '#45d9c8', wordOffset: O.wheel_kph + 0, unit: 'km/h' }),
        makeTrace({ key: 'wFR', label: 'FR', color: '#6eb2ff', wordOffset: O.wheel_kph + 1, unit: 'km/h' }),
        makeTrace({ key: 'wRL', label: 'RL', color: '#ff865d', wordOffset: O.wheel_kph + 2, unit: 'km/h' }),
        makeTrace({ key: 'wRR', label: 'RR', color: '#ddb573', wordOffset: O.wheel_kph + 3, unit: 'km/h' }),
      ]),
    }),
    aero: Object.freeze({
      id: 'aero',
      label: '气动载荷',
      unit: 'N / G×1k',
      category: 'aero',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'downforce', label: '下压力', color: '#45d9c8', wordOffset: O.downforce_n, unit: 'N', isForce: true }),
        makeTrace({ key: 'drag', label: '阻力', color: '#ff865d', wordOffset: O.drag_n, unit: 'N', isForce: true }),
        makeTrace({ key: 'axG', label: 'Ax×1k', color: '#6eb2ff', wordOffset: O.accel_long_g, unit: 'G', scale: 1000 }),
        makeTrace({ key: 'ayG', label: 'Ay×1k', color: '#ddb573', wordOffset: O.accel_lat_g, unit: 'G', scale: 1000 }),
      ]),
    }),
    tires: Object.freeze({
      id: 'tires',
      label: '轮胎利用',
      unit: '%',
      category: 'tires',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 100,
      minSpanKg: 100,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'uFL', label: 'FL%', color: '#45d9c8', wordOffset: O.tire_usage + 0, unit: '%', scale: 100 }),
        makeTrace({ key: 'uFR', label: 'FR%', color: '#6eb2ff', wordOffset: O.tire_usage + 1, unit: '%', scale: 100 }),
        makeTrace({ key: 'uRL', label: 'RL%', color: '#ff865d', wordOffset: O.tire_usage + 2, unit: '%', scale: 100 }),
        makeTrace({ key: 'uRR', label: 'RR%', color: '#ddb573', wordOffset: O.tire_usage + 3, unit: '%', scale: 100 }),
      ]),
    }),
    forces_fl: Object.freeze({
      id: 'forces_fl',
      label: '力元分解 · FL',
      unit: 'N',
      category: 'suspension',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      corner: 'FL',
      traces: makeCornerForceTraces(0, 'FL'),
    }),
    forces_fr: Object.freeze({
      id: 'forces_fr',
      label: '力元分解 · FR',
      unit: 'N',
      category: 'suspension',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      corner: 'FR',
      traces: makeCornerForceTraces(1, 'FR'),
    }),
    forces_rl: Object.freeze({
      id: 'forces_rl',
      label: '力元分解 · RL',
      unit: 'N',
      category: 'suspension',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      corner: 'RL',
      traces: makeCornerForceTraces(2, 'RL'),
    }),
    forces_rr: Object.freeze({
      id: 'forces_rr',
      label: '力元分解 · RR',
      unit: 'N',
      category: 'suspension',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      corner: 'RR',
      traces: makeCornerForceTraces(3, 'RR'),
    }),
    forces_all: Object.freeze({
      id: 'forces_all',
      label: '四角全量力元 (16轨)',
      unit: 'N',
      category: 'suspension',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
      requiresV6: false,
      traces: ALL_CORNER_FORCE_TRACES,
    }),
    gap: Object.freeze({
      id: 'gap',
      label: '动态车高与限位余量',
      unit: 'mm',
      category: 'suspension',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 15,
      minSpanKg: 15,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'gapFL', label: 'Gap-FL', color: '#45d9c8', wordOffset: O.rem_gap_mm + 0, unit: 'mm' }),
        makeTrace({ key: 'gapFR', label: 'Gap-FR', color: '#6eb2ff', wordOffset: O.rem_gap_mm + 1, unit: 'mm' }),
        makeTrace({ key: 'gapRL', label: 'Gap-RL', color: '#ff865d', wordOffset: O.rem_gap_mm + 2, unit: 'mm' }),
        makeTrace({ key: 'gapRR', label: 'Gap-RR', color: '#ddb573', wordOffset: O.rem_gap_mm + 3, unit: 'mm' }),
        makeTrace({ key: 'rhF', label: 'RH-F', color: '#e9edf2', wordOffset: O.rh_f_mm, unit: 'mm' }),
        makeTrace({ key: 'rhR', label: 'RH-R', color: '#b494ff', wordOffset: O.rh_r_mm, unit: 'mm' }),
      ]),
    }),
    travel: Object.freeze({
      id: 'travel',
      label: '悬架行程与升沉',
      unit: 'mm',
      category: 'suspension',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 10,
      minSpanKg: 10,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'trvFL', label: 'Trv-FL', color: '#45d9c8', wordOffset: O.travel_mm + 0, unit: 'mm' }),
        makeTrace({ key: 'trvFR', label: 'Trv-FR', color: '#6eb2ff', wordOffset: O.travel_mm + 1, unit: 'mm' }),
        makeTrace({ key: 'trvRL', label: 'Trv-RL', color: '#ff865d', wordOffset: O.travel_mm + 2, unit: 'mm' }),
        makeTrace({ key: 'trvRR', label: 'Trv-RR', color: '#ddb573', wordOffset: O.travel_mm + 3, unit: 'mm' }),
        makeTrace({ key: 'heave', label: 'Heave', color: '#e9edf2', wordOffset: O.heave_mm, unit: 'mm' }),
      ]),
    }),
    road: Object.freeze({
      id: 'road',
      label: '四轮路面高度输入',
      unit: 'mm',
      category: 'excitation',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 10,
      minSpanKg: 10,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'roadFL', label: 'Road-FL', color: '#45d9c8', wordOffset: O.road_mm + 0, unit: 'mm' }),
        makeTrace({ key: 'roadFR', label: 'Road-FR', color: '#6eb2ff', wordOffset: O.road_mm + 1, unit: 'mm' }),
        makeTrace({ key: 'roadRL', label: 'Road-RL', color: '#ff865d', wordOffset: O.road_mm + 2, unit: 'mm' }),
        makeTrace({ key: 'roadRR', label: 'Road-RR', color: '#ddb573', wordOffset: O.road_mm + 3, unit: 'mm' }),
      ]),
    }),
    torsion: Object.freeze({
      id: 'torsion',
      label: '弹性件扭矩 (扭杆/防倾杆)',
      unit: 'N·m',
      category: 'suspension',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 100,
      minSpanKg: 100,
      requiresV6: true,
      traces: Object.freeze([
        makeTrace({ key: 'torFL', label: 'T-FL', color: '#45d9c8', wordOffset: O.torsion_torque_nm + 0, unit: 'N·m', requiresV6: true }),
        makeTrace({ key: 'torFR', label: 'T-FR', color: '#6eb2ff', wordOffset: O.torsion_torque_nm + 1, unit: 'N·m', requiresV6: true }),
        makeTrace({ key: 'torRL', label: 'T-RL', color: '#ff865d', wordOffset: O.torsion_torque_nm + 2, unit: 'N·m', requiresV6: true }),
        makeTrace({ key: 'torRR', label: 'T-RR', color: '#ddb573', wordOffset: O.torsion_torque_nm + 3, unit: 'N·m', requiresV6: true }),
        makeTrace({ key: 'arbF', label: 'ARB-F', color: '#e86bff', wordOffset: O.arb_torque_nm + 0, unit: 'N·m', requiresV6: true }),
        makeTrace({ key: 'arbR', label: 'ARB-R', color: '#ffbe5c', wordOffset: O.arb_torque_nm + 1, unit: 'N·m', requiresV6: true }),
      ]),
    }),
    grip: Object.freeze({
      id: 'grip',
      label: '四轮抓地倍率 (grip_scale)',
      unit: '×',
      category: 'excitation',
      forceUnits: false,
      zeroLine: 1,
      minSpan: 0.5,
      minSpanKg: 0.5,
      requiresV6: true,
      traces: Object.freeze([
        makeTrace({ key: 'gripFL', label: 'μ-FL', color: '#45d9c8', wordOffset: O.grip_scale + 0, unit: '×', requiresV6: true }),
        makeTrace({ key: 'gripFR', label: 'μ-FR', color: '#6eb2ff', wordOffset: O.grip_scale + 1, unit: '×', requiresV6: true }),
        makeTrace({ key: 'gripRL', label: 'μ-RL', color: '#ff865d', wordOffset: O.grip_scale + 2, unit: '×', requiresV6: true }),
        makeTrace({ key: 'gripRR', label: 'μ-RR', color: '#ddb573', wordOffset: O.grip_scale + 3, unit: '×', requiresV6: true }),
      ]),
    }),
    handling: Object.freeze({
      id: 'handling',
      label: '横摆 · 侧偏角 β · 转向不足',
      unit: '° / °/s',
      category: 'chassis',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 10,
      minSpanKg: 10,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'yawRate', label: 'Yaw °/s', color: '#45d9c8', wordOffset: O.yaw_rate_deg, unit: '°/s' }),
        makeTrace({ key: 'understeer', label: 'US °', color: '#ffb042', wordOffset: O.understeer_deg, unit: '°' }),
        makeTrace({ key: 'sideslip', label: 'β °', color: '#ff5a52', wordOffset: O.sideslip_deg, unit: '°', requiresV6: true }),
        makeTrace({ key: 'steer', label: 'δ °', color: '#6eb2ff', wordOffset: O.steer_deg, unit: '°' }),
      ]),
    }),
    aero_balance: Object.freeze({
      id: 'aero_balance',
      label: '动态气动平衡与 G 值',
      unit: '% / G×10',
      category: 'aero',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 20,
      minSpanKg: 20,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'aeroBal', label: 'CoP-F%', color: '#e86bff', wordOffset: O.aero_balance_dyn_pct, unit: '%', requiresV6: true }),
        makeTrace({ key: 'axG10', label: 'Ax×10', color: '#6eb2ff', wordOffset: O.accel_long_g, unit: 'G', scale: 10 }),
        makeTrace({ key: 'ayG10', label: 'Ay×10', color: '#ddb573', wordOffset: O.accel_lat_g, unit: 'G', scale: 10 }),
      ]),
    }),
    tire_forces: Object.freeze({
      id: 'tire_forces',
      label: '四轮轮胎切向力与包络',
      unit: 'N',
      category: 'tires',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 1000,
      minSpanKg: 100,
      requiresV6: false,
      traces: Object.freeze([
        makeTrace({ key: 'fxFL', label: 'Fx-FL', color: '#45d9c8', wordOffset: O.tire_fx + 0, unit: 'N', isForce: true }),
        makeTrace({ key: 'fxFR', label: 'Fx-FR', color: '#6eb2ff', wordOffset: O.tire_fx + 1, unit: 'N', isForce: true }),
        makeTrace({ key: 'fxRL', label: 'Fx-RL', color: '#ff865d', wordOffset: O.tire_fx + 2, unit: 'N', isForce: true }),
        makeTrace({ key: 'fxRR', label: 'Fx-RR', color: '#ddb573', wordOffset: O.tire_fx + 3, unit: 'N', isForce: true }),
        makeTrace({ key: 'fyFL', label: 'Fy-FL', color: '#2bb5a5', wordOffset: O.tire_fy + 0, unit: 'N', isForce: true }),
        makeTrace({ key: 'fyFR', label: 'Fy-FR', color: '#4a90e2', wordOffset: O.tire_fy + 1, unit: 'N', isForce: true }),
        makeTrace({ key: 'fyRL', label: 'Fy-RL', color: '#e56338', wordOffset: O.tire_fy + 2, unit: 'N', isForce: true }),
        makeTrace({ key: 'fyRR', label: 'Fy-RR', color: '#c69546', wordOffset: O.tire_fy + 3, unit: 'N', isForce: true }),
        makeTrace({ key: 'fmaxFL', label: 'Fmax-FL', color: '#8ef5e9', wordOffset: O.tire_fmax + 0, unit: 'N', isForce: true }),
        makeTrace({ key: 'fmaxFR', label: 'Fmax-FR', color: '#a8d1ff', wordOffset: O.tire_fmax + 1, unit: 'N', isForce: true }),
        makeTrace({ key: 'fmaxRL', label: 'Fmax-RL', color: '#ffb59e', wordOffset: O.tire_fmax + 2, unit: 'N', isForce: true }),
        makeTrace({ key: 'fmaxRR', label: 'Fmax-RR', color: '#f2d9a8', wordOffset: O.tire_fmax + 3, unit: 'N', isForce: true }),
      ]),
    }),
    driver: Object.freeze({
      id: 'driver',
      label: '试车手闭环调节',
      unit: '° / ×10 / m',
      category: 'chassis',
      forceUnits: false,
      zeroLine: 0,
      minSpan: 5,
      minSpanKg: 5,
      requiresV6: true,
      traces: Object.freeze([
        makeTrace({
          key: 'driverSteerCorrectionDeg',
          label: 'Δδ °',
          color: '#45d9c8',
          wordOffset: O.driver_steer_correction_deg,
          unit: '°',
          requiresV6: true,
        }),
        makeTrace({
          key: 'driverPedalCorrection',
          label: 'ΔPedal×10',
          color: '#ffb042',
          wordOffset: O.driver_pedal_correction,
          unit: '-',
          scale: 10,
          requiresV6: true,
        }),
        makeTrace({
          key: 'driverPassiveLateralDriftM',
          label: 'Drift m',
          color: '#e86bff',
          wordOffset: O.driver_passive_lateral_drift_m,
          unit: 'm',
          requiresV6: true,
        }),
      ]),
    }),
  });

export function getCornerForcesGroupId(corner: CornerKey): OscilloscopeChannelGroupId {
  switch (corner) {
    case 'FL':
      return 'forces_fl';
    case 'FR':
      return 'forces_fr';
    case 'RL':
      return 'forces_rl';
    case 'RR':
      return 'forces_rr';
  }
}

export function createEmptySampleView(): TelemetrySampleView {
  return {
    index: -1,
    sampleSeq: 0,
    t: 0,
    tRel: 0,
    stepCount: 0,
    segment: 0,
    flags: 0,
    bottomed: false,
    lifted: false,
    excitationActive: false,
    lockWheel: null,
    departureKind: 'none',
    hasV6Extension: false,
    heaveMm: 0,
    pitchDeg: 0,
    rollDeg: 0,
    rhF: 0,
    rhR: 0,
    posX: 0,
    posZ: 0,
    loads: [0, 0, 0, 0],
    roadMm: [0, 0, 0, 0],
    travelMm: [0, 0, 0, 0],
    remGapMm: [0, 0, 0, 0],
    springF: [0, 0, 0, 0],
    damperF: [0, 0, 0, 0],
    arbF: [0, 0, 0, 0],
    bumpF: [0, 0, 0, 0],
    speedKph: 0,
    wheelKph: [0, 0, 0, 0],
    accelLongG: 0,
    accelLatG: 0,
    yawRateDeg: 0,
    understeerDeg: 0,
    steerDeg: 0,
    downforceN: 0,
    dragN: 0,
    tireFx: [0, 0, 0, 0],
    tireFy: [0, 0, 0, 0],
    tireFmax: [0, 0, 0, 0],
    tireUsage: [0, 0, 0, 0],
    torsionTorqueNm: [0, 0, 0, 0],
    arbTorqueNm: [0, 0],
    gripScale: [1, 1, 1, 1],
    sideslipDeg: 0,
    aeroBalanceDynPct: 0,
    driverSteerCorrectionDeg: 0,
    driverPedalCorrection: 0,
    driverPassiveLateralDriftM: 0,
  };
}

function assertValidSampleStride(stride: number): TelemetrySampleStride {
  if (stride !== OSCILLOSCOPE_SAMPLE_V6_STRIDE) {
    throw new RangeError(`Invalid oscilloscope sample stride: ${stride}`);
  }
  return OSCILLOSCOPE_SAMPLE_V6_STRIDE;
}

function resolveIncomingStride(
  _words: Float64Array,
  _sampleCount: number | undefined,
  currentStride: TelemetrySampleStride,
  explicitStride?: TelemetrySampleStride,
): TelemetrySampleStride {
  return explicitStride !== undefined ? assertValidSampleStride(explicitStride) : currentStride;
}

function resolveFlatStride(
  _words: Float64Array,
  _solvedSampleCount: number,
  _totalSampleCount: number,
  explicitStride?: TelemetrySampleStride,
): TelemetrySampleStride {
  return explicitStride !== undefined ? assertValidSampleStride(explicitStride) : OSCILLOSCOPE_SAMPLE_V6_STRIDE;
}

export class OscilloscopeSeries {
  private static _pendingFlatBacking: Float64Array | null = null;

  private _capacity: number;
  private _sampleStride: TelemetrySampleStride;
  private storage: Float64Array;
  private _head = 0;
  private _count = 0;
  private _version = 0;
  private _epochGeneration = 0;
  private _totalAppended = 0;
  private _droppedCount = 0;
  private _hasV6Tail = false;
  private _isFlatBacked = false;
  private _totalSampleCount = 0;
  private _sampleHz = 100;
  private _explicitTotalDurationS: number | null = null;
  private _activeExcitationDurationS: number | null = null;
  private _terminationKind: EpisodeTerminationKind | null = null;
  private _settlingTimeS: number | null = null;

  private _excitationCacheVersion = -1;
  private _excitationStartIndex = 0;
  private _excitationStartTime = 0;
  private _excitationFound = false;

  constructor(
    capacity: number = OSCILLOSCOPE_CAPACITY,
    sampleStride: TelemetrySampleStride = OSCILLOSCOPE_SAMPLE_STRIDE,
  ) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError(`Invalid oscilloscope capacity: ${capacity}`);
    }
    assertValidSampleStride(sampleStride);
    this._capacity = capacity;
    this._sampleStride = sampleStride;
    this._hasV6Tail = false;
    if (OscilloscopeSeries._pendingFlatBacking !== null) {
      this.storage = OscilloscopeSeries._pendingFlatBacking;
      this._isFlatBacked = true;
    } else {
      this.storage = new Float64Array(capacity * sampleStride);
      this._isFlatBacked = false;
    }
  }

  static fromFlatWords(
    words: Float64Array,
    sampleCount: number,
    options: FlatWordsSeriesOptions = {},
  ): OscilloscopeSeries {
    const rawSolved = Number.isFinite(sampleCount) ? Math.max(0, Math.trunc(sampleCount)) : 0;
    const rawTotal = options.totalSampleCount !== undefined && Number.isFinite(options.totalSampleCount)
      ? Math.max(rawSolved, Math.trunc(options.totalSampleCount))
      : rawSolved;
    const stride = resolveFlatStride(words, rawSolved, rawTotal, options.stride);
    const maxWordsSamples = Math.floor(words.length / stride);
    const clampedSolved = Math.min(rawSolved, maxWordsSamples);
    const resolvedTotal = Math.max(clampedSolved, rawTotal);
    const cap = Math.max(1, maxWordsSamples, resolvedTotal);
    const sampleHz = options.sampleHz !== undefined && Number.isFinite(options.sampleHz) && options.sampleHz > 0
      ? options.sampleHz
      : 100;

    OscilloscopeSeries._pendingFlatBacking = words;
    let series: OscilloscopeSeries;
    try {
      series = new OscilloscopeSeries(cap, stride);
    } finally {
      OscilloscopeSeries._pendingFlatBacking = null;
    }
    series._isFlatBacked = true;
    series._head = 0;
    series._count = clampedSolved;
    series._totalSampleCount = resolvedTotal;
    series._sampleHz = sampleHz;
    series._explicitTotalDurationS = options.totalDurationS !== undefined
      && options.totalDurationS !== null
      && Number.isFinite(options.totalDurationS)
      && options.totalDurationS >= 0
      ? options.totalDurationS
      : null;
    series._activeExcitationDurationS = options.activeExcitationDurationS !== undefined
      && options.activeExcitationDurationS !== null
      && Number.isFinite(options.activeExcitationDurationS)
      && options.activeExcitationDurationS >= 0
      ? options.activeExcitationDurationS
      : null;
    series._terminationKind = options.terminationKind ?? null;
    series._settlingTimeS = options.settlingTimeS !== undefined
      && options.settlingTimeS !== null
      && Number.isFinite(options.settlingTimeS)
      && options.settlingTimeS >= 0
      ? options.settlingTimeS
      : null;
    series._totalAppended = clampedSolved;
    series._droppedCount = 0;
    series._hasV6Tail = stride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && clampedSolved > 0;
    series._epochGeneration = 1;
    series._version = 1;
    return series;
  }

  get capacity(): number {
    return this._capacity;
  }

  get isFlatBacked(): boolean {
    return this._isFlatBacked;
  }

  get solvedSampleCount(): number {
    return this._count;
  }

  get totalSampleCount(): number {
    return this._isFlatBacked ? Math.max(this._count, this._totalSampleCount) : this._count;
  }

  get isProgressive(): boolean {
    return this._isFlatBacked && this._totalSampleCount > this._count;
  }

  get sampleHz(): number {
    return this._sampleHz;
  }

  get sampleDtSec(): number {
    return this._sampleHz > 0 ? 1 / this._sampleHz : OSCILLOSCOPE_SAMPLE_DT;
  }

  get activeExcitationDurationSec(): number | null {
    return this._activeExcitationDurationS;
  }

  get terminationKind(): EpisodeTerminationKind | null {
    return this._terminationKind;
  }

  get settlingTimeSec(): number | null {
    return this._settlingTimeS;
  }

  get sampleStride(): TelemetrySampleStride {
    return this._sampleStride;
  }

  get hasV6Extension(): boolean {
    return this._sampleStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && this._hasV6Tail;
  }

  get count(): number {
    return this._count;
  }

  get head(): number {
    return this._head;
  }

  get version(): number {
    return this._version;
  }

  get epochGeneration(): number {
    return this._epochGeneration;
  }

  get totalAppended(): number {
    return this._totalAppended;
  }

  get droppedCount(): number {
    return this._droppedCount;
  }

  get words(): Float64Array {
    return this.storage;
  }

  get firstTime(): number {
    if (this._count === 0) return 0;
    const t = this.storage[this._head * this._sampleStride + O.t]!;
    return Number.isFinite(t) ? t : 0;
  }

  get lastTime(): number {
    if (this._count === 0) return 0;
    const slot = (this._head + this._count - 1) % this.capacity;
    const t = this.storage[slot * this._sampleStride + O.t]!;
    return Number.isFinite(t) ? t : 0;
  }

  get durationSec(): number {
    if (this._count <= 1) return 0;
    const span = this.lastTime - this.firstTime;
    return Number.isFinite(span) && span > 0 ? span : (this._count - 1) / this._sampleHz;
  }

  get expectedDurationSec(): number {
    const solvedDur = this.durationSec;
    if (!this._isFlatBacked) return solvedDur;
    let planned = solvedDur;
    if (this._totalSampleCount > 1) {
      const byCount = (this._totalSampleCount - 1) / this._sampleHz;
      if (byCount > planned) planned = byCount;
    }
    if (this._explicitTotalDurationS !== null && this._explicitTotalDurationS > planned) {
      planned = this._explicitTotalDurationS;
    }
    return planned;
  }

  private ensureExcitationCache(): void {
    if (this._excitationCacheVersion === this._version) return;
    this._excitationCacheVersion = this._version;
    this._excitationStartIndex = 0;
    this._excitationStartTime = this.firstTime;
    this._excitationFound = false;

    const n = this._count;
    if (n === 0) return;
    const stride = this._sampleStride;
    const cap = this.capacity;
    const head = this._head;
    const s = this.storage;
    for (let i = 0; i < n; i += 1) {
      const slot = head + i;
      const base = (slot >= cap ? slot - cap : slot) * stride;
      const rawFlags = s[base + O.flags]!;
      const flags = Number.isFinite(rawFlags) ? Math.trunc(rawFlags) : 0;
      if ((flags & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE) !== 0) {
        this._excitationStartIndex = i;
        const t = s[base + O.t]!;
        this._excitationStartTime = Number.isFinite(t) ? t : this.firstTime + i * this.sampleDtSec;
        this._excitationFound = true;
        return;
      }
    }
  }

  hasExcitationTrigger(): boolean {
    this.ensureExcitationCache();
    return this._excitationFound;
  }

  getExcitationStartIndex(): number {
    this.ensureExcitationCache();
    return this._excitationStartIndex;
  }

  getExcitationStartTime(): number {
    this.ensureExcitationCache();
    return this._excitationStartTime;
  }

  get alignedFirstTime(): number {
    if (this._count === 0) return 0;
    return this.firstTime - this.getExcitationStartTime();
  }

  get alignedLastTime(): number {
    if (this._count === 0) return 0;
    return this.lastTime - this.getExcitationStartTime();
  }

  clear(): void {
    this._head = 0;
    this._count = 0;
    this._totalSampleCount = 0;
    this._totalAppended = 0;
    this._droppedCount = 0;
    this._hasV6Tail = false;
    this._explicitTotalDurationS = null;
    this._activeExcitationDurationS = null;
    this._terminationKind = null;
    this._settlingTimeS = null;
    this._excitationCacheVersion = -1;
    this._excitationStartIndex = 0;
    this._excitationStartTime = 0;
    this._excitationFound = false;
    this._epochGeneration += 1;
    this._version += 1;
  }

  captureCheckpoint(
    overwriteStartSample?: number,
    overwriteSampleCount?: number,
  ): OscilloscopeSeriesCheckpoint {
    let overwrittenStartWord = 0;
    let overwrittenWords: Float64Array | null = null;
    if (
      overwriteStartSample !== undefined
      && overwriteSampleCount !== undefined
      && this._isFlatBacked
      && this._head === 0
      && this._count > 0
    ) {
      const safeStart = Number.isFinite(overwriteStartSample) ? Math.max(0, Math.trunc(overwriteStartSample)) : 0;
      const safeCount = Number.isFinite(overwriteSampleCount) ? Math.max(0, Math.trunc(overwriteSampleCount)) : 0;
      if (safeCount > 0 && safeStart < this._count) {
        const stride = this._sampleStride;
        const maxWordsSamples = Math.floor(this.storage.length / stride);
        const overlapEnd = Math.min(this._count, maxWordsSamples, safeStart + safeCount);
        if (overlapEnd > safeStart) {
          overwrittenStartWord = safeStart * stride;
          overwrittenWords = this.storage.slice(overwrittenStartWord, overlapEnd * stride);
        }
      }
    }
    return {
      storage: this.storage,
      capacity: this._capacity,
      sampleStride: this._sampleStride,
      isFlatBacked: this._isFlatBacked,
      head: this._head,
      count: this._count,
      version: this._version,
      epochGeneration: this._epochGeneration,
      totalAppended: this._totalAppended,
      droppedCount: this._droppedCount,
      hasV6Tail: this._hasV6Tail,
      totalSampleCount: this._totalSampleCount,
      sampleHz: this._sampleHz,
      explicitTotalDurationS: this._explicitTotalDurationS,
      activeExcitationDurationS: this._activeExcitationDurationS,
      terminationKind: this._terminationKind,
      settlingTimeS: this._settlingTimeS,
      excitationCacheVersion: this._excitationCacheVersion,
      overwrittenStartWord,
      overwrittenWords,
    };
  }

  restoreCheckpoint(snap: OscilloscopeSeriesCheckpoint): void {
    this.storage = snap.storage;
    this._capacity = snap.capacity;
    this._sampleStride = snap.sampleStride;
    this._isFlatBacked = snap.isFlatBacked;
    this._head = snap.head;
    this._count = snap.count;
    this._version = snap.version;
    this._epochGeneration = snap.epochGeneration;
    this._totalAppended = snap.totalAppended;
    this._droppedCount = snap.droppedCount;
    this._hasV6Tail = snap.hasV6Tail;
    this._totalSampleCount = snap.totalSampleCount;
    this._sampleHz = snap.sampleHz;
    this._explicitTotalDurationS = snap.explicitTotalDurationS;
    this._activeExcitationDurationS = snap.activeExcitationDurationS;
    this._terminationKind = snap.terminationKind;
    this._settlingTimeS = snap.settlingTimeS;
    this._excitationCacheVersion = -1;
    this._excitationStartIndex = 0;
    this._excitationStartTime = 0;
    this._excitationFound = false;
    if (snap.overwrittenWords !== null) {
      this.storage.set(snap.overwrittenWords, snap.overwrittenStartWord);
    }
  }

  private applyFlatMetadataOptions(options?: Omit<FlatWordsSeriesOptions, 'totalSampleCount' | 'stride'>): void {
    if (!options) return;
    if (options.sampleHz !== undefined && Number.isFinite(options.sampleHz) && options.sampleHz > 0) {
      this._sampleHz = options.sampleHz;
    }
    if (options.totalDurationS !== undefined) {
      this._explicitTotalDurationS = options.totalDurationS !== null
        && Number.isFinite(options.totalDurationS)
        && options.totalDurationS >= 0
        ? options.totalDurationS
        : null;
    }
    if (options.activeExcitationDurationS !== undefined) {
      this._activeExcitationDurationS = options.activeExcitationDurationS !== null
        && Number.isFinite(options.activeExcitationDurationS)
        && options.activeExcitationDurationS >= 0
        ? options.activeExcitationDurationS
        : null;
    }
    if (options.terminationKind !== undefined) {
      this._terminationKind = options.terminationKind;
    }
    if (options.settlingTimeS !== undefined) {
      this._settlingTimeS = options.settlingTimeS !== null
        && Number.isFinite(options.settlingTimeS)
        && options.settlingTimeS >= 0
        ? options.settlingTimeS
        : null;
    }
  }

  setSolvedSampleCount(
    solvedSampleCount: number,
    totalSampleCount?: number,
    options?: Omit<FlatWordsSeriesOptions, 'totalSampleCount' | 'stride'>,
  ): number {
    const snap = this.captureCheckpoint();
    try {
      const rawSolved = Number.isFinite(solvedSampleCount) ? Math.max(0, Math.trunc(solvedSampleCount)) : 0;
      const maxWordsSamples = Math.floor(this.storage.length / this._sampleStride);
      const clampedSolved = Math.min(rawSolved, maxWordsSamples);
      const prevCount = this._count;

      if (totalSampleCount !== undefined && Number.isFinite(totalSampleCount)) {
        this._totalSampleCount = Math.max(clampedSolved, Math.max(0, Math.trunc(totalSampleCount)));
      } else {
        this._totalSampleCount = Math.max(this._totalSampleCount, clampedSolved);
      }
      if (this._isFlatBacked) {
        this._capacity = Math.max(1, maxWordsSamples, this._totalSampleCount);
      }
      this._count = clampedSolved;
      this.applyFlatMetadataOptions(options);
      this._hasV6Tail = this._sampleStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && clampedSolved > 0;

      if (clampedSolved > prevCount) {
        this._totalAppended += clampedSolved - prevCount;
      } else if (clampedSolved < prevCount) {
        this._totalAppended = clampedSolved;
        this._epochGeneration += 1;
      }
      this._version += 1;
      return this._count;
    } catch (err) {
      this.restoreCheckpoint(snap);
      throw err;
    }
  }

  updateFlatWords(
    words: Float64Array,
    solvedSampleCount: number,
    totalSampleCount?: number,
    options?: Omit<FlatWordsSeriesOptions, 'totalSampleCount'>,
  ): number {
    if (!(words instanceof Float64Array)) {
      throw new TypeError('updateFlatWords requires a Float64Array');
    }
    const snap = this.captureCheckpoint();
    try {
      const rawSolved = Number.isFinite(solvedSampleCount) ? Math.max(0, Math.trunc(solvedSampleCount)) : 0;
      const rawTotal = totalSampleCount !== undefined && Number.isFinite(totalSampleCount)
        ? Math.max(rawSolved, Math.trunc(totalSampleCount))
        : rawSolved;
      const stride = resolveFlatStride(words, rawSolved, rawTotal, options?.stride ?? this._sampleStride);
      const maxWordsSamples = Math.floor(words.length / stride);
      const clampedSolved = Math.min(rawSolved, maxWordsSamples);
      const resolvedTotal = Math.max(clampedSolved, rawTotal);

      const sameBuffer = this._isFlatBacked && words === this.storage && stride === this._sampleStride;
      const prevCount = this._count;

      this.storage = words;
      this._sampleStride = stride;
      this._isFlatBacked = true;
      this._head = 0;
      this._droppedCount = 0;
      this._capacity = Math.max(1, maxWordsSamples, resolvedTotal);
      this._count = clampedSolved;
      this._totalSampleCount = resolvedTotal;
      this.applyFlatMetadataOptions(options);
      this._hasV6Tail = stride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && clampedSolved > 0;

      if (sameBuffer && clampedSolved >= prevCount) {
        if (clampedSolved > prevCount) {
          this._totalAppended += clampedSolved - prevCount;
        }
        this._version += 1;
      } else {
        this._totalAppended = clampedSolved;
        this._epochGeneration += 1;
        this._version += 1;
      }
      return this._count;
    } catch (err) {
      this.restoreCheckpoint(snap);
      throw err;
    }
  }

  writeFlatSlice(
    sliceWords: Float64Array,
    startSampleIndex: number,
    sliceSampleCount: number,
    solvedSampleCount: number,
    totalSampleCount?: number,
    options?: Omit<FlatWordsSeriesOptions, 'totalSampleCount'>,
  ): number {
    if (!(sliceWords instanceof Float64Array)) {
      throw new TypeError('writeFlatSlice requires a Float64Array');
    }
    const safeStart = Number.isFinite(startSampleIndex) ? Math.max(0, Math.trunc(startSampleIndex)) : 0;
    const rawSlice = Number.isFinite(sliceSampleCount) ? Math.max(0, Math.trunc(sliceSampleCount)) : 0;
    const rawSolved = Number.isFinite(solvedSampleCount) ? Math.max(0, Math.trunc(solvedSampleCount)) : 0;
    const stride = this._count === 0 && rawSlice > 0
      ? resolveFlatStride(sliceWords, rawSlice, rawSlice, options?.stride ?? this._sampleStride)
      : (options?.stride !== undefined ? assertValidSampleStride(options.stride) : this._sampleStride);
    const maxSliceSamples = Math.floor(sliceWords.length / stride);
    const copySamples = Math.min(rawSlice, maxSliceSamples);
    const snap = this.captureCheckpoint(safeStart, copySamples);
    try {
      const endSampleIndex = safeStart + copySamples;
      const nextSolved = Math.max(this._count, rawSolved, endSampleIndex);
      const rawTotal = totalSampleCount !== undefined && Number.isFinite(totalSampleCount)
        ? Math.max(nextSolved, Math.trunc(totalSampleCount))
        : Math.max(this._totalSampleCount, nextSolved);
      const requiredSamples = Math.max(1, rawTotal, nextSolved, endSampleIndex);

      const prevCount = this._count;
      const prevStorageSamples = Math.floor(this.storage.length / this._sampleStride);
      let resized = false;

      if (!this._isFlatBacked || this._sampleStride !== stride || this.storage.length < requiredSamples * stride) {
        const grownSamples = prevStorageSamples > 0 && requiredSamples > prevStorageSamples
          ? Math.max(requiredSamples, Math.min(requiredSamples + 256, prevStorageSamples * 2))
          : requiredSamples;
        const nextStorage = new Float64Array(grownSamples * stride);
        if (prevCount > 0) {
          const prevLinear = this._isFlatBacked && this._head === 0
            ? this.storage
            : this.toLinearWords();
          if (this._sampleStride === stride) {
            const keepCount = Math.min(prevCount, grownSamples);
            nextStorage.set(prevLinear.subarray(0, keepCount * stride), 0);
          } else {
            const keepCount = Math.min(prevCount, grownSamples);
            const copyWords = Math.min(this._sampleStride, stride);
            for (let i = 0; i < keepCount; i += 1) {
              const srcBase = i * this._sampleStride;
              const dstBase = i * stride;
              for (let k = 0; k < copyWords; k += 1) {
                nextStorage[dstBase + k] = prevLinear[srcBase + k]!;
              }
              for (let k = copyWords; k < stride; k += 1) {
                nextStorage[dstBase + k] = Number.NaN;
              }
            }
          }
        }
        this.storage = nextStorage;
        this._sampleStride = stride;
        this._isFlatBacked = true;
        this._head = 0;
        resized = true;
      }

      if (copySamples > 0) {
        this.storage.set(sliceWords.subarray(0, copySamples * stride), safeStart * stride);
      }

      this._droppedCount = 0;
      this._capacity = Math.max(1, Math.floor(this.storage.length / stride), rawTotal);
      this._count = nextSolved;
      this._totalSampleCount = rawTotal;
      this.applyFlatMetadataOptions(options);
      this._hasV6Tail = stride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && nextSolved > 0;

      if (!resized && safeStart >= prevCount && nextSolved > prevCount) {
        this._totalAppended += nextSolved - prevCount;
        this._version += 1;
      } else {
        this._totalAppended = nextSolved;
        this._epochGeneration += 1;
        this._version += 1;
      }
      return this._count;
    } catch (err) {
      this.restoreCheckpoint(snap);
      throw err;
    }
  }

  private detachFlatBackingForMutation(): void {
    if (!this._isFlatBacked) return;
    const stride = this._sampleStride;
    const owned = new Float64Array(this._capacity * stride);
    if (this._count > 0) {
      const copyWords = Math.min(this._count * stride, this.storage.length);
      owned.set(this.storage.subarray(0, copyWords), 0);
    }
    this.storage = owned;
    this._isFlatBacked = false;
    this._head = 0;
  }

  appendBatch(
    words: Float64Array,
    sampleCount?: number,
    reset = false,
    inputStride?: TelemetrySampleStride,
  ): number {
    if (this._isFlatBacked) {
      this.detachFlatBackingForMutation();
    }
    const incomingStride = resolveIncomingStride(words, sampleCount, this._sampleStride, inputStride);
    const maxSamplesInWords = Math.floor(words.length / incomingStride);
    const incoming = sampleCount === undefined
      ? maxSamplesInWords
      : Math.max(0, Math.min(Math.trunc(sampleCount), maxSamplesInWords));

    if (reset) {
      this._head = 0;
      this._count = 0;
      this._totalSampleCount = 0;
      this._totalAppended = 0;
      this._droppedCount = 0;
      this._explicitTotalDurationS = null;
      this._activeExcitationDurationS = null;
      this._terminationKind = null;
      this._settlingTimeS = null;
      this._excitationCacheVersion = -1;
      this._excitationStartIndex = 0;
      this._excitationStartTime = 0;
      this._excitationFound = false;
      this._epochGeneration += 1;
      if (incomingStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && this._sampleStride !== OSCILLOSCOPE_SAMPLE_V6_STRIDE) {
        this._sampleStride = OSCILLOSCOPE_SAMPLE_V6_STRIDE;
        this.storage = new Float64Array(this.capacity * OSCILLOSCOPE_SAMPLE_V6_STRIDE);
      }
      this._hasV6Tail = incoming > 0
        && incomingStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE
        && this._sampleStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE;
      if (incoming === 0) {
        this._version += 1;
        return 0;
      }
    } else if (this._count === 0 && incoming > 0) {
      if (incomingStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE) {
        if (this._sampleStride !== OSCILLOSCOPE_SAMPLE_V6_STRIDE) {
          this._sampleStride = OSCILLOSCOPE_SAMPLE_V6_STRIDE;
          this.storage = new Float64Array(this.capacity * OSCILLOSCOPE_SAMPLE_V6_STRIDE);
          this._epochGeneration += 1;
        }
        this._hasV6Tail = true;
      } else {
        this._hasV6Tail = false;
      }
    }

    if (incoming === 0) return 0;
    if (incomingStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE && this._sampleStride === OSCILLOSCOPE_SAMPLE_V6_STRIDE) {
      this._hasV6Tail = true;
    }

    let srcStartSample = 0;
    let copySamples = incoming;
    if (copySamples > this.capacity) {
      const overflow = copySamples - this.capacity;
      this._droppedCount += this._count + overflow;
      srcStartSample = overflow;
      copySamples = this.capacity;
      this._head = 0;
      this._count = 0;
    } else if (this._count + copySamples > this.capacity) {
      const overflow = this._count + copySamples - this.capacity;
      this._droppedCount += overflow;
      this._head = (this._head + overflow) % this.capacity;
      this._count -= overflow;
    }

    const tail = (this._head + this._count) % this.capacity;
    const firstChunk = Math.min(copySamples, this.capacity - tail);
    const secondChunk = copySamples - firstChunk;
    const dstStride = this._sampleStride;

    if (incomingStride === dstStride) {
      const srcOffset1 = srcStartSample * dstStride;
      const dstOffset1 = tail * dstStride;
      this.storage.set(
        words.subarray(srcOffset1, srcOffset1 + firstChunk * dstStride),
        dstOffset1,
      );

      if (secondChunk > 0) {
        const srcOffset2 = (srcStartSample + firstChunk) * dstStride;
        this.storage.set(
          words.subarray(srcOffset2, srcOffset2 + secondChunk * dstStride),
          0,
        );
      }
    } else {
      const copyWords = Math.min(incomingStride, dstStride);
      const copyOne = (srcSampleIdx: number, dstSlot: number) => {
        const srcBase = srcSampleIdx * incomingStride;
        const dstBase = dstSlot * dstStride;
        for (let k = 0; k < copyWords; k += 1) {
          this.storage[dstBase + k] = words[srcBase + k]!;
        }
        for (let k = copyWords; k < dstStride; k += 1) {
          this.storage[dstBase + k] = Number.NaN;
        }
      };
      for (let i = 0; i < firstChunk; i += 1) {
        copyOne(srcStartSample + i, tail + i);
      }
      for (let i = 0; i < secondChunk; i += 1) {
        copyOne(srcStartSample + firstChunk + i, i);
      }
    }

    this._count += copySamples;
    this._totalSampleCount = this._count;
    this._totalAppended += incoming;
    this._version += 1;
    return incoming;
  }

  loadSeries(
    words: Float64Array,
    sampleCount?: number,
    inputStride?: TelemetrySampleStride,
  ): number {
    return this.appendBatch(words, sampleCount, true, inputStride);
  }

  cloneSnapshot(): OscilloscopeSeries {
    const snapCapacity = Math.max(1, this.capacity, this._totalSampleCount);
    const snap = new OscilloscopeSeries(snapCapacity, this._sampleStride);
    snap._isFlatBacked = this._isFlatBacked;
    snap._hasV6Tail = this._hasV6Tail;
    snap._head = 0;
    snap._count = this._count;
    snap._totalSampleCount = this._isFlatBacked ? Math.max(this._count, this._totalSampleCount) : this._count;
    snap._sampleHz = this._sampleHz;
    snap._explicitTotalDurationS = this._explicitTotalDurationS;
    snap._activeExcitationDurationS = this._activeExcitationDurationS;
    snap._terminationKind = this._terminationKind;
    snap._settlingTimeS = this._settlingTimeS;
    snap._totalAppended = this._count;
    snap._droppedCount = 0;
    snap._epochGeneration = 1;
    snap._version = 1;
    if (this._count === 0) return snap;
    const stride = this._sampleStride;
    const maxStorageSamples = Math.floor(this.storage.length / stride);
    const firstChunk = Math.min(this._count, Math.max(0, maxStorageSamples - this._head));
    const secondChunk = this._count - firstChunk;
    const headOffset = this._head * stride;
    snap.storage.set(
      this.storage.subarray(headOffset, headOffset + firstChunk * stride),
      0,
    );
    if (secondChunk > 0) {
      snap.storage.set(
        this.storage.subarray(0, secondChunk * stride),
        firstChunk * stride,
      );
    }
    return snap;
  }

  toLinearWords(): Float64Array {
    const stride = this._sampleStride;
    const out = new Float64Array(this._count * stride);
    if (this._count === 0) return out;
    const firstChunk = Math.min(this._count, this.capacity - this._head);
    const secondChunk = this._count - firstChunk;
    const headOffset = this._head * stride;
    out.set(
      this.storage.subarray(headOffset, headOffset + firstChunk * stride),
      0,
    );
    if (secondChunk > 0) {
      out.set(
        this.storage.subarray(0, secondChunk * stride),
        firstChunk * stride,
      );
    }
    return out;
  }

  getSlotForIndex(index: number): number {
    if (this._isFlatBacked) return index;
    const slot = this._head + index;
    return slot >= this._capacity ? slot - this._capacity : slot;
  }

  getWordOffsetForIndex(index: number): number {
    return (this._isFlatBacked ? index : this.getSlotForIndex(index)) * this._sampleStride;
  }

  getFieldAt(index: number, wordOffset: number): number {
    if (index < 0 || index >= this._count || wordOffset < 0 || wordOffset >= this._sampleStride) {
      return Number.NaN;
    }
    return this.storage[this.getWordOffsetForIndex(index) + wordOffset]!;
  }

  getTimeAt(index: number): number {
    if (index < 0 || index >= this._count) return Number.NaN;
    const t = this.storage[this.getWordOffsetForIndex(index) + O.t]!;
    return Number.isFinite(t) ? t : index / this._sampleHz;
  }

  getRelativeTimeAt(index: number): number {
    if (index < 0 || index >= this._count) return Number.NaN;
    const t = this.getTimeAt(index);
    const dt = t - this.firstTime;
    return Number.isFinite(dt) && dt >= 0 ? dt : index / this._sampleHz;
  }

  getAlignedTimeAt(index: number): number {
    if (index < 0 || index >= this._count) return Number.NaN;
    const t = this.getTimeAt(index);
    const origin = this.getExcitationStartTime();
    const dt = t - origin;
    return Number.isFinite(dt) ? dt : (index - this.getExcitationStartIndex()) / this._sampleHz;
  }

  getFlagsAt(index: number): number {
    if (index < 0 || index >= this._count) return 0;
    const f = this.storage[this.getWordOffsetForIndex(index) + O.flags]!;
    return Number.isFinite(f) ? Math.trunc(f) : 0;
  }

  getDepartureKindAt(index: number): DepartureKind {
    return decodeTelemetrySampleDepartureKind(this.getFlagsAt(index));
  }

  readSampleAt(index: number, out: TelemetrySampleView): boolean {
    if (index < 0 || index >= this._count) return false;
    const base = this.getWordOffsetForIndex(index);
    const s = this.storage;
    const flags = Math.trunc(s[base + O.flags]!);
    const t = s[base + O.t]!;
    const t0 = this.firstTime;

    out.index = index;
    out.sampleSeq = s[base + O.sample_seq]!;
    out.t = t;
    out.tRel = Number.isFinite(t - t0) && t >= t0 ? t - t0 : index * this.sampleDtSec;
    out.stepCount = s[base + O.step_count]!;
    out.segment = s[base + O.segment]!;
    out.flags = flags;
    out.bottomed = (flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0;
    out.lifted = (flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0;
    out.excitationActive = (flags & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE) !== 0;
    out.lockWheel = decodeTelemetrySampleLockWheel(flags);
    out.departureKind = decodeTelemetrySampleDepartureKind(flags);
    out.heaveMm = s[base + O.heave_mm]!;
    out.pitchDeg = s[base + O.pitch_deg]!;
    out.rollDeg = s[base + O.roll_deg]!;
    out.rhF = s[base + O.rh_f_mm]!;
    out.rhR = s[base + O.rh_r_mm]!;
    out.posX = s[base + O.pos_x_m]!;
    out.posZ = s[base + O.pos_z_m]!;
    for (let c = 0; c < 4; c += 1) {
      out.loads[c] = s[base + O.loads + c]!;
      out.roadMm[c] = s[base + O.road_mm + c]!;
      out.travelMm[c] = s[base + O.travel_mm + c]!;
      out.remGapMm[c] = s[base + O.rem_gap_mm + c]!;
      out.springF[c] = s[base + O.spring_f + c]!;
      out.damperF[c] = s[base + O.damper_f + c]!;
      out.arbF[c] = s[base + O.arb_f + c]!;
      out.bumpF[c] = s[base + O.bump_f + c]!;
      out.wheelKph[c] = s[base + O.wheel_kph + c]!;
      out.tireFx[c] = s[base + O.tire_fx + c]!;
      out.tireFy[c] = s[base + O.tire_fy + c]!;
      out.tireFmax[c] = s[base + O.tire_fmax + c]!;
      out.tireUsage[c] = s[base + O.tire_usage + c]!;
    }
    out.speedKph = s[base + O.speed_kph]!;
    out.accelLongG = s[base + O.accel_long_g]!;
    out.accelLatG = s[base + O.accel_lat_g]!;
    out.yawRateDeg = s[base + O.yaw_rate_deg]!;
    out.understeerDeg = s[base + O.understeer_deg]!;
    out.steerDeg = s[base + O.steer_deg]!;
    out.downforceN = s[base + O.downforce_n]!;
    out.dragN = s[base + O.drag_n]!;

    if (this._sampleStride >= OSCILLOSCOPE_SAMPLE_V6_STRIDE) {
      const g0 = s[base + O.grip_scale + 0]!;
      const tor0 = s[base + O.torsion_torque_nm + 0]!;
      const beta = s[base + O.sideslip_deg]!;
      const aeroBal = s[base + O.aero_balance_dyn_pct]!;
      const steerCorr = s[base + O.driver_steer_correction_deg]!;
      const pedalCorr = s[base + O.driver_pedal_correction]!;
      const latDrift = s[base + O.driver_passive_lateral_drift_m]!;
      const tailPresent = Number.isFinite(g0)
        || Number.isFinite(tor0)
        || Number.isFinite(beta)
        || Number.isFinite(aeroBal)
        || Number.isFinite(steerCorr)
        || Number.isFinite(pedalCorr)
        || Number.isFinite(latDrift);
      out.hasV6Extension = tailPresent;
      if (tailPresent) {
        for (let c = 0; c < 4; c += 1) {
          const tor = s[base + O.torsion_torque_nm + c]!;
          const grip = s[base + O.grip_scale + c]!;
          out.torsionTorqueNm[c] = Number.isFinite(tor) ? tor : 0;
          out.gripScale[c] = Number.isFinite(grip) ? grip : 1;
        }
        const arb0 = s[base + O.arb_torque_nm + 0]!;
        const arb1 = s[base + O.arb_torque_nm + 1]!;
        out.arbTorqueNm[0] = Number.isFinite(arb0) ? arb0 : 0;
        out.arbTorqueNm[1] = Number.isFinite(arb1) ? arb1 : 0;
        out.sideslipDeg = Number.isFinite(beta) ? beta : 0;
        out.aeroBalanceDynPct = Number.isFinite(aeroBal) ? aeroBal : 0;
        out.driverSteerCorrectionDeg = Number.isFinite(steerCorr) ? steerCorr : 0;
        out.driverPedalCorrection = Number.isFinite(pedalCorr) ? pedalCorr : 0;
        out.driverPassiveLateralDriftM = Number.isFinite(latDrift) ? latDrift : 0;
      } else {
        out.torsionTorqueNm[0] = 0;
        out.torsionTorqueNm[1] = 0;
        out.torsionTorqueNm[2] = 0;
        out.torsionTorqueNm[3] = 0;
        out.arbTorqueNm[0] = 0;
        out.arbTorqueNm[1] = 0;
        out.gripScale[0] = 1;
        out.gripScale[1] = 1;
        out.gripScale[2] = 1;
        out.gripScale[3] = 1;
        out.sideslipDeg = 0;
        out.aeroBalanceDynPct = 0;
        out.driverSteerCorrectionDeg = 0;
        out.driverPedalCorrection = 0;
        out.driverPassiveLateralDriftM = 0;
      }
    } else {
      out.hasV6Extension = false;
      out.torsionTorqueNm[0] = 0;
      out.torsionTorqueNm[1] = 0;
      out.torsionTorqueNm[2] = 0;
      out.torsionTorqueNm[3] = 0;
      out.arbTorqueNm[0] = 0;
      out.arbTorqueNm[1] = 0;
      out.gripScale[0] = 1;
      out.gripScale[1] = 1;
      out.gripScale[2] = 1;
      out.gripScale[3] = 1;
      out.sideslipDeg = 0;
      out.aeroBalanceDynPct = 0;
      out.driverSteerCorrectionDeg = 0;
      out.driverPedalCorrection = 0;
      out.driverPassiveLateralDriftM = 0;
    }
    return true;
  }

  getSampleAt(index: number): TelemetrySampleView | null {
    if (index < 0 || index >= this._count) return null;
    const out = createEmptySampleView();
    this.readSampleAt(index, out);
    return out;
  }

  readSampleAtTime(
    tSec: number,
    out: TelemetrySampleView,
    options?: { relative?: boolean; aligned?: boolean },
  ): number {
    const idx = this.findNearestIndexByTime(tSec, options);
    if (idx < 0) return -1;
    return this.readSampleAt(idx, out) ? idx : -1;
  }

  getSampleAtTime(
    tSec: number,
    options?: { relative?: boolean; aligned?: boolean },
  ): TelemetrySampleView | null {
    const idx = this.findNearestIndexByTime(tSec, options);
    return idx >= 0 ? this.getSampleAt(idx) : null;
  }

  findNearestIndexByTime(t: number, options?: { relative?: boolean; aligned?: boolean }): number {
    const n = this._count;
    if (n === 0 || Number.isNaN(t)) return -1;
    if (n === 1) return 0;

    const target = options?.aligned
      ? this.getExcitationStartTime() + t
      : options?.relative
        ? this.firstTime + t
        : t;
    const tFirst = this.getTimeAt(0);
    if (target <= tFirst) return 0;
    const tLast = this.getTimeAt(n - 1);
    if (target >= tLast) return n - 1;

    if (this._isFlatBacked && this._sampleHz > 0) {
      const est = Math.round((target - tFirst) * this._sampleHz);
      if (est >= 0 && est < n) {
        const tEst = this.getTimeAt(est);
        if (tEst === target) return est;
        if (tEst > target && est > 0) {
          const tPrev = this.getTimeAt(est - 1);
          if (tPrev <= target) {
            return Math.abs(target - tPrev) <= Math.abs(tEst - target) ? est - 1 : est;
          }
        } else if (tEst < target && est < n - 1) {
          const tNext = this.getTimeAt(est + 1);
          if (tNext >= target) {
            return Math.abs(target - tEst) <= Math.abs(tNext - target) ? est : est + 1;
          }
        }
      }
    }

    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.getTimeAt(mid) < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo === 0) return 0;
    const prevT = this.getTimeAt(lo - 1);
    const currT = this.getTimeAt(lo);
    return Math.abs(target - prevT) <= Math.abs(currT - target) ? lo - 1 : lo;
  }

  findNearestIndexByRelTime(tRel: number): number {
    return this.findNearestIndexByTime(tRel, { relative: true });
  }

  findNearestIndexByAlignedTime(tAligned: number): number {
    return this.findNearestIndexByTime(tAligned, { aligned: true });
  }

  private findIndexRangeByOrigin(originTime: number, minT: number, maxT: number): [number, number] {
    const n = this._count;
    if (n === 0) return [0, -1];
    const loTarget = originTime + minT - 1e-9;
    const hiTarget = originTime + maxT + 1e-9;

    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.getTimeAt(mid) < loTarget) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const startIdx = Math.max(0, lo - 1);

    lo = startIdx;
    hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.getTimeAt(mid) <= hiTarget) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    const endIdx = Math.min(n - 1, lo + 1);
    return [startIdx, endIdx];
  }

  findIndexRangeByRelTime(minTRel: number, maxTRel: number): [number, number] {
    return this.findIndexRangeByOrigin(this.firstTime, minTRel, maxTRel);
  }

  findIndexRangeByAlignedTime(minTAligned: number, maxTAligned: number): [number, number] {
    return this.findIndexRangeByOrigin(this.getExcitationStartTime(), minTAligned, maxTAligned);
  }

  getTraceBaseOffset(trace: ChannelTraceDef): number {
    if (!trace.relativeToFirst || this._count === 0) return 0;
    const v = this.getFieldAt(0, trace.wordOffset);
    return Number.isFinite(v) ? v : 0;
  }

  getTracePlotValueAt(trace: ChannelTraceDef, sampleIndex: number, units: ForceUnit = 'N'): number {
    if (sampleIndex < 0 || sampleIndex >= this._count) return Number.NaN;
    let v = this.getFieldAt(sampleIndex, trace.wordOffset);
    if (!Number.isFinite(v)) return Number.NaN;
    if (trace.relativeToFirst) {
      v -= this.getTraceBaseOffset(trace);
    }
    v *= trace.scale;
    if (trace.isForce && units === 'kg') {
      v /= GRAVITY_MPS2;
    }
    return v;
  }

  getTraceRawValueAt(trace: ChannelTraceDef, sampleIndex: number, units: ForceUnit = 'N'): number {
    if (sampleIndex < 0 || sampleIndex >= this._count) return Number.NaN;
    let v = this.getFieldAt(sampleIndex, trace.wordOffset);
    if (!Number.isFinite(v)) return Number.NaN;
    if (trace.relativeToFirst) {
      v -= this.getTraceBaseOffset(trace);
    }
    if (trace.unit === '%') {
      v *= trace.scale;
    }
    if (trace.isForce && units === 'kg') {
      v /= GRAVITY_MPS2;
    }
    return v;
  }

  sampleTraceInterpolatedAtTime(
    trace: ChannelTraceDef,
    tQuery: number,
    options?: { units?: ForceUnit; aligned?: boolean; raw?: boolean },
  ): number {
    const n = this._count;
    if (n === 0 || !Number.isFinite(tQuery)) return Number.NaN;
    const aligned = options?.aligned ?? false;
    const units = options?.units ?? 'N';
    const useRaw = options?.raw ?? false;
    const origin = aligned ? this.getExcitationStartTime() : this.firstTime;
    const target = origin + tQuery;
    const tFirst = this.getTimeAt(0);
    const tLast = this.getTimeAt(n - 1);
    const eps = this.sampleDtSec * 0.5;
    if (target < tFirst - eps || target > tLast + eps) return Number.NaN;

    const evalAt = (idx: number) => (useRaw
      ? this.getTraceRawValueAt(trace, idx, units)
      : this.getTracePlotValueAt(trace, idx, units));

    if (n === 1 || target <= tFirst) return evalAt(0);
    if (target >= tLast) return evalAt(n - 1);

    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.getTimeAt(mid) < target) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    if (lo === 0) return evalAt(0);
    const t0 = this.getTimeAt(lo - 1);
    const t1 = this.getTimeAt(lo);
    const v0 = evalAt(lo - 1);
    const v1 = evalAt(lo);
    if (!Number.isFinite(v0) || !Number.isFinite(v1)) return Number.NaN;
    const dt = t1 - t0;
    if (dt <= 1e-12) return v1;
    const alpha = (target - t0) / dt;
    return v0 + (v1 - v0) * alpha;
  }

  getChannelReadoutAt(
    groupId: OscilloscopeChannelGroupId,
    sampleIndex: number,
    units: ForceUnit = 'N',
    baseline?: OscilloscopeSeries | null,
    options?: { aligned?: boolean },
  ): ChannelCursorReadout | null {
    if (sampleIndex < 0 || sampleIndex >= this._count) return null;
    const group = OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
    const t = this.getTimeAt(sampleIndex);
    const tRel = this.getRelativeTimeAt(sampleIndex);
    const tAligned = this.getAlignedTimeAt(sampleIndex);
    const stepCount = this.getFieldAt(sampleIndex, O.step_count);
    const flags = this.getFlagsAt(sampleIndex);
    const aligned = options?.aligned ?? false;

    let baselineIdx = -1;
    if (baseline && baseline.count > 0) {
      const halfStep = baseline.sampleDtSec * 0.5;
      if (aligned) {
        const minA = baseline.alignedFirstTime;
        const maxA = baseline.alignedLastTime;
        if (tAligned >= minA - halfStep && tAligned <= maxA + halfStep) {
          baselineIdx = baseline.findNearestIndexByAlignedTime(tAligned);
        }
      } else {
        const bDur = baseline.durationSec;
        if (tRel >= -halfStep && tRel <= bDur + halfStep) {
          baselineIdx = baseline.findNearestIndexByRelTime(tRel);
        }
      }
    }

    const traces: ChannelTraceReadout[] = group.traces.map((trace) => {
      const valueB = this.getTraceRawValueAt(trace, sampleIndex, units);
      const valueA = baseline && baselineIdx >= 0
        ? baseline.getTraceRawValueAt(trace, baselineIdx, units)
        : null;
      const delta = valueA !== null && Number.isFinite(valueB) && Number.isFinite(valueA)
        ? valueB - valueA
        : null;
      const unit = trace.isForce ? units : trace.unit;
      return {
        key: trace.key,
        label: trace.label,
        color: trace.color,
        unit,
        valueB,
        valueA,
        delta,
      };
    });

    return {
      groupId,
      sampleIndex,
      t,
      tRel,
      tAligned,
      stepCount,
      bottomed: (flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0,
      lifted: (flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0,
      lockWheel: decodeTelemetrySampleLockWheel(flags),
      departureKind: decodeTelemetrySampleDepartureKind(flags),
      traces,
    };
  }
}

export function computeDeltaTraceSamples(
  seriesA: OscilloscopeSeries,
  seriesB: OscilloscopeSeries,
  trace: ChannelTraceDef,
  options?: { units?: ForceUnit; aligned?: boolean; raw?: boolean },
): DeltaTraceResult {
  const n = seriesB.count;
  const times = new Float64Array(n);
  const values = new Float64Array(n);
  const aligned = options?.aligned ?? true;
  const units = options?.units ?? 'N';
  const raw = options?.raw ?? false;

  let validCount = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let sum = 0;
  let sqSum = 0;

  for (let i = 0; i < n; i += 1) {
    const tQuery = aligned ? seriesB.getAlignedTimeAt(i) : seriesB.getRelativeTimeAt(i);
    times[i] = tQuery;
    const vB = raw
      ? seriesB.getTraceRawValueAt(trace, i, units)
      : seriesB.getTracePlotValueAt(trace, i, units);
    const vA = seriesA.sampleTraceInterpolatedAtTime(trace, tQuery, { units, aligned, raw });
    if (Number.isFinite(vB) && Number.isFinite(vA)) {
      const d = vB - vA;
      values[i] = d;
      validCount += 1;
      if (d < min) min = d;
      if (d > max) max = d;
      sum += d;
      sqSum += d * d;
    } else {
      values[i] = Number.NaN;
    }
  }

  return {
    key: trace.key,
    times,
    values,
    validCount,
    min: validCount > 0 ? min : 0,
    max: validCount > 0 ? max : 0,
    mean: validCount > 0 ? sum / validCount : 0,
    rms: validCount > 0 ? Math.sqrt(sqSum / validCount) : 0,
  };
}
