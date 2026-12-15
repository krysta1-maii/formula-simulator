import { createEffect, createRoot, createSignal, type Accessor } from 'solid-js';
import {
  ProtocolException,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createDefaultPhysicsInputV1,
  validateFeasibilityReport,
  type BuiltinGraphicsPresetTier,
  type FeasibilityEvalRequest,
  type GraphicsSettingsV1,
  type PhysicsInputV1,
  type SelfTestReport,
  type StepHz,
  type TransportMode,
} from '@fs01/protocol';
import {
  OscilloscopeSeries,
  type FrictionCirclesRenderer,
  type GgDiagramRenderer,
  type MultiLaneOscilloscope,
} from '@fs01/oscilloscope';
import type { RendererEngine } from '@fs01/renderer';
import {
  clonePhysicsInput,
  type PhysicsMachine,
  type PlaybackMachine,
  type PresentationLifecycleState,
  type SynchronousFeasibilityEvaluator,
  type SynchronousInputHashEvaluator,
} from '../../domain/machines';
import {
  exportSetupSheetJson,
  importSetupSheetJson,
  persistPhysicsInput,
  type StorageLike,
} from '../../domain/persistence/storage';
import type { EpisodeSolverHost } from '../../domain/ports/episode-solver';
import type {
  GraphicsTelemetrySnapshot,
  ViewportPickingStats,
} from '../../domain/ports/viewport';
import type { ReplayIoController } from '../../domain/replay/controller';
import type { SweepController } from '../../domain/sweep/controller';
import type {
  VehicleTuningPreset,
  WorkstationStore,
  WorkstationWorkspaceMode,
} from '../../domain/workstation';
import {
  reportDesktopMilestone,
  startDesktopSmokeDriverIfConfigured,
  type WorkbenchSmokeHost,
} from '../../platform/desktop';
import {
  formatWasmErrorMessage,
  getProductionBindings,
  parseWasmJson,
  type WasmBindings,
} from '../../runtime/wasm/adapter';

const SOFTWARE_GPU_RE = /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;
const HARNESS_ENABLED =
  import.meta.env.DEV
  || import.meta.env.VITE_FS01_HARNESS === '1'
  || import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1';

export interface BootMilestonesSnapshot {
  readonly shellReadyMs: number | null;
  readonly gpuContextReadyMs: number | null;
  readonly firstFrameFenceMs: number | null;
  readonly appReadyMs: number | null;
  readonly bootFailed: boolean;
  readonly transport: TransportMode | null;
  readonly backend: 'webgpu' | 'webgl2' | null;
  readonly deferredNoHwGpu: boolean;
  readonly gpuAdapterInfo: string | null;
}

export interface BootMilestoneTrackerDeps {
  readonly attachGlobals: boolean;
  readonly activeBackend: Accessor<'webgpu' | 'webgl2' | 'initializing'>;
  readonly graphicsTelemetry: Accessor<GraphicsTelemetrySnapshot>;
  readonly transportMode: Accessor<TransportMode | null>;
  readonly workspaceMode: Accessor<WorkstationWorkspaceMode>;
  readonly presentationState: Accessor<PresentationLifecycleState>;
  readonly viewportMountRequested: Accessor<boolean>;
  readonly headlessViewport?: boolean;
  readonly physicsBundle: Accessor<unknown>;
  readonly physicsSuspended: Accessor<boolean>;
  readonly bootError: Accessor<string | null>;
  readonly isDisposed: () => boolean;
  readonly onAppReady?: () => void;
}

export interface BootMilestoneTracker {
  readonly shellReady: Accessor<boolean>;
  readonly appReady: Accessor<boolean>;
  getSnapshot(): BootMilestonesSnapshot;
  syncBootGlobal(): void;
  markShellMounted(): void;
  markGpuContextReady(): void;
  markFirstFrameFenceReady(): void;
  markFirstEpisodeReady(): void;
  markBootFailed(): void;
  maybeFireAppReady(): void;
  dispose(): void;
}

type BootMilestoneName =
  | 'fs01-shell-ready'
  | 'fs01-gpu-context-ready'
  | 'fs01-first-frame-fence'
  | 'fs01-app-ready'
  | 'fs01-boot-failed';

