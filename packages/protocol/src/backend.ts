import type { DepartureDiagnosisV1 } from './departure';
import type { TelemetrySampleStride } from './frame-layout';
import type {
  ConditionV3,
  ContactBranch,
  ExcitationKind,
  ExcitationParams,
  ExcitationParamsInput,
  InputPatch,
  InputV3,
  Regime,
  RigConfigV3,
  SetupV3,
  SpecV3,
  Venue,
} from './schema';

export type TransportMode = 'shared' | 'transferable';
export type BackendKind = 'wasm-worker' | 'tauri-hybrid';
export type StepHz = 500 | 1000 | 2000;
export type Sha256Hex = string;

export type TransportInit =
  | { mode:'shared'; buffer:SharedArrayBuffer }
  | { mode:'transferable';
      core:[ArrayBuffer,ArrayBuffer];
      extension:[ArrayBuffer,ArrayBuffer] };

export interface PhysicsInit {
  protocolVersion: 5;
  sessionId: string;
  epoch: number;
  config: RigConfigV3;
  stepHz: StepHz;
  seed: number;
  transport: TransportInit;
  recordReplay: boolean;
}

export interface BackendCapabilities {
  sharedTransport: boolean;
  transferableTransport: boolean;
  nativeSweep: boolean;
  workerPoolSweep: boolean;
  maxSweepWorkers: number;
}

export interface RevisionToken {
  geometryRevision: number;
  setupRevision: number;
}

export interface ConfigWarning {
  path: string;
  code: 'missing' | 'invalidType' | 'invalidEnum' | 'clamped' | 'unknownField' | 'unsafeInteger';
  message: string;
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
  rideHeightStaticMm: { front: number; rear: number };
  bumpStopGapMm: { front: number; rear: number };
  levelLoads: number[];
  suspKinematicsSweep: SuspKinematicsSweep;
}

export interface BackendReady {
  protocolVersion: 5;
  sessionId: string;
  epoch: number;
  backend: BackendKind;
  transport: TransportMode;
  capabilities: BackendCapabilities;
  config: RigConfigV3;
  revisions: RevisionToken;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  effectiveStep: 0;
  inputEventSeq: 0;
  staticFeatures: StaticFeatures;
  warnings: ConfigWarning[];
}

export type BackendCommand =
  | 'configure' | 'input' | 'play' | 'pause' | 'resume'
  | 'stepForward' | 'stepBackward' | 'reset' | 'resetDynamics'
  | 'stopExcitation' | 'setPlaybackRate' | 'trim' | 'snapshot'
  | 'replayOpen' | 'replaySeek' | 'replayClose' | 'replayExport' | 'replaySeries'
  | 'selfTests' | 'sweepApply' | 'dispose';

export interface CommandAck {
  sessionId: string;
  epoch: number;
  requestId: string;
  command: BackendCommand;
  applied: boolean;
  effectiveStep: number;
  inputEventSeq: number;
  frameSeq: number | null;
  revisions: RevisionToken;
  warnings: ConfigWarning[];
}

export interface ConfigAck extends CommandAck {
  command: 'configure';
  config: RigConfigV3;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  staticFeatures: StaticFeatures;
}

export interface InputAck extends CommandAck {
  command: 'input';
  input: InputV3;
  effectiveLoop: boolean | null;
  inputEventSeq: number;
  experimentConfigHash: Sha256Hex;
}

export interface SweepApplyAck extends CommandAck {
  command: 'sweepApply';
  cellIndex?: number;
  metrics?: number[];
  trim?: SweepResultV1['cellTrim'][number];
  totalSteps?: number;
  activeSteps?: number;
  tailSteps?: number;
  sampleCount?: number;
  staticFeatures?: StaticFeatures;
}

export interface FrameView {
  readonly transport: TransportMode;
  readonly frameSeq: number;
  readonly simTime: number;
  readonly revisions: RevisionToken;
  readonly released: boolean;
  read<T>(reader: (core:Float64Array, extension:Float64Array) => T): T;
  release(): void;
}

export interface TelemetrySampleBatch {
  experimentConfigHash: Sha256Hex;
  reset: boolean;
  sampleCount: number;
  droppedCount: number;
  words: Float64Array;
}

export type OpenReplayRequest =
  | { source:'live-ring'; initialSampleIndex:number | null }
  | { source:'fs01replay'; data:ArrayBuffer;
      expectedPhysicsConfigHash:Sha256Hex | null;
      expectedExperimentConfigHash:Sha256Hex | null };

