import { createRoot, createSignal, type JSX } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  FRAME_PAIR_WORD_COUNT,
  SUBSYSTEM_REGISTRY,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createFeasibleReport,
  type ConstraintViolationV1,
  type EpisodeBundleV2,
  type EpisodeSourceKind,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PiecewiseCurveV1,
  type SubsystemId,
} from '@fs01/protocol';
import { encodeEpisodeBundle } from '../../../packages/protocol/src/episode-bundle';
import { createWorkstationStore } from '../src/app/composition/workstation';
import {
  EFFECTIVE_ZERO_SPEED_KPH,
  isEffectivelyZeroSpeedKph,
} from '../src/domain/rules';
import {
  SKETCH_PLATE_REGISTRY,
  WorkstationContext,
  createWorkstationSourceModeMachine,
  type WorkstationStore,
  type WorkstationWorkspaceMode,
} from '../src/domain/workstation';
import App from '../src/App';
import { BottomLeftBench } from '../src/ui/components/BottomLeftBench';
import { FanCurveEditor } from '../src/ui/components/FanCurveEditor';
import { NumericScrubber, extractConflictInfo } from '../src/ui/components/NumericScrubber';
import { RigStagePane } from '../src/ui/components/RigStagePane';
import { RightOscilloscopeColumn } from '../src/ui/components/RightOscilloscopeColumn';
import { TimelineTransportBar } from '../src/ui/components/TimelineTransportBar';
import { TopInstrumentBar } from '../src/ui/components/TopInstrumentBar';
import {
  collectAllViolationJumpTargets,
  resolveConflictJumpPaths,
  resolveViolationJumpTargets,
} from '../src/ui/components/viewport-labels';
import { bindViewportInteractions } from '../src/ui/stores/viewport-input';

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  value: string;
  disabled: boolean;
  inert: boolean;
  hidden: boolean;
  blurCalls: number;
  blur: () => void;
  select: () => void;
  contains: (target: unknown) => boolean;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
}

const pendingDisposers: Array<() => void> = [];

