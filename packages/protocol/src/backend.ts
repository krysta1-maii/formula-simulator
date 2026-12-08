import type { DepartureDiagnosisV1 } from './departure';
import type {
  EpisodeCancelAck,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveComplete,
  EpisodeSolveRequest,
} from './episode-bundle';
import type { FeasibilityEvalRequest, FeasibilityReportV1 } from './feasibility';
import type { MotionClassification, PhysicsInputV1, SetupV1 } from './schema';

export type TransportMode = 'shared' | 'transferable';
export type BackendKind = 'wasm-worker' | 'tauri-hybrid';
export type StepHz = 500 | 1000 | 2000;
export type Sha256Hex = string;

export type TransportInit =
  | { mode: 'shared'; buffer: SharedArrayBuffer }
  | {
      mode: 'transferable';
      core: [ArrayBuffer, ArrayBuffer];
      extension: [ArrayBuffer, ArrayBuffer];
    };

export interface RevisionToken {
  geometryRevision: number;
  setupRevision: number;
}

export interface PhysicsInit {
  protocolVersion: 6;
  sessionId: string;
  epoch: number;
  stepHz: StepHz;
  seed: number;
  transport?: TransportInit;
}

export interface BackendCapabilities {
  sharedTransport: boolean;
  transferableTransport: boolean;
  nativeSweep: boolean;
  workerPoolSweep: boolean;
  maxSweepWorkers: number;
}

export interface BackendReady {
  protocolVersion: 6;
  sessionId: string;
  epoch: number;
  backend: BackendKind;
  capabilities: BackendCapabilities;
}

export interface KinematicsSamplePoint {
  bumpMm: number;
  motionRatio: number | null;
  camberDeltaDeg: number;
  bumpSteerDeg: number;
  ok: boolean;
}

export interface SuspKinematicsSweep {
  front: KinematicsSamplePoint[];
  rear: KinematicsSamplePoint[];
}

export interface StaticFeatures {
  frontWeightPct: number;
  frontRollStiffnessPct: number;
  aeroBalancePct: number;
  aeroLevel: number;
  aeroClA: number;
  aeroCdA: number;
  downforceAt300N: number;
  dragAt300N: number;
  frequencies: { heave: number; roll: number; pitch: number };
  heaveDampingRatio: number;
  dampingRatio: { front: number; rear: number };
  wheelRateNPerMm: { front: number; rear: number };
  motionRatio: { front: number; rear: number };
  rideHeightStaticMm: { front: number; rear: number };
  bumpStopGapMm: { front: number; rear: number };
  staticCamberDeg: { front: number; rear: number };
  staticToeDeg: { front: number; rear: number };
  levelLoads: [number, number, number, number];
  suspKinematicsSweep: SuspKinematicsSweep;
}

export interface FrameView {
  readonly transport: TransportMode;
  readonly frameSeq: number;
  readonly simTime: number;
  readonly revisions: RevisionToken;
  readonly released: boolean;
  read<T>(reader: (core: Float64Array, extension: Float64Array) => T): T;
  release(): void;
}

export interface TelemetrySampleBatch {
  experimentConfigHash: Sha256Hex;
  reset: boolean;
  sampleCount: number;
  droppedCount: number;
  words: Float64Array;
}

export type ReplayExportFormat = 'fs01replay' | 'csv';
export type ReplayCompression = 'none' | 'gzip';

export interface ReplayExportResult {
  format: ReplayExportFormat;
  compression: ReplayCompression;
  mimeType: string;
  suggestedFileName: string;
  byteLength: number;
  sampleCount: number;
  inputHash: Sha256Hex;
  data: ArrayBuffer;
}

export interface SelfTestItem {
  id: string;
  group: 'static' | 'dynamic';
  name: string;
  ok: boolean;
}

export interface SelfTestReport {
  inputHash: Sha256Hex;
  total: number;
  passed: number;
  allPass: boolean;
  staticCount: number;
  dynamicCount: number;
  durationMs: number;
  tests: SelfTestItem[];
}

export interface TrimResult {
  classification: MotionClassification;
  feasible: boolean;
  reason: null | 'power' | 'traction' | 'grip' | 'steer' | 'lift' | 'speed' | 'unsupported' | 'residual';
  limitAxle: null | 'front' | 'rear';
  limitLabel: string;
  speedKph: number;
  targetLatG: number;
  achievedLatG: number;
  maxLatG: number;
  cornerRadiusM: number;
  u0: { steerDeg: number; throttle: number; brake: number; rackShift: number };
  x0: {
    heave: number;
    pitch: number;
    roll: number;
    betaRad: number;
    betaDeg: number;
    yawRate: number;
    wheelOmega: [number, number, number, number];
    kappa: [number, number, number, number];
    sigmaY: [number, number, number, number];
  };
  aero: {
    downforceN: number;
    dragN: number;
    downforceFrontEqN: number;
    downforceRearEqN: number;
    xCoP: number;
  };
  rideHeightMm: { front: number; rear: number };
  bottomed: boolean;
  residual: number;
  iterations: number;
}

