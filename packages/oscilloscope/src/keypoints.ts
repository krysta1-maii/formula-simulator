import {
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  asAlignedViewTimeSec,
  asSimTimeSec,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  type AlignedViewTimeSec,
  type DepartureKind,
  type PlaybackStateV1,
  type SimTimeSec,
  type TelemetryLockWheel,
} from '@fs01/protocol';
import {
  GRAVITY_MPS2,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CORNER_KEYS,
  type ChannelTraceDef,
  type ForceUnit,
  type OscilloscopeChannelGroupId,
  type OscilloscopeSeries,
} from './series';
import {
  KEYPOINT_EVENT_PALETTE,
} from './palette';
import {
  timeToNormX,
  valueToNormY,
  type WaveformPlotRect,
  type WaveformViewportSnapshot,
} from './waveform';

export const MAX_KEYPOINT_ANCHORS = 5 as const;
export const EVENT_FLAG_TIME_TOLERANCE_S = 0.005 as const;

export interface KeypointPlaybackContext {
  readonly paused: boolean;
  readonly cursorTimeSec: number | null;
  readonly suspended?: boolean;
  readonly toleranceSec?: number;
}

export type KeypointAlignmentInput =
  | KeypointPlaybackContext
  | Pick<PlaybackStateV1, 'mode' | 'cursorTimeS' | 'suspended'>;

export type StateBandKind = 'bottoming' | 'lifted' | 'lockup' | 'departure';

export interface StateBandAnnotation {
  readonly id: string;
  readonly kind: StateBandKind;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startTimeSec: number;
  readonly endTimeSec: number;
  readonly durationMs: number;
  readonly normX0: number;
  readonly normX1: number;
  readonly screenX0: number;
  readonly screenX1: number;
  readonly color: string;
  readonly label: string;
  readonly detail: string | null;
}

export type KeypointAnchorKind =
  | 'departure'
  | 'first_lockup'
  | 'min_ride_height'
  | 'peak_load'
  | 'step_delay'
  | 'step_overshoot'
  | 'step_settling'
  | 'channel_peak';

export interface KeypointAnchor {
  readonly id: string;
  readonly kind: KeypointAnchorKind;
  readonly priority: number;
  readonly sampleIndex: number;
  readonly timeSec: AlignedViewTimeSec;
  readonly simTimeSec: SimTimeSec;
  readonly value: number;
  readonly unit: string;
  readonly symbol: string;
  readonly label: string;
  readonly detail: string;
  readonly color: string;
  readonly departureKind?: DepartureKind | undefined;
  readonly wheel?: TelemetryLockWheel | undefined;
  readonly normX: number;
  readonly normY: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly calloutX: number;
  readonly calloutY: number;
  readonly calloutRow: number;
  readonly active?: boolean;
}

export interface StepResponseMetrics {
  readonly signal: 'yaw_rate' | 'heave';
  readonly stepStartIndex: number;
  readonly stepStartTimeSec: number;
  readonly steadyValue: number;
  readonly delayMs: number;
  readonly delayIndex: number;
  readonly delayTimeSec: number;
  readonly overshootPct: number;
  readonly peakValue: number;
  readonly peakIndex: number;
  readonly peakTimeSec: number;
  readonly settled: boolean;
  readonly settlingMs: number | null;
  readonly settlingIndex: number | null;
  readonly settlingTimeSec: number | null;
}

export interface KeypointAnnotationResult {
  readonly channelGroupId: OscilloscopeChannelGroupId;
  readonly stateBands: readonly StateBandAnnotation[];
  readonly anchors: readonly KeypointAnchor[];
  readonly stepResponse: StepResponseMetrics | null;
  readonly departureDetected: boolean;
  readonly primaryDepartureKind: DepartureKind;
}

export interface KeypointAnnotationOptions {
  readonly channelGroupId?: OscilloscopeChannelGroupId;
  readonly viewport?: Pick<
    WaveformViewportSnapshot,
    'viewStartSec' | 'viewWindowSec' | 'yMin' | 'yMax' | 'plotRect' | 'alignToExcitationTrigger'
  > | undefined;
  readonly units?: ForceUnit;
  readonly aligned?: boolean;
  readonly maxAnchors?: number;
  readonly minHorizontalGapPx?: number;
  readonly includeOutOfView?: boolean;
  readonly playback?: Pick<PlaybackStateV1, 'mode' | 'cursorTimeS' | 'suspended'> | null;
  readonly playbackPaused?: boolean;
  readonly cursorTimeSec?: number | null;
  readonly suspended?: boolean;
  readonly flagAlignmentToleranceSec?: number;
}

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

