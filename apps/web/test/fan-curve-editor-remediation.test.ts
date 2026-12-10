import { createRoot, createSignal, untrack, type JSX } from 'solid-js';
import { isServer } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  createDefaultCameraPoseSnapshot,
  createFeasibleReport,
  type ExcitationFunctionsV1,
  type PiecewiseCurveV1,
} from '@fs01/protocol';
import {
  EXCITATION_ENVELOPE_LIMITS,
  applyRoadOnlyModalHammerPulse,
  createDefaultExcitationCurve,
  createNeutralExcitationCurve,
  getExcitationSegmentAmplitudeRange,
  getExcitationSpanRange,
  getExcitationTargetBaseline,
  getExcitationTargetYRange,
  switchExcitationDomain,
} from '../src/domain/machines';
import {
  WorkstationContext,
  type CurveTargetRef,
  type ExcitationDimensionId,
  type WorkstationStore,
} from '../src/domain/workstation';
import {
  FanCurveEditor,
  createFanCurveDragController,
  type KeyframeDragPreview,
} from '../src/ui/components/FanCurveEditor';
import {
  DEFAULT_POINTER_DRAG_THRESHOLD_PX,
  createDelayedPointerCapture,
} from '../src/ui/hooks/pointer-capture';

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  value: string;
  disabled: boolean;
  capturedPointers: number[];
  releasedPointers: number[];
  rect: { left: number; top: number; width: number; height: number };
  setPointerCapture: (id: number) => void;
  releasePointerCapture: (id: number) => void;
  hasPointerCapture: (id: number) => boolean;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  closest: (selector: string) => TestDomNode | null;
}

const pendingDisposers: Array<() => void> = [];

