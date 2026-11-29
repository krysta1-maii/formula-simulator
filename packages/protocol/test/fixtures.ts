import type {
  BackendReady, CommandAck, PhysicsInit, ReplaySessionInfo, RevisionToken, SweepRequestV1,
  SweepResultV1,
} from '../src/backend';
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
    effectiveStep: 0, inputEventSeq: 0, warnings: [],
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
    error: null, baseRevisions: request.baseRevisions, baseInputEventSeq: 0,
  };
}