function createDomRuntime() {
  let activeElement: TestDomNode | null = null;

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
      inert: Boolean(props.inert),
      hidden: Boolean(props.hidden),
      blurCalls: 0,
      blur() {
        node.blurCalls += 1;
        if (activeElement === node) activeElement = null;
      },
      select() {},
      contains(target: unknown) {
        return target === node;
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: 540, height: 196 };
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

  const winListeners = new Map<string, Set<(e: unknown) => void>>();

  const install = () => {
    vi.stubGlobal('React', { createElement, Fragment });
    vi.stubGlobal('document', {
      get activeElement() {
        return activeElement;
      },
      set activeElement(v: TestDomNode | null) {
        activeElement = v;
      },
      body: { tagName: 'BODY', blur: vi.fn() },
      addEventListener() {},
      removeEventListener() {},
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
      dispatchEvent(ev: { type?: string }) {
        const set = winListeners.get(ev.type ?? 'keydown');
        if (set) {
          for (const fn of set) fn(ev);
        }
      },
    });
  };

  const findAll = (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode[] => {
    const out: TestDomNode[] = [];
    const visit = (item: unknown) => {
      if (!item || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number') {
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
      const node = item as TestDomNode;
      if (typeof node.tag === 'string') {
        if (pred(node)) out.push(node);
        for (const child of node.children ?? []) visit(child);
      }
    };
    visit(root);
    return out;
  };

  const findOne = (root: unknown, pred: (n: TestDomNode) => boolean): TestDomNode => {
    const matches = findAll(root, pred);
    if (matches.length === 0) {
      throw new Error('Expected at least one matching DOM node');
    }
    return matches[0]!;
  };

  const textOf = (root: unknown): string => {
    if (root === null || root === undefined || typeof root === 'boolean') return '';
    if (typeof root === 'string' || typeof root === 'number') return String(root);
    if (typeof root === 'function') return textOf((root as () => unknown)());
    if (Array.isArray(root)) return root.map(textOf).join('');
    const node = root as TestDomNode;
    return (node.children ?? []).map(textOf).join('');
  };

  const renderWithStore = (store: WorkstationStore, renderFn: () => JSX.Element): unknown => {
    let result: unknown = null;
    createRoot((dispose) => {
      pendingDisposers.push(dispose);
      result = WorkstationContext.Provider({
        value: store,
        get children() {
          return renderFn();
        },
      });
    });
    return result;
  };

  return {
    install,
    findAll,
    findOne,
    textOf,
    renderWithStore,
    emitWindowEvent(type: string, event: Record<string, unknown>) {
      const set = winListeners.get(type);
      if (set) {
        for (const fn of set) fn(event);
      }
    },
  };
}

function createMockStore(overrides: {
  workspaceMode?: WorkstationWorkspaceMode;
  leftBenchMode?: 'setup' | 'excitation';
  sourceKind?: EpisodeSourceKind;
  suspended?: boolean;
  comparePresetIds?: readonly string[];
  compareTrackCount?: number;
  staleTrackIds?: readonly string[];
  activeSetupTab?: SubsystemId | null;
  openSetupTabs?: readonly SubsystemId[];
  openExcTabs?: readonly ('road' | 'grip' | 'aero' | 'driver')[];
  activeExcTab?: 'road' | 'grip' | 'aero' | 'driver' | null;
  speedKph?: number;
  boundaryOverrides?: Partial<typeof DEFAULT_BOUNDARY_CONDITION_V1>;
  setupOverrides?: Partial<typeof DEFAULT_SETUP_V1>;
  feasibilityReport?: FeasibilityReportV1;
} = {}) {
  const [wsMode, setWsMode] = createSignal<WorkstationWorkspaceMode>(overrides.workspaceMode ?? 'rig');
  const [leftMode, setLeftMode] = createSignal<'setup' | 'excitation'>(overrides.leftBenchMode ?? 'setup');
  const [sourceKind, setSourceKind] = createSignal<EpisodeSourceKind>(overrides.sourceKind ?? 'live-experiment');
  const [suspended, setSuspended] = createSignal<boolean>(overrides.suspended ?? false);
  const [compareIds, setCompareIds] = createSignal<readonly string[]>(overrides.comparePresetIds ?? []);

  let sourceMachine!: ReturnType<typeof createWorkstationSourceModeMachine>;
  createRoot((dispose) => {
    pendingDisposers.push(dispose);
    sourceMachine = createWorkstationSourceModeMachine({
      sourceKind,
      suspended,
      compareTrackCount: () => overrides.compareTrackCount ?? compareIds().length,
      surface: wsMode,
      rigPresenting: () => true,
    });
  });

  const roadCurve: PiecewiseCurveV1 = {
    keyframes: [
      { x: 0, y: 0 },
      { x: 1, y: 12 },
      { x: 2, y: 0 },
    ],
    segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
    clampOutside: true,
  };

  const boundary = {
    ...DEFAULT_BOUNDARY_CONDITION_V1,
    speedKph: overrides.speedKph ?? 0,
    ...(overrides.boundaryOverrides ?? {}),
  };

  const setup = {
    ...DEFAULT_SETUP_V1,
    ...(overrides.setupOverrides ?? {}),
  };

  const report = overrides.feasibilityReport ?? createFeasibleReport([]);
  const presets = [
    { id: 'baseline', name: '原厂基准', vehicle: DEFAULT_VEHICLE_SPEC_V1, setup: DEFAULT_SETUP_V1 },
    { id: 'soft', name: '雨地偏软', vehicle: DEFAULT_VEHICLE_SPEC_V1, setup: DEFAULT_SETUP_V1 },
  ];

  const spies = {
    setWorkspaceMode: vi.fn((mode: WorkstationWorkspaceMode) => setWsMode(mode)),
    setLeftBenchMode: vi.fn((mode: 'setup' | 'excitation') => setLeftMode(mode)),
    exportPoster: vi.fn(async () => null),
    exportReplayFile: vi.fn(async () => ({})),
    openSetupTab: vi.fn(),
    activateSetupTab: vi.fn(),
    closeSetupTab: vi.fn(),
    openExcDimension: vi.fn(),
    activateExcDimension: vi.fn(),
    closeExcDimension: vi.fn(),
    updateBoundary: vi.fn(),
    toggleComparePreset: vi.fn(),
    clearPresetCompare: vi.fn(),
    addLane: vi.fn(),
    setFocusTrack: vi.fn(),
    driveToAnchor: vi.fn(),
    toggleOverlay: vi.fn(() => DEFAULT_SCENE_OVERLAYS),
    setLoop: vi.fn(),
    togglePlay: vi.fn(),
    step: vi.fn(),
    resetToStart: vi.fn(),
    showToast: vi.fn(),
  };

  const trackSourceIds = overrides.staleTrackIds ?? (compareIds().length >= 2 ? compareIds() : []);
  const tracks = trackSourceIds.map((id) => ({
    id,
    label: id,
    sampleCount: 100,
    terminationKind: 'settled',
    settlingTimeS: 0.4,
    activeExcitationDurationS: 0.5,
    totalDurationS: 0.99,
    truncatedDistanceM: null,
    divergedAtSample: null,
    failureReason: null,
  }));

  const store = {
    workspaceMode: wsMode,
    setWorkspaceMode: spies.setWorkspaceMode,
    leftBenchMode: leftMode,
    setLeftBenchMode: spies.setLeftBenchMode,
    sourceMode: sourceMachine.sourceMode,
    permissions: sourceMachine.permissions,
    staticFeatures: () => null,
    shellReady: () => true,
    appReady: () => true,
    bootError: () => null,
    transportMode: () => 'direct-wasm',
    capabilities: () => ({ nativeFileDialog: false, nativeSweep: false, nativeParquetExport: false }),
    selfTestOpen: () => false,
    setSelfTestOpen: vi.fn(),
    selfTestLoading: () => false,
    selfTestReport: () => null,
    selfTestError: () => null,
    toastMessage: () => null,
    showToast: spies.showToast,
    dismissToast: vi.fn(),
    markShellMounted: vi.fn(),
    boot: vi.fn(async () => undefined),
    runSelfTests: vi.fn(async () => null),
    exportPoster: spies.exportPoster,
    dispose: vi.fn(async () => {}),
    camera: {
      poseSnapshot: () => createDefaultCameraPoseSnapshot(),
      projection: () => 'perspective',
      goalProjection: () => 'perspective',
      anchorStates: () => ({}),
      alignedAnchorId: () => 'threeQuarter',
      transitioningAnchorId: () => null,
      dragging: () => false,
      transitioning: () => false,
      getAnchorState: () => 'aligned',
      resolveAnchorPose: vi.fn(),
      driveToAnchor: spies.driveToAnchor,
      setProjection: vi.fn(),
      reset: vi.fn(),
    },
    overlays: {
      overlays: () => DEFAULT_SCENE_OVERLAYS,
      setOverlay: vi.fn(),
      toggleOverlay: spies.toggleOverlay,
      patchOverlays: vi.fn(),
      resetOverlays: vi.fn(),
    },
    viewport: {
      camera: {} as never,
      overlays: {} as never,
      displayPreferences: () => ({ units: 'N' }),
      graphics: () => ({}),
      graphicsTelemetry: () => ({}),
      graphicsPanelOpen: () => false,
      activeBackend: () => 'webgl2',
      mounted: () => true,
      presentationState: () => 'presenting',
      presentationCause: () => null,
      presentationUnveiling: () => false,
      presenting: () => true,
      retryPresentation: vi.fn(),
      suspended,
      hoveredSubsystem: () => null,
      selectedSubsystem: () => null,
      vehicleSummaryOpen: () => false,
      layersPopoverOpen: () => false,
      pickingStats: () => ({ obbCount: 17, subsystemCount: 11, raycasterCalls: 0 }),
      mountViewport: vi.fn(async () => {}),
      unmountViewport: vi.fn(),
      hoverAt: vi.fn(),
      pickAt: vi.fn(),
      clearHover: vi.fn(),
      setVehicleSummaryOpen: vi.fn(),
      toggleVehicleSummary: vi.fn(),
      setLayersPopoverOpen: vi.fn(),
      toggleLayersPopover: vi.fn(),
      setGraphicsPanelOpen: vi.fn(),
      toggleGraphicsPanel: vi.fn(),
      setUnits: vi.fn(),
      updateDisplayPreferences: vi.fn(),
      setGraphicsPreset: vi.fn(),
      updateGraphicsSettings: vi.fn(),
      resetGraphicsDefaults: vi.fn(),
      setRenderBackend: vi.fn(),
      refreshTelemetry: vi.fn(),
    },
    physics: {
      input: () => ({
        vehicle: DEFAULT_VEHICLE_SPEC_V1,
        setup,
        boundary,
        excitation: {
          domain: 'time_t',
          span: 2.0,
          road: { dispatchMode: 'all', corners: [roadCurve, roadCurve, roadCurve, roadCurve] },
          grip: null,
          aero: null,
          driver: null,
        },
      }),
      vehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      setup: () => setup,
      boundary: () => boundary,
      excitation: () => ({
        domain: 'time_t',
        span: 2.0,
        road: { dispatchMode: 'all', corners: [roadCurve, roadCurve, roadCurve, roadCurve] },
        grip: null,
        aero: null,
        driver: null,
      }),
      feasibilityReport: () => report,
      suspended,
      mode: () => 'dynamic',
      status: () => (suspended() ? 'infeasible' : 'ready'),
      progress: () => 1,
      solvedSampleCount: () => 100,
      totalSampleCount: () => 100,
      episodeEpoch: () => 1,
      failureReason: () => null,
      tracks: () => tracks,
      ...(overrides.compareTrackCount !== undefined
        ? { compareTrackCount: () => overrides.compareTrackCount! }
        : {}),
      bundle: () => null,
      staticFeatures: () => null,
      sourceKind,
      importedFileName: () => (sourceKind() === 'imported-file' ? 'demo.fs01replay' : null),
      alignedSetupPresetId: () => 'baseline',
      alignedExcitationPresetId: () => 'baseline',
      cacheStats: () => ({ hits: 0, misses: 0, entries: 0 }),
      getSliceForPath: () => null,
      cloneImportedToEditable: vi.fn(),
      exitImportedFile: vi.fn(),
    },
    playback: {
      mode: () => 'paused',
      cursorTimeS: () => 0,
      cursorSampleIndex: () => 0,
      durationS: () => 2.0,
      activeExcitationDurationS: () => 1.5,
      sampleCount: () => 201,
      loop: () => false,
      rate: () => 1,
      focusTrackId: () => compareIds()[0] ?? null,
      focusedTrackDurationS: () => 2.0,
      focusedTrackActiveDurationS: () => 1.5,
      focusedTrackSampleCount: () => 201,
      isCursorPastFocusedTrackEnd: () => false,
      suspended,
      isStartAligned: () => true,
      isFlagAligned: () => false,
      play: vi.fn(() => true),
      pause: vi.fn(),
      togglePlay: spies.togglePlay,
      resetToStart: spies.resetToStart,
      step: spies.step,
      seekTime: vi.fn(),
      seekSample: vi.fn(),
      seekAndPause: vi.fn(),
      setLoop: spies.setLoop,
      setRate: vi.fn(),
      setFocusTrack: spies.setFocusTrack,
    },
    setupTabs: {
      vehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      setup: () => setup,
      baselineVehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      baselineSetup: () => DEFAULT_SETUP_V1,
      openTabs: () =>
        overrides.openSetupTabs
        ?? (overrides.activeSetupTab !== undefined
          ? (overrides.activeSetupTab ? [overrides.activeSetupTab] : [])
          : ['frontTorsion']),
      activeTab: () => (overrides.activeSetupTab !== undefined ? overrides.activeSetupTab : 'frontTorsion'),
      modifiedSubsystems: () => [],
      availableSubsystems: Object.values(SUBSYSTEM_REGISTRY),
      vehicleSummary: () => ({
        totalMassKg: 798,
        frequenciesHz: { heave: 4.1, pitch: 4.5, roll: 5.2 },
        staticRideHeightMm: { front: 28, rear: 42 },
        bumpStopGapMm: { front: 20, rear: 24 },
        frontWeightPct: 45.5,
        frontRollStiffnessPct: 54,
        aeroBalancePct: 44,
        modifiedSubsystems: [],
      }),
      presets: () => presets,
      alignedPresetId: () => 'baseline',
      openTab: spies.openSetupTab,
      activateTab: spies.activateSetupTab,
      closeTab: spies.closeSetupTab,
      updateVehicleField: vi.fn(),
      updateSetupField: vi.fn(),
      resetSubsystem: vi.fn(),
      applyPreset: vi.fn(),
      savePreset: vi.fn(() => ({ persisted: true })),
      getSketchPlate: (id: SubsystemId) => SKETCH_PLATE_REGISTRY[id],
      getSketchState: () => ({ mode: 'placeholder', reason: null }),
      reportSketchVideoError: vi.fn(),
    },
    excitationTabs: {
      boundary: () => boundary,
      excitation: () => ({
        domain: 'time_t',
        span: 2.0,
        road: { dispatchMode: 'all', corners: [roadCurve, roadCurve, roadCurve, roadCurve] },
        grip: null,
        aero: null,
        driver: null,
      }),
      openTabs: () => overrides.openExcTabs ?? ['road'],
      activeTab: () => (overrides.activeExcTab !== undefined ? overrides.activeExcTab : 'road'),
      preview: () => null,
      presets: () => presets,
      alignedPresetId: () => 'baseline',
      isExcitationActive: () => true,
      updateBoundary: spies.updateBoundary,
      setDomain: vi.fn(),
      setSpan: vi.fn(),
      openDimension: spies.openExcDimension,
      activateDimension: spies.activateExcDimension,
      closeDimension: spies.closeExcDimension,
      setRoadDispatchMode: vi.fn(),
      setGripDispatchMode: vi.fn(),
      getCurve: () => roadCurve,
      addKeyframe: vi.fn(),
      moveKeyframe: vi.fn(),
      deleteKeyframe: vi.fn(),
      setSegment: vi.fn(),
      applyModalHammerPulse: vi.fn(),
      clearExcitation: vi.fn(),
      applyPreset: vi.fn(),
      savePreset: vi.fn(() => ({ persisted: true })),
    },
    oscilloscopeStack: {
      lanes: () => [{ id: 'lane-1', channelGroup: 'loads' }],
      laneSnapshots: () => [],
      sharedViewport: () => ({ viewStartSec: 0, viewWindowSec: 2.0 }),
      suspended,
      caliperRange: () => null,
      caliperStatsByLane: () => ({}),
      alignToTrigger: () => false,
      deltaMode: () => ({ enabled: false }),
      comparePresetIds: compareIds,
      compareResults: () => [],
      keypoints: () => [],
      departureDiagnosis: () => ({ kind: 'none', reason: '', triggerTimeS: null }),
      bottomWidgetMode: () => 'frictionCircles',
      frictionState: () => null,
      ggSnapshot: () => null,
      baselineA: () => null,
      busyIo: () => false,
      units: () => 'N',
      focusTrackId: () => compareIds()[0] ?? null,
      multiTrackReadout: () => null,
      toggleComparePreset: spies.toggleComparePreset,
      setComparePresetIds: vi.fn(),
      setDeltaMode: vi.fn(),
      setCaliperRange: vi.fn(),
      clearCaliper: vi.fn(),
      jumpToFlag: vi.fn(),
      clearPresetCompare: spies.clearPresetCompare,
      addLane: spies.addLane,
      removeLane: vi.fn(),
      setLaneChannelGroup: vi.fn(),
      setAlignToTrigger: vi.fn(),
      setBottomWidgetMode: vi.fn(),
      exportReplayFile: spies.exportReplayFile,
      importReplayFile: vi.fn(),
      openNativeReplayFile: vi.fn(),
      mountLaneCanvas: () => () => {},
      mountFrictionCanvas: () => () => {},
      mountGgCanvas: () => () => {},
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      resetView: vi.fn(),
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
    setSourceKind,
    setSuspended,
    setCompareIds,
  };
}

afterEach(() => {
  while (pendingDisposers.length > 0) {
    const dispose = pendingDisposers.pop();
    dispose?.();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Stage 2A UI Remediation', () => {
  it('WB-P2-12 Base 6: single zero-speed predicate unifies BottomLeftBench and FanCurveEditor thresholds', () => {
    expect(EFFECTIVE_ZERO_SPEED_KPH).toBe(0.1);
    expect(isEffectivelyZeroSpeedKph(0)).toBe(true);
    expect(isEffectivelyZeroSpeedKph(-2)).toBe(true);
    expect(isEffectivelyZeroSpeedKph(Number.NaN)).toBe(true);
    expect(isEffectivelyZeroSpeedKph(Number.POSITIVE_INFINITY)).toBe(true);
    expect(isEffectivelyZeroSpeedKph(0.05)).toBe(true);
    expect(isEffectivelyZeroSpeedKph(0.1)).toBe(true);
    expect(isEffectivelyZeroSpeedKph(0.3)).toBe(false);
    expect(isEffectivelyZeroSpeedKph(0.5)).toBe(false);
    expect(isEffectivelyZeroSpeedKph(120)).toBe(false);

    const dom = createDomRuntime();
    dom.install();

    const { store: zeroStore } = createMockStore({
      leftBenchMode: 'excitation',
      speedKph: 0.05,
    });
    const zeroBench = dom.renderWithStore(zeroStore, () => BottomLeftBench());
    expect(dom.findAll(zeroBench, (n) => n.props.id === 'condZeroSpeedNormBadge')).toHaveLength(1);
    const zeroFan = dom.renderWithStore(zeroStore, () => FanCurveEditor({ dimension: 'road' }));
    expect(dom.findAll(zeroFan, (n) => n.props.id === 'roadModalHammerRow')).toHaveLength(1);

    const { store: movingStore } = createMockStore({
      leftBenchMode: 'excitation',
      speedKph: 0.3,
    });
    const movingBench = dom.renderWithStore(movingStore, () => BottomLeftBench());
    expect(dom.findAll(movingBench, (n) => n.props.id === 'condZeroSpeedNormBadge')).toHaveLength(0);
    const movingFan = dom.renderWithStore(movingStore, () => FanCurveEditor({ dimension: 'road' }));
    expect(dom.findAll(movingFan, (n) => n.props.id === 'roadModalHammerRow')).toHaveLength(0);
  });

  it('WB-P1-09: blurs focused input, select, and textarea on 3D canvas pointerdown before preventDefault', () => {
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const container = {
      clientHeight: 600,
      classList: { toggle: vi.fn() },
      querySelector: () => null,
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    };

    const callOrder: string[] = [];
    const input = {
      tagName: 'INPUT',
      type: 'text',
      blur: vi.fn(() => callOrder.push('blur')),
    };
    const fakeDoc = { activeElement: input as unknown, body: { tagName: 'BODY', blur: vi.fn() } };
    vi.stubGlobal('document', fakeDoc);

    const dispose = bindViewportInteractions(
      container as unknown as HTMLElement,
      () => ({
        setDragging: vi.fn(),
        panBy: vi.fn(),
        orbitBy: vi.fn(),
        zoomAt: vi.fn(),
      }),
    );

    const preventDefault = vi.fn(() => callOrder.push('preventDefault'));
    for (const fn of listeners.get('pointerdown') ?? []) {
      fn({ button: 0, shiftKey: false, pointerId: 1, clientX: 40, clientY: 40, preventDefault });
    }
    expect(input.blur).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['blur', 'preventDefault']);
    dispose();
  });

  it('WB-P1-10 & WB-P2-08: deduplicates locked hardpoint jumps, sorts editable paths first, and renders tireCompound infeasible state', () => {
    const spraggingViolation: ConstraintViolationV1 = {
      id: 'vehicle.frontSuspension.friction_spragging',
      margin: -0.18,
      unit: 'ratio',
      message: '前悬五杆自锁裕度不足',
      involvedPaths: [
        'vehicle.frontSuspension.lowerFrontInner',
        'vehicle.frontSuspension.lowerRearInner',
        'vehicle.frontSuspension.upperFrontInner',
        'vehicle.frontSuspension.upperRearInner',
        'boundary.surfaceGrip',
        'setup.tireCompound',
        'setup.rodLengthDeltaMmF',
      ],
    };

    const deduped = resolveConflictJumpPaths(spraggingViolation.involvedPaths);
    expect(deduped).toEqual([
      'boundary.surfaceGrip',
      'setup.tireCompound',
      'setup.rodLengthDeltaMmF',
      'vehicle.frontSuspension.lowerFrontInner',
    ]);

    const targets = resolveViolationJumpTargets(spraggingViolation);
    expect(targets.map((t) => t.path)).toEqual([
      'boundary.surfaceGrip',
      'setup.tireCompound',
      'setup.rodLengthDeltaMmF',
      'vehicle.frontSuspension.lowerFrontInner',
    ]);
    expect(targets[0]!.editable).toBe(true);
    expect(targets[targets.length - 1]!.editable).toBe(false);

    const allTargets = collectAllViolationJumpTargets([spraggingViolation]);
    expect(allTargets[0]!.path).toBe('boundary.surfaceGrip');

    const conflict = extractConflictInfo('setup.tireCompound', null, [spraggingViolation]);
    expect(conflict.hasViolation).toBe(true);
    expect(conflict.siblingPaths).toEqual([
      'boundary.surfaceGrip',
      'setup.rodLengthDeltaMmF',
      'vehicle.frontSuspension.lowerFrontInner',
    ]);

    const dom = createDomRuntime();
    dom.install();
    const { store, spies } = createMockStore({
      suspended: true,
      activeSetupTab: 'brakesAndTires',
      feasibilityReport: {
        feasible: false,
        violations: [spraggingViolation],
        slices: [],
      },
    });

    const benchTree = dom.renderWithStore(store, () => BottomLeftBench());
    const bannerBtns = dom.findAll(
      dom.findOne(benchTree, (n) => n.props.id === 'benchInfeasibleBanner'),
      (n) => n.tag === 'button',
    );
    expect(bannerBtns.map((b) => b.props['data-jump-path'])).toEqual([
      'boundary.surfaceGrip',
      'setup.tireCompound',
      'setup.rodLengthDeltaMmF',
      'vehicle.frontSuspension.lowerFrontInner',
    ]);

    const tireRow = dom.findOne(benchTree, (n) => n.props.id === 'scrubber-tireCompound');
    expect(String(tireRow.props.class)).toContain('is-infeasible');
    expect(tireRow.props['data-infeasible']).toBe('true');
    const tireSelect = dom.findOne(benchTree, (n) => n.props.id === 'scrubber-tireCompound-input');
    expect(String(tireSelect.props.class)).toContain('is-infeasible');
    const tireHint = dom.findOne(tireRow, (n) => n.props['data-conflict-hint'] === 'setup.tireCompound');
    const tireJumpPaths = dom
      .findAll(tireHint, (n) => n.tag === 'button')
      .map((b) => b.props['data-jump-path']);
    expect(tireJumpPaths).toEqual([
      'boundary.surfaceGrip',
      'setup.rodLengthDeltaMmF',
      'vehicle.frontSuspension.lowerFrontInner',
    ]);

    const topBarTree = dom.renderWithStore(store, () => TopInstrumentBar());
    const lamp = dom.findOne(topBarTree, (n) => n.props.id === 'departureLamp');
    (lamp.props.onClick as () => void)();
    expect(spies.setLeftBenchMode).toHaveBeenCalledWith('excitation');
  });

  it('WB-P1-11 & WB-P2-09: NumericScrubber 移至 x* lands exactly without step snap, rewrites DOM input on unchanged clamp, and unifies isChanged tolerance', () => {
    const dom = createDomRuntime();
    dom.install();

    let currentVal = 1740;
    const onChange = vi.fn((next: number) => {
      currentVal = next;
    });

    createRoot((dispose) => {
      pendingDisposers.push(dispose);
      const tree = NumericScrubber({
        id: 'scrubber-relief',
        path: 'setup.torsionRateF',
        label: '前扭杆刚度',
        get value() {
          return currentVal;
        },
        baseline: 1740,
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        feasibilitySlice: {
          path: 'setup.torsionRateF',
          intervals: [],
          bestApproachValue: 1737.4,
          minViolationMargin: -0.2,
        },
        onChange,
      });

      const reliefBtn = dom.findOne(tree, (n) => n.props['data-apply-relief'] === 'setup.torsionRateF');
      (reliefBtn.props.onClick as () => void)();
      expect(onChange).toHaveBeenCalledWith(1737.4);
      expect(currentVal).toBe(1737.4);

      const input = dom.findOne(tree, (n) => n.props.id === 'scrubber-relief-input');
      currentVal = 3600;
      (input.props.onFocus as (e: unknown) => void)({ currentTarget: input });
      input.value = '999999';
      (input.props.onInput as (e: unknown) => void)({ currentTarget: input });
      (input.props.onBlur as (e: unknown) => void)({ currentTarget: input });
      expect(input.value).toBe('3600');
    });

    createRoot((dispose) => {
      pendingDisposers.push(dispose);
      const subStepTree = NumericScrubber({
        id: 'scrubber-substep',
        path: 'setup.torsionRateF',
        label: '前扭杆刚度',
        value: 1500.4,
        baseline: 1500,
        min: 500,
        max: 3600,
        step: 10,
        decimals: 0,
        onChange: vi.fn(),
      });
      const deltaEl = dom.findOne(subStepTree, (n) => String(n.props.class ?? '').includes('scrubber-delta'));
      expect(String(deltaEl.props.class)).toContain('changed');
      expect(dom.textOf(deltaEl)).toBe('+0.4');
    });

    const { store: benchStore } = createMockStore({
      activeSetupTab: 'frontTorsion',
      setupOverrides: { torsionRateF: DEFAULT_SETUP_V1.torsionRateF + 0.4 },
    });
    const benchTree = dom.renderWithStore(benchStore, () => BottomLeftBench());
    const onlyChangedBtn = dom.findOne(benchTree, (n) => n.props.id === 'btnOnlyChanged');
    expect(dom.textOf(onlyChangedBtn)).toContain('仅已改 1');
  });

  it('WB-P2-11: outer role="tab" ignores Enter/Space originating from inner tab-close button', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store, spies } = createMockStore({
      leftBenchMode: 'setup',
      openSetupTabs: ['frontTorsion', 'aeroWings'],
      activeSetupTab: 'frontTorsion',
    });

    const benchTree = dom.renderWithStore(store, () => BottomLeftBench());
    const tabDiv = dom.findOne(benchTree, (n) => n.props['data-setup-tab'] === 'aeroWings');
    const closeBtn = dom.findOne(tabDiv, (n) => n.props.class === 'tab-close');

    const preventFromClose = vi.fn();
    (tabDiv.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      target: closeBtn,
      currentTarget: tabDiv,
      preventDefault: preventFromClose,
    });
    expect(preventFromClose).not.toHaveBeenCalled();
    expect(spies.activateSetupTab).not.toHaveBeenCalled();

    const preventFromTab = vi.fn();
    (tabDiv.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      target: tabDiv,
      currentTarget: tabDiv,
      preventDefault: preventFromTab,
    });
    expect(preventFromTab).toHaveBeenCalledTimes(1);
    expect(spies.activateSetupTab).toHaveBeenCalledWith('aeroWings');
  });

  it('WB-P1-13 & Operator Decision A2: App keeps #mainWorkspace mounted hidden/inert in sweep mode and disables #btnPoster with exact tooltip', async () => {
    const dom = createDomRuntime();
    dom.install();

    const { store, spies, setWsMode } = createMockStore({ workspaceMode: 'rig' });
    const appTree = dom.renderWithStore(store, () => App({ store }));

    const mainEl = dom.findOne(appTree, (n) => n.props.id === 'mainWorkspace');
    expect(mainEl.props.hidden).toBe(false);
    expect(mainEl.props.inert).toBe(false);

    setWsMode('sweep');
    const sweepAppTree = dom.renderWithStore(store, () => App({ store }));
    const mainInSweep = dom.findOne(sweepAppTree, (n) => n.props.id === 'mainWorkspace');
    expect(mainInSweep.props.hidden).toBe(true);
    expect(mainInSweep.props.inert).toBe(true);
    expect((mainInSweep.props.style as Record<string, string>)?.display).toBe('none');
    await vi.waitFor(() => {
      expect(dom.findAll(sweepAppTree, (n) => n.props.id === 'carpetSweepWorkspace')).toHaveLength(1);
    });

    const posterBtn = dom.findOne(sweepAppTree, (n) => n.props.id === 'btnPoster');
    expect(posterBtn.props.disabled).toBe(true);
    expect(posterBtn.props.title).toBe('切回 3D 实验台即可导出工程海报');
    (posterBtn.props.onClick as () => void)();
    expect(spies.exportPoster).not.toHaveBeenCalled();
  });

  it('Decision 2 / WB-P1-05 / WB-P1-08: WorkstationSourceMode locks suspended exports/compare/shortcuts and imported-readonly empty chips', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: suspStore, spies: suspSpies } = createMockStore({
      suspended: true,
      comparePresetIds: ['baseline', 'soft'],
    });

    const topTree = dom.renderWithStore(suspStore, () => TopInstrumentBar());
    const exportReplayBtn = dom.findOne(topTree, (n) => n.props.id === 'btnExportReplay');
    const exportCsvBtn = dom.findOne(topTree, (n) => n.props.id === 'btnExportCsv');
    const posterBtn = dom.findOne(topTree, (n) => n.props.id === 'btnPoster');
    expect(exportReplayBtn.props.disabled).toBe(true);
    expect(exportCsvBtn.props.disabled).toBe(true);
    expect(posterBtn.props.disabled).toBe(true);
    (exportReplayBtn.props.onClick as () => void)();
    (posterBtn.props.onClick as () => void)();
    expect(suspSpies.exportReplayFile).not.toHaveBeenCalled();
    expect(suspSpies.exportPoster).not.toHaveBeenCalled();

    const oscTree = dom.renderWithStore(suspStore, () => RightOscilloscopeColumn());
    const addLaneBtn = dom.findOne(oscTree, (n) => n.props.id === 'btnAddOscLane');
    expect(addLaneBtn.props.disabled).toBe(true);
    (addLaneBtn.props.onClick as () => void)();
    expect(suspSpies.addLane).not.toHaveBeenCalled();
    const oscFocusBtns = dom.findAll(oscTree, (n) => n.props['data-osc-focus-track'] !== undefined);
    expect(oscFocusBtns.length).toBeGreaterThan(0);
    for (const btn of oscFocusBtns) {
      expect(btn.props.disabled).toBe(true);
      (btn.props.onClick as () => void)();
    }
    expect(suspSpies.setFocusTrack).not.toHaveBeenCalled();

    const ttbTree = dom.renderWithStore(suspStore, () => TimelineTransportBar());
    const ttbFocusBtns = dom.findAll(ttbTree, (n) => n.props['data-focus-track'] !== undefined);
    expect(ttbFocusBtns.length).toBe(2);
    for (const btn of ttbFocusBtns) {
      expect(btn.props.disabled).toBe(true);
      (btn.props.onClick as () => void)();
    }
    const exitCompareBtn = dom.findOne(ttbTree, (n) => n.props.id === 'btnExitCompare');
    expect(exitCompareBtn.props.disabled).toBe(true);
    (exitCompareBtn.props.onClick as () => void)();
    expect(suspSpies.setFocusTrack).not.toHaveBeenCalled();
    expect(suspSpies.clearPresetCompare).not.toHaveBeenCalled();

    const { store: roStore, spies: roSpies } = createMockStore({
      sourceKind: 'imported-file',
      activeSetupTab: null,
      openSetupTabs: [],
      comparePresetIds: ['baseline', 'soft'],
    });
    const roBenchTree = dom.renderWithStore(roStore, () => BottomLeftBench());
    const emptyChips = dom.findAll(
      dom.findOne(roBenchTree, (n) => n.props.class === 'bench-empty-chips'),
      (n) => n.tag === 'button',
    );
    expect(emptyChips.length).toBeGreaterThan(0);
    for (const chip of emptyChips) {
      expect(chip.props.disabled).toBe(true);
      (chip.props.onClick as () => void)();
    }
    expect(roSpies.openSetupTab).not.toHaveBeenCalled();

    const roOscTree = dom.renderWithStore(roStore, () => RightOscilloscopeColumn());
    const presetCheckGroup = dom.findOne(roOscTree, (n) => n.props.id === 'presetCheckGroup');
    expect(presetCheckGroup.props['data-compare-active']).toBe('false');
    const compareBtns = dom.findAll(presetCheckGroup, (n) => n.props['data-compare-preset'] !== undefined);
    expect(compareBtns.every((b) => Boolean(b.props.disabled))).toBe(true);

    dom.renderWithStore(suspStore, () => App({ store: suspStore }));
    for (const ev of [
      { key: '1' },
      { key: 'r' },
      { key: 'x' },
      { key: 'l' },
      { key: ' ', code: 'Space' },
      { key: '[' },
      { key: ']' },
    ]) {
      const preventDefault = vi.fn();
      dom.emitWindowEvent('keydown', {
        ...ev,
        defaultPrevented: false,
        target: null,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault,
      });
    }
    expect(suspSpies.driveToAnchor).not.toHaveBeenCalled();
    expect(suspSpies.toggleOverlay).not.toHaveBeenCalled();
    expect(suspSpies.setLoop).not.toHaveBeenCalled();
    expect(suspSpies.togglePlay).not.toHaveBeenCalled();
    expect(suspSpies.step).not.toHaveBeenCalled();
  });

  it('PR2-A4: suspended compare overlay renders native #btnDropSuspendedCompare, penetrates suspended lock on activate, and recovers live-single / ready', async () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: nonCompareSusp } = createMockStore({
      suspended: true,
      comparePresetIds: [],
    });
    const nonCompareOsc = dom.renderWithStore(nonCompareSusp, () => RightOscilloscopeColumn());
    expect(dom.findAll(nonCompareOsc, (n) => n.props.id === 'oscSuspendedOverlay')).toHaveLength(1);
    expect(dom.findAll(nonCompareOsc, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);

    const { store: pendingCompareSusp } = createMockStore({
      suspended: true,
      comparePresetIds: ['baseline'],
    });
    const pendingOsc = dom.renderWithStore(pendingCompareSusp, () => RightOscilloscopeColumn());
    expect(dom.findAll(pendingOsc, (n) => n.props.id === 'oscSuspendedOverlay')).toHaveLength(1);
    expect(dom.findAll(pendingOsc, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);

    const { store: activeCompareSusp, spies: activeCompareSpies } = createMockStore({
      suspended: true,
      comparePresetIds: ['baseline', 'soft'],
    });
    const activeOsc = dom.renderWithStore(activeCompareSusp, () => RightOscilloscopeColumn());
    const overlayNode = dom.findOne(activeOsc, (n) => n.props.id === 'oscSuspendedOverlay');
    const underlayNode = dom.findOne(activeOsc, (n) => n.props.id === 'oscBodyUnderlay');
    expect(underlayNode.inert).toBe(true);
    expect(dom.findAll(underlayNode, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);
    const mockEscapeBtn = dom.findOne(overlayNode, (n) => n.props.id === 'btnDropSuspendedCompare');
    expect(mockEscapeBtn.tag).toBe('button');
    expect(mockEscapeBtn.props.type).toBe('button');
    expect(mockEscapeBtn.disabled).toBe(false);
    expect(dom.textOf(mockEscapeBtn)).toBe('退出对比，重新检查当前调校');
    (mockEscapeBtn.props.onClick as () => void)();
    expect(activeCompareSpies.clearPresetCompare).toHaveBeenCalledTimes(1);

    const evaluateFeasibility = (req: FeasibilityEvalRequest): FeasibilityReportV1 => {
      const latG = Math.abs(req.input.boundary.targetLatG);
      const maxLatG = req.input.setup.aeroLevel < 50 ? 2.8 : 4.2;
      const infeasible = req.input.boundary.speedKph > 0 && latG > maxLatG;
      const slices = req.parameterRanges.map((spec) => ({
        path: spec.path,
        intervals: infeasible ? ([] as [number, number][]) : ([[spec.min, spec.max]] as [number, number][]),
        bestApproachValue: (spec.min + spec.max) * 0.5,
        minViolationMargin: infeasible ? maxLatG - latG : 0,
      }));
      if (infeasible) {
        return {
          feasible: false,
          violations: [
            {
              id: 'trim-lat-grip',
              margin: maxLatG - latG,
              unit: 'G',
              message: '稳态侧向加速度超出当前气动抓地极限',
              involvedPaths: ['boundary.targetLatG', 'setup.aeroLevel'],
            },
          ],
          slices,
        };
      }
      return createFeasibleReport(slices);
    };

    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility,
      episodeSolver: {
        backendKind: 'custom',
        evaluateFeasibilitySync: evaluateFeasibility,
        solve: async (req) => {
          const trackData = req.tracks.map((tr) => {
            const framesF64 = new Float64Array(FRAME_PAIR_WORD_COUNT);
            const telemetryF64 = new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT);
            framesF64[CORE_FRAME_OFFSETS.frame_seq] = 1;
            framesF64[CORE_FRAME_OFFSETS.body_quat] = 1;
            telemetryF64[TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = 1;
            return {
              id: tr.id,
              label: tr.label,
              sampleCount: 1,
              terminationKind: 'steady_point' as const,
              settlingTimeS: null,
              activeExcitationDurationS: 0,
              totalDurationS: 0,
              truncatedDistanceM: null,
              divergedAtSample: null,
              failureReason: null,
              geometrySnapshot: compileTrackGeometrySnapshot(
                {
                  vehicle: tr.vehicle,
                  setup: tr.setup,
                  boundary: req.boundary,
                  excitation: req.excitation,
                },
                { includeInputSnapshot: true },
              ),
              staticFeatures: null,
              summary: null,
              framesF64,
              telemetryF64,
            };
          });
          const encoded = encodeEpisodeBundle({
            episodeEpoch: req.episodeEpoch,
            mode: 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            tracks: trackData,
          });
          const bundle: EpisodeBundleV2 = {
            version: 3,
            episodeEpoch: req.episodeEpoch,
            mode: 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 87,
            buffer: encoded,
            byteOffset: 0,
            byteLength: encoded.byteLength,
            tracks: trackData,
          };
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle,
          };
        },
        cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });

    const uiStore: WorkstationStore = {
      ...store,
      oscilloscopeStack: {
        ...store.oscilloscopeStack,
        mountLaneCanvas: () => () => {},
        mountFrictionCanvas: () => () => {},
        mountGgCanvas: () => () => {},
      },
    };

    try {
      await store.boot();
      store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 3.5 });
      await vi.waitFor(() => {
        expect(store.sourceMode?.()).toBe('live-single');
        expect(store.physics.status()).toBe('ready');
      });

      store.oscilloscopeStack.setComparePresetIds([
        'builtin-standard-2026',
        'builtin-low-drag-high-speed',
      ]);
      expect(store.sourceMode?.()).toBe('live-suspended');
      expect(store.physics.suspended()).toBe(true);
      expect(store.physics.status()).toBe('infeasible');
      expect(store.permissions?.().canManageCompare).toBe(false);
      expect(store.physics.compareTrackCount?.()).toBe(2);

      const liveSuspendedTree = dom.renderWithStore(uiStore, () => RightOscilloscopeColumn());
      const escapeBtn = dom.findOne(
        liveSuspendedTree,
        (n) => n.props.id === 'btnDropSuspendedCompare',
      );
      expect(escapeBtn.tag).toBe('button');
      expect(escapeBtn.props.type).toBe('button');
      expect(escapeBtn.disabled).toBe(false);
      expect(dom.textOf(escapeBtn)).toBe('退出对比，重新检查当前调校');

      (escapeBtn.props.onClick as () => void)();
      await vi.waitFor(() => {
        expect(store.sourceMode?.()).toBe('live-single');
        expect(store.physics.status()).toBe('ready');
        expect(store.physics.suspended()).toBe(false);
      });
      expect(store.oscilloscopeStack.comparePresetIds()).toEqual([]);
      expect(store.physics.compareTrackCount?.()).toBe(0);
      expect(store.physics.tracks()).toHaveLength(1);

      const recoveredTree = dom.renderWithStore(uiStore, () => RightOscilloscopeColumn());
      expect(dom.findAll(recoveredTree, (n) => n.props.id === 'oscSuspendedOverlay')).toHaveLength(0);
      expect(dom.findAll(recoveredTree, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);

      store.oscilloscopeStack.setComparePresetIds(['builtin-standard-2026']);
      store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
      expect(store.sourceMode?.()).toBe('live-suspended');
      expect(store.physics.compareTrackCount?.()).toBe(1);
      store.oscilloscopeStack.clearPresetCompare();
      expect(store.oscilloscopeStack.comparePresetIds()).toEqual(['builtin-standard-2026']);
      expect(store.physics.suspended()).toBe(true);
      const nonCompareLiveTree = dom.renderWithStore(uiStore, () => RightOscilloscopeColumn());
      expect(dom.findAll(nonCompareLiveTree, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);
    } finally {
      await store.dispose();
    }
  });

  it('imported-readonly takes precedence over suspended across BottomLeftBench, RightOscilloscopeColumn, TimelineTransportBar, and RigStagePane', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: importedSuspStore } = createMockStore({
      sourceKind: 'imported-file',
      suspended: true,
      comparePresetIds: ['baseline', 'soft'],
      feasibilityReport: {
        feasible: false,
        violations: [
          {
            id: 'trim.corner_grip_envelope',
            margin: 0.5,
            unit: 'G',
            message: 'stale live feasibility violation',
            involvedPaths: ['boundary.targetLatG'],
          },
        ],
        slices: [],
      },
    });

    expect(importedSuspStore.sourceMode?.()).toBe('imported-readonly');
    expect(importedSuspStore.physics.suspended()).toBe(true);

    const benchTree = dom.renderWithStore(importedSuspStore, () => BottomLeftBench());
    expect(dom.findAll(benchTree, (n) => n.props.id === 'benchInfeasibleBanner')).toHaveLength(0);

    const oscTree = dom.renderWithStore(importedSuspStore, () => RightOscilloscopeColumn());
    const oscRoot = dom.findOne(oscTree, (n) => n.props.id === 'rightOscilloscopeColumn');
    expect(oscRoot.props['data-suspended']).toBe('false');
    expect(dom.findAll(oscTree, (n) => n.props.id === 'oscSuspendedOverlay')).toHaveLength(0);

    const ttbTree = dom.renderWithStore(importedSuspStore, () => TimelineTransportBar());
    const ttbRoot = dom.findOne(ttbTree, (n) => n.props.id === 'timelineTransportBar');
    expect(ttbRoot.props['data-suspended']).toBe('false');

    const rigTree = dom.renderWithStore(importedSuspStore, () => RigStagePane());
    const rigRoot = dom.findOne(rigTree, (n) => n.props.id === 'rigStagePane');
    expect(rigRoot.props['data-suspended']).toBe('false');
    expect(dom.findAll(rigTree, (n) => n.props.id === 'rigSuspendedOverlay')).toHaveLength(0);
  });

  it('WEB-01: hides #btnDropSuspendedCompare and compare context bar when single-car stays suspended after exiting compare with stale 2-track snapshot', async () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: staleCompareStore } = createMockStore({
      suspended: true,
      comparePresetIds: [],
      compareTrackCount: 0,
      staleTrackIds: ['baseline', 'soft'],
    });
    const staleOscTree = dom.renderWithStore(staleCompareStore, () => RightOscilloscopeColumn());
    expect(dom.findAll(staleOscTree, (n) => n.props.id === 'oscSuspendedOverlay')).toHaveLength(1);
    expect(dom.findAll(staleOscTree, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);
    const staleGroup = dom.findOne(staleOscTree, (n) => n.props.id === 'presetCheckGroup');
    expect(staleGroup.props['data-compare-active']).toBe('false');
    expect(staleGroup.props['data-compare-state']).toBe('idle');

    const staleTtbTree = dom.renderWithStore(staleCompareStore, () => TimelineTransportBar());
    expect(dom.findAll(staleTtbTree, (n) => n.props.id === 'transportContextBar')).toHaveLength(0);
    expect(dom.findAll(staleTtbTree, (n) => n.props.id === 'btnExitCompare')).toHaveLength(0);
    expect(dom.findAll(staleTtbTree, (n) => n.props['data-focus-track'] !== undefined)).toHaveLength(0);

    const evaluateFeasibility = (req: FeasibilityEvalRequest): FeasibilityReportV1 => {
      const latG = Math.abs(req.input.boundary.targetLatG);
      const infeasible = req.input.boundary.speedKph > 0 && latG > 4.0;
      const slices = req.parameterRanges.map((spec) => ({
        path: spec.path,
        intervals: infeasible ? ([] as [number, number][]) : ([[spec.min, spec.max]] as [number, number][]),
        bestApproachValue: (spec.min + spec.max) * 0.5,
        minViolationMargin: infeasible ? 4.0 - latG : 0,
      }));
      if (infeasible) {
        return {
          feasible: false,
          violations: [
            {
              id: 'trim-lat-grip',
              margin: 4.0 - latG,
              unit: 'G',
              message: '单车与对比工况均不可行',
              involvedPaths: ['boundary.targetLatG'],
            },
          ],
          slices,
        };
      }
      return createFeasibleReport(slices);
    };

    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility,
      episodeSolver: {
        backendKind: 'custom',
        evaluateFeasibilitySync: evaluateFeasibility,
        solve: async (req) => {
          const trackData = req.tracks.map((tr) => {
            const framesF64 = new Float64Array(FRAME_PAIR_WORD_COUNT);
            const telemetryF64 = new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT);
            framesF64[CORE_FRAME_OFFSETS.frame_seq] = 1;
            framesF64[CORE_FRAME_OFFSETS.body_quat] = 1;
            telemetryF64[TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = 1;
            return {
              id: tr.id,
              label: tr.label,
              sampleCount: 1,
              terminationKind: 'steady_point' as const,
              settlingTimeS: null,
              activeExcitationDurationS: 0,
              totalDurationS: 0,
              truncatedDistanceM: null,
              divergedAtSample: null,
              failureReason: null,
              geometrySnapshot: compileTrackGeometrySnapshot(
                {
                  vehicle: tr.vehicle,
                  setup: tr.setup,
                  boundary: req.boundary,
                  excitation: req.excitation,
                },
                { includeInputSnapshot: true },
              ),
              staticFeatures: null,
              summary: null,
              framesF64,
              telemetryF64,
            };
          });
          const encoded = encodeEpisodeBundle({
            episodeEpoch: req.episodeEpoch,
            mode: 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            tracks: trackData,
          });
          const bundle: EpisodeBundleV2 = {
            version: 3,
            episodeEpoch: req.episodeEpoch,
            mode: 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 87,
            buffer: encoded,
            byteOffset: 0,
            byteLength: encoded.byteLength,
            tracks: trackData,
          };
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle,
          };
        },
        cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });

    const uiStore: WorkstationStore = {
      ...store,
      oscilloscopeStack: {
        ...store.oscilloscopeStack,
        mountLaneCanvas: () => () => {},
        mountFrictionCanvas: () => () => {},
        mountGgCanvas: () => () => {},
      },
    };

    try {
      await store.boot();
      store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 2.0 });
      await vi.waitFor(() => expect(store.physics.status()).toBe('ready'));

      store.oscilloscopeStack.setComparePresetIds([
        'builtin-standard-2026',
        'builtin-low-drag-high-speed',
      ]);
      await vi.waitFor(() => {
        expect(store.sourceMode?.()).toBe('live-compare');
        expect(store.physics.tracks()).toHaveLength(2);
      });

      store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
      expect(store.sourceMode?.()).toBe('live-suspended');
      expect(store.physics.suspended()).toBe(true);
      expect(store.physics.compareTrackCount?.()).toBe(2);
      expect(store.physics.tracks()).toHaveLength(2);

      const suspendedCompareOsc = dom.renderWithStore(uiStore, () => RightOscilloscopeColumn());
      const escapeBtn = dom.findOne(suspendedCompareOsc, (n) => n.props.id === 'btnDropSuspendedCompare');
      (escapeBtn.props.onClick as () => void)();

      expect(store.oscilloscopeStack.comparePresetIds()).toEqual([]);
      expect(store.physics.compareTrackCount?.()).toBe(0);
      expect(store.physics.suspended()).toBe(true);
      expect(store.physics.tracks()).toHaveLength(2);

      const postExitOsc = dom.renderWithStore(uiStore, () => RightOscilloscopeColumn());
      expect(dom.findAll(postExitOsc, (n) => n.props.id === 'oscSuspendedOverlay')).toHaveLength(1);
      expect(dom.findAll(postExitOsc, (n) => n.props.id === 'btnDropSuspendedCompare')).toHaveLength(0);
      const postExitGroup = dom.findOne(postExitOsc, (n) => n.props.id === 'presetCheckGroup');
      expect(postExitGroup.props['data-compare-active']).toBe('false');
      expect(postExitGroup.props['data-compare-state']).toBe('idle');

      const postExitTtb = dom.renderWithStore(uiStore, () => TimelineTransportBar());
      expect(dom.findAll(postExitTtb, (n) => n.props.id === 'transportContextBar')).toHaveLength(0);
      expect(dom.findAll(postExitTtb, (n) => n.props.id === 'btnExitCompare')).toHaveLength(0);
    } finally {
      await store.dispose();
    }
  });

  it('WEB-07 B1: keeps straight slope editable, exposes actual non-zero disallowed angles without masking, and allows clearing them', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: straightZeroStore, spies: straightZeroSpies } = createMockStore({
      leftBenchMode: 'excitation',
      boundaryOverrides: { speedKph: 240, targetLatG: 0, slopeDeg: 0, bankDeg: 0 },
    });
    const straightZeroTree = dom.renderWithStore(straightZeroStore, () => BottomLeftBench());
    const straightSlopeInput = dom.findOne(straightZeroTree, (n) => n.props.id === 'condSlopeInput');
    const straightBankInput = dom.findOne(straightZeroTree, (n) => n.props.id === 'condBankInput');
    expect(straightSlopeInput.disabled).toBe(false);
    expect(straightSlopeInput.value).toBe('0.0');
    expect(straightBankInput.disabled).toBe(true);
    expect(straightBankInput.value).toBe('0.0');

    (straightSlopeInput.props.onFocus as (e: unknown) => void)({ currentTarget: straightSlopeInput });
    straightSlopeInput.value = '6';
    (straightSlopeInput.props.onInput as (e: unknown) => void)({ currentTarget: straightSlopeInput });
    (straightSlopeInput.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: straightSlopeInput,
    });
    expect(straightZeroSpies.updateBoundary).toHaveBeenCalledWith({ slopeDeg: 6 });

    const { store: straightDirtyBankStore, spies: straightDirtyBankSpies } = createMockStore({
      leftBenchMode: 'excitation',
      boundaryOverrides: { speedKph: 240, targetLatG: 0, slopeDeg: 6, bankDeg: 4.5 },
    });
    const straightDirtyTree = dom.renderWithStore(straightDirtyBankStore, () => BottomLeftBench());
    const dirtyBankInput = dom.findOne(straightDirtyTree, (n) => n.props.id === 'condBankInput');
    const slopedStraightInput = dom.findOne(straightDirtyTree, (n) => n.props.id === 'condSlopeInput');
    expect(slopedStraightInput.disabled).toBe(false);
    expect(slopedStraightInput.value).toBe('6.0');
    expect(dirtyBankInput.disabled).toBe(false);
    expect(dirtyBankInput.value).toBe('4.5');

    (dirtyBankInput.props.onFocus as (e: unknown) => void)({ currentTarget: dirtyBankInput });
    dirtyBankInput.value = '0';
    (dirtyBankInput.props.onInput as (e: unknown) => void)({ currentTarget: dirtyBankInput });
    (dirtyBankInput.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: dirtyBankInput,
    });
    expect(straightDirtyBankSpies.updateBoundary).toHaveBeenCalledWith({ bankDeg: 0 });

    const { store: cornerZeroStore } = createMockStore({
      leftBenchMode: 'excitation',
      boundaryOverrides: { speedKph: 180, targetLatG: 1.6, slopeDeg: 0, bankDeg: 0 },
    });
    const cornerZeroTree = dom.renderWithStore(cornerZeroStore, () => BottomLeftBench());
    expect(dom.findOne(cornerZeroTree, (n) => n.props.id === 'condSlopeInput').disabled).toBe(true);
    expect(dom.findOne(cornerZeroTree, (n) => n.props.id === 'condBankInput').disabled).toBe(true);

    const { store: cornerDirtyStore, spies: cornerDirtySpies } = createMockStore({
      leftBenchMode: 'excitation',
      boundaryOverrides: { speedKph: 180, targetLatG: 1.6, slopeDeg: -5.5, bankDeg: 3.0 },
    });
    const cornerDirtyTree = dom.renderWithStore(cornerDirtyStore, () => BottomLeftBench());
    const cornerDirtySlope = dom.findOne(cornerDirtyTree, (n) => n.props.id === 'condSlopeInput');
    const cornerDirtyBank = dom.findOne(cornerDirtyTree, (n) => n.props.id === 'condBankInput');
    expect(cornerDirtySlope.disabled).toBe(false);
    expect(cornerDirtySlope.value).toBe('-5.5');
    expect(cornerDirtyBank.disabled).toBe(false);
    expect(cornerDirtyBank.value).toBe('3.0');

    (cornerDirtySlope.props.onFocus as (e: unknown) => void)({ currentTarget: cornerDirtySlope });
    cornerDirtySlope.value = '0';
    (cornerDirtySlope.props.onInput as (e: unknown) => void)({ currentTarget: cornerDirtySlope });
    (cornerDirtySlope.props.onKeyDown as (e: unknown) => void)({
      key: 'Enter',
      shiftKey: false,
      preventDefault: vi.fn(),
      currentTarget: cornerDirtySlope,
    });
    expect(cornerDirtySpies.updateBoundary).toHaveBeenCalledWith({ slopeDeg: 0 });

    const { store: importedDirtyStore } = createMockStore({
      leftBenchMode: 'excitation',
      sourceKind: 'imported-file',
      boundaryOverrides: { speedKph: 180, targetLatG: 1.6, slopeDeg: 5.0, bankDeg: -2.5 },
    });
    const importedDirtyTree = dom.renderWithStore(importedDirtyStore, () => BottomLeftBench());
    const importedSlope = dom.findOne(importedDirtyTree, (n) => n.props.id === 'condSlopeInput');
    const importedBank = dom.findOne(importedDirtyTree, (n) => n.props.id === 'condBankInput');
    expect(importedSlope.disabled).toBe(true);
    expect(importedSlope.value).toBe('5.0');
    expect(importedBank.disabled).toBe(true);
    expect(importedBank.value).toBe('-2.5');

    const { store: staticSlopedStore, spies: staticSlopedSpies } = createMockStore({
      leftBenchMode: 'excitation',
      boundaryOverrides: { speedKph: 0, targetLatG: 0, slopeDeg: 6.0, bankDeg: 4.0 },
    });
    const staticSlopedTree = dom.renderWithStore(staticSlopedStore, () => BottomLeftBench());
    const straightBtn = dom.findOne(staticSlopedTree, (n) => n.props.id === 'btnModeStraight');
    const cornerBtn = dom.findOne(staticSlopedTree, (n) => n.props.id === 'btnModeFlatCorner');
    (straightBtn.props.onClick as () => void)();
    expect(staticSlopedSpies.updateBoundary).toHaveBeenLastCalledWith({
      speedKph: 240,
      targetLatG: 0,
      bankDeg: 0,
    });
    (cornerBtn.props.onClick as () => void)();
    expect(staticSlopedSpies.updateBoundary).toHaveBeenLastCalledWith({
      speedKph: 180,
      targetLatG: 1.6,
      slopeDeg: 0,
      bankDeg: 0,
    });
  });
});