function createDomRuntime() {
  const windowListeners = new Map<string, Set<(event: unknown) => void>>();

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
      capturedPointers: [],
      releasedPointers: [],
      rect: { left: 0, top: 0, width: 540, height: 196 },
      setPointerCapture(id: number) {
        if (!node.capturedPointers.includes(id)) {
          node.capturedPointers.push(id);
        }
      },
      releasePointerCapture(id: number) {
        node.releasedPointers.push(id);
        const idx = node.capturedPointers.indexOf(id);
        if (idx >= 0) node.capturedPointers.splice(idx, 1);
      },
      hasPointerCapture(id: number) {
        return node.capturedPointers.includes(id);
      },
      getBoundingClientRect() {
        return node.rect;
      },
      closest(selector: string) {
        if (selector.startsWith('.')) {
          const cls = selector.slice(1);
          const nodeClass = typeof node.props.class === 'string' ? node.props.class : '';
          if (nodeClass.split(/\s+/).includes(cls)) return node;
        }
        return null;
      },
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
      addEventListener(type: string, fn: (event: unknown) => void) {
        let bucket = windowListeners.get(type);
        if (!bucket) {
          bucket = new Set();
          windowListeners.set(type, bucket);
        }
        bucket.add(fn);
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        windowListeners.get(type)?.delete(fn);
      },
      dispatchEvent(event: { type?: string }) {
        if (!event?.type) return true;
        const bucket = windowListeners.get(event.type);
        if (bucket) {
          for (const fn of [...bucket]) fn(event);
        }
        return true;
      },
      innerWidth: 1440,
      innerHeight: 900,
      devicePixelRatio: 1,
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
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

  const findOne = (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode => {
    const matches = findAll(root, pred);
    if (matches.length === 0) throw new Error('Expected matching DOM node');
    return matches[0]!;
  };

  const renderWithStore = (store: WorkstationStore, renderFn: () => unknown): unknown => {
    let result: unknown = null;
    createRoot((dispose) => {
      pendingDisposers.push(dispose);
      result = WorkstationContext.Provider({
        value: store,
        get children() {
          return untrack(() => renderFn()) as JSX.Element;
        },
      });
    });
    return result;
  };

  return { install, findAll, findOne, textOf, renderWithStore, windowListeners };
}

function getCurveForTarget(
  exc: ExcitationFunctionsV1 | null,
  target: CurveTargetRef,
): PiecewiseCurveV1 | null {
  if (!exc) return null;
  if (target.dimension === 'road') return exc.road?.corners[target.corner] ?? null;
  if (target.dimension === 'grip') return exc.grip?.corners[target.corner] ?? null;
  if (target.dimension === 'aero') return exc.aero ? exc.aero[target.channel] : null;
  return exc.driver ? exc.driver[target.channel] : null;
}

function createReactiveMockStore(options: {
  initialExcitation: ExcitationFunctionsV1 | null;
  initialAlignedPresetId?: string | null;
  speedKph?: number;
  sourceKind?: 'live-experiment' | 'imported-file';
}) {
  const [excitation, setExcitation] = createSignal<ExcitationFunctionsV1 | null>(options.initialExcitation);
  const [alignedPresetId, setAlignedPresetId] = createSignal<string | null>(options.initialAlignedPresetId ?? null);
  const [boundary, setBoundary] = createSignal({
    ...DEFAULT_BOUNDARY_CONDITION_V1,
    speedKph: options.speedKph ?? 180,
  });
  const [sourceKind, setSourceKind] = createSignal<'live-experiment' | 'imported-file'>(
    options.sourceKind ?? 'live-experiment',
  );

  const addKeyframe = vi.fn();
  const moveKeyframe = vi.fn();
  const deleteKeyframe = vi.fn();
  const setSegment = vi.fn();
  const setSpan = vi.fn();
  const setDomain = vi.fn();
  const applyModalHammerPulse = vi.fn();

  const store = {
    physics: {
      status: () => 'ready',
      sourceKind,
      mode: () => 'dynamic',
      suspended: () => false,
      feasible: () => true,
      feasibilityReport: () => createFeasibleReport(),
      staticFeatures: () => null,
      vehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      setup: () => DEFAULT_SETUP_V1,
      boundary,
      excitation,
      tracks: () => [],
      primaryTrack: () => null,
      activeEpoch: () => 1,
      solveProgress: () => null,
      errorMessage: () => null,
      importedFileName: () => null,
      cloneImportedToEditable: vi.fn(),
      exitImportedFile: vi.fn(),
      recomputeNow: vi.fn(),
    },
    excitationTabs: {
      boundary,
      excitation,
      openTabs: () => ['road', 'driver', 'aero'],
      activeTab: () => 'driver',
      preview: () => null,
      presets: () => [],
      alignedPresetId,
      isExcitationActive: () => excitation() !== null,
      updateBoundary: vi.fn(),
      setDomain,
      setSpan,
      openDimension: vi.fn(),
      activateDimension: vi.fn(),
      closeDimension: vi.fn(),
      setRoadDispatchMode: vi.fn(),
      setGripDispatchMode: vi.fn(),
      getCurve: (target: CurveTargetRef) => getCurveForTarget(excitation(), target),
      setCurve: vi.fn(),
      addKeyframe,
      moveKeyframe,
      deleteKeyframe,
      setSegment,
      applyModalHammerPulse,
      clearExcitation: vi.fn(),
      applyPreset: vi.fn(),
      savePreset: vi.fn(),
      deletePreset: vi.fn(),
      exportPresetJson: vi.fn(() => '{}'),
      importPresetJson: vi.fn(),
    },
    camera: {
      poseSnapshot: () => createDefaultCameraPoseSnapshot(),
      alignedAnchorId: () => 'threeQuarter',
      projection: () => 'perspective',
      driveToAnchor: vi.fn(),
      setProjection: vi.fn(),
      resetCamera: vi.fn(),
    },
    overlays: {
      overlays: () => DEFAULT_SCENE_OVERLAYS,
      toggleOverlay: vi.fn(),
      setOverlay: vi.fn(),
      setOverlays: vi.fn(),
      resetOverlays: vi.fn(),
    },
  } as unknown as WorkstationStore;

  return {
    store,
    setExcitation,
    setAlignedPresetId,
    setBoundary,
    setSourceKind,
    spies: {
      addKeyframe,
      moveKeyframe,
      deleteKeyframe,
      setSegment,
      setSpan,
      setDomain,
      applyModalHammerPulse,
    },
  };
}

afterEach(() => {
  while (pendingDisposers.length > 0) {
    pendingDisposers.pop()?.();
  }
  vi.unstubAllGlobals();
});

describe('WP-1.2 WB-P0-01 reactive sub-channel selection & per-target baselines', () => {
  it('allows switching to empty throttle, brake, and copDeltaPct sub-channels without reactive snap-back', () => {
    expect(isServer).toBe(false);
    const dom = createDomRuntime();
    dom.install();

    const steerCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1.0, y: 4.5 },
        { x: 2.5, y: 0 },
      ],
      segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      clampOutside: true,
    };
    const driverMock = createReactiveMockStore({
      initialExcitation: {
        domain: 'time_t',
        span: 2.5,
        road: null,
        grip: null,
        aero: null,
        driver: {
          steerDeg: steerCurve,
          throttle: null,
          brake: null,
        },
      },
      initialAlignedPresetId: 'preset-steer',
    });

    const driverTree = dom.renderWithStore(driverMock.store, () => FanCurveEditor({ dimension: 'driver' }));
    const throttleBtn = dom.findOne(driverTree, (n) => n.tag === 'button' && n.props['data-channel'] === 'throttle');
    const brakeBtn = dom.findOne(driverTree, (n) => n.tag === 'button' && n.props['data-channel'] === 'brake');
    const driverSvg = dom.findOne(driverTree, (n) => n.props.id === 'fanCurveSvg');

    (throttleBtn.props.onClick as () => void)();
    driverMock.setAlignedPresetId(null);
    driverMock.setExcitation({
      domain: 'time_t',
      span: 4.0,
      road: null,
      grip: null,
      aero: null,
      driver: {
        steerDeg: steerCurve,
        throttle: null,
        brake: null,
      },
    });

    (driverSvg.props.onClick as (e: unknown) => void)({
      clientX: 270,
      clientY: 60,
      target: driverSvg,
    });

    expect(driverMock.spies.addKeyframe).toHaveBeenCalledTimes(1);
    expect(driverMock.spies.addKeyframe.mock.calls[0]?.[0]).toEqual({
      dimension: 'driver',
      channel: 'throttle',
    });
    expect(driverMock.spies.addKeyframe.mock.calls[0]?.[2]).toBeGreaterThanOrEqual(0);
    expect(driverMock.spies.addKeyframe.mock.calls[0]?.[2]).toBeLessThanOrEqual(1);

    (brakeBtn.props.onClick as () => void)();
    (driverSvg.props.onClick as (e: unknown) => void)({
      clientX: 300,
      clientY: 60,
      target: driverSvg,
    });

    expect(driverMock.spies.addKeyframe).toHaveBeenCalledTimes(2);
    expect(driverMock.spies.addKeyframe.mock.calls[1]?.[0]).toEqual({
      dimension: 'driver',
      channel: 'brake',
    });

    const brakeOnlyCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1.0, y: 0.9 },
        { x: 2.5, y: 0 },
      ],
      segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      clampOutside: true,
    };
    driverMock.setAlignedPresetId('preset-brake-only');
    driverMock.setExcitation({
      domain: 'time_t',
      span: 2.5,
      road: null,
      grip: null,
      aero: null,
      driver: {
        steerDeg: null,
        throttle: null,
        brake: brakeOnlyCurve,
      },
    });
    (throttleBtn.props.onClick as () => void)();
    driverMock.setAlignedPresetId('preset-brake-only-2');
    (driverSvg.props.onClick as (e: unknown) => void)({
      clientX: 310,
      clientY: 60,
      target: driverSvg,
    });
    expect(driverMock.spies.addKeyframe.mock.calls[2]?.[0]).toEqual({
      dimension: 'driver',
      channel: 'brake',
    });

    const clCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 1.0 },
        { x: 1.0, y: 0.82 },
        { x: 2.5, y: 1.0 },
      ],
      segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      clampOutside: true,
    };
    const aeroMock = createReactiveMockStore({
      initialExcitation: {
        domain: 'time_t',
        span: 2.5,
        road: null,
        grip: null,
        aero: {
          clScale: clCurve,
          copDeltaPct: null,
        },
        driver: null,
      },
      initialAlignedPresetId: null,
    });

    const aeroTree = dom.renderWithStore(aeroMock.store, () => FanCurveEditor({ dimension: 'aero' }));
    const copBtn = dom.findOne(aeroTree, (n) => n.tag === 'button' && n.props['data-channel'] === 'copDeltaPct');
    const aeroSvg = dom.findOne(aeroTree, (n) => n.props.id === 'fanCurveSvg');

    (copBtn.props.onClick as () => void)();
    (aeroSvg.props.onClick as (e: unknown) => void)({
      clientX: 270,
      clientY: 60,
      target: aeroSvg,
    });

    expect(aeroMock.spies.addKeyframe).toHaveBeenCalledTimes(1);
    expect(aeroMock.spies.addKeyframe.mock.calls[0]?.[0]).toEqual({
      dimension: 'aero',
      channel: 'copDeltaPct',
    });
  });

  it('generates valid per-CurveTargetRef default and neutral baselines within envelope ranges', () => {
    const targets: CurveTargetRef[] = [
      { dimension: 'road', corner: 0 },
      { dimension: 'grip', corner: 1 },
      { dimension: 'aero', channel: 'clScale' },
      { dimension: 'aero', channel: 'copDeltaPct' },
      { dimension: 'driver', channel: 'steerDeg' },
      { dimension: 'driver', channel: 'throttle' },
      { dimension: 'driver', channel: 'brake' },
    ];

    for (const target of targets) {
      const [lo, hi] = getExcitationTargetYRange(target);
      const baseline = getExcitationTargetBaseline(target);
      expect(baseline).toBeGreaterThanOrEqual(lo);
      expect(baseline).toBeLessThanOrEqual(hi);

      const neutral = createNeutralExcitationCurve(target, 5.0);
      expect(neutral.keyframes).toEqual([
        { x: 0, y: baseline },
        { x: 5.0, y: baseline },
      ]);
      expect(neutral.segments).toHaveLength(1);

      const defCurve = createDefaultExcitationCurve(target, 5.0);
      expect(defCurve.keyframes.length).toBeGreaterThanOrEqual(2);
      expect(defCurve.segments.length).toBe(defCurve.keyframes.length - 1);
      for (const kf of defCurve.keyframes) {
        expect(kf.y).toBeGreaterThanOrEqual(lo);
        expect(kf.y).toBeLessThanOrEqual(hi);
      }
    }

    const throttleDef = createDefaultExcitationCurve({ dimension: 'driver', channel: 'throttle' }, 2.5);
    expect(throttleDef.keyframes.every((kf) => kf.y === 0)).toBe(true);
    const brakeDef = createDefaultExcitationCurve({ dimension: 'driver', channel: 'brake' }, 2.5);
    expect(brakeDef.keyframes.every((kf) => kf.y === 0)).toBe(true);
    const copDef = createDefaultExcitationCurve({ dimension: 'aero', channel: 'copDeltaPct' }, 2.5);
    expect(copDef.keyframes.every((kf) => kf.y === 0)).toBe(true);
  });
});