const DEFAULT_PLOT_RECT: WaveformPlotRect = Object.freeze({
  x: 44,
  y: 10,
  width: 586,
  height: 168,
});

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function isKeypointFlagAligned(
  flagTimeSec: SimTimeSec,
  context: KeypointAlignmentInput | null | undefined,
  toleranceOverrideSec?: number,
): boolean {
  if (!context || !Number.isFinite(flagTimeSec)) return false;
  const suspended = Boolean(context.suspended);
  if (suspended) return false;
  const paused = 'mode' in context ? context.mode === 'paused' : context.paused;
  if (!paused) return false;
  const cursorTimeSec = 'cursorTimeS' in context ? context.cursorTimeS : context.cursorTimeSec;
  if (cursorTimeSec === null || !Number.isFinite(cursorTimeSec)) return false;
  const rawTol = toleranceOverrideSec !== undefined
    ? toleranceOverrideSec
    : ('toleranceSec' in context && context.toleranceSec !== undefined
      ? context.toleranceSec
      : EVENT_FLAG_TIME_TOLERANCE_S);
  const toleranceSec = Number.isFinite(rawTol) && rawTol > 0 ? rawTol : EVENT_FLAG_TIME_TOLERANCE_S;
  return Math.abs(cursorTimeSec - flagTimeSec) < toleranceSec;
}

export function evaluateKeypointFlagHighlights(
  anchors: readonly KeypointAnchor[],
  context: KeypointAlignmentInput | null | undefined,
  toleranceOverrideSec?: number,
): KeypointAnchor[] {
  return anchors.map((anchor) => ({
    ...anchor,
    active: isKeypointFlagAligned(anchor.simTimeSec, context, toleranceOverrideSec),
  }));
}

function resolveAlignmentContext(options: {
  readonly playback?: Pick<PlaybackStateV1, 'mode' | 'cursorTimeS' | 'suspended'> | null;
  readonly playbackPaused?: boolean;
  readonly cursorTimeSec?: number | null;
  readonly suspended?: boolean;
  readonly flagAlignmentToleranceSec?: number;
}): KeypointPlaybackContext | null {
  const pb = options.playback;
  const paused = options.playbackPaused !== undefined
    ? options.playbackPaused
    : (pb ? pb.mode === 'paused' : false);
  const cursorTimeSec = options.cursorTimeSec !== undefined
    ? options.cursorTimeSec
    : (pb ? pb.cursorTimeS : null);
  const suspended = options.suspended !== undefined
    ? options.suspended
    : (pb ? pb.suspended : false);
  if (cursorTimeSec === null || !Number.isFinite(cursorTimeSec)) return null;
  return {
    paused,
    cursorTimeSec,
    suspended,
    toleranceSec: options.flagAlignmentToleranceSec ?? EVENT_FLAG_TIME_TOLERANCE_S,
  };
}

export function formatDepartureReason(
  kind: DepartureKind,
  wheel: TelemetryLockWheel = null,
): string {
  switch (kind) {
    case 'wheel_lockup':
      return wheel ? `Wheel Lockup (${wheel}) / 车轮抱死` : 'Wheel Lockup / 车轮抱死';
    case 'rear_oversteer_spin':
      return 'Rear Oversteer Spin / 后轴侧滑甩尾';
    case 'front_understeer_plough':
      return 'Front Understeer Plough / 前轮推头失控';
    case 'bottoming_instability':
      return 'Bottoming Instability / 触底失稳';
    default:
      return '';
  }
}

function getSeriesTime(
  series: OscilloscopeSeries,
  index: number,
  aligned: boolean,
): AlignedViewTimeSec {
  return asAlignedViewTimeSec(
    aligned ? series.getAlignedTimeAt(index) : series.getRelativeTimeAt(index),
  );
}

