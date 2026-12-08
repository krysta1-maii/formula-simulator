import {
  NUMERIC_SETUP_PATHS,
  isNumericSetupPath,
  type NumericSetupPath,
  type SweepMetric,
  type SweepResult,
} from '@fs01/protocol';
import {
  GpuTimerTracker,
  TimingWindow,
  compileWebGL2Program,
  nowMs,
  type OscilloscopePerfStats,
  type RendererBackend,
} from './perf';
import { computeAxisTicks, type AxisTick } from './waveform';

export type CarpetMetricId = SweepMetric;
export type CarpetColormapId = 'viridis' | 'turbo';
export type CarpetCellStatus =
  | 'pending'
  | 'ok'
  | 'trim'
  | 'numerics'
  | 'cancelled'
  | 'invalid'
  | 'internal';

export type CarpetCellMetrics = Partial<Record<CarpetMetricId, number>>;

export interface CarpetMetricDef {
  readonly id: CarpetMetricId;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly precision: number;
  readonly lowerIsBetter: boolean | null;
  readonly extract: (metrics: CarpetCellMetrics) => number;
}

export const CARPET_METRIC_IDS: readonly CarpetMetricId[] = Object.freeze([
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

export const CARPET_METRIC_CATALOG: Readonly<Record<CarpetMetricId, CarpetMetricDef>> = Object.freeze({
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
    label: '收敛时间',
    shortLabel: 'Settling',
    unit: 's',
    precision: 2,
    lowerIsBetter: true,
  }),
});

export interface CarpetSweepAxisDef {
  readonly path: NumericSetupPath;
  readonly label: string;
  readonly labelEn: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly precision: number;
}

export const CARPET_SWEEP_AXIS_PATHS: readonly NumericSetupPath[] = NUMERIC_SETUP_PATHS;

export const CARPET_SWEEP_AXIS_CATALOG: Readonly<Record<NumericSetupPath, CarpetSweepAxisDef>> = Object.freeze({
  'setup.fuelMass': Object.freeze({
    path: 'setup.fuelMass',
    label: '燃油质量',
    labelEn: 'Fuel Mass',
    shortLabel: '燃油',
    unit: 'kg',
    precision: 0,
  }),
  'setup.frontWeightPct': Object.freeze({
    path: 'setup.frontWeightPct',
    label: '前轴荷比',
    labelEn: 'Front Weight',
    shortLabel: '前轴荷',
    unit: '%',
    precision: 1,
  }),
  'setup.cgHeight': Object.freeze({
    path: 'setup.cgHeight',
    label: '质心高度',
    labelEn: 'CG Height',
    shortLabel: 'CG高',
    unit: 'm',
    precision: 2,
  }),
  'setup.cgLateral': Object.freeze({
    path: 'setup.cgLateral',
    label: '质心横偏',
    labelEn: 'CG Lateral',
    shortLabel: 'CG横偏',
    unit: 'm',
    precision: 2,
  }),
  'setup.torsionRateF': Object.freeze({
    path: 'setup.torsionRateF',
    label: '前扭杆刚度',
    labelEn: 'Front Torsion Rate',
    shortLabel: '前扭杆',
    unit: 'N·m/rad',
    precision: 0,
  }),
  'setup.torsionRateR': Object.freeze({
    path: 'setup.torsionRateR',
    label: '后扭杆刚度',
    labelEn: 'Rear Torsion Rate',
    shortLabel: '后扭杆',
    unit: 'N·m/rad',
    precision: 0,
  }),
  'setup.damperRateF': Object.freeze({
    path: 'setup.damperRateF',
    label: '前减振阻尼',
    labelEn: 'Front Damper Rate',
    shortLabel: '前减振',
    unit: 'N·s/m',
    precision: 0,
  }),
  'setup.damperRateR': Object.freeze({
    path: 'setup.damperRateR',
    label: '后减振阻尼',
    labelEn: 'Rear Damper Rate',
    shortLabel: '后减振',
    unit: 'N·s/m',
    precision: 0,
  }),
  'setup.arbRateF': Object.freeze({
    path: 'setup.arbRateF',
    label: '前防倾杆刚度',
    labelEn: 'Front ARB Rate',
    shortLabel: '前ARB',
    unit: 'N·m/rad',
    precision: 0,
  }),
  'setup.arbRateR': Object.freeze({
    path: 'setup.arbRateR',
    label: '后防倾杆刚度',
    labelEn: 'Rear ARB Rate',
    shortLabel: '后ARB',
    unit: 'N·m/rad',
    precision: 0,
  }),
  'setup.bumpStopGapF': Object.freeze({
    path: 'setup.bumpStopGapF',
    label: '前限位间隙',
    labelEn: 'Front Bump Gap',
    shortLabel: '前间隙',
    unit: 'mm',
    precision: 1,
  }),
  'setup.bumpStopGapR': Object.freeze({
    path: 'setup.bumpStopGapR',
    label: '后限位间隙',
    labelEn: 'Rear Bump Gap',
    shortLabel: '后间隙',
    unit: 'mm',
    precision: 1,
  }),
  'setup.rodLengthDeltaMmF': Object.freeze({
    path: 'setup.rodLengthDeltaMmF',
    label: '前推拉杆螺套微调',
    labelEn: 'Front Rod Delta',
    shortLabel: '前推杆Δ',
    unit: 'mm',
    precision: 2,
  }),
  'setup.rodLengthDeltaMmR': Object.freeze({
    path: 'setup.rodLengthDeltaMmR',
    label: '后推拉杆螺套微调',
    labelEn: 'Rear Rod Delta',
    shortLabel: '后拉杆Δ',
    unit: 'mm',
    precision: 2,
  }),
  'setup.tieRodDeltaMmF': Object.freeze({
    path: 'setup.tieRodDeltaMmF',
    label: '前横拉杆微调',
    labelEn: 'Front Tie-Rod Delta',
    shortLabel: '前束Δ',
    unit: 'mm',
    precision: 2,
  }),
  'setup.tieRodDeltaMmR': Object.freeze({
    path: 'setup.tieRodDeltaMmR',
    label: '后横拉杆微调',
    labelEn: 'Rear Tie-Rod Delta',
    shortLabel: '后束Δ',
    unit: 'mm',
    precision: 2,
  }),
  'setup.camberShimDegF': Object.freeze({
    path: 'setup.camberShimDegF',
    label: '前外倾垫片微调',
    labelEn: 'Front Camber Shim',
    shortLabel: '前外倾Δ',
    unit: '°',
    precision: 2,
  }),
  'setup.camberShimDegR': Object.freeze({
    path: 'setup.camberShimDegR',
    label: '后外倾垫片微调',
    labelEn: 'Rear Camber Shim',
    shortLabel: '后外倾Δ',
    unit: '°',
    precision: 2,
  }),
  'setup.brakeBias': Object.freeze({
    path: 'setup.brakeBias',
    label: '刹车分配',
    labelEn: 'Brake Bias',
    shortLabel: '刹车比',
    unit: '%',
    precision: 1,
  }),
  'setup.aeroLevel': Object.freeze({
    path: 'setup.aeroLevel',
    label: '翼片等级',
    labelEn: 'Aero Level',
    shortLabel: '气动等级',
    unit: '%',
    precision: 0,
  }),
  'setup.aeroBalance': Object.freeze({
    path: 'setup.aeroBalance',
    label: '气动平衡',
    labelEn: 'Aero Balance',
    shortLabel: '气动平衡',
    unit: '%',
    precision: 1,
  }),
});

export const CARPET_SWEEP_AXES: readonly CarpetSweepAxisDef[] = Object.freeze(
  NUMERIC_SETUP_PATHS.map((path) => CARPET_SWEEP_AXIS_CATALOG[path]),
);

export function getCarpetSweepAxisDef(path: string): CarpetSweepAxisDef | null {
  return isNumericSetupPath(path) ? CARPET_SWEEP_AXIS_CATALOG[path] : null;
}

export function resolveCarpetAxisDescriptor(axis: CarpetAxisDescriptor): {
  readonly path: NumericSetupPath | string;
  readonly label: string;
  readonly unit: string;
  readonly shortLabel: string;
  readonly precision: number;
} {
  const def = getCarpetSweepAxisDef(axis.path);
  const label = axis.label !== undefined && axis.label.trim().length > 0
    ? axis.label
    : (def?.label ?? axis.path);
  const unit = axis.unit !== undefined && axis.unit.trim().length > 0
    ? axis.unit
    : (def?.unit ?? '');
  return {
    path: axis.path,
    label,
    unit,
    shortLabel: def?.shortLabel ?? label,
    precision: def?.precision ?? 2,
  };
}

export function formatCarpetAxisValue(
  path: NumericSetupPath | string,
  value: number,
  options?: { readonly includeUnit?: boolean },
): string {
  if (!Number.isFinite(value)) return '—';
  const def = getCarpetSweepAxisDef(path);
  const precision = def?.precision ?? 2;
  const formatted = value.toFixed(precision);
  if (options?.includeUnit === false || !def || def.unit.length === 0) {
    return formatted;
  }
  return `${formatted} ${def.unit}`;
}

