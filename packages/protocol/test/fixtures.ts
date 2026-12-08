import type {
  BackendReady,
  ManeuverSummaryV1,
  PhysicsInit,
  ReplayExportResult,
  SelfTestReport,
  StaticFeatures,
  SweepRequest,
  SweepResult,
  TrimResult,
} from '../src/backend';
import { createNoDepartureDiagnosis } from '../src/departure';
import type { ReplayHeaderV2 } from '../src/episode-bundle';
import { FS01_REPLAY_CONTRACT_ID } from '../src/episode-bundle';
import type { FeasibilityReportV1 } from '../src/feasibility';
import { TELEMETRY_SAMPLE_WORD_COUNT } from '../src/frame-layout';
import { PROTOCOL_VERSION } from '../src/messages';
import { createDefaultPhysicsInputV1, type PhysicsInputV1 } from '../src/schema';

export const HASH_A = 'a'.repeat(64);
export const HASH_B = 'b'.repeat(64);
export const HASH_C = 'c'.repeat(64);

export function makePhysicsInput(): PhysicsInputV1 {
  return createDefaultPhysicsInputV1();
}

export function makeInit(transport?: PhysicsInit['transport']): PhysicsInit {
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    epoch: 1,
    stepHz: 500,
    seed: 0,
    ...(transport ? { transport } : {}),
  };
}

export function makeStaticFeatures(): StaticFeatures {
  const points = Array.from({ length: 13 }, (_, index) => ({
    bumpMm: -30 + index * 5,
    motionRatio: 1.05 + index * 0.005,
    camberDeltaDeg: (-0.02 * (-30 + index * 5)) || 0,
    bumpSteerDeg: (0.001 * (-30 + index * 5)) || 0,
    ok: true,
  }));
  return {
    frontWeightPct: 45.5,
    frontRollStiffnessPct: 48.2,
    aeroBalancePct: 44.0,
    aeroLevel: 65,
    aeroClA: 2.34,
    aeroCdA: 0.715,
    downforceAt300N: 9954.8,
    dragAt300N: 3041.7,
    frequencies: { heave: 3.12, roll: 4.05, pitch: 3.44 },
    heaveDampingRatio: 0.365,
    dampingRatio: { front: 0.35, rear: 0.38 },
    wheelRateNPerMm: { front: 140, rear: 160 },
    motionRatio: { front: 1.2095, rear: 0.4996 },
    rideHeightStaticMm: { front: 30, rear: 45 },
    bumpStopGapMm: { front: 50, rear: 55 },
    staticCamberDeg: { front: -1.15, rear: -0.8 },
    staticToeDeg: { front: 0, rear: 0 },
    levelLoads: [1780.35, 1780.35, 2132.51, 2132.51],
    suspKinematicsSweep: { front: points, rear: points.map((pt) => ({ ...pt })) },
  };
}

export function makeTrimResult(): TrimResult {
  return {
    classification: 'static',
    feasible: true,
    reason: null,
    limitAxle: null,
    limitLabel: '',
    speedKph: 0,
    targetLatG: 0,
    achievedLatG: 0,
    maxLatG: 0,
    cornerRadiusM: 0,
    u0: { steerDeg: 0, throttle: 0, brake: 0, rackShift: 0 },
    x0: {
      heave: 0,
      pitch: 0,
      roll: 0,
      betaRad: 0,
      betaDeg: 0,
      yawRate: 0,
      wheelOmega: [0, 0, 0, 0],
      kappa: [0, 0, 0, 0],
      sigmaY: [0, 0, 0, 0],
    },
    aero: {
      downforceN: 0,
      dragN: 0,
      downforceFrontEqN: 0,
      downforceRearEqN: 0,
      xCoP: -0.204,
    },
    rideHeightMm: { front: 30, rear: 45 },
    bottomed: false,
    residual: 1e-10,
    iterations: 2,
  };
}

export function makeSummary(samples: number): ManeuverSummaryV1 {
  return {
    samples,
    cplvN: 412.5,
    minGapMm: 14.2,
    minRideHeightMm: 22.8,
    bottomMs: 0,
    liftMs: 0,
    peakHeaveMm: 11.4,
    peakRollDeg: 1.35,
    peakPitchDeg: 0.92,
    settleS: 0.48,
    brakeDistM: 0,
    peakDecelG: 0.15,
    peakLatG: 1.85,
    firstLockup: null,
    yawDelayMs: 32,
    steadyUndersteerDeg: 0.7,
    departure: createNoDepartureDiagnosis(),
  };
}

export function makeReady(): BackendReady {
  return {
    protocolVersion: PROTOCOL_VERSION,
    sessionId: 'session-1',
    epoch: 1,
    backend: 'wasm-worker',
    capabilities: {
      sharedTransport: true,
      transferableTransport: true,
      nativeSweep: false,
      workerPoolSweep: true,
      maxSweepWorkers: 4,
    },
  };
}

