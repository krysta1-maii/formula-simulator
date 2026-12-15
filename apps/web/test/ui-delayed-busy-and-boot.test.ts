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
  type EpisodeBundleV2,
  type FeasibilityReportV1,
  type SubsystemId,
} from '@fs01/protocol';
import type {
  PresentationLifecycleState,
  PresentationPrepareCause,
} from '../src/domain/machines';
import {
  SKETCH_PLATE_REGISTRY,
  WorkstationContext,
  createWorkstationSourceModeMachine,
  type WorkstationStore,
  type WorkstationWorkspaceMode,
} from '../src/domain/workstation';
import {
  LoadingSpinner,
  type LoadingSpinnerProps,
  type SpinnerSize,
  type SpinnerTone,
} from '../src/ui/components/LoadingSpinner';
import { RigStagePane } from '../src/ui/components/RigStagePane';
import { RightOscilloscopeColumn } from '../src/ui/components/RightOscilloscopeColumn';
import {
  createDelayedBusy,
  type DelayedBusyOptions,
} from '../src/ui/hooks/delayed-busy';
import {
  deferAfterSpinnerPaintOrHidden,
  waitForVisiblePaintCommit,
  type VisiblePaintCommitHooks,
} from '../src/ui/hooks/paint-commit';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(HERE, '..');
const STYLES_DIR = resolve(WEB_DIR, 'src/ui/styles');

type TestDomChild = TestDomNode | string | (() => unknown);

interface TestDomNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: Array<TestDomChild>;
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

  const findDirectChildren = (parent: TestDomNode): TestDomNode[] => {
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
        out.push(item as TestDomNode);
      }
    };
    for (const child of parent.children ?? []) visit(child);
    return out;
  };

  return {
    install,
    docListeners,
    renderStandalone,
    renderWithStore,
    findAll,
    findOne,
    findDirectChildren,
    collectText,
  };
}

interface MockBootStoreOptions {
  readonly mounted?: boolean;
  readonly appReady?: boolean;
  readonly bootError?: string | null;
  readonly bundle?: EpisodeBundleV2 | null;
  readonly suspended?: boolean;
  readonly violations?: FeasibilityReportV1['violations'];
  readonly presentationState?: PresentationLifecycleState;
  readonly presentationCause?: PresentationPrepareCause | null;
  readonly presentationUnveiling?: boolean;
  readonly presenting?: boolean;
}

