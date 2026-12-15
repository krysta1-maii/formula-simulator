import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRoot, createSignal, type JSX } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  SUBSYSTEM_REGISTRY,
  createDefaultCameraPoseSnapshot,
  createFeasibleReport,
  type EpisodeStatus,
  type EpisodeTrackDataV2,
  type FeasibilityReportV1,
  type PiecewiseCurveV1,
  type SubsystemId,
} from '@fs01/protocol';
import {
  SKETCH_PLATE_REGISTRY,
  WorkstationContext,
  type WorkstationStore,
} from '../src/domain/workstation';
import {
  BottomLeftBench,
  shouldRevealLockedSuspensionCard,
  shouldSurfaceFieldUnderFilter,
} from '../src/ui/components/BottomLeftBench';
import {
  CarpetSweepWorkspace,
  commitSweepRangeInput,
  handleSweepRangeKeyDown,
} from '../src/ui/components/CarpetSweepWorkspace';
import {
  FanCurveEditor,
  createFanCurveDragController,
  type KeyframeDragPreview,
} from '../src/ui/components/FanCurveEditor';
import { RigStagePane } from '../src/ui/components/RigStagePane';
import { RightOscilloscopeColumn } from '../src/ui/components/RightOscilloscopeColumn';
import {
  TimelineTransportBar,
  createTimelineScrubController,
  resolveTimelineTrackBounds,
} from '../src/ui/components/TimelineTransportBar';
import {
  TopInstrumentBar,
  createEscapeDismissHandler,
} from '../src/ui/components/TopInstrumentBar';
import {
  clearHighlightedParamPath,
  jumpToParameterPath,
} from '../src/ui/components/param-metadata';
import { resolvePathToJumpTarget } from '../src/ui/components/viewport-labels';
import { createAxisResizeDrag } from '../src/ui/hooks/resize-drag';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKSTATION_CSS_PATH = resolve(HERE, '../src/ui/styles/workstation.css');

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  value: string;
  disabled: boolean;
  inert: boolean;
  tabIndex: number | undefined;
  capturedPointers: number[];
  releasedPointers: number[];
  rect: { left: number; top: number; width: number; height: number };
  readonly clientWidth: number;
  readonly clientHeight: number;
  contains: (target: unknown) => boolean;
  setPointerCapture: (id: number) => void;
  releasePointerCapture: (id: number) => void;
  hasPointerCapture: (id: number) => boolean;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
}

const pendingDisposers: Array<() => void> = [];

function createDomRuntime() {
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
      tabIndex: typeof props.tabIndex === 'number' ? props.tabIndex : undefined,
      capturedPointers: [],
      releasedPointers: [],
      rect: { left: 0, top: 0, width: 540, height: 196 },
      get clientWidth() {
        return node.rect.width;
      },
      get clientHeight() {
        return node.rect.height;
      },
      contains(target: unknown) {
        return target === node;
      },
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
    pred: (n: TestDomNode, ancestors: readonly TestDomNode[]) => boolean,
    ancestors: TestDomNode[] = [],
    out: TestDomNode[] = [],
  ): TestDomNode[] => {
    if (!root) return out;
    if (typeof root === 'function') {
      return findAll((root as () => unknown)(), pred, ancestors, out);
    }
    if (Array.isArray(root)) {
      for (const item of root) findAll(item, pred, ancestors, out);
      return out;
    }
    if (typeof root === 'object' && 'tag' in (root as Record<string, unknown>)) {
      const node = root as TestDomNode;
      if (pred(node, ancestors)) out.push(node);
      ancestors.push(node);
      for (const child of node.children) {
        if (typeof child !== 'string') findAll(child, pred, ancestors, out);
      }
      ancestors.pop();
    }
    return out;
  };

  const textOf = (root: unknown): string => {
    if (!root) return '';
    if (typeof root === 'function') return textOf((root as () => unknown)());
    if (typeof root === 'string') return root;
    if (Array.isArray(root)) return root.map(textOf).join('');
    if (typeof root === 'object' && 'children' in (root as Record<string, unknown>)) {
      return ((root as TestDomNode).children).map(textOf).join('');
    }
    return '';
  };

  return {
    install,
    findAll,
    textOf,
    findOne: (root: unknown, pred: (n: TestDomNode, ancestors: readonly TestDomNode[]) => boolean): TestDomNode => {
      const matches = findAll(root, pred);
      if (matches.length === 0) throw new Error('Expected matching DOM node');
      return matches[0]!;
    },
    renderWithStore: (store: WorkstationStore, renderFn: () => unknown): unknown => {
      let result: unknown = null;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        result = WorkstationContext.Provider({
          value: store,
          get children() {
            return renderFn() as JSX.Element;
          },
        });
      });
      return result;
    },
  };
}

function makeTrack(overrides: Partial<EpisodeTrackDataV2> = {}): EpisodeTrackDataV2 {
  return {
    id: overrides.id ?? 'primary',
    label: overrides.label ?? '原厂基准',
    sampleCount: overrides.sampleCount ?? 401,
    activeExcitationDurationS: overrides.activeExcitationDurationS ?? 1.5,
    totalDurationS: overrides.totalDurationS ?? 4.0,
    terminationKind: overrides.terminationKind ?? 'settled',
    settlingTimeS: overrides.settlingTimeS !== undefined ? overrides.settlingTimeS : 1.2,
    truncatedDistanceM: overrides.truncatedDistanceM ?? null,
    divergedAtSample: overrides.divergedAtSample ?? null,
    failureReason: overrides.failureReason ?? null,
    staticFeatures: null as unknown as EpisodeTrackDataV2['staticFeatures'],
    geometrySnapshot: null as unknown as EpisodeTrackDataV2['geometrySnapshot'],
    summary: null,
    framesF64: new Float64Array(0),
    telemetryF64: new Float64Array(0),
  };
}

interface MockStoreOverrides {
  sourceKind?: 'live' | 'imported-file';
  suspended?: boolean;
  status?: EpisodeStatus;
  workspaceMode?: 'rig' | 'sweep';
  leftBenchMode?: 'setup' | 'excitation';
  activeSetupTab?: SubsystemId | null;
  alignedSetupPresetId?: string | null;
  alignedExcitationPresetId?: string | null;
  comparePresetIds?: readonly string[];
  tracks?: readonly EpisodeTrackDataV2[];
  focusTrackId?: string | null;
  durationS?: number;
  activeExcitationDurationS?: number;
  cursorTimeS?: number;
  cursorSampleIndex?: number;
  baselineA?: { label: string } | null;
  keypoints?: readonly Array<{
    id: string;
    kind: string;
    label: string;
    symbol: string;
    timeSec: number;
    simTimeSec: number;
    color: string;
    detail: string;
  }>[number][];
  departureKind?: 'none' | 'wheel_lock' | 'spin' | 'rollover';
  departureTriggerTimeS?: number | null;
  feasibilityReport?: FeasibilityReportV1;
  roadCurve?: PiecewiseCurveV1;
  boundary?: typeof DEFAULT_BOUNDARY_CONDITION_V1;
  hasSelectedSweepCell?: boolean;
}