export function makeFeasibilityReport(feasible = true): FeasibilityReportV1 {
  if (feasible) {
    return {
      feasible: true,
      violations: [],
      slices: [
        {
          path: 'setup.torsionRateF',
          intervals: [[600, 3200]],
          bestApproachValue: 1453.94481,
          minViolationMargin: -0.5,
        },
        {
          path: 'boundary.targetLatG',
          intervals: [[-2.4, 2.4]],
          bestApproachValue: 0,
          minViolationMargin: -2.4,
        },
      ],
    };
  }
  return {
    feasible: false,
    violations: [
      {
        id: 'trim_lateral_grip_limit',
        margin: 0.85,
        unit: 'G',
        message: 'Requested lateral acceleration exceeds combined tire and aero grip envelope',
        involvedPaths: ['boundary.targetLatG', 'boundary.speedKph', 'boundary.surfaceGrip'],
      },
    ],
    slices: [
      {
        path: 'boundary.targetLatG',
        intervals: [],
        bestApproachValue: 2.15,
        minViolationMargin: 0.12,
      },
    ],
  };
}

export function makeTelemetrySampleWords(sampleCount: number, startSeq = 1): ArrayBuffer {
  const values = new Float64Array(sampleCount * TELEMETRY_SAMPLE_WORD_COUNT);
  for (let i = 0; i < sampleCount; i += 1) {
    const base = i * TELEMETRY_SAMPLE_WORD_COUNT;
    values[base] = startSeq + i;
    values[base + 1] = (startSeq + i) * 0.01;
    values[base + 2] = (startSeq + i) * 5;
    values[base + 3] = 0;
    values[base + 4] = 0;
  }
  return values.buffer;
}

export function makeReplayExportResult(
  format: 'fs01replay' | 'csv' = 'fs01replay',
  compression: 'none' | 'gzip' = format === 'csv' ? 'none' : 'gzip',
): ReplayExportResult {
  const payload = format === 'csv'
    ? new TextEncoder().encode('t,rhF,rhR\n0.01,30,45\n').buffer
    : new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]).buffer;
  return {
    format,
    compression,
    mimeType: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/octet-stream',
    suggestedFileName: format === 'csv' ? 'fs01-replay.csv' : 'fs01-replay.fs01replay',
    byteLength: payload.byteLength,
    sampleCount: 1,
    inputHash: HASH_A,
    data: payload,
  };
}

export function makeReplayHeader(sampleCount = 15): ReplayHeaderV2 {
  const isSteady = sampleCount === 1;
  return {
    formatMajor: 2,
    formatMinor: 0,
    contract: FS01_REPLAY_CONTRACT_ID,
    appVersion: '0.11.0',
    createdAt: '2026-12-09T00:00:00Z',
    stepHz: 500,
    sampleHz: 100,
    seed: 0,
    input: makePhysicsInput(),
    inputHash: HASH_A,
    terminationKind: isSteady ? 'steady_point' : 'settled',
    activeExcitationDurationS: isSteady ? 0 : 0.1,
    totalDurationS: isSteady ? 0 : (sampleCount - 1) / 100,
    settlingTimeS: isSteady ? null : 0.04,
    sampleCount,
    thermalModel: 'brake-disc-v1',
    initialTrim: makeTrimResult(),
    staticFeatures: makeStaticFeatures(),
    summary: isSteady ? null : makeSummary(sampleCount),
  };
}

export function makeSelfTestReport(passed = 30): SelfTestReport {
  const tests = Array.from({ length: 30 }, (_, index) => {
    const isStatic = index < 14;
    const localIdx = isStatic ? index + 1 : index - 13;
    const padded = String(localIdx).padStart(2, '0');
    return {
      id: `${isStatic ? 'static' : 'dynamic'}-${padded}`,
      group: isStatic ? 'static' as const : 'dynamic' as const,
      name: `${isStatic ? 'static' : 'dynamic'} check ${padded}`,
      ok: index < passed,
    };
  });
  return {
    inputHash: HASH_A,
    total: 30,
    passed,
    allPass: passed === 30,
    staticCount: 14,
    dynamicCount: 16,
    durationMs: 12.5,
    tests,
  };
}

export function makeSweepRequest(): SweepRequest {
  return {
    runId: 'sweep-1',
    base: makePhysicsInput(),
    axes: [
      { path: 'setup.torsionRateF', start: 1000, end: 2000, count: 16 },
      { path: 'setup.torsionRateR', start: 1200, end: 2400, count: 16 },
    ],
    metrics: ['cplvN', 'settlingTimeS'],
    stepHz: 500,
    seed: 0,
  };
}

export function makeSweepResult(status: SweepResult['status'] = 'completed'): SweepResult {
  const request = makeSweepRequest();
  const cells = request.axes[0].count * request.axes[1].count;
  return {
    runId: request.runId,
    status,
    axes: request.axes.map((axis) => ({
      ...axis,
      values: Array.from({ length: axis.count }, (_, index) =>
        axis.start + (axis.end - axis.start) * index / (axis.count - 1)),
    })) as SweepResult['axes'],
    metrics: [
      { metric: 'cplvN', values: new Float64Array(cells).fill(42) },
      { metric: 'settlingTimeS', values: new Float64Array(cells).fill(0.45) },
    ],
    cellStatus: new Uint16Array(cells),
    cellTrim: Array.from({ length: cells }, () => ({
      achievedLatG: 0,
      maxLatG: 0,
      limitAxle: null,
    })),
    inputHash: HASH_A,
    sweepRequestHash: HASH_C,
    stepHz: request.stepHz,
    seed: 0,
    completedCount: status === 'completed' ? cells : 0,
    error: status === 'failed'
      ? {
          code: 'E_NUMERICS',
          sessionId: 'session-1',
          requestId: 'request-1',
          fatal: false,
          message: 'sweep failed',
          details: null,
        }
      : null,
  };
}