export function createBootMilestoneTracker(
  deps: BootMilestoneTrackerDeps,
): BootMilestoneTracker {
  const [shellReady, setShellReady] = createSignal(false);
  const [appReady, setAppReady] = createSignal(false);
  const [firstEpisodeSettled, setFirstEpisodeSettled] = createSignal(false);

  let shellReadyMs: number | null = null;
  let gpuContextReadyMs: number | null = null;
  let firstFrameFenceMs: number | null = null;
  let appReadyMs: number | null = null;
  let bootFailed = false;
  let disposeTrackerRoot: (() => void) | null = null;

  const getSnapshot = (): BootMilestonesSnapshot => {
    const backend = deps.activeBackend();
    const telemetry = deps.graphicsTelemetry();
    const adapter = telemetry.adapterName || null;
    const isRealAdapter = adapter !== null && adapter !== 'Initializing GPU Adapter';
    const resolvedAdapter = isRealAdapter ? adapter : null;
    return {
      shellReadyMs,
      gpuContextReadyMs,
      firstFrameFenceMs,
      appReadyMs,
      bootFailed,
      transport: deps.transportMode(),
      backend: backend === 'initializing' ? null : backend,
      deferredNoHwGpu:
        telemetry.isFallbackAdapter === true
        || Boolean(resolvedAdapter && SOFTWARE_GPU_RE.test(resolvedAdapter)),
      gpuAdapterInfo: resolvedAdapter,
    };
  };

  const syncBootGlobal = (): void => {
    if (HARNESS_ENABLED && deps.attachGlobals && typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__FS01_BOOT__ = getSnapshot();
    }
  };

  const emitBootMilestone = (
    milestone: BootMilestoneName,
    elapsedMs: number,
  ): void => {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      try {
        performance.mark(milestone);
      } catch {
      }
    }
    if (HARNESS_ENABLED) {
      syncBootGlobal();
      if (
        deps.attachGlobals
        && typeof window !== 'undefined'
        && typeof window.dispatchEvent === 'function'
        && typeof CustomEvent === 'function'
      ) {
        window.dispatchEvent(new CustomEvent(milestone, { detail: getSnapshot() }));
      }
    }
    const snap = getSnapshot();
    void reportDesktopMilestone({
      milestone,
      webElapsedMs: elapsedMs,
      transport: snap.transport,
      backend: snap.backend,
      deferredNoHwGpu: snap.deferredNoHwGpu,
      gpuAdapterInfo: snap.gpuAdapterInfo,
    });
  };

  const maybeFireAppReady = (): void => {
    if (appReady() || deps.isDisposed()) return;
    const rigState = deps.presentationState();
    if (rigState === 'failed' || rigState === 'disposed') return;
    if (deps.bootError() !== null) return;
    const hasBundle = deps.physicsBundle() !== null;
    const isSuspended = deps.physicsSuspended() === true;
    const firstContentSettled = (firstEpisodeSettled() || hasBundle) && (hasBundle || isSuspended);
    if (!firstContentSettled) return;
    const mode = deps.workspaceMode();
    const allowHeadlessViewport = deps.headlessViewport === true;
    const rigRequirementMet =
      mode !== 'rig'
      || (allowHeadlessViewport && !deps.viewportMountRequested() && rigState === 'booting')
      || rigState === 'presenting';
    if (!rigRequirementMet) return;
    bootFailed = false;
    setAppReady(true);
    appReadyMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    emitBootMilestone('fs01-app-ready', appReadyMs);
    deps.onAppReady?.();
  };

  createRoot((dispose) => {
    disposeTrackerRoot = dispose;
    createEffect(() => {
      deps.workspaceMode();
      deps.presentationState();
      deps.viewportMountRequested();
      deps.physicsBundle();
      deps.physicsSuspended();
      deps.bootError();
      firstEpisodeSettled();
      maybeFireAppReady();
    });
  });

  return {
    shellReady,
    appReady,
    getSnapshot,
    syncBootGlobal,
    markShellMounted(): void {
      if (shellReady()) return;
      setShellReady(true);
      shellReadyMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      emitBootMilestone('fs01-shell-ready', shellReadyMs);
    },
    markGpuContextReady(): void {
      if (gpuContextReadyMs !== null) {
        syncBootGlobal();
        return;
      }
      gpuContextReadyMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      emitBootMilestone('fs01-gpu-context-ready', gpuContextReadyMs);
    },
    markFirstFrameFenceReady(): void {
      if (firstFrameFenceMs !== null) {
        syncBootGlobal();
        return;
      }
      firstFrameFenceMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      emitBootMilestone('fs01-first-frame-fence', firstFrameFenceMs);
    },
    markFirstEpisodeReady(): void {
      setFirstEpisodeSettled(true);
      maybeFireAppReady();
    },
    markBootFailed(): void {
      if (appReady() || bootFailed) return;
      bootFailed = true;
      const elapsedMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      emitBootMilestone('fs01-boot-failed', elapsedMs);
    },
    maybeFireAppReady,
    dispose(): void {
      const dispose = disposeTrackerRoot;
      disposeTrackerRoot = null;
      dispose?.();
    },
  };
}

