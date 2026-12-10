import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  createNoDepartureDiagnosis,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  hasActiveExcitation,
  toAlignedViewTimeSec,
  type BoundaryConditionV1,
  type DepartureDiagnosisV1,
  type DepartureKind,
  type EpisodeMode,
  type EpisodeStatus,
  type EpisodeTerminationKind,
  type EpisodeTrackDataV2,
  type EpisodeTrackSpec,
  type ExcitationFunctionsV1,
  type PlaybackMode,
  type SimTimeSec,
  type StepHz,
} from '@fs01/protocol';
import type {
  CornerFrictionSnapshot,
  FrictionCirclesStateSnapshot,
  KeypointFlagSnapshot,
} from '../ports/viewport';

export const MAX_KEYPOINT_FLAGS = 5 as const;
export const DEPARTURE_FLAG_COLOR = '#ff4d4f' as const;

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

export function formatDepartureReasonText(
  kind: DepartureKind,
  wheel: 'FL' | 'FR' | 'RL' | 'RR' | null = null,
): string {
  const wheelPrefix = wheel ? `${wheel} ` : '';
  switch (kind) {
    case 'wheel_lockup':
      return `${wheelPrefix}制动抱死`;
    case 'rear_oversteer_spin':
      return '后轴失稳甩尾';
    case 'front_understeer_plough':
      return '前轴严重推头';
    case 'bottoming_instability':
      return '底板触底失稳';
    default:
      return '';
  }
}

export function formatTerminationLabel(
  kind: EpisodeTerminationKind,
  settlingTimeS: number | null,
): string {
  switch (kind) {
    case 'steady_point':
      return '稳态配平';
    case 'settled':
      return settlingTimeS !== null && Number.isFinite(settlingTimeS)
        ? `已收敛 · t_settle=${settlingTimeS.toFixed(2)}s`
        : '已收敛';
    case 'stopped_and_settled':
      return settlingTimeS !== null && Number.isFinite(settlingTimeS)
        ? `刹停收敛 · t_settle=${settlingTimeS.toFixed(2)}s`
        : '刹停收敛';
    case 'departed_cutoff':
      return '失控终止';
    case 'unsettled_tail_cap':
      return '余振未收敛（欠阻尼）';
    case 'global_time_cap':
      return '达 60s 上限截断';
    case 'diverged':
      return '数值发散截断';
  }
}

export function computeExperimentFingerprint(params: {
  readonly tracks: readonly EpisodeTrackSpec[];
  readonly boundary: BoundaryConditionV1;
  readonly excitation: ExcitationFunctionsV1 | null;
  readonly stepHz: StepHz;
  readonly seed: number;
}): string {
  const effectiveExcitation = hasActiveExcitation(params.excitation) ? params.excitation : null;
  return JSON.stringify({
    tracks: params.tracks.map((t) => ({
      id: t.id,
      vehicle: t.vehicle,
      setup: t.setup,
    })),
    boundary: params.boundary,
    excitation: effectiveExcitation,
    stepHz: params.stepHz,
    seed: params.seed,
  });
}

export interface PostSolveCursorResolution {
  readonly cursorTimeS: number;
  readonly cursorSampleIndex: number;
  readonly mode: PlaybackMode;
}

export function resolvePostSolveCursor(params: {
  readonly episodeMode: EpisodeMode;
  readonly sampleCount: number;
  readonly sampleHz: number;
  readonly totalDurationS: number;
  readonly prevMode: PlaybackMode;
  readonly prevCursorTimeS: number;
  readonly loop: boolean;
  readonly resetCursor: boolean;
  readonly autoPlay?: boolean;
}): PostSolveCursorResolution {
  const safeCount = Math.max(0, Math.trunc(params.sampleCount));
  const safeHz = Number.isFinite(params.sampleHz) && params.sampleHz > 0 ? params.sampleHz : 100;
  const derivedDuration = safeCount > 1 ? (safeCount - 1) / safeHz : 0;
  const maxDuration = Number.isFinite(params.totalDurationS) && params.totalDurationS >= 0
    ? Math.max(0, params.totalDurationS)
    : derivedDuration;

  if (params.episodeMode === 'steady_trim' || safeCount <= 1 || maxDuration <= 0) {
    return {
      cursorTimeS: 0,
      cursorSampleIndex: 0,
      mode: 'paused',
    };
  }

  if (params.resetCursor) {
    return {
      cursorTimeS: 0,
      cursorSampleIndex: 0,
      mode: params.autoPlay ? 'playing' : 'paused',
    };
  }

  const prevT = Number.isFinite(params.prevCursorTimeS) ? Math.max(0, params.prevCursorTimeS) : 0;
  const clampedT = clamp(prevT, 0, maxDuration);

  if (params.prevMode === 'paused') {
    const snappedIdx = clamp(Math.round(clampedT * safeHz), 0, safeCount - 1);
    const snappedT = clamp(snappedIdx / safeHz, 0, maxDuration);
    return {
      cursorTimeS: snappedT,
      cursorSampleIndex: snappedIdx,
      mode: 'paused',
    };
  }

  const idx = clamp(Math.round(clampedT * safeHz), 0, safeCount - 1);
  if (clampedT >= maxDuration - 1e-9 && !params.loop) {
    return {
      cursorTimeS: maxDuration,
      cursorSampleIndex: safeCount - 1,
      mode: 'paused',
    };
  }
  return {
    cursorTimeS: clampedT,
    cursorSampleIndex: idx,
    mode: 'playing',
  };
}