export function analyzeStepResponse(
  series: OscilloscopeSeries,
  options?: { aligned?: boolean },
): StepResponseMetrics | null {
  const n = series.count;
  if (n < 12) return null;
  const aligned = options?.aligned ?? false;

  let steerStepIdx = -1;
  let initialQuietSteer = false;
  for (let i = 0; i < n; i += 1) {
    const steer = series.getFieldAt(i, O.steer_deg);
    if (!Number.isFinite(steer)) continue;
    if (Math.abs(steer) < 0.5) {
      initialQuietSteer = true;
    } else if (Math.abs(steer) >= 1.5) {
      if (initialQuietSteer || i >= 1) {
        steerStepIdx = i;
        break;
      }
    }
  }

  let signal: 'yaw_rate' | 'heave' | null = null;
  let stepStartIdx = -1;
  let wordOffset = O.yaw_rate_deg;
  let baselineVal = 0;

  if (steerStepIdx >= 0 && n - steerStepIdx >= 8) {
    signal = 'yaw_rate';
    stepStartIdx = steerStepIdx;
    wordOffset = O.yaw_rate_deg;
    const pre = series.getFieldAt(Math.max(0, steerStepIdx - 1), wordOffset);
    baselineVal = Number.isFinite(pre) ? pre : 0;
  } else {
    let roadStepIdx = -1;
    for (let i = 1; i < n; i += 1) {
      const flags = series.getFlagsAt(i);
      const prevFlags = series.getFlagsAt(i - 1);
      const excRising = (flags & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE) !== 0
        && (prevFlags & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE) === 0;
      let cornerStep = false;
      for (let c = 0; c < 4; c += 1) {
        const r0 = series.getFieldAt(i, O.road_mm + c);
        const rPrev = series.getFieldAt(i - 1, O.road_mm + c);
        if (Number.isFinite(r0) && Number.isFinite(rPrev) && Math.abs(r0 - rPrev) >= 2.0) {
          cornerStep = true;
          break;
        }
      }
      if (excRising || cornerStep) {
        roadStepIdx = i;
        break;
      }
    }
    if (roadStepIdx >= 0 && n - roadStepIdx >= 8) {
      signal = 'heave';
      stepStartIdx = roadStepIdx;
      wordOffset = O.heave_mm;
      const pre = series.getFieldAt(Math.max(0, roadStepIdx - 1), wordOffset);
      baselineVal = Number.isFinite(pre) ? pre : 0;
    }
  }

  if (!signal || stepStartIdx < 0) return null;

  const postLen = n - stepStartIdx;
  const tailCount = Math.max(4, Math.floor(postLen * 0.25));
  let steadySum = 0;
  let steadyValid = 0;
  for (let i = n - tailCount; i < n; i += 1) {
    const v = series.getFieldAt(i, wordOffset);
    if (Number.isFinite(v)) {
      steadySum += v - baselineVal;
      steadyValid += 1;
    }
  }
  if (steadyValid === 0) return null;
  const steadyDelta = steadySum / steadyValid;
  const absSteady = Math.abs(steadyDelta);
  const minThreshold = signal === 'yaw_rate' ? 2.0 : 1.0;
  if (absSteady < minThreshold) return null;

  const dir = steadyDelta >= 0 ? 1 : -1;
  const stepStartT = getSeriesTime(series, stepStartIdx, aligned);

  let delayIdx = -1;
  let peakDelta = Number.NEGATIVE_INFINITY;
  let peakIdx = stepStartIdx;
  let lastOutOfBandIdx = stepStartIdx;
  const bandTol = absSteady * 0.05;

  for (let i = stepStartIdx; i < n; i += 1) {
    const raw = series.getFieldAt(i, wordOffset);
    if (!Number.isFinite(raw)) continue;
    const d = (raw - baselineVal) * dir;
    if (delayIdx < 0 && d >= absSteady * 0.5) {
      delayIdx = i;
    }
    if (d > peakDelta) {
      peakDelta = d;
      peakIdx = i;
    }
    if (Math.abs(d - absSteady) > bandTol) {
      lastOutOfBandIdx = i;
    }
  }

  if (delayIdx < 0) return null;

  const settled = lastOutOfBandIdx < n - 1;
  const settlingIdx = settled ? lastOutOfBandIdx + 1 : null;
  const delayT = getSeriesTime(series, delayIdx, aligned);
  const peakT = getSeriesTime(series, peakIdx, aligned);
  const settlingT = settlingIdx !== null ? getSeriesTime(series, settlingIdx, aligned) : null;
  const overshootPct = Math.max(0, ((peakDelta - absSteady) / absSteady) * 100);

  return {
    signal,
    stepStartIndex: stepStartIdx,
    stepStartTimeSec: stepStartT,
    steadyValue: baselineVal + steadyDelta,
    delayMs: Math.max(0, (delayT - stepStartT) * 1000),
    delayIndex: delayIdx,
    delayTimeSec: delayT,
    overshootPct,
    peakValue: baselineVal + peakDelta * dir,
    peakIndex: peakIdx,
    peakTimeSec: peakT,
    settled,
    settlingMs: settlingT !== null ? Math.max(0, (settlingT - stepStartT) * 1000) : null,
    settlingIndex: settlingIdx,
    settlingTimeSec: settlingT,
  };
}

