import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot, createSignal, type JSX } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_GRAPHICS_SETTINGS,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  createDefaultCameraPoseSnapshot,
  createFeasibleReport,
  type ConstraintViolationV1,
  type EpisodeSourceKind,
  type EpisodeTerminationKind,
  type FeasibilityReportV1,
  type SubsystemId,
} from '@fs01/protocol';
import {
  SKETCH_PLATE_REGISTRY,
  WorkstationContext,
  createWorkstationSourceModeMachine,
  type WorkstationStore,
  type WorkstationWorkspaceMode,
} from '../src/domain/workstation';
import App from '../src/App';
import { GraphicsSettingsModal } from '../src/ui/components/GraphicsSettingsModal';
import { RigStagePane } from '../src/ui/components/RigStagePane';
import { RightOscilloscopeColumn } from '../src/ui/components/RightOscilloscopeColumn';
import { SelfTestModal } from '../src/ui/components/SelfTestModal';
import { TimelineTransportBar } from '../src/ui/components/TimelineTransportBar';
import { TopInstrumentBar } from '../src/ui/components/TopInstrumentBar';
import {
  clearHighlightedParamPath,
  resolveParameterNavigationTarget,
} from '../src/ui/components/param-metadata';
import * as viewportLabels from '../src/ui/components/viewport-labels';
import { createFocusTrapController } from '../src/ui/hooks/useFocusTrap';

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = resolve(HERE, '../src/ui/styles');

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  contains: (target: unknown) => boolean;
}

const pendingDisposers: Array<() => void> = [];

