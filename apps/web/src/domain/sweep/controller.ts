import { batch, createSignal, type Accessor } from 'solid-js';
import {
  ProtocolException,
  normalizeBoundaryCondition,
  resolveSweepAxisValues,
  type NumericSetupPath,
  type PhysicsInputV1,
  type SetupV1,
  type StepHz,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepMetric,
  type SweepRequest,
  type SweepResult,
  type SweepTrimCell,
} from '@fs01/protocol';
import { clonePhysicsInput } from '../machines/envelope';
import type { FileSaveResult } from '../ports/file-sink';
import type { NativeSweepRunner, NativeSweepRunnerFactory } from '../ports/native-sweep';
import type {
  CarpetCellHover,
  CarpetCellMetrics,
  CarpetCellStatus,
  CarpetColormapId,
  CarpetMetricDef,
  CarpetMetricId,
  CarpetRendererPort,
  CarpetViewportSnapshot,
} from '../ports/viewport';
import {
  ALL_SWEEP_METRICS,
  SWEEP_AXIS_BY_PATH,
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_BY_ID,
  SWEEP_MANEUVER_PRESETS,
  SWEEP_METRIC_CATALOG,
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
  readonly cellMetrics: readonly number[];
  readonly metricOrder: readonly SweepMetric[];
  readonly appliedAtIso: string;
}

export interface SweepControllerHost {
  readonly getPhysicsInput: () => PhysicsInputV1;
  readonly getStepHz?: () => StepHz;
  readonly getSeed?: () => number;
  readonly isReadonly?: () => boolean;
  readonly applySetupPatch: (patch: Partial<SetupV1>) => Promise<boolean | void> | boolean | void;
  readonly showToast: (msg: string, durationMs?: number) => void;
}

export interface SweepPoolRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  readonly hasBrokenWorker: boolean;
  startSweep(request: SweepRequest, sink?: SweepEventSink): Promise<SweepResult>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<boolean | void>;
  dispose(): Promise<void>;
}

export interface SweepPoolFactoryParams {
  readonly concurrency: number;
}

export type SweepPoolFactory = (params: SweepPoolFactoryParams) => SweepPoolRunner;

export interface SweepControllerOptions {
  readonly workerCount?: number;
  readonly poolFactory?: SweepPoolFactory;
  readonly nativeSweepRunner?: NativeSweepRunner;
  readonly nativeSweepRunnerFactory?: NativeSweepRunnerFactory;
  readonly carpetRendererFactory?: (canvas: HTMLCanvasElement) => CarpetRendererPort;
}

interface CompletedSweepRecord {
  readonly request: SweepRequest;
  readonly result: SweepResult;
  readonly xValues: readonly number[];
  readonly yValues: readonly number[];
}

interface QueuedCellUpdate {
  readonly cellIndex: number;
  readonly metrics: readonly number[];
  readonly status: SweepCellEvent['status'];
}

interface PartialSweepGridBuffer {
  readonly request: SweepRequest;
  readonly xValues: readonly number[];
  readonly yValues: readonly number[];
  readonly cells: Map<number, QueuedCellUpdate>;
}

const CELL_STATUS_LABELS: readonly CarpetCellStatus[] = [
  'ok',
  'trim',
  'numerics',
  'cancelled',
  'invalid',
  'internal',
];

function decodeCellStatus(code: number): CarpetCellStatus {
  return CELL_STATUS_LABELS[code] ?? 'internal';
}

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

