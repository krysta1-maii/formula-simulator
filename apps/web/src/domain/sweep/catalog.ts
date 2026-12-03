import {
  SETUP_NUMERIC_RANGES,
  type ExcitationKind,
  type ExcitationParams,
  type InputV3,
  type NumericSetupPath,
  type SetupV3,
  type SweepMetric,
} from '@fs01/protocol';

export type NumericSetupKey = keyof {
  [K in keyof SetupV3 as SetupV3[K] extends number ? K : never]: true;
};

export interface SweepAxisCatalogEntry {
  readonly path: NumericSetupPath;
  readonly key: NumericSetupKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly precision: number;
  readonly defaultSpan: number;
  readonly readCurrent: (setup: SetupV3) => number;
}

export interface SweepGridPreset {
  readonly id: '16x16' | '24x24' | '32x32';
  readonly nx: number;
  readonly ny: number;
  readonly label: string;
}

export type SweepManeuverPresetId =
  | 'kerbStrike'
  | 'benchmark6s'
  | 'impulseHeave'
  | 'heavyBrake'
  | 'aeroHeavyBrake'
  | 'stepSteer'
  | 'launch'
  | 'steady';

export interface SweepManeuverPreset {
  readonly id: SweepManeuverPresetId;
  readonly label: string;
  readonly description: string;
  readonly durationS: number;
  readonly requiresForwardSpeed?: boolean;
  readonly buildInput: () => InputV3;
}

export const ALL_SWEEP_METRICS: readonly SweepMetric[] = Object.freeze([
  'cplvN',
  'minGapMm',
  'minRideHeightMm',
  'bottomMs',
  'liftMs',
  'brakeDistM',
  'peakDecelG',
  'peakLatG',
  'maxLatG',
  'yawDelayMs',
  'steadyUndersteerDeg',
]);

export const SWEEP_GRID_PRESETS: readonly SweepGridPreset[] = Object.freeze([
  { id: '16x16', nx: 16, ny: 16, label: '16 × 16 (256)' },
  { id: '24x24', nx: 24, ny: 24, label: '24 × 24 (576)' },
  { id: '32x32', nx: 32, ny: 32, label: '32 × 32 (1024)' },
]);

function makeAxis(
  key: NumericSetupKey,
  label: string,
  shortLabel: string,
  unit: string,
  step: number,
  precision: number,
  defaultSpan: number,
): SweepAxisCatalogEntry {
  const path = `setup.${key}` as NumericSetupPath;
  const [min, max] = SETUP_NUMERIC_RANGES[path];
  return Object.freeze({
    path,
    key,
    label,
    shortLabel,
    unit,
    min,
    max,
    step,
    precision,
    defaultSpan,
    readCurrent: (setup: SetupV3) => setup[key],
  });
}

/**
 * Complete 17-axis numeric SetupV3 catalog matching Contract v5.3 §10.1
 * (`SETUP_NUMERIC_RANGES` in `@fs01/protocol`).
 */
export const SWEEP_AXIS_CATALOG: readonly SweepAxisCatalogEntry[] = Object.freeze([
  makeAxis('fuelMass', '燃油质量 Fuel Mass', '燃油', 'kg', 1, 0, 60),
  makeAxis('frontWeightPct', '前轴荷比 Front Weight', '前轴荷', '%', 0.5, 1, 8),
  makeAxis('cgHeight', '质心高度 CG Height', 'CG高', 'm', 0.01, 2, 0.16),
  makeAxis('cgLateral', '质心横偏 CG Lateral', 'CG横偏', 'm', 0.01, 2, 0.12),
  makeAxis('wheelRateF', '前轮边刚度 Front Wheel Rate', '前刚度', 'N/mm', 5, 0, 120),
  makeAxis('wheelRateR', '后轮边刚度 Rear Wheel Rate', '后刚度', 'N/mm', 5, 0, 120),
  makeAxis('dampingF', '前阻尼比 Front Damping', '前阻尼', 'ζ', 0.05, 2, 0.6),
  makeAxis('dampingR', '后阻尼比 Rear Damping', '后阻尼', 'ζ', 0.05, 2, 0.6),
  makeAxis('arbFront', '前防倾杆 Front ARB', '前ARB', '%', 5, 0, 80),
  makeAxis('arbRear', '后防倾杆 Rear ARB', '后ARB', '%', 5, 0, 80),
  makeAxis('rideHeightF', '前车高 Front Ride Height', '前车高', 'mm', 1, 0, 20),
  makeAxis('rideHeightR', '后车高 Rear Ride Height', '后车高', 'mm', 1, 0, 24),
  makeAxis('bumpStopGapF', '前限位间隙 Front Bump Gap', '前间隙', 'mm', 1, 0, 20),
  makeAxis('bumpStopGapR', '后限位间隙 Rear Bump Gap', '后间隙', 'mm', 1, 0, 20),
  makeAxis('brakeBias', '刹车分配 Brake Bias', '刹车比', '%', 0.5, 1, 10),
  makeAxis('aeroLevel', '翼片等级 Aero Level', '气动等级', '%', 5, 0, 80),
  makeAxis('aeroBalance', '气动平衡 Aero Balance', '气动平衡', '%', 0.5, 1, 10),
]);