function createDomRuntime() {
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const docListeners = new Map<string, Set<(e: unknown) => void>>();

  const createNode = (
    tag: string,
    props: Record<string, unknown>,
    children: Array<TestDomChild>,
  ): TestDomNode => {
    const node: TestDomNode = {
      tag,
      props,
      children,
      contains(target: unknown) {
        return target === node;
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
    vi.stubGlobal('HTMLElement', class {});
    vi.stubGlobal('document', {
      activeElement: null,
      body: { tagName: 'BODY' },
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e: unknown) => void) {
        docListeners.get(type)?.delete(fn);
      },
      getElementById() {
        return null;
      },
    });
    vi.stubGlobal('window', {
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e: unknown) => void) {
        winListeners.get(type)?.delete(fn);
      },
      innerWidth: 1280,
      innerHeight: 800,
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

  const renderWithStore = (store: WorkstationStore, renderFn: () => unknown): unknown => {
    let result: unknown;
    let disposeFn: (() => void) | null = null;
    createRoot((dispose) => {
      disposeFn = dispose;
      result = WorkstationContext.Provider({
        value: store,
        children: (() => renderFn()) as unknown as JSX.Element,
      });
    });
    if (disposeFn) pendingDisposers.push(disposeFn);
    return result;
  };

  const findAll = (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode[] => {
    const out: TestDomNode[] = [];
    const visit = (item: unknown) => {
      if (!item) return;
      if (typeof item === 'function') {
        visit((item as () => unknown)());
        return;
      }
      if (Array.isArray(item)) {
        for (const child of item) visit(child);
        return;
      }
      if (typeof item === 'object' && 'tag' in (item as Record<string, unknown>)) {
        const node = item as TestDomNode;
        if (pred(node)) out.push(node);
        for (const child of node.children ?? []) visit(child);
      }
    };
    visit(root);
    return out;
  };

  const findOne = (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode => {
    const matches = findAll(root, pred);
    if (matches.length === 0) throw new Error('Expected matching DOM node');
    return matches[0]!;
  };

  const collectText = (root: unknown): string => {
    const parts: string[] = [];
    const visit = (item: unknown) => {
      if (item === null || item === undefined || item === false || item === true) return;
      if (typeof item === 'string' || typeof item === 'number') {
        parts.push(String(item));
        return;
      }
      if (typeof item === 'function') {
        visit((item as () => unknown)());
        return;
      }
      if (Array.isArray(item)) {
        for (const child of item) visit(child);
        return;
      }
      if (typeof item === 'object' && 'tag' in (item as Record<string, unknown>)) {
        const node = item as TestDomNode;
        for (const child of node.children ?? []) visit(child);
      }
    };
    visit(root);
    return parts.join('');
  };

  const emitWindowEvent = (type: string, event: unknown) => {
    for (const fn of [...(winListeners.get(type) ?? [])]) {
      fn(event);
    }
  };

  const emitDocumentEvent = (type: string, event: unknown) => {
    for (const fn of [...(docListeners.get(type) ?? [])]) {
      fn(event);
    }
  };

  return {
    install,
    renderWithStore,
    findAll,
    findOne,
    collectText,
    emitWindowEvent,
    emitDocumentEvent,
  };
}

interface MockStoreOptions {
  readonly workspaceMode?: WorkstationWorkspaceMode;
  readonly sourceKind?: EpisodeSourceKind;
  readonly suspended?: boolean;
  readonly terminationKind?: EpisodeTerminationKind;
  readonly settlingTimeS?: number | null;
  readonly violations?: readonly ConstraintViolationV1[];
  readonly graphicsPanelOpen?: boolean;
  readonly selfTestOpen?: boolean;
  readonly selfTestLoading?: boolean;
  readonly vehicleSummaryOpen?: boolean;
  readonly layersPopoverOpen?: boolean;
}

function createMockStore(opts: MockStoreOptions = {}) {
  const [wsMode, setWsMode] = createSignal<WorkstationWorkspaceMode>(opts.workspaceMode ?? 'rig');
  const [leftBenchMode, setLeftBenchMode] = createSignal<'setup' | 'excitation'>('setup');
  const [sourceKind] = createSignal<EpisodeSourceKind>(opts.sourceKind ?? 'live-experiment');
  const [suspended] = createSignal<boolean>(opts.suspended ?? false);
  const [graphicsPanelOpen, setGraphicsPanelOpen] = createSignal<boolean>(opts.graphicsPanelOpen ?? false);
  const [selfTestOpen, setSelfTestOpen] = createSignal<boolean>(opts.selfTestOpen ?? false);
  const [selfTestLoading, setSelfTestLoading] = createSignal<boolean>(opts.selfTestLoading ?? false);
  const [vehicleSummaryOpen, setVehicleSummaryOpen] = createSignal<boolean>(opts.vehicleSummaryOpen ?? false);
  const [layersPopoverOpen, setLayersPopoverOpen] = createSignal<boolean>(opts.layersPopoverOpen ?? false);
  const [loop, setLoop] = createSignal<boolean>(false);
  const [overlaysState, setOverlaysState] = createSignal(DEFAULT_SCENE_OVERLAYS);

  const violations = opts.violations ?? [];
  const feasibilityReport: FeasibilityReportV1 = violations.length > 0
    ? { feasible: false, violations: [...violations], slices: [] }
    : createFeasibleReport();

  const termKind: EpisodeTerminationKind = opts.terminationKind ?? 'settled';
  const settleS = opts.settlingTimeS !== undefined ? opts.settlingTimeS : 0.85;
  const track = {
    id: 'active',
    label: '当前实验',
    mode: 'dynamic_episode' as const,
    terminationKind: termKind,
    sampleCount: 251,
    totalDurationS: 2.5,
    activeExcitationDurationS: 1.5,
    settlingTimeS: settleS,
    truncatedDistanceM: null,
  };

  const spies = {
    togglePlay: vi.fn(),
    resetToStart: vi.fn(),
    step: vi.fn(),
    setLoop: vi.fn((v: boolean) => setLoop(v)),
    toggleOverlay: vi.fn((key: keyof typeof DEFAULT_SCENE_OVERLAYS = 'opaqueBody') => {
      const next = { ...overlaysState(), [key]: !overlaysState()[key] };
      setOverlaysState(next);
      return next;
    }),
    driveToAnchor: vi.fn(),
    showToast: vi.fn(),
    runSelfTests: vi.fn(async () => null),
    setGraphicsPreset: vi.fn(),
    updateGraphicsSettings: vi.fn(),
    setWorkspaceMode: vi.fn((mode: WorkstationWorkspaceMode) => setWsMode(mode)),
    setVehicleSummaryOpen: vi.fn((v: boolean) => setVehicleSummaryOpen(v)),
    setLayersPopoverOpen: vi.fn((v: boolean) => setLayersPopoverOpen(v)),
  };

  let sourceModeMachine!: ReturnType<typeof createWorkstationSourceModeMachine>;
  createRoot((dispose) => {
    pendingDisposers.push(dispose);
    sourceModeMachine = createWorkstationSourceModeMachine({
      surface: wsMode,
      sourceKind,
      suspended,
      compareTrackCount: () => 1,
      rigPresenting: () => true,
    });
  });

  const store = {
    workspaceMode: wsMode,
    leftBenchMode,
    sourceMode: sourceModeMachine.sourceMode,
    permissions: sourceModeMachine.permissions,
    selfTestOpen,
    selfTestLoading,
    selfTestReport: () => null,
    selfTestError: () => null,
    toastMessage: () => null,
    bootError: () => null,
    shellReady: () => true,
    capabilities: () => ({ nativeFileDialog: false, nativeSweep: false, nativeParquetExport: false }),
    setWorkspaceMode: spies.setWorkspaceMode,
    setLeftBenchMode,
    setSelfTestOpen,
    showToast: spies.showToast,
    runSelfTests: spies.runSelfTests,
    exportPoster: vi.fn(async () => null),
    physics: {
      status: () => (suspended() ? 'infeasible' : 'ready'),
      mode: () => 'dynamic_episode',
      sourceKind,
      importedFileName: () => (sourceKind() === 'imported-file' ? 'sample-run.fs01replay' : null),
      progress: () => 1,
      solvedSampleCount: () => 251,
      totalSampleCount: () => 251,
      suspended,
      failureReason: () => null,
      feasibilityReport: () => feasibilityReport,
      getSliceForPath: () => null,
      boundary: () => ({ ...DEFAULT_BOUNDARY_CONDITION_V1 }),
      episodeEpoch: () => 1,
      staticFeatures: () => null,
      tracks: () => [track],
      alignedSetupPresetId: () => 'baseline',
      alignedExcitationPresetId: () => null,
      cloneImportedToEditable: vi.fn(),
      exitImportedFile: vi.fn(),
    },
    playback: {
      mode: () => 'paused',
      cursorTimeS: () => 0.4,
      cursorSampleIndex: () => 40,
      durationS: () => 2.5,
      activeExcitationDurationS: () => 1.5,
      focusedTrackDurationS: () => 2.5,
      focusedTrackActiveDurationS: () => 1.5,
      isCursorPastFocusedTrackEnd: () => false,
      rate: () => 1,
      loop,
      suspended,
      focusTrackId: () => 'active',
      isStartAligned: () => false,
      isFlagAligned: () => false,
      play: vi.fn(),
      pause: vi.fn(),
      togglePlay: spies.togglePlay,
      resetToStart: spies.resetToStart,
      step: spies.step,
      seekTime: vi.fn(),
      seekAndPause: vi.fn(),
      setRate: vi.fn(),
      setLoop: spies.setLoop,
      setFocusTrack: vi.fn(),
    },
    camera: {
      projection: () => 'perspective',
      anchorStates: () => ({ threeQuarter: 'aligned' }),
      poseSnapshot: () => createDefaultCameraPoseSnapshot(),
      driveToAnchor: spies.driveToAnchor,
      setProjection: vi.fn(),
    },
    overlays: {
      overlays: overlaysState,
      toggleOverlay: spies.toggleOverlay,
    },
    viewport: {
      mounted: () => false,
      presentationState: () => 'presenting',
      presentationCause: () => null,
      presentationUnveiling: () => false,
      presenting: () => true,
      retryPresentation: vi.fn(),
      activeBackend: () => 'webgl2',
      graphicsPanelOpen,
      vehicleSummaryOpen,
      layersPopoverOpen,
      hoveredSubsystem: () => null,
      graphics: () => ({ ...DEFAULT_GRAPHICS_SETTINGS }),
      graphicsTelemetry: () => ({
        adapterName: 'Test GPU',
        fps: 60,
        cpuFrameMs: 2.0,
        maxTextureDimension2D: 8192,
        effectiveRenderWidth: 1280,
        effectiveRenderHeight: 720,
      }),
      displayPreferences: () => ({ units: 'metric' as const }),
      mountViewport: vi.fn(async () => {}),
      unmountViewport: vi.fn(),
      setGraphicsPanelOpen,
      toggleGraphicsPanel: vi.fn(() => setGraphicsPanelOpen((v) => !v)),
      setVehicleSummaryOpen: spies.setVehicleSummaryOpen,
      toggleVehicleSummary: vi.fn(() => setVehicleSummaryOpen((v) => !v)),
      setLayersPopoverOpen: spies.setLayersPopoverOpen,
      toggleLayersPopover: vi.fn(() => setLayersPopoverOpen((v) => !v)),
      refreshTelemetry: vi.fn(),
      setGraphicsPreset: spies.setGraphicsPreset,
      updateGraphicsSettings: spies.updateGraphicsSettings,
      resetGraphicsDefaults: vi.fn(),
      hoverAt: vi.fn(),
      pickAt: vi.fn(),
      clearHover: vi.fn(),
    },
    setupTabs: {
      vehicle: () => ({ ...DEFAULT_VEHICLE_SPEC_V1 }),
      setup: () => ({ ...DEFAULT_SETUP_V1 }),
      baselineVehicle: () => ({ ...DEFAULT_VEHICLE_SPEC_V1 }),
      baselineSetup: () => ({ ...DEFAULT_SETUP_V1 }),
      openTabs: () => ['frontTorsion' as SubsystemId],
      activeTab: () => 'frontTorsion' as SubsystemId,
      presets: () => [{ id: 'baseline', name: '原厂均衡', vehicle: DEFAULT_VEHICLE_SPEC_V1, setup: DEFAULT_SETUP_V1, builtin: true }],
      alignedPresetId: () => 'baseline',
      modifiedSubsystems: () => [],
      feasibilitySlices: () => ({}),
      getFeasibilitySlice: () => null,
      getSketchPlate: (id: SubsystemId) => SKETCH_PLATE_REGISTRY[id],
      getSketchState: () => ({ mode: 'placeholder' as const, reason: null }),
      sketchPlaying: () => false,
      setSketchPlaying: vi.fn(),
      vehicleSummary: () => ({
        totalMassKg: 798,
        frequenciesHz: { heave: 3.1, pitch: 3.4, roll: 4.2 },
        staticRideHeightMm: { front: 32, rear: 46 },
        bumpStopGapMm: { front: 18, rear: 22 },
        frontWeightPct: 46.2,
        frontRollStiffnessPct: 54.0,
        aeroBalancePct: 45.0,
        modifiedSubsystems: [],
      }),
      openTab: vi.fn(),
      activateTab: vi.fn(),
      closeTab: vi.fn(),
      applyPreset: vi.fn(),
      patchVehicle: vi.fn(),
      patchSetup: vi.fn(),
      resetSubsystem: vi.fn(),
      saveCurrentAsPreset: vi.fn(),
    },
    excitationTabs: {
      boundary: () => ({ ...DEFAULT_BOUNDARY_CONDITION_V1 }),
      excitation: () => null,
      openTabs: () => [],
      activeTab: () => null,
      preview: () => null,
      presets: () => [],
      alignedPresetId: () => null,
      isExcitationActive: () => false,
      updateBoundary: vi.fn(),
      setDomain: vi.fn(),
      setSpan: vi.fn(),
      openDimension: vi.fn(),
      activateDimension: vi.fn(),
      closeDimension: vi.fn(),
      clearExcitation: vi.fn(),
      applyPreset: vi.fn(),
      saveCurrentAsPreset: vi.fn(),
    },
    oscilloscopeStack: {
      lanes: () => [{ id: 'lane-1', channelGroup: 'loads' }],
      laneSnapshots: () => [],
      comparePresetIds: () => [],
      compareResults: () => [],
      baselineA: () => null,
      deltaMode: () => ({ enabled: false }),
      caliperRange: () => null,
      caliperStatsByLane: () => ({}),
      sharedViewport: () => ({ viewStartSec: 0, viewWindowSec: 2.5 }),
      alignToTrigger: () => false,
      keypoints: () => [],
      departureDiagnosis: () => ({ kind: 'none', reason: '', triggerTimeS: null, wheel: null }),
      bottomWidgetMode: () => 'frictionCircles',
      frictionState: () => null,
      ggSnapshot: () => null,
      suspended,
      busyIo: () => false,
      mountLaneCanvas: vi.fn(() => () => {}),
      mountFrictionCanvas: vi.fn(() => () => {}),
      mountGgCanvas: vi.fn(() => () => {}),
      addLane: vi.fn(),
      removeLane: vi.fn(),
      setLaneChannelGroup: vi.fn(),
      toggleComparePreset: vi.fn(),
      clearPresetCompare: vi.fn(),
      setDeltaMode: vi.fn(),
      setCaliperRange: vi.fn(),
      clearCaliper: vi.fn(),
      setAlignToTrigger: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      resetView: vi.fn(),
      setBottomWidgetMode: vi.fn(),
      jumpToFlag: vi.fn(),
      exportReplayFile: vi.fn(),
      importReplayFile: vi.fn(),
      openNativeReplayFile: vi.fn(),
    },
    sweep: {
      hasNativeSweep: false,
      hasNativeParquetExport: false,
      hasResult: () => false,
      axesCatalog: [
        { path: 'setup.torsionRateF', label: '前扭杆刚度', unit: 'N·m/deg', min: 500, max: 3600, step: 10 },
        { path: 'setup.torsionRateR', label: '后扭杆刚度', unit: 'N·m/deg', min: 500, max: 3600, step: 10 },
      ],
      maneuverPresets: [
        { id: 'step_steer', label: '阶跃转向', requiresForwardSpeed: true },
      ],
      gridPresets: [
        { id: '16x16', label: '16×16', nx: 16, ny: 16 },
      ],
      metricCatalog: {
        cplvN: { id: 'cplvN', label: 'CPLV', unit: 'N', decimals: 1 },
      },
      metricIds: ['cplvN'],
      colormap: () => 'viridis',
      setColormap: vi.fn(),
      exportingParquet: () => false,
      viewport: () => ({ xMin: 500, xMax: 3600, yMin: 500, yMax: 3600 }),
      xAxisPath: () => 'setup.torsionRateF',
      yAxisPath: () => 'setup.torsionRateR',
      xMin: () => 500,
      xMax: () => 3600,
      yMin: () => 500,
      yMax: () => 3600,
      maneuverId: () => 'step_steer',
      gridPresetId: () => '16x16',
      metricId: () => 'cplvN',
      status: () => 'idle',
      progress: () => 0,
      completedCells: () => 0,
      totalCells: () => 0,
      elapsedMs: () => 0,
      errorMessage: () => null,
      applyingCell: () => false,
      stale: () => false,
      lastCompleted: () => null,
      completedMeta: () => null,
      getCompletedRequest: () => null,
      getCellInfo: () => null,
      selectedCell: () => null,
      hoverCell: () => null,
      setXAxis: vi.fn(),
      setYAxis: vi.fn(),
      setXRange: vi.fn(),
      setYRange: vi.fn(),
      setManeuver: vi.fn(),
      setGridSize: vi.fn(),
      setMetric: vi.fn(),
      startSweep: vi.fn(async () => {}),
      cancelSweep: vi.fn(async () => {}),
      applyCell: vi.fn(async () => false),
      mountCanvas: () => () => {},
      exportParquet: vi.fn(),
    },
  } as unknown as WorkstationStore;

  return {
    store,
    spies,
    setWsMode,
    setSelfTestLoading,
    setVehicleSummaryOpen,
    setLayersPopoverOpen,
  };
}

describe('Stage 3 WP-3.3 UI, layout, reduced-motion, focus-trap, and a11y remediation (WB-P2-17..23)', () => {
  afterEach(() => {
    while (pendingDisposers.length > 0) {
      pendingDisposers.pop()?.();
    }
    clearHighlightedParamPath();
    vi.unstubAllGlobals();
  });

  it('WB-P2-17 & Section 7: declares prefers-reduced-motion rules and removes dead CSS selectors & viewport-labels dead code', () => {
    const wsCss = readFileSync(resolve(STYLES_DIR, 'workstation.css'), 'utf8');
    const ctrlCss = readFileSync(resolve(STYLES_DIR, 'controls.css'), 'utf8');

    expect(wsCss).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
    expect(ctrlCss).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
    expect(wsCss).toContain('.cam-btn.cam-state-transitioning');
    expect(wsCss).toContain('.sketch-motion-flow');

    expect(wsCss).not.toContain('--violet:');
    expect(wsCss).not.toContain('--plate-grid:');
    expect(wsCss).not.toMatch(/\.btn-group\s*\{/);
    expect(wsCss).not.toMatch(/\.t-btn\b/);
    expect(wsCss).not.toMatch(/\.lane-overlay-svg\b/);
    expect(wsCss).not.toMatch(/\.osc-flag-group\b/);

    expect('pickNearestLabelAnchor' in viewportLabels).toBe(false);
    expect('pickNearestLabelSignal' in viewportLabels).toBe(false);
    expect('DEFAULT_LABEL_HOVER_RADIUS_PX' in viewportLabels).toBe(false);
  });

  it('WB-P2-18: filters event.repeat on global toggle/mode shortcuts and collapses hidden rig popovers on sweep entry', () => {
    const dom = createDomRuntime();
    dom.install();
    const { store, spies, setWsMode } = createMockStore({
      workspaceMode: 'rig',
      vehicleSummaryOpen: true,
      layersPopoverOpen: true,
    });

    const appTree = dom.renderWithStore(store, () => App({ store }));

    const macroBtn = dom.findOne(appTree, (n) => n.props.id === 'btnMacroCamMenu');
    (macroBtn.props.onClick as () => void)();
    const addTabBtn = dom.findOne(appTree, (n) => n.props.id === 'btnAddTab');
    (addTabBtn.props.onClick as () => void)();

    for (const ev of [
      { key: ' ', code: 'Space' },
      { key: 'c' },
      { key: 'g' },
      { key: 'l' },
      { key: 'x' },
      { key: 'r' },
      { key: '1' },
      { key: 'Escape' },
    ]) {
      const preventDefault = vi.fn();
      dom.emitWindowEvent('keydown', {
        ...ev,
        repeat: true,
        defaultPrevented: false,
        target: null,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault,
      });
    }

    expect(spies.togglePlay).not.toHaveBeenCalled();
    expect(spies.setWorkspaceMode).not.toHaveBeenCalled();
    expect(spies.setLoop).not.toHaveBeenCalled();
    expect(spies.toggleOverlay).not.toHaveBeenCalled();
    expect(spies.driveToAnchor).not.toHaveBeenCalled();

    dom.emitWindowEvent('keydown', {
      key: ' ',
      code: 'Space',
      repeat: false,
      defaultPrevented: false,
      target: null,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
    });
    expect(spies.togglePlay).toHaveBeenCalledTimes(1);

    dom.emitWindowEvent('keydown', {
      key: ']',
      repeat: true,
      defaultPrevented: false,
      target: null,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
    });
    expect(spies.step).toHaveBeenCalledWith(1);

    setWsMode('sweep');
    expect(spies.setVehicleSummaryOpen).toHaveBeenCalledWith(false);
    expect(spies.setLayersPopoverOpen).toHaveBeenCalledWith(false);
    expect(store.viewport.vehicleSummaryOpen()).toBe(false);
    expect(store.viewport.layersPopoverOpen()).toBe(false);

    const docEscPrevent = vi.fn();
    const docEscStop = vi.fn();
    const escEvent = {
      key: 'Escape',
      repeat: false,
      defaultPrevented: false,
      target: null,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault() {
        this.defaultPrevented = true;
        docEscPrevent();
      },
      stopPropagation: docEscStop,
    };
    dom.emitDocumentEvent('keydown', escEvent);
    expect(docEscPrevent).not.toHaveBeenCalled();
    expect(docEscStop).not.toHaveBeenCalled();
    dom.emitWindowEvent('keydown', escEvent);
    expect(docEscPrevent).toHaveBeenCalledTimes(1);
    expect(store.workspaceMode()).toBe('rig');
  });

  it('WB-P2-19: renders termination badge in imported-readonly mode, prevents 1280x800 clipping, and lifts marker pointer-events: none', () => {
    const dom = createDomRuntime();
    dom.install();
    const { store } = createMockStore({
      sourceKind: 'imported-file',
      terminationKind: 'departed_cutoff',
      settlingTimeS: null,
    });

    const tree = dom.renderWithStore(store, () => TimelineTransportBar());
    const statusBadge = dom.findOne(tree, (n) => n.props.id === 'transportStatusBadge');
    expect(statusBadge.props['data-badge-kind']).toBe('imported');
    expect(dom.collectText(statusBadge)).toContain('文件回放 (只读)');

    const termBadge = dom.findOne(tree, (n) => n.props.id === 'transportTerminationBadge');
    expect(termBadge.props['data-termination-kind']).toBe('departed_cutoff');
    expect(dom.collectText(termBadge)).toContain('失控终止');

    const wsCss = readFileSync(resolve(STYLES_DIR, 'workstation.css'), 'utf8');
    expect(wsCss).toMatch(/\.ttb-row-controls\s*\{[^}]*flex-wrap\s*:\s*wrap/);
    expect(wsCss).toMatch(/\.ttb-settle-marker\s*\{[^}]*pointer-events\s*:\s*auto/);
    expect(wsCss).toMatch(/\.ttb-active-divider\s*\{[^}]*pointer-events\s*:\s*auto/);
    expect(wsCss).toMatch(/\.ttb-focus-end-marker\s*\{[^}]*pointer-events\s*:\s*auto/);
    expect(wsCss).toMatch(/\.ttb-tick\s*\{[^}]*pointer-events\s*:\s*auto/);
  });

  it('WB-P2-20: eliminates 761-785px 3D bottom HUD collision and oscilloscope compare-strip squeeze in CSS', () => {
    const wsCss = readFileSync(resolve(STYLES_DIR, 'workstation.css'), 'utf8');
    expect(wsCss).toMatch(/@container\s*\(\s*max-width\s*:\s*820px\s*\)\s*\{[^}]*\.rig-bl-subtitle/);
    expect(wsCss).toMatch(/\.osc-column\s*\{[^}]*container-type\s*:\s*inline-size/);
    expect(wsCss).toMatch(/\.osc-comp-bar\s*\{[^}]*flex-wrap\s*:\s*wrap/);
    expect(wsCss).toMatch(/\.preset-checks\s*\{[^}]*flex-wrap\s*:\s*wrap/);
    expect(wsCss).toMatch(/\.preset-checks\s*\{[^}]*flex\s*:\s*1\s+1\s+200px/);
  });

  it('WB-P2-21: wires GraphicsSettingsModal ARIA attrs, slider :focus-visible, #btnSelfTest lock, Chinese spragging unit, and suspended attr cleanup', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: gfxStore } = createMockStore({ graphicsPanelOpen: true });
    const gfxTree = dom.renderWithStore(gfxStore, () => GraphicsSettingsModal());
    const scaleRange = dom.findOne(gfxTree, (n) => n.props.id === 'gfxScaleRange');
    const bloomRange = dom.findOne(gfxTree, (n) => n.props.id === 'gfxBloomRange');
    expect(typeof scaleRange.props['aria-label']).toBe('string');
    expect(typeof bloomRange.props['aria-label']).toBe('string');
    const pressedButtons = dom.findAll(
      gfxTree,
      (n) =>
        n.tag === 'button'
        && (n.props['data-gfx-preset'] !== undefined
          || n.props['data-gfx-aa'] !== undefined
          || n.props['data-gfx-geo'] !== undefined
          || n.props['data-gfx-shadow'] !== undefined
          || n.props['data-gfx-gtao'] !== undefined
          || n.props['data-gfx-fps'] !== undefined),
    );
    expect(pressedButtons.length).toBeGreaterThanOrEqual(20);
    for (const btn of pressedButtons) {
      expect(typeof btn.props['aria-pressed']).toBe('boolean');
    }

    const wsCss = readFileSync(resolve(STYLES_DIR, 'workstation.css'), 'utf8');
    const ctrlCss = readFileSync(resolve(STYLES_DIR, 'controls.css'), 'utf8');
    expect(wsCss).toContain('.ttb-scrubber:focus-visible');
    expect(wsCss).toContain('[role="slider"]:focus-visible');
    expect(ctrlCss).toContain('.scrubber-track-channel:focus-visible');

    const { store: busyStore, spies: busySpies } = createMockStore({
      selfTestLoading: true,
      selfTestOpen: true,
    });
    const topTree = dom.renderWithStore(busyStore, () => TopInstrumentBar());
    const btnSelfTest = dom.findOne(topTree, (n) => n.props.id === 'btnSelfTest');
    expect(btnSelfTest.props.disabled).toBe(true);
    expect(btnSelfTest.props['aria-busy']).toBe('true');
    expect(dom.collectText(btnSelfTest)).toContain('自检运行中');
    (btnSelfTest.props.onClick as () => void)();
    expect(busySpies.runSelfTests).not.toHaveBeenCalled();

    const modalTree = dom.renderWithStore(busyStore, () => SelfTestModal());
    const rerunBtn = dom.findOne(modalTree, (n) => n.props.id === 'btnRerunSelfTests');
    expect(rerunBtn.props.disabled).toBe(true);
    expect(rerunBtn.props['aria-busy']).toBe('true');
    (rerunBtn.props.onClick as () => void)();
    expect(busySpies.runSelfTests).not.toHaveBeenCalled();

    const { store: suspStore } = createMockStore({
      suspended: true,
      terminationKind: 'departed_cutoff',
      violations: [
        {
          id: 'vehicle.frontSuspension.friction_spragging',
          margin: 0.14,
          unit: 'ratio',
          message: '前悬叉臂倾角与附着系数逼近摩擦自锁极限',
          involvedPaths: ['setup.tireCompound', 'boundary.surfaceGrip'],
        },
      ],
    });
    const rigTree = dom.renderWithStore(suspStore, () => RigStagePane());
    const rigOverlay = dom.findOne(rigTree, (n) => n.props.id === 'rigSuspendedOverlay');
    const rigOverlayText = dom.collectText(rigOverlay);
    expect(rigOverlayText).toContain('无量纲裕度');
    expect(rigOverlayText).not.toContain('ratio');

    const oscTree = dom.renderWithStore(suspStore, () => RightOscilloscopeColumn());
    const oscOverlay = dom.findOne(oscTree, (n) => n.props.id === 'oscSuspendedOverlay');
    const oscOverlayText = dom.collectText(oscOverlay);
    expect(oscOverlayText).toContain('无量纲裕度');
    expect(oscOverlayText).not.toContain('ratio');

    const oscTerm = dom.findOne(oscTree, (n) => n.props.id === 'oscTerminationStatus');
    expect(oscTerm.props['data-termination-kind']).toBeUndefined();
    expect(String(oscTerm.props.title)).not.toContain('T_exc=');

    const ttbTree = dom.renderWithStore(suspStore, () => TimelineTransportBar());
    expect(dom.findAll(ttbTree, (n) => n.props.id === 'transportTerminationBadge')).toHaveLength(0);
    expect(dom.findAll(ttbTree, (n) => n.props.class === 'ttb-settle-marker')).toHaveLength(0);
  });

  it('WB-P2-22: traps Tab and Shift+Tab via document keydown even after clicking non-focusable text inside modal', () => {
    const docListeners = new Map<string, Set<(e: KeyboardEvent) => void>>();
    const bodyEl = { id: 'body', offsetParent: {}, isConnected: true, focus: vi.fn(), hasAttribute: () => false };
    let activeEl: unknown = bodyEl;

    const makeEl = (id: string) => {
      const el = {
        id,
        offsetParent: {},
        isConnected: true,
        focusCount: 0,
        focus() {
          el.focusCount += 1;
          activeEl = el;
        },
        hasAttribute: () => false,
      };
      return el;
    };

    const firstBtn = makeEl('firstBtn');
    const lastBtn = makeEl('lastBtn');
    const container = {
      id: 'modalCard',
      offsetParent: {},
      isConnected: true,
      focus: vi.fn(),
      hasAttribute: () => false,
      querySelectorAll: () => [firstBtn, lastBtn],
      contains: (target: unknown) => target === container || target === firstBtn || target === lastBtn,
    } as unknown as HTMLElement;

    vi.stubGlobal('document', {
      get activeElement() {
        return activeEl;
      },
      set activeElement(v: unknown) {
        activeEl = v;
      },
      addEventListener(type: string, fn: (e: KeyboardEvent) => void) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e: KeyboardEvent) => void) {
        docListeners.get(type)?.delete(fn);
      },
    });

    const trap = createFocusTrapController({
      getContainer: () => container,
    });
    trap.syncOpen(true);

    activeEl = bodyEl;
    const tabFromBody = {
      key: 'Tab',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent;
    for (const fn of [...(docListeners.get('keydown') ?? [])]) fn(tabFromBody);
    expect(tabFromBody.preventDefault).toHaveBeenCalledTimes(1);
    expect(activeEl).toBe(firstBtn);

    activeEl = container;
    const shiftTabFromCard = {
      key: 'Tab',
      shiftKey: true,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent;
    trap.handleKeyDown(shiftTabFromCard);
    for (const fn of [...(docListeners.get('keydown') ?? [])]) fn(shiftTabFromCard);
    expect(shiftTabFromCard.preventDefault).toHaveBeenCalledTimes(1);
    expect(activeEl).toBe(lastBtn);

    trap.syncOpen(false);
    expect(docListeners.get('keydown')?.size ?? 0).toBe(0);
  });

  it('WB-P2-23: resolves excitation.* navigation targets to excitation bench mode', () => {
    const target = resolveParameterNavigationTarget('excitation.road.corners');
    expect(target.benchMode).toBe('excitation');
    expect(target.editable).toBe(true);
    expect(target.subsystemId).toBeNull();
    expect(target.shortLabel).toBe('路面高程激励');
  });
});