function createMockWorkstationStore(overrides: MockStoreOverrides = {}) {
  let wsMode: 'rig' | 'sweep' = overrides.workspaceMode ?? 'rig';
  let benchMode: 'setup' | 'excitation' = overrides.leftBenchMode ?? 'setup';
  let activeSetupTab: SubsystemId | null = overrides.activeSetupTab !== undefined
    ? overrides.activeSetupTab
    : 'chassisAndDrivetrain';
  let cursorTimeS = overrides.cursorTimeS ?? 0;
  let durationS = overrides.durationS ?? 4.0;
  const tracks = overrides.tracks ?? [makeTrack()];
  const focusTrackId = overrides.focusTrackId ?? tracks[0]?.id ?? null;
  const focusedTrack = tracks.find((t) => t.id === focusTrackId) ?? tracks[0] ?? null;
  const suspended = overrides.suspended ?? false;
  const sourceKind = overrides.sourceKind ?? 'live';
  const comparePresetIds = overrides.comparePresetIds ?? [];

  const roadCurve: PiecewiseCurveV1 = overrides.roadCurve ?? {
    keyframes: [
      { x: 0, y: 0 },
      { x: 1, y: 20 },
      { x: 2, y: 0 },
    ],
    segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
  };

  const spies = {
    setWorkspaceMode: vi.fn((mode: 'rig' | 'sweep') => {
      wsMode = mode;
    }),
    setLeftBenchMode: vi.fn((mode: 'setup' | 'excitation') => {
      benchMode = mode;
    }),
    showToast: vi.fn(),
    applySetupPreset: vi.fn(),
    applyExcitationPreset: vi.fn(),
    openSetupTab: vi.fn((id: SubsystemId) => {
      activeSetupTab = id;
    }),
    toggleComparePreset: vi.fn(),
    setDeltaMode: vi.fn(),
    seekAndPause: vi.fn(),
    seekTime: vi.fn((t: number) => {
      cursorTimeS = t;
    }),
    jumpToFlag: vi.fn(),
    pause: vi.fn(),
    applySweepCell: vi.fn(async () => {}),
    setSweepXRange: vi.fn(),
    setSweepYRange: vi.fn(),
    moveKeyframe: vi.fn(),
    updateBoundary: vi.fn(),
  };

  const presets = [
    { id: 'baseline', name: '原厂基准' },
    { id: 'soft_wet', name: '湿滑柔韧' },
    { id: 'qualifying', name: '排位低趴' },
  ];

  const report = overrides.feasibilityReport ?? createFeasibleReport();

  const camera = {
    poseSnapshot: () => createDefaultCameraPoseSnapshot(),
    projection: () => 'perspective',
    goalProjection: () => 'perspective',
    anchorStates: () => ({}),
    alignedAnchorId: () => null,
    transitioningAnchorId: () => null,
    dragging: () => false,
    transitioning: () => false,
    driveToAnchor: vi.fn(),
    setProjection: vi.fn(),
  };

  const overlays = {
    overlays: () => DEFAULT_SCENE_OVERLAYS,
    toggleOverlay: vi.fn(),
  };

  const store = {
    workspaceMode: () => wsMode,
    setWorkspaceMode: spies.setWorkspaceMode,
    leftBenchMode: () => benchMode,
    setLeftBenchMode: spies.setLeftBenchMode,
    capabilities: () => ({ nativeFileDialog: false, nativeSweep: false, nativeParquetExport: false }),
    toastMessage: () => null,
    showToast: spies.showToast,
    bootError: () => null,
    selfTestOpen: () => false,
    setSelfTestOpen: vi.fn(),
    selfTestLoading: () => false,
    selfTestReport: () => null,
    selfTestError: () => null,
    runSelfTests: vi.fn(async () => null),
    exportPoster: vi.fn(async () => null),
    camera,
    overlays,
    physics: {
      input: () => ({
        vehicle: DEFAULT_VEHICLE_SPEC_V1,
        setup: DEFAULT_SETUP_V1,
        boundary: overrides.boundary ?? DEFAULT_BOUNDARY_CONDITION_V1,
        excitation: {
          domain: 'time_t',
          span: 2.0,
          road: { dispatchMode: 'all', curves: [roadCurve, roadCurve, roadCurve, roadCurve] },
        },
      }),
      vehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      setup: () => DEFAULT_SETUP_V1,
      boundary: () => overrides.boundary ?? DEFAULT_BOUNDARY_CONDITION_V1,
      excitation: () => ({
        domain: 'time_t' as const,
        span: 2.0,
        road: { dispatchMode: 'all' as const, curves: [roadCurve, roadCurve, roadCurve, roadCurve] as const },
      }),
      feasibilityReport: () => report,
      suspended: () => suspended,
      mode: () => (durationS > 0 ? 'dynamic_episode' : 'steady_trim'),
      status: () => overrides.status ?? (suspended ? 'infeasible' : 'ready'),
      progress: () => 1,
      solvedSampleCount: () => focusedTrack?.sampleCount ?? 0,
      totalSampleCount: () => focusedTrack?.sampleCount ?? 0,
      episodeEpoch: () => 1,
      failureReason: () => null,
      tracks: () => tracks,
      bundle: () => null,
      staticFeatures: () => null,
      sourceKind: () => sourceKind,
      importedFileName: () => (sourceKind === 'imported-file' ? 'demo.fs01replay' : null),
      alignedSetupPresetId: () =>
        overrides.alignedSetupPresetId !== undefined ? overrides.alignedSetupPresetId : 'baseline',
      alignedExcitationPresetId: () =>
        overrides.alignedExcitationPresetId !== undefined ? overrides.alignedExcitationPresetId : 'baseline',
      getSliceForPath: () => null,
      cloneImportedToEditable: vi.fn(),
      exitImportedFile: vi.fn(),
    },
    playback: {
      mode: () => 'paused',
      cursorTimeS: () => cursorTimeS,
      cursorSampleIndex: () => overrides.cursorSampleIndex ?? Math.round(cursorTimeS * 100),
      durationS: () => durationS,
      activeExcitationDurationS: () => overrides.activeExcitationDurationS ?? 1.5,
      sampleCount: () => Math.round(durationS * 100) + 1,
      loop: () => false,
      rate: () => 1,
      focusTrackId: () => focusTrackId,
      focusedTrackDurationS: () => focusedTrack?.totalDurationS ?? durationS,
      focusedTrackActiveDurationS: () => focusedTrack?.activeExcitationDurationS ?? 1.5,
      focusedTrackSampleCount: () => focusedTrack?.sampleCount ?? 0,
      isCursorPastFocusedTrackEnd: () =>
        Boolean(focusedTrack && cursorTimeS > focusedTrack.totalDurationS + 1e-6),
      suspended: () => suspended,
      isStartAligned: () => cursorTimeS <= 1e-6,
      isFlagAligned: () => false,
      play: vi.fn(() => true),
      pause: spies.pause,
      togglePlay: vi.fn(),
      resetToStart: vi.fn(),
      step: vi.fn(),
      seekTime: spies.seekTime,
      seekSample: vi.fn(),
      seekAndPause: spies.seekAndPause,
      setLoop: vi.fn(),
      setRate: vi.fn(),
      setFocusTrack: vi.fn(),
    },
    viewport: {
      camera,
      overlays,
      displayPreferences: () => ({ units: 'N' }),
      graphicsPanelOpen: () => false,
      toggleGraphicsPanel: vi.fn(),
      activeBackend: () => 'webgl2',
      mounted: () => true,
      presentationState: () => 'presenting',
      presentationCause: () => null,
      presentationUnveiling: () => false,
      presenting: () => true,
      retryPresentation: vi.fn(),
      suspended: () => suspended,
      hoveredSubsystem: () => null,
      selectedSubsystem: () => null,
      vehicleSummaryOpen: () => false,
      layersPopoverOpen: () => false,
      toggleVehicleSummary: vi.fn(),
      toggleLayersPopover: vi.fn(),
      setVehicleSummaryOpen: vi.fn(),
      setLayersPopoverOpen: vi.fn(),
      mountViewport: vi.fn(async () => {}),
      unmountViewport: vi.fn(),
      hoverAt: vi.fn(),
      pickAt: vi.fn(),
      clearHover: vi.fn(),
    },
    setupTabs: {
      vehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      setup: () => DEFAULT_SETUP_V1,
      baselineVehicle: () => DEFAULT_VEHICLE_SPEC_V1,
      baselineSetup: () => DEFAULT_SETUP_V1,
      openTabs: () => (activeSetupTab ? [activeSetupTab] : []),
      activeTab: () => activeSetupTab,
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
      alignedPresetId: () =>
        overrides.alignedSetupPresetId !== undefined ? overrides.alignedSetupPresetId : 'baseline',
      openTab: spies.openSetupTab,
      activateTab: vi.fn(),
      closeTab: vi.fn(),
      updateVehicleField: vi.fn(),
      updateSetupField: vi.fn(),
      resetSubsystem: vi.fn(),
      applyPreset: spies.applySetupPreset,
      savePreset: vi.fn(() => ({ persisted: true })),
      getSketchPlate: (id: SubsystemId) => SKETCH_PLATE_REGISTRY[id],
      getSketchState: () => ({ mode: 'placeholder', reason: null }),
      reportSketchVideoError: vi.fn(),
    },
    excitationTabs: {
      boundary: () => overrides.boundary ?? DEFAULT_BOUNDARY_CONDITION_V1,
      excitation: () => ({
        domain: 'time_t' as const,
        span: 2.0,
        road: { dispatchMode: 'all' as const, curves: [roadCurve, roadCurve, roadCurve, roadCurve] as const },
      }),
      openTabs: () => ['road'],
      activeTab: () => 'road',
      preview: () => null,
      presets: () => presets,
      alignedPresetId: () =>
        overrides.alignedExcitationPresetId !== undefined ? overrides.alignedExcitationPresetId : 'baseline',
      isExcitationActive: () => true,
      updateBoundary: spies.updateBoundary,
      setDomain: vi.fn(),
      setSpan: vi.fn(),
      openDimension: vi.fn(),
      activateDimension: vi.fn(),
      closeDimension: vi.fn(),
      setRoadDispatchMode: vi.fn(),
      setGripDispatchMode: vi.fn(),
      getCurve: () => roadCurve,
      addKeyframe: vi.fn(),
      moveKeyframe: spies.moveKeyframe,
      deleteKeyframe: vi.fn(),
      setSegment: vi.fn(),
      applyModalHammerPulse: vi.fn(),
      clearExcitation: vi.fn(),
      applyPreset: spies.applyExcitationPreset,
      savePreset: vi.fn(() => ({ persisted: true })),
    },
    oscilloscopeStack: {
      lanes: () => [{ id: 'lane-1', channelGroup: 'loads' }],
      laneSnapshots: () => [],
      sharedViewport: () => ({ viewStartSec: 0, viewWindowSec: durationS }),
      suspended: () => suspended,
      caliperRange: () => null,
      caliperStatsByLane: () => ({}),
      alignToTrigger: () => false,
      deltaMode: () => ({ enabled: false }),
      comparePresetIds: () => comparePresetIds,
      compareResults: () => [],
      keypoints: () => overrides.keypoints ?? [],
      departureDiagnosis: () => ({
        kind: overrides.departureKind ?? 'none',
        reason: overrides.departureKind && overrides.departureKind !== 'none' ? '后轮抱死侧滑' : '',
        triggerTimeS: overrides.departureTriggerTimeS ?? null,
      }),
      bottomWidgetMode: () => 'frictionCircles',
      frictionState: () => null,
      ggSnapshot: () => null,
      baselineA: () => overrides.baselineA ?? null,
      busyIo: () => false,
      toggleComparePreset: spies.toggleComparePreset,
      setDeltaMode: spies.setDeltaMode,
      setCaliperRange: vi.fn(),
      clearCaliper: vi.fn(),
      jumpToFlag: spies.jumpToFlag,
      clearPresetCompare: vi.fn(),
      addLane: vi.fn(),
      removeLane: vi.fn(),
      setLaneChannelGroup: vi.fn(),
      setAlignToTrigger: vi.fn(),
      zoomIn: vi.fn(),
      zoomOut: vi.fn(),
      resetView: vi.fn(),
      setBottomWidgetMode: vi.fn(),
      mountLaneCanvas: vi.fn(() => () => {}),
      mountFrictionCanvas: vi.fn(() => () => {}),
      mountGgCanvas: vi.fn(() => () => {}),
      exportReplayFile: vi.fn(async () => null),
      importReplayFile: vi.fn(async () => null),
      openNativeReplayFile: vi.fn(async () => null),
    },
    sweep: {
      hasNativeSweep: false,
      hasNativeParquetExport: false,
      axesCatalog: [
        { path: 'setup.torsionRateF', label: '前扭杆', unit: 'N·m/rad', min: 500, max: 3600, step: 10, precision: 0 },
        { path: 'setup.torsionRateR', label: '后扭杆', unit: 'N·m/rad', min: 500, max: 3800, step: 10, precision: 0 },
      ],
      metricCatalog: {
        cplvN: { id: 'cplvN', label: '载荷波动 CPLV', unit: 'N', precision: 1 },
      },
      metricIds: ['cplvN'],
      maneuverPresets: [{ id: 'kerb_hit', label: '路肩冲击' }],
      gridPresets: [{ id: '5x5', label: '5×5' }],
      xAxisPath: () => 'setup.torsionRateF',
      yAxisPath: () => 'setup.torsionRateR',
      xMin: () => 800,
      xMax: () => 2400,
      yMin: () => 900,
      yMax: () => 2600,
      maneuverId: () => 'kerb_hit',
      metricId: () => 'cplvN',
      gridPresetId: () => '5x5',
      colormap: () => 'viridis',
      status: () => 'completed',
      completedCells: () => 25,
      totalCells: () => 25,
      elapsedMs: () => 120,
      stale: () => false,
      errorMessage: () => null,
      hasResult: () => true,
      exportingParquet: () => false,
      applyingCell: () => false,
      selectedCell: () => (overrides.hasSelectedSweepCell ? { ix: 2, iy: 2 } : null),
      hoverCell: () => null,
      viewport: () => ({ minVal: 100, maxVal: 500 }),
      getCellInfo: (ix: number, iy: number) => ({ ix, iy, xValue: 1600, yValue: 1750, value: 245 }),
      setXAxis: vi.fn(),
      setYAxis: vi.fn(),
      setXRange: spies.setSweepXRange,
      setYRange: spies.setSweepYRange,
      setManeuver: vi.fn(),
      setGridSize: vi.fn(),
      setMetric: vi.fn(),
      setColormap: vi.fn(),
      startSweep: vi.fn(async () => {}),
      cancelSweep: vi.fn(async () => {}),
      exportParquet: vi.fn(async () => {}),
      applyCell: spies.applySweepCell,
      mountCanvas: vi.fn(() => () => {}),
    },
  } as unknown as WorkstationStore;

  return { store, spies };
}

