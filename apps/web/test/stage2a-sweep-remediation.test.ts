import { createRoot, createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  createDefaultPhysicsInputV1,
  type PhysicsInputV1,
  type SetupV1,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepMetric,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import { clonePhysicsInput } from '../src/domain/machines/envelope';
import type { FileSaveResult } from '../src/domain/ports/file-sink';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
import type {
  CarpetCellHover,
  CarpetColormapId,
  CarpetMetricId,
  CarpetRendererPort,
  CarpetViewportSnapshot,
} from '../src/domain/ports/viewport';
import {
  ALL_SWEEP_METRICS,
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_PRESETS,
  SWEEP_METRIC_CATALOG,
} from '../src/domain/sweep/catalog';
import {
  createSweepController,
  type SelectedSweepCellKey,
  type SweepControllerHost,
} from '../src/domain/sweep/controller';
import { WorkstationContext, type WorkstationStore } from '../src/domain/workstation';
import { CarpetSweepWorkspace } from '../src/ui/components/CarpetSweepWorkspace';
import {
  DEFAULT_NUMERIC_CHANGE_TOLERANCE,
  clampDirectNumericValue,
  commitNumericInputElement,
  createControlledNumericInputSync,
  handleNumericInputElementKeyDown,
  isChanged,
  parseNumericInputText,
  snapNumericValue,
} from '../src/ui/hooks/numeric-input-sync';

function makeSweepResult(
  req: SweepRequest,
  overrides: {
    status?: SweepResult['status'];
    cellStatus?: Uint16Array;
    cellOutcome?: Uint8Array;
    error?: SweepResult['error'];
  } = {},
): SweepResult {
  const nx = req.axes[0].count;
  const ny = req.axes[1].count;
  const total = nx * ny;
  const xValues = Array.from(
    { length: nx },
    (_, i) => req.axes[0].start + ((req.axes[0].end - req.axes[0].start) * i) / (nx - 1),
  );
  const yValues = Array.from(
    { length: ny },
    (_, i) => req.axes[1].start + ((req.axes[1].end - req.axes[1].start) * i) / (ny - 1),
  );
  const cellStatus = overrides.cellStatus ?? new Uint16Array(total);
  const cellOutcome = overrides.cellOutcome ?? Uint8Array.from({ length: total }, (_, i) => {
    switch (cellStatus[i]) {
      case 0:
        return 0;
      case 1:
        return 5;
      case 2:
        return 7;
      case 4:
        return 6;
      default:
        return overrides.status === 'cancelled' || overrides.status === 'failed' ? 255 : 0;
    }
  });
  return {
    runId: req.runId,
    status: overrides.status ?? 'completed',
    axes: [
      { ...req.axes[0], values: xValues },
      { ...req.axes[1], values: yValues },
    ],
    metrics: req.metrics.map((metric, mIdx) => {
      const values = new Float64Array(total);
      for (let i = 0; i < total; i += 1) {
        const isSettling = metric === 'settlingTimeS';
        const isSettled = cellOutcome[i] === 0 || cellOutcome[i] === 1;
        values[i] = cellStatus[i] === 0 && (!isSettling || isSettled)
          ? (mIdx + 1) * 10 + i * 0.25
          : Number.NaN;
      }
      return { metric, values };
    }),
    cellStatus,
    cellOutcome,
    cellTrim: Array.from({ length: total }, () => ({
      achievedLatG: 0,
      maxLatG: 2.5,
      limitAxle: null,
    })),
    inputHash: 'a'.repeat(64),
    sweepRequestHash: 'b'.repeat(64),
    stepHz: req.stepHz,
    seed: req.seed,
    completedCount: overrides.status === 'cancelled' ? Math.floor(total / 2) : total,
    error: overrides.error ?? null,
  };
}

function createFakeCarpetRenderer() {
  let currentMetric: CarpetMetricId = 'cplvN';
  let currentColormap: CarpetColormapId = 'viridis';
  let lastGrid: {
    xPath?: string;
    yPath?: string;
    nx: number;
    ny: number;
    metricOrder: readonly SweepMetric[];
  } | null = null;
  const writtenCells = new Map<number, { metrics: readonly number[]; status: number; outcome?: number }>();
  const setGridSpy = vi.fn();
  const setMetricSpy = vi.fn();
  const renderSpy = vi.fn();
  const setSelectedCellSpy = vi.fn();
  let callbacks: {
    readonly onHoverChange?: (hover: CarpetCellHover | null) => void;
    readonly onCellClick?: (hover: CarpetCellHover) => void;
  } = {};

  const port: CarpetRendererPort = {
    setMetric(metricId) {
      currentMetric = metricId;
      setMetricSpy(metricId);
    },
    setColormap(cm) {
      currentColormap = cm;
    },
    setShowContours() {},
    setCallbacks(next) {
      callbacks = next;
    },
    attachInteraction() {
      return () => {};
    },
    setGrid(spec) {
      lastGrid = {
        ...(spec.xPath ? { xPath: spec.xPath } : {}),
        ...(spec.yPath ? { yPath: spec.yPath } : {}),
        nx: spec.xValues.length,
        ny: spec.yValues.length,
        metricOrder: spec.metricOrder,
      };
      writtenCells.clear();
      currentMetric = spec.metricOrder[0] ?? 'cplvN';
      setGridSpy(spec);
    },
    setCell(cellIndex, metrics, status, outcome) {
      writtenCells.set(cellIndex, {
        metrics: [...metrics],
        status,
        ...(outcome !== undefined ? { outcome } : {}),
      });
    },
    setSelectedCell(ix, iy) {
      setSelectedCellSpy(ix, iy);
    },
    setHoveredCell() {},
    resize() {},
    render() {
      renderSpy();
    },
    getViewportSnapshot(): CarpetViewportSnapshot {
      return {
        width: 640,
        height: 480,
        nx: lastGrid?.nx ?? 0,
        ny: lastGrid?.ny ?? 0,
        metricId: currentMetric,
        colormap: currentColormap,
        minVal: 0,
        maxVal: 100,
        validCount: writtenCells.size,
      };
    },
    dispose() {},
  };

  return {
    port,
    getCurrentMetric: () => currentMetric,
    getLastGrid: () => lastGrid,
    getWrittenCells: () => writtenCells,
    setGridSpy,
    setMetricSpy,
    renderSpy,
    setSelectedCellSpy,
    triggerClick: (hit: CarpetCellHover) => callbacks.onCellClick?.(hit),
    triggerHover: (hit: CarpetCellHover | null) => callbacks.onHoverChange?.(hit),
  };
}

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  value: string;
  disabled: boolean;
  blur: ReturnType<typeof vi.fn>;
}

const pendingDisposers: Array<() => void> = [];

