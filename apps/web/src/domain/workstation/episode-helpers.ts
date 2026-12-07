import {
  EXCITATION_PROGRAM_LIMITS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  createNoDepartureDiagnosis,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  hasActiveExcitation,
  type ConditionV3,
  type DepartureDiagnosisV1,
  type EpisodeMode,
  type EpisodePlayState,
  type EpisodeStatus,
  type EpisodeTrackDataV1,
  type EpisodeTrackSpec,
  type ExcitationKind,
  type ExcitationProgramV1,
  type ExcitationSpec,
  type InputV3,
  type PiecewiseCurveV1,
  type StepHz,
} from '@fs01/protocol';
import {
  KEYPOINT_EVENT_PALETTE,
  MAX_KEYPOINT_ANCHORS,
  formatDepartureReason,
  type CornerFrictionSnapshot,
  type FrictionCirclesStateSnapshot,
  type KeypointAnchor,
  type OscilloscopeSeries,
} from '@fs01/oscilloscope';
import { EXCITATION_PRESET_BY_KIND } from '../persistence/defaults';
import { applyWheelDispatch } from './premapper-preview';

export const DEFAULT_DYNAMIC_SOLVE_DEBOUNCE_MS = 150 as const;

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

export interface ParametricExcitationSummary {
  readonly kind: ExcitationKind;
  readonly label: string;
  readonly durationS: number;
  readonly detail: string;
}

export function hasActiveLegacyExcitation(input: InputV3 | null | undefined): boolean {
  return Boolean(input && input.excitation !== null);
}

/**
 * Formats a concise human-readable summary for a legacy parametric `ExcitationSpec`
 * active on `input.excitation` (e.g. applied from a 2D heatmap sweep cell or cloned
 * from a legacy `.fs01replay` file).
 */
export function formatParametricExcitationSummary(
  excitation: ExcitationSpec | null | undefined,
  durationOverrideS?: number | null,
): ParametricExcitationSummary | null {
  if (!excitation) return null;
  const meta = EXCITATION_PRESET_BY_KIND[excitation.kind];
  const label = meta?.label ?? excitation.kind;
  const totalDur =
    durationOverrideS !== undefined && durationOverrideS !== null && Number.isFinite(durationOverrideS) && durationOverrideS > 0
      ? durationOverrideS
      : excitation.duration;
  const p = excitation.params;
  const parts: string[] = [];
  if (
    excitation.kind === 'kerbStrike'
    || excitation.kind === 'kerbSawtooth'
    || excitation.kind === 'aeroHighSpeedKerb'
  ) {
    parts.push(`${Math.round(p.amplitudeMm)} mm`);
    parts.push(p.side === 'right' ? '右侧' : '左侧');
    if (Number.isFinite(p.speedKph) && p.speedKph > 0) {
      parts.push(`${Math.round(p.speedKph)} km/h`);
    }
  } else if (excitation.kind === 'heaveSweep' || excitation.kind === 'rollWarp') {
    parts.push(`${Math.round(p.amplitudeMm)} mm`);
    parts.push(`${p.fStartHz.toFixed(1)}-${p.fEndHz.toFixed(1)} Hz`);
  } else if (
    excitation.kind === 'impulseHeave'
    || excitation.kind === 'impulseRoll'
    || excitation.kind === 'impulsePitch'
  ) {
    parts.push(`倍率 ${p.scale.toFixed(2)}×`);
  } else {
    if (p.brakePeak > 0) parts.push(`制动 ${(p.brakePeak * 100).toFixed(0)}%`);
    if (p.throttlePeak > 0) parts.push(`油门 ${(p.throttlePeak * 100).toFixed(0)}%`);
    if (Math.abs(p.steerDeg) > 1e-3) parts.push(`转向 ${p.steerDeg.toFixed(1)}°`);
    if (p.speedHold) parts.push('定速');
  }
  parts.push(`T=${totalDur.toFixed(2)}s`);
  return {
    kind: excitation.kind,
    label,
    durationS: totalDur,
    detail: parts.join(' · '),
  };
}