export const SWEEP_AXIS_BY_PATH: Readonly<Record<NumericSetupPath, SweepAxisCatalogEntry>> =
  Object.freeze(
    Object.fromEntries(SWEEP_AXIS_CATALOG.map((entry) => [entry.path, entry])) as Record<
      NumericSetupPath,
      SweepAxisCatalogEntry
    >,
  );

function roundToStep(value: number, step: number, precision: number): number {
  const snapped = Math.round(value / step) * step;
  return Number(snapped.toFixed(precision));
}

/**
 * Computes a legal, non-degenerate `[start, end]` sweep range centered around
 * the current setup value and strictly clamped to `SETUP_NUMERIC_RANGES[path]`.
 */
export function computeDefaultAxisRange(
  path: NumericSetupPath,
  setup: SetupV3,
): [number, number] {
  const meta = SWEEP_AXIS_BY_PATH[path];
  const current = meta.readCurrent(setup);
  const fullRange = meta.max - meta.min;
  const span = Math.min(meta.defaultSpan, fullRange);
  let start = current - span * 0.5;
  let end = current + span * 0.5;
  if (start < meta.min) {
    end = Math.min(meta.max, end + (meta.min - start));
    start = meta.min;
  }
  if (end > meta.max) {
    start = Math.max(meta.min, start - (end - meta.max));
    end = meta.max;
  }
  const s = Math.max(meta.min, Math.min(meta.max, roundToStep(start, meta.step, meta.precision)));
  const e = Math.max(meta.min, Math.min(meta.max, roundToStep(end, meta.step, meta.precision)));
  if (e <= s) {
    return [meta.min, meta.max];
  }
  return [s, e];
}

export function clampAxisRange(
  path: NumericSetupPath,
  rawStart: number,
  rawEnd: number,
): [number, number] {
  const meta = SWEEP_AXIS_BY_PATH[path];
  const s = Number.isFinite(rawStart) ? Math.max(meta.min, Math.min(meta.max, rawStart)) : meta.min;
  const e = Number.isFinite(rawEnd) ? Math.max(meta.min, Math.min(meta.max, rawEnd)) : meta.max;
  const lo = Math.min(s, e);
  const hi = Math.max(s, e);
  if (hi - lo < meta.step * 0.5) {
    const nextHi = Math.min(meta.max, lo + meta.step);
    const nextLo = nextHi > lo ? lo : Math.max(meta.min, hi - meta.step);
    return [
      Number(nextLo.toFixed(meta.precision)),
      Number(nextHi.toFixed(meta.precision)),
    ];
  }
  return [Number(lo.toFixed(meta.precision)), Number(hi.toFixed(meta.precision))];
}

function defaultExcitationParams(
  kind: ExcitationKind,
  duration: number,
  overrides: Partial<ExcitationParams> = {},
): ExcitationParams {
  let impulseKind: ExcitationParams['impulseKind'] = null;
  if (kind === 'impulseHeave') impulseKind = 'heave';
  else if (kind === 'impulseRoll') impulseKind = 'roll';
  else if (kind === 'impulsePitch') impulseKind = 'pitch';

  const sweepDuration = Math.max(0.2, Math.min(duration, overrides.sweepDuration ?? 2.0));

  return {
    amplitudeMm: 20,
    speedKph: 120,
    pulseLengthM: 2.2,
    side: 'left',
    freqHz: 6,
    cycles: 4,
    fStartHz: 1,
    fEndHz: 8,
    scale: 1.0,
    steerDeg: 0,
    throttlePeak: 0,
    brakePeak: 0,
    speedHold: false,
    ...overrides,
    impulseKind,
    sweepDuration,
  };
}

