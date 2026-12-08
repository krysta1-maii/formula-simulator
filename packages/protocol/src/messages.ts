import type {
  BackendReady,
  PhysicsInit,
  ProtocolError,
  ReplayExportResult,
  RevisionToken,
  SelfTestReport,
  Sha256Hex,
  SweepCancelAck,
  SweepCellEvent,
  SweepProgressEvent,
  SweepRequest,
  SweepResult,
} from './backend';
import type {
  EpisodeCancelAck,
  EpisodeCancelRequest,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveComplete,
  EpisodeSolveRequest,
} from './episode-bundle';
import type { FeasibilityEvalRequest, FeasibilityReportV1 } from './feasibility';
import type { PhysicsInputV1 } from './schema';

export const PROTOCOL_VERSION = 6 as const;
export const WORKER_PROTOCOL = 'fs01.worker.v6' as const;

export const FS01_REPLAY_MAGIC = 'FS01RPL6' as const;
export const FS01_REPLAY_MAGIC_BYTES = Object.freeze([
  0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x36,
] as const);
export const GZIP_MAGIC_BYTES = Object.freeze([0x1f, 0x8b] as const);
export const FS01_REPLAY_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
export const EPISODE_REPLAY_MAX_SAMPLES = 6001 as const;

export type ReplayContainerFormat = 'raw' | 'gzip' | 'unknown';

export function detectReplayContainerFormat(bytes: Uint8Array): ReplayContainerFormat {
  if (
    bytes.byteLength >= 2
    && bytes[0] === GZIP_MAGIC_BYTES[0]
    && bytes[1] === GZIP_MAGIC_BYTES[1]
  ) {
    return 'gzip';
  }
  if (bytes.byteLength >= FS01_REPLAY_MAGIC_BYTES.length) {
    let match = true;
    for (let i = 0; i < FS01_REPLAY_MAGIC_BYTES.length; i += 1) {
      if (bytes[i] !== FS01_REPLAY_MAGIC_BYTES[i]) {
        match = false;
        break;
      }
    }
    if (match) return 'raw';
  }
  return 'unknown';
}

export interface WorkerEnvelope {
  protocol: typeof WORKER_PROTOCOL;
  sessionId: string;
  seq: number;
  requestId: string | null;
  epoch: number;
}

export type WorkerRequestType =
  | 'init'
  | 'evaluateFeasibility'
  | 'episodeSolve'
  | 'episodeCancel'
  | 'episodeDecodeReplay'
  | 'episodeExportReplay'
  | 'selfTests'
  | 'sweepStart'
  | 'sweepCancel'
  | 'sweepGridPrepare'
  | 'sweepCellFast'
  | 'sweepGridDispose'
  | 'dispose';

export type WorkerResponseType =
  | 'ready'
  | 'feasibilityResult'
  | 'episodeProgress'
  | 'episodeComplete'
  | 'episodeCancelled'
  | 'replayExported'
  | 'selfTestReport'
  | 'sweepProgress'
  | 'sweepCell'
  | 'sweepResult'
  | 'sweepCancelled'
  | 'sweepGridPrepared'
  | 'sweepCellFastResult'
  | 'sweepGridDisposed'
  | 'disposed'
  | 'error';

export const CACHE_BYPASS_REQUEST_TYPES: ReadonlySet<WorkerRequestType> = new Set<WorkerRequestType>([
  'evaluateFeasibility',
  'episodeSolve',
  'episodeDecodeReplay',
  'episodeExportReplay',
  'sweepCellFast',
]);

export interface WorkerRequest<Payload = unknown> extends WorkerEnvelope {
  type: WorkerRequestType;
  payload: Payload;
}

export interface WorkerResponse<Payload = unknown> extends WorkerEnvelope {
  type: WorkerResponseType;
  payload: Payload;
}

export interface WorkerInitPayload extends PhysicsInit {}

export interface FrameMessagePayload {
  frameSeq: number;
  revisions: RevisionToken;
  core: ArrayBuffer;
  extension: ArrayBuffer;
}

export interface RecycleMessagePayload extends FrameMessagePayload {}

export interface TelemetrySamplesPayload {
  experimentConfigHash: Sha256Hex;
  segment: number;
  sampleCount: number;
  reset: boolean;
  words: ArrayBuffer;
}

export interface SelfTestsRequestPayload {
  input: PhysicsInputV1;
}

export interface SweepGridPreparePayload {
  request: SweepRequest;
  inputHash: Sha256Hex;
}

export interface SweepGridPreparedResult {
  gridId: string;
}

export interface SweepCellFastPayload {
  gridId: string;
  cellIndex: number;
  cellCount?: number;
}

export interface SweepCellFastResult {
  cellIndex: number;
  words: ArrayBuffer;
}

export interface SweepGridDisposePayload {
  gridId: string;
}

export interface SweepCancelPayload {
  runId: string;
}

export type WorkerRequestPayload =
  | WorkerInitPayload
  | FeasibilityEvalRequest
  | EpisodeSolveRequest
  | EpisodeCancelRequest
  | EpisodeDecodeReplayRequest
  | EpisodeExportReplayRequest
  | SelfTestsRequestPayload
  | SweepRequest
  | SweepCancelPayload
  | SweepGridPreparePayload
  | SweepCellFastPayload
  | SweepGridDisposePayload
  | null;

export type WorkerResponsePayload =
  | BackendReady
  | FeasibilityReportV1
  | EpisodeProgressChunk
  | EpisodeSolveComplete
  | EpisodeCancelAck
  | ReplayExportResult
  | SelfTestReport
  | SweepProgressEvent
  | SweepCellEvent
  | SweepResult
  | SweepCancelAck
  | SweepGridPreparedResult
  | SweepCellFastResult
  | ProtocolError
  | null;
