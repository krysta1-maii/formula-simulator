import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  createNoDepartureDiagnosis,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  hasActiveExcitation,
  type ConditionV3,
  type DepartureDiagnosisV1,
  type EpisodeMode,
  type EpisodePlayState,
  type EpisodeTrackSpec,
  type ExcitationProgramV1,
  type StepHz,
} from '@fs01/protocol';
import {
  formatDepartureReason,
  type CornerFrictionSnapshot,
  type FrictionCirclesStateSnapshot,
  type OscilloscopeSeries,
} from '@fs01/oscilloscope';

export const DEFAULT_DYNAMIC_SOLVE_DEBOUNCE_MS = 150 as const;

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * Produces a deterministic canonical string fingerprint of all physical inputs
 * to State Machine A (`tracks[1..4](SpecV3 + SetupV3) + ConditionV3 + ExcitationProgramV1 | null + stepHz + seed`).
 * Pure State Machine B observer settings (`view`, `graphics`, camera, overlays) are strictly excluded.
 */
export function computeExperimentFingerprint(params: {
  readonly tracks: readonly EpisodeTrackSpec[];
  readonly condition: ConditionV3;
  readonly program: ExcitationProgramV1 | null;
  readonly stepHz: StepHz;
  readonly seed: number;
}): string {
  const effectiveProgram = hasActiveExcitation(params.program) ? params.program : null;
  return JSON.stringify({
    tracks: params.tracks.map((t) => ({
      id: t.id,
      spec: t.spec,
      setup: t.setup,
    })),
    condition: { ...params.condition, venue: 'rig' },
    program: effectiveProgram,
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