/**
 * Losslessly converts a legacy `InputV3.excitation` to an exact `ExcitationProgramV1`
 * ONLY when the Rust `curve.rs` evaluation is mathematically identical to `excitation.rs`
 * (`heaveSweep` and `rollWarp` with neutral manual controls, `startTime === 0`, non-looping,
 * and standard `0.6 s` tail). All other kinds (`kerbStrike`, `impulse*`, maneuvers, custom
 * durations) return `null` so the caller passes `input: { ...curInput, program: null }`
 * directly to `episodeSolverHost.solve` with zero physics drift.
 */
export function tryConvertLegacyExcitationToProgram(
  input: InputV3 | null | undefined,
  options?: { readonly durationOverrideS?: number | null },
): ExcitationProgramV1 | null {
  const exc = input?.excitation;
  if (!input || !exc) return null;
  if (exc.loop || Math.abs(exc.startTime) > 1e-9) return null;
  if (
    Math.abs(input.steerDeg) > 1e-9
    || Math.abs(input.throttle) > 1e-9
    || Math.abs(input.brake) > 1e-9
  ) {
    return null;
  }
  if (exc.kind !== 'heaveSweep' && exc.kind !== 'rollWarp') {
    return null;
  }

  const tailS = 0.6;
  const dur = exc.duration;
  const sweepDur = exc.params.sweepDuration;
  const amp = exc.params.amplitudeMm;
  const f0 = exc.params.fStartHz;
  const f1 = exc.params.fEndHz;
  if (
    !Number.isFinite(dur)
    || dur < EXCITATION_PROGRAM_LIMITS.minSpan
    || dur > EXCITATION_PROGRAM_LIMITS.maxSpan
    || !Number.isFinite(sweepDur)
    || sweepDur <= 1e-6
    || sweepDur > dur + 1e-9
    || !Number.isFinite(amp)
    || amp < EXCITATION_PROGRAM_LIMITS.roadMm[0]
    || amp > EXCITATION_PROGRAM_LIMITS.roadMm[1]
    || !Number.isFinite(f0)
    || f0 < 0
    || f0 > EXCITATION_PROGRAM_LIMITS.maxFreq
    || !Number.isFinite(f1)
    || f1 < 0
    || f1 > EXCITATION_PROGRAM_LIMITS.maxFreq
  ) {
    return null;
  }

  const override = options?.durationOverrideS;
  if (override !== undefined && override !== null && Number.isFinite(override)) {
    if (Math.abs(override - (dur + tailS)) > 1e-6) {
      return null;
    }
  }

  const keyframes = sweepDur < dur - 1e-6
    ? [{ x: 0, y: 0 }, { x: sweepDur, y: 0 }, { x: dur, y: 0 }]
    : [{ x: 0, y: 0 }, { x: dur, y: 0 }];
  const segments: PiecewiseCurveV1['segments'] = sweepDur < dur - 1e-6
    ? [{ kind: 'chirp', amplitude: amp, freqStart: f0, freqEnd: f1 }, { kind: 'linear' }]
    : [{ kind: 'chirp', amplitude: amp, freqStart: f0, freqEnd: f1 }];
  const baseCurve: PiecewiseCurveV1 = {
    keyframes,
    segments,
    clampOutside: true,
  };
  const dispatchMode = exc.kind === 'rollWarp' ? 'antiPhase' : 'all';
  return {
    version: 1,
    domain: 'time_t',
    startTime: null,
    span: dur,
    tailDurationS: tailS,
    road: {
      dispatchMode,
      corners: applyWheelDispatch(baseCurve, dispatchMode, 0, EXCITATION_PROGRAM_LIMITS.roadMm),
    },
    grip: null,
    aero: null,
    driver: null,
  };
}