export function formatCarpetAxisLabel(axis: CarpetAxisDescriptor): string {
  const resolved = resolveCarpetAxisDescriptor(axis);
  return resolved.unit ? `${resolved.label} (${resolved.unit})` : resolved.label;
}

export function getCarpetMetricDef(metricId: CarpetMetricId): CarpetMetricDef {
  return CARPET_METRIC_CATALOG[metricId];
}

export function sweepStatusCodeToCarpetStatus(code: number): CarpetCellStatus {
  switch (Math.trunc(code)) {
    case 0:
      return 'ok';
    case 1:
      return 'trim';
    case 2:
      return 'numerics';
    case 3:
      return 'cancelled';
    case 4:
      return 'invalid';
    case 5:
      return 'internal';
    default:
      return 'pending';
  }
}

export function carpetStatusToCode(status: CarpetCellStatus | number): number {
  if (typeof status === 'number') {
    return Number.isFinite(status) ? Math.trunc(status) : -1;
  }
  switch (status) {
    case 'ok':
      return 0;
    case 'trim':
      return 1;
    case 'numerics':
      return 2;
    case 'cancelled':
      return 3;
    case 'invalid':
      return 4;
    case 'internal':
      return 5;
    default:
      return -1;
  }
}

export interface CarpetPlotPadding {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface CarpetPlotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CarpetAxisDescriptor {
  readonly path: NumericSetupPath | string;
  readonly label?: string;
  readonly unit?: string;
}

export interface CarpetGridConfig {
  readonly xAxis: CarpetAxisDescriptor;
  readonly yAxis: CarpetAxisDescriptor;
  readonly xValues: readonly number[];
  readonly yValues: readonly number[];
  readonly metricId: CarpetMetricId;
  readonly metricOrder?: readonly CarpetMetricId[];
}

export interface CarpetCellInput {
  readonly ix: number;
  readonly iy: number;
  readonly metrics: CarpetCellMetrics | readonly number[];
  readonly status?: CarpetCellStatus | number;
}

export interface CarpetCellHover {
  readonly ix: number;
  readonly iy: number;
  readonly cellIndex: number;
  readonly xValue: number;
  readonly yValue: number;
  readonly metricId: CarpetMetricId;
  readonly metricValue: number;
  readonly metrics: Readonly<CarpetCellMetrics>;
  readonly status: CarpetCellStatus;
  readonly statusCode: number;
  readonly screenX: number;
  readonly screenY: number;
}

export interface CarpetViewportSnapshot {
  readonly nx: number;
  readonly ny: number;
  readonly xAxis: CarpetAxisDescriptor;
  readonly yAxis: CarpetAxisDescriptor;
  readonly metricId: CarpetMetricId;
  readonly metricDef: CarpetMetricDef;
  readonly colormap: CarpetColormapId;
  readonly plotRect: CarpetPlotRect;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  readonly xTicks: readonly AxisTick[];
  readonly yTicks: readonly AxisTick[];
  readonly valueMin: number;
  readonly valueMax: number;
  readonly contourLevels: readonly number[];
  readonly colorbarTicks: readonly AxisTick[];
  readonly colorbarCssGradient: string;
  readonly completedCount: number;
  readonly validCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
}

export interface CarpetPlotOptions {
  readonly padding?: Partial<CarpetPlotPadding>;
  readonly colormap?: CarpetColormapId;
  readonly contourCount?: number;
  readonly showContours?: boolean;
  readonly backgroundColor?: readonly [number, number, number, number];
  readonly onHoverChange?: (hover: CarpetCellHover | null) => void;
  readonly onCellClick?: (cell: CarpetCellHover) => void;
  readonly onViewportChange?: (viewport: CarpetViewportSnapshot) => void;
}

export interface ContourSegment {
  readonly level: number;
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

const DEFAULT_PADDING: CarpetPlotPadding = Object.freeze({
  left: 52,
  right: 16,
  top: 24,
  bottom: 34,
});

const DEFAULT_BG: readonly [number, number, number, number] = Object.freeze([
  7 / 255,
  12 / 255,
  18 / 255,
  1,
]);

const MAX_GRID_DIM = 64;
const INITIAL_CONTOUR_SEGMENTS = 16384;
const MAX_CONTOUR_SEGMENTS_CAP = 131072;
const MAX_OVERLAY_VERTS = 256;

const METRIC_INDEX_BY_ID: Readonly<Record<CarpetMetricId, number>> = Object.freeze({
  cplvN: 0,
  minGapMm: 1,
  minRideHeightMm: 2,
  bottomMs: 3,
  liftMs: 4,
  brakeDistM: 5,
  peakDecelG: 6,
  peakLatG: 7,
  maxLatG: 8,
  yawDelayMs: 9,
  steadyUndersteerDeg: 10,
  settlingTimeS: 11,
});

const NUM_METRICS = CARPET_METRIC_IDS.length;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const VIRIDIS_STOPS: readonly (readonly [number, number, number])[] = Object.freeze([
  [0.2670, 0.0049, 0.3294],
  [0.2826, 0.1409, 0.4575],
  [0.2539, 0.2653, 0.5299],
  [0.2068, 0.3718, 0.5531],
  [0.1636, 0.4711, 0.5581],
  [0.1276, 0.5669, 0.5506],
  [0.1347, 0.6586, 0.5176],
  [0.2669, 0.7488, 0.4406],
  [0.4775, 0.8214, 0.3182],
  [0.7414, 0.8734, 0.1496],
  [0.9932, 0.9062, 0.1439],
]);

const TURBO_STOPS: readonly (readonly [number, number, number])[] = Object.freeze([
  [0.1899, 0.0718, 0.2322],
  [0.2763, 0.2414, 0.6250],
  [0.2450, 0.4836, 0.9225],
  [0.1190, 0.7082, 0.8920],
  [0.1806, 0.8588, 0.6400],
  [0.4910, 0.9495, 0.3400],
  [0.8065, 0.9160, 0.1970],
  [0.9850, 0.7310, 0.2140],
  [0.9670, 0.4400, 0.1150],
  [0.8180, 0.1850, 0.0250],
  [0.4796, 0.0158, 0.0106],
]);

function buildColormapLut(stops: readonly (readonly [number, number, number])[]): Uint8Array {
  const lut = new Uint8Array(256 * 4);
  const segCount = stops.length - 1;
  for (let i = 0; i < 256; i += 1) {
    const t = i / 255;
    const pos = t * segCount;
    const idx = Math.min(segCount - 1, Math.floor(pos));
    const frac = pos - idx;
    const c0 = stops[idx]!;
    const c1 = stops[idx + 1]!;
    lut[i * 4] = Math.round((c0[0] + (c1[0] - c0[0]) * frac) * 255);
    lut[i * 4 + 1] = Math.round((c0[1] + (c1[1] - c0[1]) * frac) * 255);
    lut[i * 4 + 2] = Math.round((c0[2] + (c1[2] - c0[2]) * frac) * 255);
    lut[i * 4 + 3] = 255;
  }
  return lut;
}

const COLORMAP_LUTS: Readonly<Record<CarpetColormapId, Uint8Array>> = Object.freeze({
  viridis: buildColormapLut(VIRIDIS_STOPS),
  turbo: buildColormapLut(TURBO_STOPS),
});

function computeColormapCssGradient(colormap: CarpetColormapId, direction = 'to top'): string {
  const lut = COLORMAP_LUTS[colormap];
  const stops: string[] = [];
  for (let i = 0; i <= 10; i += 1) {
    const idx = Math.round((i / 10) * 255) * 4;
    const r = lut[idx]!;
    const g = lut[idx + 1]!;
    const b = lut[idx + 2]!;
    stops.push(`rgb(${r}, ${g}, ${b}) ${i * 10}%`);
  }
  return `linear-gradient(${direction}, ${stops.join(', ')})`;
}

const CACHED_CSS_GRADIENTS_VERTICAL: Readonly<Record<CarpetColormapId, string>> = Object.freeze({
  viridis: computeColormapCssGradient('viridis', 'to top'),
  turbo: computeColormapCssGradient('turbo', 'to top'),
});

const CACHED_CSS_GRADIENTS_HORIZONTAL: Readonly<Record<CarpetColormapId, string>> = Object.freeze({
  viridis: computeColormapCssGradient('viridis', 'to right'),
  turbo: computeColormapCssGradient('turbo', 'to right'),
});

export function buildColormapCssGradient(colormap: CarpetColormapId, direction = 'to top'): string {
  if (direction === 'to top') {
    return CACHED_CSS_GRADIENTS_VERTICAL[colormap];
  }
  if (direction === 'to right') {
    return CACHED_CSS_GRADIENTS_HORIZONTAL[colormap];
  }
  return computeColormapCssGradient(colormap, direction);
}

export function computeGridCenterAxisTicks(
  min: number,
  max: number,
  cellCount: number,
  divisions = 4,
): AxisTick[] {
  const divs = Math.max(1, Math.trunc(divisions));
  const n = Math.max(2, Math.trunc(cellCount));
  const ticks: AxisTick[] = [];
  const span = max - min;
  for (let i = 0; i <= divs; i += 1) {
    const t = i / divs;
    const value = min + span * t;
    const normPos = (0.5 + t * (n - 1)) / n;
    ticks.push({ value, normPos });
  }
  return ticks;
}

export function computeContourLevels(minVal: number, maxVal: number, targetCount = 8): number[] {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) return [];
  const span = maxVal - minVal;
  if (span <= 1e-9) return [];
  const count = clamp(Math.round(targetCount), 2, 16);
  const levels: number[] = [];
  for (let i = 1; i <= count; i += 1) {
    levels.push(minVal + (span * i) / (count + 1));
  }
  return levels;
}

const MS_EDGE_TABLE: readonly (readonly number[])[] = Object.freeze([
  [],
  [3, 0],
  [0, 1],
  [3, 1],
  [1, 2],
  [3, 0, 1, 2],
  [0, 2],
  [3, 2],
  [2, 3],
  [0, 2],
  [0, 1, 2, 3],
  [1, 2],
  [3, 1],
  [0, 1],
  [3, 0],
  [],
]);

function edgeInterp(a: number, b: number, level: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(level)) return 0.5;
  const denom = b - a;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return 0.5;
  return clamp((level - a) / denom, 0, 1);
}