export function buildFrictionSnapshotFromCorners(
  corners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ] | null,
  simTime: number,
  suspended = false,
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
    suspended,
  };
}

export function extractDepartureFromTelemetryWords(
  words: Float64Array | null | undefined,
  sampleCount: number,
  sampleHz = 100,
): DepartureDiagnosisV1 {
  if (!words || sampleCount <= 0) return createNoDepartureDiagnosis();
  const O = TELEMETRY_SAMPLE_V6_OFFSETS;
  const stride = TELEMETRY_SAMPLE_V6_WORD_COUNT;
  const maxSamples = Math.min(sampleCount, Math.floor(words.length / stride));
  if (maxSamples <= 0) return createNoDepartureDiagnosis();
  const firstT = words[O.t]!;

  for (let i = 0; i < maxSamples; i += 1) {
    const base = i * stride;
    const flags = words[base + O.flags]!;
    const kind = decodeTelemetrySampleDepartureKind(flags);
    if (kind !== 'none') {
      const wheel = decodeTelemetrySampleLockWheel(flags);
      const rawT = words[base + O.t]!;
      const relT = Number.isFinite(rawT) && Number.isFinite(firstT) ? rawT - firstT : i / sampleHz;
      const x = words[base + O.pos_x_m]!;
      return {
        kind,
        triggerTimeS: Number.isFinite(relT) ? relT : null,
        triggerDistanceM: Number.isFinite(x) ? x : null,
        wheel,
        reason: formatDepartureReasonText(kind, wheel),
        detail: `t=${relT.toFixed(2)}s`,
      };
    }
  }
  return createNoDepartureDiagnosis();
}

export function resolveTrackDepartureDiagnosis(params: {
  readonly status: EpisodeStatus;
  readonly focusedTrack: Pick<EpisodeTrackDataV2, 'summary' | 'telemetryF64' | 'sampleCount'> | null;
  readonly sampleHz?: number;
}): DepartureDiagnosisV1 {
  const words = params.focusedTrack?.telemetryF64 ?? null;
  const count = params.focusedTrack?.sampleCount ?? 0;

  if (params.status === 'solving') {
    const preview = extractDepartureFromTelemetryWords(words, count, params.sampleHz);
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
          : formatDepartureReasonText(auth.kind, auth.wheel ?? null),
      detail: auth.detail ?? (triggerTimeS !== null ? `t=${triggerTimeS.toFixed(2)}s` : null),
    };
  }

  return extractDepartureFromTelemetryWords(words, count, params.sampleHz);
}

export interface ReconcileDepartureKeypointsOptions {
  readonly alignToExcitationTrigger?: boolean;
  readonly excitationStartTimeS?: number;
  readonly isFlagAligned?: (simTimeSec: SimTimeSec) => boolean;
}

export function reconcileDepartureKeypoints(
  anchors: readonly KeypointFlagSnapshot[],
  departure: DepartureDiagnosisV1,
  sampleCount: number,
  sampleHz = 100,
  options?: ReconcileDepartureKeypointsOptions,
): readonly KeypointFlagSnapshot[] {
  const nonDeparture = anchors.filter((a) => a.kind !== 'departure');
  if (departure.kind === 'none' || sampleCount <= 0) {
    return nonDeparture;
  }

  const rawSimTime =
    departure.triggerTimeS !== null && Number.isFinite(departure.triggerTimeS)
      ? Math.max(0, departure.triggerTimeS)
      : 0;
  const simTimeSec = asSimTimeSec(rawSimTime);
  const aligned = options?.alignToExcitationTrigger === true;
  const triggerOffsetS =
    aligned && options?.excitationStartTimeS !== undefined && Number.isFinite(options.excitationStartTimeS)
      ? options.excitationStartTimeS
      : 0;
  const timeSec = toAlignedViewTimeSec(simTimeSec, triggerOffsetS, aligned);
  const safeSampleHz = Number.isFinite(sampleHz) && sampleHz > 0 ? sampleHz : 100;
  const sampleIndex = clamp(Math.round(simTimeSec * safeSampleHz), 0, Math.max(0, sampleCount - 1));
  const label = formatDepartureReasonText(departure.kind, departure.wheel);
  const distText =
    departure.triggerDistanceM !== null && Number.isFinite(departure.triggerDistanceM)
      ? ` · d=${departure.triggerDistanceM.toFixed(1)}m`
      : '';
  const active = options?.isFlagAligned ? options.isFlagAligned(simTimeSec) : undefined;

  const departureAnchor: KeypointFlagSnapshot = {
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
    color: DEPARTURE_FLAG_COLOR,
    departureKind: departure.kind,
    wheel: departure.wheel,
    ...(active !== undefined ? { active } : {}),
  };

  return [departureAnchor, ...nonDeparture].slice(0, MAX_KEYPOINT_FLAGS);
}
