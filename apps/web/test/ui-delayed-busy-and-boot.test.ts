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
  type SubsystemId,
} from '@fs01/protocol';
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
  scheduleAfterNextPaint,
  type DelayedBusyOptions,
} from '../src/ui/hooks/delayed-busy';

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

  return {
    install,
    renderStandalone,
    renderWithStore,
    findAll,
    findOne,
    collectText,
  };
}

interface MockBootStoreOptions {
  readonly mounted?: boolean;
  readonly appReady?: boolean;
  readonly bootError?: string | null;
  readonly bundle?: EpisodeBundleV2 | null;
}

function createMockBootStore(opts: MockBootStoreOptions = {}) {
  const [wsMode, setWsMode] = createSignal<WorkstationWorkspaceMode>('rig');
  const [leftBenchMode, setLeftBenchMode] = createSignal<'setup' | 'excitation'>('setup');
  const [mounted, setMounted] = createSignal<boolean>(opts.mounted ?? false);
  const [appReady, setAppReady] = createSignal<boolean>(opts.appReady ?? false);
  const [bootError, setBootError] = createSignal<string | null>(opts.bootError ?? null);
  const [bundle, setBundle] = createSignal<EpisodeBundleV2 | null>(opts.bundle ?? null);
  const [suspended] = createSignal<boolean>(false);
  const [sourceKind] = createSignal<'live-experiment'>('live-experiment');
  const [vehicleSummaryOpen, setVehicleSummaryOpen] = createSignal<boolean>(false);
  const [layersPopoverOpen, setLayersPopoverOpen] = createSignal<boolean>(false);
  const [graphicsPanelOpen, setGraphicsPanelOpen] = createSignal<boolean>(false);
  const [loop, setLoop] = createSignal<boolean>(false);
  const [overlaysState, setOverlaysState] = createSignal(DEFAULT_SCENE_OVERLAYS);

  const feasibilityReport = createFeasibleReport();

  let sourceModeMachine!: ReturnType<typeof createWorkstationSourceModeMachine>;
  createRoot((dispose) => {
    pendingDisposers.push(dispose);
    sourceModeMachine = createWorkstationSourceModeMachine({
      surface: wsMode,
      sourceKind,
      suspended,
      compareTrackCount: () => 1,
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
      activeBackend: () => 'initializing',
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

  describe('scheduleAfterNextPaint', () => {
    it('executes once via requestAnimationFrame when rAF fires before maxWaitMs', () => {
      vi.useFakeTimers();

      let nextId = 1;
      const rafQueue = new Map<number, FrameRequestCallback>();
      const requestRaf = vi.fn((cb: FrameRequestCallback) => {
        const id = nextId++;
        rafQueue.set(id, cb);
        return id;
      });
      const cancelRaf = vi.fn((id: number) => {
        rafQueue.delete(id);
      });
      vi.stubGlobal('requestAnimationFrame', requestRaf);
      vi.stubGlobal('cancelAnimationFrame', cancelRaf);

      const task = vi.fn();
      scheduleAfterNextPaint(task, 20);

      expect(task).not.toHaveBeenCalled();
      expect(requestRaf).toHaveBeenCalledTimes(1);

      const firstEntry = [...rafQueue.entries()][0];
      expect(firstEntry).toBeDefined();
      firstEntry![1](16.7);

      expect(task).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(100);
      expect(task).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('executes once via maxWaitMs fallback timer when requestAnimationFrame is stalled', () => {
      vi.useFakeTimers();

      let capturedId = 0;
      const capturedCbs: FrameRequestCallback[] = [];
      const requestRaf = vi.fn((cb: FrameRequestCallback) => {
        capturedId = 77;
        capturedCbs.push(cb);
        return capturedId;
      });
      const cancelRaf = vi.fn();
      vi.stubGlobal('requestAnimationFrame', requestRaf);
      vi.stubGlobal('cancelAnimationFrame', cancelRaf);

      const task = vi.fn();
      scheduleAfterNextPaint(task, 20);

      vi.advanceTimersByTime(19);
      expect(task).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(task).toHaveBeenCalledTimes(1);
      expect(cancelRaf).toHaveBeenCalledWith(capturedId);

      capturedCbs[0]?.(33.3);
      expect(task).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('falls back to the default 20ms timer when requestAnimationFrame is unavailable', () => {
      vi.useFakeTimers();
      vi.stubGlobal('requestAnimationFrame', undefined);
      vi.stubGlobal('cancelAnimationFrame', undefined);

      const task = vi.fn();
      scheduleAfterNextPaint(task);

      vi.advanceTimersByTime(19);
      expect(task).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(task).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(100);
      expect(task).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('provides an idempotent cancel function that prevents execution and clears rAF and timer', () => {
      vi.useFakeTimers();

      let capturedId = 0;
      const capturedCbs: FrameRequestCallback[] = [];
      const requestRaf = vi.fn((cb: FrameRequestCallback) => {
        capturedId = 91;
        capturedCbs.push(cb);
        return capturedId;
      });
      const cancelRaf = vi.fn();
      vi.stubGlobal('requestAnimationFrame', requestRaf);
      vi.stubGlobal('cancelAnimationFrame', cancelRaf);

      const task = vi.fn();
      const cancel = scheduleAfterNextPaint(task, 20);

      expect(() => {
        cancel();
        cancel();
      }).not.toThrow();

      expect(cancelRaf).toHaveBeenCalledWith(capturedId);
      expect(cancelRaf).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      capturedCbs[0]?.(16.7);
      vi.advanceTimersByTime(100);
      expect(task).not.toHaveBeenCalled();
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

    it('RigStagePane shows spinner before viewport mounts, hides spinner on bootError, and unmounts fallback on mount before appReady', () => {
      const dom = createDomRuntime();
      dom.install();

      const { store, setMounted, setBootError } = createMockBootStore({
        mounted: false,
        appReady: false,
        bootError: null,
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
      const mountedTree = dom.renderWithStore(store, () => RigStagePane());
      const mountedCanvasArea = dom.findOne(mountedTree, (n) => hasClass(n, 'rig-stage-canvas-area'));
      expect(dom.findAll(mountedCanvasArea, (n) => hasClass(n, 'rig-stage-fallback'))).toHaveLength(0);
      expect(dom.findAll(mountedCanvasArea, (n) => hasClass(n, 'fs01-spinner'))).toHaveLength(0);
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
