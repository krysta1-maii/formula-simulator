import { batch, createSignal, type Accessor } from 'solid-js';
import {
  ProtocolException,
  resolveSweepAxisValues,
  type CommandAck,
  type ConditionV3,
  type InputV3,
  type NumericSetupPath,
  type PhysicsWorkerClient,
  type RevisionToken,
  type SetupV3,
  type SpecV3,
  type StaticFeatures,
  type SweepCellApplyRequest,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepMetric,
  type SweepRequestV1,
  type SweepResultV1,
  type SweepTrimCell,
  type ViewV3,
} from '@fs01/protocol';
import {
  CARPET_METRIC_CATALOG,
  CARPET_METRIC_IDS,
  CarpetPlotRenderer,
  type CarpetCellHover,
  type CarpetColormapId,
  type CarpetMetricDef,
  type CarpetMetricId,
  type CarpetViewportSnapshot,
  type OscilloscopePerfStats,
} from '@fs01/oscilloscope';
import type { FileSaveResult } from '../ports/file-sink';
import type { NativeSweepRunner, NativeSweepRunnerFactory } from '../ports/native-sweep';
import {
  ALL_SWEEP_METRICS,
  SWEEP_AXIS_BY_PATH,
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_BY_ID,
  SWEEP_MANEUVER_PRESETS,
  clampAxisRange,
  computeDefaultAxisRange,
  type SweepAxisCatalogEntry,
  type SweepGridPreset,
  type SweepManeuverPreset,
  type SweepManeuverPresetId,
} from './catalog';

export type SweepStatus = 'idle' | 'running' | 'completed' | 'cancelled' | 'error';

export interface SweepApplySummary {
  readonly runId: string;
  readonly cellIndex: number;
  readonly ix: number;
  readonly iy: number;
  readonly xPath: NumericSetupPath;
  readonly yPath: NumericSetupPath;
  readonly xValue: number;
  readonly yValue: number;
  readonly appliedMetrics: readonly number[];
  readonly cellMetrics: readonly number[];
  readonly metricOrder: readonly SweepMetric[];
  readonly maxAbsDiff: number;
  readonly bitExact: boolean;
  readonly crossBackend: boolean;
  readonly withinTolerance: boolean;
  readonly totalSteps: number;
  readonly sampleCount: number;
  readonly appliedAtIso: string;
}

export interface SweepControllerHost {
  readonly getClient: () => PhysicsWorkerClient | null;
  readonly getSpec: () => SpecV3;
  readonly getSetup: () => SetupV3;
  readonly getCondition: () => ConditionV3;
  readonly getView: () => ViewV3;
  readonly getRevisions: () => RevisionToken;
  readonly getPhysicsConfigHash: () => string;
  readonly getInputEventSeq: () => number;
  /** Optional shared config serialization queue (workbench `configQueue`) to prevent revision races. */
  readonly enqueueConfigTask?: <T>(task: () => Promise<T>) => Promise<T>;
  readonly onSweepApplied: (update: {
    setupPatch: Partial<SetupV3>;
    input: InputV3;
    revisions: RevisionToken;
    physicsConfigHash: string;
    experimentConfigHash: string;
    inputEventSeq: number;
    staticFeatures?: StaticFeatures;
  }) => void;
  readonly showToast: (msg: string, durationMs?: number) => void;
}

export interface SweepPoolRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  readonly hasBrokenWorker: boolean;
  startSweep(request: SweepRequestV1, sink?: SweepEventSink): Promise<SweepResultV1>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<boolean | void>;
  dispose(): Promise<void>;
}

export interface SweepPoolFactoryParams {
  readonly concurrency: number;
  readonly view: ViewV3;
}

export type SweepPoolFactory = (params: SweepPoolFactoryParams) => SweepPoolRunner;

export interface SweepControllerOptions {
  /** Override adaptive worker count (defaults to adaptive count based on hardwareConcurrency). */
  readonly workerCount?: number;
  /** Composition-root factory creating the worker-pool sweep runner (injected from app/composition). */
  readonly poolFactory?: SweepPoolFactory;
  /** Optional override for registering pooled SweepResultV1 on the live owner (used by unit tests). */
  readonly registerSweepResult?: (
    request: SweepRequestV1,
    result: SweepResultV1,
    options?: { crossBackend?: boolean },
  ) => Promise<void> | void;
  /** Marks sweep results as originating from a cross-engine backend (e.g. tauri-hybrid native rayon, v5.4 §10.3 < 1e-6). */
  readonly crossBackend?: boolean;
  /** Optional native Tauri Rayon sweep runner override (injected from app/composition). */
  readonly nativeSweepRunner?: NativeSweepRunner;
  /** Optional lazy factory for creating a native sweep runner (injected from app/composition). */
  readonly nativeSweepRunnerFactory?: NativeSweepRunnerFactory;
}

export interface SweepStartOptions {
  /** Optional integration duration override in seconds (e.g. 6.0 for §10.2 contract benchmark). */
  readonly durationS?: number;
}

interface CompletedSweepRecord {
  readonly request: SweepRequestV1;
  readonly result: SweepResultV1;
  readonly xValues: readonly number[];
  readonly yValues: readonly number[];
  readonly baseRevisions: RevisionToken;
  readonly basePhysicsConfigHash: string;
  readonly baseExperimentConfigHash: string;
}

interface PartialSweepGridBuffer {
  readonly request: SweepRequestV1;
  readonly xValues: readonly number[];
  readonly yValues: readonly number[];
  readonly cells: Map<number, QueuedCellUpdate>;
}