export function detectKeypointsAndBands(
  series: OscilloscopeSeries | null,
  options: KeypointAnnotationOptions = {},
): KeypointAnnotationResult {
  const channelGroupId = options.channelGroupId ?? 'loads';
  const empty: KeypointAnnotationResult = {
    channelGroupId,
    stateBands: [],
    anchors: [],
    stepResponse: null,
    departureDetected: false,
    primaryDepartureKind: 'none',
  };
  if (!series || series.count === 0) return empty;

  const aligned = options.aligned ?? options.viewport?.alignToExcitationTrigger ?? false;
  const units = options.units ?? 'N';
  const maxAnchors = clamp(Math.trunc(options.maxAnchors ?? MAX_KEYPOINT_ANCHORS), 1, MAX_KEYPOINT_ANCHORS);
  const minHorizontalGapPx = Math.max(16, options.minHorizontalGapPx ?? 72);
  const includeOutOfView = options.includeOutOfView ?? false;

  const plotRect = options.viewport?.plotRect ?? DEFAULT_PLOT_RECT;
  const defaultMinT = aligned ? series.alignedFirstTime : 0;
  const defaultSpan = Math.max(0.5, series.durationSec);
  const rawViewStart = options.viewport?.viewStartSec;
  const rawViewWin = options.viewport?.viewWindowSec;
  const viewStartSec = rawViewStart !== undefined && Number.isFinite(rawViewStart) ? rawViewStart : defaultMinT;
  const viewWindowSec = rawViewWin !== undefined && Number.isFinite(rawViewWin) && rawViewWin > 1e-6
    ? rawViewWin
    : defaultSpan;
  const viewEndSec = viewStartSec + viewWindowSec;
  const rawYMin = options.viewport?.yMin;
  const rawYMax = options.viewport?.yMax;
  const yMin = rawYMin !== undefined && Number.isFinite(rawYMin) ? rawYMin : 0;
  const yMax = rawYMax !== undefined && Number.isFinite(rawYMax) && rawYMax > yMin ? rawYMax : yMin + 100;

  const n = series.count;
  const storage = series.words;
  const cap = series.capacity;
  const head = series.head;
  const stride = series.sampleStride;
  const group = OSCILLOSCOPE_CHANNEL_GROUPS[channelGroupId];

  const stateBands: StateBandAnnotation[] = [];
  let bottomStart = -1;
  let liftStart = -1;
  let lockStart = -1;
  let lockBandWheel: TelemetryLockWheel = null;
  let departStart = -1;
  let departBandKind: DepartureKind = 'none';
  let departBandWheel: TelemetryLockWheel = null;

  let firstDepartureIdx = -1;
  let firstDepartureKind: DepartureKind = 'none';
  let firstDepartureWheel: TelemetryLockWheel = null;

  let firstLockIdx = -1;
  let firstLockWheel: TelemetryLockWheel = null;
  let firstLockSpeedKph = 0;

  let minRhVal = Number.POSITIVE_INFINITY;
  let minRhIdx = -1;
  let minRhAxle: 'F' | 'R' = 'F';

  let peakLoadVal = Number.NEGATIVE_INFINITY;
  let peakLoadIdx = -1;
  let peakLoadCornerIdx = 0;

  const pushBand = (
    kind: StateBandKind,
    startIdx: number,
    endIdx: number,
    detail: string | null,
  ) => {
    const sampleDt = series.sampleDtSec;
    const startTimeSec = getSeriesTime(series, startIdx, aligned);
    const endTimeSec = getSeriesTime(series, endIdx, aligned) + sampleDt;
    if (!includeOutOfView && (endTimeSec < viewStartSec || startTimeSec > viewEndSec)) {
      return;
    }
    const nx0 = clamp(timeToNormX(startTimeSec, viewStartSec, viewWindowSec), 0, 1);
    const nx1 = clamp(timeToNormX(endTimeSec, viewStartSec, viewWindowSec), 0, 1);
    const screenX0 = plotRect.x + nx0 * plotRect.width;
    const screenX1 = Math.max(screenX0 + 1.5, plotRect.x + nx1 * plotRect.width);
    const color = kind === 'bottoming'
      ? KEYPOINT_EVENT_PALETTE.bottomingBand
      : kind === 'lifted'
        ? KEYPOINT_EVENT_PALETTE.liftedBand
        : kind === 'lockup'
          ? KEYPOINT_EVENT_PALETTE.lockupBand
          : KEYPOINT_EVENT_PALETTE.departureBand;
    const label = kind === 'bottoming'
      ? 'Bottoming / 触底'
      : kind === 'lifted'
        ? 'Wheel Lifted / 腾空'
        : kind === 'lockup'
          ? 'Lockup / 抱死'
          : 'Departed / 失控';

    stateBands.push({
      id: `${kind}-${startIdx}-${endIdx}`,
      kind,
      startIndex: startIdx,
      endIndex: endIdx,
      startTimeSec,
      endTimeSec,
      durationMs: Math.max(series.sampleDtSec * 1000, (endTimeSec - startTimeSec) * 1000),
      normX0: nx0,
      normX1: nx1,
      screenX0,
      screenX1,
      color,
      label,
      detail,
    });
  };

  for (let i = 0; i < n; i += 1) {
    const slot = head + i;
    const base = (slot >= cap ? slot - cap : slot) * stride;
    const rawFlags = storage[base + O.flags]!;
    const flags = Number.isFinite(rawFlags) ? Math.trunc(rawFlags) : 0;

    let minCornerGap = Number.POSITIVE_INFINITY;
    let minCornerLoad = Number.POSITIVE_INFINITY;
    let maxCornerLoad = Number.NEGATIVE_INFINITY;
    let maxCornerIdx = 0;
    for (let c = 0; c < 4; c += 1) {
      const gap = storage[base + O.rem_gap_mm + c]!;
      if (Number.isFinite(gap) && gap < minCornerGap) minCornerGap = gap;
      const load = storage[base + O.loads + c]!;
      if (Number.isFinite(load)) {
        if (load < minCornerLoad) minCornerLoad = load;
        if (load > maxCornerLoad) {
          maxCornerLoad = load;
          maxCornerIdx = c;
        }
      }
    }

    const isBottom = (flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0
      || (Number.isFinite(minCornerGap) && minCornerGap <= 0.05);
    const isLift = (flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0
      || (Number.isFinite(minCornerLoad) && minCornerLoad <= 1.0);
    const lockWheel = decodeTelemetrySampleLockWheel(flags);
    const isLock = lockWheel !== null;
    const departKind = decodeTelemetrySampleDepartureKind(flags);
    const isDepart = departKind !== 'none';

    if (isBottom && bottomStart < 0) bottomStart = i;
    else if (!isBottom && bottomStart >= 0) {
      pushBand('bottoming', bottomStart, i - 1, 'remGapMm = 0');
      bottomStart = -1;
    }

    if (isLift && liftStart < 0) liftStart = i;
    else if (!isLift && liftStart >= 0) {
      pushBand('lifted', liftStart, i - 1, 'Fz = 0');
      liftStart = -1;
    }

    if (isLock && lockStart < 0) {
      lockStart = i;
      lockBandWheel = lockWheel;
    } else if (!isLock && lockStart >= 0) {
      pushBand('lockup', lockStart, i - 1, lockBandWheel);
      lockStart = -1;
      lockBandWheel = null;
    }

    if (isDepart && departStart < 0) {
      departStart = i;
      departBandKind = departKind;
      departBandWheel = lockWheel;
    } else if (isDepart && departStart >= 0 && departBandWheel === null && lockWheel !== null) {
      departBandWheel = lockWheel;
    } else if (!isDepart && departStart >= 0) {
      pushBand('departure', departStart, i - 1, formatDepartureReason(departBandKind, departBandWheel));
      departStart = -1;
      departBandKind = 'none';
      departBandWheel = null;
    }

    const tView = getSeriesTime(series, i, aligned);
    const inView = includeOutOfView || (tView >= viewStartSec - 1e-6 && tView <= viewEndSec + 1e-6);

    if (isDepart && firstDepartureIdx < 0) {
      firstDepartureIdx = i;
      firstDepartureKind = departKind;
      firstDepartureWheel = lockWheel;
    }

    if (isLock && firstLockIdx < 0) {
      firstLockIdx = i;
      firstLockWheel = lockWheel;
      const spd = storage[base + O.speed_kph]!;
      firstLockSpeedKph = Number.isFinite(spd) ? spd : 0;
    }

    if (inView) {
      const rhF = storage[base + O.rh_f_mm]!;
      const rhR = storage[base + O.rh_r_mm]!;
      if (Number.isFinite(rhF) && rhF < minRhVal) {
        minRhVal = rhF;
        minRhIdx = i;
        minRhAxle = 'F';
      }
      if (Number.isFinite(rhR) && rhR < minRhVal) {
        minRhVal = rhR;
        minRhIdx = i;
        minRhAxle = 'R';
      }
      if (Number.isFinite(maxCornerLoad) && maxCornerLoad > peakLoadVal) {
        peakLoadVal = maxCornerLoad;
        peakLoadIdx = i;
        peakLoadCornerIdx = maxCornerIdx;
      }
    }
  }

  if (bottomStart >= 0) pushBand('bottoming', bottomStart, n - 1, 'remGapMm = 0');
  if (liftStart >= 0) pushBand('lifted', liftStart, n - 1, 'Fz = 0');
  if (lockStart >= 0) pushBand('lockup', lockStart, n - 1, lockBandWheel);
  if (departStart >= 0) pushBand('departure', departStart, n - 1, formatDepartureReason(departBandKind, departBandWheel));

  type RawCandidate = Omit<KeypointAnchor, 'normX' | 'normY' | 'screenX' | 'screenY' | 'calloutX' | 'calloutY' | 'calloutRow'> & {
    plotYValue?: number;
  };
  const candidates: RawCandidate[] = [];

  const getLanePlotYAt = (sampleIdx: number): number => {
    for (const trace of group.traces) {
      const v = series.getTracePlotValueAt(trace, sampleIdx, units);
      if (Number.isFinite(v)) return v;
    }
    return (yMin + yMax) * 0.5;
  };

  if (firstDepartureIdx >= 0 && firstDepartureKind !== 'none') {
    const reason = formatDepartureReason(firstDepartureKind, firstDepartureWheel);
    const spd = series.getFieldAt(firstDepartureIdx, O.speed_kph);
    candidates.push({
      id: `departure-${firstDepartureIdx}`,
      kind: 'departure',
      priority: 100,
      sampleIndex: firstDepartureIdx,
      timeSec: getSeriesTime(series, firstDepartureIdx, aligned),
      simTimeSec: asSimTimeSec(series.getTimeAt(firstDepartureIdx)),
      value: Number.isFinite(spd) ? spd : 0,
      unit: 'km/h',
      symbol: '⚠',
      label: `⚠ Departed: ${reason}`,
      detail: `Loss of Control (${firstDepartureKind}) @ ${Number.isFinite(spd) ? spd.toFixed(0) : '0'} km/h`,
      color: KEYPOINT_EVENT_PALETTE.departureFlag,
      departureKind: firstDepartureKind,
      wheel: firstDepartureWheel,
      plotYValue: getLanePlotYAt(firstDepartureIdx),
    });
  }

  if (firstLockIdx >= 0 && firstLockWheel !== null) {
    const sameAsDeparture = firstDepartureKind === 'wheel_lockup' && firstDepartureIdx === firstLockIdx;
    if (!sameAsDeparture) {
      candidates.push({
        id: `lockup-${firstLockIdx}`,
        kind: 'first_lockup',
        priority: 90,
        sampleIndex: firstLockIdx,
        timeSec: getSeriesTime(series, firstLockIdx, aligned),
        simTimeSec: asSimTimeSec(series.getTimeAt(firstLockIdx)),
        value: firstLockSpeedKph,
        unit: 'km/h',
        symbol: '★',
        label: `★ First Lockup ${firstLockWheel} (${firstLockSpeedKph.toFixed(0)} km/h)`,
        detail: `Wheel ${firstLockWheel} locked at ${firstLockSpeedKph.toFixed(1)} km/h`,
        color: KEYPOINT_EVENT_PALETTE.lockupFlag,
        wheel: firstLockWheel,
        plotYValue: getLanePlotYAt(firstLockIdx),
      });
    }
  }

  if (minRhIdx >= 0 && Number.isFinite(minRhVal)) {
    candidates.push({
      id: `min-rh-${minRhIdx}`,
      kind: 'min_ride_height',
      priority: 82,
      sampleIndex: minRhIdx,
      timeSec: getSeriesTime(series, minRhIdx, aligned),
      simTimeSec: asSimTimeSec(series.getTimeAt(minRhIdx)),
      value: minRhVal,
      unit: 'mm',
      symbol: '▼',
      label: `▼ Min Ride Height ${minRhVal.toFixed(1)} mm (${minRhAxle})`,
      detail: `${minRhAxle === 'F' ? 'Front' : 'Rear'} minimum ride height ${minRhVal.toFixed(2)} mm`,
      color: KEYPOINT_EVENT_PALETTE.minRideHeightFlag,
      plotYValue: channelGroupId === 'ride' || channelGroupId === 'gap' ? minRhVal : getLanePlotYAt(minRhIdx),
    });
  }

  if (peakLoadIdx >= 0 && Number.isFinite(peakLoadVal) && peakLoadVal > 0) {
    const corner = OSCILLOSCOPE_CORNER_KEYS[peakLoadCornerIdx]!;
    const displayVal = units === 'kg' ? peakLoadVal / GRAVITY_MPS2 : peakLoadVal;
    candidates.push({
      id: `peak-load-${peakLoadIdx}`,
      kind: 'peak_load',
      priority: 78,
      sampleIndex: peakLoadIdx,
      timeSec: getSeriesTime(series, peakLoadIdx, aligned),
      simTimeSec: asSimTimeSec(series.getTimeAt(peakLoadIdx)),
      value: displayVal,
      unit: units,
      symbol: '▲',
      label: `▲ Peak Load ${displayVal.toFixed(0)} ${units} (${corner})`,
      detail: `Corner ${corner} peak normal load ${displayVal.toFixed(1)} ${units}`,
      color: KEYPOINT_EVENT_PALETTE.peakLoadFlag,
      wheel: corner,
      plotYValue: channelGroupId === 'loads' ? displayVal : getLanePlotYAt(peakLoadIdx),
    });
  }

  const stepResponse = analyzeStepResponse(series, { aligned });
  if (stepResponse) {
    candidates.push({
      id: `step-delay-${stepResponse.delayIndex}`,
      kind: 'step_delay',
      priority: 66,
      sampleIndex: stepResponse.delayIndex,
      timeSec: asAlignedViewTimeSec(stepResponse.delayTimeSec),
      simTimeSec: asSimTimeSec(series.getTimeAt(stepResponse.delayIndex)),
      value: stepResponse.delayMs,
      unit: 'ms',
      symbol: '↦',
      label: `Delay ${stepResponse.delayMs.toFixed(0)} ms`,
      detail: `50% step response delay (${stepResponse.signal})`,
      color: KEYPOINT_EVENT_PALETTE.stepResponseFlag,
      plotYValue: getLanePlotYAt(stepResponse.delayIndex),
    });

    if (stepResponse.overshootPct >= 2.0) {
      candidates.push({
        id: `step-overshoot-${stepResponse.peakIndex}`,
        kind: 'step_overshoot',
        priority: 63,
        sampleIndex: stepResponse.peakIndex,
        timeSec: asAlignedViewTimeSec(stepResponse.peakTimeSec),
        simTimeSec: asSimTimeSec(series.getTimeAt(stepResponse.peakIndex)),
        value: stepResponse.overshootPct,
        unit: '%',
        symbol: '▲',
        label: `Overshoot +${stepResponse.overshootPct.toFixed(1)}%`,
        detail: `Peak ${stepResponse.peakValue.toFixed(2)} vs steady ${stepResponse.steadyValue.toFixed(2)}`,
        color: KEYPOINT_EVENT_PALETTE.stepResponseFlag,
        plotYValue: getLanePlotYAt(stepResponse.peakIndex),
      });
    }

    if (
      stepResponse.settled
      && stepResponse.settlingIndex !== null
      && stepResponse.settlingTimeSec !== null
      && stepResponse.settlingMs !== null
    ) {
      candidates.push({
        id: `step-settling-${stepResponse.settlingIndex}`,
        kind: 'step_settling',
        priority: 60,
        sampleIndex: stepResponse.settlingIndex,
        timeSec: asAlignedViewTimeSec(stepResponse.settlingTimeSec),
        simTimeSec: asSimTimeSec(series.getTimeAt(stepResponse.settlingIndex)),
        value: stepResponse.settlingMs,
        unit: 'ms',
        symbol: '◎',
        label: `Settling ${stepResponse.settlingMs.toFixed(0)} ms`,
        detail: `±5% settling time (${stepResponse.signal})`,
        color: KEYPOINT_EVENT_PALETTE.stepResponseFlag,
        plotYValue: getLanePlotYAt(stepResponse.settlingIndex),
      });
    }
  }

  let chanBestAbs = Number.NEGATIVE_INFINITY;
  let chanBestVal = 0;
  let chanBestIdx = -1;
  let chanBestTrace: ChannelTraceDef | null = null;
  let chanBestLabel = '';
  let chanBestUnit = group.unit;
  for (let i = 0; i < n; i += 1) {
    const tView = getSeriesTime(series, i, aligned);
    if (!includeOutOfView && (tView < viewStartSec - 1e-6 || tView > viewEndSec + 1e-6)) continue;
    for (const trace of group.traces) {
      const v = series.getTraceRawValueAt(trace, i, units);
      if (!Number.isFinite(v)) continue;
      const absV = Math.abs(v);
      if (absV > chanBestAbs) {
        chanBestAbs = absV;
        chanBestVal = v;
        chanBestIdx = i;
        chanBestTrace = trace;
        chanBestLabel = trace.label;
        chanBestUnit = trace.isForce ? units : trace.unit;
      }
    }
  }
  if (chanBestIdx >= 0 && chanBestTrace && Number.isFinite(chanBestVal)) {
    const plotY = series.getTracePlotValueAt(chanBestTrace, chanBestIdx, units);
    candidates.push({
      id: `channel-peak-${channelGroupId}-${chanBestIdx}`,
      kind: 'channel_peak',
      priority: 50,
      sampleIndex: chanBestIdx,
      timeSec: getSeriesTime(series, chanBestIdx, aligned),
      simTimeSec: asSimTimeSec(series.getTimeAt(chanBestIdx)),
      value: chanBestVal,
      unit: chanBestUnit,
      symbol: '◆',
      label: `◆ ${chanBestLabel} ${chanBestVal.toFixed(1)} ${chanBestUnit}`,
      detail: `Channel extremum in ${group.label}`,
      color: chanBestTrace.color,
      plotYValue: Number.isFinite(plotY) ? plotY : getLanePlotYAt(chanBestIdx),
    });
  }

  const visibleCandidates = candidates
    .filter((c) => includeOutOfView || (c.timeSec >= viewStartSec - 1e-6 && c.timeSec <= viewEndSec + 1e-6))
    .map((c) => {
      const normX = clamp(timeToNormX(c.timeSec, viewStartSec, viewWindowSec), 0, 1);
      const yVal = c.plotYValue ?? (yMin + yMax) * 0.5;
      const normY = clamp(valueToNormY(yVal, yMin, yMax), 0, 1);
      const screenX = plotRect.x + normX * plotRect.width;
      const screenY = plotRect.y + (1 - normY) * plotRect.height;
      return { ...c, normX, normY, screenX, screenY };
    })
    .sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.sampleIndex - b.sampleIndex));

  const picked: typeof visibleCandidates = [];
  for (const cand of visibleCandidates) {
    if (picked.length >= maxAnchors) break;
    const overlaps = picked.some((existing) => Math.abs(existing.screenX - cand.screenX) < minHorizontalGapPx);
    if (overlaps) continue;
    picked.push(cand);
  }

  picked.sort((a, b) => a.screenX - b.screenX);

  const alignmentContext = resolveAlignmentContext(options);

  const selected: KeypointAnchor[] = picked.map((cand, idx) => {
    const calloutRow = idx % 2;
    const calloutX = clamp(cand.screenX, plotRect.x + 8, plotRect.x + plotRect.width - 8);
    const calloutY = plotRect.y + 8 + calloutRow * 18;
    const active = isKeypointFlagAligned(cand.simTimeSec, alignmentContext);
    return {
      id: cand.id,
      kind: cand.kind,
      priority: cand.priority,
      sampleIndex: cand.sampleIndex,
      timeSec: cand.timeSec,
      simTimeSec: cand.simTimeSec,
      value: cand.value,
      unit: cand.unit,
      symbol: cand.symbol,
      label: cand.label,
      detail: cand.detail,
      color: cand.color,
      departureKind: cand.departureKind,
      wheel: cand.wheel,
      normX: cand.normX,
      normY: cand.normY,
      screenX: cand.screenX,
      screenY: cand.screenY,
      calloutX,
      calloutY,
      calloutRow,
      active,
    };
  });

  return {
    channelGroupId,
    stateBands,
    anchors: selected,
    stepResponse,
    departureDetected: firstDepartureKind !== 'none',
    primaryDepartureKind: firstDepartureKind,
  };
}