export function extractMarchingSquaresContours(
  values: ArrayLike<number>,
  validMask: ArrayLike<number>,
  nx: number,
  ny: number,
  levels: readonly number[],
): ContourSegment[] {
  const segments: ContourSegment[] = [];
  if (nx < 2 || ny < 2 || levels.length === 0) return segments;

  const invNx = 1 / nx;
  const invNy = 1 / ny;

  for (let ix = 0; ix < nx - 1; ix += 1) {
    const col0 = ix * ny;
    const col1 = (ix + 1) * ny;
    const uLeft = (ix + 0.5) * invNx;
    const uRight = (ix + 1.5) * invNx;

    for (let iy = 0; iy < ny - 1; iy += 1) {
      const i00 = col0 + iy;
      const i10 = col1 + iy;
      const i11 = col1 + iy + 1;
      const i01 = col0 + iy + 1;

      if (!validMask[i00] || !validMask[i10] || !validMask[i11] || !validMask[i01]) {
        continue;
      }

      const v00 = values[i00]!;
      const v10 = values[i10]!;
      const v11 = values[i11]!;
      const v01 = values[i01]!;
      if (
        !Number.isFinite(v00)
        || !Number.isFinite(v10)
        || !Number.isFinite(v11)
        || !Number.isFinite(v01)
      ) {
        continue;
      }
      const qMin = Math.min(v00, v10, v11, v01);
      const qMax = Math.max(v00, v10, v11, v01);

      const vBottom = (iy + 0.5) * invNy;
      const vTop = (iy + 1.5) * invNy;

      for (let li = 0; li < levels.length; li += 1) {
        const level = levels[li]!;
        if (!Number.isFinite(level) || level < qMin || level > qMax) continue;

        const code =
          (v00 >= level ? 1 : 0) |
          (v10 >= level ? 2 : 0) |
          (v11 >= level ? 4 : 0) |
          (v01 >= level ? 8 : 0);
        if (code === 0 || code === 15) continue;

        let edges: readonly number[];
        if (code === 5 || code === 10) {
          const avg = 0.25 * (v00 + v10 + v11 + v01);
          if (code === 5) {
            edges = avg >= level ? [3, 2, 0, 1] : [3, 0, 1, 2];
          } else {
            edges = avg >= level ? [3, 0, 1, 2] : [0, 1, 2, 3];
          }
        } else {
          edges = MS_EDGE_TABLE[code]!;
        }

        const edgePoint = (e: number): [number, number] => {
          switch (e) {
            case 0:
              return [uLeft + edgeInterp(v00, v10, level) * invNx, vBottom];
            case 1:
              return [uRight, vBottom + edgeInterp(v10, v11, level) * invNy];
            case 2:
              return [uLeft + edgeInterp(v01, v11, level) * invNx, vTop];
            default:
              return [uLeft, vBottom + edgeInterp(v00, v01, level) * invNy];
          }
        };

        for (let eIdx = 0; eIdx < edges.length; eIdx += 2) {
          const [u0, v0] = edgePoint(edges[eIdx]!);
          const [u1, v1] = edgePoint(edges[eIdx + 1]!);
          segments.push({ level, u0, v0, u1, v1 });
        }
      }
    }
  }

  return segments;
}

const SADDLE_5_HI: readonly number[] = Object.freeze([3, 2, 0, 1]);
const SADDLE_5_LO: readonly number[] = Object.freeze([3, 0, 1, 2]);
const SADDLE_10_HI: readonly number[] = Object.freeze([3, 0, 1, 2]);
const SADDLE_10_LO: readonly number[] = Object.freeze([0, 1, 2, 3]);

function extractMarchingSquaresIntoBuffer(
  values: Float64Array,
  validMask: Uint8Array,
  nx: number,
  ny: number,
  levels: readonly number[],
  initialOut: Float32Array,
  growOut?: (requiredSegments: number) => Float32Array | null,
): number {
  let out = initialOut;
  let maxSegments = out.length >>> 2;
  let segCount = 0;
  const levelCount = levels.length;
  if (nx < 2 || ny < 2 || levelCount === 0) return 0;

  const invNx = 1 / nx;
  const invNy = 1 / ny;
  const minLevel = levels[0]!;
  const maxLevel = levels[levelCount - 1]!;

  for (let ix = 0; ix < nx - 1; ix += 1) {
    const col0 = ix * ny;
    const col1 = (ix + 1) * ny;
    const uLeft = (ix + 0.5) * invNx;
    const uRight = (ix + 1.5) * invNx;

    for (let iy = 0; iy < ny - 1; iy += 1) {
      const i00 = col0 + iy;
      const i10 = col1 + iy;
      const i11 = col1 + iy + 1;
      const i01 = col0 + iy + 1;

      if (!validMask[i00] || !validMask[i10] || !validMask[i11] || !validMask[i01]) {
        continue;
      }

      const v00 = values[i00]!;
      const v10 = values[i10]!;
      const v11 = values[i11]!;
      const v01 = values[i01]!;
      if (
        !Number.isFinite(v00)
        || !Number.isFinite(v10)
        || !Number.isFinite(v11)
        || !Number.isFinite(v01)
      ) {
        continue;
      }
      const min01 = v00 < v10 ? v00 : v10;
      const min23 = v11 < v01 ? v11 : v01;
      const qMin = min01 < min23 ? min01 : min23;
      const max01 = v00 > v10 ? v00 : v10;
      const max23 = v11 > v01 ? v11 : v01;
      const qMax = max01 > max23 ? max01 : max23;

      if (qMax < minLevel || qMin > maxLevel) continue;

      const vBottom = (iy + 0.5) * invNy;
      const vTop = (iy + 1.5) * invNy;

      for (let li = 0; li < levelCount; li += 1) {
        const level = levels[li]!;
        if (!Number.isFinite(level)) continue;
        if (level < qMin) continue;
        if (level > qMax) break;

        const code =
          (v00 >= level ? 1 : 0) |
          (v10 >= level ? 2 : 0) |
          (v11 >= level ? 4 : 0) |
          (v01 >= level ? 8 : 0);
        if (code === 0 || code === 15) continue;

        let edges: readonly number[];
        if (code === 5 || code === 10) {
          const avg = 0.25 * (v00 + v10 + v11 + v01);
          if (code === 5) {
            edges = avg >= level ? SADDLE_5_HI : SADDLE_5_LO;
          } else {
            edges = avg >= level ? SADDLE_10_HI : SADDLE_10_LO;
          }
        } else {
          edges = MS_EDGE_TABLE[code]!;
        }

        for (let eIdx = 0; eIdx < edges.length; eIdx += 2) {
          if (segCount >= maxSegments) {
            const grown = growOut?.(segCount + 1) ?? null;
            if (!grown) return segCount;
            out = grown;
            maxSegments = out.length >>> 2;
            if (segCount >= maxSegments) return segCount;
          }
          const e0 = edges[eIdx]!;
          const e1 = edges[eIdx + 1]!;
          const o = segCount * 4;

          if (e0 === 0) {
            out[o] = uLeft + edgeInterp(v00, v10, level) * invNx;
            out[o + 1] = vBottom;
          } else if (e0 === 1) {
            out[o] = uRight;
            out[o + 1] = vBottom + edgeInterp(v10, v11, level) * invNy;
          } else if (e0 === 2) {
            out[o] = uLeft + edgeInterp(v01, v11, level) * invNx;
            out[o + 1] = vTop;
          } else {
            out[o] = uLeft;
            out[o + 1] = vBottom + edgeInterp(v00, v01, level) * invNy;
          }

          if (e1 === 0) {
            out[o + 2] = uLeft + edgeInterp(v00, v10, level) * invNx;
            out[o + 3] = vBottom;
          } else if (e1 === 1) {
            out[o + 2] = uRight;
            out[o + 3] = vBottom + edgeInterp(v10, v11, level) * invNy;
          } else if (e1 === 2) {
            out[o + 2] = uLeft + edgeInterp(v01, v11, level) * invNx;
            out[o + 3] = vTop;
          } else {
            out[o + 2] = uLeft;
            out[o + 3] = vBottom + edgeInterp(v00, v01, level) * invNy;
          }
          segCount += 1;
        }
      }
    }
  }

  return segCount;
}