interface QueuedCellUpdate {
  readonly cellIndex: number;
  readonly metrics: readonly number[];
  readonly status: SweepCellEvent['status'];
}

type SweepApplyAckPayload = CommandAck & {
  cellIndex?: number;
  metrics?: number[];
  trim?: SweepTrimCell;
  totalSteps?: number;
  activeSteps?: number;
  tailSteps?: number;
  sampleCount?: number;
  staticFeatures?: StaticFeatures | null;
};

function adaptiveWorkerCount(override?: number): number {
  if (typeof override === 'number' && Number.isInteger(override) && override >= 1) {
    return override;
  }
  const cores = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
    ? navigator.hardwareConcurrency
    : 4;
  if (cores >= 8) {
    return Math.min(6, Math.max(4, Math.floor(cores / 2)));
  }
  return Math.max(2, Math.min(3, cores - 1));
}

function sameBitwiseMetric(a: number, b: number): boolean {
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  return Object.is(a, b);
}

function metricAbsDiff(a: number, b: number): number {
  if (Number.isNaN(a) && Number.isNaN(b)) return 0;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return a === b ? 0 : Number.POSITIVE_INFINITY;
  return Math.abs(a - b);
}

export function createSweepController(
  host: SweepControllerHost,
  options: SweepControllerOptions = {},
) {
  const initialSetup = host.getSetup();
  const defaultXPath: NumericSetupPath = 'setup.wheelRateF';
  const defaultYPath: NumericSetupPath = 'setup.wheelRateR';
  const [initXMin, initXMax] = computeDefaultAxisRange(defaultXPath, initialSetup);
  const [initYMin, initYMax] = computeDefaultAxisRange(defaultYPath, initialSetup);

  // Configuration signals
  const [xAxisPath, setXAxisPathSignal] = createSignal<NumericSetupPath>(defaultXPath);
  const [yAxisPath, setYAxisPathSignal] = createSignal<NumericSetupPath>(defaultYPath);
  const [xMin, setXMinSignal] = createSignal<number>(initXMin);
  const [xMax, setXMaxSignal] = createSignal<number>(initXMax);
  const [yMin, setYMinSignal] = createSignal<number>(initYMin);
  const [yMax, setYMaxSignal] = createSignal<number>(initYMax);
  const [gridSize, setGridSizeSignal] = createSignal<SweepGridPreset['id']>('32x32');
  const [maneuverId, setManeuverIdSignal] = createSignal<SweepManeuverPresetId>('kerbStrike');
  const [metricId, setMetricIdSignal] = createSignal<CarpetMetricId>('cplvN');
  const [colormap, setColormapSignal] = createSignal<CarpetColormapId>('viridis');
  const [showContours, setShowContoursSignal] = createSignal<boolean>(true);

  // Execution & result signals
  const [status, setStatus] = createSignal<SweepStatus>('idle');
  const [completedCells, setCompletedCells] = createSignal<number>(0);
  const [totalCells, setTotalCells] = createSignal<number>(0);
  const [elapsedMs, setElapsedMs] = createSignal<number>(0);
  const [runId, setRunId] = createSignal<string | null>(null);
  const [baseRevisions, setBaseRevisions] = createSignal<RevisionToken | null>(null);
  const [basePhysicsConfigHash, setBasePhysicsConfigHash] = createSignal<string | null>(null);
  const [baseExperimentConfigHash, setBaseExperimentConfigHash] = createSignal<string | null>(null);
  const [registrationStale, setRegistrationStale] = createSignal<boolean>(false);
  const [lastError, setLastError] = createSignal<string | null>(null);
  const [staleError, setStaleError] = createSignal<string | null>(null);
  const [applying, setApplying] = createSignal<boolean>(false);
  const [lastApplyResult, setLastApplyResult] = createSignal<SweepApplySummary | null>(null);

  // Interaction & viewport signals
  const [hoveredCell, setHoveredCell] = createSignal<CarpetCellHover | null>(null);
  const [selectedCell, setSelectedCell] = createSignal<CarpetCellHover | null>(null);
  const [viewport, setViewport] = createSignal<CarpetViewportSnapshot | null>(null);

  const metricList: readonly CarpetMetricDef[] = Object.freeze(
    CARPET_METRIC_IDS.map((id) => CARPET_METRIC_CATALOG[id]),
  );

  // Non-reactive internal handles
  let pool: SweepPoolRunner | null = null;
  let nativeRunner: NativeSweepRunner | null = options.nativeSweepRunner ?? null;
  const useNativeBackend = (): boolean =>
    Boolean(options.nativeSweepRunner || options.nativeSweepRunnerFactory);
  let renderer: CarpetPlotRenderer | null = null;
  let resizeObserver: ResizeObserver | null = null;
  let completedRun: CompletedSweepRecord | null = null;
  let partialGridBuffer: PartialSweepGridBuffer | null = null;
  let activeRunId: string | null = null;
  let startGeneration = 0;
  let startTransitionQueue: Promise<void> = Promise.resolve();
  let applyInFlight = false;
  let runSeq = 0;
  let runStartedAtMs = 0;
  let disposed = false;

  // rAF-coalesced streaming batch (zero per-cell SolidJS writes or WebGL draws).
  let pendingCells: QueuedCellUpdate[] = [];
  let latestCompletedCount = 0;
  let flushRafId = 0;

  const stale: Accessor<boolean> = () => {
    const rev = baseRevisions();
    const hash = basePhysicsConfigHash();
    if (!rev || !hash) return false;
    if (registrationStale()) return true;
    const curRev = host.getRevisions();
    const curHash = host.getPhysicsConfigHash();
    return curHash !== hash
      || curRev.geometryRevision !== rev.geometryRevision
      || curRev.setupRevision !== rev.setupRevision;
  };

  function getGridPreset(): SweepGridPreset {
    return SWEEP_GRID_PRESETS.find((p) => p.id === gridSize()) ?? SWEEP_GRID_PRESETS[2]!;
  }

  function syncCurrentSetupMarker(): void {
    if (!renderer) return;
    const setup = host.getSetup();
    const activeReq = completedRun?.request ?? partialGridBuffer?.request ?? null;
    const xMeta = SWEEP_AXIS_BY_PATH[activeReq?.axes[0].path ?? xAxisPath()];
    const yMeta = SWEEP_AXIS_BY_PATH[activeReq?.axes[1].path ?? yAxisPath()];
    renderer.setCurrentSetupPoint(xMeta.readCurrent(setup), yMeta.readCurrent(setup));
  }

  function flushPendingCells(): void {
    flushRafId = 0;
    const batchCells = pendingCells;
    if (batchCells.length > 0) {
      pendingCells = [];
      if (renderer) {
        for (let i = 0; i < batchCells.length; i += 1) {
          const item = batchCells[i]!;
          renderer.setCellByIndex(item.cellIndex, item.metrics, item.status);
        }
        renderer.render();
      }
    }
    const elapsed = runStartedAtMs > 0 ? Math.max(0, performance.now() - runStartedAtMs) : elapsedMs();
    batch(() => {
      setCompletedCells(latestCompletedCount);
      setElapsedMs(elapsed);
      if (renderer) setViewport(renderer.getViewportSnapshot());
    });
  }

  function scheduleCellFlush(): void {
    if (flushRafId !== 0) return;
    if (typeof requestAnimationFrame === 'function') {
      flushRafId = requestAnimationFrame(flushPendingCells);
    } else {
      flushPendingCells();
    }
  }

  function cancelScheduledFlush(): void {
    if (flushRafId !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(flushRafId);
      flushRafId = 0;
    }
  }

  async function destroyPool(target: SweepPoolRunner | null): Promise<void> {
    if (!target) return;
    if (pool === target) {
      pool = null;
    }
    await target.dispose().catch(() => undefined);
  }

  function ensureNativeRunner(): NativeSweepRunner {
    if (nativeRunner && !nativeRunner.isDisposed) return nativeRunner;
    if (options.nativeSweepRunner) {
      nativeRunner = options.nativeSweepRunner;
      return nativeRunner;
    }
    if (options.nativeSweepRunnerFactory) {
      nativeRunner = options.nativeSweepRunnerFactory();
      return nativeRunner;
    }
    throw new ProtocolException('E_UNSUPPORTED', '原生扫参后端不可用');
  }

  function ensurePool(): SweepPoolRunner {
    if (pool && !pool.isDisposed && !pool.hasBrokenWorker) return pool;
    if (pool) {
      const stalePool = pool;
      pool = null;
      void stalePool.dispose().catch(() => undefined);
    }
    if (!options.poolFactory) {
      throw new ProtocolException(
        'E_UNSUPPORTED',
        'Sweep worker pool factory was not provided to createSweepController',
      );
    }
    const count = adaptiveWorkerCount(options.workerCount);
    pool = options.poolFactory({
      concurrency: count,
      view: host.getView(),
    });
    return pool;
  }

  function setXAxis(path: NumericSetupPath): void {
    if (!SWEEP_AXIS_BY_PATH[path]) return;
    const prevX = xAxisPath();
    const curY = yAxisPath();
    const setup = host.getSetup();
    batch(() => {
      if (path === curY) {
        setYAxisPathSignal(prevX);
        const [nyMin, nyMax] = computeDefaultAxisRange(prevX, setup);
        setYMinSignal(nyMin);
        setYMaxSignal(nyMax);
      }
      setXAxisPathSignal(path);
      const [nxMin, nxMax] = computeDefaultAxisRange(path, setup);
      setXMinSignal(nxMin);
      setXMaxSignal(nxMax);
    });
  }

  function setYAxis(path: NumericSetupPath): void {
    if (!SWEEP_AXIS_BY_PATH[path]) return;
    const curX = xAxisPath();
    const prevY = yAxisPath();
    const setup = host.getSetup();
    batch(() => {
      if (path === curX) {
        setXAxisPathSignal(prevY);
        const [nxMin, nxMax] = computeDefaultAxisRange(prevY, setup);
        setXMinSignal(nxMin);
        setXMaxSignal(nxMax);
      }
      setYAxisPathSignal(path);
      const [nyMin, nyMax] = computeDefaultAxisRange(path, setup);
      setYMinSignal(nyMin);
      setYMaxSignal(nyMax);
    });
  }

  function setXRange(rawMin: number, rawMax: number): void {
    const [lo, hi] = clampAxisRange(xAxisPath(), rawMin, rawMax);
    batch(() => {
      setXMinSignal(lo);
      setXMaxSignal(hi);
    });
  }

  function setYRange(rawMin: number, rawMax: number): void {
    const [lo, hi] = clampAxisRange(yAxisPath(), rawMin, rawMax);
    batch(() => {
      setYMinSignal(lo);
      setYMaxSignal(hi);
    });
  }

  function setGridSize(id: SweepGridPreset['id']): void {
    if (!SWEEP_GRID_PRESETS.some((p) => p.id === id)) return;
    setGridSizeSignal(id);
  }

  function setManeuver(id: SweepManeuverPresetId): void {
    if (!SWEEP_MANEUVER_BY_ID[id]) return;
    setManeuverIdSignal(id);
  }

  function setMetric(id: CarpetMetricId): void {
    if (!CARPET_METRIC_CATALOG[id]) return;
    setMetricIdSignal(id);
    if (renderer) {
      renderer.setMetric(id);
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
      const curSel = selectedCell();
      if (curSel) {
        setSelectedCell(renderer.getCellInfo(curSel.ix, curSel.iy));
      }
    }
  }

  function setColormap(id: CarpetColormapId): void {
    setColormapSignal(id);
    if (renderer) {
      renderer.setColormap(id);
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
    }
  }

  function setShowContours(enabled: boolean): void {
    setShowContoursSignal(enabled);
    if (renderer) {
      renderer.setShowContours(enabled);
      renderer.render();
    }
  }

  function syncRendererWithCompletedRun(): void {
    if (!renderer || !completedRun) return;
    const { request, result, xValues, yValues } = completedRun;
    const xMeta = SWEEP_AXIS_BY_PATH[request.axes[0].path];
    const yMeta = SWEEP_AXIS_BY_PATH[request.axes[1].path];
    renderer.setGridConfig({
      xAxis: { path: xMeta.path, label: xMeta.label, unit: xMeta.unit },
      yAxis: { path: yMeta.path, label: yMeta.label, unit: yMeta.unit },
      xValues,
      yValues,
      metricId: metricId(),
      metricOrder: request.metrics,
    });
    renderer.applySweepResult(result, metricId());
    syncCurrentSetupMarker();
    const curSel = selectedCell();
    if (curSel) {
      renderer.setSelectedCell(curSel.ix, curSel.iy);
    }
    renderer.render();
    setViewport(renderer.getViewportSnapshot());
  }

  function mountCanvas(canvas: HTMLCanvasElement): () => void {
    unmountCanvas();
    const r = new CarpetPlotRenderer(canvas, {
      colormap: colormap(),
      showContours: showContours(),
      onHoverChange: (hover) => {
        setHoveredCell(hover);
      },
      onCellClick: (cell) => {
        setSelectedCell(cell);
        renderer?.setSelectedCell(cell.ix, cell.iy);
        renderer?.render();
        if (completedRun && status() === 'completed') {
          void applyCell(cell.ix, cell.iy);
        }
      },
      onViewportChange: (vp) => {
        setViewport(vp);
      },
    });
    renderer = r;
    const rect = canvas.getBoundingClientRect();
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    r.resize(
      Math.max(240, Math.round(rect.width || 560)),
      Math.max(200, Math.round(rect.height || 360)),
      dpr,
    );
    r.attachInteraction(canvas);

    if (completedRun) {
      syncRendererWithCompletedRun();
    } else if (partialGridBuffer) {
      // R4-F40: Retain streamed partial cells when reopening modal during or after a cancelled sweep.
      const { request, xValues, yValues, cells } = partialGridBuffer;
      const xMeta = SWEEP_AXIS_BY_PATH[request.axes[0].path];
      const yMeta = SWEEP_AXIS_BY_PATH[request.axes[1].path];
      r.setGridConfig({
        xAxis: { path: xMeta.path, label: xMeta.label, unit: xMeta.unit },
        yAxis: { path: yMeta.path, label: yMeta.label, unit: yMeta.unit },
        xValues,
        yValues,
        metricId: metricId(),
        metricOrder: request.metrics,
      });
      for (const item of cells.values()) {
        r.setCellByIndex(item.cellIndex, item.metrics, item.status);
      }
      if (pendingCells.length > 0) {
        for (let i = 0; i < pendingCells.length; i += 1) {
          const item = pendingCells[i]!;
          r.setCellByIndex(item.cellIndex, item.metrics, item.status);
        }
        pendingCells = [];
      }
      syncCurrentSetupMarker();
      r.render();
      setViewport(r.getViewportSnapshot());
    } else {
      const preset = getGridPreset();
      const xMeta = SWEEP_AXIS_BY_PATH[xAxisPath()];
      const yMeta = SWEEP_AXIS_BY_PATH[yAxisPath()];
      const [loX, hiX] = clampAxisRange(xAxisPath(), xMin(), xMax());
      const [loY, hiY] = clampAxisRange(yAxisPath(), yMin(), yMax());
      const xValues = resolveSweepAxisValues({ path: xMeta.path, start: loX, end: hiX, count: preset.nx });
      const yValues = resolveSweepAxisValues({ path: yMeta.path, start: loY, end: hiY, count: preset.ny });
      r.setGridConfig({
        xAxis: { path: xMeta.path, label: xMeta.label, unit: xMeta.unit },
        yAxis: { path: yMeta.path, label: yMeta.label, unit: yMeta.unit },
        xValues,
        yValues,
        metricId: metricId(),
        metricOrder: ALL_SWEEP_METRICS,
      });
      syncCurrentSetupMarker();
      r.render();
      setViewport(r.getViewportSnapshot());
    }

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !renderer) return;
        const { width, height } = entry.contentRect;
        if (width > 16 && height > 16) {
          const curDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
          renderer.resize(Math.round(width), Math.round(height), curDpr);
          renderer.render();
          setViewport(renderer.getViewportSnapshot());
        }
      });
      resizeObserver.observe(canvas);
    }

    return () => {
      unmountCanvas();
    };
  }

  function unmountCanvas(): void {
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
  }

  /**
   * Starts a pooled dual-parameter sweep on background Workers while the live
   * 3D viewport and live PhysicsWorker continue stepping uninterrupted.
   * Serialized against concurrent start/cancel/release transitions (R4-F20).
   */
  async function startSweep(runOptions?: SweepStartOptions): Promise<SweepResultV1 | null> {
    if (disposed) return null;
    const liveClient = host.getClient();
    if (!liveClient || !liveClient.isReady) {
      const msg = '物理引擎尚未就绪，无法启动参数扫参';
      setLastError(msg);
      host.showToast(msg);
      return null;
    }

    const myGen = ++startGeneration;
    let releaseStartLock!: () => void;
    const prevTransition = startTransitionQueue;
    startTransitionQueue = new Promise<void>((resolve) => {
      releaseStartLock = resolve;
    });

    let activePool: SweepPoolRunner | null = null;
    let activeNative: NativeSweepRunner | null = null;
    let request: SweepRequestV1;
    let xValues: number[];
    let yValues: number[];
    let total: number;
    let capturedRevisions: RevisionToken;
    let capturedPhysicsHash: string;
    let sweepRunId: string;
    const runUsesNative = useNativeBackend();

    try {
      await prevTransition;
      if (disposed || myGen !== startGeneration) return null;

      if (nativeRunner && (nativeRunner.activeRunId || activeRunId)) {
        const cancelId = nativeRunner.activeRunId ?? activeRunId;
        if (cancelId) await nativeRunner.cancelSweep(cancelId).catch(() => undefined);
      }
      if (pool && pool.activeRunId) {
        await pool.cancelSweep(pool.activeRunId).catch(() => undefined);
      } else if (activeRunId && pool) {
        await pool.cancelSweep(activeRunId).catch(() => undefined);
      }
      if (disposed || myGen !== startGeneration) return null;

      const xPath = xAxisPath();
      const yPath = yAxisPath();
      if (xPath === yPath) {
        const msg = 'X 轴与 Y 轴不能选择同一调校参数';
        setLastError(msg);
        host.showToast(msg);
        return null;
      }

      if (runUsesNative) {
        activeNative = ensureNativeRunner();
        if (completedRun) {
          await activeNative.releaseResult(completedRun.request.runId).catch(() => undefined);
        }
      } else {
        activePool = ensurePool();
        if (completedRun) {
          await activePool.releaseResult(completedRun.request.runId).catch(() => undefined);
        }
      }
      if (disposed || myGen !== startGeneration) return null;

      const preset = getGridPreset();
      const maneuver = SWEEP_MANEUVER_BY_ID[maneuverId()]!;
      const durationS = typeof runOptions?.durationS === 'number' && Number.isFinite(runOptions.durationS) && runOptions.durationS > 0
        ? runOptions.durationS
        : maneuver.durationS;
      const [loX, hiX] = clampAxisRange(xPath, xMin(), xMax());
      const [loY, hiY] = clampAxisRange(yPath, yMin(), yMax());
      capturedRevisions = { ...host.getRevisions() };
      capturedPhysicsHash = host.getPhysicsConfigHash();
      const capturedInputEventSeq = host.getInputEventSeq();
      sweepRunId = `carpet:${Date.now()}:${++runSeq}`;

      request = {
        runId: sweepRunId,
        base: {
          spec: { ...host.getSpec() },
          setup: { ...host.getSetup() },
          condition: { ...host.getCondition() },
          input: maneuver.buildInput(),
        },
        baseRevisions: capturedRevisions,
        baseInputEventSeq: capturedInputEventSeq,
        axes: [
          { path: xPath, start: loX, end: hiX, count: preset.nx },
          { path: yPath, start: loY, end: hiY, count: preset.ny },
        ],
        metrics: [...ALL_SWEEP_METRICS],
        durationS,
        stepHz: 500,
        seed: 0,
        tailPolicy: 'preset',
      };

      xValues = resolveSweepAxisValues(request.axes[0]);
      yValues = resolveSweepAxisValues(request.axes[1]);
      total = preset.nx * preset.ny;
      const xMeta = SWEEP_AXIS_BY_PATH[xPath];
      const yMeta = SWEEP_AXIS_BY_PATH[yPath];

      activeRunId = sweepRunId;
      completedRun = null;
      partialGridBuffer = {
        request,
        xValues,
        yValues,
        cells: new Map(),
      };
      pendingCells = [];
      latestCompletedCount = 0;
      cancelScheduledFlush();
      runStartedAtMs = performance.now();

      batch(() => {
        setStatus('running');
        setRunId(sweepRunId);
        setCompletedCells(0);
        setTotalCells(total);
        setElapsedMs(0);
        setBaseRevisions(capturedRevisions);
        setBasePhysicsConfigHash(capturedPhysicsHash);
        setBaseExperimentConfigHash(null);
        setRegistrationStale(false);
        setLastError(null);
        setStaleError(null);
        setSelectedCell(null);
        setHoveredCell(null);
        setLastApplyResult(null);
      });

      if (renderer) {
        renderer.setGridConfig({
          xAxis: { path: xMeta.path, label: xMeta.label, unit: xMeta.unit },
          yAxis: { path: yMeta.path, label: yMeta.label, unit: yMeta.unit },
          xValues,
          yValues,
          metricId: metricId(),
          metricOrder: request.metrics,
        });
        syncCurrentSetupMarker();
        renderer.render();
        setViewport(renderer.getViewportSnapshot());
      }
    } finally {
      releaseStartLock();
    }

    const isCurrentRun = (): boolean =>
      !disposed && activeRunId === sweepRunId && myGen === startGeneration;

    const releaseActiveRun = async (id: string): Promise<void> => {
      if (activeNative) {
        await activeNative.releaseResult(id).catch(() => undefined);
      } else if (activePool) {
        await activePool.releaseResult(id).catch(() => undefined);
      }
    };

    try {
      const sink = {
        onCell(event: SweepCellEvent) {
          if (!isCurrentRun()) return;
          const item: QueuedCellUpdate = {
            cellIndex: event.cellIndex,
            metrics: event.metrics,
            status: event.status,
          };
          partialGridBuffer?.cells.set(event.cellIndex, item);
          pendingCells.push(item);
          latestCompletedCount = Math.max(latestCompletedCount, partialGridBuffer?.cells.size ?? pendingCells.length);
          scheduleCellFlush();
        },
        onProgress(event: { completedCount: number }) {
          if (!isCurrentRun()) return;
          latestCompletedCount = Math.max(latestCompletedCount, event.completedCount);
          scheduleCellFlush();
        },
      };
      const result = activeNative
        ? await activeNative.startSweep(request, sink)
        : await activePool!.startSweep(request, sink);

      if (!isCurrentRun()) {
        await releaseActiveRun(sweepRunId);
        return result;
      }

      cancelScheduledFlush();
      latestCompletedCount = result.completedCount;
      const finalElapsedMs = Math.max(0, performance.now() - runStartedAtMs);

      if (result.status === 'cancelled') {
        flushPendingCells();
        activeRunId = null;
        batch(() => {
          setStatus('cancelled');
          setCompletedCells(result.completedCount);
          setElapsedMs(finalElapsedMs);
        });
        await releaseActiveRun(sweepRunId);
        host.showToast(`扫参已取消（已完成 ${result.completedCount}/${total}）`);
        return result;
      }

      if (result.status !== 'completed') {
        flushPendingCells();
        activeRunId = null;
        const msg = `扫参未完成（status=${result.status}）`;
        batch(() => {
          setStatus('error');
          setLastError(msg);
          setElapsedMs(finalElapsedMs);
        });
        await releaseActiveRun(sweepRunId);
        return result;
      }

      // Register the completed aggregate on the live PhysicsWorker so one-click
      // `applyCell()` executes Rust `sweep_apply` atomically.
      // In tauri-hybrid native rayon mode, mark `crossBackend: true` per Contract §10.3 (< 1e-6).
      let regStale = false;
      const isCross = options.crossBackend === true || runUsesNative;
      const regOpts = isCross ? { crossBackend: true } : undefined;
      try {
        if (options.registerSweepResult) {
          await options.registerSweepResult(request, result, regOpts);
        } else {
          if (typeof liveClient.registerSweepResult !== 'function') {
            throw new ProtocolException(
              'E_UNSUPPORTED',
              'Live backend does not support registerSweepResult',
            );
          }
          await liveClient.registerSweepResult(request, result, regOpts);
        }
      } catch (err) {
        if (err instanceof ProtocolException && err.code === 'E_STALE_REVISION') {
          regStale = true;
        } else {
          throw err;
        }
      }

      if (!isCurrentRun()) {
        await releaseActiveRun(sweepRunId);
        return result;
      }

      completedRun = {
        request,
        result,
        xValues,
        yValues,
        baseRevisions: capturedRevisions,
        basePhysicsConfigHash: capturedPhysicsHash,
        baseExperimentConfigHash: result.experimentConfigHash,
      };
      partialGridBuffer = null;
      activeRunId = null;
      pendingCells = [];

      if (renderer) {
        renderer.applySweepResult(result, metricId());
        syncCurrentSetupMarker();
        renderer.render();
      }

      batch(() => {
        setStatus('completed');
        setCompletedCells(result.completedCount);
        setElapsedMs(finalElapsedMs);
        setBaseExperimentConfigHash(result.experimentConfigHash);
        setRegistrationStale(regStale);
        if (renderer) setViewport(renderer.getViewportSnapshot());
      });

      host.showToast(`扫参完成：${result.completedCount}/${total} 格 · ${(finalElapsedMs / 1000).toFixed(2)}s`);
      return result;
    } catch (error) {
      await releaseActiveRun(sweepRunId);
      // R4-F21: Tear down poisoned/broken pool so subsequent sweeps rebuild cleanly.
      if (activePool && (activePool.hasBrokenWorker || activePool.isDisposed)) {
        await destroyPool(activePool);
      }
      if (!isCurrentRun()) {
        return null;
      }
      cancelScheduledFlush();
      activeRunId = null;
      const msg = error instanceof Error ? error.message : String(error);
      batch(() => {
        setStatus('error');
        setLastError(msg);
        setElapsedMs(Math.max(0, performance.now() - runStartedAtMs));
      });
      host.showToast(`扫参失败：${msg}`);
      return null;
    }
  }

  /** Immediately cancels any active background sweep and waits for pool cleanup. */
  async function cancelSweep(): Promise<void> {
    if (nativeRunner) {
      const nativeId = nativeRunner.activeRunId ?? activeRunId;
      if (nativeId) {
        await nativeRunner.cancelSweep(nativeId).catch(() => undefined);
      }
    }
    const targetPool = pool;
    const idToCancel = targetPool?.activeRunId ?? activeRunId;
    if (!targetPool || !idToCancel) return;
    await targetPool.cancelSweep(idToCancel).catch(() => undefined);
  }

  /** Exports the completed native Rayon sweep grid to Apache Parquet (Contract §8.6.2). */
  async function exportParquet(directPath?: string): Promise<FileSaveResult | null> {
    if (!useNativeBackend()) {
      const msg = 'Parquet 导出仅在原生桌面端（Tauri）宿主可用';
      setLastError(msg);
      host.showToast(msg);
      return null;
    }
    const run = completedRun;
    if (!run || status() !== 'completed') {
      host.showToast('请先完成一次扫参后再导出 .parquet');
      return null;
    }
    const runner = ensureNativeRunner();
    const suggested = `fs01-sweep-${run.request.axes[0].path.replace('setup.', '')}-${run.request.axes[1].path.replace('setup.', '')}.parquet`;
    try {
      setLastError(null);
      const saved = await runner.exportParquet(run.request.runId, suggested, directPath);
      if (saved.saved) {
        host.showToast(`已导出 Parquet 扫参网格（${(saved.byteLength / 1024).toFixed(1)} KiB）`);
      } else {
        host.showToast('已取消 Parquet 导出');
      }
      return saved;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setLastError(msg);
      host.showToast(`Parquet 导出失败：${msg}`);
      return null;
    }
  }

  /**
   * One-click atomic cell application via live `PhysicsWorkerClient.applySweepCell`.
   * Rejects cleanly with `E_STALE_REVISION` if `spec`/`setup`/`condition` diverged
   * after the sweep was captured, without mutating the current setup.
   */
  async function applyCell(ix: number, iy: number): Promise<SweepApplySummary | null> {
    if (applyInFlight) return null;
    const liveClient = host.getClient();
    const run = completedRun;
    if (!liveClient || !liveClient.isReady || !run || status() !== 'completed') {
      return null;
    }
    const nx = run.request.axes[0].count;
    const ny = run.request.axes[1].count;
    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) {
      return null;
    }
    const cellIndex = ix * ny + iy;
    const cellStatus = run.result.cellStatus[cellIndex];
    if (cellStatus !== 0) {
      const msg = `单元格 (${ix}, ${iy}) 未成功收敛（status=${cellStatus}），无法应用`;
      setLastError(msg);
      host.showToast(msg);
      return null;
    }

    applyInFlight = true;
    setApplying(true);
    setStaleError(null);
    setLastError(null);

    const runSerialized = host.enqueueConfigTask ?? (<T,>(fn: () => Promise<T>) => fn());

    try {
      return await runSerialized(async () => {
        const currentClient = host.getClient();
        const currentRun = completedRun;
        if (disposed || !currentClient || !currentClient.isReady || !currentRun || status() !== 'completed') {
          return null;
        }

        const applyReq: SweepCellApplyRequest = {
          runId: currentRun.request.runId,
          cellIndex,
          expected: {
            revisions: { ...currentRun.baseRevisions },
            physicsConfigHash: currentRun.basePhysicsConfigHash,
            experimentConfigHash: currentRun.result.experimentConfigHash,
            inputEventSeq: currentRun.request.baseInputEventSeq,
          },
        };

        const ack = (await currentClient.applySweepCell(applyReq)) as SweepApplyAckPayload;
        const xPath = currentRun.request.axes[0].path;
        const yPath = currentRun.request.axes[1].path;
        const xMeta = SWEEP_AXIS_BY_PATH[xPath];
        const yMeta = SWEEP_AXIS_BY_PATH[yPath];
        const xValue = currentRun.xValues[ix]!;
        const yValue = currentRun.yValues[iy]!;

        const cellMetrics = currentRun.result.metrics.map((series) => series.values[cellIndex]!);
        // R4-F26: Never fall back to cellMetrics when ack.metrics is absent (prevents tautological bitExact=true).
        const hasAuthoritativeMetrics = Array.isArray(ack.metrics) && ack.metrics.length === cellMetrics.length;
        const appliedMetrics = hasAuthoritativeMetrics ? [...ack.metrics!] : [];
        let maxAbsDiff = hasAuthoritativeMetrics ? 0 : Number.POSITIVE_INFINITY;
        let bitExact = hasAuthoritativeMetrics;
        if (hasAuthoritativeMetrics) {
          for (let i = 0; i < cellMetrics.length; i += 1) {
            const a = appliedMetrics[i]!;
            const b = cellMetrics[i]!;
            const diff = metricAbsDiff(a, b);
            if (diff > maxAbsDiff) maxAbsDiff = diff;
            if (!sameBitwiseMetric(a, b)) bitExact = false;
          }
        }
        const isCrossBackend = options.crossBackend === true || useNativeBackend();
        const withinTolerance = isCrossBackend ? (hasAuthoritativeMetrics && maxAbsDiff < 1e-6) : bitExact;

        // Read authoritative hashes & inputEventSeq without mutating the applied live state.
        const snap = await currentClient.captureSnapshot();
        const setupPatch: Partial<SetupV3> = {
          [xMeta.key]: xValue,
          [yMeta.key]: yValue,
        };
        host.onSweepApplied({
          setupPatch,
          input: snap.replay.currentInput,
          revisions: { ...ack.revisions },
          physicsConfigHash: snap.replay.physicsConfigHash,
          experimentConfigHash: snap.replay.experimentConfigHash,
          inputEventSeq: snap.replay.inputEventSeq,
          ...(ack.staticFeatures ? { staticFeatures: ack.staticFeatures } : {}),
        });

        const summary: SweepApplySummary = {
          runId: currentRun.request.runId,
          cellIndex,
          ix,
          iy,
          xPath,
          yPath,
          xValue,
          yValue,
          appliedMetrics,
          cellMetrics,
          metricOrder: currentRun.request.metrics,
          maxAbsDiff,
          bitExact,
          crossBackend: isCrossBackend,
          withinTolerance,
          totalSteps: ack.totalSteps ?? currentRun.result.totalSteps,
          sampleCount: ack.sampleCount ?? 0,
          appliedAtIso: new Date().toISOString(),
        };

        batch(() => {
          setLastApplyResult(summary);
          setStaleError(null);
        });
        syncCurrentSetupMarker();
        if (renderer) {
          renderer.setSelectedCell(ix, iy);
          renderer.render();
          setViewport(renderer.getViewportSnapshot());
        }
        const matchBadge = bitExact
          ? 'bit-exact'
          : Number.isFinite(maxAbsDiff)
            ? `diff=${maxAbsDiff.toExponential(2)}`
            : '未返回校验指标';
        host.showToast(
          `已应用 (${xMeta.shortLabel}=${xValue.toFixed(xMeta.precision)}, ${yMeta.shortLabel}=${yValue.toFixed(yMeta.precision)}) · ${matchBadge}`,
        );
        return summary;
      });
    } catch (error) {
      if (error instanceof ProtocolException && error.code === 'E_STALE_REVISION') {
        const msg = `E_STALE_REVISION: 调校/工况在扫参后已变更，拒绝应用过期单元格（当前调校未被修改）`;
        batch(() => {
          setStaleError(msg);
          setRegistrationStale(true);
        });
        host.showToast(msg, 3600);
        return null;
      }
      const msg = error instanceof Error ? error.message : String(error);
      setLastError(msg);
      host.showToast(`应用单元格失败：${msg}`);
      return null;
    } finally {
      applyInFlight = false;
      setApplying(false);
    }
  }

  /** Refreshes the live-setup crosshair on the carpet plot whenever user setup changes. */
  function notifyLiveConfigChanged(): void {
    syncCurrentSetupMarker();
    if (renderer) {
      renderer.render();
    }
  }

  function getCellInfo(ix: number, iy: number): CarpetCellHover | null {
    if (renderer) return renderer.getCellInfo(ix, iy);
    if (!completedRun) return null;
    const { request, result, xValues, yValues } = completedRun;
    const nx = request.axes[0].count;
    const ny = request.axes[1].count;
    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) return null;
    const cellIndex = ix * ny + iy;
    const metricsMap: Partial<Record<CarpetMetricId, number>> = {};
    for (let i = 0; i < result.metrics.length; i += 1) {
      const m = result.metrics[i]!;
      metricsMap[m.metric] = m.values[cellIndex]!;
    }
    const curMetric = metricId();
    const statusCode = result.cellStatus[cellIndex] ?? 255;
    return {
      ix,
      iy,
      cellIndex,
      xValue: xValues[ix]!,
      yValue: yValues[iy]!,
      metricId: curMetric,
      metricValue: metricsMap[curMetric] ?? Number.NaN,
      metrics: metricsMap,
      status: statusCode === 0 ? 'ok' : statusCode === 1 ? 'trim' : statusCode === 2 ? 'numerics' : statusCode === 3 ? 'cancelled' : statusCode === 4 ? 'invalid' : 'internal',
      statusCode,
      screenX: 0,
      screenY: 0,
    };
  }

  function getPerfStats(): OscilloscopePerfStats | null {
    return renderer?.getPerfStats() ?? null;
  }

  function getCompletedResult(): SweepResultV1 | null {
    return completedRun?.result ?? null;
  }

  function getCompletedRequest(): SweepRequestV1 | null {
    return completedRun?.request ?? null;
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    cancelScheduledFlush();
    unmountCanvas();
    const p = pool;
    pool = null;
    if (p) {
      await p.dispose().catch(() => undefined);
    }
    const nr = nativeRunner;
    nativeRunner = null;
    if (nr) {
      await nr.dispose().catch(() => undefined);
    }
  }

  return {
    // Catalogs (static)
    axes: SWEEP_AXIS_CATALOG as readonly SweepAxisCatalogEntry[],
    gridPresets: SWEEP_GRID_PRESETS as readonly SweepGridPreset[],
    maneuverPresets: SWEEP_MANEUVER_PRESETS as readonly SweepManeuverPreset[],
    metrics: metricList,
    isNativeBackend: useNativeBackend,
    canExportParquet: useNativeBackend,
    // Config accessors
    xAxisPath,
    yAxisPath,
    xMin,
    xMax,
    yMin,
    yMax,
    gridSize,
    maneuverId,
    metricId,
    colormap,
    showContours,
    // Execution & state accessors
    status,
    completedCells,
    totalCells,
    elapsedMs,
    runId,
    baseRevisions,
    basePhysicsConfigHash,
    baseExperimentConfigHash,
    stale,
    lastError,
    staleError,
    applying,
    lastApplyResult,
    // Interaction & viewport accessors
    hoveredCell,
    selectedCell,
    viewport,
    // Config mutators
    setXAxis,
    setYAxis,
    setXRange,
    setYRange,
    setGridSize,
    setManeuver,
    setMetric,
    setColormap,
    setShowContours,
    // Actions
    startSweep,
    cancelSweep,
    applyCell,
    exportParquet,
    mountCanvas,
    unmountCanvas,
    notifyLiveConfigChanged,
    // Diagnostics & verification helpers
    getRenderer: () => renderer,
    getCellInfo,
    getPerfStats,
    getCompletedResult,
    getCompletedRequest,
    dispose,
  };
}

export type SweepController = ReturnType<typeof createSweepController>;
