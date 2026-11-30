import type {
  BackendReady,
  CommandAck,
  ProtocolError,
  ReplaySessionInfo,
  RevisionToken,
  SweepCellEvent,
  SweepProgressEvent,
  SweepRequestV1,
  SweepResultV1,
  TelemetrySnapshotV1,
  TrimResponse,
} from './backend';

export const WORKER_PROTOCOL = 'fs01.worker.v5' as const;

export interface WorkerEnvelope {
  protocol: typeof WORKER_PROTOCOL;
  sessionId: string;
  seq: number;
  requestId: string | null;
  epoch: number;
}

export type WorkerRequestType =
  | 'init' | 'configure' | 'input' | 'control' | 'trim' | 'snapshot'
  | 'replayOpen' | 'replaySeek' | 'replayClose' | 'sweepStart' | 'sweepCancel'
  | 'sweepApply' | 'sweepGridPrepare' | 'sweepCellFast' | 'sweepGridDispose'
  | 'recycle' | 'dispose';

export type WorkerResponseType =
  | 'ack' | 'event' | 'disposed' | 'frame' | 'snapshot'
  | 'replayOpened' | 'replayClosed' | 'sweepProgress' | 'sweepCell'
  | 'sweepResult' | 'sweepGridPrepared' | 'sweepCellFastResult' | 'sweepGridDisposed'
  | 'error';

export interface WorkerRequest<Payload = unknown> extends WorkerEnvelope {
  type: WorkerRequestType;
  payload: Payload;
}

export interface WorkerResponse<Payload = unknown> extends WorkerEnvelope {
  type: WorkerResponseType;
  payload: Payload;
}

export interface FrameMessagePayload {
  frameSeq: number;
  revisions: RevisionToken;
  core: ArrayBuffer;
  extension: ArrayBuffer;
}

export interface RecycleMessagePayload extends FrameMessagePayload {}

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

export type WorkerResponsePayload =
  | BackendReady | CommandAck | TrimResponse | TelemetrySnapshotV1
  | ReplaySessionInfo | SweepProgressEvent | SweepCellEvent | SweepResultV1
  | SweepGridPreparedResult | SweepCellFastResult
  | FrameMessagePayload | ProtocolError | null;

export type WorkerMessage = WorkerRequest | WorkerResponse;