const HEATMAP_VERT_SRC = `#version 300 es
precision highp float;

uniform vec4 uPlotRect;
uniform vec2 uCanvasSize;

out vec2 vUv;

void main() {
  vec2 uv = vec2(
    (gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : 0.0,
    (gl_VertexID == 2 || gl_VertexID == 3) ? 1.0 : 0.0
  );
  vUv = uv;
  float px = uPlotRect.x + uv.x * uPlotRect.z;
  float py = uPlotRect.y + (1.0 - uv.y) * uPlotRect.w;
  vec2 ndc = vec2(
    (px / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (py / max(1.0, uCanvasSize.y)) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const HEATMAP_FRAG_SRC = `#version 300 es
precision highp float;

uniform sampler2D uColorTex;
uniform sampler2D uMaskTex;
uniform vec2 uGridSize;
uniform vec4 uPlotRect;

in vec2 vUv;
out vec4 fragColor;

void main() {
  vec4 mask = texture(uMaskTex, vUv);
  float cellState = mask.r;

  vec2 cellPos = vUv * uGridSize;
  vec2 cellFrac = fract(cellPos);
  float border = (cellFrac.x < 0.04 || cellFrac.y < 0.04) ? 1.0 : 0.0;

  if (cellState < 0.25) {
    vec3 pendingCol = vec3(0.075, 0.102, 0.141) + vec3(0.03) * border;
    fragColor = vec4(pendingCol, 1.0);
    return;
  }

  if (cellState < 0.75) {
    vec2 px = vUv * uPlotRect.zw;
    float stripe = step(0.5, fract((px.x + px.y) / 9.0));
    vec3 badCol = mix(vec3(0.16, 0.10, 0.13), vec3(0.26, 0.13, 0.16), stripe);
    fragColor = vec4(badCol, 1.0);
    return;
  }

  vec4 sampleCol = texture(uColorTex, vUv);
  vec3 rgb = sampleCol.a > 0.001 ? (sampleCol.rgb / sampleCol.a) : vec3(0.075, 0.102, 0.141);
  rgb = mix(rgb, rgb * 0.90, border * 0.28);
  fragColor = vec4(rgb, 1.0);
}
`;

const CONTOUR_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aUv;

uniform vec4 uPlotRect;
uniform vec2 uCanvasSize;

void main() {
  float px = uPlotRect.x + aUv.x * uPlotRect.z;
  float py = uPlotRect.y + (1.0 - aUv.y) * uPlotRect.w;
  vec2 ndc = vec2(
    (px / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (py / max(1.0, uCanvasSize.y)) * 2.0
  );
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const CONTOUR_FRAG_SRC = `#version 300 es
precision highp float;

uniform vec4 uColor;
out vec4 fragColor;

void main() {
  fragColor = uColor;
}
`;

const OVERLAY_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPosPx;
layout(location = 1) in vec4 aColor;

uniform vec2 uCanvasSize;
out vec4 vColor;

void main() {
  vec2 ndc = vec2(
    (aPosPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (aPosPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );
  vColor = aColor;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const OVERLAY_FRAG_SRC = `#version 300 es
precision highp float;

in vec4 vColor;
out vec4 fragColor;

