import {
  TELEMETRY_RING_CAPACITY,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_OFFSETS,
  TELEMETRY_SAMPLE_WORD_COUNT,
  decodeTelemetrySampleLockWheel,
  type TelemetryLockWheel,
} from '@fs01/protocol';

export const OSCILLOSCOPE_CAPACITY = TELEMETRY_RING_CAPACITY;
export const OSCILLOSCOPE_SAMPLE_STRIDE = TELEMETRY_SAMPLE_WORD_COUNT;
export const OSCILLOSCOPE_SAMPLE_DT = 0.01;
export const GRAVITY_MPS2 = 9.80665;

export type ForceUnit = 'N' | 'kg';

export type OscilloscopeChannelGroupId =
  | 'loads'
  | 'ride'
  | 'forces'
  | 'speed'
  | 'aero'
  | 'tires';

export const OSCILLOSCOPE_CHANNEL_GROUP_IDS: readonly OscilloscopeChannelGroupId[] = Object.freeze([
  'loads',
  'ride',
  'forces',
  'speed',
  'aero',
  'tires',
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
  readonly dashedBaselineStyle: DashedStyleConfig;
}

export interface ChannelGroupDef {
  readonly id: OscilloscopeChannelGroupId;
  readonly label: string;
  readonly unit: string;
  readonly forceUnits: boolean;
  readonly zeroLine: number | null;
  readonly minSpan: number;
  readonly minSpanKg: number;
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
  readonly stepCount: number;
  readonly bottomed: boolean;
  readonly lifted: boolean;
  readonly lockWheel: TelemetryLockWheel;
  readonly traces: readonly ChannelTraceReadout[];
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
    dashedBaselineStyle: DEFAULT_DASHED_STYLE,
  });
}

const O = TELEMETRY_SAMPLE_OFFSETS;

export const OSCILLOSCOPE_CHANNEL_GROUPS: Readonly<Record<OscilloscopeChannelGroupId, ChannelGroupDef>> =
  Object.freeze({
    loads: Object.freeze({
      id: 'loads',
      label: '四角轮载',
      unit: 'N',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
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
      forceUnits: false,
      zeroLine: 0,
      minSpan: 10,
      minSpanKg: 10,
      traces: Object.freeze([
        makeTrace({ key: 'rhF', label: 'RH-F', color: '#45d9c8', wordOffset: O.rh_f_mm, unit: 'mm' }),
        makeTrace({ key: 'rhR', label: 'RH-R', color: '#ddb573', wordOffset: O.rh_r_mm, unit: 'mm' }),
        makeTrace({ key: 'pitch', label: 'θ×10', color: '#ff6738', wordOffset: O.pitch_deg, unit: '°', scale: 10 }),
        makeTrace({ key: 'roll', label: 'φ×10', color: '#6eb2ff', wordOffset: O.roll_deg, unit: '°', scale: 10 }),
      ]),
    }),
    forces: Object.freeze({
      id: 'forces',
      label: '力元分解',
      unit: 'N',
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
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
      forceUnits: false,
      zeroLine: 0,
      minSpan: 20,
      minSpanKg: 20,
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
      forceUnits: true,
      zeroLine: 0,
      minSpan: 500,
      minSpanKg: 50,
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
      forceUnits: false,
      zeroLine: 0,
      minSpan: 100,
      minSpanKg: 100,
      traces: Object.freeze([
        makeTrace({ key: 'uFL', label: 'FL%', color: '#45d9c8', wordOffset: O.tire_usage + 0, unit: '%', scale: 100 }),
        makeTrace({ key: 'uFR', label: 'FR%', color: '#6eb2ff', wordOffset: O.tire_usage + 1, unit: '%', scale: 100 }),
        makeTrace({ key: 'uRL', label: 'RL%', color: '#ff865d', wordOffset: O.tire_usage + 2, unit: '%', scale: 100 }),
        makeTrace({ key: 'uRR', label: 'RR%', color: '#ddb573', wordOffset: O.tire_usage + 3, unit: '%', scale: 100 }),
      ]),
    }),
  });

export function getChannelGroupDef(groupId: OscilloscopeChannelGroupId): ChannelGroupDef {
  return OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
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
  };
}

/**
 * Fixed-capacity preallocated 100 Hz oscilloscope ring buffer storing packed
 * 72-f64 telemetry records (`6,000` samples = `60.0 s` at `100 Hz`).
 * Zero heap allocations on `appendBatch`, `getFieldAt`, and binary search.
 */
export class OscilloscopeSeries {
  readonly capacity: number;
  private readonly storage: Float64Array;
  private _head = 0;
  private _count = 0;
  private _version = 0;
  private _epochGeneration = 0;
  private _totalAppended = 0;
  private _droppedCount = 0;

