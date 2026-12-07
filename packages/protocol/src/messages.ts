import type {
  EpisodeCancelAck,
  EpisodeCancelRequest,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveComplete,
  EpisodeSolveRequest,
} from './episode-bundle';
import type { InputPatch } from './schema';
import type {
  BackendReady,
  CommandAck,
  ExportReplayOptions,
  PhysicsInit,
  ProtocolError,
  ReplayExportResult,
  ReplaySeriesData,
  ReplaySessionInfo,
  RevisionToken,
  SelfTestExpected,
  SelfTestReport,
  Sha256Hex,
  SweepCellEvent,
  SweepProgressEvent,
  SweepRequestV1,
  SweepResultV1,
  TelemetrySnapshotV1,
  TrimResponse,
} from './backend';

export const WORKER_PROTOCOL = 'fs01.worker.v5' as const;

export const FS01_REPLAY_MAGIC = 'FS01RPL5' as const;
export const FS01_REPLAY_MAGIC_BYTES = Object.freeze([
  0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35,
] as const);
export const GZIP_MAGIC_BYTES = Object.freeze([0x1f, 0x8b] as const);
export const FS01_REPLAY_MAX_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
/** Maximum 100 Hz samples for a full 60.00 s episode replay archive (`t = 0.00 s .. 60.00 s`). */
export const EPISODE_REPLAY_MAX_SAMPLES = 6001 as const;

export type ReplayContainerFormat = 'raw' | 'gzip' | 'unknown';

export function detectReplayContainerFormat(bytes: Uint8Array): ReplayContainerFormat {
  if (bytes.byteLength >= 2
      && bytes[0] === GZIP_MAGIC_BYTES[0]
      && bytes[1] === GZIP_MAGIC_BYTES[1]) {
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
  | 'init' | 'configure' | 'input' | 'control' | 'setPlaybackRate' | 'trim' | 'snapshot'
  | 'replayOpen' | 'replaySeek' | 'replayClose' | 'replayExport' | 'replaySeries'
  | 'selfTests' | 'sweepStart' | 'sweepCancel' | 'sweepRegisterResult'
  | 'sweepApply' | 'sweepGridPrepare' | 'sweepCellFast' | 'sweepGridDispose'
  | 'episodeSolve' | 'episodeCancel' | 'episodeDecodeReplay' | 'episodeExportReplay'
  | 'recycle' | 'dispose';

export type WorkerResponseType =
  | 'ack' | 'event' | 'disposed' | 'playbackRateSet' | 'frame' | 'telemetrySamples'
  | 'snapshot' | 'replayOpened' | 'replayClosed' | 'replayExported' | 'replaySeriesResult'
  | 'selfTestReport' | 'sweepProgress' | 'sweepCell'
  | 'sweepResult' | 'sweepResultRegistered' | 'sweepGridPrepared' | 'sweepCellFastResult' | 'sweepGridDisposed'
  | 'episodeProgress' | 'episodeComplete' | 'episodeCancelled'
  | 'error';

/**
 * Request types carrying large binary / Transferable payloads that MUST bypass
 * MAX_CACHED_RESPONSES = 128 in both PhysicsWorkerClient and PhysicsWorkerRuntime.
 */
export const CACHE_BYPASS_REQUEST_TYPES: ReadonlySet<WorkerRequestType> = new Set<WorkerRequestType>([
  'replayOpen',
  'replayExport',
  'replaySeries',
  'sweepRegisterResult',
  'sweepCellFast',
  'episodeSolve',
  'episodeDecodeReplay',
  'episodeExportReplay',
]);

export interface WorkerRequest<Payload = unknown> extends WorkerEnvelope {
  type: WorkerRequestType;
  payload: Payload;
}

export interface WorkerResponse<Payload = unknown> extends WorkerEnvelope {
  type: WorkerResponseType;
  payload: Payload;
}

export interface WorkerInitPayload extends PhysicsInit {
  /**
   * Optional clock startup flag (defaults to `true` for legacy realtime clients).
   * Batch-only workers (e.g. `EpisodeWorkerClient`) pass `false` so the 60 Hz
   * realtime stepping clock and unsubscribed frame/telemetry pushes stay idle.
   */
  autoStartClock?: boolean;
}

export interface FrameMessagePayload {
  frameSeq: number;
  revisions: RevisionToken;
  core: ArrayBuffer;
  extension: ArrayBuffer;
}

export interface RecycleMessagePayload extends FrameMessagePayload {}

export interface SetPlaybackRatePayload {
  rate: number;
}

export interface PlaybackRateSetPayload {
  rate: number;
}

export interface TelemetrySamplesPayload {
  experimentConfigHash: Sha256Hex;
  segment: number;
  sampleCount: number;
  reset: boolean;
  words: ArrayBuffer;
}

export interface ReplaySeriesRequestPayload {
  replaySessionId: string;
}

export interface SelfTestsRequestPayload {
  expected: SelfTestExpected | null;
}

export interface SweepGridPreparePayload {
  request: SweepRequestV1;
  physicsConfigHash: string;
  experimentConfigHash: string;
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

export interface SweepRegisterResultPayload {
  request: SweepRequestV1;
  result: SweepResultV1;
  crossBackend?: boolean;
}

export interface ReplayClosedPayload {
  revisions: RevisionToken;
  running: boolean;
}

export type WorkerRequestPayload =
  | WorkerInitPayload
  | InputPatch
  | ExportReplayOptions
  | SetPlaybackRatePayload
  | ReplaySeriesRequestPayload
  | SelfTestsRequestPayload
  | SweepRegisterResultPayload
  | SweepGridPreparePayload
  | SweepCellFastPayload
  | SweepGridDisposePayload
  | EpisodeSolveRequest
  | EpisodeCancelRequest
  | EpisodeDecodeReplayRequest
  | EpisodeExportReplayRequest
  | RecycleMessagePayload
  | unknown;

export type WorkerResponsePayload =
  | BackendReady | CommandAck | TrimResponse | TelemetrySnapshotV1
  | PlaybackRateSetPayload | TelemetrySamplesPayload
  | ReplaySessionInfo | ReplayClosedPayload | ReplayExportResult | ReplaySeriesData | SelfTestReport
  | SweepProgressEvent | SweepCellEvent | SweepResultV1
  | SweepGridPreparedResult | SweepCellFastResult
  | EpisodeProgressChunk | EpisodeSolveComplete | EpisodeCancelAck
  | FrameMessagePayload | ProtocolError | null;

export type WorkerMessage = WorkerRequest | WorkerResponse;