function createTestDom() {
  const createNode = (
    tag: string,
    props: Record<string, unknown>,
    children: Array<TestDomChild>,
  ): TestDomNode => {
    const node: TestDomNode = {
      tag,
      props,
      children,
      value: props.value !== undefined && props.value !== null ? String(props.value) : '',
      disabled: Boolean(props.disabled),
      blur: vi.fn(),
    };
    if (typeof props.ref === 'function') {
      (props.ref as (el: unknown) => void)(node);
    }
    return node;
  };

  const flatten = (raw: unknown[], out: Array<TestDomChild> = []): Array<TestDomChild> => {
    for (const item of raw) {
      if (item === null || item === undefined || item === false || item === true) continue;
      if (Array.isArray(item)) {
        flatten(item, out);
      } else if (typeof item === 'function') {
        out.push(item as () => unknown);
      } else if (typeof item === 'object' && 'tag' in (item as Record<string, unknown>)) {
        out.push(item as TestDomNode);
      } else {
        out.push(String(item));
      }
    }
    return out;
  };

  const Fragment = (p: { children?: unknown }) => p.children ?? null;

  const createElement = (
    type: string | ((p: Record<string, unknown>) => unknown),
    rawProps: Record<string, unknown> | null,
    ...rawChildren: unknown[]
  ): unknown => {
    const props = rawProps ? { ...rawProps } : {};
    if (typeof type === 'function') {
      const childrenArg = rawChildren.length === 0
        ? undefined
        : rawChildren.length === 1
          ? rawChildren[0]
          : rawChildren;
      if (childrenArg !== undefined && props.children === undefined) {
        props.children = childrenArg;
      }
      return type(props);
    }
    return createNode(type, props, flatten(rawChildren));
  };

  const install = () => {
    vi.stubGlobal('React', { createElement, Fragment });
    vi.stubGlobal('document', {
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
      getElementById() {
        return null;
      },
    });
    vi.stubGlobal('window', {
      addEventListener() {},
      removeEventListener() {},
      devicePixelRatio: 1,
    });
  };

  const findAll = (
    root: unknown,
    pred: (n: TestDomNode) => boolean,
    out: TestDomNode[] = [],
  ): TestDomNode[] => {
    if (!root) return out;
    if (typeof root === 'function') {
      return findAll((root as () => unknown)(), pred, out);
    }
    if (Array.isArray(root)) {
      for (const item of root) findAll(item, pred, out);
      return out;
    }
    if (typeof root === 'object' && 'tag' in (root as Record<string, unknown>)) {
      const node = root as TestDomNode;
      if (pred(node)) out.push(node);
      for (const child of node.children) {
        if (typeof child !== 'string') findAll(child, pred, out);
      }
    }
    return out;
  };

  const textOf = (root: unknown): string => {
    if (!root) return '';
    if (typeof root === 'function') return textOf((root as () => unknown)());
    if (typeof root === 'string') return root;
    if (Array.isArray(root)) return root.map(textOf).join('');
    if (typeof root === 'object' && 'children' in (root as Record<string, unknown>)) {
      return (root as TestDomNode).children.map(textOf).join('');
    }
    return '';
  };

  const renderWithStore = (store: WorkstationStore, renderFn: () => unknown): unknown => {
    let result: unknown = null;
    createRoot((dispose) => {
      pendingDisposers.push(dispose);
      result = WorkstationContext.Provider({
        value: store,
        children: renderFn as unknown as import('solid-js').JSX.Element,
      });
    });
    return result;
  };

  return {
    install,
    findAll,
    findOne: (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode => {
      const hits = findAll(root, pred);
      if (hits.length === 0) throw new Error('Expected matching TestDomNode');
      return hits[0]!;
    },
    textOf,
    renderWithStore,
  };
}

describe('Stage 2A Base 4 numeric-input-sync primitive (WB-P1-11, WB-P1-12, WB-P2-09)', () => {
  it('separates commitSnappedValue from commitDirectValue and unifies isChanged tolerance at 1e-6', () => {
    let value = 1500;
    const commits: number[] = [];
    const [focused, setFocused] = createSignal(false);
    const [draft, setDraft] = createSignal('1500');
    const [dirty, setDirty] = createSignal(false);
    const inputEl = { value: '1500', blur: vi.fn(), select: vi.fn() };

    const sync = createControlledNumericInputSync({
      getValue: () => value,
      getMin: () => 800,
      getMax: () => 2600,
      getStep: () => 50,
      getDecimals: () => 0,
      isDisabled: () => false,
      onCommit: (next) => {
        value = next;
        commits.push(next);
      },
      getInputEl: () => inputEl,
      getFocused: focused,
      setFocused,
      getDraft: draft,
      setDraft,
      getDirty: dirty,
      setDirty,
    });

    expect(parseNumericInputText('  1234.5 ')).toBe(1234.5);
    expect(parseNumericInputText('   ')).toBeNull();
    expect(clampDirectNumericValue(99999, 800, 2600)).toBe(2600);
    expect(snapNumericValue(1517.3, 800, 2600, 50, 0)).toBe(1500);

    sync.commitDirectValue(1501.37);
    expect(value).toBe(1501.37);
    expect(commits).toEqual([1501.37]);
    expect(isChanged(value, 1500)).toBe(true);
    expect(isChanged(1500 + DEFAULT_NUMERIC_CHANGE_TOLERANCE * 0.5, 1500)).toBe(false);
    expect(isChanged(1500 + DEFAULT_NUMERIC_CHANGE_TOLERANCE * 2, 1500)).toBe(true);
    expect(isChanged(1500, undefined)).toBe(false);

    sync.commitSnappedValue(1540);
    expect(value).toBe(1550);
    expect(commits).toEqual([1501.37, 1550]);
  });

  it('always rewrites DOM input.value on blur and Enter even when clamped value equals current value (WB-P1-12)', () => {
    let value = 2600;
    const onCommit = vi.fn((next: number) => {
      value = next;
    });
    const [focused, setFocused] = createSignal(false);
    const [draft, setDraft] = createSignal('2600');
    const [dirty, setDirty] = createSignal(false);
    const inputEl = { value: '2600', blur: vi.fn(), select: vi.fn() };

    const sync = createControlledNumericInputSync({
      getValue: () => value,
      getMin: () => 800,
      getMax: () => 2600,
      getStep: () => 50,
      getDecimals: () => 0,
      isDisabled: () => false,
      onCommit,
      getInputEl: () => inputEl,
      getFocused: focused,
      setFocused,
      getDraft: draft,
      setDraft,
      getDirty: dirty,
      setDirty,
    });

    inputEl.value = '999999';
    sync.handleInputChange('999999');
    sync.handleInputBlur({ currentTarget: inputEl });
    expect(onCommit).not.toHaveBeenCalled();
    expect(draft()).toBe('2600');
    expect(inputEl.value).toBe('2600');

    inputEl.value = '888888';
    sync.handleInputChange('888888');
    const prevent = vi.fn();
    sync.handleInputKeyDown({
      key: 'Enter',
      shiftKey: false,
      preventDefault: prevent,
      currentTarget: inputEl,
    } as unknown as KeyboardEvent & { currentTarget: typeof inputEl });
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(inputEl.value).toBe('2600');
    expect(inputEl.blur).toHaveBeenCalledTimes(1);

    let clampedRangeMax = 2600;
    const rangeInput = { value: '999999', blur: vi.fn() };
    const applyRange = vi.fn((raw: number) => {
      clampedRangeMax = clampDirectNumericValue(raw, 800, 2600);
    });
    const committed = commitNumericInputElement({
      input: rangeInput,
      getValue: () => clampedRangeMax,
      apply: applyRange,
    });
    expect(committed).toBe(true);
    expect(applyRange).toHaveBeenCalledWith(999999);
    expect(rangeInput.value).toBe('2600');

    rangeInput.value = '777777';
    const preventEnter = vi.fn();
    handleNumericInputElementKeyDown(
      {
        key: 'Enter',
        preventDefault: preventEnter,
        currentTarget: rangeInput,
      } as unknown as KeyboardEvent & { currentTarget: typeof rangeInput },
      {
        getValue: () => clampedRangeMax,
        apply: applyRange,
      },
    );
    expect(preventEnter).toHaveBeenCalledTimes(1);
    expect(rangeInput.value).toBe('2600');
    expect(rangeInput.blur).toHaveBeenCalledTimes(1);
  });
});

describe('Stage 2A SweepController remediation (WB-P1-02, WB-P1-03, WB-P1-04, WB-P2-03)', () => {
  afterEach(() => {
    while (pendingDisposers.length > 0) {
      pendingDisposers.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it('WB-P1-02: preserves selected metricId after renderer.setGrid on startSweep and mountCanvas replay', async () => {
    const fakeRenderer = createFakeCarpetRenderer();
    const baseInput = createDefaultPhysicsInputV1();
    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req) => makeSweepResult(req)),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => baseInput,
        applySetupPatch: () => true,
        showToast: vi.fn(),
      },
      {
        nativeSweepRunnerFactory: () => nativeRunner,
        carpetRendererFactory: () => fakeRenderer.port,
      },
    );

    const unmount = ctrl.mountCanvas({} as HTMLCanvasElement);
    ctrl.setMetric('settlingTimeS');
    expect(ctrl.metricId()).toBe('settlingTimeS');

    await ctrl.startSweep();
    expect(fakeRenderer.getCurrentMetric()).toBe('settlingTimeS');
    expect(ctrl.viewport()?.metricId).toBe('settlingTimeS');

    unmount();
    const unmount2 = ctrl.mountCanvas({} as HTMLCanvasElement);
    expect(fakeRenderer.getCurrentMetric()).toBe('settlingTimeS');
    expect(ctrl.viewport()?.metricId).toBe('settlingTimeS');

    unmount2();
    await ctrl.dispose();
  });

  it('WB-P1-03: rejects cellStatus !== 0, awaits solvePromise before resetting applyingCell, and keeps stale=false across consecutive applyCell', async () => {
    let liveInput: PhysicsInputV1 = createDefaultPhysicsInputV1();
    const toasts: string[] = [];
    const appliedPatches: Partial<SetupV1>[] = [];
    let releaseSolve: ((bundle: unknown) => void) | null = null;
    let nextFeasible = true;

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req) => {
        const total = req.axes[0].count * req.axes[1].count;
        const cellStatus = new Uint16Array(total);
        const ny = req.axes[1].count;
        cellStatus[1 * ny + 1] = 1;
        cellStatus[1 * ny + 2] = 2;
        return makeSweepResult(req, { cellStatus });
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    let ctrl!: ReturnType<typeof createSweepController>;
    const host: SweepControllerHost = {
      getPhysicsInput: () => liveInput,
      applySetupPatch: (patch) => {
        appliedPatches.push(patch);
        if (!nextFeasible) {
          return { accepted: true, feasible: false, solvePromise: null };
        }
        liveInput = {
          ...clonePhysicsInput(liveInput),
          setup: {
            ...liveInput.setup,
            ...patch,
          },
        };
        const solvePromise = new Promise<unknown>((resolve) => {
          releaseSolve = (bundle) => {
            ctrl.markConfigChanged(liveInput);
            resolve(bundle);
          };
        });
        return { accepted: true, feasible: true, solvePromise };
      },
      showToast: (msg) => toasts.push(msg),
    };

    ctrl = createSweepController(host, { nativeSweepRunnerFactory: () => nativeRunner });
    ctrl.setGridSize('16x16');
    await ctrl.startSweep();
    expect(ctrl.stale()).toBe(false);

    const rejectedTrim = await ctrl.applyCell(1, 1);
    const rejectedNum = await ctrl.applyCell(1, 2);
    expect(rejectedTrim).toBeNull();
    expect(rejectedNum).toBeNull();
    expect(appliedPatches).toHaveLength(0);
    expect(toasts.some((m) => m.includes('trim'))).toBe(true);
    expect(toasts.some((m) => m.includes('numerics'))).toBe(true);
    expect(ctrl.stale()).toBe(false);

    nextFeasible = false;
    const infeasibleApply = await ctrl.applyCell(2, 2);
    expect(infeasibleApply).toBeNull();
    expect(ctrl.applyingCell()).toBe(false);
    expect(ctrl.lastApply()).toBeNull();

    nextFeasible = true;
    const applyP1 = ctrl.applyCell(2, 3);
    await vi.waitFor(() => expect(releaseSolve).not.toBeNull());
    expect(ctrl.applyingCell()).toBe(true);
    releaseSolve!({ ok: true });
    releaseSolve = null;
    const applied1 = await applyP1;
    expect(applied1).not.toBeNull();
    expect(ctrl.applyingCell()).toBe(false);
    expect(ctrl.stale()).toBe(false);

    ctrl.markConfigChanged();
    expect(ctrl.stale()).toBe(false);

    const applyP2 = ctrl.applyCell(4, 5);
    await vi.waitFor(() => expect(releaseSolve).not.toBeNull());
    releaseSolve!({ ok: true });
    releaseSolve = null;
    const applied2 = await applyP2;
    expect(applied2).not.toBeNull();
    expect(applied2?.ix).toBe(4);
    expect(applied2?.iy).toBe(5);
    expect(ctrl.stale()).toBe(false);

    liveInput = {
      ...clonePhysicsInput(liveInput),
      setup: {
        ...liveInput.setup,
        aeroLevel: liveInput.setup.aeroLevel === 77 ? 65 : 77,
      },
    };
    ctrl.markConfigChanged(liveInput);
    expect(ctrl.stale()).toBe(true);
    const staleBlocked = await ctrl.applyCell(6, 6);
    expect(staleBlocked).toBeNull();
    expect(ctrl.staleError()).toContain('E_STALE_REVISION');

    await ctrl.dispose();
  });

  it('WB-P1-04: cancels pending RAF flush and replays lastCompleted to renderer when secondary sweep is cancelled or errors', async () => {
    const fakeRenderer = createFakeCarpetRenderer();
    const baseInput = createDefaultPhysicsInputV1();
    const scheduledRafs = new Map<number, FrameRequestCallback>();
    let rafIdSeq = 0;
    const cancelRafSpy = vi.fn((id: number) => {
      scheduledRafs.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafIdSeq += 1;
      scheduledRafs.set(rafIdSeq, cb);
      return rafIdSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);

    let callIndex = 0;
    let releaseRun2: ((res: SweepResult) => void) | null = null;
    let rejectRun3: ((err: Error) => void) | null = null;
    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req, sink?: SweepEventSink) => {
        callIndex += 1;
        if (callIndex === 1) {
          return makeSweepResult(req);
        }
        if (callIndex === 2) {
          sink?.onCell({
            runId: req.runId,
            cellIndex: 0,
            metrics: req.metrics.map(() => 999),
            status: 0,
          } as SweepCellEvent);
          return new Promise<SweepResult>((resolve) => {
            releaseRun2 = resolve;
          });
        }
        sink?.onCell({
          runId: req.runId,
          cellIndex: 0,
          metrics: req.metrics.map(() => 888),
          status: 0,
        } as SweepCellEvent);
        return new Promise<SweepResult>((_, reject) => {
          rejectRun3 = reject;
        });
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => baseInput,
        applySetupPatch: () => true,
        showToast: vi.fn(),
      },
      {
        nativeSweepRunnerFactory: () => nativeRunner,
        carpetRendererFactory: () => fakeRenderer.port,
      },
    );

    const unmount = ctrl.mountCanvas({} as HTMLCanvasElement);
    ctrl.setXAxis('setup.torsionRateF');
    ctrl.setYAxis('setup.torsionRateR');
    await ctrl.startSweep();
    expect(ctrl.completedMeta()?.xPath).toBe('setup.torsionRateF');
    expect(ctrl.completedMeta()?.yPath).toBe('setup.torsionRateR');
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.torsionRateF');

    ctrl.setXAxis('setup.bumpStopGapF');
    ctrl.setYAxis('setup.bumpStopGapR');
    const run2Promise = ctrl.startSweep();
    await vi.waitFor(() => expect(releaseRun2).not.toBeNull());
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.bumpStopGapF');
    expect(scheduledRafs.size).toBe(1);

    const req2 = (nativeRunner.startSweep as ReturnType<typeof vi.fn>).mock.calls[1]![0] as SweepRequest;
    releaseRun2!(makeSweepResult(req2, { status: 'cancelled' }));
    await run2Promise;

    expect(ctrl.status()).toBe('cancelled');
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(scheduledRafs.size).toBe(0);
    expect(ctrl.hasResult()).toBe(true);
    expect(ctrl.completedMeta()?.xPath).toBe('setup.torsionRateF');
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.torsionRateF');
    expect(fakeRenderer.getLastGrid()?.yPath).toBe('setup.torsionRateR');
    expect(fakeRenderer.getWrittenCells().size).toBe(256);

    ctrl.markConfigChanged();
    expect(ctrl.stale()).toBe(true);

    const run3Promise = ctrl.startSweep();
    await vi.waitFor(() => expect(rejectRun3).not.toBeNull());
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.bumpStopGapF');
    rejectRun3!(new Error('worker boom'));
    await run3Promise;

    expect(ctrl.status()).toBe('error');
    expect(ctrl.hasResult()).toBe(true);
    expect(ctrl.stale()).toBe(true);
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.torsionRateF');
    expect(fakeRenderer.getLastGrid()?.yPath).toBe('setup.torsionRateR');

    unmount();
    await ctrl.dispose();
  });

  it('WB-P2-03: enforces re-entrancy and dispose mutex locks on startSweep and exportParquet', async () => {
    const baseInput = createDefaultPhysicsInputV1();
    let releaseRun: ((res: SweepResult) => void) | null = null;
    let releaseExport: ((res: FileSaveResult) => void) | null = null;
    let lastReq: SweepRequest | null = null;

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req) => {
        lastReq = req;
        return new Promise<SweepResult>((resolve) => {
          releaseRun = resolve;
        });
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => new Promise<FileSaveResult>((resolve) => {
        releaseExport = resolve;
      })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => baseInput,
        applySetupPatch: () => true,
        showToast: vi.fn(),
      },
      { nativeSweepRunner: nativeRunner },
    );

    const p1 = ctrl.startSweep();
    const p2 = ctrl.startSweep();
    expect(await p2).toBeNull();
    expect(nativeRunner.startSweep).toHaveBeenCalledTimes(1);

    releaseRun!(makeSweepResult(lastReq!));
    const res1 = await p1;
    expect(res1?.status).toBe('completed');

    const exp1 = ctrl.exportParquet('out.parquet');
    await expect(ctrl.exportParquet('dup.parquet')).resolves.toEqual({
      saved: false,
      path: null,
      byteLength: 0,
    });
    expect(nativeRunner.exportParquet).toHaveBeenCalledTimes(1);
    releaseExport!({ saved: true, path: '/tmp/out.parquet', byteLength: 2048 });
    const expRes = await exp1;
    expect(expRes.saved).toBe(true);

    releaseExport = null;
    const expInFlight = ctrl.exportParquet('disposing.parquet');
    const disposeP = ctrl.dispose();
    releaseExport!({ saved: true, path: '/tmp/disposing.parquet', byteLength: 1024 });
    await expect(expInFlight).resolves.toEqual({
      saved: false,
      path: null,
      byteLength: 0,
    });
    await disposeP;

    expect(await ctrl.startSweep()).toBeNull();
    expect(await ctrl.applyCell(0, 0)).toBeNull();
    await expect(ctrl.exportParquet('after-dispose.parquet')).resolves.toEqual({
      saved: false,
      path: null,
      byteLength: 0,
    });
  });

  it('PR-2 A2: marks completed grid stale immediately when a non-swept base parameter changes mid-run while ignoring swept-axis edits', async () => {
    let liveInput = createDefaultPhysicsInputV1();
    const appliedPatches: Partial<SetupV1>[] = [];
    let releaseRun: ((res: SweepResult) => void) | null = null;
    let lastReq: SweepRequest | null = null;

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req) => {
        lastReq = req;
        return new Promise<SweepResult>((resolve) => {
          releaseRun = resolve;
        });
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => liveInput,
        applySetupPatch: (patch) => {
          appliedPatches.push(patch);
          return true;
        },
        showToast: vi.fn(),
      },
      { nativeSweepRunnerFactory: () => nativeRunner },
    );

    const run1P = ctrl.startSweep();
    await vi.waitFor(() => expect(releaseRun).not.toBeNull());
    liveInput = {
      ...clonePhysicsInput(liveInput),
      setup: {
        ...liveInput.setup,
        aeroLevel: liveInput.setup.aeroLevel === 77 ? 65 : 77,
      },
    };
    releaseRun!(makeSweepResult(lastReq!));
    releaseRun = null;
    await run1P;

    expect(ctrl.status()).toBe('completed');
    expect(ctrl.stale()).toBe(true);
    expect(await ctrl.applyCell(2, 2)).toBeNull();
    expect(ctrl.staleError()).toContain('E_STALE_REVISION');
    expect(appliedPatches).toHaveLength(0);

    const run2P = ctrl.startSweep();
    await vi.waitFor(() => expect(releaseRun).not.toBeNull());
    liveInput = {
      ...clonePhysicsInput(liveInput),
      setup: {
        ...liveInput.setup,
        torsionRateF: liveInput.setup.torsionRateF + 100,
      },
    };
    releaseRun!(makeSweepResult(lastReq!));
    releaseRun = null;
    await run2P;

    expect(ctrl.status()).toBe('completed');
    expect(ctrl.stale()).toBe(false);

    await ctrl.dispose();
  });

  it('PR-2 A2: enforces applyCell pre-check, post-check, and finally drift checks', async () => {
    let liveInput = createDefaultPhysicsInputV1();
    const toasts: string[] = [];
    const appliedPatches: Partial<SetupV1>[] = [];
    let releaseSolve: ((bundle: unknown) => void) | null = null;
    let mode: 'deferred' | 'throw-after-drift' = 'deferred';

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req) => makeSweepResult(req)),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => liveInput,
        applySetupPatch: (patch) => {
          appliedPatches.push(patch);
          if (mode === 'throw-after-drift') {
            liveInput = {
              ...clonePhysicsInput(liveInput),
              setup: {
                ...liveInput.setup,
                aeroLevel: liveInput.setup.aeroLevel + 5,
              },
            };
            throw new Error('solve crash');
          }
          liveInput = {
            ...clonePhysicsInput(liveInput),
            setup: {
              ...liveInput.setup,
              ...patch,
            },
          };
          const solvePromise = new Promise<unknown>((resolve) => {
            releaseSolve = resolve;
          });
          return { accepted: true, feasible: true, solvePromise };
        },
        showToast: (msg) => toasts.push(msg),
      },
      { nativeSweepRunnerFactory: () => nativeRunner },
    );

    await ctrl.startSweep();
    expect(ctrl.stale()).toBe(false);

    liveInput = {
      ...clonePhysicsInput(liveInput),
      setup: {
        ...liveInput.setup,
        aeroLevel: liveInput.setup.aeroLevel + 3,
      },
    };
    const preBlocked = await ctrl.applyCell(2, 2);
    expect(preBlocked).toBeNull();
    expect(appliedPatches).toHaveLength(0);
    expect(ctrl.stale()).toBe(true);
    expect(ctrl.staleError()).toContain('E_STALE_REVISION');
    expect(ctrl.applyingCell()).toBe(false);

    await ctrl.startSweep();
    expect(ctrl.stale()).toBe(false);
    const postApplyP = ctrl.applyCell(2, 3);
    await vi.waitFor(() => expect(releaseSolve).not.toBeNull());
    expect(ctrl.applyingCell()).toBe(true);
    liveInput = {
      ...clonePhysicsInput(liveInput),
      setup: {
        ...liveInput.setup,
        aeroLevel: liveInput.setup.aeroLevel + 4,
      },
    };
    releaseSolve!({ ok: true });
    releaseSolve = null;
    const postBlocked = await postApplyP;
    expect(postBlocked).toBeNull();
    expect(ctrl.applyingCell()).toBe(false);
    expect(ctrl.stale()).toBe(true);
    expect(ctrl.staleError()).toContain('E_STALE_REVISION');
    expect(ctrl.lastApply()).toBeNull();
    expect(toasts.some((m) => m.includes('E_STALE_REVISION'))).toBe(true);

    await ctrl.startSweep();
    expect(ctrl.stale()).toBe(false);
    const abortApplyP = ctrl.applyCell(3, 3);
    await vi.waitFor(() => expect(releaseSolve).not.toBeNull());
    liveInput = {
      ...clonePhysicsInput(liveInput),
      boundary: {
        ...liveInput.boundary,
        speedKph: liveInput.boundary.speedKph + 20,
      },
    };
    releaseSolve!(null);
    releaseSolve = null;
    expect(await abortApplyP).toBeNull();
    expect(ctrl.applyingCell()).toBe(false);
    expect(ctrl.stale()).toBe(true);

    await ctrl.startSweep();
    expect(ctrl.stale()).toBe(false);
    mode = 'throw-after-drift';
    await expect(ctrl.applyCell(3, 4)).rejects.toThrow('solve crash');
    expect(ctrl.applyingCell()).toBe(false);
    expect(ctrl.stale()).toBe(true);

    await ctrl.dispose();
  });

  it('PR-2 A3: binds selection to (runId, ix, iy), isolates running sweeps on partialGrid across remounts, clears on axis change, and blocks startSweep during applyCell', async () => {
    const fakeRenderer = createFakeCarpetRenderer();
    let liveInput = createDefaultPhysicsInputV1();
    const appliedPatches: Partial<SetupV1>[] = [];
    let releaseSolve: ((bundle: unknown) => void) | null = null;
    let releaseRun2: ((res: SweepResult) => void) | null = null;
    let run2Req: SweepRequest | null = null;
    let runCount = 0;

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(async (req, sink?: SweepEventSink) => {
        runCount += 1;
        if (runCount === 1) {
          return makeSweepResult(req);
        }
        if (runCount === 2) {
          run2Req = req;
          sink?.onCell({
            runId: req.runId,
            cellIndex: 0,
            metrics: req.metrics.map(() => 42),
            status: 0,
          } as SweepCellEvent);
          return new Promise<SweepResult>((resolve) => {
            releaseRun2 = resolve;
          });
        }
        return makeSweepResult(req);
      }),
      cancelSweep: vi.fn(async () => {}),
      releaseResult: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      dispose: vi.fn(async () => {}),
    };

    const ctrl = createSweepController(
      {
        getPhysicsInput: () => liveInput,
        applySetupPatch: (patch) => {
          appliedPatches.push(patch);
          liveInput = {
            ...clonePhysicsInput(liveInput),
            setup: {
              ...liveInput.setup,
              ...patch,
            },
          };
          const solvePromise = new Promise<unknown>((resolve) => {
            releaseSolve = resolve;
          });
          return { accepted: true, feasible: true, solvePromise };
        },
        showToast: vi.fn(),
      },
      {
        nativeSweepRunnerFactory: () => nativeRunner,
        carpetRendererFactory: () => fakeRenderer.port,
      },
    );

    const unmount1 = ctrl.mountCanvas({} as HTMLCanvasElement);
    ctrl.setXAxis('setup.torsionRateF');
    ctrl.setYAxis('setup.torsionRateR');
    const res1 = await ctrl.startSweep();
    const run1Id = res1!.runId;

    const clickHit: CarpetCellHover = {
      ix: 2,
      iy: 3,
      cellIndex: 2 * 16 + 3,
      xValue: 1500,
      yValue: 1700,
      value: 100,
      status: 'ok',
      metrics: { cplvN: 100 },
    };
    fakeRenderer.triggerClick(clickHit);
    expect(ctrl.selectedCell()).toEqual<SelectedSweepCellKey>({
      runId: run1Id,
      ix: 2,
      iy: 3,
    });

    ctrl.setXAxis('setup.bumpStopGapF');
    expect(ctrl.selectedCell()).toBeNull();
    expect(fakeRenderer.setSelectedCellSpy).toHaveBeenLastCalledWith(null, null);

    ctrl.setYAxis('setup.bumpStopGapR');
    const run2P = ctrl.startSweep();
    await vi.waitFor(() => expect(releaseRun2).not.toBeNull());
    const run2Id = run2Req!.runId;

    expect(ctrl.getCellInfo(2, 3)).toBeNull();
    expect(ctrl.getCellInfo(2, 3, run1Id)).toBeNull();
    fakeRenderer.triggerHover(clickHit);
    expect(ctrl.hoverCell()).toBeNull();
    fakeRenderer.triggerClick(clickHit);
    expect(ctrl.selectedCell()).toBeNull();
    expect(await ctrl.applyCell(2, 3)).toBeNull();
    expect(await ctrl.applyCell(2, 3, run1Id)).toBeNull();
    expect(appliedPatches).toHaveLength(0);

    unmount1();
    const unmount2 = ctrl.mountCanvas({} as HTMLCanvasElement);
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.bumpStopGapF');
    expect(fakeRenderer.getLastGrid()?.yPath).toBe('setup.bumpStopGapR');
    expect(fakeRenderer.getWrittenCells().size).toBe(1);
    expect(fakeRenderer.getWrittenCells().has(0)).toBe(true);
    expect(ctrl.getCellInfo(2, 3)).toBeNull();
    expect(await ctrl.applyCell(2, 3)).toBeNull();

    releaseRun2!(makeSweepResult(run2Req!));
    releaseRun2 = null;
    await run2P;

    expect(ctrl.selectedCell()).toBeNull();
    expect(ctrl.getCellInfo(2, 3, run1Id)).toBeNull();
    expect(await ctrl.applyCell(2, 3, run1Id)).toBeNull();
    expect(appliedPatches).toHaveLength(0);

    fakeRenderer.triggerClick({
      ix: 1,
      iy: 4,
      cellIndex: 1 * 16 + 4,
      xValue: 12,
      yValue: 18,
      value: 50,
      status: 'ok',
      metrics: { cplvN: 50 },
    });
    expect(ctrl.selectedCell()).toEqual<SelectedSweepCellKey>({
      runId: run2Id,
      ix: 1,
      iy: 4,
    });

    unmount2();
    const unmount3 = ctrl.mountCanvas({} as HTMLCanvasElement);
    expect(fakeRenderer.getLastGrid()?.xPath).toBe('setup.bumpStopGapF');
    expect(fakeRenderer.setSelectedCellSpy).toHaveBeenLastCalledWith(1, 4);

    const applyP = ctrl.applyCell(1, 4, run2Id);
    await vi.waitFor(() => expect(releaseSolve).not.toBeNull());
    expect(ctrl.applyingCell()).toBe(true);
    expect(await ctrl.startSweep()).toBeNull();
    expect(nativeRunner.startSweep).toHaveBeenCalledTimes(2);

    releaseSolve!({ ok: true });
    releaseSolve = null;
    const summary = await applyP;
    expect(summary?.runId).toBe(run2Id);
    expect(summary?.xPath).toBe('setup.bumpStopGapF');
    expect(summary?.yPath).toBe('setup.bumpStopGapR');
    expect(ctrl.applyingCell()).toBe(false);

    const run3 = await ctrl.startSweep();
    expect(run3?.status).toBe('completed');
    expect(nativeRunner.startSweep).toHaveBeenCalledTimes(3);

    unmount3();
    await ctrl.dispose();
  });
});