export function resolveInitialPhysicsInput(args: {
  readonly persistedInput: PhysicsInputV1;
  readonly fromStorage: boolean;
  readonly storage: StorageLike | null;
  readonly evaluator: SynchronousFeasibilityEvaluator | null;
}): { readonly initialInput: PhysicsInputV1; readonly bootFallbackEligible: boolean } {
  let initialInput = args.persistedInput;
  let bootFallbackEligible = args.fromStorage;
  if (args.evaluator && args.fromStorage) {
    try {
      const check = args.evaluator({
        input: args.persistedInput,
        parameterRanges: [],
      });
      if (!check.feasible) {
        initialInput = createDefaultPhysicsInputV1();
        persistPhysicsInput(initialInput, args.storage);
        bootFallbackEligible = false;
      }
    } catch {
      initialInput = createDefaultPhysicsInputV1();
      persistPhysicsInput(initialInput, args.storage);
      bootFallbackEligible = false;
    }
  }
  return { initialInput, bootFallbackEligible };
}

export interface WorkstationBootRunnerDeps {
  readonly storage: StorageLike | null;
  readonly episodeHost: EpisodeSolverHost;
  readonly physicsMachine: PhysicsMachine;
  readonly hasEvaluateFeasibility: boolean;
  readonly episodeBindings?: WasmBindings;
  readonly loadEpisodeBindings?: () => Promise<WasmBindings>;
  readonly initialBootFallbackEligible: boolean;
  readonly isDisposed: () => boolean;
  readonly getLastFeasibleInput: () => PhysicsInputV1;
  readonly getLastAborted: () => {
    readonly epoch: number;
    readonly reason: 'cancelled' | 'error' | 'infeasible' | 'preempted' | null;
  };
  readonly getViewportBootError: () => string | null;
  readonly setBootError: (message: string | null) => void;
  readonly setTransportMode: (mode: TransportMode) => void;
  readonly onSyncInputHashUpdate: (fn: SynchronousInputHashEvaluator) => void;
  readonly onBootFallbackSettled?: () => void;
  readonly markFirstEpisodeReady: () => void;
  readonly markBootFailed: () => void;
  readonly showToast: (message: string, durationMs?: number) => void;
}