export interface ReplaySessionInfo {
  replaySessionId: string;
  sessionId: string;
  source: 'live-ring' | 'fs01replay';
  active: boolean;
  sampleIndex: number;
  sampleCount: number;
  segment: number;
  t: number;
  liveTime: number;
  stepCount: number;
  inputEventSeq: number;
  revisions: RevisionToken;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
}

export type ReplayExportFormat = 'fs01replay' | 'csv';
export type ReplayCompression = 'none' | 'gzip';

export interface ExportReplayOptions {
  format?: ReplayExportFormat;
  compression?: ReplayCompression;
  source?: 'live-ring' | 'active-replay';
  replaySessionId?: string | null;
}

export interface ReplayExportResult {
  format: ReplayExportFormat;
  compression: ReplayCompression;
  mimeType: string;
  suggestedFileName: string;
  byteLength: number;
  sampleCount: number;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  data: ArrayBuffer;
}

export interface ReplaySeriesData {
  replaySessionId: string;
  source: 'live-ring' | 'fs01replay';
  stepHz: StepHz;
  sampleHz: 100;
  sampleCount: number;
  stride: TelemetrySampleStride;
  physicsConfigHash: Sha256Hex;
  experimentConfigHash: Sha256Hex;
  initialInput: InputV3;
  inputEvents: InputTimelineEvent[];
  summary: ManeuverSummaryV1 | null;
  words: ArrayBuffer;
}

export interface SelfTestExpected {
  revisions?: RevisionToken;
  physicsConfigHash?: Sha256Hex;
}

export interface SelfTestItem {
  id: string;
  group: 'static' | 'dynamic';
  name: string;
  ok: boolean;
}

