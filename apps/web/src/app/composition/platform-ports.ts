import {
  ProtocolException,
  validatePhysicsInput,
  type EpisodeCancelAck,
  type EpisodeDecodeReplayRequest,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
  type SelfTestReport,
  type StepHz,
} from '@fs01/protocol';
import {
  TauriNativeSweepRunner,
  cancelEpisodeBundleTauri,
  createTauriAsyncFeasibilityPort,
  decodeEpisodeReplayTauri,
  isTauriDesktop,
  openNativeReplayFile,
  runSelfTestsTauri,
  saveNativeBinaryFile,
  solveEpisodeBundleTauri,
} from '../../platform/desktop';
import {
  createWasmAsyncFeasibilityPort,
  decodeEpisodeReplayWasm,
  evaluateExcitationPreviewSyncWasm,
  evaluateExcitationPreviewWasm,
  evaluateFeasibilityWasm,
  runSelfTestsWasm,
  solveEpisodeBundleWasm,
} from '../../runtime/episode-client';
import {
  getCachedProductionBindings,
  getProductionBindings,
  onProductionBindingsReady,
  type WasmBindings,
} from '../../runtime/wasm/adapter';
import type { ExcitationPreviewResult } from '../../domain/machines/envelope';
import type {
  AsyncFeasibilityPort,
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

export interface AsyncFeasibilityPortOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'wasm';
  readonly bindings?: WasmBindings;
  readonly loadBindings?: () => Promise<WasmBindings>;
}

export function createAsyncFeasibilityPort(
  options: AsyncFeasibilityPortOptions = {},
): AsyncFeasibilityPort {
  const prefer = options.preferBackend ?? 'auto';
  const useTauri =
    prefer === 'tauri'
    || (
      prefer === 'auto'
      && !options.bindings
      && !options.loadBindings
      && isTauriDesktop()
    );
  if (useTauri) {
    return createTauriAsyncFeasibilityPort();
  }
  let cachedPromise: Promise<WasmBindings> | null = options.bindings
    ? Promise.resolve(options.bindings)
    : null;
  const getBindings = (): Promise<WasmBindings> => {
    if (!cachedPromise) {
      cachedPromise = (options.loadBindings ? options.loadBindings() : getProductionBindings())
        .catch((error) => {
          cachedPromise = null;
          throw error;
        });
    }
    return cachedPromise;
  };
  return createWasmAsyncFeasibilityPort(getBindings);
}

export interface WorkstationEpisodeSolverHostOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'wasm';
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
      && !options.bindings
      && !options.loadBindings
      && isTauriDesktop()
    );

  const usesDefaultProductionBindings = !options.bindings && !options.loadBindings;
  let cachedBindings: WasmBindings | null =
    options.bindings ?? (usesDefaultProductionBindings ? getCachedProductionBindings() : null);
  let bindingsPromise: Promise<WasmBindings> | null = options.bindings
    ? Promise.resolve(options.bindings)
    : null;
  let disposed = false;
  let latestRequestedEpoch = 0;
  let activeTauriEpoch: number | null = null;
  let activeWasmSolve: { readonly episodeEpoch: number; readonly controller: AbortController } | null = null;
  const cancelledEpochs = new Set<number>();

  const unsubscribeBindingsReady =
    usesDefaultProductionBindings && !cachedBindings
      ? onProductionBindingsReady((bindings) => {
          if (!disposed && !cachedBindings) {
            cachedBindings = bindings;
          }
        })
      : null;

  const resolveCachedBindings = (): WasmBindings | null =>
    cachedBindings ?? (usesDefaultProductionBindings ? getCachedProductionBindings() : null);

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

  const host: EpisodeSolverHost = {
    backendKind: useTauri ? 'tauri' : 'wasm',

    async solve(
      request: EpisodeSolveRequest,
      callOpts?: EpisodeSolveHostOptions,
    ): Promise<EpisodeSolveHostResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (request.episodeEpoch > latestRequestedEpoch) {
        latestRequestedEpoch = request.episodeEpoch;
        if (activeWasmSolve && activeWasmSolve.episodeEpoch < latestRequestedEpoch) {
          activeWasmSolve.controller.abort();
        }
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

      if (cancelledEpochs.delete(request.episodeEpoch) || request.episodeEpoch < latestRequestedEpoch) {
        return { episodeEpoch: request.episodeEpoch, cancelled: true };
      }
      const started = performance.now();
      const active = { episodeEpoch: request.episodeEpoch, controller: new AbortController() };
      activeWasmSolve = active;
      let bundle;
      try {
        const bindings = await ensureBindings();
        if (
          disposed
          || active.controller.signal.aborted
          || cancelledEpochs.delete(request.episodeEpoch)
          || request.episodeEpoch < latestRequestedEpoch
        ) {
          return { episodeEpoch: request.episodeEpoch, cancelled: true };
        }
        bundle = await solveEpisodeBundleWasm(
          request,
          bindings,
          callOpts?.onProgress,
          active.controller.signal,
        );
      } catch (error) {
        if (
          disposed
          || (error instanceof ProtocolException && error.code === 'E_CANCELLED')
          || active.controller.signal.aborted
          || cancelledEpochs.delete(request.episodeEpoch)
          || request.episodeEpoch < latestRequestedEpoch
        ) {
          return { episodeEpoch: request.episodeEpoch, cancelled: true };
        }
        throw error;
      } finally {
        if (activeWasmSolve === active) {
          activeWasmSolve = null;
        }
      }
      if (
        disposed
        || active.controller.signal.aborted
        || cancelledEpochs.delete(request.episodeEpoch)
        || request.episodeEpoch < latestRequestedEpoch
      ) {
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
      if (activeWasmSolve && activeWasmSolve.episodeEpoch === episodeEpoch) {
        activeWasmSolve.controller.abort();
      }
      if (useTauri) {
        try {
          await cancelEpisodeBundleTauri(episodeEpoch);
        } catch {
        }
        return { episodeEpoch, cancelled: true };
      }
      return { episodeEpoch, cancelled: true };
    },

    async decodeReplay(
      request: EpisodeDecodeReplayRequest,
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
      const bindings = await ensureBindings();
      return decodeEpisodeReplayWasm(request, bindings);
    },

    async evaluateFeasibility(request: FeasibilityEvalRequest): Promise<FeasibilityReportV1> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      const bindings = await ensureBindings();
      return evaluateFeasibilityWasm(request, bindings);
    },

    evaluateExcitationPreviewSync(input: PhysicsInputV1): ExcitationPreviewResult | null {
      const bindings = resolveCachedBindings();
      if (disposed || !bindings) return null;
      return evaluateExcitationPreviewSyncWasm(input, bindings);
    },

    async evaluateExcitationPreview(input: PhysicsInputV1): Promise<ExcitationPreviewResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      const bindings = await ensureBindings();
      return evaluateExcitationPreviewWasm(input, bindings);
    },

    async runSelfTests(input: PhysicsInputV1): Promise<SelfTestReport> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Episode solver host has been disposed');
      }
      if (useTauri) {
        return runSelfTestsTauri(input);
      }
      const bindings = await ensureBindings();
      return runSelfTestsWasm(input, bindings);
    },

    computeInputHashSync(input: PhysicsInputV1, stepHz: StepHz = 500, seed = 0): string {
      const bindings = resolveCachedBindings();
      if (!bindings) return '';
      const validated = validatePhysicsInput(input);
      return bindings.compute_input_hash(JSON.stringify(validated), stepHz, seed);
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      unsubscribeBindingsReady?.();
      const pendingTauriEpoch = activeTauriEpoch;
      activeTauriEpoch = null;
      const pendingWasm = activeWasmSolve;
      activeWasmSolve = null;
      cancelledEpochs.clear();
      if (pendingWasm) {
        pendingWasm.controller.abort();
      }
      if (useTauri && pendingTauriEpoch !== null) {
        await cancelEpisodeBundleTauri(pendingTauriEpoch).catch(() => undefined);
      }
    },
  };

  return host;
}