export interface NormalizeKeypointAnchorOptions {
  readonly viewport?: KeypointAnnotationOptions['viewport'];
  readonly aligned?: boolean;
  readonly dropOutOfBounds?: boolean;
  readonly playback?: Pick<PlaybackStateV1, 'mode' | 'cursorTimeS' | 'suspended'> | null;
  readonly playbackPaused?: boolean;
  readonly cursorTimeSec?: number | null;
  readonly suspended?: boolean;
  readonly flagAlignmentToleranceSec?: number;
}

export function normalizeKeypointAnchor(
  anchor: KeypointAnchor,
  series: OscilloscopeSeries | null,
  options: NormalizeKeypointAnchorOptions = {},
): KeypointAnchor | null {
  if (!series || series.count === 0) return null;
  const rawIdx = anchor.sampleIndex;
  if (
    options.dropOutOfBounds
    && (!Number.isFinite(rawIdx) || rawIdx < 0 || Math.round(rawIdx) >= series.count)
  ) {
    return null;
  }
  const safeIndex = Number.isFinite(rawIdx)
    ? clamp(Math.round(rawIdx), 0, series.count - 1)
    : 0;
  const aligned = options.aligned ?? options.viewport?.alignToExcitationTrigger ?? false;
  const timeSec = getSeriesTime(series, safeIndex, aligned);
  const simTimeSec = series.getTimeAt(safeIndex);

  const plotRect = options.viewport?.plotRect ?? DEFAULT_PLOT_RECT;
  const defaultMinT = aligned ? series.alignedFirstTime : 0;
  const defaultSpan = Math.max(0.5, series.durationSec);
  const rawStart = options.viewport?.viewStartSec;
  const rawWin = options.viewport?.viewWindowSec;
  const viewStartSec = rawStart !== undefined && Number.isFinite(rawStart) ? rawStart : defaultMinT;
  const viewWindowSec = rawWin !== undefined && Number.isFinite(rawWin) && rawWin > 1e-6
    ? rawWin
    : defaultSpan;

  const normX = clamp(timeToNormX(timeSec, viewStartSec, viewWindowSec), 0, 1);
  const normY = Number.isFinite(anchor.normY) ? clamp(anchor.normY, 0, 1) : 0.5;
  const screenX = plotRect.x + normX * plotRect.width;
  const screenY = plotRect.y + (1 - normY) * plotRect.height;
  const calloutX = clamp(screenX, plotRect.x + 8, plotRect.x + plotRect.width - 8);
  const calloutRow = Number.isFinite(anchor.calloutRow) ? Math.max(0, Math.trunc(anchor.calloutRow)) : 0;
  const calloutY = plotRect.y + 8 + (calloutRow % 2) * 18;

  const safeTimeSec = asAlignedViewTimeSec(Number.isFinite(timeSec) ? timeSec : 0);
  const safeSimTimeSec = asSimTimeSec(Number.isFinite(simTimeSec) ? simTimeSec : 0);
  const alignmentContext = resolveAlignmentContext(options);
  const active = isKeypointFlagAligned(safeSimTimeSec, alignmentContext);

  return {
    ...anchor,
    sampleIndex: safeIndex,
    timeSec: safeTimeSec,
    simTimeSec: safeSimTimeSec,
    value: Number.isFinite(anchor.value) ? anchor.value : 0,
    normX,
    normY,
    screenX,
    screenY,
    calloutX,
    calloutY,
    calloutRow,
    active,
  };
}

export function clampKeypointAnchors(
  anchors: readonly KeypointAnchor[],
  series: OscilloscopeSeries | null,
  options: NormalizeKeypointAnchorOptions = {},
): KeypointAnchor[] {
  if (!series || series.count === 0 || anchors.length === 0) return [];
  const out: KeypointAnchor[] = [];
  for (const anchor of anchors) {
    const normalized = normalizeKeypointAnchor(anchor, series, options);
    if (normalized) out.push(normalized);
  }
  return out;
}