function makePresetInput(
  kind: ExcitationKind,
  duration: number,
  loopMode: 'continuous' | 'reset',
  params: Partial<ExcitationParams>,
): InputV3 {
  return {
    steerDeg: 0,
    steerHold: true,
    throttle: 0,
    brake: 0,
    excitationLoop: false,
    excitation: {
      kind,
      startTime: 0,
      duration,
      loop: false,
      loopMode,
      cycleCount: 1,
      params: defaultExcitationParams(kind, duration, params),
    },
  };
}

/**
 * Independent sweep maneuver presets (`startTime = 0, loop = false, excitationLoop = false`),
 * fully decoupled from the live car's active input per Contract v5.3 §10.1–§10.3.
 */
export const SWEEP_MANEUVER_PRESETS: readonly SweepManeuverPreset[] = Object.freeze([
  {
    id: 'kerbStrike',
    label: '单侧吃路肩 Kerb Strike',
    description: '1.2s 路肩冲击 + 0.6s 衰减尾段（CPLV / 最小间隙 / 触底敏感）',
    durationS: 1.8,
    buildInput: () =>
      makePresetInput('kerbStrike', 1.2, 'continuous', {
        amplitudeMm: 25,
        speedKph: 120,
        side: 'left',
        pulseLengthM: 2.2,
      }),
  },
  {
    id: 'benchmark6s',
    label: '6.0s 契约基准路肩 Benchmark 6s',
    description: '1.2s 路肩冲击 + 0.6s 尾段 + 4.2s 自由衰减（契约 v5.3 §10.2 3,000 步满载基准）',
    durationS: 6.0,
    buildInput: () =>
      makePresetInput('kerbStrike', 1.2, 'continuous', {
        amplitudeMm: 25,
        speedKph: 120,
        side: 'left',
        pulseLengthM: 2.2,
      }),
  },
  {
    id: 'impulseHeave',
    label: '垂向脉冲 Heave Impulse',
    description: '0.12s 垂向脉冲 + 1.48s 自由衰减（刚度/阻尼/车高敏感）',
    durationS: 1.6,
    buildInput: () =>
      makePresetInput('impulseHeave', 0.12, 'continuous', {
        scale: 1.0,
      }),
  },
  {
    id: 'heavyBrake',
    label: '高速重刹 Heavy Brake',
    description: '2.0s 重刹 + 0.4s 尾段（制动距离 / 峰值减速度 / 前触底）',
    durationS: 2.4,
    requiresForwardSpeed: true,
    buildInput: () =>
      makePresetInput('heavyBrake', 2.0, 'reset', {
        brakePeak: 0.345,
        speedKph: 200,
      }),
  },
  {
    id: 'aeroHeavyBrake',
    label: '300→80 气动重刹 Aero Brake',
    description: '2.0s 300 km/h 气动重刹 + 0.4s 尾段（车高 / 下压力卸载敏感）',
    durationS: 2.4,
    requiresForwardSpeed: true,
    buildInput: () =>
      makePresetInput('aeroHeavyBrake', 2.0, 'reset', {
        brakePeak: 0.385,
        speedKph: 300,
      }),
  },
  {
    id: 'stepSteer',
    label: '阶跃转向 Step Steer',
    description: '2.0s 阶跃转向 + 0.4s 尾段（峰值侧向 G / 横摆延迟 / 稳态不足转向）',
    durationS: 2.4,
    requiresForwardSpeed: true,
    buildInput: () =>
      makePresetInput('stepSteer', 2.0, 'reset', {
        steerDeg: 2.2,
        speedKph: 140,
        speedHold: true,
      }),
  },
  {
    id: 'launch',
    label: '起步加速 Launch',
    description: '2.0s 起步加速 + 0.4s 尾段（抬头 / 后轴压缩 / 离地敏感）',
    durationS: 2.4,
    buildInput: () =>
      makePresetInput('launch', 2.0, 'reset', {
        throttlePeak: 0.64,
        speedKph: 0,
      }),
  },
  {
    id: 'steady',
    label: '稳态保持 Steady Hold',
    description: '1.0s 无额外激励稳态评估（最大侧向 G / 稳态配平 / 最小车高）',
    durationS: 1.0,
    buildInput: () => ({
      steerDeg: 0,
      steerHold: true,
      throttle: 0,
      brake: 0,
      excitationLoop: false,
      excitation: null,
    }),
  },
]);

export const SWEEP_MANEUVER_BY_ID: Readonly<Record<SweepManeuverPresetId, SweepManeuverPreset>> =
  Object.freeze(
    Object.fromEntries(SWEEP_MANEUVER_PRESETS.map((p) => [p.id, p])) as Record<
      SweepManeuverPresetId,
      SweepManeuverPreset
    >,
  );