export function createWorkstationBootRunner(
  deps: WorkstationBootRunnerDeps,
): () => Promise<void> {
  let bootPromise: Promise<void> | null = null;
  let bootFallbackEligible = deps.initialBootFallbackEligible;
  let bootFallbackSettled = !bootFallbackEligible;
  const settleBootFallback = (): void => {
    if (bootFallbackSettled) return;
    bootFallbackSettled = true;
    bootFallbackEligible = false;
    deps.onBootFallbackSettled?.();
  };

  return async (): Promise<void> => {
    if (bootPromise) return bootPromise;
    bootPromise = (async (): Promise<void> => {
      try {
        if (deps.isDisposed()) {
          throw new ProtocolException('E_DISPOSED', 'Workstation store has been disposed');
        }
        const needsSyncFeasibility = !deps.hasEvaluateFeasibility;
        const shouldLoadBindings =
          needsSyncFeasibility
          && (
            deps.episodeBindings !== undefined
            || deps.loadEpisodeBindings !== undefined
            || deps.episodeHost.backendKind !== 'custom'
          );
        if (shouldLoadBindings) {
          let bindings: WasmBindings;
          try {
            bindings = deps.episodeBindings
              ? deps.episodeBindings
              : await (deps.loadEpisodeBindings ? deps.loadEpisodeBindings() : getProductionBindings());
          } catch (loadError) {
            const loadMsg = formatWasmErrorMessage(loadError);
            if (!deps.isDisposed()) {
              deps.physicsMachine.setFeasibilityEvaluator(() => ({
                feasible: false,
                violations: [
                  {
                    id: 'runtime.feasibility_evaluator_unavailable',
                    margin: 1,
                    unit: '',
                    message: `可行域评估器加载失败：${loadMsg}`,
                    involvedPaths: [],
                  },
                ],
                slices: [],
                evalDurationMs: 0,
              }), { reevaluate: false });
            }
            throw loadError;
          }
          if (deps.isDisposed()) {
            throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
          }
          const hashFn: SynchronousInputHashEvaluator = (
            u: PhysicsInputV1,
            targetStepHz: StepHz = 500,
            targetSeed = 0,
          ) => bindings.compute_input_hash(JSON.stringify(u), targetStepHz, targetSeed);
          deps.onSyncInputHashUpdate(hashFn);
          deps.physicsMachine.setFeasibilityEvaluator((req: FeasibilityEvalRequest) => {
            const raw = bindings.evaluate_feasibility_and_slices(JSON.stringify(req));
            return validateFeasibilityReport(parseWasmJson(raw));
          }, { reevaluate: false });
          deps.physicsMachine.setInputHashEvaluator(hashFn);
        }
        if (deps.isDisposed()) {
          throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
        }
        const transport: TransportMode =
          deps.episodeHost.backendKind === 'tauri' ? 'tauri-hybrid' : 'direct-wasm';
        deps.setTransportMode(transport);
        let bootCommitEpoch: number | null = null;
        if (deps.physicsMachine.sourceKind() !== 'imported-file') {
          const preBootEpoch = deps.physicsMachine.episodeEpoch();
          let commit = deps.physicsMachine.commitInput(deps.physicsMachine.input(), {
            forceSolve: true,
            forceFeasibilityReeval: true,
          });
          bootCommitEpoch = commit.episodeEpoch;
          if (commit.solvePromise) {
            await commit.solvePromise;
          }
          if (deps.isDisposed()) {
            throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
          }
          const isStillBootCommit = deps.physicsMachine.episodeEpoch() === bootCommitEpoch;
          const bootCommitInfeasible =
            !commit.feasible
            || (
              isStillBootCommit
              && (
                deps.physicsMachine.status() === 'infeasible'
                || (
                  deps.physicsMachine.suspended()
                  && !deps.physicsMachine.feasibilityReport().feasible
                )
              )
            );
          if (
            bootCommitInfeasible
            && bootFallbackEligible
            && preBootEpoch === 0
            && isStillBootCommit
            && !deps.isDisposed()
            && deps.physicsMachine.sourceKind() !== 'imported-file'
          ) {
            bootFallbackEligible = false;
            const fallbackCandidate = clonePhysicsInput(deps.getLastFeasibleInput());
            commit = deps.physicsMachine.commitInput(fallbackCandidate, {
              forceSolve: true,
              forceFeasibilityReeval: true,
            });
            bootCommitEpoch = commit.episodeEpoch;
            if (commit.solvePromise) {
              await commit.solvePromise;
            }
            if (deps.isDisposed()) {
              throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
            }
            const fallbackStillActive = deps.physicsMachine.episodeEpoch() === bootCommitEpoch;
            const fallbackInfeasible =
              !commit.feasible
              || (
                fallbackStillActive
                && (
                  deps.physicsMachine.status() === 'infeasible'
                  || (
                    deps.physicsMachine.suspended()
                    && !deps.physicsMachine.feasibilityReport().feasible
                  )
                )
              );
            if (
              fallbackInfeasible
              && fallbackStillActive
              && !deps.isDisposed()
              && deps.physicsMachine.sourceKind() !== 'imported-file'
            ) {
              const canonicalBaseline = createDefaultPhysicsInputV1();
              commit = deps.physicsMachine.commitInput(canonicalBaseline, {
                forceSolve: true,
                forceFeasibilityReeval: true,
              });
              bootCommitEpoch = commit.episodeEpoch;
              if (commit.solvePromise) {
                await commit.solvePromise;
              }
              if (deps.isDisposed()) {
                throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
              }
            }
            const finalStillActive = deps.physicsMachine.episodeEpoch() === bootCommitEpoch;
            const finalFeasible =
              commit.feasible
              && finalStillActive
              && !deps.physicsMachine.suspended()
              && deps.physicsMachine.feasibilityReport().feasible;
            if (finalFeasible) {
              persistPhysicsInput(commit.input, deps.storage);
              deps.showToast('检测到不可行缓存参数，已自动回退至可行基准配置', 3600);
            }
          }
          settleBootFallback();
        } else {
          settleBootFallback();
        }
        if (deps.physicsMachine.status() === 'error') {
          const lastAborted = deps.getLastAborted();
          const code =
            bootCommitEpoch !== null
            && lastAborted.epoch === bootCommitEpoch
            && lastAborted.reason === 'cancelled'
              ? 'E_CANCELLED'
              : 'E_INTERNAL';
          throw new ProtocolException(
            code,
            deps.physicsMachine.failureReason() ?? 'Initial episode solve failed',
          );
        }
        const isLegalInfeasibleSuspend =
          deps.physicsMachine.suspended() && !deps.physicsMachine.feasibilityReport().feasible;
        if (deps.physicsMachine.bundle() === null && !isLegalInfeasibleSuspend) {
          throw new ProtocolException(
            'E_CANCELLED',
            deps.physicsMachine.failureReason() ?? 'Initial episode solve did not produce a ready bundle',
          );
        }
        deps.markFirstEpisodeReady();
        if (deps.getViewportBootError() === null) {
          deps.setBootError(null);
        }
      } catch (error) {
        settleBootFallback();
        const message = error instanceof Error ? error.message : String(error);
        if (!deps.isDisposed()) {
          deps.setBootError(message);
          deps.markBootFailed();
        }
        bootPromise = null;
        throw error;
      } finally {
        settleBootFallback();
      }
    })();
    return bootPromise;
  };
}

