import type {
  EpisodeBundleV2,
  EpisodeCancelAck,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveRequest,
  FeasibilityEvalRequest,
  FeasibilityReportV1,
  PhysicsInputV1,
  ReplayExportResult,
  SelfTestReport,
} from '@fs01/protocol';

export type EpisodeSolveHostResult =
  | {
      readonly episodeEpoch: number;
      readonly cancelled: true;
    }
  | {
      readonly episodeEpoch: number;
      readonly cancelled: false;
      readonly status: 'ready' | 'partial_diverged';
      readonly bundle: EpisodeBundleV2;
      readonly solveDurationMs?: number;
    };

export interface EpisodeDecodeReplayHostResult {
  readonly episodeEpoch: number;
  readonly status: 'ready' | 'partial_diverged';
  readonly bundle: EpisodeBundleV2;
  readonly solveDurationMs?: number;
}

export interface EpisodeSolveHostOptions {
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
  readonly timeoutMs?: number;
}

export interface EpisodeSolverHost {
  readonly backendKind: 'tauri' | 'worker' | 'wasm' | 'custom';
  solve(
    request: EpisodeSolveRequest,
    options?: EpisodeSolveHostOptions,
  ): Promise<EpisodeSolveHostResult>;
  cancel(episodeEpoch: number): Promise<EpisodeCancelAck>;
  decodeReplay(
    request: EpisodeDecodeReplayRequest,
    timeoutMs?: number,
  ): Promise<EpisodeDecodeReplayHostResult>;
  exportReplay?(
    request: EpisodeExportReplayRequest,
    timeoutMs?: number,
  ): Promise<ReplayExportResult>;
  evaluateFeasibility?(request: FeasibilityEvalRequest): Promise<FeasibilityReportV1>;
  evaluateFeasibilitySync?(request: FeasibilityEvalRequest): FeasibilityReportV1;
  computeInputHashSync?(input: PhysicsInputV1): string;
  runSelfTests?(input: PhysicsInputV1): Promise<SelfTestReport>;
  dispose?(): Promise<void>;
}
