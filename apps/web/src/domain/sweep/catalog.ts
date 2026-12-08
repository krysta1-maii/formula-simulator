import {
  type BoundaryConditionV1,
  type CurveKeyframeV1,
  type CurveSegmentV1,
  type ExcitationFunctionsV1,
  type NumericSetupPath,
  type PiecewiseCurveV1,
  type SetupV1,
  type SweepMetric,
} from '@fs01/protocol';
import { SETUP_NUMERIC_RANGES, type SetupNumericKey } from '../machines/envelope';
import type { CarpetCellMetrics, CarpetMetricDef, CarpetMetricId } from '../ports/viewport';

export type { SetupNumericKey as NumericSetupKey };

export interface SweepAxisCatalogEntry {
  readonly path: NumericSetupPath;
  readonly key: SetupNumericKey;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly precision: number;
  readonly defaultSpan: number;
  readonly readCurrent: (setup: SetupV1) => number;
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
  | 'modalHammer'
  | 'heavyBrake'
  | 'aeroHeavyBrake'
  | 'stepSteer'
  | 'launch'
  | 'steady';

export interface SweepManeuverScenario {
  readonly boundaryOverride?: Partial<BoundaryConditionV1>;
  readonly excitation: ExcitationFunctionsV1 | null;
}

export interface SweepManeuverPreset {
  readonly id: SweepManeuverPresetId;
  readonly label: string;
  readonly description: string;
  readonly requiresForwardSpeed?: boolean;
  readonly buildScenario: () => SweepManeuverScenario;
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
  'settlingTimeS',
] as const);

function makeMetricDef(spec: {
  id: CarpetMetricId;
  label: string;
  shortLabel: string;
  unit: string;
  precision: number;
  lowerIsBetter: boolean | null;
}): CarpetMetricDef {
  const key = spec.id;
  return Object.freeze({
    ...spec,
    extract: (metrics: CarpetCellMetrics): number => {
      const v = metrics[key];
      return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
    },
  });
}

export const SWEEP_METRIC_CATALOG: Readonly<Record<CarpetMetricId, CarpetMetricDef>> =
  Object.freeze({
    cplvN: makeMetricDef({
      id: 'cplvN',
      label: 'CPLV 轮载波动',
      shortLabel: 'CPLV',
      unit: 'N',
      precision: 1,
      lowerIsBetter: true,
    }),
    minGapMm: makeMetricDef({
      id: 'minGapMm',
      label: '最小行程余量',
      shortLabel: 'Min Gap',
      unit: 'mm',
      precision: 1,
      lowerIsBetter: false,
    }),
    minRideHeightMm: makeMetricDef({
      id: 'minRideHeightMm',
      label: '最低离地间隙',
      shortLabel: 'Min RH',
      unit: 'mm',
      precision: 1,
      lowerIsBetter: false,
    }),
    bottomMs: makeMetricDef({
      id: 'bottomMs',
      label: '触底时长',
      shortLabel: 'Bottom',
      unit: 'ms',
      precision: 0,
      lowerIsBetter: true,
    }),
    liftMs: makeMetricDef({
      id: 'liftMs',
      label: '悬空卸载时长',
      shortLabel: 'Lift',
      unit: 'ms',
      precision: 0,
      lowerIsBetter: true,
    }),
    brakeDistM: makeMetricDef({
      id: 'brakeDistM',
      label: '制动距离',
      shortLabel: 'Brake Dist',
      unit: 'm',
      precision: 2,
      lowerIsBetter: true,
    }),
    peakDecelG: makeMetricDef({
      id: 'peakDecelG',
      label: '峰值减速度',
      shortLabel: 'Peak Decel',
      unit: 'G',
      precision: 2,
      lowerIsBetter: false,
    }),
    peakLatG: makeMetricDef({
      id: 'peakLatG',
      label: '峰值侧向 G',
      shortLabel: 'Peak Lat G',
      unit: 'G',
      precision: 2,
      lowerIsBetter: false,
    }),
    maxLatG: makeMetricDef({
      id: 'maxLatG',
      label: '稳态极限侧向 G',
      shortLabel: 'Max Lat G',
      unit: 'G',
      precision: 2,
      lowerIsBetter: false,
    }),
    yawDelayMs: makeMetricDef({
      id: 'yawDelayMs',
      label: '横摆响应延迟',
      shortLabel: 'Yaw Delay',
      unit: 'ms',
      precision: 1,
      lowerIsBetter: true,
    }),
    steadyUndersteerDeg: makeMetricDef({
      id: 'steadyUndersteerDeg',
      label: '稳态不足转向 Δα',
      shortLabel: 'Understeer',
      unit: '°',
      precision: 2,
      lowerIsBetter: null,
    }),
    settlingTimeS: makeMetricDef({
      id: 'settlingTimeS',
      label: '稳态收敛耗时',
      shortLabel: 'Settle',
      unit: 's',
      precision: 2,
      lowerIsBetter: true,
    }),
  });

