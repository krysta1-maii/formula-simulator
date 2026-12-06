import type {
  BackendReady, CommandAck, PhysicsInit, ReplayExportResult, ReplaySeriesData,
  ReplaySessionInfo, RevisionToken, SelfTestReport, StaticFeatures, SweepRequestV1,
  SweepResultV1,
} from '../src/backend';
import { TELEMETRY_SAMPLE_WORD_COUNT } from '../src/frame-layout';
import type { RigConfigV3 } from '../src/schema';

export const HASH_A = 'a'.repeat(64);
export const HASH_B = 'b'.repeat(64);

export function makeConfig(): RigConfigV3 {
  return {
    spec: {
      chassisPreset: 'modern', wheelbase: 3.4, trackFront: 1.6, trackRear: 1.51,
      wheelRadius: 0.355, tireWidthF: 0.28, tireWidthR: 0.375, dryMass: 798,
      inertiaScale: 1, maxDriveTorque: 4200, maxBrakeTorque: 14000,
      aeroRefClA: 3.6, aeroRefCdA: 1.1,
    },
    setup: {
      fuelMass: 0, frontWeightPct: 45.5, cgHeight: 0.3, cgLateral: 0,
      wheelRateF: 140, wheelRateR: 160, dampingF: 0.35, dampingR: 0.38,
      arbFront: 60, arbRear: 60, rideHeightF: 30, rideHeightR: 45,
      bumpStopGapF: 50, bumpStopGapR: 55, tireCompound: 'C3', brakeBias: 56,
      aeroLevel: 65, aeroBalance: 44,
    },
    condition: {
      venue: 'rig', regime: 'static', slope: 0, bank: 0, surfaceGrip: 1.4,
      speedKph: 0, targetLatG: 0, turnRadiusM: 0, speedHold: false,
    },
    input: {
      steerDeg: 0, steerHold: true, throttle: 0, brake: 0,
      excitationLoop: false, excitation: null,
    },
    view: {
      units: 'N', xray: false, showLoads: true, showTireForces: true,
      showAeroCoP: true, showCG: true, showLabels: false, showParts: true,
      showTires: true, cameraMode: 'preset', playbackRate: 1,
      renderBackend: 'auto', qualityPreset: 'balanced', showBrakeGlow: true,
      showSparks: true, showTireMarks: true, showAeroFlow: true,
    },
  };
}

export function makeInit(transport: PhysicsInit['transport']): PhysicsInit {
  return {
    protocolVersion: 5, sessionId: 'session-1', epoch: 1, config: makeConfig(),
    stepHz: 500, seed: 0, transport, recordReplay: true,
  };
}