export interface SelfTestRunner {
  readonly open: Accessor<boolean>;
  readonly loading: Accessor<boolean>;
  readonly report: Accessor<SelfTestReport | null>;
  readonly error: Accessor<string | null>;
  run(): Promise<SelfTestReport | null>;
  setOpen(open: boolean): void;
}

export function createSelfTestRunner(deps: {
  readonly episodeHost: EpisodeSolverHost;
  readonly getPhysicsInput: () => PhysicsInputV1;
  readonly isDisposed: () => boolean;
}): SelfTestRunner {
  const [open, setOpenSignal] = createSignal(false);
  const [loading, setLoading] = createSignal(false);
  const [report, setReport] = createSignal<SelfTestReport | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let selfTestPromise: Promise<SelfTestReport | null> | null = null;
  let selfTestRunSeq = 0;

  return {
    open,
    loading,
    report,
    error,
    run(): Promise<SelfTestReport | null> {
      if (deps.isDisposed()) return Promise.resolve(null);
      if (selfTestPromise) {
        setOpenSignal(true);
        return selfTestPromise;
      }
      if (!deps.episodeHost.runSelfTests) {
        setError('Active solver host does not support self-tests');
        return Promise.resolve(null);
      }
      const runner = deps.episodeHost.runSelfTests;
      const runSeq = ++selfTestRunSeq;
      setLoading(true);
      setError(null);
      setOpenSignal(true);
      const task = (async (): Promise<SelfTestReport | null> => {
        try {
          const result = await runner(deps.getPhysicsInput());
          if (deps.isDisposed()) return null;
          setReport(result);
          return result;
        } catch (err) {
          if (deps.isDisposed()) return null;
          setError(formatWasmErrorMessage(err));
          return null;
        } finally {
          if (!deps.isDisposed()) {
            setLoading(false);
          }
          if (selfTestRunSeq === runSeq) {
            selfTestPromise = null;
          }
        }
      })();
      selfTestPromise = task;
      return task;
    },
    setOpen(nextOpen: boolean): void {
      setOpenSignal(Boolean(nextOpen));
    },
  };
}

export interface ToastChannel {
  readonly message: Accessor<string | null>;
  show(message: string, durationMs?: number): void;
  dismiss(): void;
}

export function createToastChannel(): ToastChannel {
  const [message, setMessage] = createSignal<string | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;

  const dismiss = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    setMessage(null);
  };

  const show = (nextMessage: string, durationMs = 3200): void => {
    setMessage(nextMessage);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (durationMs > 0) {
      timer = setTimeout(() => {
        timer = null;
        setMessage(null);
      }, durationMs);
    }
  };

  return { message, show, dismiss };
}

export interface WorkstationRuntimeOrchestratorDeps {
  readonly attachGlobals: boolean;
  readonly storage: StorageLike | null;
  readonly episodeHost: EpisodeSolverHost;
  readonly physicsMachine: PhysicsMachine;
  readonly hasEvaluateFeasibility: boolean;
  readonly episodeBindings?: WasmBindings;
  readonly loadEpisodeBindings?: () => Promise<WasmBindings>;
  readonly initialBootFallbackEligible: boolean;
  readonly activeBackend: Accessor<'webgpu' | 'webgl2' | 'initializing'>;
  readonly graphicsTelemetry: Accessor<GraphicsTelemetrySnapshot>;
  readonly workspaceMode: Accessor<WorkstationWorkspaceMode>;
  readonly presentationState: Accessor<PresentationLifecycleState>;
  readonly viewportMountRequested: Accessor<boolean>;
  readonly headlessViewport?: boolean;
  readonly getViewportBootError: () => string | null;
  readonly isDisposed: () => boolean;
  readonly getLastFeasibleInput: () => PhysicsInputV1;
  readonly getLastAborted: () => {
    readonly epoch: number;
    readonly reason: 'cancelled' | 'error' | 'infeasible' | 'preempted' | null;
  };
  readonly onSyncInputHashUpdate: (fn: SynchronousInputHashEvaluator) => void;
  readonly onBootFallbackSettled?: () => void;
  readonly onAppReady?: () => void;
  readonly showToast: (message: string, durationMs?: number) => void;
}