export interface SelfTestReport {
  revisions: RevisionToken;
  physicsConfigHash: Sha256Hex;
  total: 30;
  passed: number;
  allPass: boolean;
  staticCount: 14;
  dynamicCount: 16;
  durationMs: number;
  tests: SelfTestItem[];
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

export interface SweepEventSink {
  onProgress(event:SweepProgressEvent): void;
  onCell(event:SweepCellEvent): void;
}

export interface ProtocolError {
  code: string;
  sessionId: string | null;
  requestId: string | null;
  fatal: boolean;
  message: string;
  details: Record<string, unknown> | null;
}

export interface PhysicsBackend {
  init(options:PhysicsInit): Promise<BackendReady>;
  configure(
    patch:{ spec?:Partial<SpecV3>; setup?:Partial<SetupV3>; condition?:Partial<ConditionV3> },
    expected:RevisionToken,
  ): Promise<ConfigAck>;
  setInput(patch:InputPatch): Promise<InputAck>;
  control(command:'play'|'pause'|'resume'|'stepForward'|'stepBackward'|
    'reset'|'resetDynamics'|'stopExcitation'): Promise<CommandAck>;
  setPlaybackRate(rate:number): Promise<void>;
  computeTrim(expected?:RevisionToken): Promise<TrimResponse>;
  readLatestFrame(): FrameView | null;
  drainTelemetrySamples(): TelemetrySampleBatch | null;
  captureSnapshot(): Promise<TelemetrySnapshotV1>;
  openReplay(request:OpenReplayRequest): Promise<ReplaySessionInfo>;
  seekReplay(replaySessionId:string, sampleIndex:number): Promise<ReplaySessionInfo>;
  closeReplay(replaySessionId:string): Promise<void>;
  exportReplay(options?:ExportReplayOptions): Promise<ReplayExportResult>;
  readReplaySeries(replaySessionId:string): Promise<ReplaySeriesData>;
  runSelfTests(expected?:SelfTestExpected): Promise<SelfTestReport>;
  startSweep(request:SweepRequestV1, sink:SweepEventSink): Promise<SweepResultV1>;
  cancelSweep(runId:string): Promise<void>;
  applySweepCell(request:SweepCellApplyRequest): Promise<CommandAck>;
  dispose(): Promise<void>;
}

export const PHYSICS_BACKEND_METHODS = [
  'init', 'configure', 'setInput', 'control', 'setPlaybackRate', 'computeTrim',
  'readLatestFrame', 'drainTelemetrySamples', 'captureSnapshot', 'openReplay',
  'seekReplay', 'closeReplay', 'exportReplay', 'readReplaySeries', 'runSelfTests',
  'startSweep', 'cancelSweep', 'applySweepCell', 'dispose',
] as const;

export interface TrimResult {
  regime:'static'|'cruise'|'corner';
  feasible:boolean;
  reason:null|'power'|'traction'|'grip'|'steer'|'lift'|'speed'|'unsupported'|'residual';
  limitAxle:null|'front'|'rear';
  limitLabel:string;
  speedKph:number;
  targetLatG:number;
  achievedLatG:number;
  maxLatG:number;
  turnRadiusM:number;
  u0:{ steerDeg:number; throttle:number; brake:number; rackShift:number };
  x0:{
    heave:number; pitch:number; roll:number;
    betaRad:number; betaDeg:number; yawRate:number;
    wheelOmega:number[]; kappa:number[]; sigmaY:number[];
  };
  aero:{ downforceN:number; dragN:number; downforceFrontEqN:number;
    downforceRearEqN:number; xCoP:number };
  rideHeightMm:{ front:number; rear:number };
  bottomed:boolean;
  residual:number;
  iterations:number;
}

export interface TrimResponse {
  requestId:string;
  result:TrimResult;
  revisions:RevisionToken;
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  effectiveStep:number;
}

export interface InputTimelineEvent {
  segment:number;
  effectiveStep:number;
  eventSeq:number;
  kind:'input'|'stopExcitation'|'reset'|'resetLoop'|'trimApply';
  resultingInput:InputV3;
  trim:TrimResult|null;
}

export interface ReplaySnapshotV1 {
  t:number;
  stepCount:number;
  geometryRevision:number;
  setupRevision:number;
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  currentInput:InputV3;
  inputEventSeq:number;
  state:{
    x:number;y:number;z:number;
    vx:number;vy:number;vz:number;
    qw:number;qx:number;qy:number;qz:number;
    wx:number;wy:number;wz:number;
    wheelOmega:number[];
    wheelAngle:number[];
  };
  tireState:{ kappa:number[];sigmaY:number[] };
  driverInput:{ throttle:number;brake:number };
  rackShift:number;
  steerApplied:number;
  rackSlope:number|null;
  contact:{
    mode:'HOLD'|'SLIP'; branch:ContactBranch;
    dwell:number; since:number; changes:number; lastChangeStep:number;
    reason:string|null; slipSpeed:number; usage:number;
  };
  maneuverAlteredSpeed:boolean;
  trim:TrimResult|null;
  excitation:ExcitationRuntimeState|null;
  impulse:ImpulseRuntimeState|null;
  roadHeight:number[];
  roadVel:number[];
  flags:{ holding:boolean;sliding:boolean;finite:boolean;boundary:boolean;recovered:boolean };
  solverDegraded:boolean;
  solverFailed:boolean;
  solverFailureSteps:number;
  cornerSeed:Array<{thL:number;thU:number;spin:number;rockerAngle:number}|null>;
  cornerRatio:Array<number|null>;
  previousVisual:{
    x:number;y:number;z:number;
    qw:number;qx:number;qy:number;qz:number;
    wheelAngle:number[];
    time:number;
  };
  scheduler:{
    running:boolean;
    accumulator:number;
    lastSubsteps:number;
    droppedTime:number;
    lastFrameDt:number;
    lastAdvance:number;
    timeScale:number;
    resetCount:number;
    advanceCarry:number;
  };
  brakeDiscTempC:number[];
}

export interface ExcitationRuntimeState {
  kind:ExcitationKind;
  label:string;
  category:'road'|'impulse'|'maneuver';
  startTime:number;
  duration:number;
  tailDuration:number;
  loop:boolean;
  loopMode:'continuous'|'reset';
  cycleCount:number;
  tailEntered:boolean;
  defaultVenue:Venue|null;
  defaultRegime:Regime|null;
  defaultSpeedKph:number;
  defaultSpeedHold:boolean;
  params:ExcitationParams;
  initParams:{
    duration:number|null;
    loop:boolean|null;
    loopMode:'continuous'|'reset'|null;
    cycleCount:number|null;
    params:ExcitationParamsInput;
  };
}

export interface ImpulseRuntimeState {
  kind:'heave'|'roll'|'pitch';
  label:string;
  forceRoad:number[];
  atCg:boolean;
  offset:number[];
  until:number;
}

export interface FramePairSnapshot {
  frameSeq:number;
  core:ArrayBuffer;
  extension:ArrayBuffer;
}

export interface ManeuverSummaryV1 {
  samples:number;
  cplvN:number;minGapMm:number;minRideHeightMm:number;
  bottomMs:number;liftMs:number;
  peakHeaveMm:number;peakRollDeg:number;peakPitchDeg:number;settleS:number;
  brakeDistM:number;peakDecelG:number;peakLatG:number;
  firstLockup:{ wheel:'FL'|'FR'|'RL'|'RR';speedKph:number;tRel:number }|null;
  yawDelayMs:number;steadyUndersteerDeg:number;
  departure?:DepartureDiagnosisV1|null;
}

export interface TelemetrySnapshotV1 {
  replay:ReplaySnapshotV1;
  frame:FramePairSnapshot;
  diagnostics:{
    fallbackReason:Array<string|null>;
    motionRatioState:Array<'ok'|'unavailable'>;
    rockerFeasible:boolean[];
    solverOk:boolean;
  };
  summary:ManeuverSummaryV1|null;
  warnings:ConfigWarning[];
}

export interface ReplaySampleEnvelopeV1 {
  ordinal:number;
  segment:number;
  frameSeq:number;
  snapshot:ReplaySnapshotV1;
  core:ArrayBuffer;
  extension:ArrayBuffer;
}
export interface ReplayFileV1 {
  formatMajor:1;
  formatMinor:0;
  contract:'fs01.contracts.v5-nextgen';
  appVersion:string;
  createdAt:string;
  stepHz:StepHz;
  sampleHz:100;
  seed:number;
  config:{ spec:SpecV3;setup:SetupV3;condition:ConditionV3 };
  initialInput:InputV3;
  inputEvents:InputTimelineEvent[];
  initialTrim:TrimResult|null;
  thermalModel:'brake-disc-v1';
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  samples:ReplaySampleEnvelopeV1[];
}

export type NumericSetupPath = `setup.${Exclude<keyof SetupV3,'tireCompound'>}`;
export interface SweepAxis {
  path:NumericSetupPath;
  start:number;
  end:number;
  count:number;
}
export interface ResolvedSweepAxis extends SweepAxis {
  values:number[];
}
export type SweepMetric =
  | 'cplvN'|'minGapMm'|'minRideHeightMm'|'bottomMs'|'liftMs'
  | 'brakeDistM'|'peakDecelG'|'peakLatG'|'maxLatG'
  | 'yawDelayMs'|'steadyUndersteerDeg';
export interface SweepRequestV1 {
  runId:string;
  base:{ spec:SpecV3;setup:SetupV3;condition:ConditionV3;input:InputV3 };
  baseRevisions:RevisionToken;
  baseInputEventSeq:number;
  axes:[SweepAxis,SweepAxis];
  metrics:SweepMetric[];
  durationS:number;
  stepHz:StepHz;
  seed:number;
  tailPolicy:'preset';
}
export interface SweepMetricSeries {
  metric:SweepMetric;
  values:Float64Array;
}
export interface SweepTrimCell {
  achievedLatG:number;
  maxLatG:number;
  limitAxle:null|'front'|'rear';
}
export interface SweepResultV1 {
  runId:string;
  status:'completed'|'cancelled'|'failed';
  axes:[ResolvedSweepAxis,ResolvedSweepAxis];
  metrics:SweepMetricSeries[];
  cellStatus:Uint16Array;
  cellTrim:SweepTrimCell[];
  physicsConfigHash:Sha256Hex;
  experimentConfigHash:Sha256Hex;
  sweepRequestHash:Sha256Hex;
  durationS:number;
  stepHz:StepHz;
  seed:number;
  totalSteps:number;
  activeSteps:number;
  tailSteps:number;
  sampleStride:number;
  completedCount:number;
  error:ProtocolError|null;
  baseRevisions:RevisionToken;
  baseInputEventSeq:number;
}
export interface SweepApplyPrecondition {
  revisions:RevisionToken;
  physicsConfigHash:Sha256Hex;
  experimentConfigHash?:Sha256Hex;
  inputEventSeq?:number;
}
export interface SweepCellApplyRequest {
  runId:string;
  cellIndex:number;
  expected:SweepApplyPrecondition;
}

export type ProtocolErrorCode =
  | 'E_PROTOCOL_VERSION' | 'E_BAD_MESSAGE' | 'E_BAD_CONFIG'
  | 'E_STALE_REVISION' | 'E_BAD_SEQUENCE' | 'E_NOT_READY' | 'E_DISPOSED'
  | 'E_BUSY' | 'E_UNSUPPORTED' | 'E_WASM_INIT' | 'E_SAB_UNAVAILABLE'
  | 'E_BUFFER_DETACHED' | 'E_NUMERICS' | 'E_SNAPSHOT_INVALID'
  | 'E_REPLAY_INCOMPATIBLE' | 'E_SWEEP_INVALID' | 'E_CANCELLED'
  | 'E_MIGRATION' | 'E_IO' | 'E_INTERNAL';
