import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Suspense, createRoot, createSignal, untrack, type JSX } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_GRAPHICS_SETTINGS,
  DEFAULT_SCENE_OVERLAYS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  STANDARD_CAMERA_ANCHOR_IDS,
  SUBSYSTEM_REGISTRY,
  createDefaultCameraPoseSnapshot,
  createFeasibleReport,
  type BuiltinGraphicsPresetTier,
  type EpisodeBundleV2,
  type EpisodeStatus,
  type GraphicsSettingsV1,
  type SelfTestReport,
  type SubsystemId,
} from '@fs01/protocol';
import type { CarpetCellHover } from '../src/domain/ports/viewport';
import {
  ALL_SWEEP_METRICS,
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_PRESETS,
  SWEEP_METRIC_CATALOG,
} from '../src/domain/sweep/catalog';
import type { SweepStatus } from '../src/domain/sweep/controller';
import {
  SKETCH_PLATE_REGISTRY,
  WorkstationContext,
  createWorkstationSourceModeMachine,
  type WorkstationStore,
  type WorkstationWorkspaceMode,
} from '../src/domain/workstation';
import App from '../src/App';
import { BottomLeftBench } from '../src/ui/components/BottomLeftBench';
import { CarpetSweepWorkspace } from '../src/ui/components/CarpetSweepWorkspace';
import { GraphicsSettingsModal } from '../src/ui/components/GraphicsSettingsModal';
import { RightOscilloscopeColumn } from '../src/ui/components/RightOscilloscopeColumn';
import { SelfTestModal } from '../src/ui/components/SelfTestModal';
import { SketchPlateViewer } from '../src/ui/components/SketchPlateViewer';
import { TimelineTransportBar } from '../src/ui/components/TimelineTransportBar';
import { TopInstrumentBar } from '../src/ui/components/TopInstrumentBar';

const HERE = dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = resolve(HERE, '../src/ui/styles');

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
  readyState: number;
  autoplay: boolean;
  loop: boolean;
  pause: () => void;
  play: () => Promise<void>;
  contains: (target: unknown) => boolean;
}

const pendingDisposers: Array<() => void> = [];

function getClassTokens(node: TestDomNode): string[] {
  const tokens: string[] = [];
  if (typeof node.props.class === 'string') {
    tokens.push(...node.props.class.split(/\s+/).filter(Boolean));
  }
  if (typeof node.props.className === 'string') {
    tokens.push(...node.props.className.split(/\s+/).filter(Boolean));
  }
  if (node.props.classList && typeof node.props.classList === 'object') {
    for (const [cls, active] of Object.entries(node.props.classList as Record<string, unknown>)) {
      if (active) tokens.push(cls);
    }
  }
  return tokens;
}

function hasClass(node: TestDomNode, className: string): boolean {
  return getClassTokens(node).includes(className);
}