describe('Stage 2A CarpetSweepWorkspace UI remediation (WB-P1-12, WB-P2-14, WB-P2-15)', () => {
  afterEach(() => {
    while (pendingDisposers.length > 0) {
      pendingDisposers.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it('WB-P2-14 & WB-P2-15 & WB-P1-12: renders lastCompleted stage axes, disables/badges failed cells, and rewrites clamped range inputs on blur/Enter', () => {
    const dom = createTestDom();
    dom.install();

    const [xMin, setXMin] = createSignal(1100);
    const [xMax, setXMax] = createSignal(2600);
    const [yMin, setYMin] = createSignal(1300);
    const [yMax, setYMax] = createSignal(2600);
    const [selectedCell, setSelectedCell] = createSignal<SelectedSweepCellKey | null>({
      runId: 'sweep-run-1',
      ix: 1,
      iy: 1,
    });
    const [hoverCell, setHoverCell] = createSignal<CarpetCellHover | null>(null);
    const applyCellSpy = vi.fn(async () => null);
    const setXRangeSpy = vi.fn((lo: number, hi: number) => {
      const clampedLo = clampDirectNumericValue(lo, 600, 2600);
      const clampedHi = clampDirectNumericValue(hi, 600, 2600);
      setXMin(Math.min(clampedLo, clampedHi));
      setXMax(Math.max(clampedLo, clampedHi));
    });

    const failedCell: CarpetCellHover = {
      ix: 1,
      iy: 1,
      cellIndex: 17,
      xValue: 1450,
      yValue: 1650,
      value: Number.NaN,
      status: 'trim',
      metrics: {},
    };
    const okCell: CarpetCellHover = {
      ix: 2,
      iy: 2,
      cellIndex: 34,
      xValue: 1600,
      yValue: 1800,
      value: 210.5,
      status: 'ok',
      metrics: { cplvN: 210.5 },
    };

    const mockStore = {
      capabilities: () => ({ nativeFileDialog: false, nativeSweep: false, nativeParquetExport: false }),
      setWorkspaceMode: vi.fn(),
      physics: {
        boundary: () => DEFAULT_BOUNDARY_CONDITION_V1,
        sourceKind: () => 'live-experiment',
        episodeEpoch: () => 3,
      },
      sweep: {
        axesCatalog: SWEEP_AXIS_CATALOG,
        gridPresets: SWEEP_GRID_PRESETS,
        maneuverPresets: SWEEP_MANEUVER_PRESETS,
        metricCatalog: SWEEP_METRIC_CATALOG,
        metricIds: ALL_SWEEP_METRICS,
        hasNativeSweep: false,
        hasNativeParquetExport: false,
        xAxisPath: () => 'setup.bumpStopGapF',
        yAxisPath: () => 'setup.bumpStopGapR',
        xMin,
        xMax,
        yMin,
        yMax,
        gridPresetId: () => '16x16',
        maneuverId: () => 'kerbStrike',
        metricId: () => 'cplvN',
        colormap: () => 'viridis',
        status: () => 'completed',
        completedCells: () => 256,
        totalCells: () => 256,
        elapsedMs: () => 180,
        errorMessage: () => null,
        stale: () => false,
        hasResult: () => true,
        completedMeta: () => ({
          runId: 'sweep-run-1',
          xPath: 'setup.torsionRateF',
          yPath: 'setup.torsionRateR',
          maneuverId: 'kerbStrike',
          nx: 16,
          ny: 16,
        }),
        hoverCell,
        selectedCell,
        applyingCell: () => false,
        viewport: () => ({
          width: 640,
          height: 480,
          nx: 16,
          ny: 16,
          metricId: 'cplvN',
          colormap: 'viridis',
          minVal: 100,
          maxVal: 400,
          validCount: 240,
        }),
        exportingParquet: () => false,
        getCellInfo: (ix: number, iy: number) => (ix === 1 && iy === 1 ? failedCell : okCell),
        setXAxis: vi.fn(),
        setYAxis: vi.fn(),
        setXRange: setXRangeSpy,
        setYRange: vi.fn((lo: number, hi: number) => {
          setYMin(lo);
          setYMax(hi);
        }),
        setGridSize: vi.fn(),
        setManeuver: vi.fn(),
        setMetric: vi.fn(),
        setColormap: vi.fn(),
        startSweep: vi.fn(async () => null),
        cancelSweep: vi.fn(async () => {}),
        applyCell: applyCellSpy,
        exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
        mountCanvas: vi.fn(() => () => {}),
      },
    } as unknown as WorkstationStore;

    const tree = dom.renderWithStore(mockStore, () => CarpetSweepWorkspace());

    const stageTitle = dom.findOne(tree, (n) => n.props.id === 'sweepStageTitle');
    const titleText = dom.textOf(stageTitle);
    const torsionFLabel = SWEEP_AXIS_CATALOG.find((a) => a.path === 'setup.torsionRateF')!.label;
    const torsionRLabel = SWEEP_AXIS_CATALOG.find((a) => a.path === 'setup.torsionRateR')!.label;
    const gapFLabel = SWEEP_AXIS_CATALOG.find((a) => a.path === 'setup.bumpStopGapF')!.label;
    expect(titleText).toContain(torsionFLabel);
    expect(titleText).toContain(torsionRLabel);
    expect(titleText).not.toContain(gapFLabel);

    const applyBtn = dom.findOne(tree, (n) => n.props.id === 'btnSweepApplyCell');
    expect(applyBtn.disabled).toBe(true);
    expect(applyBtn.props['data-cell-status']).toBe('trim');
    expect(String(applyBtn.props.title ?? '')).toContain('配平失败');
    (applyBtn.props.onClick as () => void)();
    expect(applyCellSpy).not.toHaveBeenCalled();

    const readout = dom.findOne(tree, (n) => n.props.id === 'sweepActiveCellReadout');
    expect(readout.props['data-cell-status']).toBe('trim');
    expect(dom.textOf(readout)).toContain('配平失败');
    expect(dom.textOf(readout)).toContain('N·m/rad');
    const badge = dom.findOne(tree, (n) => n.props.class === 'hm-cell-status-badge');
    expect(dom.textOf(badge)).toContain('配平失败');
    expect(String(badge.props.title ?? '')).toContain('禁止应用');

    setHoverCell(null);
    setSelectedCell({ runId: 'sweep-run-1', ix: 2, iy: 2 });
    const okApplyBtn = dom.findOne(tree, (n) => n.props.id === 'btnSweepApplyCell');
    expect(okApplyBtn.disabled).toBe(false);
    expect(okApplyBtn.props['data-cell-status']).toBe('ok');

    const xMaxInput = dom.findOne(tree, (n) => n.props.id === 'sweepXMax');
    xMaxInput.value = '999999';
    (xMaxInput.props.onBlur as (e: unknown) => void)({ currentTarget: xMaxInput });
    expect(setXRangeSpy).toHaveBeenCalledWith(1100, 999999);
    expect(xMax()).toBe(2600);
    expect(xMaxInput.value).toBe('2600');

    xMaxInput.value = '888888';
    const prevent = vi.fn();
    (xMaxInput.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      preventDefault: prevent,
      currentTarget: xMaxInput,
    });
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(xMaxInput.value).toBe('2600');
    expect(xMaxInput.blur).toHaveBeenCalledTimes(1);
  });

  it('PR-2 A3 UI: disables #btnSweepStart while applyingCell, isolates stale runId selections, and hides previous-round cell readout while running', async () => {
    const dom = createTestDom();
    dom.install();

    const [status, setStatus] = createSignal<'idle' | 'running' | 'completed'>('completed');
    const [applyingCell, setApplyingCell] = createSignal(true);
    const [selectedCell, setSelectedCell] = createSignal<SelectedSweepCellKey | null>({
      runId: 'sweep-run-1',
      ix: 2,
      iy: 2,
    });
    const [hoverCell, setHoverCell] = createSignal<CarpetCellHover | null>(null);
    const startSweepSpy = vi.fn(async () => null);
    const applyCellSpy = vi.fn(async () => null);

    const okCell: CarpetCellHover = {
      ix: 2,
      iy: 2,
      cellIndex: 34,
      xValue: 1600,
      yValue: 1800,
      value: 210.5,
      status: 'ok',
      metrics: { cplvN: 210.5 },
    };

    const mockStore = {
      capabilities: () => ({ nativeFileDialog: false, nativeSweep: true, nativeParquetExport: false }),
      setWorkspaceMode: vi.fn(),
      physics: {
        boundary: () => DEFAULT_BOUNDARY_CONDITION_V1,
        sourceKind: () => 'live-experiment',
        episodeEpoch: () => 4,
      },
      sweep: {
        axesCatalog: SWEEP_AXIS_CATALOG,
        gridPresets: SWEEP_GRID_PRESETS,
        maneuverPresets: SWEEP_MANEUVER_PRESETS,
        metricCatalog: SWEEP_METRIC_CATALOG,
        metricIds: ALL_SWEEP_METRICS,
        hasNativeSweep: true,
        hasNativeParquetExport: false,
        xAxisPath: () => 'setup.bumpStopGapF',
        yAxisPath: () => 'setup.bumpStopGapR',
        xMin: () => 5,
        xMax: () => 25,
        yMin: () => 5,
        yMax: () => 25,
        gridPresetId: () => '16x16',
        maneuverId: () => 'kerbStrike',
        metricId: () => 'cplvN',
        colormap: () => 'viridis',
        status,
        completedCells: () => 256,
        totalCells: () => 256,
        elapsedMs: () => 180,
        errorMessage: () => null,
        stale: () => false,
        hasResult: () => true,
        completedMeta: () => ({
          runId: 'sweep-run-2',
          xPath: 'setup.torsionRateF',
          yPath: 'setup.torsionRateR',
          maneuverId: 'kerbStrike',
          nx: 16,
          ny: 16,
        }),
        hoverCell,
        selectedCell,
        applyingCell,
        viewport: () => ({
          width: 640,
          height: 480,
          nx: 16,
          ny: 16,
          metricId: 'cplvN',
          colormap: 'viridis',
          minVal: 100,
          maxVal: 400,
          validCount: 256,
        }),
        exportingParquet: () => false,
        getCellInfo: (_ix: number, _iy: number, expectedRunId?: string) =>
          expectedRunId === undefined || expectedRunId === 'sweep-run-2' ? okCell : null,
        setXAxis: vi.fn(),
        setYAxis: vi.fn(),
        setXRange: vi.fn(),
        setYRange: vi.fn(),
        setGridSize: vi.fn(),
        setManeuver: vi.fn(),
        setMetric: vi.fn(),
        setColormap: vi.fn(),
        startSweep: startSweepSpy,
        cancelSweep: vi.fn(async () => {}),
        applyCell: applyCellSpy,
        exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
        mountCanvas: vi.fn(() => () => {}),
      },
    } as unknown as WorkstationStore;

    const tree = dom.renderWithStore(mockStore, () => CarpetSweepWorkspace());

    const startBtnBusy = dom.findOne(tree, (n) => n.props.id === 'btnSweepStart');
    expect(startBtnBusy.disabled).toBe(true);
    expect(startBtnBusy.props['aria-disabled']).toBe('true');
    (startBtnBusy.props.onClick as () => void)();
    expect(startSweepSpy).not.toHaveBeenCalled();

    expect(dom.findAll(tree, (n) => n.props.id === 'btnSweepApplyCell')).toHaveLength(0);
    expect(dom.findAll(tree, (n) => n.props.id === 'sweepActiveCellReadout')).toHaveLength(0);

    setApplyingCell(false);
    const startBtnReady = dom.findOne(tree, (n) => n.props.id === 'btnSweepStart');
    expect(startBtnReady.disabled).toBe(false);
    (startBtnReady.props.onClick as () => void)();
    expect(startSweepSpy).toHaveBeenCalledTimes(1);

    setSelectedCell({ runId: 'sweep-run-2', ix: 2, iy: 2 });
    const applyBtn = dom.findOne(tree, (n) => n.props.id === 'btnSweepApplyCell');
    expect(applyBtn.disabled).toBe(false);
    (applyBtn.props.onClick as () => void)();
    expect(applyCellSpy).toHaveBeenCalledWith(2, 2, 'sweep-run-2');

    setHoverCell(okCell);
    setStatus('running');
    expect(dom.findAll(tree, (n) => n.props.id === 'btnSweepApplyCell')).toHaveLength(0);
    expect(dom.findAll(tree, (n) => n.props.id === 'sweepActiveCellReadout')).toHaveLength(0);
    const runningTitle = dom.textOf(dom.findOne(tree, (n) => n.props.id === 'sweepStageTitle'));
    const gapFLabel = SWEEP_AXIS_CATALOG.find((a) => a.path === 'setup.bumpStopGapF')!.label;
    const gapRLabel = SWEEP_AXIS_CATALOG.find((a) => a.path === 'setup.bumpStopGapR')!.label;
    expect(runningTitle).toContain(gapFLabel);
    expect(runningTitle).toContain(gapRLabel);
  });

  it('PR-6 C1/C2 UI: renders outcome legend, separate departed/unsettled rate badges, C1 metric options, and non-settled modalHammer readouts without 5.00 s coercion', () => {
    const dom = createTestDom();
    dom.install();

    const [hoverCell, setHoverCell] = createSignal<CarpetCellHover | null>({
      ix: 3,
      iy: 4,
      cellIndex: 52,
      xValue: 1350,
      yValue: 1550,
      value: Number.NaN,
      status: 'ok',
      outcome: 'departed_cutoff',
      outcomeCode: 4,
      metrics: { settlingTimeS: null, peakSteerCorrectionDeg: 11.4, peakLateralDriftM: 1.62 },
    });

    const mockStore = {
      capabilities: () => ({ nativeFileDialog: false, nativeSweep: true, nativeParquetExport: false }),
      setWorkspaceMode: vi.fn(),
      physics: {
        boundary: () => DEFAULT_BOUNDARY_CONDITION_V1,
        sourceKind: () => 'live-experiment',
        episodeEpoch: () => 6,
      },
      sweep: {
        axesCatalog: SWEEP_AXIS_CATALOG,
        gridPresets: SWEEP_GRID_PRESETS,
        maneuverPresets: SWEEP_MANEUVER_PRESETS,
        metricCatalog: SWEEP_METRIC_CATALOG,
        metricIds: ALL_SWEEP_METRICS,
        hasNativeSweep: true,
        hasNativeParquetExport: false,
        xAxisPath: () => 'setup.torsionRateF',
        yAxisPath: () => 'setup.torsionRateR',
        xMin: () => 1100,
        xMax: () => 1900,
        yMin: () => 1300,
        yMax: () => 2100,
        gridPresetId: () => '16x16',
        maneuverId: () => 'modalHammer',
        metricId: () => 'settlingTimeS',
        colormap: () => 'viridis',
        status: () => 'completed',
        completedCells: () => 256,
        totalCells: () => 256,
        elapsedMs: () => 240,
        errorMessage: () => null,
        stale: () => false,
        hasResult: () => true,
        completedMeta: () => ({
          runId: 'sweep-modal-1',
          xPath: 'setup.torsionRateF',
          yPath: 'setup.torsionRateR',
          maneuverId: 'modalHammer',
          nx: 16,
          ny: 16,
        }),
        outcomeSummary: () => ({
          totalCount: 256,
          completedCount: 256,
          convergedCount: 246,
          settledCount: 246,
          stoppedAndSettledCount: 0,
          unsettledCount: 3,
          unsettledTailCapCount: 2,
          globalTimeCapCount: 1,
          departedCount: 4,
          trimUnreachableCount: 1,
          plantInfeasibleCount: 1,
          numericsDivergedCount: 1,
          departedRate: 4 / 256,
          unsettledRate: 3 / 256,
          convergedRate: 246 / 256,
          countsByOutcome: {
            settled: 246,
            stopped_and_settled: 0,
            unsettled_tail_cap: 2,
            global_time_cap: 1,
            departed_cutoff: 4,
            trim_unreachable: 1,
            plant_infeasible: 1,
            numerics_diverged: 1,
          },
          metricMean: 0.92,
          metricMin: 0.48,
          metricMax: 1.85,
          metricValidCount: 246,
          bestCell: {
            ix: 8,
            iy: 8,
            cellIndex: 136,
            xValue: 1500,
            yValue: 1700,
            value: 0.48,
            outcome: 'settled',
          },
        }),
        hoverCell,
        selectedCell: () => null,
        applyingCell: () => false,
        viewport: () => ({
          width: 640,
          height: 480,
          nx: 16,
          ny: 16,
          metricId: 'settlingTimeS',
          colormap: 'viridis',
          minVal: 0.48,
          maxVal: 1.85,
          validCount: 246,
        }),
        exportingParquet: () => false,
        getCellInfo: () => null,
        setXAxis: vi.fn(),
        setYAxis: vi.fn(),
        setXRange: vi.fn(),
        setYRange: vi.fn(),
        setGridSize: vi.fn(),
        setManeuver: vi.fn(),
        setMetric: vi.fn(),
        setColormap: vi.fn(),
        startSweep: vi.fn(async () => null),
        cancelSweep: vi.fn(async () => {}),
        applyCell: vi.fn(async () => null),
        exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
        mountCanvas: vi.fn(() => () => {}),
      },
    } as unknown as WorkstationStore;

    const tree = dom.renderWithStore(mockStore, () => CarpetSweepWorkspace());

    const legend = dom.findOne(tree, (n) => n.props.id === 'sweepOutcomeLegend');
    const legendText = dom.textOf(legend);
    expect(legendText).toContain('稳态收敛');
    expect(legendText).toContain('失控终止');
    expect(legendText).toContain('未收敛截断');
    expect(legendText).toContain('配平超限');
    expect(legendText).toContain('构型不可行');
    expect(legendText).toContain('数值发散');

    const departedBadge = dom.findOne(tree, (n) => n.props.id === 'sweepDepartedRateBadge');
    expect(dom.textOf(departedBadge)).toContain('失控率');
    expect(dom.textOf(departedBadge)).toContain('1.6%');
    expect(dom.textOf(departedBadge)).toContain('(4)');

    const unsettledBadge = dom.findOne(tree, (n) => n.props.id === 'sweepUnsettledRateBadge');
    expect(dom.textOf(unsettledBadge)).toContain('未收敛率');
    expect(dom.textOf(unsettledBadge)).toContain('1.2%');
    expect(dom.textOf(unsettledBadge)).toContain('(3)');

    const statsBadge = dom.findOne(tree, (n) => n.props.id === 'sweepMetricStatsBadge');
    expect(dom.textOf(statsBadge)).toContain('0.92');
    expect(dom.textOf(statsBadge)).toContain('0.48');

    const metricSelect = dom.findOne(tree, (n) => n.props.id === 'sweepMetric');
    const metricText = dom.textOf(metricSelect);
    expect(metricText).toContain('配平侧向 G 幅值');
    expect(metricText).toContain('峰值救车修正舵角');
    expect(metricText).toContain('峰值横向漂移');

    const departedReadout = dom.findOne(tree, (n) => n.props.id === 'sweepActiveCellReadout');
    expect(departedReadout.props['data-cell-outcome']).toBe('departed_cutoff');
    const departedText = dom.textOf(departedReadout);
    expect(departedText).toContain('—');
    expect(departedText).toContain('失控终止');
    expect(departedText).not.toContain('5.00');

    setHoverCell({
      ix: 4,
      iy: 5,
      cellIndex: 69,
      xValue: 1400,
      yValue: 1600,
      value: Number.NaN,
      status: 'ok',
      outcome: 'unsettled_tail_cap',
      outcomeCode: 2,
      metrics: { settlingTimeS: null },
    });
    const unsettledReadout = dom.findOne(tree, (n) => n.props.id === 'sweepActiveCellReadout');
    expect(unsettledReadout.props['data-cell-outcome']).toBe('unsettled_tail_cap');
    const unsettledText = dom.textOf(unsettledReadout);
    expect(unsettledText).toContain('—');
    expect(unsettledText).toContain('未收敛截断');
    expect(unsettledText).not.toContain('5.00');
  });
});