describe('WP-1.2 WB-P1-01 & Base 4 delayed-threshold pointer capture and keypoint deletion', () => {
  it('defers setPointerCapture until hypot(dx, dy) >= 3 px, suppresses handle click insertion, and commits out-of-bounds drag', () => {
    const dom = createDomRuntime();
    dom.install();

    expect(DEFAULT_POINTER_DRAG_THRESHOLD_PX).toBe(3);

    const captured = new Set<number>();
    const captureEl = {
      setPointerCapture: vi.fn((id: number) => captured.add(id)),
      hasPointerCapture: vi.fn((id: number) => captured.has(id)),
      releasePointerCapture: vi.fn((id: number) => captured.delete(id)),
    };

    const onDragStart = vi.fn();
    const onDragMove = vi.fn();
    const onDragCommit = vi.fn();
    const onDragCancel = vi.fn();
    const onClickSelect = vi.fn();

    const ctrl = createDelayedPointerCapture<number>({
      getCaptureElement: () => captureEl,
      onDragStart,
      onDragMove,
      onDragCommit,
      onDragCancel,
      onClickSelect,
    });

    ctrl.start(1, { button: 0, pointerId: 10, clientX: 100, clientY: 100 } as PointerEvent);
    expect(captureEl.setPointerCapture).not.toHaveBeenCalled();
    expect(ctrl.isPending()).toBe(true);
    expect(ctrl.isDragging()).toBe(false);
    expect(ctrl.wasDownOnTarget()).toBe(true);

    ctrl.handlePointerMove({ pointerId: 10, clientX: 102, clientY: 102 } as PointerEvent);
    expect(captureEl.setPointerCapture).not.toHaveBeenCalled();
    expect(onDragStart).not.toHaveBeenCalled();
    expect(onDragMove).not.toHaveBeenCalled();

    ctrl.handlePointerUp({ button: 0, pointerId: 10, clientX: 102, clientY: 102 } as PointerEvent);
    expect(onClickSelect).toHaveBeenCalledTimes(1);
    expect(onDragCommit).not.toHaveBeenCalled();
    expect(ctrl.consumeSuppressClick()).toBe(true);
    expect(ctrl.consumeSuppressClick()).toBe(false);

    ctrl.start(1, { button: 0, pointerId: 11, clientX: 100, clientY: 100 } as PointerEvent);
    ctrl.handlePointerMove({ pointerId: 11, clientX: 103, clientY: 100 } as PointerEvent);
    expect(captureEl.setPointerCapture).toHaveBeenCalledWith(11);
    expect(onDragStart).toHaveBeenCalledTimes(1);
    expect(onDragMove).toHaveBeenCalledTimes(1);

    ctrl.handlePointerMove({ pointerId: 11, clientX: 650, clientY: -40 } as PointerEvent);
    expect(onDragMove).toHaveBeenCalledTimes(2);
    ctrl.handlePointerUp({ button: 0, pointerId: 11, clientX: 650, clientY: -40 } as PointerEvent);
    expect(onDragCommit).toHaveBeenCalledTimes(1);
    expect(captureEl.releasePointerCapture).toHaveBeenCalledWith(11);
    expect(captured.has(11)).toBe(false);
    expect(ctrl.consumeSuppressClick()).toBe(true);

    ctrl.start(2, { button: 0, pointerId: 12, clientX: 50, clientY: 50 } as PointerEvent);
    ctrl.handlePointerMove({ pointerId: 12, clientX: 60, clientY: 50 } as PointerEvent);
    expect(captured.has(12)).toBe(true);
    ctrl.handleLostPointerCapture({ pointerId: 12 } as PointerEvent);
    expect(onDragCancel).toHaveBeenCalledTimes(1);
    expect(captured.has(12)).toBe(false);
    expect(ctrl.isDragging()).toBe(false);
    ctrl.dispose();
  });

  it('prevents < 3 px handle click from inserting a keyframe and supports dblclick and explicit delete button', () => {
    const dom = createDomRuntime();
    dom.install();

    const roadCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 0.6, y: 20 },
        { x: 1.4, y: -15 },
        { x: 2.5, y: 0 },
      ],
      segments: [{ kind: 'smooth' }, { kind: 'bump', amplitude: 25 }, { kind: 'linear' }],
      clampOutside: true,
    };

    const mock = createReactiveMockStore({
      initialExcitation: {
        domain: 'time_t',
        span: 2.5,
        road: { dispatchMode: 'all', corners: [roadCurve, roadCurve, roadCurve, roadCurve] },
        grip: null,
        aero: null,
        driver: null,
      },
      speedKph: 0,
    });

    const tree = dom.renderWithStore(mock.store, () => FanCurveEditor({ dimension: 'road' }));
    const svgNode = dom.findOne(tree, (n) => n.props.id === 'fanCurveSvg');
    const handle1 = dom.findOne(tree, (n) => n.props['data-kf-index'] === 1);

    (handle1.props.onPointerDown as (e: unknown) => void)({
      button: 0,
      pointerId: 31,
      clientX: 160,
      clientY: 90,
      stopPropagation: vi.fn(),
    });
    expect(svgNode.capturedPointers).toEqual([]);

    (svgNode.props.onPointerMove as (e: unknown) => void)({
      pointerId: 31,
      clientX: 161,
      clientY: 91,
    });
    expect(svgNode.capturedPointers).toEqual([]);

    (svgNode.props.onPointerUp as (e: unknown) => void)({
      button: 0,
      pointerId: 31,
      clientX: 161,
      clientY: 91,
    });
    (svgNode.props.onClick as (e: unknown) => void)({
      clientX: 161,
      clientY: 91,
      target: svgNode,
    });
    expect(mock.spies.addKeyframe).not.toHaveBeenCalled();
    expect(mock.spies.moveKeyframe).not.toHaveBeenCalled();

    (handle1.props.onDblClick as (e: unknown) => void)({
      stopPropagation: vi.fn(),
    });
    expect(mock.spies.deleteKeyframe).toHaveBeenCalledTimes(1);
    expect(mock.spies.deleteKeyframe).toHaveBeenCalledWith({ dimension: 'road', corner: 0 }, 1);

    const deleteBtn = dom.findOne(tree, (n) => n.props.id === 'btnDeleteKeyframe');
    expect(deleteBtn.disabled).toBe(false);
    (deleteBtn.props.onClick as () => void)();
    expect(mock.spies.deleteKeyframe).toHaveBeenCalledTimes(2);
    expect(mock.spies.deleteKeyframe).toHaveBeenLastCalledWith({ dimension: 'road', corner: 0 }, 1);

    const handle0 = dom.findOne(tree, (n) => n.props['data-kf-index'] === 0);
    (handle0.props.onPointerDown as (e: unknown) => void)({
      button: 0,
      pointerId: 32,
      clientX: 42,
      clientY: 90,
      stopPropagation: vi.fn(),
    });
    (svgNode.props.onPointerUp as (e: unknown) => void)({
      button: 0,
      pointerId: 32,
      clientX: 42,
      clientY: 90,
    });
    (deleteBtn.props.onClick as () => void)();
    expect(mock.spies.deleteKeyframe).toHaveBeenCalledTimes(2);
  });

  it('commits out-of-bounds drag in createFanCurveDragController only after crossing 3 px threshold', () => {
    const dom = createDomRuntime();
    dom.install();

    const [draggingIdx, setDraggingIdx] = createSignal<number | null>(null);
    const [dragPreview, setDragPreview] = createSignal<KeyframeDragPreview | null>(null);
    const [selectedKf, setSelectedKf] = createSignal(0);
    const [selectedSeg, setSelectedSeg] = createSignal(0);
    const committed = vi.fn();

    const svgEl = {
      captured: new Set<number>(),
      setPointerCapture(id: number) {
        this.captured.add(id);
      },
      hasPointerCapture(id: number) {
        return this.captured.has(id);
      },
      releasePointerCapture(id: number) {
        this.captured.delete(id);
      },
    };

    const ctrl = createFanCurveDragController({
      isReadonly: () => false,
      getSvgEl: () => svgEl as unknown as SVGSVGElement,
      getCommittedCurve: () => ({
        keyframes: [
          { x: 0, y: 0 },
          { x: 1, y: 15 },
          { x: 2, y: 0 },
        ],
        segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      }),
      getDraggingIdx: draggingIdx,
      setDraggingIdx,
      getDragPreview: dragPreview,
      setDragPreview,
      setSelectedKf,
      setSelectedSeg,
      clientToCurvePoint: (clientX, clientY) => ({
        x: Math.max(0, Math.min(2, clientX / 200)),
        y: Math.max(-100, Math.min(100, 100 - clientY)),
      }),
      onCommitMove: committed,
    });

    ctrl.handleHandlePointerDown(1, {
      button: 0,
      pointerId: 21,
      clientX: 200,
      clientY: 85,
      stopPropagation: vi.fn(),
    } as unknown as PointerEvent);
    expect(svgEl.captured.has(21)).toBe(false);
    expect(draggingIdx()).toBeNull();
    expect(selectedKf()).toBe(1);
    expect(selectedSeg()).toBe(1);

    ctrl.handleSvgPointerMove({ pointerId: 21, clientX: 201, clientY: 86 } as unknown as PointerEvent);
    expect(svgEl.captured.has(21)).toBe(false);
    expect(dragPreview()).toBeNull();

    ctrl.handleSvgPointerMove({ pointerId: 21, clientX: 600, clientY: -50 } as unknown as PointerEvent);
    expect(svgEl.captured.has(21)).toBe(true);
    expect(draggingIdx()).toBe(1);
    expect(dragPreview()).toEqual({ index: 1, x: 2, y: 100 });
    expect(committed).not.toHaveBeenCalled();

    ctrl.handleSvgPointerUp({ button: 0, pointerId: 21, clientX: 600, clientY: -50 } as unknown as PointerEvent);
    expect(committed).toHaveBeenCalledWith(1, 2, 100);
    expect(draggingIdx()).toBeNull();
    expect(dragPreview()).toBeNull();
    expect(svgEl.captured.has(21)).toBe(false);
    ctrl.dispose();
  });
});