function createDomRuntime(options: { readonly videoReadyState?: number } = {}) {
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const docListeners = new Map<string, Set<(e: unknown) => void>>();
  const suspenseFallbacks: unknown[] = [];

  const createNode = (
    tag: string,
    props: Record<string, unknown>,
    children: Array<TestDomChild>,
  ): TestDomNode => {
    const node: TestDomNode = {
      tag,
      props,
      children,
      readyState: tag === 'video' ? (options.videoReadyState ?? 0) : 0,
      autoplay: false,
      loop: false,
      pause: vi.fn(),
      play: vi.fn(() => Promise.resolve()),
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
      if (type === (Suspense as unknown) && props.fallback !== undefined) {
        suspenseFallbacks.push(props.fallback);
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

  const renderStandalone = (renderFn: () => unknown): unknown => {
    let result: unknown;
    let disposeFn: (() => void) | null = null;
    createRoot((dispose) => {
      disposeFn = dispose;
      result = renderFn();
    });
    if (disposeFn) pendingDisposers.push(disposeFn);
    return result;
  };

  const renderWithStore = (store: WorkstationStore, renderFn: () => unknown): unknown => {
    let result: unknown;
    let disposeFn: (() => void) | null = null;
    createRoot((dispose) => {
      disposeFn = dispose;
      result = WorkstationContext.Provider({
        value: store,
        children: (() => untrack(() => renderFn())) as unknown as JSX.Element,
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

  return {
    install,
    renderStandalone,
    renderWithStore,
    findAll,
    findOne,
    collectText,
    emitWindowEvent,
    suspenseFallbacks,
  };
}

const MOCK_EPISODE_BUNDLE = { version: 3 } as unknown as EpisodeBundleV2;

const MOCK_SELF_TEST_REPORT: SelfTestReport = {
  inputHash: 'a'.repeat(64),
  total: 30,
  passed: 30,
  allPass: true,
  staticCount: 14,
  dynamicCount: 16,
  durationMs: 11.2,
  tests: [
    { id: 'static-1', group: 'static', name: '静力平衡校验', ok: true },
    { id: 'dynamic-1', group: 'dynamic', name: '动态积分校验', ok: true },
  ],
};

interface MockWiringStoreOptions {
  readonly workspaceMode?: WorkstationWorkspaceMode;
  readonly leftBenchMode?: 'setup' | 'excitation';
  readonly appReady?: boolean;
  readonly mounted?: boolean;
  readonly presenting?: boolean;
  readonly bootError?: string | null;
  readonly bundle?: EpisodeBundleV2 | null;
  readonly physicsStatus?: EpisodeStatus;
  readonly physicsProgress?: number;
  readonly solvedSampleCount?: number;
  readonly totalSampleCount?: number;
  readonly suspended?: boolean;
  readonly compareBusy?: boolean;
  readonly omitCompareBusy?: boolean;
  readonly busyIo?: boolean;
  readonly exportingPoster?: boolean;
  readonly graphicsPanelOpen?: boolean;
  readonly graphicsBusy?: boolean;
  readonly omitTransitionGraphics?: boolean;
  readonly selfTestOpen?: boolean;
  readonly selfTestLoading?: boolean;
  readonly selfTestReport?: SelfTestReport | null;
  readonly activeSetupTab?: SubsystemId | null;
  readonly openSetupTabs?: readonly SubsystemId[];
  readonly sweepStatus?: SweepStatus;
  readonly sweepApplyingCell?: boolean;
  readonly sweepSelectedCell?: { readonly ix: number; readonly iy: number } | null;
  readonly sweepApplyResult?: unknown;
}

function createMockWiringStore(opts: MockWiringStoreOptions = {}) {
  const [wsMode, setWsModeSignal] = createSignal<WorkstationWorkspaceMode>(opts.workspaceMode ?? 'rig');
  const [leftBenchMode, setLeftBenchMode] = createSignal<'setup' | 'excitation'>(opts.leftBenchMode ?? 'setup');
  const [appReady, setAppReady] = createSignal<boolean>(opts.appReady ?? true);
  const [mounted, setMounted] = createSignal<boolean>(opts.mounted ?? true);
  const [presenting, setPresenting] = createSignal<boolean>(opts.presenting ?? true);
  const [bootError, setBootError] = createSignal<string | null>(opts.bootError ?? null);
  const [bundle, setBundle] = createSignal<EpisodeBundleV2 | null>(
    opts.bundle !== undefined ? opts.bundle : MOCK_EPISODE_BUNDLE,
  );
  const [physicsStatus, setPhysicsStatus] = createSignal<EpisodeStatus>(opts.physicsStatus ?? 'ready');
  const [physicsProgress, setPhysicsProgress] = createSignal<number>(opts.physicsProgress ?? 0);
  const [solvedSampleCount, setSolvedSampleCount] = createSignal<number>(opts.solvedSampleCount ?? 0);
  const [totalSampleCount, setTotalSampleCount] = createSignal<number>(opts.totalSampleCount ?? 251);
  const [suspended, setSuspended] = createSignal<boolean>(opts.suspended ?? false);
  const [compareBusy, setCompareBusy] = createSignal<boolean>(opts.compareBusy ?? false);
  const [busyIo, setBusyIo] = createSignal<boolean>(opts.busyIo ?? false);
  const [exportingPoster, setExportingPoster] = createSignal<boolean>(opts.exportingPoster ?? false);
  const [graphicsPanelOpen, setGraphicsPanelOpen] = createSignal<boolean>(opts.graphicsPanelOpen ?? false);
  const [graphicsBusy, setGraphicsBusy] = createSignal<boolean>(opts.graphicsBusy ?? false);
  const [graphicsSettings, setGraphicsSettings] = createSignal<GraphicsSettingsV1>({
    ...DEFAULT_GRAPHICS_SETTINGS,
  });
  const [selfTestOpen, setSelfTestOpen] = createSignal<boolean>(opts.selfTestOpen ?? false);
  const [selfTestLoading, setSelfTestLoading] = createSignal<boolean>(opts.selfTestLoading ?? false);
  const [selfTestReport, setSelfTestReport] = createSignal<SelfTestReport | null>(
    opts.selfTestReport !== undefined ? opts.selfTestReport : null,
  );
  const [vehicleSummaryOpen, setVehicleSummaryOpen] = createSignal<boolean>(false);
  const [layersPopoverOpen, setLayersPopoverOpen] = createSignal<boolean>(false);
  const [overlaysState, setOverlaysState] = createSignal(DEFAULT_SCENE_OVERLAYS);
  const [sweepStatus, setSweepStatus] = createSignal<SweepStatus>(opts.sweepStatus ?? 'idle');
  const [sweepApplyingCell, setSweepApplyingCell] = createSignal<boolean>(opts.sweepApplyingCell ?? false);
  const [sweepSelectedCell, setSweepSelectedCell] = createSignal<{ readonly ix: number; readonly iy: number } | null>(
    opts.sweepSelectedCell !== undefined ? opts.sweepSelectedCell : null,
  );
  const [sourceKind] = createSignal<'live-experiment'>('live-experiment');

  const setWorkspaceModeSpy = vi.fn((mode: WorkstationWorkspaceMode) => {
    setWsModeSignal(mode);
  });
  const exportPosterSpy = vi.fn(async () => null);
  const runSelfTestsSpy = vi.fn(async () => MOCK_SELF_TEST_REPORT);
  const setGraphicsPresetSpy = vi.fn((tier: BuiltinGraphicsPresetTier) => {
    const next = { ...graphicsSettings(), preset: tier };
    setGraphicsSettings(next);
    return next;
  });
  const updateGraphicsSettingsSpy = vi.fn((patch: Partial<GraphicsSettingsV1>) => {
    const next = { ...graphicsSettings(), ...patch };
    setGraphicsSettings(next);
    return next;
  });
  const transitionGraphicsPresetSpy = vi.fn((tier: BuiltinGraphicsPresetTier) => {
    const next = { ...graphicsSettings(), preset: tier };
    setGraphicsSettings(next);
    return next;
  });
  const transitionGraphicsSettingsSpy = vi.fn((patch: Partial<GraphicsSettingsV1>) => {
    const next = { ...graphicsSettings(), ...patch };
    setGraphicsSettings(next);
    return next;
  });
  const applySweepCellSpy = vi.fn(async () => (opts.sweepApplyResult !== undefined ? opts.sweepApplyResult : null));
  const toggleGraphicsPanelSpy = vi.fn(() => setGraphicsPanelOpen((v) => !v));
  const showToastSpy = vi.fn();
  const togglePlaySpy = vi.fn();
  const resetToStartSpy = vi.fn();
  const stepSpy = vi.fn();
  const setLoopSpy = vi.fn();
  const driveToAnchorSpy = vi.fn();
  const toggleOverlaySpy = vi.fn((key: keyof typeof DEFAULT_SCENE_OVERLAYS) => {
    const next = { ...overlaysState(), [key]: !overlaysState()[key] };
    setOverlaysState(next);
    return next;
  });

  const okSweepCell: CarpetCellHover = {
    ix: 2,
    iy: 3,
    cellIndex: 35,
    xValue: 1620,
    yValue: 1840,
    value: 215.4,
    status: 'ok',
    metrics: { cplvN: 215.4 },
  };

  let sourceModeMachine!: ReturnType<typeof createWorkstationSourceModeMachine>;
  createRoot((dispose) => {
    pendingDisposers.push(dispose);
    sourceModeMachine = createWorkstationSourceModeMachine({
      surface: wsMode,
      sourceKind,
      suspended,
      compareTrackCount: () => 1,
      rigPresenting: presenting,
    });
  });

  const feasibilityReport = createFeasibleReport();

  const viewportObj: Record<string, unknown> = {
    mounted,
    presentationState: () => (presenting() ? 'presenting' : 'preparing'),
    presentationCause: () => (presenting() ? null : 'boot'),
    presentationUnveiling: () => false,
    presenting,
    retryPresentation: vi.fn(),
    activeBackend: () => 'webgpu',
    graphicsPanelOpen,
    graphicsBusy,
    exportingPoster,
    vehicleSummaryOpen,
    layersPopoverOpen,
    hoveredSubsystem: () => null,
    selectedSubsystem: () => null,
    suspended,
    graphics: graphicsSettings,
    graphicsTelemetry: () => ({
      backend: 'webgpu',
      adapterName: 'Test GPU',
      adapterVendor: 'test',
      adapterArchitecture: 'test',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 1280,
      effectiveRenderHeight: 720,
      effectiveRenderScalePct: graphicsSettings().renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: graphicsSettings().shadowResolution,
      geometryTier: graphicsSettings().geometryTier,
      antiAliasing: graphicsSettings().antiAliasing,
      gtaoTier: graphicsSettings().gtaoTier,
      bloomIntensity: graphicsSettings().bloomIntensity,
      fpsCap: graphicsSettings().fpsCap,
      targetFrameIntervalMs: 16.67,
      fps: 60,
      cpuFrameMs: 2.0,
      gpuFrameMs: 1.5,
    }),
    displayPreferences: () => ({
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      units: 'N' as const,
      graphics: graphicsSettings(),
    }),
    mountViewport: vi.fn(async () => {}),
    unmountViewport: vi.fn(),
    setGraphicsPanelOpen,
    toggleGraphicsPanel: toggleGraphicsPanelSpy,
    setVehicleSummaryOpen,
    toggleVehicleSummary: vi.fn(() => setVehicleSummaryOpen((v) => !v)),
    setLayersPopoverOpen,
    toggleLayersPopover: vi.fn(() => setLayersPopoverOpen((v) => !v)),
    refreshTelemetry: vi.fn(),
    setGraphicsPreset: setGraphicsPresetSpy,
    updateGraphicsSettings: updateGraphicsSettingsSpy,
    resetGraphicsDefaults: vi.fn(),
    hoverAt: vi.fn(),
    pickAt: vi.fn(),
    clearHover: vi.fn(),
  };

  if (!opts.omitTransitionGraphics) {
    viewportObj.transitionGraphicsPreset = transitionGraphicsPresetSpy;
    viewportObj.transitionGraphicsSettings = transitionGraphicsSettingsSpy;
  }

  const oscObj: Record<string, unknown> = {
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
    busyIo,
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
  };

  if (!opts.omitCompareBusy) {
    oscObj.compareBusy = compareBusy;
  }

  const activeSetupTab = opts.activeSetupTab !== undefined ? opts.activeSetupTab : 'frontTorsion';
  const openSetupTabs = opts.openSetupTabs ?? (activeSetupTab ? [activeSetupTab] : []);

  const storeObj: Record<string, unknown> = {
    workspaceMode: wsMode,
    leftBenchMode,
    sourceMode: sourceModeMachine.sourceMode,
    permissions: sourceModeMachine.permissions,
    selfTestOpen,
    selfTestLoading,
    selfTestReport,
    selfTestError: () => null,
    toastMessage: () => null,
    bootError,
    shellReady: () => true,
    appReady,
    capabilities: () => ({ nativeFileDialog: false, nativeSweep: true, nativeParquetExport: false }),
    setWorkspaceMode: setWorkspaceModeSpy,
    setLeftBenchMode,
    setSelfTestOpen,
    showToast: showToastSpy,
    runSelfTests: runSelfTestsSpy,
    exportPoster: exportPosterSpy,
    physics: {
      status: physicsStatus,
      mode: () => 'dynamic',
      sourceKind,
      importedFileName: () => null,
      progress: physicsProgress,
      solvedSampleCount,
      totalSampleCount,
      suspended,
      failureReason: () => null,
      feasibilityReport: () => feasibilityReport,
      getSliceForPath: () => null,
      boundary: () => ({ ...DEFAULT_BOUNDARY_CONDITION_V1 }),
      episodeEpoch: () => 1,
      staticFeatures: () => null,
      tracks: () => [],
      bundle,
      alignedSetupPresetId: () => 'baseline',
      alignedExcitationPresetId: () => null,
      cloneImportedToEditable: vi.fn(),
      exitImportedFile: vi.fn(),
    },
    playback: {
      mode: () => 'paused',
      cursorTimeS: () => 0,
      cursorSampleIndex: () => 0,
      durationS: () => 2.5,
      activeExcitationDurationS: () => 1.5,
      focusedTrackDurationS: () => 2.5,
      focusedTrackActiveDurationS: () => 1.5,
      isCursorPastFocusedTrackEnd: () => false,
      rate: () => 1,
      loop: () => false,
      suspended,
      focusTrackId: () => 'active',
      isStartAligned: () => true,
      isFlagAligned: () => false,
      play: vi.fn(),
      pause: vi.fn(),
      togglePlay: togglePlaySpy,
      resetToStart: resetToStartSpy,
      step: stepSpy,
      seekTime: vi.fn(),
      seekAndPause: vi.fn(),
      setRate: vi.fn(),
      setLoop: setLoopSpy,
      setFocusTrack: vi.fn(),
    },
    camera: {
      projection: () => 'perspective',
      anchorStates: () => ({ threeQuarter: 'aligned' }),
      poseSnapshot: () => createDefaultCameraPoseSnapshot(),
      driveToAnchor: driveToAnchorSpy,
      setProjection: vi.fn(),
    },
    overlays: {
      overlays: overlaysState,
      toggleOverlay: toggleOverlaySpy,
    },
    viewport: viewportObj,
    setupTabs: {
      vehicle: () => ({ ...DEFAULT_VEHICLE_SPEC_V1 }),
      setup: () => ({ ...DEFAULT_SETUP_V1 }),
      baselineVehicle: () => ({ ...DEFAULT_VEHICLE_SPEC_V1 }),
      baselineSetup: () => ({ ...DEFAULT_SETUP_V1 }),
      openTabs: () => openSetupTabs,
      activeTab: () => activeSetupTab,
      availableSubsystems: Object.values(SUBSYSTEM_REGISTRY),
      presets: () => [
        {
          id: 'baseline',
          name: '原厂均衡',
          vehicle: DEFAULT_VEHICLE_SPEC_V1,
          setup: DEFAULT_SETUP_V1,
          builtin: true,
        },
      ],
      alignedPresetId: () => 'baseline',
      modifiedSubsystems: () => [],
      getSketchPlate: (id: SubsystemId) => SKETCH_PLATE_REGISTRY[id],
      getSketchState: () => ({
        subsystemId: 'frontTorsion' as SubsystemId,
        drawingCode: SKETCH_PLATE_REGISTRY.frontTorsion.drawingCode,
        requestedMode: 'placeholder' as const,
        effectiveMode: 'placeholder' as const,
        videoSrc: null,
        videoFailed: false,
        errorReason: null,
      }),
      reportSketchVideoError: vi.fn(),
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
      updateVehicleField: vi.fn(),
      updateSetupField: vi.fn(),
      resetSubsystem: vi.fn(),
      savePreset: vi.fn(() => ({ persisted: true })),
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
      savePreset: vi.fn(() => ({ persisted: true })),
    },
    oscilloscopeStack: oscObj,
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
      xMax: () => 2600,
      yMin: () => 1300,
      yMax: () => 2600,
      gridPresetId: () => '16x16',
      maneuverId: () => 'kerbStrike',
      metricId: () => 'cplvN',
      colormap: () => 'viridis',
      status: sweepStatus,
      completedCells: () => 64,
      totalCells: () => 256,
      elapsedMs: () => 120,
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
      hoverCell: () => null,
      selectedCell: sweepSelectedCell,
      applyingCell: sweepApplyingCell,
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
      getCellInfo: () => okSweepCell,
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
      applyCell: applySweepCellSpy,
      exportParquet: vi.fn(async () => ({ saved: false, path: null, byteLength: 0 })),
      mountCanvas: vi.fn(() => () => {}),
    },
  };

  return {
    store: storeObj as unknown as WorkstationStore,
    setWsMode: setWsModeSignal,
    setAppReady,
    setMounted,
    setPresenting,
    setBootError,
    setBundle,
    setPhysicsStatus,
    setPhysicsProgress,
    setSolvedSampleCount,
    setTotalSampleCount,
    setSuspended,
    setCompareBusy,
    setBusyIo,
    setExportingPoster,
    setGraphicsPanelOpen,
    setGraphicsBusy,
    setSelfTestOpen,
    setSelfTestLoading,
    setSelfTestReport,
    setSweepStatus,
    setSweepApplyingCell,
    setSweepSelectedCell,
    spies: {
      setWorkspaceMode: setWorkspaceModeSpy,
      exportPoster: exportPosterSpy,
      runSelfTests: runSelfTestsSpy,
      setGraphicsPreset: setGraphicsPresetSpy,
      updateGraphicsSettings: updateGraphicsSettingsSpy,
      transitionGraphicsPreset: transitionGraphicsPresetSpy,
      transitionGraphicsSettings: transitionGraphicsSettingsSpy,
      applySweepCell: applySweepCellSpy,
      toggleGraphicsPanel: toggleGraphicsPanelSpy,
      showToast: showToastSpy,
      togglePlay: togglePlaySpy,
      resetToStart: resetToStartSpy,
      step: stepSpy,
      setLoop: setLoopSpy,
      driveToAnchor: driveToAnchorSpy,
      toggleOverlay: toggleOverlaySpy,
    },
  };
}

describe('PR-3 workbench transitions wiring, delayed solving hysteresis, and busy guards', () => {
  afterEach(() => {
    while (pendingDisposers.length > 0) {
      pendingDisposers.pop()?.();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('TimelineTransportBar solving spinner & dual-state progress copy', () => {
    it('renders LoadingSpinner and 求解中… when progress === 0 (never 求解中 0%), and 求解中 ${pct}% when progress > 0', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setPhysicsProgress, setPhysicsStatus, setSolvedSampleCount, setSuspended } =
        createMockWiringStore({
          physicsStatus: 'solving',
          physicsProgress: 0,
          solvedSampleCount: 0,
          totalSampleCount: 251,
        });

      const zeroTree = dom.renderWithStore(store, () => TimelineTransportBar());
      const zeroBadge = dom.findOne(zeroTree, (n) => n.props.id === 'transportStatusBadge');
      expect(zeroBadge.props['data-badge-kind']).toBe('solving');
      expect(dom.findAll(zeroBadge, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.findAll(zeroBadge, (n) => hasClass(n, 'ttb-badge-dot'))).toHaveLength(0);
      expect(dom.findAll(zeroBadge, (n) => n.tag === 'canvas')).toHaveLength(0);
      const zeroText = dom.collectText(zeroBadge);
      expect(zeroText).toContain('求解中…');
      expect(zeroText).not.toContain('求解中 0%');
      expect(zeroText).not.toContain('0%');

      setPhysicsProgress(0.004);
      const tinyTree = dom.renderWithStore(store, () => TimelineTransportBar());
      const tinyBadge = dom.findOne(tinyTree, (n) => n.props.id === 'transportStatusBadge');
      expect(dom.collectText(tinyBadge)).toContain('求解中…');
      expect(dom.collectText(tinyBadge)).not.toContain('求解中 0%');

      setPhysicsProgress(0.42);
      setSolvedSampleCount(105);
      const pctTree = dom.renderWithStore(store, () => TimelineTransportBar());
      const pctBadge = dom.findOne(pctTree, (n) => n.props.id === 'transportStatusBadge');
      expect(pctBadge.props['data-badge-kind']).toBe('solving');
      expect(dom.findAll(pctBadge, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.collectText(pctBadge)).toContain('求解中 42%');

      setPhysicsStatus('ready');
      const readyTree = dom.renderWithStore(store, () => TimelineTransportBar());
      const readyBadge = dom.findOne(readyTree, (n) => n.props.id === 'transportStatusBadge');
      expect(dom.findAll(readyBadge, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
      expect(dom.findAll(readyBadge, (n) => hasClass(n, 'ttb-badge-dot'))).toHaveLength(1);

      setPhysicsStatus('solving');
      setSuspended(true);
      const suspTree = dom.renderWithStore(store, () => TimelineTransportBar());
      const suspBadge = dom.findOne(suspTree, (n) => n.props.id === 'transportStatusBadge');
      expect(suspBadge.props['data-badge-kind']).toBe('infeasible');
      expect(dom.findAll(suspBadge, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
    });
  });

  describe('RightOscilloscopeColumn 150/220ms delayed solving pill & guards', () => {
    it('enforces 150ms show delay, 220ms min visible hold, compareBusy trigger, suspended & cold-boot guards, and non-blocking sliders', () => {
      vi.useFakeTimers();
      const dom = createDomRuntime();
      dom.install();

      const { store, setPhysicsStatus, setCompareBusy, setSuspended } = createMockWiringStore({
        appReady: true,
        bundle: MOCK_EPISODE_BUNDLE,
        physicsStatus: 'ready',
        compareBusy: false,
        suspended: false,
      });

      const tree = dom.renderWithStore(store, () => RightOscilloscopeColumn());
      const lanesWrap = dom.findOne(tree, (n) => n.props.id === 'oscLanesWrap');
      const getPills = () =>
        dom.findAll(lanesWrap, (n) => n.props['data-osc-solving-pill'] === 'true');

      expect(getPills()).toHaveLength(0);

      setPhysicsStatus('solving');
      vi.advanceTimersByTime(149);
      expect(getPills()).toHaveLength(0);

      setPhysicsStatus('ready');
      vi.advanceTimersByTime(400);
      expect(getPills()).toHaveLength(0);

      setPhysicsStatus('solving');
      vi.advanceTimersByTime(149);
      expect(getPills()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      const shownPills = getPills();
      expect(shownPills).toHaveLength(1);
      expect(hasClass(shownPills[0]!, 'fs01-busy-pill')).toBe(true);
      expect(hasClass(shownPills[0]!, 'fs01-osc-solving-pill')).toBe(true);
      expect(shownPills[0]!.props.role).toBe('status');
      expect(dom.findAll(shownPills[0]!, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.findAll(shownPills[0]!, (n) => n.tag === 'canvas')).toHaveLength(0);
      expect(dom.collectText(shownPills[0]!)).toContain('轨迹求解中…');

      const benchTree = dom.renderWithStore(store, () => BottomLeftBench());
      const torsionInput = dom.findOne(benchTree, (n) => n.props.id === 'scrubber-torsionRateF-input');
      expect(Boolean(torsionInput.props.disabled)).toBe(false);

      vi.advanceTimersByTime(10);
      setPhysicsStatus('ready');
      expect(getPills()).toHaveLength(1);
      vi.advanceTimersByTime(209);
      expect(getPills()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(getPills()).toHaveLength(0);

      setCompareBusy(true);
      vi.advanceTimersByTime(149);
      expect(getPills()).toHaveLength(0);
      vi.advanceTimersByTime(1);
      expect(getPills()).toHaveLength(1);
      vi.advanceTimersByTime(10);
      setCompareBusy(false);
      vi.advanceTimersByTime(209);
      expect(getPills()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(getPills()).toHaveLength(0);

      setSuspended(true);
      setPhysicsStatus('solving');
      setCompareBusy(true);
      vi.advanceTimersByTime(500);
      expect(getPills()).toHaveLength(0);

      setSuspended(false);
      vi.advanceTimersByTime(150);
      expect(getPills()).toHaveLength(1);
      setSuspended(true);
      expect(getPills()).toHaveLength(0);

      const { store: bootStore, setBundle: setBootBundle, setAppReady: setBootReady } =
        createMockWiringStore({
          appReady: false,
          bundle: null,
          bootError: null,
          physicsStatus: 'solving',
          compareBusy: false,
        });
      const bootTree = dom.renderWithStore(bootStore, () => RightOscilloscopeColumn());
      const bootLanesWrap = dom.findOne(bootTree, (n) => n.props.id === 'oscLanesWrap');
      expect(
        dom.findAll(bootLanesWrap, (n) => n.props['data-osc-boot-loading'] === 'true'),
      ).toHaveLength(1);
      vi.advanceTimersByTime(500);
      expect(
        dom.findAll(bootLanesWrap, (n) => n.props['data-osc-solving-pill'] === 'true'),
      ).toHaveLength(0);

      setBootBundle(MOCK_EPISODE_BUNDLE);
      setBootReady(true);
      expect(
        dom.findAll(bootLanesWrap, (n) => n.props['data-osc-solving-pill'] === 'true'),
      ).toHaveLength(0);

      const { store: stubStore } = createMockWiringStore({
        omitCompareBusy: true,
        physicsStatus: 'ready',
      });
      expect(() => dom.renderWithStore(stubStore, () => RightOscilloscopeColumn())).not.toThrow();

      const transitionsCss = readFileSync(resolve(STYLES_DIR, 'transitions.css'), 'utf8');
      expect(transitionsCss).toMatch(/\.fs01-osc-solving-pill[^{]*\{[^}]*pointer-events\s*:\s*none/s);
      expect(transitionsCss).not.toMatch(/backdrop-filter\s*:\s*blur/i);
    });
  });

  describe('TopInstrumentBar ioBusy, selfTestLoading, and workspace transition routing', () => {
    it('locks #btnReplayIo and #btnPoster with spinner on busyIo or exportingPoster, shows spinner on selfTestLoading, and routes tabs via setWorkspaceMode', () => {
      const dom = createDomRuntime();
      dom.install();

      const {
        store,
        setBusyIo,
        setExportingPoster,
        setSelfTestLoading,
        spies,
      } = createMockWiringStore({
        busyIo: false,
        exportingPoster: false,
        selfTestLoading: false,
      });

      const idleTree = dom.renderWithStore(store, () => TopInstrumentBar());
      const idleReplay = dom.findOne(idleTree, (n) => n.props.id === 'btnReplayIo');
      const idlePoster = dom.findOne(idleTree, (n) => n.props.id === 'btnPoster');
      const idleSelfTest = dom.findOne(idleTree, (n) => n.props.id === 'btnSelfTest');
      expect(Boolean(idleReplay.props.disabled)).toBe(false);
      expect(Boolean(idlePoster.props.disabled)).toBe(false);
      expect(Boolean(idleSelfTest.props.disabled)).toBe(false);
      expect(dom.findAll(idleReplay, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
      expect(dom.findAll(idleSelfTest, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);

      const wsHeatmapBtn = dom.findOne(idleTree, (n) => n.props.id === 'wsHeatmapBtn');
      const wsMainBtn = dom.findOne(idleTree, (n) => n.props.id === 'wsMainBtn');
      (wsHeatmapBtn.props.onClick as () => void)();
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('sweep');

      spies.setWorkspaceMode.mockClear();
      (wsMainBtn.props.onClick as () => void)();
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('rig');

      setBusyIo(true);
      const ioTree = dom.renderWithStore(store, () => TopInstrumentBar());
      const ioReplay = dom.findOne(ioTree, (n) => n.props.id === 'btnReplayIo');
      const ioPoster = dom.findOne(ioTree, (n) => n.props.id === 'btnPoster');
      expect(ioReplay.props.disabled).toBe(true);
      expect(ioReplay.props['aria-busy']).toBe('true');
      expect(dom.findAll(ioReplay, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(ioPoster.props.disabled).toBe(true);
      (ioPoster.props.onClick as () => void)();
      expect(spies.exportPoster).not.toHaveBeenCalled();

      setBusyIo(false);
      setExportingPoster(true);
      const posterTree = dom.renderWithStore(store, () => TopInstrumentBar());
      const posterReplay = dom.findOne(posterTree, (n) => n.props.id === 'btnReplayIo');
      const posterBtn = dom.findOne(posterTree, (n) => n.props.id === 'btnPoster');
      expect(posterReplay.props.disabled).toBe(true);
      expect(posterReplay.props['aria-busy']).toBe('true');
      expect(dom.findAll(posterReplay, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(posterBtn.props.disabled).toBe(true);
      expect(posterBtn.props['aria-busy']).toBe('true');
      expect(dom.findAll(posterBtn, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      (posterBtn.props.onClick as () => void)();
      expect(spies.exportPoster).not.toHaveBeenCalled();

      setExportingPoster(false);
      setSelfTestLoading(true);
      const selfTestTree = dom.renderWithStore(store, () => TopInstrumentBar());
      const busySelfTest = dom.findOne(selfTestTree, (n) => n.props.id === 'btnSelfTest');
      expect(busySelfTest.props.disabled).toBe(true);
      expect(busySelfTest.props['aria-busy']).toBe('true');
      expect(dom.findAll(busySelfTest, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.collectText(busySelfTest)).toContain('自检运行中…');
    });
  });

  describe('GraphicsSettingsModal transition vs continuous slider routing & busy indicator', () => {
    it('routes discrete buttons to transition methods, keeps continuous sliders on updateGraphicsSettings, and renders [data-gfx-busy-indicator] in #gfxTelemetryStrip', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setGraphicsBusy, spies } = createMockWiringStore({
        graphicsPanelOpen: true,
        graphicsBusy: false,
      });

      const idleTree = dom.renderWithStore(store, () => GraphicsSettingsModal());
      const idleStrip = dom.findOne(idleTree, (n) => n.props.id === 'gfxTelemetryStrip');
      expect(
        dom.findAll(idleStrip, (n) => n.props['data-gfx-busy-indicator'] === 'true'),
      ).toHaveLength(0);

      (dom.findOne(idleTree, (n) => n.props['data-gfx-preset'] === 'high').props.onClick as () => void)();
      expect(spies.transitionGraphicsPreset).toHaveBeenCalledWith('high');
      expect(spies.setGraphicsPreset).not.toHaveBeenCalled();

      (dom.findOne(idleTree, (n) => n.props['data-gfx-aa'] === 'smaa').props.onClick as () => void)();
      expect(spies.transitionGraphicsSettings).toHaveBeenCalledWith({ antiAliasing: 'smaa' });

      (dom.findOne(idleTree, (n) => n.props['data-gfx-geo'] === 'highPoly').props.onClick as () => void)();
      expect(spies.transitionGraphicsSettings).toHaveBeenCalledWith({ geometryTier: 'highPoly' });

      (dom.findOne(idleTree, (n) => n.props['data-gfx-shadow'] === 4096).props.onClick as () => void)();
      expect(spies.transitionGraphicsSettings).toHaveBeenCalledWith({ shadowResolution: 4096 });

      (dom.findOne(idleTree, (n) => n.props['data-gfx-gtao'] === 'full_16').props.onClick as () => void)();
      expect(spies.transitionGraphicsSettings).toHaveBeenCalledWith({ gtaoTier: 'full_16' });
      expect(spies.updateGraphicsSettings).not.toHaveBeenCalled();

      const scaleRange = dom.findOne(idleTree, (n) => n.props.id === 'gfxScaleRange');
      (scaleRange.props.onInput as (e: { currentTarget: { value: string } }) => void)({
        currentTarget: { value: '125' },
      });
      expect(spies.updateGraphicsSettings).toHaveBeenCalledWith({ renderScalePct: 125 });

      const bloomRange = dom.findOne(idleTree, (n) => n.props.id === 'gfxBloomRange');
      (bloomRange.props.onInput as (e: { currentTarget: { value: string } }) => void)({
        currentTarget: { value: '0.75' },
      });
      expect(spies.updateGraphicsSettings).toHaveBeenCalledWith({ bloomIntensity: 0.75 });
      expect(spies.transitionGraphicsSettings).toHaveBeenCalledTimes(4);

      setGraphicsBusy(true);
      const busyTree = dom.renderWithStore(store, () => GraphicsSettingsModal());
      const busyStrip = dom.findOne(busyTree, (n) => n.props.id === 'gfxTelemetryStrip');
      const busyIndicator = dom.findOne(
        busyStrip,
        (n) => n.props['data-gfx-busy-indicator'] === 'true',
      );
      expect(busyIndicator.props.role).toBe('status');
      expect(dom.findAll(busyIndicator, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.collectText(busyIndicator)).toContain('管线更新中…');

      const { store: fallbackStore, spies: fallbackSpies } = createMockWiringStore({
        graphicsPanelOpen: true,
        omitTransitionGraphics: true,
      });
      const fallbackTree = dom.renderWithStore(fallbackStore, () => GraphicsSettingsModal());
      (dom.findOne(fallbackTree, (n) => n.props['data-gfx-preset'] === 'extreme').props.onClick as () => void)();
      (dom.findOne(fallbackTree, (n) => n.props['data-gfx-shadow'] === 8192).props.onClick as () => void)();
      expect(fallbackSpies.setGraphicsPreset).toHaveBeenCalledWith('extreme');
      expect(fallbackSpies.updateGraphicsSettings).toHaveBeenCalledWith({ shadowResolution: 8192 });
    });
  });

  describe('SelfTestModal loading spinners', () => {
    it('renders LoadingSpinner in #btnRerunSelfTests and #selfTestSummary while selfTestLoading() is true and clears once done', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setSelfTestLoading, setSelfTestReport } = createMockWiringStore({
        selfTestOpen: true,
        selfTestLoading: true,
        selfTestReport: null,
      });

      const loadingTree = dom.renderWithStore(store, () => SelfTestModal());
      const rerunBusy = dom.findOne(loadingTree, (n) => n.props.id === 'btnRerunSelfTests');
      const summaryBusy = dom.findOne(loadingTree, (n) => n.props.id === 'selfTestSummary');
      expect(rerunBusy.props.disabled).toBe(true);
      expect(rerunBusy.props['aria-busy']).toBe('true');
      expect(dom.findAll(rerunBusy, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.collectText(rerunBusy)).toContain('运行中…');
      expect(dom.findAll(summaryBusy, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);

      setSelfTestLoading(false);
      setSelfTestReport(MOCK_SELF_TEST_REPORT);
      const doneTree = dom.renderWithStore(store, () => SelfTestModal());
      const rerunDone = dom.findOne(doneTree, (n) => n.props.id === 'btnRerunSelfTests');
      const summaryDone = dom.findOne(doneTree, (n) => n.props.id === 'selfTestSummary');
      expect(Boolean(rerunDone.props.disabled)).toBe(false);
      expect(dom.findAll(rerunDone, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
      expect(dom.findAll(summaryDone, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
      expect(dom.collectText(summaryDone)).toContain('30 / 30');
    });
  });

  describe('CarpetSweepWorkspace running/applying spinners & rig transition return', () => {
    it('renders running & applying spinners and returns to rig via setWorkspaceMode on back click and cell apply', async () => {
      const dom = createDomRuntime();
      dom.install();

      const {
        store,
        setSweepStatus,
        setSweepApplyingCell,
        setSweepSelectedCell,
        spies,
      } = createMockWiringStore({
        workspaceMode: 'sweep',
        sweepStatus: 'running',
        sweepSelectedCell: { ix: 2, iy: 3 },
        sweepApplyingCell: true,
        sweepApplyResult: { runId: 'sweep-run-1', cellIndex: 35, ix: 2, iy: 3 },
      });

      const busyTree = dom.renderWithStore(store, () => CarpetSweepWorkspace());
      const runningSpinner = dom.findOne(
        busyTree,
        (n) => n.props['data-sweep-running-spinner'] === 'true',
      );
      expect(dom.findAll(runningSpinner, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);

      const applyBtnBusy = dom.findOne(busyTree, (n) => n.props.id === 'btnSweepApplyCell');
      expect(applyBtnBusy.props.disabled).toBe(true);
      const applyingSpinner = dom.findOne(
        applyBtnBusy,
        (n) => n.props['data-sweep-applying-spinner'] === 'true',
      );
      expect(dom.findAll(applyingSpinner, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);

      const backBtn = dom.findOne(busyTree, (n) => n.props.id === 'btnBackToRig');
      (backBtn.props.onClick as () => void)();
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('rig');

      spies.setWorkspaceMode.mockClear();
      setSweepStatus('completed');
      setSweepApplyingCell(false);
      setSweepSelectedCell({ ix: 2, iy: 3 });

      const readyTree = dom.renderWithStore(store, () => CarpetSweepWorkspace());
      expect(
        dom.findAll(readyTree, (n) => n.props['data-sweep-running-spinner'] === 'true'),
      ).toHaveLength(0);
      const applyBtnReady = dom.findOne(readyTree, (n) => n.props.id === 'btnSweepApplyCell');
      expect(Boolean(applyBtnReady.props.disabled)).toBe(false);
      expect(
        dom.findAll(applyBtnReady, (n) => n.props['data-sweep-applying-spinner'] === 'true'),
      ).toHaveLength(0);

      (applyBtnReady.props.onClick as () => void)();
      await Promise.resolve();
      await Promise.resolve();
      expect(spies.applySweepCell).toHaveBeenCalledWith(2, 3);
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('rig');
    });
  });

  describe('BottomLeftBench & SketchPlateViewer suspense and media loading overlays', () => {
    it('provides [data-sketch-suspense="true"] ink spinner fallback and toggles [data-sketch-media-loading="true"] by media readiness', () => {
      const dom = createDomRuntime({ videoReadyState: 0 });
      dom.install();

      const { store } = createMockWiringStore({
        leftBenchMode: 'setup',
        activeSetupTab: 'frontTorsion',
      });
      dom.renderWithStore(store, () => BottomLeftBench());
      const sketchSuspense = dom.findOne(
        dom.suspenseFallbacks,
        (n) => n.props['data-sketch-suspense'] === 'true',
      );
      expect(sketchSuspense.props.role).toBe('status');
      const inkSpinners = dom.findAll(
        sketchSuspense,
        (n) => hasClass(n, 'fs01-spinner') && hasClass(n, 'fs01-spinner--ink'),
      );
      expect(inkSpinners).toHaveLength(1);

      const plate = SKETCH_PLATE_REGISTRY.frontTorsion;
      const onVideoError = vi.fn();

      const placeholderTree = dom.renderStandalone(() =>
        SketchPlateViewer({
          plate,
          playbackState: {
            subsystemId: 'frontTorsion',
            drawingCode: plate.drawingCode,
            requestedMode: 'placeholder',
            effectiveMode: 'placeholder',
            videoSrc: null,
            videoFailed: false,
            errorReason: null,
          },
          onVideoError,
        }),
      );
      expect(
        dom.findAll(placeholderTree, (n) => n.props['data-sketch-media-loading'] === 'true'),
      ).toHaveLength(0);

      const loadingVideoTree = dom.renderStandalone(() =>
        SketchPlateViewer({
          plate,
          playbackState: {
            subsystemId: 'frontTorsion',
            drawingCode: plate.drawingCode,
            requestedMode: 'video-loop',
            effectiveMode: 'video-loop',
            videoSrc: '/assets/sketch/front-torsion.webm',
            videoFailed: false,
            errorReason: null,
          },
          onVideoError,
        }),
      );
      const mediaOverlay = dom.findOne(
        loadingVideoTree,
        (n) => n.props['data-sketch-media-loading'] === 'true',
      );
      expect(mediaOverlay.props.role).toBe('status');
      expect(
        dom.findAll(mediaOverlay, (n) => hasClass(n, 'fs01-spinner') && hasClass(n, 'fs01-spinner--ink')),
      ).toHaveLength(1);
      const videoNode = dom.findOne(loadingVideoTree, (n) => n.tag === 'video');
      (videoNode.props.onError as () => void)();
      expect(onVideoError).toHaveBeenCalledWith('video-decode-failed');

      const cachedDom = createDomRuntime({ videoReadyState: 4 });
      cachedDom.install();
      const cachedVideoTree = cachedDom.renderStandalone(() =>
        SketchPlateViewer({
          plate,
          playbackState: {
            subsystemId: 'frontTorsion',
            drawingCode: plate.drawingCode,
            requestedMode: 'video-loop',
            effectiveMode: 'video-loop',
            videoSrc: '/assets/sketch/front-torsion.webm',
            videoFailed: false,
            errorReason: null,
          },
          onVideoError,
        }),
      );
      expect(
        cachedDom.findAll(cachedVideoTree, (n) => n.props['data-sketch-media-loading'] === 'true'),
      ).toHaveLength(0);
    });
  });

  describe('App retired transition pill, lazy Suspense fallbacks, keyboard routing, and 3D shortcut gating', () => {
    it('omits [data-workspace-transition-pill] across workspace transitions, exposes all 3 Suspense fallbacks, and routes C / Escape through setWorkspaceMode', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setWsMode, setPresenting, spies } = createMockWiringStore({
        workspaceMode: 'rig',
        presenting: true,
        graphicsPanelOpen: false,
        selfTestOpen: false,
      });

      const rigTree = dom.renderWithStore(store, () => App({ store }));
      const mainWorkspace = dom.findOne(rigTree, (n) => n.props.id === 'mainWorkspace');
      expect(
        dom.findAll(mainWorkspace, (n) => n.props['data-workspace-transition-pill'] === 'true'),
      ).toHaveLength(0);
      expect(
        dom.findAll(rigTree, (n) => hasClass(n, 'fs01-workspace-transition-pill')),
      ).toHaveLength(0);

      const makeKeyEvent = (key: string) => ({
        key,
        repeat: false,
        defaultPrevented: false,
        target: null,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        shiftKey: false,
        preventDefault: vi.fn(),
      });

      dom.emitWindowEvent('keydown', makeKeyEvent('c'));
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('sweep');

      spies.setWorkspaceMode.mockClear();
      dom.emitWindowEvent('keydown', makeKeyEvent('Escape'));
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('rig');

      spies.setWorkspaceMode.mockClear();
      setWsMode('sweep');
      dom.emitWindowEvent('keydown', makeKeyEvent('c'));
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('rig');

      setPresenting(false);
      const preparingRigTree = dom.renderWithStore(store, () => App({ store }));
      expect(
        dom.findAll(preparingRigTree, (n) => n.props['data-workspace-transition-pill'] === 'true'),
      ).toHaveLength(0);
      expect(
        dom.findAll(preparingRigTree, (n) => hasClass(n, 'fs01-workspace-transition-pill')),
      ).toHaveLength(0);

      const suspenseDom = createDomRuntime();
      suspenseDom.install();
      const { store: suspenseStore } = createMockWiringStore({
        workspaceMode: 'sweep',
        presenting: false,
        graphicsPanelOpen: true,
        selfTestOpen: true,
      });
      const suspenseTree = suspenseDom.renderWithStore(suspenseStore, () => App({ store: suspenseStore }));
      expect(
        suspenseDom.findAll(suspenseTree, (n) => n.props['data-workspace-transition-pill'] === 'true'),
      ).toHaveLength(0);

      for (const fallbackId of ['heatmap', 'graphics-modal', 'selftest-modal'] as const) {
        const node = suspenseDom.findOne(
          suspenseDom.suspenseFallbacks,
          (n) => n.props['data-suspense-fallback'] === fallbackId,
        );
        expect(suspenseDom.findAll(node, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
        expect(suspenseDom.findAll(node, (n) => n.tag === 'canvas')).toHaveLength(0);
      }
    });

    it('blocks 3D shortcuts (1-6, R, X, W, Space, L, step) while presenting is false and enables them once presenting is true', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setPresenting, spies } = createMockWiringStore({
        workspaceMode: 'rig',
        presenting: false,
        graphicsPanelOpen: false,
        selfTestOpen: false,
      });

      dom.renderWithStore(store, () => App({ store }));
      expect(store.permissions?.().canUseRigShortcuts).toBe(false);

      const makeKeyEvent = (
        key: string,
        extra: Partial<{ code: string; shiftKey: boolean; altKey: boolean }> = {},
      ) => ({
        key,
        code: extra.code ?? '',
        repeat: false,
        defaultPrevented: false,
        target: null,
        ctrlKey: false,
        metaKey: false,
        altKey: extra.altKey ?? false,
        shiftKey: extra.shiftKey ?? false,
        preventDefault: vi.fn(),
      });

      const blockedEvents = [
        makeKeyEvent('1'),
        makeKeyEvent('2'),
        makeKeyEvent('3'),
        makeKeyEvent('4'),
        makeKeyEvent('5'),
        makeKeyEvent('6'),
        makeKeyEvent('r'),
        makeKeyEvent('R', { shiftKey: true }),
        makeKeyEvent('x'),
        makeKeyEvent('w'),
        makeKeyEvent('l'),
        makeKeyEvent(' ', { code: 'Space' }),
        makeKeyEvent('['),
        makeKeyEvent(']'),
        makeKeyEvent('ArrowLeft', { altKey: true }),
        makeKeyEvent('ArrowRight', { altKey: true }),
      ];

      for (const evt of blockedEvents) {
        dom.emitWindowEvent('keydown', evt);
        expect(evt.preventDefault).not.toHaveBeenCalled();
      }

      expect(spies.driveToAnchor).not.toHaveBeenCalled();
      expect(spies.toggleOverlay).not.toHaveBeenCalled();
      expect(spies.togglePlay).not.toHaveBeenCalled();
      expect(spies.resetToStart).not.toHaveBeenCalled();
      expect(spies.step).not.toHaveBeenCalled();
      expect(spies.setLoop).not.toHaveBeenCalled();
      expect(spies.showToast).not.toHaveBeenCalled();

      const gEvent = makeKeyEvent('g');
      dom.emitWindowEvent('keydown', gEvent);
      expect(spies.toggleGraphicsPanel).toHaveBeenCalledTimes(1);
      expect(gEvent.preventDefault).toHaveBeenCalledTimes(1);
      dom.emitWindowEvent('keydown', makeKeyEvent('Escape'));
      expect(store.viewport.graphicsPanelOpen()).toBe(false);

      dom.emitWindowEvent('keydown', makeKeyEvent('c'));
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('sweep');
      dom.emitWindowEvent('keydown', makeKeyEvent('Escape'));
      expect(spies.setWorkspaceMode).toHaveBeenCalledWith('rig');

      setPresenting(true);
      expect(store.permissions?.().canUseRigShortcuts).toBe(true);

      for (let i = 0; i < STANDARD_CAMERA_ANCHOR_IDS.length; i += 1) {
        const keyEvt = makeKeyEvent(String(i + 1));
        dom.emitWindowEvent('keydown', keyEvt);
        expect(keyEvt.preventDefault).toHaveBeenCalledTimes(1);
        expect(spies.driveToAnchor).toHaveBeenLastCalledWith(STANDARD_CAMERA_ANCHOR_IDS[i]);
      }

      const rEvent = makeKeyEvent('r');
      dom.emitWindowEvent('keydown', rEvent);
      expect(rEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(spies.driveToAnchor).toHaveBeenLastCalledWith('threeQuarter');

      const xEvent = makeKeyEvent('x');
      dom.emitWindowEvent('keydown', xEvent);
      expect(xEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(spies.toggleOverlay).toHaveBeenCalledWith('opaqueBody');

      const wEvent = makeKeyEvent('w');
      dom.emitWindowEvent('keydown', wEvent);
      expect(wEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(spies.toggleOverlay).toHaveBeenCalledWith('opaqueWheels');

      const spaceEvent = makeKeyEvent(' ', { code: 'Space' });
      dom.emitWindowEvent('keydown', spaceEvent);
      expect(spaceEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(spies.togglePlay).toHaveBeenCalledTimes(1);
    });

    it('closes both vehicleSummaryOpen and layersPopoverOpen whenever presenting transitions to false even while workspaceMode stays rig', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setWsMode, setPresenting } = createMockWiringStore({
        workspaceMode: 'rig',
        presenting: true,
      });

      dom.renderWithStore(store, () => App({ store }));

      store.viewport.setVehicleSummaryOpen(true);
      store.viewport.setLayersPopoverOpen(true);
      expect(store.viewport.vehicleSummaryOpen()).toBe(true);
      expect(store.viewport.layersPopoverOpen()).toBe(true);

      setPresenting(false);
      expect(store.workspaceMode()).toBe('rig');
      expect(store.viewport.vehicleSummaryOpen()).toBe(false);
      expect(store.viewport.layersPopoverOpen()).toBe(false);

      store.viewport.setVehicleSummaryOpen(true);
      store.viewport.setLayersPopoverOpen(true);
      expect(store.viewport.vehicleSummaryOpen()).toBe(false);
      expect(store.viewport.layersPopoverOpen()).toBe(false);

      setPresenting(true);
      store.viewport.setVehicleSummaryOpen(true);
      store.viewport.setLayersPopoverOpen(true);
      expect(store.viewport.vehicleSummaryOpen()).toBe(true);
      expect(store.viewport.layersPopoverOpen()).toBe(true);

      setWsMode('sweep');
      expect(store.viewport.vehicleSummaryOpen()).toBe(false);
      expect(store.viewport.layersPopoverOpen()).toBe(false);
    });
  });
});