  constructor(capacity: number = OSCILLOSCOPE_CAPACITY) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError(`Invalid oscilloscope capacity: ${capacity}`);
    }
    this.capacity = capacity;
    this.storage = new Float64Array(capacity * OSCILLOSCOPE_SAMPLE_STRIDE);
  }

  get count(): number {
    return this._count;
  }

  get head(): number {
    return this._head;
  }

  /** Monotonic version incremented on every write/clear/load. */
  get version(): number {
    return this._version;
  }

  /** Monotonic generation incremented on full clear/reset/loadSeries. */
  get epochGeneration(): number {
    return this._epochGeneration;
  }

  /** Total samples appended since the last reset/load. */
  get totalAppended(): number {
    return this._totalAppended;
  }

  /** Count of oldest samples evicted after exceeding ring capacity. */
  get droppedCount(): number {
    return this._droppedCount;
  }

  get words(): Float64Array {
    return this.storage;
  }

  get firstTime(): number {
    if (this._count === 0) return 0;
    const t = this.storage[this._head * OSCILLOSCOPE_SAMPLE_STRIDE + O.t]!;
    return Number.isFinite(t) ? t : 0;
  }

  get lastTime(): number {
    if (this._count === 0) return 0;
    const slot = (this._head + this._count - 1) % this.capacity;
    const t = this.storage[slot * OSCILLOSCOPE_SAMPLE_STRIDE + O.t]!;
    return Number.isFinite(t) ? t : 0;
  }

  get durationSec(): number {
    if (this._count <= 1) return 0;
    const span = this.lastTime - this.firstTime;
    return Number.isFinite(span) && span > 0 ? span : (this._count - 1) * OSCILLOSCOPE_SAMPLE_DT;
  }

  clear(): void {
    this._head = 0;
    this._count = 0;
    this._totalAppended = 0;
    this._droppedCount = 0;
    this._epochGeneration += 1;
    this._version += 1;
  }

  /**
   * Zero-allocation batch append of packed 72-f64 telemetry samples.
   * When `reset` is true, clears the ring before appending.
   */
  appendBatch(words: Float64Array, sampleCount?: number, reset = false): number {
    const maxSamplesInWords = Math.floor(words.length / OSCILLOSCOPE_SAMPLE_STRIDE);
    const incoming = sampleCount === undefined
      ? maxSamplesInWords
      : Math.max(0, Math.min(Math.trunc(sampleCount), maxSamplesInWords));

    if (reset) {
      this._head = 0;
      this._count = 0;
      this._totalAppended = 0;
      this._droppedCount = 0;
      this._epochGeneration += 1;
      if (incoming === 0) {
        this._version += 1;
        return 0;
      }
    }

    if (incoming === 0) return 0;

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

    const srcOffset1 = srcStartSample * OSCILLOSCOPE_SAMPLE_STRIDE;
    const dstOffset1 = tail * OSCILLOSCOPE_SAMPLE_STRIDE;
    this.storage.set(
      words.subarray(srcOffset1, srcOffset1 + firstChunk * OSCILLOSCOPE_SAMPLE_STRIDE),
      dstOffset1,
    );

    if (secondChunk > 0) {
      const srcOffset2 = (srcStartSample + firstChunk) * OSCILLOSCOPE_SAMPLE_STRIDE;
      this.storage.set(
        words.subarray(srcOffset2, srcOffset2 + secondChunk * OSCILLOSCOPE_SAMPLE_STRIDE),
        0,
      );
    }

    this._count += copySamples;
    this._totalAppended += incoming;
    this._version += 1;
    return incoming;
  }

  loadSeries(words: Float64Array, sampleCount?: number): number {
    return this.appendBatch(words, sampleCount, true);
  }

  /** Creates a linearized deep copy suitable for Pin A baseline snapshots. */
  cloneSnapshot(): OscilloscopeSeries {
    const snap = new OscilloscopeSeries(this.capacity);
    if (this._count === 0) return snap;
    const firstChunk = Math.min(this._count, this.capacity - this._head);
    const secondChunk = this._count - firstChunk;
    const headOffset = this._head * OSCILLOSCOPE_SAMPLE_STRIDE;
    snap.storage.set(
      this.storage.subarray(headOffset, headOffset + firstChunk * OSCILLOSCOPE_SAMPLE_STRIDE),
      0,
    );
    if (secondChunk > 0) {
      snap.storage.set(
        this.storage.subarray(0, secondChunk * OSCILLOSCOPE_SAMPLE_STRIDE),
        firstChunk * OSCILLOSCOPE_SAMPLE_STRIDE,
      );
    }
    snap._head = 0;
    snap._count = this._count;
    snap._totalAppended = this._count;
    snap._droppedCount = 0;
    snap._epochGeneration = 1;
    snap._version = 1;
    return snap;
  }

  /** Copies chronological samples into a newly allocated contiguous Float64Array. */
  toLinearWords(): Float64Array {
    const out = new Float64Array(this._count * OSCILLOSCOPE_SAMPLE_STRIDE);
    if (this._count === 0) return out;
    const firstChunk = Math.min(this._count, this.capacity - this._head);
    const secondChunk = this._count - firstChunk;
    const headOffset = this._head * OSCILLOSCOPE_SAMPLE_STRIDE;
    out.set(
      this.storage.subarray(headOffset, headOffset + firstChunk * OSCILLOSCOPE_SAMPLE_STRIDE),
      0,
    );
    if (secondChunk > 0) {
      out.set(
        this.storage.subarray(0, secondChunk * OSCILLOSCOPE_SAMPLE_STRIDE),
        firstChunk * OSCILLOSCOPE_SAMPLE_STRIDE,
      );
    }
    return out;
  }

  getSlotForIndex(index: number): number {
    const slot = this._head + index;
    return slot >= this.capacity ? slot - this.capacity : slot;
  }

  getWordOffsetForIndex(index: number): number {
    return this.getSlotForIndex(index) * OSCILLOSCOPE_SAMPLE_STRIDE;
  }

  getFieldAt(index: number, wordOffset: number): number {
    if (index < 0 || index >= this._count) return Number.NaN;
    return this.storage[this.getWordOffsetForIndex(index) + wordOffset]!;
  }

  getTimeAt(index: number): number {
    if (index < 0 || index >= this._count) return Number.NaN;
    const t = this.storage[this.getWordOffsetForIndex(index) + O.t]!;
    return Number.isFinite(t) ? t : index * OSCILLOSCOPE_SAMPLE_DT;
  }

  getRelativeTimeAt(index: number): number {
    if (index < 0 || index >= this._count) return Number.NaN;
    const t = this.getTimeAt(index);
    const dt = t - this.firstTime;
    return Number.isFinite(dt) && dt >= 0 ? dt : index * OSCILLOSCOPE_SAMPLE_DT;
  }

  getFlagsAt(index: number): number {
    if (index < 0 || index >= this._count) return 0;
    const f = this.storage[this.getWordOffsetForIndex(index) + O.flags]!;
    return Number.isFinite(f) ? Math.trunc(f) : 0;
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
    out.tRel = Number.isFinite(t - t0) && t >= t0 ? t - t0 : index * OSCILLOSCOPE_SAMPLE_DT;
    out.stepCount = s[base + O.step_count]!;
    out.segment = s[base + O.segment]!;
    out.flags = flags;
    out.bottomed = (flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0;
    out.lifted = (flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0;
    out.excitationActive = (flags & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE) !== 0;
    out.lockWheel = decodeTelemetrySampleLockWheel(flags);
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
    return true;
  }

  getSampleAt(index: number): TelemetrySampleView | null {
    if (index < 0 || index >= this._count) return null;
    const out = createEmptySampleView();
    this.readSampleAt(index, out);
    return out;
  }

  /**
   * Binary search for the nearest sample index by timestamp `t`.
   * Pass `{ relative: true }` to search in relative time `tRel = t - firstTime`.
   */
  findNearestIndexByTime(t: number, options?: { relative?: boolean }): number {
    const n = this._count;
    if (n === 0) return -1;
    if (n === 1) return 0;

    const target = options?.relative ? this.firstTime + t : t;
    const tFirst = this.getTimeAt(0);
    if (target <= tFirst) return 0;
    const tLast = this.getTimeAt(n - 1);
    if (target >= tLast) return n - 1;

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

  /**
   * Returns inclusive `[startIdx, endIdx]` covering `[minTRel, maxTRel]` padded
   * by 1 sample on each boundary so clipped lines enter/exit viewport cleanly.
   */
  findIndexRangeByRelTime(minTRel: number, maxTRel: number): [number, number] {
    const n = this._count;
    if (n === 0) return [0, -1];
    const t0 = this.firstTime;
    const loTarget = t0 + minTRel - 1e-9;
    const hiTarget = t0 + maxTRel + 1e-9;

    // Lower bound for loTarget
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

    // Upper bound for hiTarget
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

  getChannelReadoutAt(
    groupId: OscilloscopeChannelGroupId,
    sampleIndex: number,
    units: ForceUnit = 'N',
    baseline?: OscilloscopeSeries | null,
  ): ChannelCursorReadout | null {
    if (sampleIndex < 0 || sampleIndex >= this._count) return null;
    const group = OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
    const t = this.getTimeAt(sampleIndex);
    const tRel = this.getRelativeTimeAt(sampleIndex);
    const stepCount = this.getFieldAt(sampleIndex, O.step_count);
    const flags = this.getFlagsAt(sampleIndex);

    let baselineIdx = -1;
    if (baseline && baseline.count > 0) {
      const bDur = baseline.durationSec;
      if (tRel >= -OSCILLOSCOPE_SAMPLE_DT * 0.5 && tRel <= bDur + OSCILLOSCOPE_SAMPLE_DT * 0.5) {
        baselineIdx = baseline.findNearestIndexByRelTime(tRel);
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
      stepCount,
      bottomed: (flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0,
      lifted: (flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0,
      lockWheel: decodeTelemetrySampleLockWheel(flags),
      traces,
    };
  }
}