export function createSweepController(
  host: SweepControllerHost,
  options: SweepControllerOptions = {},
) {
  const initialSetup = host.getPhysicsInput().setup;
  const defaultXPath: NumericSetupPath = 'setup.torsionRateF';
  const defaultYPath: NumericSetupPath = 'setup.torsionRateR';
  const [initXMin, initXMax] = computeDefaultAxisRange(defaultXPath, initialSetup);
  const [initYMin, initYMax] = computeDefaultAxisRange(defaultYPath, initialSetup);

  const [xAxisPath, setXAxisPathSignal] = createSignal<NumericSetupPath>(defaultXPath);
  const [yAxisPath, setYAxisPathSignal] = createSignal<NumericSetupPath>(defaultYPath);
  const [xMin, setXMinSignal] = createSignal<number>(initXMin);
  const [xMax, setXMaxSignal] = createSignal<number>(initXMax);
  const [yMin, setYMinSignal] = createSignal<number>(initYMin);
  const [yMax, setYMaxSignal] = createSignal<number>(initYMax);
  const [gridPresetId, setGridPresetIdSignal] = createSignal<SweepGridPreset['id']>('16x16');
  const [maneuverId, setManeuverIdSignal] = createSignal<SweepManeuverPresetId>('kerbStrike');
  const [metricId, setMetricIdSignal] = createSignal<CarpetMetricId>('cplvN');
  const [colormap, setColormapSignal] = createSignal<CarpetColormapId>('viridis');
  const [showContours, setShowContoursSignal] = createSignal<boolean>(true);

  const [status, setStatus] = createSignal<SweepStatus>('idle');
  const [activeRunId, setActiveRunId] = createSignal<string | null>(null);
  const [completedCells, setCompletedCells] = createSignal(0);
  const [totalCells, setTotalCells] = createSignal(0);
  const [elapsedMs, setElapsedMs] = createSignal(0);
  const [errorMessage, setErrorMessage] = createSignal<string | null>(null);
  const [stale, setStale] = createSignal(false);
  const [staleError, setStaleError] = createSignal<string | null>(null);
  const [hasResult, setHasResult] = createSignal(false);
  const [hoverCell, setHoverCell] = createSignal<CarpetCellHover | null>(null);
  const [selectedCell, setSelectedCell] = createSignal<{ readonly ix: number; readonly iy: number } | null>(null);
  const [lastApply, setLastApply] = createSignal<SweepApplySummary | null>(null);
  const [applyingCell, setApplyingCell] = createSignal(false);
  const [viewport, setViewport] = createSignal<CarpetViewportSnapshot | null>(null);
  const [exportingParquet, setExportingParquet] = createSignal(false);

  const concurrency = adaptiveWorkerCount(options.workerCount);
  let pool: SweepPoolRunner | null = null;
  let nativeRunner: NativeSweepRunner | null = options.nativeSweepRunner ?? null;
  let activeRunBackend: 'native' | 'pool' | null = null;
  let lastResultBackend: 'native' | 'pool' | null = null;
  let renderer: CarpetRendererPort | null = null;
  let detachCanvasInteraction: (() => void) | null = null;
  let mountedCanvas: HTMLCanvasElement | null = null;
  let resizeObserver: ResizeObserver | null = null;

  let runSeq = 0;
  let currentRunPromise: Promise<SweepResult | null> | null = null;
  let lastCompleted: CompletedSweepRecord | null = null;
  let partialGrid: PartialSweepGridBuffer | null = null;
  let disposed = false;

  const pendingCellQueue: QueuedCellUpdate[] = [];
  let rafFlushId: number | null = null;
  let runStartMs = 0;

  const canUseNativeSweep = (): boolean =>
    Boolean(options.nativeSweepRunner || options.nativeSweepRunnerFactory);

  function ensureNativeRunner(): NativeSweepRunner | null {
    if (nativeRunner && !nativeRunner.isDisposed) return nativeRunner;
    if (options.nativeSweepRunnerFactory) {
      nativeRunner = options.nativeSweepRunnerFactory();
      return nativeRunner;
    }
    return null;
  }

  function ensurePool(): SweepPoolRunner {
    if (pool && !pool.isDisposed && !pool.hasBrokenWorker) return pool;
    if (pool && !pool.isDisposed) {
      void pool.dispose().catch(() => {});
    }
    if (!options.poolFactory) {
      throw new ProtocolException(
        'E_UNSUPPORTED',
        'No sweep worker pool factory configured',
      );
    }
    pool = options.poolFactory({ concurrency });
    return pool;
  }

  function cancelPendingFlush(): void {
    if (rafFlushId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafFlushId);
    }
    rafFlushId = null;
  }

  function flushPendingCells(): void {
    rafFlushId = null;
    if (!renderer || pendingCellQueue.length === 0) {
      pendingCellQueue.length = 0;
      return;
    }
    for (const item of pendingCellQueue) {
      renderer.setCell(item.cellIndex, item.metrics, item.status);
    }
    pendingCellQueue.length = 0;
    renderer.render();
    setViewport(renderer.getViewportSnapshot());
  }

  function scheduleCellFlush(): void {
    if (rafFlushId !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      rafFlushId = requestAnimationFrame(flushPendingCells);
    } else {
      flushPendingCells();
    }
  }

  function buildCurrentRequest(runId: string): {
    readonly request: SweepRequest;
    readonly xValues: number[];
    readonly yValues: number[];
  } {
    const grid = SWEEP_GRID_PRESETS.find((g) => g.id === gridPresetId()) ?? SWEEP_GRID_PRESETS[0]!;
    const maneuver = SWEEP_MANEUVER_BY_ID[maneuverId()];
    const scenario = maneuver.buildScenario();
    const baseInput = clonePhysicsInput(host.getPhysicsInput());
    const boundary = scenario.boundaryOverride
      ? normalizeBoundaryCondition({
          ...baseInput.boundary,
          ...scenario.boundaryOverride,
        })
      : baseInput.boundary;

    const xAxis = {
      path: xAxisPath(),
      start: xMin(),
      end: xMax(),
      count: grid.nx,
    };
    const yAxis = {
      path: yAxisPath(),
      start: yMin(),
      end: yMax(),
      count: grid.ny,
    };
    const xValues = resolveSweepAxisValues(xAxis);
    const yValues = resolveSweepAxisValues(yAxis);

    const request: SweepRequest = {
      runId,
      base: {
        ...baseInput,
        boundary,
        excitation: scenario.excitation,
      },
      axes: [xAxis, yAxis],
      metrics: [...ALL_SWEEP_METRICS],
      stepHz: host.getStepHz ? host.getStepHz() : 500,
      seed: host.getSeed ? host.getSeed() : 0,
    };

    return { request, xValues, yValues };
  }

  function configureRendererForGrid(
    request: SweepRequest,
    xValues: readonly number[],
    yValues: readonly number[],
  ): void {
    if (!renderer) return;
    const xMeta = SWEEP_AXIS_BY_PATH[request.axes[0].path];
    const yMeta = SWEEP_AXIS_BY_PATH[request.axes[1].path];
    renderer.setMetric(metricId());
    renderer.setColormap(colormap());
    renderer.setShowContours?.(showContours());
    renderer.setGrid({
      xPath: request.axes[0].path,
      yPath: request.axes[1].path,
      xValues,
      yValues,
      xLabel: xMeta.shortLabel,
      yLabel: yMeta.shortLabel,
      xUnit: xMeta.unit,
      yUnit: yMeta.unit,
      metricOrder: request.metrics,
    });
    renderer.setSelectedCell(null, null);
    renderer.render();
    setViewport(renderer.getViewportSnapshot());
  }

  function replayGridToRenderer(): void {
    if (!renderer) return;
    if (lastCompleted) {
      const { request, result, xValues, yValues } = lastCompleted;
      configureRendererForGrid(request, xValues, yValues);
      const total = xValues.length * yValues.length;
      const metricOrder = result.metrics.map((m) => m.metric);
      for (let idx = 0; idx < total; idx += 1) {
        const vals = metricOrder.map((_, mi) => result.metrics[mi]!.values[idx]!);
        renderer.setCell(idx, vals, result.cellStatus[idx]!);
      }
      const sel = selectedCell();
      renderer.setSelectedCell(sel ? sel.ix : null, sel ? sel.iy : null);
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
      return;
    }
    if (partialGrid) {
      configureRendererForGrid(partialGrid.request, partialGrid.xValues, partialGrid.yValues);
      for (const cell of partialGrid.cells.values()) {
        renderer.setCell(cell.cellIndex, cell.metrics, cell.status);
      }
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
    }
  }

  function setXAxis(path: NumericSetupPath): void {
    if (!(path in SWEEP_AXIS_BY_PATH)) return;
    const curY = yAxisPath();
    const curX = xAxisPath();
    const setup = host.getPhysicsInput().setup;
    batch(() => {
      if (path === curY) {
        setYAxisPathSignal(curX);
        const [yLo, yHi] = computeDefaultAxisRange(curX, setup);
        setYMinSignal(yLo);
        setYMaxSignal(yHi);
      }
      setXAxisPathSignal(path);
      const [xLo, xHi] = computeDefaultAxisRange(path, setup);
      setXMinSignal(xLo);
      setXMaxSignal(xHi);
    });
  }

  function setYAxis(path: NumericSetupPath): void {
    if (!(path in SWEEP_AXIS_BY_PATH)) return;
    const curX = xAxisPath();
    const curY = yAxisPath();
    const setup = host.getPhysicsInput().setup;
    batch(() => {
      if (path === curX) {
        setXAxisPathSignal(curY);
        const [xLo, xHi] = computeDefaultAxisRange(curY, setup);
        setXMinSignal(xLo);
        setXMaxSignal(xHi);
      }
      setYAxisPathSignal(path);
      const [yLo, yHi] = computeDefaultAxisRange(path, setup);
      setYMinSignal(yLo);
      setYMaxSignal(yHi);
    });
  }

  function setXRange(min: number, max: number): void {
    const [lo, hi] = clampAxisRange(xAxisPath(), min, max);
    batch(() => {
      setXMinSignal(lo);
      setXMaxSignal(hi);
    });
  }

  function setYRange(min: number, max: number): void {
    const [lo, hi] = clampAxisRange(yAxisPath(), min, max);
    batch(() => {
      setYMinSignal(lo);
      setYMaxSignal(hi);
    });
  }

  function setGridSize(id: SweepGridPreset['id']): void {
    if (!SWEEP_GRID_PRESETS.some((p) => p.id === id)) return;
    setGridPresetIdSignal(id);
  }

  function setManeuver(id: SweepManeuverPresetId): void {
    if (!(id in SWEEP_MANEUVER_BY_ID)) return;
    setManeuverIdSignal(id);
  }

  function setMetric(id: CarpetMetricId): void {
    if (!(id in SWEEP_METRIC_CATALOG)) return;
    setMetricIdSignal(id);
    if (renderer) {
      renderer.setMetric(id);
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
    }
  }

  function setColormap(map: CarpetColormapId): void {
    setColormapSignal(map);
    if (renderer) {
      renderer.setColormap(map);
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
    }
  }

  function setShowContours(show: boolean): void {
    const next = Boolean(show);
    setShowContoursSignal(next);
    if (renderer) {
      renderer.setShowContours?.(next);
      renderer.render();
      setViewport(renderer.getViewportSnapshot());
    }
  }

  function markConfigChanged(): void {
    if (lastCompleted !== null) {
      setStale(true);
    }
  }

  function getCellInfo(ix: number, iy: number): (CarpetCellHover & { readonly trim?: SweepTrimCell }) | null {
    if (!lastCompleted) return null;
    const { result, xValues, yValues } = lastCompleted;
    const nx = xValues.length;
    const ny = yValues.length;
    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) return null;
    const cellIndex = ix * ny + iy;
    const metricsObj: CarpetCellMetrics = {};
    for (const series of result.metrics) {
      metricsObj[series.metric] = series.values[cellIndex]!;
    }
    const activeMetric = metricId();
    const def = SWEEP_METRIC_CATALOG[activeMetric];
    const value = def.extract(metricsObj);
    const cellStatus = decodeCellStatus(result.cellStatus[cellIndex] ?? 5);
    const trim = result.cellTrim[cellIndex];
    return {
      ix,
      iy,
      cellIndex,
      xValue: xValues[ix]!,
      yValue: yValues[iy]!,
      value,
      status: cellStatus,
      metrics: metricsObj,
      ...(trim ? { trim } : {}),
    };
  }

  async function startSweep(): Promise<SweepResult | null> {
    if (disposed) return null;
    const prevRun = activeRunId();
    if (prevRun) {
      await cancelSweep();
      if (disposed) return null;
    }

    runSeq += 1;
    const runId = `sweep-${runSeq}-${Date.now().toString(36)}`;
    const { request, xValues, yValues } = buildCurrentRequest(runId);
    const total = xValues.length * yValues.length;

    partialGrid = {
      request,
      xValues,
      yValues,
      cells: new Map(),
    };
    pendingCellQueue.length = 0;
    cancelPendingFlush();

    runStartMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    batch(() => {
      setStatus('running');
      setActiveRunId(runId);
      setCompletedCells(0);
      setTotalCells(total);
      setElapsedMs(0);
      setErrorMessage(null);
      setStale(false);
      setStaleError(null);
      setSelectedCell(null);
      setHoverCell(null);
    });

    configureRendererForGrid(request, xValues, yValues);

    const sink: SweepEventSink = {
      onProgress(event) {
        if (disposed || activeRunId() !== event.runId) return;
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        batch(() => {
          setCompletedCells(event.completedCount);
          setTotalCells(event.total);
          setElapsedMs(Math.max(0, now - runStartMs));
        });
      },
      onCell(event) {
        if (disposed || activeRunId() !== event.runId) return;
        const update: QueuedCellUpdate = {
          cellIndex: event.cellIndex,
          metrics: event.metrics,
          status: event.status,
        };
        partialGrid?.cells.set(event.cellIndex, update);
        pendingCellQueue.push(update);
        scheduleCellFlush();
      },
    };

    const useNative = canUseNativeSweep();
    let runnerPromise: Promise<SweepResult>;
    try {
      runnerPromise = useNative
        ? (() => {
            const nr = ensureNativeRunner();
            if (!nr) {
              throw new ProtocolException('E_UNSUPPORTED', 'Native sweep runner is unavailable');
            }
            activeRunBackend = 'native';
            return nr.startSweep(request, sink);
          })()
        : (() => {
            const p = ensurePool();
            activeRunBackend = 'pool';
            return p.startSweep(request, sink);
          })();
    } catch (syncErr) {
      runnerPromise = Promise.reject(syncErr);
    }

    const wrapped = runnerPromise
      .then((result) => {
        if (disposed || activeRunId() !== runId) return result;
        flushPendingCells();
        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (result.status === 'completed') {
          if (lastCompleted && lastCompleted.result.runId !== result.runId) {
            const oldRunId = lastCompleted.result.runId;
            if (lastResultBackend === 'native') {
              void nativeRunner?.releaseResult(oldRunId).catch(() => {});
            } else {
              void pool?.releaseResult(oldRunId).catch(() => {});
            }
          }
          lastCompleted = { request, result, xValues, yValues };
          lastResultBackend = activeRunBackend;
          partialGrid = null;
          batch(() => {
            setStatus('completed');
            setActiveRunId(null);
            setCompletedCells(result.completedCount);
            setElapsedMs(Math.max(0, now - runStartMs));
            setHasResult(true);
            setStale(false);
          });
          replayGridToRenderer();
        } else if (result.status === 'cancelled') {
          partialGrid = null;
          batch(() => {
            setStatus('cancelled');
            setActiveRunId(null);
            setElapsedMs(Math.max(0, now - runStartMs));
          });
        } else {
          partialGrid = null;
          batch(() => {
            setStatus('error');
            setActiveRunId(null);
            setErrorMessage(result.error?.message ?? 'Sweep failed');
            setElapsedMs(Math.max(0, now - runStartMs));
          });
        }
        return result;
      })
      .catch((err: unknown) => {
        if (disposed || activeRunId() !== runId) return null;
        partialGrid = null;
        const msg = err instanceof Error ? err.message : String(err);
        batch(() => {
          setStatus('error');
          setActiveRunId(null);
          setErrorMessage(msg);
        });
        host.showToast(`参数扫掠失败：${msg}`, 3200);
        return null;
      })
      .finally(() => {
        if (currentRunPromise === wrapped) {
          currentRunPromise = null;
        }
      });

    currentRunPromise = wrapped;
    return wrapped;
  }

  async function cancelSweep(): Promise<void> {
    const runId = activeRunId();
    if (!runId) return;
    if (activeRunBackend === 'native') {
      await nativeRunner?.cancelSweep(runId).catch(() => {});
    } else {
      await pool?.cancelSweep(runId).catch(() => {});
    }
    if (currentRunPromise) {
      await currentRunPromise.catch(() => {});
    }
  }

  async function applyCell(ix: number, iy: number): Promise<SweepApplySummary | null> {
    if (!lastCompleted || applyingCell() || host.isReadonly?.()) return null;
    if (stale()) {
      const msg = 'E_STALE_REVISION: 当前调校或工况已变更，请重新运行扫掠后再应用格点';
      setStaleError(msg);
      host.showToast(msg, 3200);
      return null;
    }
    const { request, result, xValues, yValues } = lastCompleted;
    const nx = xValues.length;
    const ny = yValues.length;
    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) return null;
    const cellIndex = ix * ny + iy;
    const xPath = request.axes[0].path;
    const yPath = request.axes[1].path;
    const xKey = SWEEP_AXIS_BY_PATH[xPath].key;
    const yKey = SWEEP_AXIS_BY_PATH[yPath].key;
    const xValue = xValues[ix]!;
    const yValue = yValues[iy]!;

    setApplyingCell(true);
    try {
      const patch: Partial<SetupV1> = {
        [xKey]: xValue,
        [yKey]: yValue,
      };
      const applyResult = await host.applySetupPatch(patch);
      if (applyResult === false) return null;
      const cellMetrics = result.metrics.map((series) => series.values[cellIndex]!);
      const summary: SweepApplySummary = {
        runId: result.runId,
        cellIndex,
        ix,
        iy,
        xPath,
        yPath,
        xValue,
        yValue,
        cellMetrics,
        metricOrder: result.metrics.map((m) => m.metric),
        appliedAtIso: new Date().toISOString(),
      };
      batch(() => {
        setSelectedCell({ ix, iy });
        setLastApply(summary);
      });
      renderer?.setSelectedCell(ix, iy);
      renderer?.render();
      host.showToast(
        `已套用扫掠格点 (${SWEEP_AXIS_BY_PATH[xPath].shortLabel}=${xValue}, ${SWEEP_AXIS_BY_PATH[yPath].shortLabel}=${yValue})`,
        2400,
      );
      return summary;
    } finally {
      setApplyingCell(false);
    }
  }

  async function exportParquet(
    suggestedName?: string,
    directPath?: string,
  ): Promise<FileSaveResult> {
    if (!lastCompleted || lastResultBackend !== 'native' || !nativeRunner) {
      throw new ProtocolException(
        'E_UNSUPPORTED',
        'Parquet export requires a completed native desktop sweep result',
      );
    }
    setExportingParquet(true);
    try {
      const res = await nativeRunner.exportParquet(
        lastCompleted.result.runId,
        suggestedName,
        directPath,
      );
      if (res.saved) {
        host.showToast(`已导出 Parquet (${res.byteLength} B)`, 2400);
      }
      return res;
    } finally {
      setExportingParquet(false);
    }
  }

  function mountCanvas(canvas: HTMLCanvasElement): () => void {
    mountedCanvas = canvas;
    if (options.carpetRendererFactory) {
      detachCanvasInteraction?.();
      detachCanvasInteraction = null;
      renderer?.dispose();
      renderer = options.carpetRendererFactory(canvas);
      renderer.setCallbacks?.({
        onHoverChange: (hit) => setHoverCell(hit),
        onCellClick: (hit) => setSelectedCell({ ix: hit.ix, iy: hit.iy }),
      });
      detachCanvasInteraction = renderer.attachInteraction?.(canvas) ?? null;
      replayGridToRenderer();
    }
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver?.disconnect();
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !renderer) return;
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        renderer.resize?.(entry.contentRect.width, entry.contentRect.height, dpr);
        renderer.render();
        setViewport(renderer.getViewportSnapshot());
      });
      resizeObserver.observe(canvas);
    }
    return () => {
      if (mountedCanvas === canvas) {
        detachCanvasInteraction?.();
        detachCanvasInteraction = null;
        resizeObserver?.disconnect();
        resizeObserver = null;
        renderer?.dispose();
        renderer = null;
        mountedCanvas = null;
      }
    };
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    cancelPendingFlush();
    detachCanvasInteraction?.();
    detachCanvasInteraction = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    renderer?.dispose();
    renderer = null;
    if (activeRunId()) {
      await cancelSweep().catch(() => {});
    }
    await pool?.dispose().catch(() => {});
    pool = null;
    await nativeRunner?.dispose().catch(() => {});
    nativeRunner = null;
  }

  return {
    axesCatalog: SWEEP_AXIS_CATALOG as readonly SweepAxisCatalogEntry[],
    gridPresets: SWEEP_GRID_PRESETS as readonly SweepGridPreset[],
    maneuverPresets: SWEEP_MANEUVER_PRESETS as readonly SweepManeuverPreset[],
    metricCatalog: SWEEP_METRIC_CATALOG as Readonly<Record<CarpetMetricId, CarpetMetricDef>>,
    metricIds: ALL_SWEEP_METRICS as readonly CarpetMetricId[],
    concurrency,
    hasNativeSweep: canUseNativeSweep(),

    xAxisPath: xAxisPath as Accessor<NumericSetupPath>,
    yAxisPath: yAxisPath as Accessor<NumericSetupPath>,
    xMin: xMin as Accessor<number>,
    xMax: xMax as Accessor<number>,
    yMin: yMin as Accessor<number>,
    yMax: yMax as Accessor<number>,
    gridPresetId: gridPresetId as Accessor<SweepGridPreset['id']>,
    maneuverId: maneuverId as Accessor<SweepManeuverPresetId>,
    metricId: metricId as Accessor<CarpetMetricId>,
    colormap: colormap as Accessor<CarpetColormapId>,
    showContours: showContours as Accessor<boolean>,

    status: status as Accessor<SweepStatus>,
    activeRunId: activeRunId as Accessor<string | null>,
    runId: activeRunId as Accessor<string | null>,
    completedCells: completedCells as Accessor<number>,
    totalCells: totalCells as Accessor<number>,
    elapsedMs: elapsedMs as Accessor<number>,
    errorMessage: errorMessage as Accessor<string | null>,
    lastError: errorMessage as Accessor<string | null>,
    stale: stale as Accessor<boolean>,
    staleError: staleError as Accessor<string | null>,
    hasResult: hasResult as Accessor<boolean>,
    hoverCell: hoverCell as Accessor<CarpetCellHover | null>,
    selectedCell: selectedCell as Accessor<{ readonly ix: number; readonly iy: number } | null>,
    lastApply: lastApply as Accessor<SweepApplySummary | null>,
    applyingCell: applyingCell as Accessor<boolean>,
    viewport: viewport as Accessor<CarpetViewportSnapshot | null>,
    exportingParquet: exportingParquet as Accessor<boolean>,

    setXAxis,
    setYAxis,
    setXRange,
    setYRange,
    setGridSize,
    setManeuver,
    setMetric,
    setColormap,
    setShowContours,
    setHoverCell,
    markConfigChanged,
    getCellInfo,
    getPerfStats: () => renderer?.getPerfStats?.() ?? null,
    getRenderer: () => renderer,
    getCompletedResult: () => lastCompleted?.result ?? null,
    getCompletedRequest: () => lastCompleted?.request ?? null,
    startSweep,
    cancelSweep,
    applyCell,
    exportParquet,
    mountCanvas,
    dispose,
  };
}

export type SweepController = ReturnType<typeof createSweepController>;