/**
 * Produces a deterministic canonical string fingerprint of all physical inputs
 * to State Machine A (`tracks[1..4](SpecV3 + SetupV3) + ConditionV3 + ExcitationProgramV1/InputV3 + stepHz + seed`).
 * Pure State Machine B observer settings (`view`, `graphics`, camera, overlays) are strictly excluded.
 */
export function computeExperimentFingerprint(params: {
  readonly tracks: readonly EpisodeTrackSpec[];
  readonly condition: ConditionV3;
  readonly program: ExcitationProgramV1 | null;
  readonly input?: InputV3 | null;
  readonly durationS?: number | null;
  readonly stepHz: StepHz;
  readonly seed: number;
}): string {
  const effectiveProgram = hasActiveExcitation(params.program) ? params.program : null;
  const effectiveInput =
    effectiveProgram === null && hasActiveLegacyExcitation(params.input)
      ? { ...params.input!, program: null }
      : null;
  return JSON.stringify({
    tracks: params.tracks.map((t) => ({
      id: t.id,
      spec: t.spec,
      setup: t.setup,
    })),
    condition: { ...params.condition, venue: 'rig' },
    program: effectiveProgram,
    ...(effectiveInput !== null ? { input: effectiveInput } : {}),
    ...(params.durationS !== undefined && params.durationS !== null ? { durationS: params.durationS } : {}),
    stepHz: params.stepHz,
    seed: params.seed,
  });
}

export interface PostSolveCursorResolution {
  readonly cursorTimeS: number;
  readonly cursorSampleIndex: number;
  readonly playState: EpisodePlayState;
}

/**
 * Pure v0.10.0 cursor preservation & reset resolver applied when a solved
 * `EpisodeBundleV1` commits:
 * - `SteadyTrim` (`N = 1, T = 0`) always resolves to `t = 0`, `idx = 0`, `paused`.
 * - Explicit `resetCursor = true` resets to `t = 0`, `idx = 0` (`playing` iff `autoPlay`).
 * - When previously `paused`, preserves `t_next = min(t_prev, T_new)` snapped to the
 *   nearest `sampleHz` sample in place so causal parameter comparisons stay aligned.
 * - When previously `playing`, clamps to `[0, T_new]` and auto-pauses at `T_new` unless `loop`.
 */
export function resolvePostSolveCursor(params: {
  readonly mode: EpisodeMode;
  readonly sampleCount: number;
  readonly sampleHz: number;
  readonly totalDurationS: number;
  readonly prevPlayState: EpisodePlayState;
  readonly prevCursorTimeS: number;
  readonly loop: boolean;
  readonly resetCursor: boolean;
  readonly autoPlay?: boolean;
}): PostSolveCursorResolution {
  const safeCount = Math.max(0, Math.trunc(params.sampleCount));
  const safeHz = Number.isFinite(params.sampleHz) && params.sampleHz > 0 ? params.sampleHz : 100;
  const derivedDuration = safeCount > 1 ? (safeCount - 1) / safeHz : 0;
  const maxDuration = Number.isFinite(params.totalDurationS) && params.totalDurationS >= 0
    ? Math.max(0, Math.min(params.totalDurationS, derivedDuration > 0 ? Math.max(params.totalDurationS, derivedDuration) : params.totalDurationS))
    : derivedDuration;

  if (params.mode === 'steady_trim' || safeCount <= 1 || maxDuration <= 0) {
    return {
      cursorTimeS: 0,
      cursorSampleIndex: 0,
      playState: 'paused',
    };
  }

  if (params.resetCursor) {
    return {
      cursorTimeS: 0,
      cursorSampleIndex: 0,
      playState: params.autoPlay ? 'playing' : 'paused',
    };
  }

  const prevT = Number.isFinite(params.prevCursorTimeS) ? Math.max(0, params.prevCursorTimeS) : 0;
  const clampedT = clamp(prevT, 0, maxDuration);

  if (params.prevPlayState === 'paused') {
    const snappedIdx = clamp(Math.round(clampedT * safeHz), 0, safeCount - 1);
    const snappedT = clamp(snappedIdx / safeHz, 0, maxDuration);
    return {
      cursorTimeS: snappedT,
      cursorSampleIndex: snappedIdx,
      playState: 'paused',
    };
  }

  const idx = clamp(Math.round(clampedT * safeHz), 0, safeCount - 1);
  if (clampedT >= maxDuration - 1e-9 && !params.loop) {
    return {
      cursorTimeS: maxDuration,
      cursorSampleIndex: safeCount - 1,
      playState: 'paused',
    };
  }
  return {
    cursorTimeS: clampedT,
    cursorSampleIndex: idx,
    playState: 'playing',
  };
}