export interface WorkstationRuntimeOrchestrator {
  readonly bootError: Accessor<string | null>;
  readonly transportMode: Accessor<TransportMode | null>;
  readonly bootTracker: BootMilestoneTracker;
  readonly selfTests: SelfTestRunner;
  readonly boot: () => Promise<void>;
  setBootError(message: string | null): void;
}

export function createWorkstationRuntimeOrchestrator(
  deps: WorkstationRuntimeOrchestratorDeps,
): WorkstationRuntimeOrchestrator {
  const [bootError, setBootError] = createSignal<string | null>(null);
  const [transportMode, setTransportMode] = createSignal<TransportMode | null>(null);

  const bootTracker = createBootMilestoneTracker({
    attachGlobals: deps.attachGlobals,
    activeBackend: deps.activeBackend,
    graphicsTelemetry: deps.graphicsTelemetry,
    transportMode,
    workspaceMode: deps.workspaceMode,
    presentationState: deps.presentationState,
    viewportMountRequested: deps.viewportMountRequested,
    headlessViewport: Boolean(deps.headlessViewport),
    physicsBundle: deps.physicsMachine.bundle,
    physicsSuspended: deps.physicsMachine.suspended,
    bootError,
    isDisposed: deps.isDisposed,
    ...(deps.onAppReady ? { onAppReady: deps.onAppReady } : {}),
  });

  const boot = createWorkstationBootRunner({
    storage: deps.storage,
    episodeHost: deps.episodeHost,
    physicsMachine: deps.physicsMachine,
    hasEvaluateFeasibility: deps.hasEvaluateFeasibility,
    ...(deps.episodeBindings ? { episodeBindings: deps.episodeBindings } : {}),
    ...(deps.loadEpisodeBindings ? { loadEpisodeBindings: deps.loadEpisodeBindings } : {}),
    initialBootFallbackEligible: deps.initialBootFallbackEligible,
    isDisposed: deps.isDisposed,
    getLastFeasibleInput: deps.getLastFeasibleInput,
    getLastAborted: deps.getLastAborted,
    getViewportBootError: deps.getViewportBootError,
    setBootError,
    setTransportMode,
    onSyncInputHashUpdate: deps.onSyncInputHashUpdate,
    ...(deps.onBootFallbackSettled ? { onBootFallbackSettled: deps.onBootFallbackSettled } : {}),
    markFirstEpisodeReady: bootTracker.markFirstEpisodeReady,
    markBootFailed: bootTracker.markBootFailed,
    showToast: deps.showToast,
  });

  const selfTests = createSelfTestRunner({
    episodeHost: deps.episodeHost,
    getPhysicsInput: () => deps.physicsMachine.input(),
    isDisposed: deps.isDisposed,
  });

  return {
    bootError,
    transportMode,
    bootTracker,
    selfTests,
    boot,
    setBootError,
  };
}

export function createSyntheticTelemetryWords(count: number, scale: number): Float64Array {
  const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  const O = TELEMETRY_SAMPLE_V6_OFFSETS;
  for (let i = 0; i < count; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const t = i * 0.01;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = t;
    words[base + O.step_count] = i * 5;
    words[base + O.speed_kph] = 220;
    words[base + O.heave_mm] = -4 * Math.sin(t * 4.5) * scale;
    words[base + O.pitch_deg] = -0.8 * Math.sin(t * 3.0);
    words[base + O.roll_deg] = 1.1 * Math.sin(t * 2.5) * scale;
    words[base + O.rh_f_mm] = 26 + 4 * Math.sin(t * 3.5);
    words[base + O.rh_r_mm] = 44 + 5 * Math.cos(t * 2.8);
    words[base + O.accel_long_g] = 0.8 * Math.sin(t * 1.4);
    words[base + O.accel_lat_g] = 1.6 * Math.cos(t * 1.7) * scale;
    for (let c = 0; c < 4; c += 1) {
      words[base + O.loads + c] = (3800 + 600 * Math.sin(t * 3 + c)) * scale;
      words[base + O.rem_gap_mm + c] = 16 + 4 * Math.cos(t * 2.5 + c);
      words[base + O.tire_fmax + c] = 4400;
      words[base + O.tire_fx + c] = -900 * Math.sin(t * 2 + c);
      words[base + O.tire_fy + c] = 1400 * Math.cos(t * 2 + c);
      words[base + O.tire_usage + c] = 0.55;
    }
  }
  return words;
}