function createMockBootStore(opts: MockBootStoreOptions = {}) {
  const [wsMode, setWsMode] = createSignal<WorkstationWorkspaceMode>('rig');
  const [leftBenchMode, setLeftBenchMode] = createSignal<'setup' | 'excitation'>('setup');
  const [mounted, setMounted] = createSignal<boolean>(opts.mounted ?? false);
  const [appReady, setAppReady] = createSignal<boolean>(opts.appReady ?? false);
  const [bootError, setBootError] = createSignal<string | null>(opts.bootError ?? null);
  const [bundle, setBundle] = createSignal<EpisodeBundleV2 | null>(opts.bundle ?? null);
  const [suspended, setSuspended] = createSignal<boolean>(opts.suspended ?? false);
  const [sourceKind] = createSignal<'live-experiment'>('live-experiment');
  const [vehicleSummaryOpen, setVehicleSummaryOpen] = createSignal<boolean>(false);
  const [layersPopoverOpen, setLayersPopoverOpen] = createSignal<boolean>(false);
  const [graphicsPanelOpen, setGraphicsPanelOpen] = createSignal<boolean>(false);
  const [loop, setLoop] = createSignal<boolean>(false);
  const [overlaysState, setOverlaysState] = createSignal(DEFAULT_SCENE_OVERLAYS);
  const [hoveredSubsystem, setHoveredSubsystem] = createSignal<SubsystemId | null>(null);
  const [presentationState, setPresentationState] = createSignal<PresentationLifecycleState>(
    opts.presentationState ?? 'booting',
  );
  const [presentationCause, setPresentationCause] = createSignal<PresentationPrepareCause | null>(
    opts.presentationCause ?? null,
  );
  const [presentationUnveiling, setPresentationUnveiling] = createSignal<boolean>(
    opts.presentationUnveiling ?? false,
  );
  const [presenting, setPresenting] = createSignal<boolean>(
    opts.presenting ?? (opts.presentationState === 'presenting'),
  );

  const retryPresentation = vi.fn();

  const feasibilityReport: FeasibilityReportV1 = opts.violations
    ? {
        feasible: !(opts.suspended ?? false),
        violations: opts.violations,
        slices: [],
      }
    : createFeasibleReport();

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

  const store = {
    workspaceMode: wsMode,
    leftBenchMode,
    sourceMode: sourceModeMachine.sourceMode,
    permissions: sourceModeMachine.permissions,
    selfTestOpen: () => false,
    selfTestLoading: () => false,
    selfTestReport: () => null,
    selfTestError: () => null,
    toastMessage: () => null,
    bootError,
    shellReady: () => true,
    appReady,
    capabilities: () => ({ nativeFileDialog: false, nativeSweep: false, nativeParquetExport: false }),
    setWorkspaceMode: setWsMode,
    setLeftBenchMode,
    setSelfTestOpen: vi.fn(),
    showToast: vi.fn(),
    runSelfTests: vi.fn(async () => null),
    exportPoster: vi.fn(async () => null),
    physics: {
      status: () => (bundle() ? 'ready' : 'solving'),
      mode: () => 'dynamic_episode',
      sourceKind,
      importedFileName: () => null,
      progress: () => (bundle() ? 1 : 0),
      solvedSampleCount: () => (bundle() ? 251 : 0),
      totalSampleCount: () => 251,
      suspended,
      failureReason: () => null,
      feasibilityReport: () => feasibilityReport,
      getSliceForPath: () => null,
      boundary: () => ({ ...DEFAULT_BOUNDARY_CONDITION_V1 }),
      episodeEpoch: () => (bundle() ? 1 : 0),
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
      loop,
      suspended,
      focusTrackId: () => 'active',
      isStartAligned: () => true,
      isFlagAligned: () => false,
      play: vi.fn(),
      pause: vi.fn(),
      togglePlay: vi.fn(),
      resetToStart: vi.fn(),
      step: vi.fn(),
      seekTime: vi.fn(),
      seekAndPause: vi.fn(),
      setRate: vi.fn(),
      setLoop,
      setFocusTrack: vi.fn(),
    },
    camera: {
      projection: () => 'perspective',
      anchorStates: () => ({ threeQuarter: 'aligned' }),
      poseSnapshot: () => createDefaultCameraPoseSnapshot(),
      driveToAnchor: vi.fn(),
      setProjection: vi.fn(),
    },
    overlays: {
      overlays: overlaysState,
      toggleOverlay: vi.fn((key: keyof typeof DEFAULT_SCENE_OVERLAYS) => {
        const next = { ...overlaysState(), [key]: !overlaysState()[key] };
        setOverlaysState(next);
        return next;
      }),
    },
    viewport: {
      mounted,
      presentationState,
      presentationCause,
      presentationUnveiling,
      presenting,
      retryPresentation,
      activeBackend: () => 'initializing',
      graphicsPanelOpen,
      vehicleSummaryOpen,
      layersPopoverOpen,
      hoveredSubsystem,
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
      setVehicleSummaryOpen,
      toggleVehicleSummary: vi.fn(() => setVehicleSummaryOpen((v) => !v)),
      setLayersPopoverOpen,
      toggleLayersPopover: vi.fn(() => setLayersPopoverOpen((v) => !v)),
      refreshTelemetry: vi.fn(),
      setGraphicsPreset: vi.fn(),
      updateGraphicsSettings: vi.fn(),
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
  } as unknown as WorkstationStore;

  return {
    store,
    setMounted,
    setAppReady,
    setBootError,
    setBundle,
    setSuspended,
    setHoveredSubsystem,
    setPresentationState,
    setPresentationCause,
    setPresentationUnveiling,
    setPresenting,
    retryPresentation,
  };
}

const MOCK_EPISODE_BUNDLE = { version: 3 } as unknown as EpisodeBundleV2;

describe('PR-1 delayed-busy primitives, LoadingSpinner, and dual-stage boot overlays', () => {
  afterEach(() => {
    while (pendingDisposers.length > 0) {
      pendingDisposers.pop()?.();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('createDelayedBusy', () => {
    it('never flips visible to true for short busy pulses under default 150ms delay', () => {
      vi.useFakeTimers();

      let setRawBusy!: (v: boolean) => void;
      let visible!: () => boolean;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        const [rawBusy, updateRawBusy] = createSignal(false);
        setRawBusy = updateRawBusy;
        visible = createDelayedBusy(rawBusy);
      });

      expect(visible()).toBe(false);

      setRawBusy(true);
      expect(visible()).toBe(false);

      vi.advanceTimersByTime(149);
      expect(visible()).toBe(false);

      setRawBusy(false);
      vi.advanceTimersByTime(500);
      expect(visible()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      setRawBusy(true);
      vi.advanceTimersByTime(80);
      setRawBusy(false);
      vi.advanceTimersByTime(300);
      expect(visible()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('flips true at 150ms and holds visible for at least 220ms even when rawBusy drops at 160ms', () => {
      vi.useFakeTimers();

      let setRawBusy!: (v: boolean) => void;
      let visible!: () => boolean;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        const [rawBusy, updateRawBusy] = createSignal(false);
        setRawBusy = updateRawBusy;
        visible = createDelayedBusy(rawBusy);
      });

      setRawBusy(true);
      vi.advanceTimersByTime(149);
      expect(visible()).toBe(false);

      vi.advanceTimersByTime(1);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(10);
      setRawBusy(false);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(209);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(1);
      expect(visible()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('clears immediately without extra hold once busy duration exceeds showDelayMs + minVisibleMs', () => {
      vi.useFakeTimers();

      let setRawBusy!: (v: boolean) => void;
      let visible!: () => boolean;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        const [rawBusy, updateRawBusy] = createSignal(false);
        setRawBusy = updateRawBusy;
        visible = createDelayedBusy(rawBusy);
      });

      setRawBusy(true);
      vi.advanceTimersByTime(150);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(300);
      expect(visible()).toBe(true);

      setRawBusy(false);
      expect(visible()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps visible continuously true without flicker when rawBusy re-triggers during min-visible hold', () => {
      vi.useFakeTimers();

      let setRawBusy!: (v: boolean) => void;
      let visible!: () => boolean;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        const [rawBusy, updateRawBusy] = createSignal(false);
        setRawBusy = updateRawBusy;
        visible = createDelayedBusy(rawBusy);
      });

      setRawBusy(true);
      vi.advanceTimersByTime(150);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(10);
      setRawBusy(false);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(90);
      setRawBusy(true);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(130);
      expect(visible()).toBe(true);

      vi.advanceTimersByTime(120);
      expect(visible()).toBe(true);

      setRawBusy(false);
      vi.advanceTimersByTime(0);
      expect(visible()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('honors custom options including zero showDelayMs and zero minVisibleMs', () => {
      vi.useFakeTimers();

      const customOpts: DelayedBusyOptions = { showDelayMs: 60, minVisibleMs: 100 };
      let setCustomBusy!: (v: boolean) => void;
      let customVisible!: () => boolean;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        const [rawBusy, updateRawBusy] = createSignal(false);
        setCustomBusy = updateRawBusy;
        customVisible = createDelayedBusy(rawBusy, customOpts);
      });

      setCustomBusy(true);
      vi.advanceTimersByTime(59);
      expect(customVisible()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(customVisible()).toBe(true);
      vi.advanceTimersByTime(10);
      setCustomBusy(false);
      vi.advanceTimersByTime(89);
      expect(customVisible()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(customVisible()).toBe(false);

      const zeroOpts: DelayedBusyOptions = { showDelayMs: 0, minVisibleMs: 0 };
      let setZeroBusy!: (v: boolean) => void;
      let zeroVisible!: () => boolean;
      createRoot((dispose) => {
        pendingDisposers.push(dispose);
        const [rawBusy, updateRawBusy] = createSignal(false);
        setZeroBusy = updateRawBusy;
        zeroVisible = createDelayedBusy(rawBusy, zeroOpts);
      });

      setZeroBusy(true);
      vi.advanceTimersByTime(0);
      expect(zeroVisible()).toBe(true);
      setZeroBusy(false);
      vi.advanceTimersByTime(0);
      expect(zeroVisible()).toBe(false);
    });

    it('cancels all pending show and hide timers when the reactive root is disposed', () => {
      vi.useFakeTimers();

      let disposeShow!: () => void;
      let setShowBusy!: (v: boolean) => void;
      let showVisible!: () => boolean;
      createRoot((dispose) => {
        disposeShow = dispose;
        const [rawBusy, updateRawBusy] = createSignal(false);
        setShowBusy = updateRawBusy;
        showVisible = createDelayedBusy(rawBusy);
      });

      setShowBusy(true);
      vi.advanceTimersByTime(50);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      disposeShow();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(500);
      expect(showVisible()).toBe(false);

      let disposeHide!: () => void;
      let setHideBusy!: (v: boolean) => void;
      let hideVisible!: () => boolean;
      createRoot((dispose) => {
        disposeHide = dispose;
        const [rawBusy, updateRawBusy] = createSignal(false);
        setHideBusy = updateRawBusy;
        hideVisible = createDelayedBusy(rawBusy);
      });

      setHideBusy(true);
      vi.advanceTimersByTime(150);
      expect(hideVisible()).toBe(true);
      vi.advanceTimersByTime(10);
      setHideBusy(false);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      disposeHide();
      expect(vi.getTimerCount()).toBe(0);
      expect(() => vi.advanceTimersByTime(500)).not.toThrow();
      expect(hideVisible()).toBe(true);
    });
  });

  describe('waitForVisiblePaintCommit and deferAfterSpinnerPaintOrHidden', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const installPaintBarrierHarness = (initialVisibility: 'visible' | 'hidden' = 'visible') => {
      let visibilityState: 'visible' | 'hidden' = initialVisibility;
      const docListeners = new Map<string, Set<() => void>>();
      const mockDoc = {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener(type: string, fn: () => void) {
          if (!docListeners.has(type)) docListeners.set(type, new Set());
          docListeners.get(type)!.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          docListeners.get(type)?.delete(fn);
        },
      };

      let nextRafId = 1;
      const rafQueue = new Map<number, FrameRequestCallback>();
      const requestRaf = vi.fn((cb: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.set(id, cb);
        return id;
      });
      const cancelRaf = vi.fn((id: number) => {
        rafQueue.delete(id);
      });

      interface FakeChannelRecord {
        readonly port1Close: ReturnType<typeof vi.fn>;
        readonly port2Close: ReturnType<typeof vi.fn>;
        readonly deliver: () => void;
        delivered: boolean;
      }

      const channels: FakeChannelRecord[] = [];
      const pendingMessages: Array<() => void> = [];

      class FakeMessageChannel {
        readonly port1: {
          onmessage: ((ev: MessageEvent) => void) | null;
          close: ReturnType<typeof vi.fn>;
        };
        readonly port2: {
          postMessage: (data: unknown) => void;
          close: ReturnType<typeof vi.fn>;
        };

        constructor() {
          const port1Close = vi.fn();
          const port2Close = vi.fn();
          const port1 = {
            onmessage: null as ((ev: MessageEvent) => void) | null,
            close: port1Close,
          };
          const record: FakeChannelRecord = {
            port1Close,
            port2Close,
            delivered: false,
            deliver: () => {
              if (record.delivered) return;
              record.delivered = true;
              port1.onmessage?.({ data: null } as MessageEvent);
            },
          };
          const port2 = {
            postMessage: () => {
              pendingMessages.push(record.deliver);
            },
            close: port2Close,
          };
          this.port1 = port1;
          this.port2 = port2;
          channels.push(record);
        }
      }

      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
      vi.stubGlobal('document', mockDoc);
      vi.stubGlobal('requestAnimationFrame', requestRaf);
      vi.stubGlobal('cancelAnimationFrame', cancelRaf);
      vi.stubGlobal('MessageChannel', FakeMessageChannel);

      const setVisibility = (next: 'visible' | 'hidden') => {
        visibilityState = next;
        for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) {
          fn();
        }
      };

      const flushNextRaf = (nowMs = 16.7): boolean => {
        const first = rafQueue.entries().next();
        if (first.done) return false;
        const [id, cb] = first.value;
        rafQueue.delete(id);
        cb(nowMs);
        return true;
      };

      const flushNextMessage = (): boolean => {
        const next = pendingMessages.shift();
        if (!next) return false;
        next();
        return true;
      };

      const visibilityListenerCount = (): number => docListeners.get('visibilitychange')?.size ?? 0;

      return {
        rafQueue,
        requestRaf,
        cancelRaf,
        channels,
        pendingMessages,
        setTimeoutSpy,
        setIntervalSpy,
        setVisibility,
        flushNextRaf,
        flushNextMessage,
        visibilityListenerCount,
      };
    };

    it('commits visible paint via rAF -> MessageChannel with zero setTimeout or setInterval calls', () => {
      const h = installPaintBarrierHarness('visible');
      const order: string[] = [];
      const hooks: VisiblePaintCommitHooks = {
        onBeforePaintInRaf: vi.fn(() => {
          order.push('raf');
          return true;
        }),
        onPaintCommitted: vi.fn(() => {
          order.push('commit');
        }),
        onAbortedBeforeCommit: vi.fn(() => {
          order.push('abort');
        }),
      };

      const cancel = waitForVisiblePaintCommit(hooks);

      expect(h.requestRaf).toHaveBeenCalledTimes(1);
      expect(h.channels).toHaveLength(0);
      expect(hooks.onBeforePaintInRaf).not.toHaveBeenCalled();
      expect(hooks.onPaintCommitted).not.toHaveBeenCalled();

      expect(h.flushNextRaf()).toBe(true);
      expect(hooks.onBeforePaintInRaf).toHaveBeenCalledTimes(1);
      expect(hooks.onPaintCommitted).not.toHaveBeenCalled();
      expect(h.channels).toHaveLength(1);
      expect(h.pendingMessages).toHaveLength(1);

      expect(h.flushNextMessage()).toBe(true);
      expect(hooks.onPaintCommitted).toHaveBeenCalledTimes(1);
      expect(hooks.onAbortedBeforeCommit).not.toHaveBeenCalled();
      expect(order).toEqual(['raf', 'commit']);
      expect(h.channels[0]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[0]!.port2Close).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();

      expect(() => {
        cancel();
        cancel();
      }).not.toThrow();
      expect(hooks.onPaintCommitted).toHaveBeenCalledTimes(1);
    });

    it('defers while document starts hidden and arms rAF -> MessageChannel only after becoming visible', () => {
      const h = installPaintBarrierHarness('hidden');
      const onBeforePaintInRaf = vi.fn(() => true);
      const onPaintCommitted = vi.fn();
      const onAbortedBeforeCommit = vi.fn();

      waitForVisiblePaintCommit({
        onBeforePaintInRaf,
        onPaintCommitted,
        onAbortedBeforeCommit,
      });

      expect(h.requestRaf).not.toHaveBeenCalled();
      expect(h.channels).toHaveLength(0);
      expect(h.visibilityListenerCount()).toBe(1);
      expect(onBeforePaintInRaf).not.toHaveBeenCalled();
      expect(onPaintCommitted).not.toHaveBeenCalled();

      h.setVisibility('hidden');
      expect(h.requestRaf).not.toHaveBeenCalled();
      expect(onPaintCommitted).not.toHaveBeenCalled();

      h.setVisibility('visible');
      expect(h.requestRaf).toHaveBeenCalledTimes(1);
      expect(onPaintCommitted).not.toHaveBeenCalled();

      expect(h.flushNextRaf()).toBe(true);
      expect(onBeforePaintInRaf).toHaveBeenCalledTimes(1);
      expect(onPaintCommitted).not.toHaveBeenCalled();

      expect(h.flushNextMessage()).toBe(true);
      expect(onPaintCommitted).toHaveBeenCalledTimes(1);
      expect(onAbortedBeforeCommit).not.toHaveBeenCalled();
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();
    });

    it('aborts pending commit on mid-wait visibilitychange -> hidden and re-arms rAF -> MessageChannel on visible', () => {
      const h = installPaintBarrierHarness('visible');
      const events: string[] = [];
      const onBeforePaintInRaf = vi.fn(() => {
        events.push('raf');
        return true;
      });
      const onPaintCommitted = vi.fn(() => {
        events.push('commit');
      });
      const onAbortedBeforeCommit = vi.fn(() => {
        events.push('abort');
      });

      waitForVisiblePaintCommit({
        onBeforePaintInRaf,
        onPaintCommitted,
        onAbortedBeforeCommit,
      });

      expect(h.flushNextRaf()).toBe(true);
      expect(onBeforePaintInRaf).toHaveBeenCalledTimes(1);
      expect(h.channels).toHaveLength(1);
      expect(onPaintCommitted).not.toHaveBeenCalled();

      h.setVisibility('hidden');
      expect(onAbortedBeforeCommit).toHaveBeenCalledTimes(1);
      expect(h.channels[0]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[0]!.port2Close).toHaveBeenCalledTimes(1);
      expect(onPaintCommitted).not.toHaveBeenCalled();

      expect(h.flushNextMessage()).toBe(true);
      expect(onPaintCommitted).not.toHaveBeenCalled();

      h.setVisibility('hidden');
      expect(onAbortedBeforeCommit).toHaveBeenCalledTimes(1);

      h.setVisibility('visible');
      expect(h.requestRaf).toHaveBeenCalledTimes(2);
      expect(h.flushNextRaf()).toBe(true);
      expect(onBeforePaintInRaf).toHaveBeenCalledTimes(2);
      expect(h.channels).toHaveLength(2);
      expect(onPaintCommitted).not.toHaveBeenCalled();

      expect(h.flushNextMessage()).toBe(true);
      expect(onPaintCommitted).toHaveBeenCalledTimes(1);
      expect(events).toEqual(['raf', 'abort', 'raf', 'commit']);
      expect(h.channels[1]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[1]!.port2Close).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();
    });

    it('re-requests rAF when onBeforePaintInRaf returns false until ready and handles hidden before retry', () => {
      const h = installPaintBarrierHarness('visible');
      let attempts = 0;
      const onBeforePaintInRaf = vi.fn(() => {
        attempts += 1;
        return attempts >= 3;
      });
      const onPaintCommitted = vi.fn();
      const onAbortedBeforeCommit = vi.fn();

      waitForVisiblePaintCommit({
        onBeforePaintInRaf,
        onPaintCommitted,
        onAbortedBeforeCommit,
      });

      expect(h.flushNextRaf()).toBe(true);
      expect(onBeforePaintInRaf).toHaveBeenCalledTimes(1);
      expect(h.channels).toHaveLength(0);
      expect(h.requestRaf).toHaveBeenCalledTimes(2);

      expect(h.flushNextRaf()).toBe(true);
      expect(onBeforePaintInRaf).toHaveBeenCalledTimes(2);
      expect(h.channels).toHaveLength(0);
      expect(h.requestRaf).toHaveBeenCalledTimes(3);

      h.setVisibility('hidden');
      expect(h.cancelRaf).toHaveBeenCalledTimes(1);
      expect(onAbortedBeforeCommit).not.toHaveBeenCalled();
      expect(h.rafQueue.size).toBe(0);

      h.setVisibility('visible');
      expect(h.requestRaf).toHaveBeenCalledTimes(4);
      expect(h.flushNextRaf()).toBe(true);
      expect(onBeforePaintInRaf).toHaveBeenCalledTimes(3);
      expect(h.channels).toHaveLength(1);

      expect(h.flushNextMessage()).toBe(true);
      expect(onPaintCommitted).toHaveBeenCalledTimes(1);
      expect(onAbortedBeforeCommit).not.toHaveBeenCalled();
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();
    });

    it('cancels waitForVisiblePaintCommit idempotently across rAF, MessageChannel, and hidden phases', () => {
      const h = installPaintBarrierHarness('visible');

      const rafOnBefore = vi.fn(() => true);
      const rafOnCommit = vi.fn();
      const cancelDuringRaf = waitForVisiblePaintCommit({
        onBeforePaintInRaf: rafOnBefore,
        onPaintCommitted: rafOnCommit,
      });
      cancelDuringRaf();
      cancelDuringRaf();
      expect(h.cancelRaf).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.flushNextRaf()).toBe(false);
      expect(rafOnBefore).not.toHaveBeenCalled();
      expect(rafOnCommit).not.toHaveBeenCalled();

      const mcOnBefore = vi.fn(() => true);
      const mcOnCommit = vi.fn();
      const mcOnAbort = vi.fn();
      const cancelDuringMc = waitForVisiblePaintCommit({
        onBeforePaintInRaf: mcOnBefore,
        onPaintCommitted: mcOnCommit,
        onAbortedBeforeCommit: mcOnAbort,
      });
      expect(h.flushNextRaf()).toBe(true);
      expect(mcOnBefore).toHaveBeenCalledTimes(1);
      expect(h.channels).toHaveLength(1);
      cancelDuringMc();
      cancelDuringMc();
      expect(h.channels[0]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[0]!.port2Close).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.flushNextMessage()).toBe(true);
      expect(mcOnCommit).not.toHaveBeenCalled();
      expect(mcOnAbort).not.toHaveBeenCalled();

      h.setVisibility('hidden');
      const hiddenOnBefore = vi.fn(() => true);
      const hiddenOnCommit = vi.fn();
      const cancelWhileHidden = waitForVisiblePaintCommit({
        onBeforePaintInRaf: hiddenOnBefore,
        onPaintCommitted: hiddenOnCommit,
      });
      expect(h.visibilityListenerCount()).toBe(1);
      cancelWhileHidden();
      expect(h.visibilityListenerCount()).toBe(0);
      h.setVisibility('visible');
      expect(h.rafQueue.size).toBe(0);
      expect(hiddenOnBefore).not.toHaveBeenCalled();
      expect(hiddenOnCommit).not.toHaveBeenCalled();
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();
    });

    it('supports real MessageChannel, queueMicrotask fallback, and non-DOM headless commits with zero timers', async () => {
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

      let realRafCb: FrameRequestCallback | null = null;
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        realRafCb = cb;
        return 1;
      });
      vi.stubGlobal('cancelAnimationFrame', vi.fn());
      vi.stubGlobal('document', {
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      });

      const realCommitDone = new Promise<void>((resolve) => {
        waitForVisiblePaintCommit({
          onBeforePaintInRaf: () => true,
          onPaintCommitted: resolve,
        });
      });
      expect(realRafCb).not.toBeNull();
      realRafCb!(16.7);
      await realCommitDone;

      vi.stubGlobal('MessageChannel', undefined);
      const fallbackRafQueue: FrameRequestCallback[] = [];
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        fallbackRafQueue.push(cb);
        return fallbackRafQueue.length + 1;
      });
      const fallbackCommit = vi.fn();
      waitForVisiblePaintCommit({
        onBeforePaintInRaf: () => true,
        onPaintCommitted: fallbackCommit,
      });
      expect(fallbackRafQueue).toHaveLength(1);
      fallbackRafQueue.shift()!(33.3);
      expect(fallbackCommit).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(fallbackCommit).not.toHaveBeenCalled();
      expect(fallbackRafQueue).toHaveLength(1);
      fallbackRafQueue.shift()!(50.0);
      expect(fallbackCommit).toHaveBeenCalledTimes(1);

      vi.unstubAllGlobals();
      vi.stubGlobal('document', undefined);
      vi.stubGlobal('requestAnimationFrame', undefined);
      vi.stubGlobal('cancelAnimationFrame', undefined);

      const headlessOrder: string[] = [];
      const headlessDone = new Promise<void>((resolve) => {
        waitForVisiblePaintCommit({
          onBeforePaintInRaf: () => {
            headlessOrder.push('before');
            return true;
          },
          onPaintCommitted: () => {
            headlessOrder.push('committed');
            resolve();
          },
        });
      });
      await headlessDone;
      expect(headlessOrder).toEqual(['before', 'committed']);
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(setIntervalSpy).not.toHaveBeenCalled();
    });

    it('defers spinner work across rAF -> MessageChannel when visible and flushes immediately on hidden transition', () => {
      const h = installPaintBarrierHarness('visible');

      const visibleWork = vi.fn();
      deferAfterSpinnerPaintOrHidden(visibleWork);
      expect(h.requestRaf).toHaveBeenCalledTimes(1);
      expect(h.channels).toHaveLength(0);
      expect(visibleWork).not.toHaveBeenCalled();

      expect(h.flushNextRaf()).toBe(true);
      expect(visibleWork).not.toHaveBeenCalled();
      expect(h.channels).toHaveLength(1);
      expect(h.visibilityListenerCount()).toBe(0);

      expect(h.flushNextMessage()).toBe(true);
      expect(visibleWork).toHaveBeenCalledTimes(1);
      expect(h.channels[0]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[0]!.port2Close).toHaveBeenCalledTimes(1);

      const midHiddenWork = vi.fn();
      deferAfterSpinnerPaintOrHidden(midHiddenWork);
      expect(h.requestRaf).toHaveBeenCalledTimes(2);
      expect(h.visibilityListenerCount()).toBe(1);
      expect(midHiddenWork).not.toHaveBeenCalled();

      h.setVisibility('hidden');
      expect(h.cancelRaf).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.channels).toHaveLength(2);
      expect(midHiddenWork).not.toHaveBeenCalled();

      expect(h.flushNextMessage()).toBe(true);
      expect(midHiddenWork).toHaveBeenCalledTimes(1);
      expect(h.channels[1]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[1]!.port2Close).toHaveBeenCalledTimes(1);
      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();
    });

    it('flushes deferAfterSpinnerPaintOrHidden without rAF when hidden, headless, or missing MessageChannel, and cancels cleanly', async () => {
      const h = installPaintBarrierHarness('hidden');

      const hiddenWork = vi.fn();
      deferAfterSpinnerPaintOrHidden(hiddenWork);
      expect(h.requestRaf).not.toHaveBeenCalled();
      expect(h.channels).toHaveLength(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.flushNextMessage()).toBe(true);
      expect(hiddenWork).toHaveBeenCalledTimes(1);

      const cancelledHiddenWork = vi.fn();
      const cancelHidden = deferAfterSpinnerPaintOrHidden(cancelledHiddenWork);
      expect(h.channels).toHaveLength(2);
      cancelHidden();
      cancelHidden();
      expect(h.channels[1]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[1]!.port2Close).toHaveBeenCalledTimes(1);
      expect(h.flushNextMessage()).toBe(true);
      expect(cancelledHiddenWork).not.toHaveBeenCalled();

      h.setVisibility('visible');
      const cancelledRafWork = vi.fn();
      const cancelRafWork = deferAfterSpinnerPaintOrHidden(cancelledRafWork);
      expect(h.requestRaf).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(1);
      cancelRafWork();
      cancelRafWork();
      expect(h.cancelRaf).toHaveBeenCalledTimes(1);
      expect(h.visibilityListenerCount()).toBe(0);
      expect(h.flushNextRaf()).toBe(false);
      expect(cancelledRafWork).not.toHaveBeenCalled();

      const cancelledPostRafWork = vi.fn();
      const cancelPostRaf = deferAfterSpinnerPaintOrHidden(cancelledPostRafWork);
      expect(h.flushNextRaf()).toBe(true);
      expect(h.channels).toHaveLength(3);
      cancelPostRaf();
      expect(h.channels[2]!.port1Close).toHaveBeenCalledTimes(1);
      expect(h.channels[2]!.port2Close).toHaveBeenCalledTimes(1);
      expect(h.flushNextMessage()).toBe(true);
      expect(cancelledPostRafWork).not.toHaveBeenCalled();

      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();

      vi.stubGlobal('document', undefined);
      vi.stubGlobal('requestAnimationFrame', undefined);
      vi.stubGlobal('MessageChannel', undefined);

      const microtaskWork = vi.fn();
      deferAfterSpinnerPaintOrHidden(microtaskWork);
      expect(microtaskWork).not.toHaveBeenCalled();
      await Promise.resolve();
      expect(microtaskWork).toHaveBeenCalledTimes(1);

      const cancelledMicrotaskWork = vi.fn();
      const cancelMicrotask = deferAfterSpinnerPaintOrHidden(cancelledMicrotaskWork);
      cancelMicrotask();
      await Promise.resolve();
      expect(cancelledMicrotaskWork).not.toHaveBeenCalled();

      expect(h.setTimeoutSpy).not.toHaveBeenCalled();
      expect(h.setIntervalSpy).not.toHaveBeenCalled();
    });
  });

  describe('LoadingSpinner', () => {
    it('renders inline SVG with zero canvas elements and defaults to decorative sm amber', () => {
      const dom = createDomRuntime();
      dom.install();

      const tree = dom.renderStandalone(() => LoadingSpinner({}));
      const root = dom.findOne(tree, (n) => hasClass(n, 'fs01-spinner'));

      expect(hasClass(root, 'fs01-spinner--sm')).toBe(true);
      expect(hasClass(root, 'fs01-spinner--amber')).toBe(true);
      expect(String(root.props['aria-hidden'])).toBe('true');
      expect(root.props.role).toBeUndefined();

      const svgs = dom.findAll(tree, (n) => n.tag === 'svg');
      expect(svgs.length).toBeGreaterThanOrEqual(1);
      expect(dom.findAll(tree, (n) => n.tag === 'canvas')).toHaveLength(0);

      const shapes = dom.findAll(svgs[0]!, (n) => n.tag === 'circle' || n.tag === 'path');
      expect(shapes.length).toBeGreaterThanOrEqual(1);
    });

    it('honors size, tone, class, and sets status accessibility attributes when labeled', () => {
      const dom = createDomRuntime();
      dom.install();

      const size: SpinnerSize = 'md';
      const tone: SpinnerTone = 'ink';
      const labeledProps: LoadingSpinnerProps = {
        size,
        tone,
        label: '正在初始化 3D 台架视口',
        class: 'custom-spinner-hook',
      };

      const labeledTree = dom.renderStandalone(() => LoadingSpinner(labeledProps));
      const labeledRoot = dom.findOne(labeledTree, (n) => hasClass(n, 'fs01-spinner'));

      expect(hasClass(labeledRoot, 'fs01-spinner--md')).toBe(true);
      expect(hasClass(labeledRoot, 'fs01-spinner--ink')).toBe(true);
      expect(hasClass(labeledRoot, 'custom-spinner-hook')).toBe(true);
      expect(labeledRoot.props.role).toBe('status');
      expect(labeledRoot.props['aria-label']).toBe('正在初始化 3D 台架视口');
      expect(labeledRoot.props['aria-hidden']).not.toBe('true');
      expect(labeledRoot.props['aria-hidden']).not.toBe(true);
      expect(dom.findAll(labeledTree, (n) => n.tag === 'svg').length).toBeGreaterThanOrEqual(1);
      expect(dom.findAll(labeledTree, (n) => n.tag === 'canvas')).toHaveLength(0);

      const compactTree = dom.renderStandalone(() =>
        LoadingSpinner({ size: 'xs', tone: 'neutral' }),
      );
      const compactRoot = dom.findOne(compactTree, (n) => hasClass(n, 'fs01-spinner'));
      expect(hasClass(compactRoot, 'fs01-spinner--xs')).toBe(true);
      expect(hasClass(compactRoot, 'fs01-spinner--neutral')).toBe(true);
      expect(String(compactRoot.props['aria-hidden'])).toBe('true');
      expect(compactRoot.props.role).toBeUndefined();
    });
  });

  describe('Stage 1 inline splash & Stage 2 boot loading overlays', () => {
    it('embeds #fs01BootSplash in index.html with reduced-motion fallback and zero blur, and clears root before render in main.tsx', () => {
      const indexHtml = readFileSync(resolve(WEB_DIR, 'index.html'), 'utf8');
      expect(indexHtml).toContain('fs01BootSplash');
      expect(indexHtml).toMatch(/id=["']fs01BootSplash["']/);
      expect(indexHtml).toContain('<svg');
      expect(indexHtml).not.toContain('<canvas');
      expect(indexHtml).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
      expect(indexHtml).not.toMatch(/backdrop-filter\s*:\s*blur/i);

      const mainTsx = readFileSync(resolve(WEB_DIR, 'src/main.tsx'), 'utf8');
      const replaceIdx = mainTsx.indexOf('replaceChildren()');
      const renderIdx = mainTsx.indexOf('render(');
      expect(replaceIdx).toBeGreaterThanOrEqual(0);
      expect(renderIdx).toBeGreaterThan(replaceIdx);

      const indexCss = readFileSync(resolve(STYLES_DIR, 'index.css'), 'utf8');
      expect(indexCss).toContain('./transitions.css');

      const transitionsCss = readFileSync(resolve(STYLES_DIR, 'transitions.css'), 'utf8');
      expect(transitionsCss).toContain('.fs01-spinner');
      expect(transitionsCss).toMatch(/@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)/);
      expect(transitionsCss).not.toMatch(/backdrop-filter\s*:\s*blur/i);
    });

    it('RigStagePane keeps .rig-stage-fallback mounted on setMounted(true) without presentation unveil, hides spinner on bootError, and unmounts only on presenting', () => {
      const dom = createDomRuntime();
      dom.install();

      const {
        store,
        setMounted,
        setBootError,
        setPresentationState,
        setPresenting,
      } = createMockBootStore({
        mounted: false,
        appReady: false,
        bootError: null,
        presentationState: 'booting',
        presentationCause: null,
        presentationUnveiling: false,
        presenting: false,
      });

      const bootTree = dom.renderWithStore(store, () => RigStagePane());
      const fallback = dom.findOne(bootTree, (n) => hasClass(n, 'rig-stage-fallback'));
      const spinners = dom.findAll(fallback, (n) => hasClass(n, 'fs01-spinner'));
      expect(spinners).toHaveLength(1);
      expect(dom.findAll(fallback, (n) => n.tag === 'svg').length).toBeGreaterThanOrEqual(1);
      expect(dom.findAll(fallback, (n) => n.tag === 'canvas')).toHaveLength(0);

      setBootError('WASM init failed');
      const errorTree = dom.renderWithStore(store, () => RigStagePane());
      const errorCanvasArea = dom.findOne(errorTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const errBanner = dom.findOne(errorCanvasArea, (n) => hasClass(n, 'rig-boot-error'));
      expect(dom.collectText(errBanner)).toContain('WASM init failed');
      expect(dom.findAll(errorCanvasArea, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);

      setBootError(null);
      setMounted(true);
      expect(store.appReady()).toBe(false);
      const mountedStillBootingTree = dom.renderWithStore(store, () => RigStagePane());
      const mountedStillBootingCanvas = dom.findOne(
        mountedStillBootingTree,
        (n) => hasClass(n, 'rig-stage-canvas-area'),
      );
      expect(dom.findAll(mountedStillBootingCanvas, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(1);
      expect(dom.findAll(mountedStillBootingCanvas, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);

      setPresentationState('presenting');
      setPresenting(true);
      const presentedTree = dom.renderWithStore(store, () => RigStagePane());
      const presentedCanvas = dom.findOne(presentedTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      expect(dom.findAll(presentedCanvas, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);
      expect(dom.findAll(presentedCanvas, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);

      const rigPaneSrc = readFileSync(
        resolve(HERE, '../src/ui/components/RigStagePane.tsx'),
        'utf8',
      );
      expect(rigPaneSrc).not.toContain('viewport.mounted()');
    });

    it('RigStagePane keeps .rig-stage-fallback outside #rigStageUnderlay while preparing(boot) even when mounted, inerts underlay, and gates pointer hover/pick until presenting', () => {
      const dom = createDomRuntime();
      dom.install();

      const {
        store,
        setHoveredSubsystem,
        setPresentationState,
        setPresenting,
      } = createMockBootStore({
        mounted: true,
        appReady: false,
        bootError: null,
        presentationState: 'preparing',
        presentationCause: 'boot',
        presenting: false,
        presentationUnveiling: false,
      });

      setHoveredSubsystem('frontTorsion');
      const tree = dom.renderWithStore(store, () => RigStagePane());
      const canvasArea = dom.findOne(tree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const underlay = dom.findOne(canvasArea, (n) => n.props.id === 'rigStageUnderlay');
      const directChildren = dom.findDirectChildren(canvasArea);

      expect(underlay.props.inert).toBe(true);
      expect(underlay.props['aria-hidden']).toBe('true');
      expect(dom.findAll(underlay, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);
      expect(dom.findAll(underlay, (n) => hasClass(n, 'rig-boot-error'))).toHaveLength(0);

      const fallback = directChildren.find((n) => hasClass(n, 'rig-stage-fallback'));
      expect(fallback).toBeDefined();
      expect(dom.findAll(fallback!, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);

      const viewportNode = dom.findOne(underlay, (n) => n.props.id === 'viewport');
      const onPointerMove = viewportNode.props.onPointerMove as (e: PointerEvent) => void;
      const onPointerDown = viewportNode.props.onPointerDown as (e: PointerEvent) => void;
      const onPointerUp = viewportNode.props.onPointerUp as (e: PointerEvent) => void;

      onPointerMove({ clientX: 120, clientY: 80, buttons: 0 } as PointerEvent);
      onPointerDown({ clientX: 120, clientY: 80, button: 0, shiftKey: false } as PointerEvent);
      onPointerUp({ clientX: 120, clientY: 80, button: 0 } as PointerEvent);

      expect(store.viewport.clearHover).toHaveBeenCalledTimes(1);
      expect(store.viewport.hoverAt).not.toHaveBeenCalled();
      expect(store.viewport.pickAt).not.toHaveBeenCalled();

      setHoveredSubsystem(null);
      setPresentationState('presenting');
      setPresenting(true);

      const presentingTree = dom.renderWithStore(store, () => RigStagePane());
      const presentingCanvas = dom.findOne(presentingTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const presentingUnderlay = dom.findOne(presentingCanvas, (n) => n.props.id === 'rigStageUnderlay');
      expect(presentingUnderlay.props.inert).toBe(false);
      expect(presentingUnderlay.props['aria-hidden']).toBeUndefined();
      expect(dom.findAll(presentingCanvas, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);

      const liveViewport = dom.findOne(presentingUnderlay, (n) => n.props.id === 'viewport');
      (liveViewport.props.onPointerMove as (e: PointerEvent) => void)({
        clientX: 150,
        clientY: 90,
        buttons: 0,
      } as PointerEvent);
      (liveViewport.props.onPointerDown as (e: PointerEvent) => void)({
        clientX: 150,
        clientY: 90,
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      (liveViewport.props.onPointerUp as (e: PointerEvent) => void)({
        clientX: 151,
        clientY: 91,
        button: 0,
      } as PointerEvent);

      expect(store.viewport.hoverAt).toHaveBeenCalledWith(150, 90);
      expect(store.viewport.pickAt).toHaveBeenCalledWith(151, 91);
    });

    it('RigStagePane unmounts .rig-stage-fallback on same-frame unveiling while keeping #rigStageUnderlay inert until presenting becomes true', () => {
      const dom = createDomRuntime();
      dom.install();

      const {
        store,
        setPresentationState,
        setPresentationCause,
        setPresentationUnveiling,
        setPresenting,
      } = createMockBootStore({
        mounted: true,
        appReady: false,
        bootError: null,
        presentationState: 'preparing',
        presentationCause: 'boot',
        presenting: false,
        presentationUnveiling: false,
      });

      const preparingTree = dom.renderWithStore(store, () => RigStagePane());
      expect(dom.findAll(preparingTree, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(1);

      setPresentationUnveiling(true);
      const unveilingTree = dom.renderWithStore(store, () => RigStagePane());
      const unveilingCanvas = dom.findOne(unveilingTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const unveilingUnderlay = dom.findOne(unveilingCanvas, (n) => n.props.id === 'rigStageUnderlay');

      expect(dom.findAll(unveilingCanvas, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);
      expect(unveilingUnderlay.props.inert).toBe(true);
      expect(unveilingUnderlay.props['aria-hidden']).toBe('true');

      const unveilingViewport = dom.findOne(unveilingUnderlay, (n) => n.props.id === 'viewport');
      (unveilingViewport.props.onPointerMove as (e: PointerEvent) => void)({
        clientX: 200,
        clientY: 140,
        buttons: 0,
      } as PointerEvent);
      (unveilingViewport.props.onPointerDown as (e: PointerEvent) => void)({
        clientX: 200,
        clientY: 140,
        button: 0,
        shiftKey: false,
      } as PointerEvent);
      (unveilingViewport.props.onPointerUp as (e: PointerEvent) => void)({
        clientX: 200,
        clientY: 140,
        button: 0,
      } as PointerEvent);
      expect(store.viewport.hoverAt).not.toHaveBeenCalled();
      expect(store.viewport.pickAt).not.toHaveBeenCalled();

      setPresentationUnveiling(false);
      setPresentationCause('activate');
      const activateTree = dom.renderWithStore(store, () => RigStagePane());
      const activateCanvas = dom.findOne(activateTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const activateUnderlay = dom.findOne(activateCanvas, (n) => n.props.id === 'rigStageUnderlay');
      expect(dom.findAll(activateCanvas, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);
      expect(activateUnderlay.props.inert).toBe(true);

      setPresentationState('presenting');
      setPresenting(true);
      const presentedTree = dom.renderWithStore(store, () => RigStagePane());
      const presentedUnderlay = dom.findOne(presentedTree, (n) => n.props.id === 'rigStageUnderlay');
      expect(presentedUnderlay.props.inert).toBe(false);
      expect(presentedUnderlay.props['aria-hidden']).toBeUndefined();
    });

    it('RigStagePane omits .rig-stage-fallback on failed + live-suspended, keeps #rigSuspendedOverlay opaque and spaced below .rig-boot-error, and exposes zero-timer retry button outside #rigStageUnderlay', () => {
      const dom = createDomRuntime();
      dom.install();

      const observedNodes: unknown[] = [];
      let disconnectCalls = 0;
      vi.stubGlobal(
        'ResizeObserver',
        class {
          observe(target: unknown) {
            observedNodes.push(target);
          }
          unobserve() {}
          disconnect() {
            disconnectCalls += 1;
          }
        },
      );

      const {
        store,
        setSuspended,
        setBootError,
        setPresentationState,
        setPresenting,
        retryPresentation,
      } = createMockBootStore({
        mounted: false,
        appReady: false,
        bootError: 'WebGPU & WebGL2 renderer init failed',
        suspended: true,
        violations: [
          {
            id: 'v-front-bumpstop',
            margin: -4.2,
            unit: 'mm',
            message: '前静平衡压穿',
            involvedPaths: ['setup.rodLengthDeltaMmF'],
          },
        ],
        presentationState: 'failed',
        presentationCause: 'boot',
        presenting: false,
        presentationUnveiling: false,
      });

      const failedSuspendedTree = dom.renderWithStore(store, () => RigStagePane());
      const canvasArea = dom.findOne(failedSuspendedTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const underlay = dom.findOne(canvasArea, (n) => n.props.id === 'rigStageUnderlay');
      const directChildren = dom.findDirectChildren(canvasArea);

      expect(underlay.props.inert).toBe(true);
      expect(underlay.props['aria-hidden']).toBe('true');
      expect(dom.findAll(canvasArea, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);
      expect(dom.findAll(underlay, (n) => hasClass(n, 'rig-boot-error'))).toHaveLength(0);
      expect(dom.findAll(underlay, (n) => n.props.id === 'rigSuspendedOverlay')).toHaveLength(0);

      const suspendedOverlay = directChildren.find((n) => n.props.id === 'rigSuspendedOverlay');
      expect(suspendedOverlay).toBeDefined();
      expect(suspendedOverlay!.props.inert).toBeUndefined();
      expect(hasClass(suspendedOverlay!, 'is-opaque-backdrop')).toBe(true);
      expect(hasClass(suspendedOverlay!, 'has-boot-error')).toBe(true);
      expect(suspendedOverlay!.props['data-opaque-backdrop']).toBe('true');
      expect(suspendedOverlay!.props['data-has-boot-error']).toBe('true');

      const jumpButtons = dom.findAll(
        suspendedOverlay!,
        (n) => n.props['data-violation-jump'] !== undefined,
      );
      expect(jumpButtons.length).toBeGreaterThan(0);
      (jumpButtons[0]!.props.onClick as () => void)();
      expect(store.setupTabs.openTab).toHaveBeenCalled();

      const bootErrorBanner = directChildren.find((n) => hasClass(n, 'rig-boot-error'));
      expect(bootErrorBanner).toBeDefined();
      expect(bootErrorBanner!.props.role).toBe('alert');
      expect(hasClass(bootErrorBanner!, 'is-stacked-above-suspended')).toBe(true);
      expect(dom.collectText(bootErrorBanner!)).toContain('WebGPU & WebGL2 renderer init failed');
      expect(observedNodes).toContain(bootErrorBanner);

      const retryBtn = dom.findOne(bootErrorBanner!, (n) => n.tag === 'button');
      expect(dom.collectText(retryBtn)).toContain('重试初始化');
      (retryBtn.props.onClick as () => void)();
      expect(retryPresentation).toHaveBeenCalledTimes(1);

      setSuspended(false);
      expect(disconnectCalls).toBeGreaterThanOrEqual(1);
      const failedLiveTree = dom.renderWithStore(store, () => RigStagePane());
      const failedLiveCanvas = dom.findOne(failedLiveTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      const failedLiveDirect = dom.findDirectChildren(failedLiveCanvas);
      const failedFallback = failedLiveDirect.find((n) => hasClass(n, 'rig-stage-fallback'));
      expect(failedFallback).toBeDefined();
      expect(hasClass(failedFallback!, 'is-error')).toBe(true);
      expect(dom.findAll(failedFallback!, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
      expect(dom.findAll(failedLiveCanvas, (n) => n.props.id === 'rigSuspendedOverlay')).toHaveLength(0);
      const failedLiveBanner = failedLiveDirect.find((n) => hasClass(n, 'rig-boot-error'));
      expect(failedLiveBanner).toBeDefined();
      expect(hasClass(failedLiveBanner!, 'is-stacked-above-suspended')).toBe(false);

      setBootError(null);
      setPresentationState('presenting');
      setPresenting(true);
      setSuspended(true);
      const presentingSuspendedTree = dom.renderWithStore(store, () => RigStagePane());
      const presentingSuspendedCanvas = dom.findOne(
        presentingSuspendedTree,
        (n) => hasClass(n, 'rig-stage-canvas-area'),
      );
      const presentingSuspendedOverlay = dom
        .findDirectChildren(presentingSuspendedCanvas)
        .find((n) => n.props.id === 'rigSuspendedOverlay');
      expect(presentingSuspendedOverlay).toBeDefined();
      expect(hasClass(presentingSuspendedOverlay!, 'is-opaque-backdrop')).toBe(false);
      expect(hasClass(presentingSuspendedOverlay!, 'has-boot-error')).toBe(false);
      expect(presentingSuspendedOverlay!.props['data-opaque-backdrop']).toBe('false');
      expect(presentingSuspendedOverlay!.props['data-has-boot-error']).toBe('false');
      expect(dom.findAll(presentingSuspendedCanvas, (n) => hasClass(n, 'rig-boot-error'))).toHaveLength(0);
    });

    it('RigStagePane enforces three-way mutual exclusion across summary, layers, and macro camera popovers and wires .rig-cam-bar.has-macro-open', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store } = createMockBootStore({
        mounted: true,
        appReady: true,
        bootError: null,
        bundle: MOCK_EPISODE_BUNDLE,
        presentationState: 'presenting',
        presenting: true,
      });

      const tree = dom.renderWithStore(store, () => RigStagePane());
      const camBar = dom.findOne(tree, (n) => hasClass(n, 'rig-cam-bar'));
      const macroBtn = dom.findOne(tree, (n) => n.props.id === 'btnMacroCamMenu');
      const summaryBtn = dom.findOne(tree, (n) => n.props.id === 'btnSummaryPop');
      const layersBtn = dom.findOne(tree, (n) => n.props.id === 'btnLayersPop');

      (layersBtn.props.onClick as () => void)();
      expect(store.viewport.layersPopoverOpen()).toBe(true);
      expect(hasClass(camBar, 'has-macro-open')).toBe(false);

      (macroBtn.props.onClick as () => void)();
      expect(store.viewport.layersPopoverOpen()).toBe(false);
      expect(store.viewport.vehicleSummaryOpen()).toBe(false);

      (summaryBtn.props.onClick as () => void)();
      expect(store.viewport.vehicleSummaryOpen()).toBe(true);

      (macroBtn.props.onClick as () => void)();
      expect(store.viewport.vehicleSummaryOpen()).toBe(false);

      (layersBtn.props.onClick as () => void)();
      expect(store.viewport.layersPopoverOpen()).toBe(true);

      (macroBtn.props.onClick as () => void)();
      expect(store.viewport.layersPopoverOpen()).toBe(false);

      const rigStageSource = readFileSync(
        resolve(HERE, '../src/ui/components/RigStagePane.tsx'),
        'utf8',
      );
      expect(rigStageSource).toContain("macroMenuOpen() ? 'rig-cam-bar has-macro-open' : 'rig-cam-bar'");
    });

    it('workstation.css & transitions.css enforce underlay isolation, opaque backdrop, non-overlapping boot error clearance, cam-bar z-index 24, and zero dead overlay rules via multi-block CSS parsing', () => {
      interface ParsedCssRuleBlock {
        readonly selectors: readonly string[];
        readonly declarations: ReadonlyMap<string, string>;
        readonly atRule: string | null;
      }

      const normalizeSelector = (raw: string): string => raw.trim().replace(/\s+/g, ' ');

      const splitSelectors = (prelude: string): string[] => {
        const selectors: string[] = [];
        let depth = 0;
        let start = 0;
        for (let i = 0; i < prelude.length; i += 1) {
          const ch = prelude[i];
          if (ch === '(' || ch === '[') depth += 1;
          else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
          else if (ch === ',' && depth === 0) {
            const token = normalizeSelector(prelude.slice(start, i));
            if (token.length > 0) selectors.push(token);
            start = i + 1;
          }
        }
        const tail = normalizeSelector(prelude.slice(start));
        if (tail.length > 0) selectors.push(tail);
        return selectors;
      };

      const parseDeclarations = (body: string): Map<string, string> => {
        const decls = new Map<string, string>();
        let depth = 0;
        let start = 0;
        const pushDecl = (raw: string) => {
          const trimmed = raw.trim();
          if (!trimmed) return;
          const colon = trimmed.indexOf(':');
          if (colon <= 0) return;
          const prop = trimmed.slice(0, colon).trim().toLowerCase();
          const val = trimmed.slice(colon + 1).trim().replace(/\s+/g, ' ');
          if (prop && val) decls.set(prop, val);
        };
        for (let i = 0; i < body.length; i += 1) {
          const ch = body[i];
          if (ch === '(' || ch === '[') depth += 1;
          else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
          else if (ch === ';' && depth === 0) {
            pushDecl(body.slice(start, i));
            start = i + 1;
          }
        }
        pushDecl(body.slice(start));
        return decls;
      };

      const parseRuleBlocks = (css: string, atRule: string | null = null): ParsedCssRuleBlock[] => {
        const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, '');
        const rules: ParsedCssRuleBlock[] = [];
        let i = 0;
        while (i < cleaned.length) {
          while (i < cleaned.length && /\s/.test(cleaned[i]!)) i += 1;
          if (i >= cleaned.length) break;
          const headerStart = i;
          while (i < cleaned.length && cleaned[i] !== '{' && cleaned[i] !== ';') i += 1;
          if (i >= cleaned.length) break;
          if (cleaned[i] === ';') {
            i += 1;
            continue;
          }
          const header = cleaned.slice(headerStart, i).trim();
          let depth = 1;
          const bodyStart = i + 1;
          i += 1;
          while (i < cleaned.length && depth > 0) {
            if (cleaned[i] === '{') depth += 1;
            else if (cleaned[i] === '}') depth -= 1;
            i += 1;
          }
          const body = cleaned.slice(bodyStart, i - 1);
          if (header.startsWith('@')) {
            if (!/^@(?:keyframes|font-face)\b/i.test(header)) {
              rules.push(...parseRuleBlocks(body, header));
            }
            continue;
          }
          const selectors = splitSelectors(header);
          if (selectors.length > 0) {
            rules.push({
              selectors,
              declarations: parseDeclarations(body),
              atRule,
            });
          }
        }
        return rules;
      };

      const resolveTopLevelDecls = (
        rules: readonly ParsedCssRuleBlock[],
        selector: string,
      ): Map<string, string> => {
        const target = normalizeSelector(selector);
        const merged = new Map<string, string>();
        for (const rule of rules) {
          if (rule.atRule !== null) continue;
          if (!rule.selectors.includes(target)) continue;
          for (const [prop, val] of rule.declarations) {
            merged.set(prop, val);
          }
        }
        return merged;
      };

      const syntheticRules = parseRuleBlocks('.demo { z-index: 30; } .demo { z-index: 5; }');
      expect(resolveTopLevelDecls(syntheticRules, '.demo').get('z-index')).toBe('5');

      const workstationCss = readFileSync(resolve(STYLES_DIR, 'workstation.css'), 'utf8');
      const wsRules = parseRuleBlocks(workstationCss);

      const underlayDecls = resolveTopLevelDecls(wsRules, '.rig-stage-underlay');
      const fallbackDecls = resolveTopLevelDecls(wsRules, '.rig-stage-fallback');
      const suspendedIdDecls = resolveTopLevelDecls(wsRules, '#rigSuspendedOverlay');
      const suspendedClsDecls = resolveTopLevelDecls(wsRules, '.rig-suspended-overlay');
      const bootErrorDecls = resolveTopLevelDecls(wsRules, '.rig-boot-error');
      const bootErrorStackedDecls = resolveTopLevelDecls(wsRules, '.rig-boot-error.is-stacked-above-suspended');
      const opaqueIdDecls = resolveTopLevelDecls(wsRules, '#rigSuspendedOverlay.is-opaque-backdrop');
      const opaqueClsDecls = resolveTopLevelDecls(wsRules, '.rig-suspended-overlay.is-opaque-backdrop');
      const clearanceIdDecls = resolveTopLevelDecls(wsRules, '#rigSuspendedOverlay.has-boot-error');
      const clearanceClsDecls = resolveTopLevelDecls(wsRules, '.rig-suspended-overlay.has-boot-error');
      const pickHudDecls = resolveTopLevelDecls(wsRules, '.rig-pick-hud');
      const tlControlsDecls = resolveTopLevelDecls(wsRules, '.rig-tl-controls');
      const popoverDecls = resolveTopLevelDecls(wsRules, '.rig-popover');
      const camBarDecls = resolveTopLevelDecls(wsRules, '.rig-cam-bar');
      const camBarMacroOpenDecls = resolveTopLevelDecls(wsRules, '.rig-cam-bar.has-macro-open');

      const underlayZ = Number(underlayDecls.get('z-index'));
      const fallbackZ = Number(fallbackDecls.get('z-index'));
      const suspendedIdZ = Number(suspendedIdDecls.get('z-index'));
      const suspendedClsZ = Number(suspendedClsDecls.get('z-index'));
      const bootErrorZ = Number(bootErrorDecls.get('z-index'));
      const pickHudZ = Number(pickHudDecls.get('z-index'));
      const tlControlsZ = Number(tlControlsDecls.get('z-index'));
      const popoverZ = Number(popoverDecls.get('z-index'));
      const camBarZ = Number(camBarDecls.get('z-index'));
      const camBarMacroOpenZ = Number(camBarMacroOpenDecls.get('z-index'));

      expect(underlayDecls.get('position')).toBe('relative');
      expect(underlayZ).toBe(0);
      expect(fallbackZ).toBe(25);
      expect(suspendedIdZ).toBe(26);
      expect(suspendedClsZ).toBe(26);
      expect(bootErrorZ).toBe(30);
      expect(bootErrorZ).toBeGreaterThan(suspendedIdZ);
      expect(suspendedIdZ).toBeGreaterThan(fallbackZ);
      expect(fallbackZ).toBeGreaterThan(underlayZ);

      expect(pickHudZ).toBe(15);
      expect(tlControlsZ).toBe(20);
      expect(camBarZ).toBe(24);
      expect(popoverZ).toBe(25);
      expect(camBarMacroOpenZ).toBe(28);
      expect(camBarZ).toBeGreaterThan(tlControlsZ);
      expect(camBarMacroOpenZ).toBeGreaterThan(popoverZ);

      expect(fallbackDecls.get('background-color')).toBe('#111214');
      expect(fallbackDecls.get('pointer-events')).toBe('auto');
      expect(fallbackDecls.get('backdrop-filter')).toBe('none');
      expect(fallbackDecls.get('-webkit-backdrop-filter')).toBe('none');
      expect(fallbackDecls.get('background-color')).not.toMatch(/\btransparent\b/i);

      for (const opaqueDecls of [opaqueIdDecls, opaqueClsDecls]) {
        expect(opaqueDecls.get('background-color')).toBe('#111214');
        expect(opaqueDecls.get('backdrop-filter')).toBe('none');
        expect(opaqueDecls.get('-webkit-backdrop-filter')).toBe('none');
        expect(opaqueDecls.get('background-image')).toContain('linear-gradient');
        expect(opaqueDecls.get('background-image')).toContain('radial-gradient');
      }

      expect(bootErrorStackedDecls.get('top')).toBe('8px');
      expect(bootErrorStackedDecls.get('max-height')).toBe('52px');
      expect(bootErrorStackedDecls.get('overflow-y')).toBe('auto');

      for (const clearanceDecls of [clearanceIdDecls, clearanceClsDecls]) {
        expect(clearanceDecls.get('align-items')).toBe('flex-start');
        expect(clearanceDecls.get('padding-top')).toBe('var(--rig-boot-error-clearance, 68px)');
        expect(clearanceDecls.get('padding-bottom')).toBe('12px');
      }

      expect(workstationCss).not.toMatch(/backdrop-filter\s*:\s*blur/i);
      expect(workstationCss).not.toMatch(/filter\s*:\s*blur/i);
      expect(workstationCss).not.toContain('workspace-transition-pill');

      const transitionsCss = readFileSync(resolve(STYLES_DIR, 'transitions.css'), 'utf8');
      const trRules = parseRuleBlocks(transitionsCss);
      const busyOverlayMatches = trRules.filter((r) => r.selectors.includes('.fs01-busy-overlay'));
      const mainWorkspaceMatches = trRules.filter((r) => r.selectors.includes('#mainWorkspace'));
      expect(busyOverlayMatches).toHaveLength(0);
      expect(mainWorkspaceMatches).toHaveLength(0);
      expect(transitionsCss).not.toContain('.fs01-busy-overlay');
      expect(transitionsCss).not.toContain('#mainWorkspace');
      expect(transitionsCss).not.toMatch(/backdrop-filter\s*:\s*blur/i);
    });

    it('RightOscilloscopeColumn shows [data-osc-boot-loading] before first bundle, hides on bootError, and unmounts on first bundle or appReady', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setBundle, setBootError, setAppReady } = createMockBootStore({
        mounted: false,
        appReady: false,
        bootError: null,
        bundle: null,
      });

      const bootTree = dom.renderWithStore(store, () => RightOscilloscopeColumn());
      const lanesWrap = dom.findOne(bootTree, (n) => n.props.id === 'oscLanesWrap');
      const loadingOverlay = dom.findOne(
        lanesWrap,
        (n) => n.props['data-osc-boot-loading'] !== undefined,
      );
      expect(dom.findAll(loadingOverlay, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(1);
      expect(dom.findAll(loadingOverlay, (n) => n.tag === 'svg').length).toBeGreaterThanOrEqual(1);
      expect(dom.findAll(loadingOverlay, (n) => n.tag === 'canvas')).toHaveLength(0);
      expect(dom.collectText(loadingOverlay)).toContain('正在求解初态周期轨迹');

      setBootError('kernel init failed');
      const errorTree = dom.renderWithStore(store, () => RightOscilloscopeColumn());
      expect(
        dom.findAll(errorTree, (n) => n.props['data-osc-boot-loading'] !== undefined),
      ).toHaveLength(0);

      setBootError(null);
      setBundle(MOCK_EPISODE_BUNDLE);
      expect(store.appReady()).toBe(false);
      const bundledTree = dom.renderWithStore(store, () => RightOscilloscopeColumn());
      expect(
        dom.findAll(bundledTree, (n) => n.props['data-osc-boot-loading'] !== undefined),
      ).toHaveLength(0);

      setBundle(null);
      setAppReady(true);
      const readyTree = dom.renderWithStore(store, () => RightOscilloscopeColumn());
      expect(
        dom.findAll(readyTree, (n) => n.props['data-osc-boot-loading'] !== undefined),
      ).toHaveLength(0);
    });
  });
});