describe('v0.11.1 Web UI interactive contracts, accessibility, and DOM regressions', () => {
  afterEach(() => {
    while (pendingDisposers.length > 0) {
      pendingDisposers.pop()?.();
    }
    clearHighlightedParamPath();
    vi.unstubAllGlobals();
  });

  it('V-P1-08: disables preset dropdowns, compare presets, and sweep apply-cell during imported-file readonly replay', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: roStore, spies: roSpies } = createMockWorkstationStore({
      sourceKind: 'imported-file',
      hasSelectedSweepCell: true,
    });

    const topTree = dom.renderWithStore(roStore, () => TopInstrumentBar());
    const tuningSelect = dom.findOne(topTree, (n) => n.props.id === 'tuningPresetSelect');
    const excSelect = dom.findOne(topTree, (n) => n.props.id === 'excitationPresetSelect');
    expect(tuningSelect.disabled).toBe(true);
    expect(excSelect.disabled).toBe(true);
    (tuningSelect.props.onChange as (e: unknown) => void)({ currentTarget: { value: 'soft_wet' } });
    (excSelect.props.onChange as (e: unknown) => void)({ currentTarget: { value: 'soft_wet' } });
    expect(roSpies.applySetupPreset).not.toHaveBeenCalled();
    expect(roSpies.applyExcitationPreset).not.toHaveBeenCalled();

    const oscTree = dom.renderWithStore(roStore, () => RightOscilloscopeColumn());
    const compareBtns = dom.findAll(oscTree, (n) => typeof n.props['data-compare-preset'] === 'string');
    expect(compareBtns.length).toBeGreaterThan(0);
    for (const btn of compareBtns) {
      expect(btn.disabled).toBe(true);
      (btn.props.onClick as () => void)();
    }
    expect(roSpies.toggleComparePreset).not.toHaveBeenCalled();

    const sweepTree = dom.renderWithStore(roStore, () => CarpetSweepWorkspace());
    const applyBtn = dom.findOne(sweepTree, (n) => n.props.id === 'btnSweepApplyCell');
    expect(applyBtn.disabled).toBe(true);
    (applyBtn.props.onClick as () => void)();
    expect(roSpies.applySweepCell).not.toHaveBeenCalled();

    const { store: liveStore } = createMockWorkstationStore({
      sourceKind: 'live',
      hasSelectedSweepCell: true,
    });
    const liveTop = dom.renderWithStore(liveStore, () => TopInstrumentBar());
    expect(dom.findOne(liveTop, (n) => n.props.id === 'tuningPresetSelect').disabled).toBe(false);
    const liveSweep = dom.renderWithStore(liveStore, () => CarpetSweepWorkspace());
    expect(dom.findOne(liveSweep, (n) => n.props.id === 'btnSweepApplyCell').disabled).toBe(false);
  });

  it('V-P1-10: CarpetSweepWorkspace range inputs revert empty string without committing 0/min', () => {
    const dom = createDomRuntime();
    dom.install();
    const { store, spies } = createMockWorkstationStore();
    const tree = dom.renderWithStore(store, () => CarpetSweepWorkspace());

    const xMinInput = dom.findOne(tree, (n) => n.props.id === 'sweepXMin');
    const yMaxInput = dom.findOne(tree, (n) => n.props.id === 'sweepYMax');

    xMinInput.value = '';
    (xMinInput.props.onChange as (e: unknown) => void)({ currentTarget: xMinInput });
    expect(spies.setSweepXRange).not.toHaveBeenCalled();
    expect(xMinInput.value).toBe('800');

    yMaxInput.value = '   ';
    const prevent = vi.fn();
    handleSweepRangeKeyDown(
      { key: 'ArrowDown', preventDefault: prevent, currentTarget: yMaxInput } as unknown as KeyboardEvent & {
        currentTarget: Pick<HTMLInputElement, 'value'>;
      },
      2600,
    );
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(yMaxInput.value).toBe('2600');

    const applyValid = vi.fn();
    expect(commitSweepRangeInput({ value: '' }, 800, applyValid)).toBe(false);
    expect(applyValid).not.toHaveBeenCalled();
    expect(commitSweepRangeInput({ value: '1200' }, 800, applyValid)).toBe(true);
    expect(applyValid).toHaveBeenCalledWith(1200);
  });

  it('V-P1-11: FanCurveEditor captures pointer on stable outer <svg> and commits drag released outside canvas without locking', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store, spies } = createMockWorkstationStore();
    const tree = dom.renderWithStore(store, () => FanCurveEditor({ dimension: 'road' }));

    const svgNode = dom.findOne(tree, (n) => n.props.id === 'fanCurveSvg');
    const handleNode = dom.findOne(tree, (n) => n.props['data-kf-index'] === 1);

    (handleNode.props.onPointerDown as (e: unknown) => void)({
      button: 0,
      pointerId: 42,
      clientX: 100,
      clientY: 80,
      stopPropagation: vi.fn(),
      currentTarget: handleNode,
    });
    expect(svgNode.capturedPointers).toEqual([]);
    expect(handleNode.capturedPointers).toEqual([]);

    (svgNode.props.onPointerMove as (e: unknown) => void)({
      pointerId: 42,
      clientX: 101,
      clientY: 81,
    });
    expect(svgNode.capturedPointers).toEqual([]);

    (svgNode.props.onPointerMove as (e: unknown) => void)({
      pointerId: 42,
      clientX: 105,
      clientY: 80,
    });
    expect(svgNode.capturedPointers).toEqual([42]);
    expect(handleNode.capturedPointers).toEqual([]);

    (svgNode.props.onPointerCancel as (e: unknown) => void)({ pointerId: 42 });
    expect(svgNode.capturedPointers).toEqual([]);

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
      pointerId: 11,
      clientX: 100,
      clientY: 80,
      stopPropagation: vi.fn(),
    } as unknown as PointerEvent);
    expect(svgEl.captured.has(11)).toBe(false);
    expect(draggingIdx()).toBeNull();
    expect(selectedKf()).toBe(1);
    expect(selectedSeg()).toBe(1);

    ctrl.handleSvgPointerMove({ pointerId: 11, clientX: 600, clientY: -50 } as unknown as PointerEvent);
    expect(svgEl.captured.has(11)).toBe(true);
    expect(draggingIdx()).toBe(1);
    expect(dragPreview()).toEqual({ index: 1, x: 2, y: 100 });
    expect(committed).not.toHaveBeenCalled();

    ctrl.handleSvgPointerUp({ button: 0, pointerId: 11 } as unknown as PointerEvent);
    expect(committed).toHaveBeenCalledWith(1, 2, 100);
    expect(draggingIdx()).toBeNull();
    expect(dragPreview()).toBeNull();
    expect(svgEl.captured.has(11)).toBe(false);

    ctrl.handleHandlePointerDown(1, {
      button: 0,
      pointerId: 12,
      clientX: 50,
      clientY: 50,
      stopPropagation: vi.fn(),
    } as unknown as PointerEvent);
    expect(svgEl.captured.has(12)).toBe(false);
    ctrl.handleSvgPointerMove({ pointerId: 12, clientX: 100, clientY: 50 } as unknown as PointerEvent);
    expect(svgEl.captured.has(12)).toBe(true);
    expect(draggingIdx()).toBe(1);
    ctrl.handleSvgPointerCancel({ pointerId: 12 } as unknown as PointerEvent);
    expect(committed).toHaveBeenCalledTimes(1);
    expect(draggingIdx()).toBeNull();
    expect(svgEl.captured.has(12)).toBe(false);
    expect(spies.moveKeyframe).not.toHaveBeenCalled();
  });

  it('V-P1-13: distinguishes pending single-preset compare state and uneven multi-track truncation bounds in TimelineTransportBar', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: pendingStore } = createMockWorkstationStore({
      comparePresetIds: ['baseline'],
      tracks: [makeTrack({ id: 'primary', totalDurationS: 4.0 })],
    });
    const pendingOsc = dom.renderWithStore(pendingStore, () => RightOscilloscopeColumn());
    const group = dom.findOne(pendingOsc, (n) => n.props.id === 'presetCheckGroup');
    expect(group.props['data-compare-active']).toBe('false');
    expect(group.props['data-compare-state']).toBe('pending');
    expect(dom.findAll(pendingOsc, (n) => n.props.id === 'comparePendingHint')).toHaveLength(1);
    expect(dom.findAll(pendingOsc, (n) => typeof n.props['data-osc-focus-track'] === 'string')).toHaveLength(0);

    const longTrack = makeTrack({
      id: 'baseline',
      label: '原厂基准',
      totalDurationS: 4.0,
      activeExcitationDurationS: 1.5,
      settlingTimeS: 1.2,
      terminationKind: 'settled',
    });
    const earlyShortTrack = makeTrack({
      id: 'soft_wet',
      label: '湿滑柔韧',
      sampleCount: 181,
      totalDurationS: 1.8,
      activeExcitationDurationS: 1.2,
      settlingTimeS: 0.4,
      terminationKind: 'departed_cutoff',
    });

    const bounds = resolveTimelineTrackBounds({
      globalDurationS: 4.0,
      globalActiveDurationS: 1.5,
      focusedTrackDurationS: 1.8,
      focusedTrackActiveDurationS: 1.2,
      focusedTrackSettlingTimeS: 0.4,
      cursorTimeS: 2.6,
      isCompareMode: true,
    });
    expect(bounds.isFocusedTruncated).toBe(true);
    expect(bounds.isCursorPastFocusedEnd).toBe(true);
    expect(bounds.focusedEndPct).toBeCloseTo(45, 5);
    expect(bounds.activeZonePct).toBeCloseTo(30, 5);
    expect(bounds.tailZoneWidthPct).toBeCloseTo(15, 5);
    expect(bounds.settlingMarker?.markerTimeS).toBeCloseTo(1.6, 5);
    expect(bounds.settlingMarker?.pct).toBeCloseTo(40, 5);

    const { store: unevenStore } = createMockWorkstationStore({
      comparePresetIds: ['baseline', 'soft_wet'],
      tracks: [longTrack, earlyShortTrack],
      focusTrackId: 'soft_wet',
      durationS: 4.0,
      activeExcitationDurationS: 1.5,
      cursorTimeS: 2.6,
    });
    const barTree = dom.renderWithStore(unevenStore, () => TimelineTransportBar());
    const root = dom.findOne(barTree, (n) => n.props.id === 'timelineTransportBar');
    expect(root.props['data-global-duration-s']).toBe('4.000');
    expect(root.props['data-focused-duration-s']).toBe('1.800');
    expect(root.props['data-focused-truncated']).toBe('true');
    expect(root.props['data-cursor-past-focused-end']).toBe('true');

    const endMarker = dom.findOne(barTree, (n) => n.props['data-focused-end-marker'] === 'true');
    expect(endMarker.props['data-focused-duration-s']).toBe('1.800');
    expect(dom.findAll(barTree, (n) => n.props['data-focused-oob-zone'] === 'true')).toHaveLength(1);

    const settleMarker = dom.findOne(barTree, (n) => n.props.class === 'ttb-settle-marker');
    expect(settleMarker.props['data-marker-time-s']).toBe('1.600');

    const readout = dom.findOne(barTree, (n) => n.props.id === 'transportTimeReadout');
    const readoutText = dom.textOf(readout);
    expect(readoutText).toContain('2.600 / 4.000 s');
    expect(readoutText).toContain('1.80s');
    expect(readoutText).toContain('越界');
  });

  it('UI-P2-3: omits selectable custom option in #benchPresetSelect when already aligned to a preset', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: alignedStore } = createMockWorkstationStore({
      alignedSetupPresetId: 'baseline',
    });
    const alignedTree = dom.renderWithStore(alignedStore, () => BottomLeftBench());
    const alignedSelect = dom.findOne(alignedTree, (n) => n.props.id === 'benchPresetSelect');
    const alignedOptions = dom.findAll(alignedSelect, (n) => n.tag === 'option');
    expect(alignedOptions.some((o) => o.props.value === '')).toBe(false);

    const syntheticTarget = { value: '' };
    (alignedSelect.props.onChange as (e: unknown) => void)({ currentTarget: syntheticTarget });
    expect(syntheticTarget.value).toBe('baseline');

    const { store: customStore } = createMockWorkstationStore({
      alignedSetupPresetId: null,
    });
    const customTree = dom.renderWithStore(customStore, () => BottomLeftBench());
    const customSelect = dom.findOne(customTree, (n) => n.props.id === 'benchPresetSelect');
    const customOptions = dom.findAll(customSelect, (n) => n.tag === 'option');
    expect(customOptions.some((o) => o.props.value === '')).toBe(true);
  });

  it('UI-P2-4: green status pill never seeks to unrelated keypoint, and red/suspended pills switch from sweep to rig first', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: greenStore, spies: greenSpies } = createMockWorkstationStore({
      departureKind: 'none',
      keypoints: [
        {
          id: 'peak-roll',
          kind: 'peak_roll',
          label: '最大侧倾',
          symbol: '▲',
          timeSec: 1.25,
          simTimeSec: 1.25,
          color: '#d99b16',
          detail: '峰值侧倾',
        },
      ],
    });
    const greenTree = dom.renderWithStore(greenStore, () => TopInstrumentBar());
    const greenLamp = dom.findOne(greenTree, (n) => n.props.id === 'departureLamp');
    (greenLamp.props.onClick as () => void)();
    expect(greenSpies.seekAndPause).not.toHaveBeenCalled();
    expect(greenSpies.jumpToFlag).not.toHaveBeenCalled();
    expect(greenSpies.showToast).toHaveBeenCalledWith('当前抓地正常，未检出失控事件');

    const { store: redSweepStore, spies: redSpies } = createMockWorkstationStore({
      workspaceMode: 'sweep',
      departureKind: 'wheel_lock',
      departureTriggerTimeS: 2.1,
      keypoints: [
        {
          id: 'peak-roll',
          kind: 'peak_roll',
          label: '最大侧倾',
          symbol: '▲',
          timeSec: 0.9,
          simTimeSec: 0.9,
          color: '#d99b16',
          detail: '峰值侧倾',
        },
        {
          id: 'dep',
          kind: 'departure',
          label: '失控',
          symbol: '⚠',
          timeSec: 2.1,
          simTimeSec: 2.1,
          color: '#d93829',
          detail: '抱死',
        },
      ],
    });
    const redTree = dom.renderWithStore(redSweepStore, () => TopInstrumentBar());
    const redLamp = dom.findOne(redTree, (n) => n.props.id === 'departureLamp');
    (redLamp.props.onClick as () => void)();
    expect(redSpies.setWorkspaceMode).toHaveBeenCalledWith('rig');
    expect(redSpies.seekAndPause).toHaveBeenCalledWith(2.1);

    const { store: suspSweepStore, spies: suspSpies } = createMockWorkstationStore({
      workspaceMode: 'sweep',
      suspended: true,
      feasibilityReport: {
        feasible: false,
        violations: [
          {
            id: 'front_geom',
            margin: -2.5,
            unit: 'mm',
            message: '前悬几何超限',
            involvedPaths: ['vehicle.frontSuspension.rodLength'],
          },
        ],
        slices: [],
      },
    });
    const suspTree = dom.renderWithStore(suspSweepStore, () => TopInstrumentBar());
    const suspLamp = dom.findOne(suspTree, (n) => n.props.id === 'departureLamp');
    (suspLamp.props.onClick as () => void)();
    expect(suspSpies.setWorkspaceMode).toHaveBeenCalledWith('rig');
    expect(suspSpies.openSetupTab).toHaveBeenCalledWith('chassisAndDrivetrain');
  });

  it('UI-P2-5: recognizes nested Rust suspension paths, sets tabIndex=-1 on locked card, and surfaces highlighted target under onlyChanged', () => {
    const dom = createDomRuntime();
    dom.install();

    const frontTarget = resolvePathToJumpTarget('vehicle.frontSuspension.rodLength');
    const rearTarget = resolvePathToJumpTarget('vehicle.rearSuspension.cartridge.boxY');
    expect(frontTarget).toMatchObject({
      kind: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      label: '前悬机构几何',
    });
    expect(rearTarget).toMatchObject({
      kind: 'setup',
      subsystemId: 'chassisAndDrivetrain',
      label: '后悬机构几何',
    });

    expect(shouldSurfaceFieldUnderFilter(true, false, 'setup.aeroLevel', null)).toBe(false);
    expect(shouldSurfaceFieldUnderFilter(true, false, 'setup.aeroLevel', 'setup.aeroLevel')).toBe(true);
    expect(shouldRevealLockedSuspensionCard(true, true, null)).toBe(false);
    expect(shouldRevealLockedSuspensionCard(true, true, 'vehicle.frontSuspension.rodLength')).toBe(true);

    const { store } = createMockWorkstationStore({
      activeSetupTab: 'chassisAndDrivetrain',
    });
    jumpToParameterPath(store, 'vehicle.frontSuspension.rodLength');

    const benchTree = dom.renderWithStore(store, () => BottomLeftBench());
    const lockedCard = dom.findOne(benchTree, (n) => n.props.id === 'lockedSuspensionGeometryCard');
    expect(lockedCard.tabIndex).toBe(-1);
    expect(String(lockedCard.props.class)).toContain('is-highlighted');
  });

  it('UI-P2-6: restores initial position on pointercancel in TimelineTransportBar and resize-drag instead of committing 0', () => {
    let cursorTime = 1.5;
    const seekCalls: number[] = [];
    const [scrubbing, setScrubbing] = createSignal(false);
    const trackEl = {
      rect: { left: 0, top: 0, width: 400, height: 18 },
      captured: new Set<number>(),
      getBoundingClientRect() {
        return this.rect;
      },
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

    const scrubCtrl = createTimelineScrubController({
      isDisabled: () => false,
      isPlaying: () => false,
      pause: vi.fn(),
      getDurationS: () => 4.0,
      getCursorTimeS: () => cursorTime,
      seekTime: (t) => {
        cursorTime = t;
        seekCalls.push(t);
      },
      getTrackEl: () => trackEl as unknown as HTMLDivElement,
      getScrubbing: scrubbing,
      setScrubbing,
    });

    scrubCtrl.handlePointerDown({
      button: 0,
      pointerId: 5,
      clientX: 250,
      currentTarget: trackEl,
    } as unknown as PointerEvent & { currentTarget: HTMLDivElement });
    expect(cursorTime).toBeCloseTo(2.5, 5);

    scrubCtrl.handlePointerCancel({
      button: 0,
      pointerId: 5,
      clientX: 0,
      currentTarget: trackEl,
    } as unknown as PointerEvent & { currentTarget: HTMLDivElement });
    expect(cursorTime).toBeCloseTo(1.5, 5);
    expect(seekCalls[seekCalls.length - 1]).toBeCloseTo(1.5, 5);
    expect(scrubbing()).toBe(false);
    expect(trackEl.captured.has(5)).toBe(false);

    const listeners = new Map<string, Set<(e: unknown) => void>>();
    let rafCb: (() => void) | null = null;
    vi.stubGlobal('window', {
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: (e: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
    });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafCb = cb;
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {
      rafCb = null;
    });

    let width = 320;
    const updates: number[] = [];
    createRoot((dispose) => {
      const drag = createAxisResizeDrag({
        axis: 'x',
        getStartValue: () => width,
        computeValue: (startVal, startX, curX) => Math.max(260, Math.min(420, startVal + (curX - startX))),
        onUpdate: (next) => {
          width = next;
          updates.push(next);
        },
      });

      drag.onPointerDown({
        button: 0,
        pointerType: 'mouse',
        pointerId: 9,
        clientX: 300,
        preventDefault: vi.fn(),
        currentTarget: null,
      } as unknown as PointerEvent);
      expect(drag.dragging()).toBe(true);

      for (const fn of listeners.get('pointermove') ?? []) {
        fn({ pointerId: 9, clientX: 360 });
      }
      if (rafCb) (rafCb as () => void)();
      expect(width).toBe(380);

      for (const fn of listeners.get('pointercancel') ?? []) {
        fn({ pointerId: 9, clientX: 0 });
      }
      expect(width).toBe(320);
      expect(updates[updates.length - 1]).toBe(320);
      expect(drag.dragging()).toBe(false);
      dispose();
    });
  });

  it('UI-P2-7: .rig-macro-popover specifies max-height and overflow-y: auto so top items stay reachable', () => {
    const css = readFileSync(WORKSTATION_CSS_PATH, 'utf8');
    const ruleMatch = css.match(/\.rig-macro-popover\s*\{([^}]*)\}/);
    expect(ruleMatch).not.toBeNull();
    const body = ruleMatch![1]!;
    expect(body).toMatch(/max-height\s*:/);
    expect(body).toMatch(/overflow-y\s*:\s*auto\b/);
  });

  it('UI-P2-8: Escape dismiss handler prevents default and stops propagation so App.tsx does not double-close', () => {
    let popoverOpen = true;
    let secondaryLayerOpen = true;
    const onDocKey = createEscapeDismissHandler(() => {
      popoverOpen = false;
    });

    let defaultPrevented = false;
    let propagationStopped = false;
    const event = {
      key: 'Escape',
      get defaultPrevented() {
        return defaultPrevented;
      },
      preventDefault() {
        defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
    } as unknown as KeyboardEvent;

    onDocKey(event);
    expect(popoverOpen).toBe(false);
    expect(defaultPrevented).toBe(true);
    expect(propagationStopped).toBe(true);

    const onWindowKeyLikeApp = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === 'Escape') {
        secondaryLayerOpen = false;
      }
    };
    if (!propagationStopped) {
      onWindowKeyLikeApp(event);
    }
    onWindowKeyLikeApp(event);
    expect(secondaryLayerOpen).toBe(true);
  });

  it('UI-P2-9: disables #btnDeltaMode on single-track without baselineA and sets inert on suspended underlays', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: singleNoBase } = createMockWorkstationStore({
      tracks: [makeTrack()],
      baselineA: null,
      suspended: false,
    });
    const oscSingle = dom.renderWithStore(singleNoBase, () => RightOscilloscopeColumn());
    expect(dom.findOne(oscSingle, (n) => n.props.id === 'btnDeltaMode').disabled).toBe(true);
    expect(dom.findOne(oscSingle, (n) => n.props.id === 'oscBodyUnderlay').inert).toBe(false);

    const { store: singleWithBase } = createMockWorkstationStore({
      tracks: [makeTrack()],
      baselineA: { label: 'Baseline A' },
      suspended: false,
    });
    const oscWithBase = dom.renderWithStore(singleWithBase, () => RightOscilloscopeColumn());
    expect(dom.findOne(oscWithBase, (n) => n.props.id === 'btnDeltaMode').disabled).toBe(false);

    const { store: multiTrack } = createMockWorkstationStore({
      tracks: [makeTrack({ id: 'a' }), makeTrack({ id: 'b' })],
      baselineA: null,
      suspended: false,
    });
    const oscMulti = dom.renderWithStore(multiTrack, () => RightOscilloscopeColumn());
    expect(dom.findOne(oscMulti, (n) => n.props.id === 'btnDeltaMode').disabled).toBe(false);

    const { store: suspendedStore } = createMockWorkstationStore({
      suspended: true,
      feasibilityReport: {
        feasible: false,
        violations: [
          {
            id: 'v1',
            margin: -3,
            unit: 'mm',
            message: '前静平衡压穿',
            involvedPaths: ['setup.rodLengthDeltaMmF'],
          },
        ],
        slices: [],
      },
    });

    const oscSusp = dom.renderWithStore(suspendedStore, () => RightOscilloscopeColumn());
    const oscUnderlay = dom.findOne(oscSusp, (n) => n.props.id === 'oscBodyUnderlay');
    expect(oscUnderlay.inert).toBe(true);
    expect(oscUnderlay.props['aria-hidden']).toBe('true');
    const oscJumpBtns = dom.findAll(
      oscSusp,
      (n, ancestors) =>
        n.props['data-violation-jump'] !== undefined && !ancestors.some((a) => a.inert),
    );
    expect(oscJumpBtns.length).toBeGreaterThan(0);

    const rigSusp = dom.renderWithStore(suspendedStore, () => RigStagePane());
    const rigUnderlay = dom.findOne(rigSusp, (n) => n.props.id === 'rigStageUnderlay');
    expect(rigUnderlay.inert).toBe(true);
    expect(rigUnderlay.props['aria-hidden']).toBe('true');
    const rigJumpBtns = dom.findAll(
      rigSusp,
      (n, ancestors) =>
        n.props['data-violation-jump'] !== undefined && !ancestors.some((a) => a.inert),
    );
    expect(rigJumpBtns.length).toBeGreaterThan(0);
  });

  it('PR2-C4: TimelineTransportBar renders #transportTruncatedBadge only when ready, not suspended, and terminationKind is stopped_and_settled', () => {
    const dom = createDomRuntime();
    dom.install();

    const { store: timeoutStore } = createMockWorkstationStore({
      status: 'ready',
      suspended: false,
      durationS: 60.0,
      tracks: [
        makeTrack({
          sampleCount: 6001,
          totalDurationS: 60.0,
          terminationKind: 'global_time_cap',
          settlingTimeS: null,
          truncatedDistanceM: 320.4,
        }),
      ],
    });
    const timeoutTree = dom.renderWithStore(timeoutStore, () => TimelineTransportBar());
    expect(dom.findAll(timeoutTree, (n) => n.props.id === 'transportTruncatedBadge')).toHaveLength(0);
    expect(dom.textOf(dom.findOne(timeoutTree, (n) => n.props.id === 'transportStatusBadge'))).toBe('60s 截断');

    const { store: departedStore } = createMockWorkstationStore({
      status: 'ready',
      suspended: false,
      tracks: [
        makeTrack({
          terminationKind: 'departed_cutoff',
          settlingTimeS: null,
          truncatedDistanceM: 72.5,
        }),
      ],
    });
    const departedTree = dom.renderWithStore(departedStore, () => TimelineTransportBar());
    expect(dom.findAll(departedTree, (n) => n.props.id === 'transportTruncatedBadge')).toHaveLength(0);
    expect(dom.textOf(dom.findOne(departedTree, (n) => n.props.id === 'transportStatusBadge'))).toBe('失控终止');

    const { store: settledWithDistStore } = createMockWorkstationStore({
      status: 'ready',
      suspended: false,
      tracks: [
        makeTrack({
          terminationKind: 'settled',
          truncatedDistanceM: 110.0,
        }),
      ],
    });
    const settledTree = dom.renderWithStore(settledWithDistStore, () => TimelineTransportBar());
    expect(dom.findAll(settledTree, (n) => n.props.id === 'transportTruncatedBadge')).toHaveLength(0);

    const { store: solvingStore } = createMockWorkstationStore({
      status: 'solving',
      suspended: false,
      tracks: [
        makeTrack({
          terminationKind: 'stopped_and_settled',
          truncatedDistanceM: 84.6,
        }),
      ],
    });
    const solvingTree = dom.renderWithStore(solvingStore, () => TimelineTransportBar());
    expect(dom.findAll(solvingTree, (n) => n.props.id === 'transportTruncatedBadge')).toHaveLength(0);

    const { store: suspendedStore } = createMockWorkstationStore({
      status: 'infeasible',
      suspended: true,
      tracks: [
        makeTrack({
          terminationKind: 'stopped_and_settled',
          truncatedDistanceM: 84.6,
        }),
      ],
    });
    const suspendedTree = dom.renderWithStore(suspendedStore, () => TimelineTransportBar());
    expect(dom.findAll(suspendedTree, (n) => n.props.id === 'transportTruncatedBadge')).toHaveLength(0);

    const { store: stoppedWithDistStore } = createMockWorkstationStore({
      status: 'ready',
      suspended: false,
      tracks: [
        makeTrack({
          terminationKind: 'stopped_and_settled',
          truncatedDistanceM: 84.6,
        }),
      ],
    });
    const stoppedWithDistTree = dom.renderWithStore(stoppedWithDistStore, () => TimelineTransportBar());
    const badgeWithDist = dom.findOne(stoppedWithDistTree, (n) => n.props.id === 'transportTruncatedBadge');
    expect(dom.textOf(badgeWithDist)).toBe('刹停截断');
    expect(String(badgeWithDist.props.title)).toContain('84.6 m');

    const { store: stoppedNoDistStore } = createMockWorkstationStore({
      status: 'ready',
      suspended: false,
      tracks: [
        makeTrack({
          terminationKind: 'stopped_and_settled',
          truncatedDistanceM: null,
        }),
      ],
    });
    const stoppedNoDistTree = dom.renderWithStore(stoppedNoDistStore, () => TimelineTransportBar());
    const badgeNoDist = dom.findOne(stoppedNoDistTree, (n) => n.props.id === 'transportTruncatedBadge');
    expect(dom.textOf(badgeNoDist)).toBe('刹停截断');

    const css = readFileSync(WORKSTATION_CSS_PATH, 'utf8');
    const escapeFocusMatch = css.match(/\.suspended-escape-btn:focus-visible\s*\{([^}]*)\}/);
    expect(escapeFocusMatch).not.toBeNull();
    expect(escapeFocusMatch![1]).toMatch(/outline\s*:\s*2px\s+solid\s+var\(--amber\)/);
    expect(escapeFocusMatch![1]).toMatch(/outline-offset\s*:\s*2px/);
  });
});