export interface WorkstationDebugGlobalsDeps {
  readonly attachGlobals: boolean;
  readonly store: WorkstationStore;
  readonly physicsMachine: PhysicsMachine;
  readonly playbackMachine: PlaybackMachine;
  readonly oscilloscope: MultiLaneOscilloscope;
  readonly getFrictionRenderer: () => FrictionCirclesRenderer | null;
  readonly getGgRenderer: () => GgDiagramRenderer | null;
  readonly getBootMilestones: () => BootMilestonesSnapshot;
  readonly syncBootGlobal: () => void;
  readonly getLatestFrameBuffers: () => { readonly core: Float64Array; readonly extension: Float64Array };
  readonly getRendererStats: () => ReturnType<RendererEngine['getStats']> | null;
  readonly getGraphicsTelemetry: () => GraphicsTelemetrySnapshot;
  readonly getPickingStats: () => ViewportPickingStats;
}

export function attachWorkstationDebugGlobals(deps: WorkstationDebugGlobalsDeps): () => void {
  if (HARNESS_ENABLED) {
    if (!deps.attachGlobals || typeof window === 'undefined') {
      return () => {};
    }
    const win = window as unknown as Record<string, unknown>;
    deps.syncBootGlobal();
    win.__FS01_WORKSTATION__ = {
      store: deps.store,
      getBootMilestones: deps.getBootMilestones,
      getLatestFrameBuffers: deps.getLatestFrameBuffers,
      getRendererStats: deps.getRendererStats,
      getGraphicsTelemetry: deps.getGraphicsTelemetry,
      getPickingStats: deps.getPickingStats,
      exportPoster: (download = false) => deps.store.exportPoster({ download }),
    };
    win.__FS01_OSC__ = {
      controller: deps.store.oscilloscopeStack,
      getMultiLane: () => deps.oscilloscope,
      getFrictionRenderer: deps.getFrictionRenderer,
      getGgRenderer: deps.getGgRenderer,
      getPerfStats: () => {
        const frictionRenderer = deps.getFrictionRenderer();
        const ggRenderer = deps.getGgRenderer();
        return {
          multiLane: deps.oscilloscope.getPerfStats(),
          friction: frictionRenderer ? frictionRenderer.getPerfStats() : null,
          gg: ggRenderer ? ggRenderer.getPerfStats() : null,
        };
      },
      resetPerfStats: () => {
        deps.getFrictionRenderer()?.resetPerfStats();
        deps.getGgRenderer()?.resetPerfStats();
      },
      getActiveSeries: () => {
        const bundle = deps.physicsMachine.bundle();
        if (!bundle || bundle.tracks.length === 0) return null;
        const focusId = deps.playbackMachine.focusTrackId();
        const tr = bundle.tracks.find((t) => t.id === focusId) ?? bundle.tracks[0]!;
        return {
          sampleCount: tr.sampleCount,
          sampleStride: bundle.telemetryStride,
          sampleHz: bundle.sampleHz,
          durationS: tr.totalDurationS,
          settlingTimeS: tr.settlingTimeS,
          terminationKind: tr.terminationKind,
        };
      },
      loadSyntheticSeries: (count: number, withBaselineA = false) => {
        const n = Math.max(10, Math.min(6000, Math.trunc(count)));
        const seriesB = OscilloscopeSeries.fromFlatWords(createSyntheticTelemetryWords(n, 1.0), n, {
          sampleHz: 100,
        });
        const seriesA = withBaselineA
          ? OscilloscopeSeries.fromFlatWords(createSyntheticTelemetryWords(n, 0.92), n, { sampleHz: 100 })
          : null;
        deps.oscilloscope.setSeries(seriesB, seriesA);
        deps.oscilloscope.renderAll();
        return n;
      },
      exportReplayFile: (
        format: 'fs01replay' | 'csv' = 'fs01replay',
        compression: 'gzip' | 'none' = 'none',
        download = false,
      ) => deps.store.oscilloscopeStack.exportReplayFile(format, compression, download),
      importReplayFile: (data: File | ArrayBuffer | Uint8Array, fileName?: string) =>
        deps.store.oscilloscopeStack.importReplayFile(data, fileName),
    };
    win.__FS01_SWEEP__ = {
      controller: deps.store.sweep,
      getPerfStats: () => deps.store.sweep.getPerfStats(),
      getCompletedResult: () => deps.store.sweep.getCompletedResult(),
      getCompletedRequest: () => deps.store.sweep.getCompletedRequest(),
    };

    return () => {
      if (typeof window === 'undefined') return;
      const currentWin = window as unknown as Record<string, unknown>;
      const ws = currentWin.__FS01_WORKSTATION__ as { store?: unknown } | undefined;
      if (ws?.store === deps.store) {
        delete currentWin.__FS01_WORKSTATION__;
        delete currentWin.__FS01_OSC__;
        delete currentWin.__FS01_SWEEP__;
      }
    };
  }
  return () => {};
}