export function makeStaticFeatures(): StaticFeatures {
  const points = Array.from({ length: 13 }, (_, index) => ({
    bumpMm: -30 + index * 5,
    motionRatio: 1.05 + index * 0.005,
    camberDeltaDeg: -0.02 * (-30 + index * 5),
    bumpSteerDeg: 0.001 * (-30 + index * 5),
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
    rideHeightStaticMm: { front: 30, rear: 45 },
    bumpStopGapMm: { front: 50, rear: 55 },
    levelLoads: [1780.5, 1780.5, 2132.4, 2132.4],
    suspKinematicsSweep: { front: points, rear: points.map((pt) => ({ ...pt })) },
  };
}

export function makeReady(transport: 'shared' | 'transferable'): BackendReady {
  return {
    protocolVersion: 5, sessionId: 'session-1', epoch: 1, backend: 'wasm-worker',
    transport,
    capabilities: {
      sharedTransport: true, transferableTransport: true, nativeSweep: false,
      workerPoolSweep: true, maxSweepWorkers: 4,
    },
    config: makeConfig(), revisions: { geometryRevision: 0, setupRevision: 0 },
    physicsConfigHash: HASH_A, experimentConfigHash: HASH_B,
    effectiveStep: 0, inputEventSeq: 0, staticFeatures: makeStaticFeatures(), warnings: [],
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
    physicsConfigHash: HASH_A,
    experimentConfigHash: HASH_B,
    data: payload,
  };
}

export function makeReplaySeriesData(sampleCount = 4): ReplaySeriesData {
  return {
    replaySessionId: 'replay-1',
    source: 'live-ring',
    stepHz: 500,
    sampleHz: 100,
    sampleCount,
    stride: TELEMETRY_SAMPLE_WORD_COUNT,
    physicsConfigHash: HASH_A,
    experimentConfigHash: HASH_B,
    initialInput: makeConfig().input,
    inputEvents: [],
    summary: null,
    words: makeTelemetrySampleWords(sampleCount),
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
    revisions: { geometryRevision: 0, setupRevision: 0 },
    physicsConfigHash: HASH_A,
    total: 30,
    passed,
    allPass: passed === 30,
    staticCount: 14,
    dynamicCount: 16,
    durationMs: 12.5,
    tests,
  };
}

export function makeAck(
  requestId: string, command: CommandAck['command'] = 'play', revisions: RevisionToken = {
    geometryRevision: 0, setupRevision: 0,
  },
): CommandAck {
  return {
    sessionId: 'session-1', epoch: 1, requestId, command, applied: true,
    effectiveStep: 0, inputEventSeq: 0, frameSeq: null, revisions, warnings: [],
  };
}

export function makeReplayInfo(): ReplaySessionInfo {
  return {
    replaySessionId: 'replay-1', sessionId: 'session-1', source: 'live-ring', active: true,
    sampleIndex: 0, sampleCount: 1, segment: 0, t: 0, liveTime: 0, stepCount: 0,
    inputEventSeq: 0, revisions: { geometryRevision: 0, setupRevision: 0 },
    physicsConfigHash: HASH_A, experimentConfigHash: HASH_B,
  };
}

export function makeSweepRequest(): SweepRequestV1 {
  const config = makeConfig();
  return {
    runId: 'sweep-1',
    base: {
      spec: config.spec, setup: config.setup, condition: config.condition, input: config.input,
    },
    baseRevisions: { geometryRevision: 0, setupRevision: 0 }, baseInputEventSeq: 0,
    axes: [
      { path: 'setup.wheelRateF', start: 100, end: 115, count: 16 },
      { path: 'setup.wheelRateR', start: 120, end: 135, count: 16 },
    ],
    metrics: ['cplvN'], durationS: 0.02, stepHz: 500, seed: 0, tailPolicy: 'preset',
  };
}

export function makeSweepResult(status: SweepResultV1['status'] = 'completed'): SweepResultV1 {
  const request = makeSweepRequest();
  const cells = 256;
  return {
    runId: request.runId, status,
    axes: request.axes.map((axis) => ({
      ...axis,
      values: Array.from({ length: axis.count }, (_, index) =>
        axis.start + (axis.end - axis.start) * index / (axis.count - 1)),
    })) as SweepResultV1['axes'],
    metrics: [{ metric: 'cplvN', values: new Float64Array(cells).fill(42) }],
    cellStatus: new Uint16Array(cells),
    cellTrim: Array.from({ length: cells }, () => ({
      achievedLatG: 0, maxLatG: 0, limitAxle: null,
    })),
    physicsConfigHash: HASH_A, experimentConfigHash: HASH_B, sweepRequestHash: 'c'.repeat(64),
    durationS: request.durationS, stepHz: request.stepHz, seed: 0, totalSteps: 10,
    activeSteps: 0, tailSteps: 0, sampleStride: 5, completedCount: status === 'completed' ? cells : 0,
    error: status === 'failed'
      ? {
        code: 'E_NUMERICS', sessionId: 'session-1', requestId: 'request-1',
        fatal: false, message: 'sweep failed', details: null,
      }
      : null,
    baseRevisions: request.baseRevisions, baseInputEventSeq: 0,
  };
}
