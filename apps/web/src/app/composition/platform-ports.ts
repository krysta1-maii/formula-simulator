import {
  ProtocolException,
  decodeEpisodeBundle,
  validateSelfTestReport,
  type EpisodeCancelAck,
  type EpisodeDecodeReplayRequest,
  type EpisodeSolveRequest,
  type RigConfigV3,
  type SelfTestExpected,
  type SelfTestReport,
} from '@fs01/protocol';
import {
  TauriNativeSweepRunner,
  isTauriDesktop,
  openNativeReplayFile,
  saveNativeBinaryFile,
  solveEpisodeBundleTauri,
  tauriInvoke,
} from '../../platform/desktop';
import {
  createEpisodeWorkerClient,
  solveEpisodeBundleWasm,
  type EpisodeWorkerClient,
} from '../../runtime/episode-client';
import { getProductionBindings, type WasmBindings } from '../../runtime/wasm/adapter';
import { decodeReplayContainerBytes } from '../../runtime/wasm/replay-codec';
import type {
  EpisodeDecodeReplayHostResult,
  EpisodeSolveHostOptions,
  EpisodeSolveHostResult,
  EpisodeSolverHost,
} from '../../domain/ports/episode-solver';
import type { FileSink } from '../../domain/ports/file-sink';
import type { NativeSweepRunnerFactory } from '../../domain/ports/native-sweep';

/**
 * Composition-root adapter bridging `platform/desktop` native binary file I/O
 * to the pure domain `FileSink` port.
 */
export function createDesktopFileSink(): FileSink {
  return {
    get hasNativeDialog(): boolean {
      return isTauriDesktop();
    },
    saveBinary: (format, data, suggestedFileName, directPath) =>
      saveNativeBinaryFile(format, data, suggestedFileName, directPath),
    openReplayFile: (directPath) => openNativeReplayFile(directPath),
  };
}

/**
 * Composition-root factory bridging `TauriNativeSweepRunner` to the pure domain
 * `NativeSweepRunnerFactory` port.
 */
export function createDesktopNativeSweepRunnerFactory(): NativeSweepRunnerFactory {
  return () => new TauriNativeSweepRunner();
}

export interface WorkstationEpisodeSolverHostOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'worker' | 'wasm';
  readonly workerClient?: EpisodeWorkerClient;
  readonly bindings?: WasmBindings;
  readonly loadBindings?: () => Promise<WasmBindings>;
  readonly initConfig?: RigConfigV3;
}

/**
 * Composition-root dual-host `EpisodeSolverHost` adapter:
 * - Tauri desktop -> native `rayon` parallel `fs01_solve_episode_bundle` IPC
 * - Web browser   -> off-thread `EpisodeWorkerClient` chunked `episodeSolve` + `episodeEpoch` preemption
 * - Node / test   -> direct `WasmBindings` chunked episode solver fallback
 */