/**
 * Builds a `FrictionCirclesStateSnapshot` from `MultiTrackCursorReadout.frictionCorners`
 * so headless stores (without a mounted WebGL2 friction canvas) still expose exact
 * synchronized 2×2 corner friction telemetry.
 */
export function buildFrictionSnapshotFromCorners(
  corners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ] | null,
  simTime: number,
  defaultRefPeakN = 4500,
): FrictionCirclesStateSnapshot | null {
  if (!corners) return null;
  let maxFmax = 0;
  for (let i = 0; i < 4; i += 1) {
    const f = corners[i]!.fMax;
    if (Number.isFinite(f) && f > maxFmax) maxFmax = f;
  }
  const fRefN = maxFmax > defaultRefPeakN * 0.92
    ? Math.max(defaultRefPeakN, Math.ceil((maxFmax * 1.15) / 500) * 500)
    : defaultRefPeakN;
  return {
    corners,
    fRefN,
    simTime: Number.isFinite(simTime) ? simTime : 0,
    trailCounts: [1, 1, 1, 1],
  };
}

/**
 * Scans an `OscilloscopeSeries` (flat-backed or ring-backed) for the earliest
 * departure event and returns a normalized `DepartureDiagnosisV1`.
 */
export function extractDepartureFromSeries(
  series: OscilloscopeSeries | null,
): DepartureDiagnosisV1 {
  if (!series || series.count === 0) return createNoDepartureDiagnosis();
  const O = TELEMETRY_SAMPLE_V6_OFFSETS;
  const stride = series.sampleStride;
  const cap = series.capacity;
  const head = series.head;
  const words = series.words;

  for (let i = 0; i < series.count; i += 1) {
    const slot = head + i;
    const base = (slot >= cap ? slot - cap : slot) * stride;
    const flags = words[base + O.flags]!;
    const kind = decodeTelemetrySampleDepartureKind(flags);
    if (kind !== 'none') {
      const wheel = decodeTelemetrySampleLockWheel(flags);
      const t = series.getRelativeTimeAt(i);
      const x = words[base + O.pos_x_m]!;
      return {
        kind,
        triggerTimeS: Number.isFinite(t) ? t : null,
        triggerDistanceM: Number.isFinite(x) ? x : null,
        wheel,
        reason: formatDepartureReason(kind, wheel),
        detail: `t=${t.toFixed(2)}s`,
      };
    }
  }
  return createNoDepartureDiagnosis();
}

/**
 * Authoritative SIM-05 departure diagnosis resolver:
 * - While `status === 'solving'` (progressive streaming preview): returns a clearly marked
 *   transient preview scan from partial samples.
 * - Whenever `status !== 'solving'` and the focused solved/imported track carries a
 *   `ManeuverSummaryV1` (`track.summary !== null`): uses `track.summary.departure` verbatim
 *   so duration thresholds and priority (`spin > bottom > plough > lockup`) match Rust 1:1.
 * - Falls back to raw series scan ONLY when `track.summary` is absent (legacy mock solvers).
 */