export interface ManeuverSummaryV1 {
  samples: number;
  cplvN: number;
  minGapMm: number;
  minRideHeightMm: number;
  bottomMs: number;
  liftMs: number;
  peakHeaveMm: number;
  peakRollDeg: number;
  peakPitchDeg: number;
  settleS: number;
  brakeDistM: number;
  peakDecelG: number;
  peakLatG: number;
  firstLockup: { wheel: 'FL' | 'FR' | 'RL' | 'RR'; speedKph: number; tRel: number } | null;
  yawDelayMs: number;
  steadyUndersteerDeg: number;
  departure?: DepartureDiagnosisV1 | null;
}

export type NumericSetupPath = `setup.${Exclude<keyof SetupV1, 'tireCompound'>}`;

export interface SweepAxis {
  path: NumericSetupPath;
  start: number;
  end: number;
  count: number;
}

export interface ResolvedSweepAxis extends SweepAxis {
  values: number[];
}

export type SweepMetric =
  | 'cplvN'
  | 'minGapMm'
  | 'minRideHeightMm'
  | 'bottomMs'
  | 'liftMs'
  | 'brakeDistM'
  | 'peakDecelG'
  | 'peakLatG'
  | 'maxLatG'
  | 'yawDelayMs'
  | 'steadyUndersteerDeg'
  | 'settlingTimeS';

export interface SweepRequest {
  runId: string;
  base: PhysicsInputV1;
  axes: [SweepAxis, SweepAxis];
  metrics: SweepMetric[];
  stepHz: StepHz;
  seed: number;
}

export interface SweepMetricSeries {
  metric: SweepMetric;
  values: Float64Array;
}

export interface SweepTrimCell {
  achievedLatG: number;
  maxLatG: number;
  limitAxle: null | 'front' | 'rear';
}

export interface SweepProgressEvent {
  runId: string;
  completedCount: number;
  total: number;
  lastCellIndex: number | null;
}

export interface SweepCellEvent {
  runId: string;
  cellIndex: number;
  metrics: number[];
  status: 0 | 1 | 2 | 3 | 4 | 5;
}

export interface SweepCancelAck {
  runId: string;
  cancelled: boolean;
}

export interface SweepEventSink {
  onProgress(event: SweepProgressEvent): void;
  onCell(event: SweepCellEvent): void;
}

export interface EpisodeEventSink {
  onProgress(chunk: EpisodeProgressChunk): void;
}

export interface SweepResult {
  runId: string;
  status: 'completed' | 'cancelled' | 'failed';
  axes: [ResolvedSweepAxis, ResolvedSweepAxis];
  metrics: SweepMetricSeries[];
  cellStatus: Uint16Array;
  cellTrim: SweepTrimCell[];
  inputHash: Sha256Hex;
  sweepRequestHash: Sha256Hex;
  stepHz: StepHz;
  seed: number;
  completedCount: number;
  error: ProtocolError | null;
}

export interface ProtocolError {
  code: string;
  sessionId: string | null;
  requestId: string | null;
  fatal: boolean;
  message: string;
  details: Record<string, unknown> | null;
}

export type ProtocolErrorCode =
  | 'E_PROTOCOL_VERSION' | 'E_BAD_MESSAGE' | 'E_BAD_CONFIG' | 'E_INFEASIBLE'
  | 'E_STALE_REVISION' | 'E_BAD_SEQUENCE' | 'E_NOT_READY' | 'E_DISPOSED'
  | 'E_BUSY' | 'E_UNSUPPORTED' | 'E_WASM_INIT' | 'E_SAB_UNAVAILABLE'
  | 'E_BUFFER_DETACHED' | 'E_NUMERICS' | 'E_SNAPSHOT_INVALID'
  | 'E_REPLAY_INCOMPATIBLE' | 'E_SWEEP_INVALID' | 'E_CANCELLED'
  | 'E_IO' | 'E_INTERNAL';

export interface PhysicsBackend {
  init(options: PhysicsInit): Promise<BackendReady>;
  evaluateFeasibility(request: FeasibilityEvalRequest): Promise<FeasibilityReportV1>;
  solveEpisode(
    request: EpisodeSolveRequest,
    sink?: EpisodeEventSink,
  ): Promise<EpisodeSolveComplete | EpisodeCancelAck>;
  cancelEpisode(episodeEpoch: number): Promise<EpisodeCancelAck>;
  decodeReplay(request: EpisodeDecodeReplayRequest): Promise<EpisodeSolveComplete>;
  exportReplay(request: EpisodeExportReplayRequest): Promise<ReplayExportResult>;
  runSelfTests(input: PhysicsInputV1): Promise<SelfTestReport>;
  startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult>;
  cancelSweep(runId: string): Promise<SweepCancelAck>;
  prepareSweepGrid(request: SweepRequest, inputHash: Sha256Hex): Promise<string>;
  runSweepCellFast(gridId: string, cellIndex: number, cellCount?: number): Promise<Float64Array>;
  disposeSweepGrid(gridId: string): Promise<void>;
  dispose(): Promise<void>;
}

export const PHYSICS_BACKEND_METHODS = [
  'init',
  'evaluateFeasibility',
  'solveEpisode',
  'cancelEpisode',
  'decodeReplay',
  'exportReplay',
  'runSelfTests',
  'startSweep',
  'cancelSweep',
  'prepareSweepGrid',
  'runSweepCellFast',
  'disposeSweepGrid',
  'dispose',
] as const;