export function createWorkstationEpisodeSolverHost(
  options: WorkstationEpisodeSolverHostOptions = {},
): EpisodeSolverHost {
  const prefer = options.preferBackend ?? 'auto';
  const useTauri =
    prefer === 'tauri'
    || (
      prefer === 'auto'
      && !options.workerClient
      && !options.bindings
      && !options.loadBindings
      && isTauriDesktop()
    );
  const useWorker =
    !useTauri
    && (
      prefer === 'worker'
      || (
        prefer === 'auto'
        && !options.bindings
        && !options.loadBindings
        && (options.workerClient !== undefined || typeof Worker !== 'undefined')
      )
    );

  let managedWorkerClient: EpisodeWorkerClient | null = null;
  const externalWorkerClient = options.workerClient ?? null;
  let bindingsPromise: Promise<WasmBindings> | null = options.bindings
    ? Promise.resolve(options.bindings)
    : null;
  let disposed = false;
  let latestRequestedEpoch = 0;
  let activeTauriEpoch: number | null = null;
  const cancelledEpochs = new Set<number>();

  const ensureWorkerClient = (): EpisodeWorkerClient => {
    if (externalWorkerClient) return externalWorkerClient;
    if (!managedWorkerClient) {
      managedWorkerClient = createEpisodeWorkerClient({
        ...(options.initConfig ? { initConfig: options.initConfig } : {}),
      });
    }
    return managedWorkerClient;
  };

  const ensureBindings = (): Promise<WasmBindings> => {
    if (!bindingsPromise) {
      bindingsPromise = options.loadBindings
        ? options.loadBindings()
        : getProductionBindings();
    }
    return bindingsPromise;
  };

  const decodeReplayWasm = async (
    request: EpisodeDecodeReplayRequest,
  ): Promise<EpisodeDecodeReplayHostResult> => {
    const started = performance.now();
    const rawBytes = await decodeReplayContainerBytes(request.data);
    const bindings = await ensureBindings();
    const fs02 = bindings.decode_replay_to_episode_bundle(
      rawBytes,
      request.episodeEpoch,
      request.fileName ?? null,
    );
    const bundle = decodeEpisodeBundle(fs02.slice().buffer);
    const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
    return {
      episodeEpoch: bundle.episodeEpoch,
      status: anyDiverged ? 'partial_diverged' : 'ready',
      bundle,
      solveDurationMs: Math.max(0, performance.now() - started),
    };
  };

  const runSelfTestsWasm = async (
    config: Partial<RigConfigV3>,
    expected?: SelfTestExpected,
  ): Promise<SelfTestReport> => {
    const started = performance.now();
    const bindings = await ensureBindings();
    const rawJson = bindings.run_self_tests_for_config(
      JSON.stringify(config),
      expected ? JSON.stringify(expected) : null,
    );
    const parsed = JSON.parse(rawJson) as SelfTestReport;
    return validateSelfTestReport({
      ...parsed,
      durationMs: Math.max(0, performance.now() - started),
    });
  };

  return {
    backendKind: useTauri ? 'tauri' : useWorker ? 'worker' : 'wasm',

    async solve(
      request: EpisodeSolveRequest,
      callOpts?: EpisodeSolveHostOptions,
    ): Promise<EpisodeSolveHostResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (request.episodeEpoch > latestRequestedEpoch) {
        latestRequestedEpoch = request.episodeEpoch;
      }

      if (useTauri) {
        if (cancelledEpochs.delete(request.episodeEpoch) || request.episodeEpoch < latestRequestedEpoch) {
          return { episodeEpoch: request.episodeEpoch, cancelled: true };
        }
        const started = performance.now();
        activeTauriEpoch = request.episodeEpoch;
        let bundle;
        try {
          bundle = await solveEpisodeBundleTauri(request);
        } catch (error) {
          if (
            disposed
            || (error instanceof ProtocolException && error.code === 'E_CANCELLED')
            || cancelledEpochs.delete(request.episodeEpoch)
            || request.episodeEpoch < latestRequestedEpoch
          ) {
            return { episodeEpoch: request.episodeEpoch, cancelled: true };
          }
          throw error;
        } finally {
          if (activeTauriEpoch === request.episodeEpoch) {
            activeTauriEpoch = null;
          }
        }
        if (disposed || cancelledEpochs.delete(request.episodeEpoch) || request.episodeEpoch < latestRequestedEpoch) {
          return { episodeEpoch: request.episodeEpoch, cancelled: true };
        }
        const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
        return {
          episodeEpoch: bundle.episodeEpoch,
          cancelled: false,
          status: anyDiverged ? 'partial_diverged' : 'ready',
          bundle,
          solveDurationMs: Math.max(0, performance.now() - started),
        };
      }

      if (useWorker) {
        return ensureWorkerClient().solve(request, {
          ...(callOpts?.onProgress ? { onProgress: callOpts.onProgress } : {}),
          ...(callOpts?.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}),
        });
      }

      if (cancelledEpochs.delete(request.episodeEpoch) || request.episodeEpoch < latestRequestedEpoch) {
        return { episodeEpoch: request.episodeEpoch, cancelled: true };
      }
      const started = performance.now();
      const bindings = await ensureBindings();
      if (disposed || cancelledEpochs.delete(request.episodeEpoch) || request.episodeEpoch < latestRequestedEpoch) {
        return { episodeEpoch: request.episodeEpoch, cancelled: true };
      }
      const bundle = await solveEpisodeBundleWasm(request, bindings, callOpts?.onProgress);
      if (disposed || cancelledEpochs.delete(request.episodeEpoch) || request.episodeEpoch < latestRequestedEpoch) {
        return { episodeEpoch: request.episodeEpoch, cancelled: true };
      }
      const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
      return {
        episodeEpoch: bundle.episodeEpoch,
        cancelled: false,
        status: anyDiverged ? 'partial_diverged' : 'ready',
        bundle,
        solveDurationMs: Math.max(0, performance.now() - started),
      };
    },

    async cancel(episodeEpoch: number): Promise<EpisodeCancelAck> {
      cancelledEpochs.add(episodeEpoch);
      if (cancelledEpochs.size > 64) {
        const oldest = cancelledEpochs.values().next().value;
        if (oldest !== undefined) cancelledEpochs.delete(oldest);
      }
      if (useTauri) {
        try {
          await tauriInvoke<boolean>('fs01_cancel_episode_bundle', { episodeEpoch });
        } catch {
          // Ignore best-effort native cancellation failure when already completed or unavailable.
        }
        return { episodeEpoch, cancelled: true };
      }
      if (useWorker && (externalWorkerClient || managedWorkerClient)) {
        return ensureWorkerClient().cancel(episodeEpoch);
      }
      return { episodeEpoch, cancelled: true };
    },

    async decodeReplay(
      request: EpisodeDecodeReplayRequest,
      timeoutMs?: number,
    ): Promise<EpisodeDecodeReplayHostResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (useWorker || (useTauri && typeof Worker !== 'undefined')) {
        return ensureWorkerClient().decodeReplay(request, timeoutMs);
      }
      return decodeReplayWasm(request);
    },

    async runSelfTests(
      config: Partial<RigConfigV3>,
      expected?: SelfTestExpected,
    ): Promise<SelfTestReport> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (useWorker || (useTauri && typeof Worker !== 'undefined')) {
        return ensureWorkerClient().runSelfTests(config, expected);
      }
      return runSelfTestsWasm(config, expected);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const pendingTauriEpoch = activeTauriEpoch;
      activeTauriEpoch = null;
      cancelledEpochs.clear();
      if (useTauri && pendingTauriEpoch !== null) {
        await tauriInvoke<boolean>('fs01_cancel_episode_bundle', {
          episodeEpoch: pendingTauriEpoch,
        }).catch(() => undefined);
      }
      if (managedWorkerClient) {
        const client = managedWorkerClient;
        managedWorkerClient = null;
        await client.dispose();
      }
    },
  };
}