export const SWEEP_GRID_PRESETS: readonly SweepGridPreset[] = Object.freeze([
  { id: '16x16', nx: 16, ny: 16, label: '16 × 16 (256)' },
  { id: '24x24', nx: 24, ny: 24, label: '24 × 24 (576)' },
  { id: '32x32', nx: 32, ny: 32, label: '32 × 32 (1024)' },
]);

function makeAxis(
  key: SetupNumericKey,
  label: string,
  shortLabel: string,
  unit: string,
  step: number,
  precision: number,
  defaultSpan: number,
): SweepAxisCatalogEntry {
  const path = `setup.${key}` as NumericSetupPath;
  const [min, max] = SETUP_NUMERIC_RANGES[key];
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
    readCurrent: (setup: SetupV1) => setup[key],
  });
}

export const SWEEP_AXIS_CATALOG: readonly SweepAxisCatalogEntry[] = Object.freeze([
  makeAxis('fuelMass', '燃油质量 Fuel Mass', '燃油', 'kg', 1, 0, 60),
  makeAxis('frontWeightPct', '前轴荷比 Front Weight', '前轴荷', '%', 0.5, 1, 8),
  makeAxis('cgHeight', '质心高度 CG Height', 'CG高', 'm', 0.01, 2, 0.16),
  makeAxis('cgLateral', '质心横偏 CG Lateral', 'CG横偏', 'm', 0.01, 2, 0.12),
  makeAxis('torsionRateF', '前扭杆刚度 Front Torsion Rate', '前扭杆', 'N·m/rad', 25, 0, 1200),
  makeAxis('torsionRateR', '后扭杆刚度 Rear Torsion Rate', '后扭杆', 'N·m/rad', 25, 0, 1200),
  makeAxis('damperRateF', '前减振阻尼 Front Damper Rate', '前减振', 'N·s/m', 100, 0, 3000),
  makeAxis('damperRateR', '后减振阻尼 Rear Damper Rate', '后减振', 'N·s/m', 500, 0, 18000),
  makeAxis('arbRateF', '前防倾杆刚度 Front ARB Rate', '前ARB', 'N·m/rad', 20, 0, 500),
  makeAxis('arbRateR', '后防倾杆刚度 Rear ARB Rate', '后ARB', 'N·m/rad', 20, 0, 600),
  makeAxis('bumpStopGapF', '前限位间隙 Front Bump Gap', '前间隙', 'mm', 1, 0, 20),
  makeAxis('bumpStopGapR', '后限位间隙 Rear Bump Gap', '后间隙', 'mm', 1, 0, 20),
  makeAxis('rodLengthDeltaMmF', '前推杆螺套微调 Front Rod ΔL', '前螺套', 'mm', 0.5, 1, 10),
  makeAxis('rodLengthDeltaMmR', '后拉杆螺套微调 Rear Rod ΔL', '后螺套', 'mm', 0.5, 1, 10),
  makeAxis('tieRodDeltaMmF', '前转向拉杆微调 Front Tie ΔL', '前束调', 'mm', 0.5, 1, 6),
  makeAxis('tieRodDeltaMmR', '后束角拉杆微调 Rear Tie ΔL', '后束调', 'mm', 0.5, 1, 6),
  makeAxis('camberShimDegF', '前外倾垫片 Front Camber Shim', '前外倾', '°', 0.25, 2, 3),
  makeAxis('camberShimDegR', '后外倾垫片 Rear Camber Shim', '后外倾', '°', 0.25, 2, 2.5),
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

export function computeDefaultAxisRange(
  path: NumericSetupPath,
  setup: SetupV1,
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

function makeCurve(
  keyframes: CurveKeyframeV1[],
  segments: CurveSegmentV1[],
  clampOutside = true,
): PiecewiseCurveV1 {
  return { keyframes, segments, clampOutside };
}

function makeBumpRoad(
  domain: 'time_t' | 'distance_x',
  span: number,
  startX: number,
  endX: number,
  amplitudeMm: number,
  side: 'left' | 'all',
): ExcitationFunctionsV1 {
  const curve = makeCurve(
    [
      { x: 0, y: 0 },
      { x: startX, y: 0 },
      { x: endX, y: 0 },
      { x: span, y: 0 },
    ],
    [
      { kind: 'linear' },
      { kind: 'bump', amplitude: amplitudeMm },
      { kind: 'linear' },
    ],
  );
  const clone = (): PiecewiseCurveV1 => ({
    keyframes: curve.keyframes.map((k) => ({ ...k })),
    segments: curve.segments.map((s) => ({ ...s })),
    clampOutside: true,
  });
  return {
    domain,
    span,
    road: {
      dispatchMode: side,
      corners:
        side === 'left'
          ? [clone(), null, clone(), null]
          : [clone(), clone(), clone(), clone()],
    },
    grip: null,
    aero: null,
    driver: null,
  };
}

const RAW_SWEEP_MANEUVER_PRESETS: SweepManeuverPreset[] = [
  {
    id: 'kerbStrike',
    label: '单侧吃路肩 Kerb Strike',
    description: '1.2s 左侧 25mm 路肩冲击（内生收敛尾段，CPLV / 最小间隙 / 触底敏感）',
    buildScenario: () => ({
      excitation: makeBumpRoad('time_t', 1.2, 0.15, 0.45, 25, 'left'),
    }),
  },
  {
    id: 'benchmark6s',
    label: '6.0s 契约基准路肩 Benchmark 6s',
    description: '6.0s 路肩冲击与长尾评估（CPLV / 收敛耗时 / 触底对比基准）',
    buildScenario: () => ({
      excitation: makeBumpRoad('time_t', 3.0, 0.2, 0.65, 25, 'left'),
    }),
  },
  {
    id: 'modalHammer',
    label: '垂向锤击脉冲 Modal Hammer',
    description: '四轮同相 22mm 短脉冲激励（刚度 / 阻尼 / 稳态收敛耗时敏感）',
    buildScenario: () => ({
      excitation: makeBumpRoad('time_t', 1.5, 0.15, 0.3, 22, 'all'),
    }),
  },
  {
    id: 'heavyBrake',
    label: '高速重刹 Heavy Brake',
    description: '200 km/h 重刹减速（制动距离 / 峰值减速度 / 前触底）',
    requiresForwardSpeed: true,
    buildScenario: () => ({
      boundaryOverride: { speedKph: 200, targetLatG: 0, speedHold: false },
      excitation: {
        domain: 'time_t',
        span: 2.0,
        road: null,
        grip: null,
        aero: null,
        driver: {
          steerDeg: null,
          throttle: null,
          brake: makeCurve(
            [
              { x: 0, y: 0 },
              { x: 0.15, y: 0.345 },
              { x: 1.85, y: 0.345 },
              { x: 2.0, y: 0 },
            ],
            [{ kind: 'smooth' }, { kind: 'linear' }, { kind: 'smooth' }],
          ),
        },
      },
    }),
  },
  {
    id: 'aeroHeavyBrake',
    label: '300→80 气动重刹 Aero Brake',
    description: '300 km/h 高速气动重刹（车高 / 下压力卸载敏感）',
    requiresForwardSpeed: true,
    buildScenario: () => ({
      boundaryOverride: { speedKph: 300, targetLatG: 0, speedHold: false },
      excitation: {
        domain: 'time_t',
        span: 2.0,
        road: null,
        grip: null,
        aero: null,
        driver: {
          steerDeg: null,
          throttle: null,
          brake: makeCurve(
            [
              { x: 0, y: 0 },
              { x: 0.15, y: 0.385 },
              { x: 1.85, y: 0.385 },
              { x: 2.0, y: 0 },
            ],
            [{ kind: 'smooth' }, { kind: 'linear' }, { kind: 'smooth' }],
          ),
        },
      },
    }),
  },
  {
    id: 'stepSteer',
    label: '阶跃转向 Step Steer',
    description: '140 km/h 定速阶跃转向（峰值侧向 G / 横摆延迟 / 稳态不足转向）',
    requiresForwardSpeed: true,
    buildScenario: () => ({
      boundaryOverride: { speedKph: 140, targetLatG: 0, speedHold: true },
      excitation: {
        domain: 'time_t',
        span: 2.0,
        road: null,
        grip: null,
        aero: null,
        driver: {
          steerDeg: makeCurve(
            [
              { x: 0, y: 0 },
              { x: 0.2, y: 0 },
              { x: 0.35, y: 2.2 },
              { x: 2.0, y: 2.2 },
            ],
            [{ kind: 'linear' }, { kind: 'smooth' }, { kind: 'linear' }],
          ),
          throttle: null,
          brake: null,
        },
      },
    }),
  },
  {
    id: 'launch',
    label: '起步加速 Launch',
    description: '原地起步全油门加速（抬头 / 后轴压缩 / 离地敏感）',
    buildScenario: () => ({
      boundaryOverride: { speedKph: 0, targetLatG: 0, speedHold: false },
      excitation: {
        domain: 'time_t',
        span: 2.0,
        road: null,
        grip: null,
        aero: null,
        driver: {
          steerDeg: null,
          throttle: makeCurve(
            [
              { x: 0, y: 0 },
              { x: 0.2, y: 0.64 },
              { x: 1.85, y: 0.64 },
              { x: 2.0, y: 0 },
            ],
            [{ kind: 'smooth' }, { kind: 'linear' }, { kind: 'smooth' }],
          ),
          brake: null,
        },
      },
    }),
  },
  {
    id: 'steady',
    label: '稳态保持 Steady Hold',
    description: '无额外激励稳态评估（最大侧向 G / 稳态配平 / 最小车高）',
    buildScenario: () => ({
      excitation: null,
    }),
  },
];

export const SWEEP_MANEUVER_PRESETS: readonly SweepManeuverPreset[] = Object.freeze(
  RAW_SWEEP_MANEUVER_PRESETS,
);

export const SWEEP_MANEUVER_BY_ID: Readonly<Record<SweepManeuverPresetId, SweepManeuverPreset>> =
  Object.freeze(
    Object.fromEntries(SWEEP_MANEUVER_PRESETS.map((p) => [p.id, p])) as Record<
      SweepManeuverPresetId,
      SweepManeuverPreset
    >,
  );