describe('WP-1.2 WB-P2-10, WB-P2-13, WB-P2-16 envelope single-source, domain switch, and road-only hammer', () => {
  it('consumes EXCITATION_ENVELOPE_LIMITS directly for span, full 0->1 throttle amplitude, minCycles=0.5, and minFreq=0', () => {
    expect(getExcitationSpanRange('distance_x')).toEqual([0.1, 2000]);
    expect(getExcitationSpanRange('time_t')).toEqual([0.1, 60]);
    expect(getExcitationSegmentAmplitudeRange(EXCITATION_ENVELOPE_LIMITS.throttle)).toEqual([-1, 1]);
    expect(getExcitationSegmentAmplitudeRange(EXCITATION_ENVELOPE_LIMITS.brake)).toEqual([-1, 1]);
    expect(getExcitationSegmentAmplitudeRange(EXCITATION_ENVELOPE_LIMITS.roadMm)).toEqual([-100, 100]);
    expect(getExcitationSegmentAmplitudeRange(EXCITATION_ENVELOPE_LIMITS.clScale)).toEqual([-2.5, 2.5]);

    const dom = createDomRuntime();
    dom.install();

    const sawCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 500, y: 0 },
      ],
      segments: [{ kind: 'sawtooth', amplitude: 1.0, cycles: 0.5 }, { kind: 'linear' }],
      clampOutside: true,
    };

    const throttleMock = createReactiveMockStore({
      initialExcitation: {
        domain: 'distance_x',
        span: 500,
        road: null,
        grip: null,
        aero: null,
        driver: {
          steerDeg: null,
          throttle: sawCurve,
          brake: null,
        },
      },
    });

    const tree = dom.renderWithStore(throttleMock.store, () => FanCurveEditor({ dimension: 'driver' }));
    const sliderIn = (root: unknown, id: string) => {
      const container = dom.findOne(root, (n) => n.props.id === id);
      return dom.findOne(container, (n) => n.props.role === 'slider');
    };

    const spanSlider = sliderIn(tree, 'scrubberProgramSpan');
    expect(spanSlider.props['aria-valuemin']).toBe(EXCITATION_ENVELOPE_LIMITS.minSpan);
    expect(spanSlider.props['aria-valuemax']).toBe(EXCITATION_ENVELOPE_LIMITS.maxDistanceSpanM);

    const ampSlider = sliderIn(tree, 'scrubberSegAmp');
    expect(ampSlider.props['aria-valuemin']).toBe(-1);
    expect(ampSlider.props['aria-valuemax']).toBe(1);

    const cyclesSlider = sliderIn(tree, 'scrubberSegCycles');
    expect(cyclesSlider.props['aria-valuemin']).toBe(EXCITATION_ENVELOPE_LIMITS.minCycles);
    expect(cyclesSlider.props['aria-valuemax']).toBe(EXCITATION_ENVELOPE_LIMITS.maxCycles);

    const chirpCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 25, y: 0 },
      ],
      segments: [{ kind: 'chirp', amplitude: 10, freqStart: 0, freqEnd: 12 }],
      clampOutside: true,
    };
    const timeMock = createReactiveMockStore({
      initialExcitation: {
        domain: 'time_t',
        span: 25,
        road: { dispatchMode: 'all', corners: [chirpCurve, chirpCurve, chirpCurve, chirpCurve] },
        grip: null,
        aero: null,
        driver: null,
      },
    });
    const timeTree = dom.renderWithStore(timeMock.store, () => FanCurveEditor({ dimension: 'road' }));
    const timeSpanSlider = sliderIn(timeTree, 'scrubberProgramSpan');
    expect(timeSpanSlider.props['aria-valuemax']).toBe(EXCITATION_ENVELOPE_LIMITS.maxTimeSpanS);
    const freqStartSlider = sliderIn(timeTree, 'scrubberSegFreqStart');
    expect(freqStartSlider.props['aria-valuemin']).toBe(EXCITATION_ENVELOPE_LIMITS.minFreq);
    expect(freqStartSlider.props['aria-valuemax']).toBe(EXCITATION_ENVELOPE_LIMITS.maxFreq);
  });

  it('preserves span when clicking the active domain and proportionally rescales keyframes on domain switch', () => {
    const baseDist: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 20,
      road: {
        dispatchMode: 'all',
        corners: [
          {
            keyframes: [
              { x: 0, y: 0 },
              { x: 5, y: 0 },
              { x: 10, y: 0 },
              { x: 20, y: 0 },
            ],
            segments: [{ kind: 'linear' }, { kind: 'bump', amplitude: 20 }, { kind: 'linear' }],
            clampOutside: true,
          },
          null,
          null,
          null,
        ],
      },
      grip: null,
      aero: null,
      driver: {
        steerDeg: null,
        throttle: {
          keyframes: [
            { x: 0, y: 0 },
            { x: 10, y: 0.8 },
            { x: 20, y: 0 },
          ],
          segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
          clampOutside: true,
        },
        brake: null,
      },
    };

    const sameDomain = switchExcitationDomain(baseDist, 'distance_x', 180);
    expect(sameDomain.span).toBe(20);
    expect(sameDomain.road?.corners[0]?.keyframes.map((k) => k.x)).toEqual([0, 5, 10, 20]);

    const baseTime: ExcitationFunctionsV1 = { ...baseDist, domain: 'time_t', span: 25 };
    const sameTime = switchExcitationDomain(baseTime, 'time_t', 180);
    expect(sameTime.span).toBe(25);

    const toTime = switchExcitationDomain(
      {
        ...baseDist,
        span: 80,
        road: {
          dispatchMode: 'all',
          corners: [
            {
              keyframes: [
                { x: 0, y: 0 },
                { x: 10, y: 0 },
                { x: 16, y: 0 },
                { x: 80, y: 0 },
              ],
              segments: [{ kind: 'linear' }, { kind: 'bump', amplitude: 38 }, { kind: 'linear' }],
              clampOutside: true,
            },
            null,
            null,
            null,
          ],
        },
      },
      'time_t',
      180,
    );
    expect(toTime.domain).toBe('time_t');
    expect(toTime.span).toBeCloseTo(1.6, 6);
    expect(toTime.road?.corners[0]?.keyframes.map((k) => k.x)).toEqual([0, 0.2, 0.32, 1.6]);

    const backToDist = switchExcitationDomain(toTime, 'distance_x', 180);
    expect(backToDist.domain).toBe('distance_x');
    expect(backToDist.span).toBeCloseTo(80, 6);
    expect(backToDist.road?.corners[0]?.keyframes.map((k) => k.x)).toEqual([0, 10, 16, 80]);
  });

  it('shows modal hammer shortcut ONLY on road tab at v0=0 and rewrites only 4-wheel road curves while preserving other dimensions', () => {
    const dom = createDomRuntime();
    dom.install();

    const dims: ExcitationDimensionId[] = ['road', 'grip', 'aero', 'driver'];
    for (const dim of dims) {
      const mock = createReactiveMockStore({
        initialExcitation: {
          domain: 'time_t',
          span: 2.5,
          road: null,
          grip: null,
          aero: null,
          driver: null,
        },
        speedKph: 0,
      });
      const tree = dom.renderWithStore(mock.store, () => FanCurveEditor({ dimension: dim }));
      const hammerRows = dom.findAll(tree, (n) => n.props.id === 'roadModalHammerRow');
      if (dim === 'road') {
        expect(hammerRows).toHaveLength(1);
      } else {
        expect(hammerRows).toHaveLength(0);
      }
    }

    const existingThrottle: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1.2, y: 0.75 },
        { x: 2.5, y: 0 },
      ],
      segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      clampOutside: true,
    };
    const existingAeroCop: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1.0, y: -5.5 },
        { x: 2.5, y: 0 },
      ],
      segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      clampOutside: true,
    };
    const mixed: ExcitationFunctionsV1 = {
      domain: 'time_t',
      span: 2.5,
      road: null,
      grip: null,
      aero: { clScale: null, copDeltaPct: existingAeroCop },
      driver: { steerDeg: null, throttle: existingThrottle, brake: null },
    };

    const afterRoll = applyRoadOnlyModalHammerPulse(mixed, 'roll', 20);
    expect(afterRoll.domain).toBe('time_t');
    expect(afterRoll.span).toBe(2.5);
    expect(afterRoll.road?.dispatchMode).toBe('antiPhase');
    expect(afterRoll.road?.corners[0]?.segments[0]?.amplitude).toBe(20);
    expect(afterRoll.road?.corners[1]?.segments[0]?.amplitude).toBe(-20);
    expect(afterRoll.driver?.throttle).toEqual(existingThrottle);
    expect(afterRoll.aero?.copDeltaPct).toEqual(existingAeroCop);

    const standaloneHeave = applyRoadOnlyModalHammerPulse(null, 'heave', 20);
    expect(standaloneHeave.domain).toBe('time_t');
    expect(standaloneHeave.span).toBe(0.6);
    expect(standaloneHeave.road?.dispatchMode).toBe('all');
    expect(standaloneHeave.road?.corners.every((c) => c?.segments[0]?.amplitude === 20)).toBe(true);
    expect(standaloneHeave.driver).toBeNull();
  });
});
