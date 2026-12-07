import type {
  EpisodeBundleV1,
  EpisodeCancelAck,
  EpisodeDecodeReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveRequest,
  RigConfigV3,
  SelfTestExpected,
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
      readonly bundle: EpisodeBundleV1;
      readonly solveDurationMs?: number;
    };

export interface EpisodeDecodeReplayHostResult {
  readonly episodeEpoch: number;
  readonly status: 'ready' | 'partial_diverged';
  readonly bundle: EpisodeBundleV1;
  readonly solveDurationMs?: number;
}

export interface EpisodeSolveHostOptions {
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
  readonly timeoutMs?: number;
}

/**
 * Pure domain port for deterministic `EpisodeBundleV1` solving, replay decoding,
 * and lock-free physics self-test execution across dual hosts:
 * - Tauri desktop native `rayon` (`fs01_solve_episode_bundle`)
 * - Web Worker chunked solver (`episodeSolve` / `episodeCancel` / `episodeDecodeReplay`)
 * - Direct WASM bindings fallback (Node / headless tests)
 */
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
  runSelfTests?(
    config: Partial<RigConfigV3>,
    expected?: SelfTestExpected,
  ): Promise<SelfTestReport>;
  dispose?(): Promise<void>;
}
