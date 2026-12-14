import { batch, createSignal, type Accessor } from 'solid-js';
import {
  ProtocolException,
  SWEEP_CELL_OUTCOMES,
  isSettledSweepCellOutcome,
  normalizeBoundaryCondition,
  resolveSweepAxisValues,
  sweepCellOutcomeFromCode,
  sweepCellOutcomeToCode,
  type NumericSetupPath,
  type PhysicsInputV1,
  type SetupV1,
  type StepHz,
  type SweepCellEvent,
  type SweepCellOutcome,
  type SweepCellOutcomeCode,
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
  CarpetBestCellSnapshot,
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

export interface SelectedSweepCellKey {
  readonly runId: string;
  readonly ix: number;
  readonly iy: number;
}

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

export interface SweepApplyPatchOutcome {
  readonly accepted: boolean;
  readonly feasible?: boolean;
  readonly solvePromise?: Promise<unknown> | null;
}

export interface CompletedSweepMeta {
  readonly runId: string;
  readonly xPath: NumericSetupPath;
  readonly yPath: NumericSetupPath;
  readonly maneuverId: SweepManeuverPresetId;
  readonly nx: number;
  readonly ny: number;
}

export interface SweepOutcomeSummary {
  readonly totalCount: number;
  readonly completedCount: number;
  readonly convergedCount: number;
  readonly settledCount: number;
  readonly stoppedAndSettledCount: number;
  readonly unsettledCount: number;
  readonly unsettledTailCapCount: number;
  readonly globalTimeCapCount: number;
  readonly departedCount: number;
  readonly trimUnreachableCount: number;
  readonly plantInfeasibleCount: number;
  readonly numericsDivergedCount: number;
  readonly departedRate: number;
  readonly unsettledRate: number;
  readonly convergedRate: number;
  readonly countsByOutcome: Readonly<Record<SweepCellOutcome, number>>;
  readonly metricMean: number | null;
  readonly metricMin: number | null;
  readonly metricMax: number | null;
  readonly metricValidCount: number;
  readonly bestCell: CarpetBestCellSnapshot | null;
}

export interface SweepControllerHost {
  readonly getPhysicsInput: () => PhysicsInputV1;
  readonly getStepHz?: () => StepHz;
  readonly getSeed?: () => number;
  readonly isReadonly?: () => boolean;
  readonly applySetupPatch: (
    patch: Partial<SetupV1>,
  ) => Promise<boolean | SweepApplyPatchOutcome | void> | boolean | SweepApplyPatchOutcome | void;
  readonly showToast: (msg: string, durationMs?: number) => void;
}

export interface SweepControllerOptions {
  readonly nativeSweepRunner?: NativeSweepRunner;
  readonly nativeSweepRunnerFactory?: NativeSweepRunnerFactory;
  readonly supportsParquetExport?: boolean;
  readonly carpetRendererFactory?: (canvas: HTMLCanvasElement) => CarpetRendererPort;
}

interface CompletedSweepRecord {
  readonly request: SweepRequest;
  readonly result: SweepResult;
  readonly xValues: readonly number[];
  readonly yValues: readonly number[];
  readonly hostBaseInput: PhysicsInputV1;
  readonly maneuverId: SweepManeuverPresetId;
}

interface QueuedCellUpdate {
  readonly cellIndex: number;
  readonly metrics: readonly number[];
  readonly status: SweepCellEvent['status'];
  readonly outcome?: SweepCellOutcomeCode;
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

function resolveResultCellOutcome(
  result: SweepResult,
  cellIndex: number,
): { readonly outcome: SweepCellOutcome | null; readonly outcomeCode: number } {
  const rawCode = result.cellOutcome?.[cellIndex];
  if (rawCode !== undefined) {
    const parsed = sweepCellOutcomeFromCode(rawCode);
    if (parsed !== null) {
      return { outcome: parsed, outcomeCode: sweepCellOutcomeToCode(parsed) };
    }
    if (rawCode === 255) {
      return { outcome: null, outcomeCode: 255 };
    }
  }
  const statusCode = result.cellStatus[cellIndex] ?? 5;
  switch (statusCode) {
    case 0:
      return { outcome: 'settled', outcomeCode: 0 };
    case 1:
      return { outcome: 'trim_unreachable', outcomeCode: 5 };
    case 2:
      return { outcome: 'numerics_diverged', outcomeCode: 7 };
    case 4:
      return { outcome: 'plant_infeasible', outcomeCode: 6 };
    default:
      return { outcome: null, outcomeCode: 255 };
  }
}

function computeSweepOutcomeSummary(
  record: CompletedSweepRecord,
  activeMetric: CarpetMetricId,
): SweepOutcomeSummary {
  const { result, xValues, yValues } = record;
  const nx = xValues.length;
  const ny = yValues.length;
  const totalCount = nx * ny;
  const counts = Object.fromEntries(
    SWEEP_CELL_OUTCOMES.map((outcome) => [outcome, 0]),
  ) as Record<SweepCellOutcome, number>;
  const series = result.metrics.find((s) => s.metric === activeMetric) ?? null;
  const metricDef = SWEEP_METRIC_CATALOG[activeMetric];
  const isSettlingMetric = activeMetric === 'settlingTimeS';
  const lowerIsBetter = metricDef?.lowerIsBetter ?? null;

  let executedCount = 0;
  let validCount = 0;
  let validSum = 0;
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;
  let bestIdx = -1;
  let bestVal = lowerIsBetter === true ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;

  for (let idx = 0; idx < totalCount; idx += 1) {
    const statusCode = result.cellStatus[idx] ?? 5;
    const { outcome, outcomeCode } = resolveResultCellOutcome(result, idx);
    if (outcome !== null) {
      counts[outcome] += 1;
      executedCount += 1;
    } else if (statusCode !== 3) {
      executedCount += 1;
    }
    if (series !== null && statusCode === 0) {
      const rawVal = series.values[idx]!;
      const eligible =
        Number.isFinite(rawVal)
        && (!isSettlingMetric || isSettledSweepCellOutcome(outcomeCode));
      if (eligible) {
        validCount += 1;
        validSum += rawVal;
        if (rawVal < minVal) minVal = rawVal;
        if (rawVal > maxVal) maxVal = rawVal;
        if (lowerIsBetter === true) {
          if (rawVal < bestVal) {
            bestVal = rawVal;
            bestIdx = idx;
          }
        } else if (lowerIsBetter === false) {
          if (rawVal > bestVal) {
            bestVal = rawVal;
            bestIdx = idx;
          }
        }
      }
    }
  }

  const settledCount = counts.settled;
  const stoppedAndSettledCount = counts.stopped_and_settled;
  const convergedCount = settledCount + stoppedAndSettledCount;
  const unsettledTailCapCount = counts.unsettled_tail_cap;
  const globalTimeCapCount = counts.global_time_cap;
  const unsettledCount = unsettledTailCapCount + globalTimeCapCount;
  const departedCount = counts.departed_cutoff;
  const trimUnreachableCount = counts.trim_unreachable;
  const plantInfeasibleCount = counts.plant_infeasible;
  const numericsDivergedCount = counts.numerics_diverged;
  const denom = executedCount > 0 ? executedCount : totalCount;

  let bestCell: CarpetBestCellSnapshot | null = null;
  if (bestIdx >= 0 && lowerIsBetter !== null) {
    const bestIx = Math.floor(bestIdx / ny);
    const bestIy = bestIdx % ny;
    bestCell = {
      ix: bestIx,
      iy: bestIy,
      cellIndex: bestIdx,
      xValue: xValues[bestIx] ?? 0,
      yValue: yValues[bestIy] ?? 0,
      value: bestVal,
      outcome: resolveResultCellOutcome(result, bestIdx).outcome,
    };
  }

  return {
    totalCount,
    completedCount: result.completedCount,
    convergedCount,
    settledCount,
    stoppedAndSettledCount,
    unsettledCount,
    unsettledTailCapCount,
    globalTimeCapCount,
    departedCount,
    trimUnreachableCount,
    plantInfeasibleCount,
    numericsDivergedCount,
    departedRate: denom > 0 ? departedCount / denom : 0,
    unsettledRate: denom > 0 ? unsettledCount / denom : 0,
    convergedRate: denom > 0 ? convergedCount / denom : 0,
    countsByOutcome: Object.freeze(counts),
    metricMean: validCount > 0 ? validSum / validCount : null,
    metricMin: validCount > 0 && Number.isFinite(minVal) ? minVal : null,
    metricMax: validCount > 0 && Number.isFinite(maxVal) ? maxVal : null,
    metricValidCount: validCount,
    bestCell,
  };
}

function isSweepApplyPatchOutcome(value: unknown): value is SweepApplyPatchOutcome {
  return typeof value === 'object' && value !== null && typeof (value as SweepApplyPatchOutcome).accepted === 'boolean';
}

function deepEqualValues(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    if (Number.isNaN(a) && Number.isNaN(b)) return true;
    return Math.abs(a - b) <= 1e-12;
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualValues(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!deepEqualValues(objA[key], objB[key])) return false;
  }
  return true;
}

function haveNonSweptBaseParamsChanged(
  base: PhysicsInputV1,
  current: PhysicsInputV1,
  xKey: keyof SetupV1,
  yKey: keyof SetupV1,
): boolean {
  if (!deepEqualValues(base.vehicle, current.vehicle)) return true;
  if (!deepEqualValues(base.boundary, current.boundary)) return true;
  if (!deepEqualValues(base.excitation, current.excitation)) return true;
  if (!deepEqualValues(base.driver, current.driver)) return true;
  const setupKeys = new Set([
    ...Object.keys(base.setup),
    ...Object.keys(current.setup),
  ]) as Set<keyof SetupV1>;
  for (const key of setupKeys) {
    if (key === xKey || key === yKey) continue;
    if (!deepEqualValues(base.setup[key], current.setup[key])) return true;
  }
  return false;
}

function haveSweptAxesChanged(
  base: PhysicsInputV1,
  current: PhysicsInputV1,
  xKey: keyof SetupV1,
  yKey: keyof SetupV1,
): boolean {
  return !deepEqualValues(base.setup[xKey], current.setup[xKey])
    || !deepEqualValues(base.setup[yKey], current.setup[yKey]);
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
  const [completedMeta, setCompletedMeta] = createSignal<CompletedSweepMeta | null>(null);
  const [outcomeSummary, setOutcomeSummary] = createSignal<SweepOutcomeSummary | null>(null);
  const [hoverCell, setHoverCell] = createSignal<CarpetCellHover | null>(null);
  const [selectedCell, setSelectedCell] = createSignal<SelectedSweepCellKey | null>(null);
  const [lastApply, setLastApply] = createSignal<SweepApplySummary | null>(null);
  const [applyingCell, setApplyingCell] = createSignal(false);
  const [viewport, setViewport] = createSignal<CarpetViewportSnapshot | null>(null);
  const [exportingParquet, setExportingParquet] = createSignal(false);

  let nativeRunner: NativeSweepRunner | null = options.nativeSweepRunner ?? null;
  let renderer: CarpetRendererPort | null = null;
  let detachCanvasInteraction: (() => void) | null = null;
  let mountedCanvas: HTMLCanvasElement | null = null;
  let resizeObserver: ResizeObserver | null = null;

  let runSeq = 0;
  let startingSweep = false;
  let currentRunPromise: Promise<SweepResult | null> | null = null;
  let currentExportPromise: Promise<FileSaveResult> | null = null;
  let disposePromise: Promise<void> | null = null;
  const pendingReleaseRunIds = new Set<string>();
  let lastCompleted: CompletedSweepRecord | null = null;
  let partialGrid: PartialSweepGridBuffer | null = null;
  let disposed = false;

  const pendingCellQueue: QueuedCellUpdate[] = [];
  let rafFlushId: number | null = null;
  let runStartMs = 0;

  const canUseNativeSweep = (): boolean =>
    Boolean(options.nativeSweepRunner || options.nativeSweepRunnerFactory);

  const canExportParquet = (): boolean => {
    if (!canUseNativeSweep()) return false;
    if (options.supportsParquetExport !== undefined) {
      return options.supportsParquetExport;
    }
    if (options.nativeSweepRunner?.supportsParquetExport !== undefined) {
      return options.nativeSweepRunner.supportsParquetExport;
    }
    return true;
  };

  function ensureNativeRunner(): NativeSweepRunner | null {
    if (nativeRunner && !nativeRunner.isDisposed) return nativeRunner;
    if (options.nativeSweepRunnerFactory) {
      nativeRunner = options.nativeSweepRunnerFactory();
      return nativeRunner;
    }
    return null;
  }

  function cancelPendingFlush(): void {
    if (rafFlushId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafFlushId);
    }
    rafFlushId = null;
  }

  const isSweepRunning = (): boolean => status() === 'running' || activeRunId() !== null;

  function getActiveSelectedCell(): SelectedSweepCellKey | null {
    if (isSweepRunning() || !lastCompleted) return null;
    const sel = selectedCell();
    if (!sel || sel.runId !== lastCompleted.result.runId) return null;
    const nx = lastCompleted.xValues.length;
    const ny = lastCompleted.yValues.length;
    if (sel.ix < 0 || sel.ix >= nx || sel.iy < 0 || sel.iy >= ny) return null;
    return sel;
  }

  function flushPendingCells(): void {
    rafFlushId = null;
    if (disposed || !renderer || !isSweepRunning() || pendingCellQueue.length === 0) {
      pendingCellQueue.length = 0;
      return;
    }
    for (const item of pendingCellQueue) {
      renderer.setCell(item.cellIndex, item.metrics, item.status, item.outcome);
    }
    pendingCellQueue.length = 0;
    renderer.render();
    setViewport(renderer.getViewportSnapshot());
  }

  function scheduleCellFlush(): void {
    if (disposed || rafFlushId !== null) return;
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
    readonly hostBaseInput: PhysicsInputV1;
    readonly runManeuverId: SweepManeuverPresetId;
  } {
    const grid = SWEEP_GRID_PRESETS.find((g) => g.id === gridPresetId()) ?? SWEEP_GRID_PRESETS[0]!;
    const runManeuverId = maneuverId();
    const maneuver = SWEEP_MANEUVER_BY_ID[runManeuverId];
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

    return { request, xValues, yValues, hostBaseInput: baseInput, runManeuverId };
  }

  function configureRendererForGrid(
    request: SweepRequest,
    xValues: readonly number[],
    yValues: readonly number[],
  ): void {
    if (!renderer) return;
    const xMeta = SWEEP_AXIS_BY_PATH[request.axes[0].path];
    const yMeta = SWEEP_AXIS_BY_PATH[request.axes[1].path];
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
    renderer.setMetric(metricId());
    renderer.setColormap(colormap());
    renderer.setShowContours?.(showContours());
    renderer.setSelectedCell(null, null);
    renderer.render();
    setViewport(renderer.getViewportSnapshot());
  }

  function replayGridToRenderer(): void {
    if (!renderer) return;
    if (isSweepRunning()) {
      if (partialGrid) {
        cancelPendingFlush();
        pendingCellQueue.length = 0;
        configureRendererForGrid(partialGrid.request, partialGrid.xValues, partialGrid.yValues);
        for (const cell of partialGrid.cells.values()) {
          renderer.setCell(cell.cellIndex, cell.metrics, cell.status, cell.outcome);
        }
        renderer.setSelectedCell(null, null);
        renderer.render();
        setViewport(renderer.getViewportSnapshot());
      }
      return;
    }
    if (lastCompleted) {
      const { request, result, xValues, yValues } = lastCompleted;
      configureRendererForGrid(request, xValues, yValues);
      const total = xValues.length * yValues.length;
      const metricOrder = result.metrics.map((m) => m.metric);
      for (let idx = 0; idx < total; idx += 1) {
        const vals = metricOrder.map((_, mi) => result.metrics[mi]!.values[idx]!);
        renderer.setCell(idx, vals, result.cellStatus[idx]!, result.cellOutcome?.[idx]);
      }
      const sel = getActiveSelectedCell();
      if (sel === null && selectedCell() !== null) {
        setSelectedCell(null);
      }
      renderer.setSelectedCell(sel ? sel.ix : null, sel ? sel.iy : null);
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
      if (path !== curX) {
        setSelectedCell(null);
        setHoverCell(null);
      }
    });
    if (path !== curX && renderer) {
      renderer.setSelectedCell(null, null);
      renderer.render();
    }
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
      if (path !== curY) {
        setSelectedCell(null);
        setHoverCell(null);
      }
    });
    if (path !== curY && renderer) {
      renderer.setSelectedCell(null, null);
      renderer.render();
    }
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
    const currentHover = hoverCell();
    batch(() => {
      setMetricIdSignal(id);
      if (lastCompleted && !isSweepRunning()) {
        setOutcomeSummary(computeSweepOutcomeSummary(lastCompleted, id));
        if (currentHover !== null) {
          setHoverCell(getCellInfo(currentHover.ix, currentHover.iy));
        }
      }
    });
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

  function hasBaseConfigDrifted(record: CompletedSweepRecord, current: PhysicsInputV1): boolean {
    const xKey = SWEEP_AXIS_BY_PATH[record.request.axes[0].path].key;
    const yKey = SWEEP_AXIS_BY_PATH[record.request.axes[1].path].key;
    const stepHzChanged = (host.getStepHz ? host.getStepHz() : 500) !== record.request.stepHz;
    const seedChanged = (host.getSeed ? host.getSeed() : 0) !== record.request.seed;
    return stepHzChanged
      || seedChanged
      || haveNonSweptBaseParamsChanged(record.hostBaseInput, current, xKey, yKey);
  }

  function markConfigChanged(nextInput?: PhysicsInputV1): void {
    if (lastCompleted === null || applyingCell()) return;
    const current = nextInput ?? host.getPhysicsInput();
    if (hasBaseConfigDrifted(lastCompleted, current)) {
      setStale(true);
      return;
    }
    if (nextInput !== undefined) {
      return;
    }
    const xKey = SWEEP_AXIS_BY_PATH[lastCompleted.request.axes[0].path].key;
    const yKey = SWEEP_AXIS_BY_PATH[lastCompleted.request.axes[1].path].key;
    if (haveSweptAxesChanged(lastCompleted.hostBaseInput, current, xKey, yKey)) {
      return;
    }
    setStale(true);
  }

  function setHoverCellGuarded(hit: CarpetCellHover | null): void {
    if (disposed || isSweepRunning() || !lastCompleted) {
      setHoverCell(null);
      return;
    }
    setHoverCell(hit);
  }

  function getCellInfo(
    ix: number,
    iy: number,
    expectedRunId?: string,
  ): (CarpetCellHover & { readonly trim?: SweepTrimCell }) | null {
    if (isSweepRunning() || !lastCompleted) return null;
    if (expectedRunId !== undefined && lastCompleted.result.runId !== expectedRunId) return null;
    const { result, xValues, yValues } = lastCompleted;
    const nx = xValues.length;
    const ny = yValues.length;
    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) return null;
    const cellIndex = ix * ny + iy;
    const { outcome, outcomeCode } = resolveResultCellOutcome(result, cellIndex);
    const metricsObj: CarpetCellMetrics = {};
    for (const series of result.metrics) {
      const raw = series.values[cellIndex]!;
      if (series.metric === 'settlingTimeS') {
        metricsObj.settlingTimeS =
          isSettledSweepCellOutcome(outcomeCode) && Number.isFinite(raw) ? raw : null;
      } else {
        metricsObj[series.metric] = Number.isFinite(raw) ? raw : null;
      }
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
      outcome,
      outcomeCode,
      metrics: metricsObj,
      ...(trim ? { trim } : {}),
    };
  }

  function restoreLastCompletedAfterAbort(prevStale: boolean): void {
    cancelPendingFlush();
    pendingCellQueue.length = 0;
    partialGrid = null;
    if (lastCompleted !== null) {
      const restoredStale = prevStale || hasBaseConfigDrifted(lastCompleted, host.getPhysicsInput());
      batch(() => {
        setHasResult(true);
        setOutcomeSummary(computeSweepOutcomeSummary(lastCompleted!, metricId()));
        setStale(restoredStale);
        setSelectedCell(null);
        setHoverCell(null);
      });
      replayGridToRenderer();
    } else {
      batch(() => {
        setHasResult(false);
        setCompletedMeta(null);
        setOutcomeSummary(null);
        setStale(false);
        setSelectedCell(null);
        setHoverCell(null);
      });
    }
  }

  async function startSweep(): Promise<SweepResult | null> {
    if (
      disposed
      || startingSweep
      || applyingCell()
      || activeRunId() !== null
      || currentRunPromise !== null
    ) {
      return null;
    }
    startingSweep = true;
    const prevStale = stale();
    let wrappedRef: Promise<SweepResult | null> | null = null;

    try {
      runSeq += 1;
      const runId = `sweep-${runSeq}-${Date.now().toString(36)}`;
      const { request, xValues, yValues, hostBaseInput, runManeuverId } = buildCurrentRequest(runId);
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
        setOutcomeSummary(null);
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
            ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
          };
          partialGrid?.cells.set(event.cellIndex, update);
          pendingCellQueue.push(update);
          scheduleCellFlush();
        },
      };

      let runnerPromise: Promise<SweepResult>;
      try {
        const nr = ensureNativeRunner();
        if (!nr) {
          throw new ProtocolException('E_UNSUPPORTED', 'Native sweep runner is unavailable');
        }
        runnerPromise = nr.startSweep(request, sink);
      } catch (syncErr) {
        runnerPromise = Promise.reject(syncErr);
      }

      const wrapped = runnerPromise
        .then((result) => {
          if (disposed || activeRunId() !== runId) return result;
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
          if (result.status === 'completed') {
            cancelPendingFlush();
            pendingCellQueue.length = 0;
            if (lastCompleted && lastCompleted.result.runId !== result.runId) {
              const oldRunId = lastCompleted.result.runId;
              if (exportingParquet()) {
                pendingReleaseRunIds.add(oldRunId);
              } else {
                void nativeRunner?.releaseResult(oldRunId).catch(() => {});
              }
            }
            const completedRecord: CompletedSweepRecord = {
              request,
              result,
              xValues,
              yValues,
              hostBaseInput,
              maneuverId: runManeuverId,
            };
            lastCompleted = completedRecord;
            partialGrid = null;
            const completedStale = hasBaseConfigDrifted(completedRecord, host.getPhysicsInput());
            const nextSummary = computeSweepOutcomeSummary(completedRecord, metricId());
            batch(() => {
              setStatus('completed');
              setActiveRunId(null);
              setCompletedCells(result.completedCount);
              setElapsedMs(Math.max(0, now - runStartMs));
              setHasResult(true);
              setCompletedMeta({
                runId: result.runId,
                xPath: request.axes[0].path,
                yPath: request.axes[1].path,
                maneuverId: runManeuverId,
                nx: xValues.length,
                ny: yValues.length,
              });
              setOutcomeSummary(nextSummary);
              setStale(completedStale);
              setStaleError(null);
              setSelectedCell(null);
              setHoverCell(null);
            });
            replayGridToRenderer();
          } else if (result.status === 'cancelled') {
            batch(() => {
              setStatus('cancelled');
              setActiveRunId(null);
              setElapsedMs(Math.max(0, now - runStartMs));
            });
            restoreLastCompletedAfterAbort(prevStale);
          } else {
            batch(() => {
              setStatus('error');
              setActiveRunId(null);
              setErrorMessage(result.error?.message ?? 'Sweep failed');
              setElapsedMs(Math.max(0, now - runStartMs));
            });
            restoreLastCompletedAfterAbort(prevStale);
          }
          return result;
        })
        .catch((err: unknown) => {
          if (disposed || activeRunId() !== runId) return null;
          const msg = err instanceof Error ? err.message : String(err);
          batch(() => {
            setStatus('error');
            setActiveRunId(null);
            setErrorMessage(msg);
          });
          restoreLastCompletedAfterAbort(prevStale);
          host.showToast(`参数扫掠失败：${msg}`, 3200);
          return null;
        })
        .finally(() => {
          if (currentRunPromise === wrapped) {
            currentRunPromise = null;
          }
          startingSweep = false;
        });

      wrappedRef = wrapped;
      currentRunPromise = wrapped;
      return wrapped;
    } finally {
      if (wrappedRef === null) {
        startingSweep = false;
      }
    }
  }

  async function cancelSweep(): Promise<void> {
    const runId = activeRunId();
    if (!runId) return;
    await nativeRunner?.cancelSweep(runId).catch(() => {});
    if (currentRunPromise) {
      await currentRunPromise.catch(() => {});
    }
  }

  async function applyCell(
    ix: number,
    iy: number,
    expectedRunId?: string,
  ): Promise<SweepApplySummary | null> {
    if (
      disposed
      || isSweepRunning()
      || startingSweep
      || !lastCompleted
      || applyingCell()
      || host.isReadonly?.()
    ) {
      return null;
    }
    const record = lastCompleted;
    if (expectedRunId !== undefined && record.result.runId !== expectedRunId) {
      return null;
    }
    if (stale() || hasBaseConfigDrifted(record, host.getPhysicsInput())) {
      const msg = 'E_STALE_REVISION: 当前调校或工况已变更，请重新运行扫掠后再应用格点';
      batch(() => {
        setStale(true);
        setStaleError(msg);
      });
      host.showToast(msg, 3200);
      return null;
    }
    const { request, result, xValues, yValues } = record;
    const nx = xValues.length;
    const ny = yValues.length;
    if (ix < 0 || ix >= nx || iy < 0 || iy >= ny) return null;
    const cellIndex = ix * ny + iy;
    const statusCode = result.cellStatus[cellIndex] ?? 5;
    if (statusCode !== 0) {
      const statusLabel = decodeCellStatus(statusCode);
      host.showToast(
        `无法套用失败或不可行格点 (${ix}, ${iy}) [${statusLabel}]`,
        3000,
      );
      return null;
    }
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
      if (disposed || lastCompleted !== record || isSweepRunning()) return null;
      if (applyResult === false) {
        if (hasBaseConfigDrifted(record, host.getPhysicsInput())) {
          const msg = 'E_STALE_REVISION: 当前调校或工况已变更，请重新运行扫掠后再应用格点';
          batch(() => {
            setStale(true);
            setStaleError(msg);
          });
          host.showToast(msg, 3200);
          return null;
        }
        host.showToast(
          `格点 (${SWEEP_AXIS_BY_PATH[xPath].shortLabel}=${xValue}, ${SWEEP_AXIS_BY_PATH[yPath].shortLabel}=${yValue}) 当前工况不可行或求解失败，未套用`,
          3200,
        );
        return null;
      }
      if (isSweepApplyPatchOutcome(applyResult)) {
        if (!applyResult.accepted || applyResult.feasible === false) {
          host.showToast(
            `格点 (${SWEEP_AXIS_BY_PATH[xPath].shortLabel}=${xValue}, ${SWEEP_AXIS_BY_PATH[yPath].shortLabel}=${yValue}) 当前工况不可行，未套用`,
            3200,
          );
          return null;
        }
        if (applyResult.solvePromise) {
          const solved = await applyResult.solvePromise;
          if (disposed || lastCompleted !== record || isSweepRunning() || solved === null) {
            return null;
          }
        }
      }
      if (disposed || lastCompleted !== record || isSweepRunning()) return null;
      if (stale() || hasBaseConfigDrifted(record, host.getPhysicsInput())) {
        const msg = 'E_STALE_REVISION: 当前调校或工况已变更，请重新运行扫掠后再应用格点';
        batch(() => {
          setStale(true);
          setStaleError(msg);
        });
        host.showToast(msg, 3200);
        return null;
      }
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
        setStaleError(null);
        setSelectedCell({ runId: result.runId, ix, iy });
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
      if (
        !disposed
        && !isSweepRunning()
        && lastCompleted
        && hasBaseConfigDrifted(lastCompleted, host.getPhysicsInput())
      ) {
        setStale(true);
      }
    }
  }

  async function exportParquet(
    suggestedName?: string,
    directPath?: string,
  ): Promise<FileSaveResult> {
    const emptyResult: FileSaveResult = { saved: false, path: null, byteLength: 0 };
    if (disposed) {
      return emptyResult;
    }
    if (exportingParquet() || currentExportPromise !== null) {
      const msg = '当前已有 Parquet 导出任务正在进行';
      setErrorMessage(msg);
      host.showToast(`Parquet 导出失败：${msg}`, 3200);
      return emptyResult;
    }
    if (!canExportParquet()) {
      const msg = 'Parquet 导出仅在原生桌面端（Tauri）宿主可用';
      setErrorMessage(msg);
      host.showToast(`Parquet 导出失败：${msg}`, 3200);
      return emptyResult;
    }
    if (!lastCompleted || !nativeRunner) {
      const msg = '请先完成一次参数扫掠后再导出 Parquet';
      setErrorMessage(msg);
      host.showToast(`Parquet 导出失败：${msg}`, 3200);
      return emptyResult;
    }
    const targetRunId = lastCompleted.result.runId;
    const targetRunner = nativeRunner;
    setExportingParquet(true);
    let promise: Promise<FileSaveResult> | null = null;
    promise = (async () => {
      try {
        const res = await targetRunner.exportParquet(
          targetRunId,
          suggestedName,
          directPath,
        );
        if (disposed) {
          return emptyResult;
        }
        if (res.saved) {
          host.showToast(`已导出 Parquet (${res.byteLength} B)`, 2400);
        }
        return res;
      } catch (err: unknown) {
        if (!disposed) {
          const msg = err instanceof Error ? err.message : String(err);
          setErrorMessage(msg);
          host.showToast(`Parquet 导出失败：${msg}`, 3200);
        }
        return emptyResult;
      } finally {
        setExportingParquet(false);
        if (currentExportPromise === promise) {
          currentExportPromise = null;
        }
        if (pendingReleaseRunIds.size > 0 && !disposed) {
          for (const oldId of pendingReleaseRunIds) {
            if (oldId !== lastCompleted?.result.runId) {
              void nativeRunner?.releaseResult(oldId).catch(() => {});
            }
          }
          pendingReleaseRunIds.clear();
        }
      }
    })();
    currentExportPromise = promise;
    return promise;
  }

  function mountCanvas(canvas: HTMLCanvasElement): () => void {
    mountedCanvas = canvas;
    if (options.carpetRendererFactory) {
      detachCanvasInteraction?.();
      detachCanvasInteraction = null;
      renderer?.dispose();
      renderer = options.carpetRendererFactory(canvas);
      renderer.setCallbacks?.({
        onHoverChange: (hit) => {
          setHoverCellGuarded(hit);
        },
        onCellClick: (hit) => {
          if (disposed || isSweepRunning() || !lastCompleted) {
            renderer?.setSelectedCell(null, null);
            renderer?.render();
            setSelectedCell(null);
            return;
          }
          const nx = lastCompleted.xValues.length;
          const ny = lastCompleted.yValues.length;
          if (hit.ix < 0 || hit.ix >= nx || hit.iy < 0 || hit.iy >= ny) {
            renderer?.setSelectedCell(null, null);
            renderer?.render();
            setSelectedCell(null);
            return;
          }
          setSelectedCell({
            runId: lastCompleted.result.runId,
            ix: hit.ix,
            iy: hit.iy,
          });
        },
      });
      detachCanvasInteraction = renderer.attachInteraction?.(canvas) ?? null;
      replayGridToRenderer();
    }
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver?.disconnect();
      resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !renderer) return;
        const w = entry.contentRect.width;
        const h = entry.contentRect.height;
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        renderer.resize?.(w, h, dpr);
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
        setHoverCell(null);
      }
    };
  }

  async function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      cancelPendingFlush();
      pendingCellQueue.length = 0;
      pendingReleaseRunIds.clear();
      detachCanvasInteraction?.();
      detachCanvasInteraction = null;
      resizeObserver?.disconnect();
      resizeObserver = null;
      renderer?.dispose();
      renderer = null;
      if (activeRunId()) {
        await cancelSweep().catch(() => {});
      }
      if (currentRunPromise) {
        await currentRunPromise.catch(() => {});
      }
      if (currentExportPromise) {
        await currentExportPromise.catch(() => {});
      }
      await nativeRunner?.dispose().catch(() => {});
      nativeRunner = null;
    })();
    return disposePromise;
  }

  return {
    axesCatalog: SWEEP_AXIS_CATALOG as readonly SweepAxisCatalogEntry[],
    gridPresets: SWEEP_GRID_PRESETS as readonly SweepGridPreset[],
    maneuverPresets: SWEEP_MANEUVER_PRESETS as readonly SweepManeuverPreset[],
    metricCatalog: SWEEP_METRIC_CATALOG as Readonly<Record<CarpetMetricId, CarpetMetricDef>>,
    metricIds: ALL_SWEEP_METRICS as readonly CarpetMetricId[],
    hasNativeSweep: canUseNativeSweep(),
    hasNativeParquetExport: canExportParquet(),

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
    completedMeta: completedMeta as Accessor<CompletedSweepMeta | null>,
    outcomeSummary: outcomeSummary as Accessor<SweepOutcomeSummary | null>,
    hoverCell: hoverCell as Accessor<CarpetCellHover | null>,
    selectedCell: selectedCell as Accessor<SelectedSweepCellKey | null>,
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
    setHoverCell: setHoverCellGuarded,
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