export interface WorkstationDesktopSmokeDriverDeps {
  readonly shellReady: Accessor<boolean>;
  readonly appReady: Accessor<boolean>;
  readonly bootError: Accessor<string | null>;
  readonly activeBackend: Accessor<'webgpu' | 'webgl2' | 'initializing'>;
  readonly getBootMilestones: () => BootMilestonesSnapshot;
  readonly physicsMachine: PhysicsMachine;
  readonly vehiclePresets: Accessor<readonly VehicleTuningPreset[]>;
  readonly syncCompareTracksToPhysics: (presetIds: readonly string[]) => void;
  readonly setGraphicsPreset: (tier: BuiltinGraphicsPresetTier) => GraphicsSettingsV1;
  readonly sweep: SweepController;
  readonly replayIo: Pick<
    ReplayIoController<unknown, unknown>,
    'exportReplayFile' | 'importReplayFile' | 'returnToLive'
  >;
}

export function waitForPhysicsNotSolving(
  physicsMachine: Pick<PhysicsMachine, 'status' | 'subscribe'>,
  timeoutMs: number,
): Promise<void> {
  if (physicsMachine.status() !== 'solving') {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    let abortSignal: AbortSignal | null = null;

    const cleanup = (): void => {
      const unsub = unsubscribe;
      unsubscribe = null;
      unsub?.();
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onTimeout);
        abortSignal = null;
      }
    };

    const finishResolve = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onTimeout = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Physics solver remained in solving state past ${timeoutMs} ms`));
    };

    unsubscribe = physicsMachine.subscribe(() => {
      if (physicsMachine.status() !== 'solving') {
        finishResolve();
      }
    });

    if (physicsMachine.status() !== 'solving') {
      finishResolve();
      return;
    }

    if (
      typeof AbortSignal !== 'undefined'
      && typeof AbortSignal.timeout === 'function'
      && timeoutMs > 0
    ) {
      abortSignal = AbortSignal.timeout(timeoutMs);
      if (abortSignal.aborted) {
        onTimeout();
        return;
      }
      abortSignal.addEventListener('abort', onTimeout, { once: true });
    }
  });
}

export function startWorkstationDesktopSmokeDriver(
  deps: WorkstationDesktopSmokeDriverDeps,
): void {
  if (import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1') {
    const smokeHost: WorkbenchSmokeHost = {
      shellReady: deps.shellReady,
      appReady: deps.appReady,
      bootError: deps.bootError,
      activeBackend: deps.activeBackend,
      getBootMilestones: deps.getBootMilestones,
      exportSetupJson: () => exportSetupSheetJson(deps.physicsMachine.input()),
      importSetupJson: async (jsonText: string) => {
        const parsed = importSetupSheetJson(jsonText);
        const res = deps.physicsMachine.commitInput(parsed.input, { forceSolve: true });
        if (res.solvePromise) await res.solvePromise;
      },
      runPresetCompare: async () => {
        const ids = deps.vehiclePresets().slice(0, 3).map((p) => p.id);
        deps.syncCompareTracksToPhysics(ids);
        await waitForPhysicsNotSolving(deps.physicsMachine, 20_000);
        const tracks = deps.physicsMachine.tracks().map((t) => ({
          presetId: t.id,
          sampleCount: t.sampleCount,
        }));
        deps.syncCompareTracksToPhysics([]);
        await waitForPhysicsNotSolving(deps.physicsMachine, 15_000);
        return tracks;
      },
      applyGraphicsPreset: (tier) => {
        const next = deps.setGraphicsPreset(tier);
        return { preset: next.preset, shadowResolution: next.shadowResolution };
      },
      sweep: {
        setGridSize: (id) => deps.sweep.setGridSize(id),
        startSweep: () => deps.sweep.startSweep(),
        applyCell: async (ix, iy) => Boolean(await deps.sweep.applyCell(ix, iy)),
        isNativeBackend: () => deps.sweep.hasNativeSweep,
      },
      replay: {
        exportReplayFile: (format = 'fs01replay', compression = 'gzip', download = false) =>
          deps.replayIo.exportReplayFile(format, compression, download),
        importReplayFile: async (input, fileName) => {
          const res = await deps.replayIo.importReplayFile(input, fileName ?? undefined);
          return { sampleCount: res.bundle.tracks[0]?.sampleCount ?? 0 };
        },
        exitImportedReplay: async () => {
          deps.replayIo.returnToLive();
        },
      },
    };
    startDesktopSmokeDriverIfConfigured(smokeHost);
  }
}