void main() {
  fragColor = vColor;
}
`;

export class CarpetPlotRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly padding: CarpetPlotPadding;
  private readonly bgColor: readonly [number, number, number, number];
  private colormap: CarpetColormapId;
  private contourCount: number;
  private showContours: boolean;

  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private _backend: RendererBackend = 'webgl2';
  private _disposed = false;
  private contextLost = false;
  private onContextLostHandler: ((e: Event) => void) | null = null;
  private onContextRestoredHandler: ((e: Event) => void) | null = null;

  private heatmapProgram: WebGLProgram | null = null;
  private contourProgram: WebGLProgram | null = null;
  private overlayProgram: WebGLProgram | null = null;

  private hmPlotRectLoc: WebGLUniformLocation | null = null;
  private hmCanvasSizeLoc: WebGLUniformLocation | null = null;
  private hmColorTexLoc: WebGLUniformLocation | null = null;
  private hmMaskTexLoc: WebGLUniformLocation | null = null;
  private hmGridSizeLoc: WebGLUniformLocation | null = null;

  private ctPlotRectLoc: WebGLUniformLocation | null = null;
  private ctCanvasSizeLoc: WebGLUniformLocation | null = null;
  private ctColorLoc: WebGLUniformLocation | null = null;

  private ovCanvasSizeLoc: WebGLUniformLocation | null = null;

  private emptyVao: WebGLVertexArrayObject | null = null;
  private contourVao: WebGLVertexArrayObject | null = null;
  private overlayVao: WebGLVertexArrayObject | null = null;
  private contourVbo: WebGLBuffer | null = null;
  private overlayVbo: WebGLBuffer | null = null;
  private colorTex: WebGLTexture | null = null;
  private maskTex: WebGLTexture | null = null;
  private texAllocatedW = 0;
  private texAllocatedH = 0;

  private nx = 16;
  private ny = 16;
  private xAxis: CarpetAxisDescriptor = {
    path: 'setup.torsionRateF',
    label: CARPET_SWEEP_AXIS_CATALOG['setup.torsionRateF'].label,
    unit: CARPET_SWEEP_AXIS_CATALOG['setup.torsionRateF'].unit,
  };
  private yAxis: CarpetAxisDescriptor = {
    path: 'setup.torsionRateR',
    label: CARPET_SWEEP_AXIS_CATALOG['setup.torsionRateR'].label,
    unit: CARPET_SWEEP_AXIS_CATALOG['setup.torsionRateR'].unit,
  };
  private xValues: number[] = Array.from({ length: 16 }, (_, i) => 1100 + i * 50);
  private yValues: number[] = Array.from({ length: 16 }, (_, i) => 1300 + i * 55);
  private metricId: CarpetMetricId = 'cplvN';
  private metricOrder: readonly CarpetMetricId[] = CARPET_METRIC_IDS;

  private readonly metricStore: Float64Array;
  private readonly activeValues: Float64Array;
  private readonly statusCodes: Int8Array;
  private readonly validMask: Uint8Array;

  private readonly colorTexScratch: Uint8Array;
  private readonly maskTexScratch: Uint8Array;
  private contourSegScratch: Float32Array;
  private contourSegCapacity = INITIAL_CONTOUR_SEGMENTS;
  private contourVboCapacity = 0;
  private readonly overlayScratch: Float32Array;
  private contourVertCount = 0;

  private valueMin = 0;
  private valueMax = 1;
  private contourLevels: number[] = [];
  private completedCount = 0;
  private validCount = 0;
  private failedCount = 0;
  private dataDirty = true;

  private currentSetupPoint: { x: number; y: number } | null = null;
  private selectedCell: { ix: number; iy: number } | null = null;
  private hoveredCell: { ix: number; iy: number } | null = null;

  private cssWidth = 520;
  private cssHeight = 360;
  private dpr = 1;

  private readonly cpuTiming = new TimingWindow();
  private gpuTimer: GpuTimerTracker | null = null;
  private renderCount = 0;
  private uploadCount = 0;

  private onHoverChangeCb: CarpetPlotOptions['onHoverChange'];
  private onCellClickCb: CarpetPlotOptions['onCellClick'];
  private onViewportChangeCb: CarpetPlotOptions['onViewportChange'];
  private interactionDetach: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement, options: CarpetPlotOptions = {}) {
    this.canvas = canvas;
    this.padding = Object.freeze({
      left: options.padding?.left ?? DEFAULT_PADDING.left,
      right: options.padding?.right ?? DEFAULT_PADDING.right,
      top: options.padding?.top ?? DEFAULT_PADDING.top,
      bottom: options.padding?.bottom ?? DEFAULT_PADDING.bottom,
    });
    this.colormap = options.colormap ?? 'viridis';
    this.contourCount = clamp(Math.round(options.contourCount ?? 8), 2, 16);
    this.showContours = options.showContours ?? true;
    this.bgColor = options.backgroundColor ?? DEFAULT_BG;
    this.onHoverChangeCb = options.onHoverChange;
    this.onCellClickCb = options.onCellClick;
    this.onViewportChangeCb = options.onViewportChange;

    const maxCells = MAX_GRID_DIM * MAX_GRID_DIM;
    this.metricStore = new Float64Array(maxCells * NUM_METRICS);
    this.metricStore.fill(Number.NaN);
    this.activeValues = new Float64Array(maxCells);
    this.activeValues.fill(Number.NaN);
    this.statusCodes = new Int8Array(maxCells);
    this.statusCodes.fill(-1);
    this.validMask = new Uint8Array(maxCells);

    this.colorTexScratch = new Uint8Array(maxCells * 4);
    this.maskTexScratch = new Uint8Array(maxCells * 4);
    this.contourSegCapacity = INITIAL_CONTOUR_SEGMENTS;
    this.contourSegScratch = new Float32Array(this.contourSegCapacity * 4);
    this.overlayScratch = new Float32Array(MAX_OVERLAY_VERTS * 6);

    this.initContext();
  }

  private getWebGL2Context(): WebGL2RenderingContext | null {
    try {
      return this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      }) as WebGL2RenderingContext | null;
    } catch {
      return null;
    }
  }

  private attachContextLifecycleListeners(): void {
    if (typeof this.canvas.addEventListener !== 'function' || this.onContextLostHandler) return;
    this.onContextLostHandler = (e: Event) => {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      this.contextLost = true;
      this.resetWebGL2RefsAfterLoss();
    };
    this.onContextRestoredHandler = () => {
      if (this._disposed) return;
      const gl = this.getWebGL2Context();
      if (!gl) return;
      try {
        this.initWebGL2Resources(gl);
        this.gl = gl;
        this._backend = 'webgl2';
        this.contextLost = false;
        this.texAllocatedW = 0;
        this.texAllocatedH = 0;
        this.dataDirty = true;
        this.render();
      } catch {
        this.cleanupWebGL2(gl);
        this.gl = null;
        this.contextLost = true;
      }
    };
    this.canvas.addEventListener('webglcontextlost', this.onContextLostHandler);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestoredHandler);
  }

  private detachContextLifecycleListeners(): void {
    if (typeof this.canvas.removeEventListener !== 'function') return;
    if (this.onContextLostHandler) {
      this.canvas.removeEventListener('webglcontextlost', this.onContextLostHandler);
      this.onContextLostHandler = null;
    }
    if (this.onContextRestoredHandler) {
      this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredHandler);
      this.onContextRestoredHandler = null;
    }
  }

  private resetWebGL2RefsAfterLoss(): void {
    if (this.gpuTimer) {
      try {
        this.gpuTimer.dispose();
      } catch {
      }
      this.gpuTimer = null;
    }
    this.colorTex = null;
    this.maskTex = null;
    this.contourVbo = null;
    this.overlayVbo = null;
    this.emptyVao = null;
    this.contourVao = null;
    this.overlayVao = null;
    this.heatmapProgram = null;
    this.contourProgram = null;
    this.overlayProgram = null;
    this.texAllocatedW = 0;
    this.texAllocatedH = 0;
    this.contourVboCapacity = 0;
    this.dataDirty = true;
    this.gl = null;
  }

  private initContext(): void {
    const gl = this.getWebGL2Context();
    if (gl) {
      try {
        this.initWebGL2Resources(gl);
        this.gl = gl;
        this._backend = 'webgl2';
        this.attachContextLifecycleListeners();
        return;
      } catch {
        this.cleanupWebGL2(gl);
        this.gl = null;
        this.ctx2d = null;
        this._backend = 'canvas2d-fallback';
        return;
      }
    }

    this._backend = 'canvas2d-fallback';
    try {
      this.ctx2d = this.canvas.getContext('2d');
    } catch {
      this.ctx2d = null;
    }
  }

  private initWebGL2Resources(gl: WebGL2RenderingContext): void {
    this.heatmapProgram = compileWebGL2Program(gl, HEATMAP_VERT_SRC, HEATMAP_FRAG_SRC);
    this.contourProgram = compileWebGL2Program(gl, CONTOUR_VERT_SRC, CONTOUR_FRAG_SRC);
    this.overlayProgram = compileWebGL2Program(gl, OVERLAY_VERT_SRC, OVERLAY_FRAG_SRC);

    this.hmPlotRectLoc = gl.getUniformLocation(this.heatmapProgram, 'uPlotRect');
    this.hmCanvasSizeLoc = gl.getUniformLocation(this.heatmapProgram, 'uCanvasSize');
    this.hmColorTexLoc = gl.getUniformLocation(this.heatmapProgram, 'uColorTex');
    this.hmMaskTexLoc = gl.getUniformLocation(this.heatmapProgram, 'uMaskTex');
    this.hmGridSizeLoc = gl.getUniformLocation(this.heatmapProgram, 'uGridSize');

    this.ctPlotRectLoc = gl.getUniformLocation(this.contourProgram, 'uPlotRect');
    this.ctCanvasSizeLoc = gl.getUniformLocation(this.contourProgram, 'uCanvasSize');
    this.ctColorLoc = gl.getUniformLocation(this.contourProgram, 'uColor');

    this.ovCanvasSizeLoc = gl.getUniformLocation(this.overlayProgram, 'uCanvasSize');

    this.emptyVao = gl.createVertexArray();
    this.contourVao = gl.createVertexArray();
    this.overlayVao = gl.createVertexArray();
    this.contourVbo = gl.createBuffer();
    this.overlayVbo = gl.createBuffer();
    this.colorTex = gl.createTexture();
    this.maskTex = gl.createTexture();

    if (
      !this.emptyVao || !this.contourVao || !this.overlayVao
      || !this.contourVbo || !this.overlayVbo || !this.colorTex || !this.maskTex
    ) {
      throw new Error('Failed to allocate CarpetPlot WebGL2 resources');
    }

    gl.bindBuffer(gl.ARRAY_BUFFER, this.contourVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.contourSegScratch.byteLength, gl.DYNAMIC_DRAW);
    this.contourVboCapacity = this.contourSegCapacity;
    gl.bindVertexArray(this.contourVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.overlayScratch.byteLength, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(this.overlayVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.gpuTimer = new GpuTimerTracker(gl);
  }

  private cleanupWebGL2(gl: WebGL2RenderingContext): void {
    if (this.gpuTimer) {
      this.gpuTimer.dispose();
      this.gpuTimer = null;
    }
    if (this.colorTex) { gl.deleteTexture(this.colorTex); this.colorTex = null; }
    if (this.maskTex) { gl.deleteTexture(this.maskTex); this.maskTex = null; }
    if (this.contourVbo) { gl.deleteBuffer(this.contourVbo); this.contourVbo = null; }
    if (this.overlayVbo) { gl.deleteBuffer(this.overlayVbo); this.overlayVbo = null; }
    if (this.emptyVao) { gl.deleteVertexArray(this.emptyVao); this.emptyVao = null; }
    if (this.contourVao) { gl.deleteVertexArray(this.contourVao); this.contourVao = null; }
    if (this.overlayVao) { gl.deleteVertexArray(this.overlayVao); this.overlayVao = null; }
    if (this.heatmapProgram) { gl.deleteProgram(this.heatmapProgram); this.heatmapProgram = null; }
    if (this.contourProgram) { gl.deleteProgram(this.contourProgram); this.contourProgram = null; }
    if (this.overlayProgram) { gl.deleteProgram(this.overlayProgram); this.overlayProgram = null; }
    this.texAllocatedW = 0;
    this.texAllocatedH = 0;
    this.contourVboCapacity = 0;
  }

  get backend(): RendererBackend {
    return this._backend;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  get isDirty(): boolean {
    return this.dataDirty;
  }

  setCallbacks(callbacks: {
    onHoverChange?: CarpetPlotOptions['onHoverChange'];
    onCellClick?: CarpetPlotOptions['onCellClick'];
    onViewportChange?: CarpetPlotOptions['onViewportChange'];
  }): void {
    if ('onHoverChange' in callbacks) this.onHoverChangeCb = callbacks.onHoverChange;
    if ('onCellClick' in callbacks) this.onCellClickCb = callbacks.onCellClick;
    if ('onViewportChange' in callbacks) this.onViewportChangeCb = callbacks.onViewportChange;
  }

  setColormap(colormap: CarpetColormapId): void {
    if (this.colormap === colormap) return;
    this.colormap = colormap;
    this.dataDirty = true;
  }

  setShowContours(show: boolean): void {
    if (this.showContours === show) return;
    this.showContours = show;
    this.dataDirty = true;
  }

  private configureGridInternal(config: CarpetGridConfig): void {
    const nx = clamp(Math.trunc(config.xValues.length), 2, MAX_GRID_DIM);
    const ny = clamp(Math.trunc(config.yValues.length), 2, MAX_GRID_DIM);
    this.nx = nx;
    this.ny = ny;
    const resolvedX = resolveCarpetAxisDescriptor(config.xAxis);
    const resolvedY = resolveCarpetAxisDescriptor(config.yAxis);
    this.xAxis = { path: resolvedX.path, label: resolvedX.label, unit: resolvedX.unit };
    this.yAxis = { path: resolvedY.path, label: resolvedY.label, unit: resolvedY.unit };
    this.xValues = config.xValues.slice(0, nx);
    this.yValues = config.yValues.slice(0, ny);
    this.metricId = config.metricId;
    this.metricOrder = config.metricOrder && config.metricOrder.length > 0
      ? [...config.metricOrder]
      : CARPET_METRIC_IDS;

    const total = nx * ny;
    this.metricStore.fill(Number.NaN, 0, total * NUM_METRICS);
    this.activeValues.fill(Number.NaN, 0, total);
    this.statusCodes.fill(-1, 0, total);
    this.validMask.fill(0, 0, total);
    this.completedCount = 0;
    this.validCount = 0;
    this.failedCount = 0;
    this.valueMin = 0;
    this.valueMax = 1;
    this.contourLevels = [];
    this.contourVertCount = 0;
    this.selectedCell = null;
    this.hoveredCell = null;
    this.dataDirty = true;
  }

  private syncDerivedCountsAndRange(): void {
    const total = this.nx * this.ny;
    const mIdx = METRIC_INDEX_BY_ID[this.metricId];

    let minVal = Number.POSITIVE_INFINITY;
    let maxVal = Number.NEGATIVE_INFINITY;
    let completed = 0;
    let valid = 0;
    let failed = 0;

    for (let i = 0; i < total; i += 1) {
      const code = this.statusCodes[i]!;
      const val = this.metricStore[i * NUM_METRICS + mIdx]!;
      this.activeValues[i] = val;
      if (code >= 0) {
        completed += 1;
        if (code === 0 && Number.isFinite(val)) {
          valid += 1;
          this.validMask[i] = 1;
          if (val < minVal) minVal = val;
          if (val > maxVal) maxVal = val;
        } else {
          failed += 1;
          this.validMask[i] = 0;
        }
      } else {
        this.validMask[i] = 0;
      }
    }

    this.completedCount = completed;
    this.validCount = valid;
    this.failedCount = failed;

    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
      this.valueMin = 0;
      this.valueMax = 1;
      this.contourLevels = [];
    } else if (Math.abs(maxVal - minVal) < 1e-9) {
      this.valueMin = minVal - 0.5;
      this.valueMax = maxVal + 0.5;
      this.contourLevels = [];
    } else {
      this.valueMin = minVal;
      this.valueMax = maxVal;
      this.contourLevels = this.showContours
        ? computeContourLevels(minVal, maxVal, this.contourCount)
        : [];
    }
  }

  private growContourSegScratch(requiredSegments: number): Float32Array | null {
    if (requiredSegments <= this.contourSegCapacity) {
      return this.contourSegScratch;
    }
    if (this.contourSegCapacity >= MAX_CONTOUR_SEGMENTS_CAP) {
      return null;
    }
    let nextCap = this.contourSegCapacity;
    while (nextCap < requiredSegments && nextCap < MAX_CONTOUR_SEGMENTS_CAP) {
      nextCap = Math.min(MAX_CONTOUR_SEGMENTS_CAP, nextCap * 2);
    }
    if (nextCap <= this.contourSegCapacity) {
      return null;
    }
    const grown = new Float32Array(nextCap * 4);
    grown.set(this.contourSegScratch);
    this.contourSegScratch = grown;
    this.contourSegCapacity = nextCap;
    return this.contourSegScratch;
  }

  setGridConfig(config: CarpetGridConfig): void {
    this.configureGridInternal(config);
    this.onViewportChangeCb?.(this.getViewportSnapshot());
  }

  setCell(
    ix: number,
    iy: number,
    metrics: CarpetCellMetrics | readonly number[],
    status: CarpetCellStatus | number = 'ok',
  ): void {
    if (ix < 0 || ix >= this.nx || iy < 0 || iy >= this.ny) return;
    const cellIndex = ix * this.ny + iy;
    this.writeCellInternal(cellIndex, metrics, status);
  }

  setCellByIndex(
    cellIndex: number,
    metrics: CarpetCellMetrics | readonly number[],
    status: CarpetCellStatus | number = 'ok',
  ): void {
    const total = this.nx * this.ny;
    if (cellIndex < 0 || cellIndex >= total) return;
    this.writeCellInternal(cellIndex, metrics, status);
  }

  private writeCellInternal(
    cellIndex: number,
    metrics: CarpetCellMetrics | readonly number[],
    status: CarpetCellStatus | number,
  ): void {
    const code = carpetStatusToCode(status);
    this.statusCodes[cellIndex] = code;
    const base = cellIndex * NUM_METRICS;
    this.metricStore.fill(Number.NaN, base, base + NUM_METRICS);

    if (Array.isArray(metrics)) {
      const order = this.metricOrder;
      const len = Math.min(metrics.length, order.length);
      for (let i = 0; i < len; i += 1) {
        const mIdx = METRIC_INDEX_BY_ID[order[i]!];
        this.metricStore[base + mIdx] = metrics[i]!;
      }
    } else {
      const rec = metrics as CarpetCellMetrics;
      for (let i = 0; i < NUM_METRICS; i += 1) {
        const key = CARPET_METRIC_IDS[i]!;
        const val = rec[key];
        if (val !== undefined) {
          this.metricStore[base + i] = val;
        }
      }
    }
    this.dataDirty = true;
  }

  setAllCells(cells: readonly CarpetCellInput[]): void {
    for (let i = 0; i < cells.length; i += 1) {
      const c = cells[i]!;
      this.setCell(c.ix, c.iy, c.metrics, c.status ?? 'ok');
    }
  }

  applySweepResult(result: SweepResult, metricId?: CarpetMetricId): void {
    const [axX, axY] = result.axes;
    const nextMetric = metricId ?? result.metrics[0]?.metric ?? this.metricId;
    const order = result.metrics.map((m) => m.metric);
    const defX = getCarpetSweepAxisDef(axX.path);
    const defY = getCarpetSweepAxisDef(axY.path);
    this.configureGridInternal({
      xAxis: {
        path: axX.path,
        label: (this.xAxis.path === axX.path ? this.xAxis.label : undefined) ?? defX?.label ?? axX.path,
        unit: (this.xAxis.path === axX.path ? this.xAxis.unit : undefined) ?? defX?.unit ?? '',
      },
      yAxis: {
        path: axY.path,
        label: (this.yAxis.path === axY.path ? this.yAxis.label : undefined) ?? defY?.label ?? axY.path,
        unit: (this.yAxis.path === axY.path ? this.yAxis.unit : undefined) ?? defY?.unit ?? '',
      },
      xValues: axX.values,
      yValues: axY.values,
      metricId: nextMetric,
      metricOrder: order,
    });
    const total = this.nx * this.ny;
    for (let i = 0; i < total; i += 1) {
      const rawCode = result.cellStatus[i];
      this.statusCodes[i] =
        typeof rawCode === 'number' && Number.isFinite(rawCode) ? Math.trunc(rawCode) : -1;
      const base = i * NUM_METRICS;
      for (let s = 0; s < result.metrics.length; s += 1) {
        const series = result.metrics[s]!;
        const mIdx = METRIC_INDEX_BY_ID[series.metric];
        this.metricStore[base + mIdx] = series.values[i] ?? Number.NaN;
      }
    }
    this.syncDerivedCountsAndRange();
    this.dataDirty = true;
    this.onViewportChangeCb?.(this.getViewportSnapshot());
  }

  setMetric(metricId: CarpetMetricId): void {
    if (this.metricId === metricId) return;
    this.metricId = metricId;
    this.dataDirty = true;
  }

  setCurrentSetupPoint(xVal: number | null, yVal: number | null): void {
    if (xVal === null || yVal === null || !Number.isFinite(xVal) || !Number.isFinite(yVal)) {
      this.currentSetupPoint = null;
      return;
    }
    this.currentSetupPoint = { x: xVal, y: yVal };
  }

  setSelectedCell(ix: number | null, iy: number | null): void {
    if (ix === null || iy === null || ix < 0 || ix >= this.nx || iy < 0 || iy >= this.ny) {
      this.selectedCell = null;
      return;
    }
    this.selectedCell = { ix: Math.trunc(ix), iy: Math.trunc(iy) };
  }

  setHoveredCell(ix: number | null, iy: number | null): void {
    if (ix === null || iy === null || ix < 0 || ix >= this.nx || iy < 0 || iy >= this.ny) {
      this.hoveredCell = null;
      return;
    }
    this.hoveredCell = { ix: Math.trunc(ix), iy: Math.trunc(iy) };
  }

  resize(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    const w = Math.max(160, Math.round(width));
    const h = Math.max(140, Math.round(height));
    const safeDpr = clamp(Number.isFinite(dpr) && dpr > 0 ? dpr : 1, 1, 3);
    this.cssWidth = w;
    this.cssHeight = h;
    this.dpr = safeDpr;
    const pixelW = Math.round(w * safeDpr);
    const pixelH = Math.round(h * safeDpr);
    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }
  }

  getPlotRect(): CarpetPlotRect {
    return {
      x: this.padding.left,
      y: this.padding.top,
      width: Math.max(40, this.cssWidth - this.padding.left - this.padding.right),
      height: Math.max(40, this.cssHeight - this.padding.top - this.padding.bottom),
    };
  }

  getCellInfo(ix: number, iy: number, screenX?: number, screenY?: number): CarpetCellHover | null {
    if (ix < 0 || ix >= this.nx || iy < 0 || iy >= this.ny) return null;
    const cellIndex = ix * this.ny + iy;
    const code = this.statusCodes[cellIndex]!;
    const base = cellIndex * NUM_METRICS;
    const metrics: Partial<Record<CarpetMetricId, number>> = {};
    for (let i = 0; i < NUM_METRICS; i += 1) {
      const val = this.metricStore[base + i]!;
      if (Number.isFinite(val)) {
        metrics[CARPET_METRIC_IDS[i]!] = val;
      }
    }
    const plot = this.getPlotRect();
    const cx = screenX ?? (plot.x + ((ix + 0.5) / this.nx) * plot.width);
    const cy = screenY ?? (plot.y + (1 - (iy + 0.5) / this.ny) * plot.height);
    const mIdx = METRIC_INDEX_BY_ID[this.metricId];
    return {
      ix,
      iy,
      cellIndex,
      xValue: this.xValues[ix] ?? 0,
      yValue: this.yValues[iy] ?? 0,
      metricId: this.metricId,
      metricValue: this.metricStore[base + mIdx]!,
      metrics,
      status: sweepStatusCodeToCarpetStatus(code),
      statusCode: code,
      screenX: cx,
      screenY: cy,
    };
  }

  hitTestPoint(localX: number, localY: number): CarpetCellHover | null {
    const plot = this.getPlotRect();
    if (
      localX < plot.x || localX > plot.x + plot.width
      || localY < plot.y || localY > plot.y + plot.height
    ) {
      return null;
    }
    const u = clamp((localX - plot.x) / Math.max(1, plot.width), 0, 0.999999);
    const v = clamp(1 - (localY - plot.y) / Math.max(1, plot.height), 0, 0.999999);
    const ix = Math.floor(u * this.nx);
    const iy = Math.floor(v * this.ny);
    return this.getCellInfo(ix, iy, localX, localY);
  }

  attachInteraction(element: HTMLElement = this.canvas): () => void {
    this.detachInteraction();

    const toLocal = (e: PointerEvent | MouseEvent): [number, number] => {
      const rect = element.getBoundingClientRect();
      const lx = rect.width > 0 ? (e.clientX - rect.left) * (this.cssWidth / rect.width) : 0;
      const ly = rect.height > 0 ? (e.clientY - rect.top) * (this.cssHeight / rect.height) : 0;
      return [lx, ly];
    };

    const onPointerMove = (e: PointerEvent) => {
      const [lx, ly] = toLocal(e);
      const hit = this.hitTestPoint(lx, ly);
      const prev = this.hoveredCell;
      if (hit) {
        if (!prev || prev.ix !== hit.ix || prev.iy !== hit.iy) {
          this.hoveredCell = { ix: hit.ix, iy: hit.iy };
          this.render();
          this.onHoverChangeCb?.(hit);
        }
      } else if (prev !== null) {
        this.hoveredCell = null;
        this.render();
        this.onHoverChangeCb?.(null);
      }
    };

    const onPointerLeave = () => {
      if (this.hoveredCell !== null) {
        this.hoveredCell = null;
        this.render();
        this.onHoverChangeCb?.(null);
      }
    };

    const onClick = (e: MouseEvent) => {
      const [lx, ly] = toLocal(e);
      const hit = this.hitTestPoint(lx, ly);
      if (!hit) return;
      this.selectedCell = { ix: hit.ix, iy: hit.iy };
      this.render();
      this.onCellClickCb?.(hit);
    };

    element.addEventListener('pointermove', onPointerMove);
    element.addEventListener('pointerleave', onPointerLeave);
    element.addEventListener('click', onClick);

    const detach = () => {
      element.removeEventListener('pointermove', onPointerMove);
      element.removeEventListener('pointerleave', onPointerLeave);
      element.removeEventListener('click', onClick);
    };
    this.interactionDetach = detach;
    return detach;
  }

  detachInteraction(): void {
    if (this.interactionDetach) {
      this.interactionDetach();
      this.interactionDetach = null;
    }
  }

  private rebuildDerivedData(gl: WebGL2RenderingContext | null): void {
    if (!this.dataDirty) return;
    this.dataDirty = false;

    const nx = this.nx;
    const ny = this.ny;
    this.syncDerivedCountsAndRange();

    const lut = COLORMAP_LUTS[this.colormap];
    const span = Math.max(1e-9, this.valueMax - this.valueMin);
    const colorTexBuf = this.colorTexScratch;
    const maskTexBuf = this.maskTexScratch;

    for (let iy = 0; iy < ny; iy += 1) {
      for (let ix = 0; ix < nx; ix += 1) {
        const cellIdx = ix * ny + iy;
        const texIdx = (iy * nx + ix) * 4;
        const code = this.statusCodes[cellIdx]!;
        if (this.validMask[cellIdx] === 1) {
          const val = this.activeValues[cellIdx]!;
          const norm = clamp((val - this.valueMin) / span, 0, 1);
          const lutOff = Math.round(norm * 255) * 4;
          colorTexBuf[texIdx] = lut[lutOff]!;
          colorTexBuf[texIdx + 1] = lut[lutOff + 1]!;
          colorTexBuf[texIdx + 2] = lut[lutOff + 2]!;
          colorTexBuf[texIdx + 3] = 255;

          maskTexBuf[texIdx] = 255;
          maskTexBuf[texIdx + 1] = 0;
          maskTexBuf[texIdx + 2] = 0;
          maskTexBuf[texIdx + 3] = 255;
        } else {
          colorTexBuf[texIdx] = 0;
          colorTexBuf[texIdx + 1] = 0;
          colorTexBuf[texIdx + 2] = 0;
          colorTexBuf[texIdx + 3] = 0;

          maskTexBuf[texIdx] = code >= 1 ? 128 : 0;
          maskTexBuf[texIdx + 1] = 0;
          maskTexBuf[texIdx + 2] = 0;
          maskTexBuf[texIdx + 3] = 255;
        }
      }
    }

    const segCount = this.showContours && this.contourLevels.length > 0
      ? extractMarchingSquaresIntoBuffer(
          this.activeValues,
          this.validMask,
          nx,
          ny,
          this.contourLevels,
          this.contourSegScratch,
          (requiredSegments) => this.growContourSegScratch(requiredSegments),
        )
      : 0;
    this.contourVertCount = segCount * 2;

    if (gl) {
      const byteLen = nx * ny * 4;
      const needRealloc = this.texAllocatedW !== nx || this.texAllocatedH !== ny;

      gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
      if (needRealloc) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, nx, ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, colorTexBuf.subarray(0, byteLen));
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.UNSIGNED_BYTE, colorTexBuf.subarray(0, byteLen));
      }

      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      if (needRealloc) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, nx, ny, 0, gl.RGBA, gl.UNSIGNED_BYTE, maskTexBuf.subarray(0, byteLen));
        this.texAllocatedW = nx;
        this.texAllocatedH = ny;
      } else {
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, nx, ny, gl.RGBA, gl.UNSIGNED_BYTE, maskTexBuf.subarray(0, byteLen));
      }
      gl.bindTexture(gl.TEXTURE_2D, null);

      if (this.contourVertCount > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.contourVbo);
        if (this.contourVboCapacity < this.contourSegCapacity) {
          gl.bufferData(gl.ARRAY_BUFFER, this.contourSegScratch.byteLength, gl.DYNAMIC_DRAW);
          this.contourVboCapacity = this.contourSegCapacity;
        }
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.contourSegScratch.subarray(0, this.contourVertCount * 2));
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
      }
      this.uploadCount += 1;
    }

    this.onViewportChangeCb?.(this.getViewportSnapshot());
  }

  private mapValueToNormGrid(val: number, values: readonly number[]): number | null {
    const n = values.length;
    if (n < 2) return null;
    const v0 = values[0]!;
    const v1 = values[n - 1]!;
    const span = v1 - v0;
    if (Math.abs(span) < 1e-12) return 0.5;
    const fracIdx = ((val - v0) / span) * (n - 1);
    if (fracIdx < -0.5 || fracIdx > n - 0.5) return null;
    return (fracIdx + 0.5) / n;
  }

  private buildOverlayVerts(plot: CarpetPlotRect): number {
    const buf = this.overlayScratch;
    let vCount = 0;

    const pushLine = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
      if (vCount + 2 > MAX_OVERLAY_VERTS) return;
      let o = vCount * 6;
      buf[o++] = x0; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = x1; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      vCount += 2;
    };

    const pushRect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
      pushLine(x0, y0, x1, y0, r, g, b, a);
      pushLine(x1, y0, x1, y1, r, g, b, a);
      pushLine(x1, y1, x0, y1, r, g, b, a);
      pushLine(x0, y1, x0, y0, r, g, b, a);
    };

    pushRect(plot.x, plot.y, plot.x + plot.width, plot.y + plot.height, 0.55, 0.62, 0.72, 0.35);

    const cellW = plot.width / this.nx;
    const cellH = plot.height / this.ny;

    if (this.currentSetupPoint) {
      const u = this.mapValueToNormGrid(this.currentSetupPoint.x, this.xValues);
      const v = this.mapValueToNormGrid(this.currentSetupPoint.y, this.yValues);
      if (u !== null && v !== null) {
        const cx = plot.x + u * plot.width;
        const cy = plot.y + (1 - v) * plot.height;
        const r = 6.5;
        pushLine(cx - 10, cy, cx + 10, cy, 0.27, 0.85, 0.78, 0.92);
        pushLine(cx, cy - 10, cx, cy + 10, 0.27, 0.85, 0.78, 0.92);
        pushLine(cx, cy - r, cx + r, cy, 1, 1, 1, 0.95);
        pushLine(cx + r, cy, cx, cy + r, 1, 1, 1, 0.95);
        pushLine(cx, cy + r, cx - r, cy, 1, 1, 1, 0.95);
        pushLine(cx - r, cy, cx, cy - r, 1, 1, 1, 0.95);
      }
    }

    if (this.selectedCell) {
      const x0 = plot.x + this.selectedCell.ix * cellW;
      const y1 = plot.y + plot.height - this.selectedCell.iy * cellH;
      const x1 = x0 + cellW;
      const y0 = y1 - cellH;
      pushRect(x0, y0, x1, y1, 1.0, 0.69, 0.26, 0.98);
      pushRect(x0 + 1, y0 + 1, x1 - 1, y1 - 1, 1.0, 0.69, 0.26, 0.85);
    }

    if (this.hoveredCell) {
      const x0 = plot.x + this.hoveredCell.ix * cellW;
      const y1 = plot.y + plot.height - this.hoveredCell.iy * cellH;
      const x1 = x0 + cellW;
      const y0 = y1 - cellH;
      pushRect(x0, y0, x1, y1, 0.95, 0.97, 1.0, 0.92);
    }

    return vCount;
  }

  private renderWebGL2(gl: WebGL2RenderingContext, plot: CarpetPlotRect): void {
    this.gpuTimer?.beginFrame();
    try {
      gl.viewport(0, 0, this.canvas.width, this.canvas.height);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], this.bgColor[3]);
      gl.clear(gl.COLOR_BUFFER_BIT);

      gl.useProgram(this.heatmapProgram);
      gl.bindVertexArray(this.emptyVao);
      gl.uniform4f(this.hmPlotRectLoc, plot.x, plot.y, plot.width, plot.height);
      gl.uniform2f(this.hmCanvasSizeLoc, this.cssWidth, this.cssHeight);
      gl.uniform2f(this.hmGridSizeLoc, this.nx, this.ny);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.colorTex);
      gl.uniform1i(this.hmColorTexLoc, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTex);
      gl.uniform1i(this.hmMaskTexLoc, 1);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      if (this.showContours && this.contourVertCount > 0) {
        gl.useProgram(this.contourProgram);
        gl.bindVertexArray(this.contourVao);
        gl.uniform4f(this.ctPlotRectLoc, plot.x, plot.y, plot.width, plot.height);
        gl.uniform2f(this.ctCanvasSizeLoc, this.cssWidth, this.cssHeight);
        gl.uniform4f(this.ctColorLoc, 0.96, 0.98, 1.0, 0.56);
        gl.drawArrays(gl.LINES, 0, this.contourVertCount);
      }

      const overlayVerts = this.buildOverlayVerts(plot);
      if (overlayVerts > 0) {
        gl.useProgram(this.overlayProgram);
        gl.bindVertexArray(this.overlayVao);
        gl.uniform2f(this.ovCanvasSizeLoc, this.cssWidth, this.cssHeight);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.overlayScratch.subarray(0, overlayVerts * 6));
        gl.drawArrays(gl.LINES, 0, overlayVerts);
      }

      gl.bindVertexArray(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, null);
    } finally {
      this.gpuTimer?.endFrame();
    }
  }

  private renderCanvas2DFallback(plot: CarpetPlotRect): void {
    const ctx = this.ctx2d;
    if (!ctx) return;

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#070c12';
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);

    const cellW = plot.width / this.nx;
    const cellH = plot.height / this.ny;
    const lut = COLORMAP_LUTS[this.colormap];
    const span = Math.max(1e-9, this.valueMax - this.valueMin);

    for (let ix = 0; ix < this.nx; ix += 1) {
      for (let iy = 0; iy < this.ny; iy += 1) {
        const idx = ix * this.ny + iy;
        const x = plot.x + ix * cellW;
        const y = plot.y + plot.height - (iy + 1) * cellH;
        if (this.validMask[idx] === 1) {
          const norm = clamp((this.activeValues[idx]! - this.valueMin) / span, 0, 1);
          const off = Math.round(norm * 255) * 4;
          ctx.fillStyle = `rgb(${lut[off]},${lut[off + 1]},${lut[off + 2]})`;
        } else {
          ctx.fillStyle = this.statusCodes[idx]! >= 1 ? '#361b22' : '#131a24';
        }
        ctx.fillRect(x, y, Math.ceil(cellW), Math.ceil(cellH));
      }
    }

    if (this.showContours && this.contourVertCount > 0) {
      ctx.strokeStyle = 'rgba(245, 250, 255, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = 0; i < this.contourVertCount; i += 2) {
        const o = i * 2;
        const x0 = plot.x + this.contourSegScratch[o]! * plot.width;
        const y0 = plot.y + (1 - this.contourSegScratch[o + 1]!) * plot.height;
        const x1 = plot.x + this.contourSegScratch[o + 2]! * plot.width;
        const y1 = plot.y + (1 - this.contourSegScratch[o + 3]!) * plot.height;
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
      }
      ctx.stroke();
    }

    if (this.selectedCell) {
      ctx.strokeStyle = '#ffb042';
      ctx.lineWidth = 2;
      ctx.strokeRect(
        plot.x + this.selectedCell.ix * cellW,
        plot.y + plot.height - (this.selectedCell.iy + 1) * cellH,
        cellW,
        cellH,
      );
    }

    if (this.hoveredCell) {
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(
        plot.x + this.hoveredCell.ix * cellW,
        plot.y + plot.height - (this.hoveredCell.iy + 1) * cellH,
        cellW,
        cellH,
      );
    }

    ctx.restore();
  }

  render(): void {
    if (this._disposed || this.contextLost) return;
    const gl = this.gl;
    if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) return;
    const t0 = nowMs();
    const plot = this.getPlotRect();
    this.rebuildDerivedData(gl);

    if (gl) {
      this.renderWebGL2(gl, plot);
    } else {
      this.renderCanvas2DFallback(plot);
    }

    this.cpuTiming.record(nowMs() - t0);
    this.renderCount += 1;
  }

  getViewportSnapshot(): CarpetViewportSnapshot {
    const x0 = this.xValues[0] ?? 0;
    const x1 = this.xValues[this.nx - 1] ?? 1;
    const y0 = this.yValues[0] ?? 0;
    const y1 = this.yValues[this.ny - 1] ?? 1;
    return {
      nx: this.nx,
      ny: this.ny,
      xAxis: this.xAxis,
      yAxis: this.yAxis,
      metricId: this.metricId,
      metricDef: CARPET_METRIC_CATALOG[this.metricId],
      colormap: this.colormap,
      plotRect: this.getPlotRect(),
      cssWidth: this.cssWidth,
      cssHeight: this.cssHeight,
      dpr: this.dpr,
      xTicks: computeGridCenterAxisTicks(x0, x1, this.nx, 4),
      yTicks: computeGridCenterAxisTicks(y0, y1, this.ny, 4),
      valueMin: this.valueMin,
      valueMax: this.valueMax,
      contourLevels: this.contourLevels,
      colorbarTicks: computeAxisTicks(this.valueMin, this.valueMax, 4),
      colorbarCssGradient: buildColormapCssGradient(this.colormap, 'to top'),
      completedCount: this.completedCount,
      validCount: this.validCount,
      failedCount: this.failedCount,
      totalCount: this.nx * this.ny,
    };
  }

  getPerfStats(): OscilloscopePerfStats {
    return {
      backend: this._backend,
      renderCount: this.renderCount,
      uploadCount: this.uploadCount,
      cpuMs: this.cpuTiming.snapshot(),
      gpuMs: this.gpuTimer ? this.gpuTimer.snapshot() : null,
    };
  }

  resetPerfStats(): void {
    this.cpuTiming.reset();
    this.gpuTimer?.reset();
    this.renderCount = 0;
    this.uploadCount = 0;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.detachInteraction();
    this.detachContextLifecycleListeners();
    if (this.gl) {
      const gl = this.gl;
      this.gl = null;
      this.cleanupWebGL2(gl);
      try {
        if (!this.contextLost && !(typeof gl.isContextLost === 'function' && gl.isContextLost())) {
          const loseExt = gl.getExtension('WEBGL_lose_context') as { loseContext?: () => void } | null;
          loseExt?.loseContext?.();
        }
      } catch {
      }
    }
    this.ctx2d = null;
  }
}
