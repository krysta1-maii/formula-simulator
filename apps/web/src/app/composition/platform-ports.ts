import {
  ProtocolException,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInput,
  validateSelfTestReport,
  type EpisodeCancelAck,
  type EpisodeDecodeReplayRequest,
  type EpisodeExportReplayRequest,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
  type ReplayExportResult,
  type SelfTestReport,
} from '@fs01/protocol';
import {
  TauriNativeSweepRunner,
  cancelEpisodeBundleTauri,
  decodeEpisodeReplayTauri,
  evaluateFeasibilityTauri,
  exportEpisodeReplayTauri,
  isTauriDesktop,
  openNativeReplayFile,
  saveNativeBinaryFile,
  solveEpisodeBundleTauri,
} from '../../platform/desktop';
import {
  createEpisodeWorkerClient,
  decodeEpisodeReplayWasm,
  evaluateFeasibilityWasm,
  exportEpisodeReplayWasm,
  solveEpisodeBundleWasm,
  type EpisodeWorkerClient,
} from '../../runtime/episode-client';
import { getProductionBindings, type WasmBindings } from '../../runtime/wasm/adapter';
import type {
  EpisodeDecodeReplayHostResult,
  EpisodeSolveHostOptions,
  EpisodeSolveHostResult,
  EpisodeSolverHost,
} from '../../domain/ports/episode-solver';
import type { FileSink } from '../../domain/ports/file-sink';
import type { NativeSweepRunnerFactory } from '../../domain/ports/native-sweep';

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

export function createDesktopNativeSweepRunnerFactory(): NativeSweepRunnerFactory {
  return () => new TauriNativeSweepRunner();
}

export interface WorkstationEpisodeSolverHostOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'worker' | 'wasm';
  readonly workerClient?: EpisodeWorkerClient;
  readonly bindings?: WasmBindings;
  readonly loadBindings?: () => Promise<WasmBindings>;
}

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
  let cachedBindings: WasmBindings | null = options.bindings ?? null;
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
      managedWorkerClient = createEpisodeWorkerClient();
    }
    return managedWorkerClient;
  };

  const ensureBindings = (): Promise<WasmBindings> => {
    if (!bindingsPromise) {
      bindingsPromise = (options.loadBindings ? options.loadBindings() : getProductionBindings())
        .then((bindings) => {
          cachedBindings = bindings;
          return bindings;
        })
        .catch((error) => {
          bindingsPromise = null;
          throw error;
        });
    }
    return bindingsPromise;
  };

  const runSelfTestsWasm = async (input: PhysicsInputV1): Promise<SelfTestReport> => {
    const validated = validatePhysicsInput(input);
    const started = performance.now();
    const bindings = await ensureBindings();
    const rawJson = bindings.run_self_tests(JSON.stringify(validated), 500, 0);
    const parsed = JSON.parse(rawJson) as SelfTestReport;
    return validateSelfTestReport({
      ...parsed,
      durationMs: Math.max(0, performance.now() - started),
    });
  };

  const host: EpisodeSolverHost = {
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
          await cancelEpisodeBundleTauri(episodeEpoch);
        } catch {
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
      if (useTauri) {
        const started = performance.now();
        const bundle = await decodeEpisodeReplayTauri(request);
        const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
        return {
          episodeEpoch: bundle.episodeEpoch,
          status: anyDiverged ? 'partial_diverged' : 'ready',
          bundle,
          solveDurationMs: Math.max(0, performance.now() - started),
        };
      }
      if (useWorker) {
        return ensureWorkerClient().decodeReplay(request, timeoutMs);
      }
      const bindings = await ensureBindings();
      return decodeEpisodeReplayWasm(request, bindings);
    },

    async exportReplay(
      request: EpisodeExportReplayRequest,
      timeoutMs?: number,
    ): Promise<ReplayExportResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (useTauri) {
        return exportEpisodeReplayTauri(request);
      }
      if (useWorker) {
        return ensureWorkerClient().exportReplay(request, timeoutMs);
      }
      const bindings = await ensureBindings();
      return exportEpisodeReplayWasm(request, bindings);
    },

    async evaluateFeasibility(request: FeasibilityEvalRequest): Promise<FeasibilityReportV1> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (useTauri) {
        return evaluateFeasibilityTauri(request);
      }
      if (useWorker) {
        return ensureWorkerClient().evaluateFeasibility(request);
      }
      const bindings = await ensureBindings();
      return evaluateFeasibilityWasm(request, bindings);
    },

    async runSelfTests(input: PhysicsInputV1): Promise<SelfTestReport> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (useWorker) {
        return ensureWorkerClient().runSelfTests(input);
      }
      return runSelfTestsWasm(input);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const pendingTauriEpoch = activeTauriEpoch;
      activeTauriEpoch = null;
      cancelledEpochs.clear();
      if (useTauri && pendingTauriEpoch !== null) {
        await cancelEpisodeBundleTauri(pendingTauriEpoch).catch(() => undefined);
      }
      if (managedWorkerClient) {
        const client = managedWorkerClient;
        managedWorkerClient = null;
        await client.dispose();
      }
    },
  };

  if (cachedBindings) {
    const syncHost = host as EpisodeSolverHost & {
      evaluateFeasibilitySync: (request: FeasibilityEvalRequest) => FeasibilityReportV1;
      computeInputHashSync: (input: PhysicsInputV1) => string;
    };
    syncHost.evaluateFeasibilitySync = (request: FeasibilityEvalRequest): FeasibilityReportV1 => {
      const validated = validateFeasibilityEvalRequest(request);
      const rawJson = cachedBindings!.evaluate_feasibility_and_slices(JSON.stringify(validated));
      return validateFeasibilityReport(JSON.parse(rawJson));
    };
    syncHost.computeInputHashSync = (input: PhysicsInputV1): string => {
      const validated = validatePhysicsInput(input);
      return cachedBindings!.compute_input_hash(JSON.stringify(validated), 500, 0);
    };
  }

  return host;
}
