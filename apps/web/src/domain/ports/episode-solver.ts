import type {
  EpisodeBundleV2,
  EpisodeCancelAck,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveRequest,
  FeasibilityEvalRequest,
  FeasibilityReportV1,
  ParameterFeasibilitySliceV1,
  ParameterRangeSpecV1,
  PhysicsInputV1,
  ReplayExportResult,
  SelfTestReport,
} from '@fs01/protocol';
import type { ExcitationPreviewResult } from '../machines/envelope';

export interface AsyncFeasibilityPort {
  checkPlantPoint(request: {
    readonly revision: number;
    readonly input: PhysicsInputV1;
    readonly signal: AbortSignal;
  }): Promise<FeasibilityReportV1>;
  scanPlantSlices(request: {
    readonly revision: number;
    readonly input: PhysicsInputV1;
    readonly ranges: readonly ParameterRangeSpecV1[];
    readonly signal: AbortSignal;
    readonly onSliceBatch?: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
  }): Promise<readonly ParameterFeasibilitySliceV1[]>;
}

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
  readonly backendKind: 'tauri' | 'wasm' | 'custom';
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
  evaluateExcitationPreviewSync?(input: PhysicsInputV1): ExcitationPreviewResult | null;
  evaluateExcitationPreview?(input: PhysicsInputV1): Promise<ExcitationPreviewResult>;
  computeInputHashSync?(input: PhysicsInputV1): string;
  runSelfTests?(input: PhysicsInputV1): Promise<SelfTestReport>;
  dispose?(): Promise<void>;
}