export function resolveTrackDepartureDiagnosis(params: {
  readonly status: EpisodeStatus;
  readonly focusedTrack: Pick<EpisodeTrackDataV1, 'summary'> | null;
  readonly primarySeries: OscilloscopeSeries | null;
}): DepartureDiagnosisV1 {
  if (params.status === 'solving') {
    const preview = extractDepartureFromSeries(params.primarySeries);
    if (preview.kind === 'none') {
      return preview;
    }
    return {
      ...preview,
      reason: `[预览/瞬时] ${preview.reason}`,
      detail: preview.detail ? `瞬时预览 · ${preview.detail}` : '瞬时预览',
    };
  }

  if (params.focusedTrack?.summary) {
    const auth = params.focusedTrack.summary.departure;
    if (!auth || auth.kind === 'none') {
      return createNoDepartureDiagnosis();
    }
    const triggerTimeS =
      auth.triggerTimeS !== null && Number.isFinite(auth.triggerTimeS)
        ? auth.triggerTimeS
        : null;
    const triggerDistanceM =
      auth.triggerDistanceM !== null && Number.isFinite(auth.triggerDistanceM)
        ? auth.triggerDistanceM
        : null;
    return {
      kind: auth.kind,
      triggerTimeS,
      triggerDistanceM,
      wheel: auth.wheel ?? null,
      reason:
        auth.reason && auth.reason.trim().length > 0
          ? auth.reason
          : formatDepartureReason(auth.kind, auth.wheel ?? null),
      detail: auth.detail ?? (triggerTimeS !== null ? `t=${triggerTimeS.toFixed(2)}s` : null),
    };
  }

  return extractDepartureFromSeries(params.primarySeries);
}

/**
 * Reconciles top-level keypoint anchors against an authoritative `track.summary.departure`
 * so clicking the top-bar departure lamp (`#departureLamp`) jumps to the exact confirmed
 * `triggerTimeS` sample (and never jumps to a sub-threshold transient flag).
 */
export function reconcileDepartureKeypoints(
  anchors: readonly KeypointAnchor[],
  departure: DepartureDiagnosisV1,
  primarySeries: OscilloscopeSeries | null,
  aligned: boolean,
): readonly KeypointAnchor[] {
  const nonDeparture = anchors.filter((a) => a.kind !== 'departure');
  if (departure.kind === 'none' || !primarySeries || primarySeries.count === 0) {
    return nonDeparture;
  }

  let sampleIndex = 0;
  if (departure.triggerTimeS !== null && Number.isFinite(departure.triggerTimeS)) {
    const relFromAbs = departure.triggerTimeS - primarySeries.firstTime;
    const queryRel = relFromAbs >= -1e-6 ? relFromAbs : Math.max(0, departure.triggerTimeS);
    const nearest = primarySeries.findNearestIndexByRelTime(queryRel);
    sampleIndex = nearest >= 0 ? clamp(nearest, 0, primarySeries.count - 1) : 0;
  }

  const timeSec = aligned
    ? primarySeries.getAlignedTimeAt(sampleIndex)
    : primarySeries.getRelativeTimeAt(sampleIndex);
  const simTimeSec = primarySeries.getTimeAt(sampleIndex);
  const label = formatDepartureReason(departure.kind, departure.wheel);
  const distText =
    departure.triggerDistanceM !== null && Number.isFinite(departure.triggerDistanceM)
      ? ` · d=${departure.triggerDistanceM.toFixed(1)}m`
      : '';
  const departureAnchor: KeypointAnchor = {
    id: `departure-auth-${sampleIndex}`,
    kind: 'departure',
    priority: 100,
    sampleIndex,
    timeSec,
    simTimeSec,
    value: 0,
    unit: '',
    symbol: '⚠',
    label,
    detail: `t=${simTimeSec.toFixed(2)}s${distText}`,
    color: KEYPOINT_EVENT_PALETTE.departureFlag,
    departureKind: departure.kind,
    wheel: departure.wheel,
    normX: 0,
    normY: 0,
    screenX: 0,
    screenY: 0,
    calloutX: 0,
    calloutY: 0,
    calloutRow: 0,
  };

  return [departureAnchor, ...nonDeparture].slice(0, MAX_KEYPOINT_ANCHORS);
}
