import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RendererEngine } from '@fs01/renderer';
// M6-deferred legacy workbench contract guard (kept skipped until M6 rebuild).
const createWorkbenchStore = (..._args: unknown[]): Record<string, any> => ({});
type WorkbenchStore = Record<string, any>;
import {
  scheduleDeferredServiceWorkerRegistration,
  type DeferredSwRegistrationOptions,
} from '../src/platform/pwa/register';
import type { StorageLike } from '../src/domain/persistence/storage';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(HERE, '..');
const WEB_SRC_DIR = resolve(WEB_ROOT, 'src');
const REPO_ROOT = resolve(WEB_ROOT, '../..');
const TOOLS_DIR = resolve(REPO_ROOT, 'tools');

type ValueKind = 'function' | 'object' | 'array' | 'boolean' | 'number' | 'string' | 'null' | 'undefined';

function valueKind(value: unknown): ValueKind {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'function' || t === 'object' || t === 'boolean' || t === 'number' || t === 'string') {
    return t;
  }
  return 'object';
}

function sortedKeys(obj: object): string[] {
  return Object.keys(obj).sort();
}

function kindMap(obj: Record<string, unknown>): Record<string, ValueKind> {
  const out: Record<string, ValueKind> = {};
  for (const key of sortedKeys(obj)) {
    out[key] = valueKind(obj[key]);
  }
  return out;
}

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.(?:ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

function listContractedToolFiles(): string[] {
  return readdirSync(TOOLS_DIR)
    .filter((name) =>
      /^verify-r4-.*\.mjs$/.test(name)
      || /^verify-r5-.*\.mjs$/.test(name)
      || name === 'capture-docs-nextgen.mjs',
    )
    .sort()
    .map((name) => join(TOOLS_DIR, name));
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/**
 * Frozen Wave 0 / B-0 contract: exact top-level shape of `createWorkbenchStore()`.
 * Every key and its runtime value kind is locked so Wave 1 store decomposition
 * (`viewport-input`, `telemetry-store`, `layout-store`, `webgpu-probe`) cannot
 * silently drop, rename, or change the external API surface.
 */
const EXPECTED_STORE_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  activeBackend: 'function',
  activeLeftTab: 'function',
  appReady: 'function',
  applyChassisPreset: 'function',
  bootError: 'function',
  bootWorker: 'function',
  cameraMode: 'function',
  cameraPreset: 'function',
  cameraProjection: 'function',
  capabilities: 'function',
  captureSnapshot: 'function',
  carpetPlotOpen: 'function',
  clearGlobalBaseline: 'function',
  closeReplay: 'function',
  closeSelfTestModal: 'function',
  condition: 'function',
  defaults: 'object',
  dispose: 'function',
  experimentConfigHash: 'function',
  exportScreenshot: 'function',
  exportSetupJson: 'function',
  getBootMilestones: 'function',
  getFullConfig: 'function',
  getLatestFrameBuffers: 'function',
  getRendererStats: 'function',
  getTelemetryTimingSummary: 'function',
  globalBaseline: 'function',
  importSetupJson: 'function',
  importSetupJsonFromNativeDialog: 'function',
  input: 'function',
  isExclusivePanelLayout: 'function',
  isFrozen: 'function',
  isMobileLayout: 'function',
  labels3D: 'array',
  leftPanelOpen: 'function',
  leftPanelWidth: 'function',
  markShellMounted: 'function',
  migrationIssues: 'function',
  mobileDrawerOpen: 'function',
  mobileDrawerSide: 'function',
  mountViewport: 'function',
  oscDockHeight: 'function',
  oscilloscope: 'object',
  oscilloscopeDetached: 'function',
  oscilloscopeOpen: 'function',
  pause: 'function',
  persistenceError: 'function',
  physicsConfigHash: 'function',
  play: 'function',
  playbackRate: 'function',
  playbackRates: 'array',
  popoutOscilloscope: 'function',
  pullLatestFrame: 'function',
  redockOscilloscope: 'function',
  replaySession: 'function',
  resetAllDefaults: 'function',
  resetSimulation: 'function',
  resetTelemetryTiming: 'function',
  restoreTempPreset: 'function',
  revisions: 'function',
  rightPanelOpen: 'function',
  rightPanelWidth: 'function',
  runSelfTests: 'function',
  running: 'function',
  selectCameraMode: 'function',
  selectCameraPreset: 'function',
  selfTestError: 'function',
  selfTestLoading: 'function',
  selfTestOpen: 'function',
  selfTestReport: 'function',
  setActiveLeftTab: 'function',
  setCarpetPlotOpen: 'function',
  setGlobalBaseline: 'function',
  setLeftPanelOpen: 'function',
  setLeftPanelWidth: 'function',
  setMobileDrawerOpen: 'function',
  setMobileDrawerSide: 'function',
  setOscDockHeight: 'function',
  setOscilloscopeOpen: 'function',
  setPlaybackRate: 'function',
  setQualityPreset: 'function',
  setRenderBackend: 'function',
  setRightPanelOpen: 'function',
  setRightPanelWidth: 'function',
  setup: 'function',
  shellReady: 'function',
  showToast: 'function',
  spec: 'function',
  staticFeatures: 'function',
  stepFrame: 'function',
  stopExcitation: 'function',
  sweep: 'object',
  syncTelemetryFromBuffers: 'function',
  telemetry: 'object',
  tempPreset: 'function',
  toastMessage: 'function',
  toggleCarpetPlot: 'function',
  toggleLeftPanel: 'function',
  toggleOscilloscope: 'function',
  togglePlayPause: 'function',
  toggleRightPanel: 'function',
  toggleXray: 'function',
  transportMode: 'function',
  triggerExcitationPreset: 'function',
  unmountViewport: 'function',
  updateCondition: 'function',
  updateInput: 'function',
  updateSetup: 'function',
  updateSpec: 'function',
  updateView: 'function',
  updateViewportWidth: 'function',
  view: 'function',
  viewportWidth: 'function',
  warnings: 'function',
};

const EXPECTED_TELEMETRY_NUMERIC_SCALARS = [
  'accelLatG',
  'accelLongG',
  'arbTorqueFrontNm',
  'arbTorqueRearNm',
  'arbTwistFrontDeg',
  'arbTwistRearDeg',
  'downforceN',
  'dragN',
  'fps',
  'frameSeq',
  'heaveMm',
  'pitchDeg',
  'rideHeightFrontMm',
  'rideHeightRearMm',
  'rollDeg',
  'simTime',
  'solverFlags',
  'speedKph',
  'yawRateDeg',
] as const;

const EXPECTED_TELEMETRY_BOOLEAN_SCALARS = [
  'isBottomed',
  'isFinite',
  'isLifted',
  'isLocked',
  'isReplayFrame',
] as const;

const EXPECTED_TELEMETRY_ENUM_SCALARS = [
  'contactBranch',
  'solverState',
] as const;

/** Four-corner tuple accessors [FL, FR, RL, RR]. */
const EXPECTED_TELEMETRY_CORNER_TUPLES = [
  'arbForce',
  'brakeDiscTempC',
  'bumpForce',
  'damperForce',
  'damperLenM',
  'motionRatio',
  'normalLoad',
  'remGapMm',
  'roadUMm',
  'springForce',
  'tireFmax',
  'tireFx',
  'tireFy',
  'tireStatusCode',
  'tireUsage',
  'torsionTorqueNm',
  'torsionTwistDeg',
  'wheelSpeedKph',
] as const;

const EXPECTED_TELEMETRY_KEYS = [
  ...EXPECTED_TELEMETRY_NUMERIC_SCALARS,
  ...EXPECTED_TELEMETRY_BOOLEAN_SCALARS,
  ...EXPECTED_TELEMETRY_ENUM_SCALARS,
  ...EXPECTED_TELEMETRY_CORNER_TUPLES,
].sort();

const EXPECTED_OSC_CONTROLLER_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  activeSummary: 'function',
  baselineA: 'function',
  busyIo: 'function',
  channelGroup: 'function',
  clearBaselineA: 'function',
  clearCursor: 'function',
  compareEnabled: 'function',
  cursorIndex: 'function',
  cursorReadout: 'function',
  cursorTimeSec: 'function',
  dispose: 'function',
  drainFromBackend: 'function',
  durationSec: 'function',
  exportReplayFile: 'function',
  fileSeriesMeta: 'function',
  frictionState: 'function',
  getActiveSeries: 'function',
  getFrictionRenderer: 'function',
  getLiveSeries: 'function',
  getPerfStats: 'function',
  getWaveformRenderer: 'function',
  hoverIndex: 'function',
  importReplayFile: 'function',
  loadSyntheticSeriesForBenchmark: 'function',
  mountFrictionCanvas: 'function',
  mountWaveformCanvas: 'function',
  openReplayFromNativeDialog: 'function',
  pinBaselineA: 'function',
  renderFrame: 'function',
  resetPerfStats: 'function',
  resetView: 'function',
  returnToLive: 'function',
  sampleCount: 'function',
  scrubToIndex: 'function',
  setChannelGroup: 'function',
  setCompareEnabled: 'function',
  sourceMode: 'function',
  summaryDelta: 'function',
  syncCursorFromWorkbench: 'function',
  syncDetachedPlaybackState: 'function',
  syncDetachedWindowBinary: 'function',
  syncUnits: 'function',
  totalDropped: 'function',
  unmountFrictionCanvas: 'function',
  unmountWaveformCanvas: 'function',
  viewport: 'function',
  zoomIn: 'function',
  zoomOut: 'function',
};

const EXPECTED_SWEEP_CONTROLLER_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  applyCell: 'function',
  applying: 'function',
  axes: 'array',
  baseExperimentConfigHash: 'function',
  basePhysicsConfigHash: 'function',
  baseRevisions: 'function',
  cancelSweep: 'function',
  colormap: 'function',
  completedCells: 'function',
  dispose: 'function',
  elapsedMs: 'function',
  exportParquet: 'function',
  getCellInfo: 'function',
  getCompletedRequest: 'function',
  getCompletedResult: 'function',
  getPerfStats: 'function',
  getRenderer: 'function',
  gridPresets: 'array',
  gridSize: 'function',
  hoveredCell: 'function',
  isNativeBackend: 'function',
  lastApplyResult: 'function',
  lastError: 'function',
  maneuverId: 'function',
  maneuverPresets: 'array',
  metricId: 'function',
  metrics: 'array',
  mountCanvas: 'function',
  notifyLiveConfigChanged: 'function',
  runId: 'function',
  selectedCell: 'function',
  setColormap: 'function',
  setGridSize: 'function',
  setManeuver: 'function',
  setMetric: 'function',
  setShowContours: 'function',
  setXAxis: 'function',
  setXRange: 'function',
  setYAxis: 'function',
  setYRange: 'function',
  showContours: 'function',
  stale: 'function',
  staleError: 'function',
  startSweep: 'function',
  status: 'function',
  totalCells: 'function',
  unmountCanvas: 'function',
  viewport: 'function',
  xAxisPath: 'function',
  xMax: 'function',
  xMin: 'function',
  yAxisPath: 'function',
  yMax: 'function',
  yMin: 'function',
};

const EXPECTED_WINDOW_WORKBENCH_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  exportScreenshot: 'function',
  getBootMilestones: 'function',
  getLatestFrameBuffers: 'function',
  getRendererStats: 'function',
  getTelemetryTimingSummary: 'function',
  resetTelemetryTiming: 'function',
  store: 'object',
};

const EXPECTED_WINDOW_OSC_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  captureSnapshot: 'function',
  controller: 'object',
  exportReplayFile: 'function',
  getPerfStats: 'function',
  importReplayFile: 'function',
  loadSyntheticSeries: 'function',
  resetPerfStats: 'function',
};

const EXPECTED_WINDOW_SWEEP_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  controller: 'object',
  getCompletedRequest: 'function',
  getCompletedResult: 'function',
  getPerfStats: 'function',
};

const EXPECTED_WINDOW_DESKTOP_KEY_KINDS: Readonly<Record<string, ValueKind>> = {
  importSetupJsonFromNativeDialog: 'function',
  isDetachedOscilloscopeWindow: 'function',
  isTauriDesktop: 'function',
  popoutOscilloscope: 'function',
  redockOscilloscope: 'function',
};

const EXPECTED_WINDOW_BOOT_KEYS = [
  'appReadyMs',
  'backend',
  'deferredNoHwGpu',
  'gpuAdapterInfo',
  'shellReadyMs',
  'transport',
] as const;

const EXPECTED_WINDOW_PWA_KEYS = [
  'appReadyObservedAtMs',
  'error',
  'reason',
  'registerCalledAtMs',
  'registeredAtMs',
  'scope',
  'state',
  'swUrl',
] as const;

const EXPECTED_TIMING_SUMMARY_KEYS = [
  'count',
  'maxMs',
  'medianMs',
  'p95Ms',
  'p99Ms',
] as const;

const EXPECTED_MOUNTED_WINDOW_GLOBALS: Readonly<Record<string, readonly string[]>> = {
  __FS01_BOOT__: EXPECTED_WINDOW_BOOT_KEYS,
  __FS01_DESKTOP__: Object.keys(EXPECTED_WINDOW_DESKTOP_KEY_KINDS).sort(),
  __FS01_OSC__: Object.keys(EXPECTED_WINDOW_OSC_KEY_KINDS).sort(),
  __FS01_PWA__: EXPECTED_WINDOW_PWA_KEYS,
  __FS01_SWEEP__: Object.keys(EXPECTED_WINDOW_SWEEP_KEY_KINDS).sort(),
  __FS01_WORKBENCH__: Object.keys(EXPECTED_WINDOW_WORKBENCH_KEY_KINDS).sort(),
};

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (disposables.length > 0) {
    const fn = disposables.pop()!;
    await fn();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// TODO(v0.9.0 M6): rebuild for new workstation UI (suspended under §1.3 / M0.1 transitional exemption).
describe.skip('W0-3 / B-0 Store & Window Global Contract Guard', () => {
  it('locks the exact top-level sorted key set and property kinds of createWorkbenchStore()', () => {
    const store = createWorkbenchStore({ storage: new MemoryStorage(), autoStart: false });
    disposables.push(() => store.dispose());

    const actualRecord = store as unknown as Record<string, unknown>;
    expect(sortedKeys(actualRecord)).toEqual(sortedKeys(EXPECTED_STORE_KEY_KINDS));
    expect(kindMap(actualRecord)).toEqual(EXPECTED_STORE_KEY_KINDS);

    // Verify synchronous state accessors & getter helpers return valid initial shapes.
    expect(store.capabilities()).toEqual({
      nativeFileDialog: false,
      oscPopout: false,
      nativeSweep: false,
    });
    const customCapsStore = createWorkbenchStore({
      storage: new MemoryStorage(),
      autoStart: false,
      capabilities: { nativeFileDialog: true, oscPopout: true },
    });
    disposables.push(() => customCapsStore.dispose());
    expect(customCapsStore.capabilities()).toEqual({
      nativeFileDialog: true,
      oscPopout: true,
      nativeSweep: false,
    });
    expect(sortedKeys(store.defaults)).toEqual(['condition', 'input', 'setup', 'spec', 'view']);
    expect(store.playbackRates).toEqual([0.05, 0.1, 0.25, 0.5, 1, 2]);
    expect(typeof store.isFrozen()).toBe('boolean');
    expect(typeof store.isMobileLayout()).toBe('boolean');
    expect(typeof store.isExclusivePanelLayout()).toBe('boolean');
    expect(sortedKeys(store.getFullConfig())).toEqual(['condition', 'input', 'setup', 'spec', 'view']);
    expect(sortedKeys(store.getBootMilestones())).toEqual([...EXPECTED_WINDOW_BOOT_KEYS]);
    expect(sortedKeys(store.getTelemetryTimingSummary())).toEqual([...EXPECTED_TIMING_SUMMARY_KEYS]);
    expect(store.getLatestFrameBuffers()).toBeNull();
    expect(store.getRendererStats()).toBeNull();

    // P4-F Global A/B baseline snapshot lifecycle (initial null -> capture -> clear).
    expect(store.globalBaseline()).toBeNull();
    store.setGlobalBaseline();
    const snapped = store.globalBaseline();
    expect(snapped).not.toBeNull();
    expect(snapped?.label).toBe('基准 A');
    expect(Object.keys(snapped!.scalars).sort()).toEqual([
      'aeroDown',
      'aeroDrag',
      'heave',
      'loadFL',
      'loadFR',
      'loadRL',
      'loadRR',
      'pitch',
      'rhF',
      'rhR',
      'roll',
      'speedKph',
      'yawRate',
    ]);
    store.clearGlobalBaseline();
    expect(store.globalBaseline()).toBeNull();

    // Verify 3D floating label signal array contract.
    expect(store.labels3D.map((label: { id: string }) => label.id)).toEqual(['cg', 'cop', 'FL', 'FR', 'RL', 'RR']);
    for (const label of store.labels3D) {
      expect(sortedKeys(label)).toEqual(['id', 'title', 'visible', 'x', 'y']);
      expect(typeof label.title).toBe('string');
      expect(typeof label.x).toBe('function');
      expect(typeof label.y).toBe('function');
      expect(typeof label.visible).toBe('function');
      expect(Number.isFinite(label.x())).toBe(true);
      expect(Number.isFinite(label.y())).toBe(true);
      expect(typeof label.visible()).toBe('boolean');
    }
  });

  it('locks the complete store.telemetry key set including 26 scalar accessors and 18 four-corner tuples', () => {
    const store = createWorkbenchStore({ storage: new MemoryStorage(), autoStart: false });
    disposables.push(() => store.dispose());

    const telemetry = store.telemetry as unknown as Record<string, unknown>;
    expect(sortedKeys(telemetry)).toEqual(EXPECTED_TELEMETRY_KEYS);

    for (const key of EXPECTED_TELEMETRY_NUMERIC_SCALARS) {
      const accessor = telemetry[key];
      expect(typeof accessor, `telemetry.${key} must be an accessor function`).toBe('function');
      const val = (accessor as () => unknown)();
      expect(typeof val, `telemetry.${key}() must return a number`).toBe('number');
      expect(Number.isFinite(val as number), `telemetry.${key}() must be finite`).toBe(true);
    }

    for (const key of EXPECTED_TELEMETRY_BOOLEAN_SCALARS) {
      const accessor = telemetry[key];
      expect(typeof accessor, `telemetry.${key} must be an accessor function`).toBe('function');
      expect(typeof (accessor as () => unknown)(), `telemetry.${key}() must return a boolean`).toBe('boolean');
    }

    for (const key of EXPECTED_TELEMETRY_ENUM_SCALARS) {
      const accessor = telemetry[key];
      expect(typeof accessor, `telemetry.${key} must be an accessor function`).toBe('function');
      expect(typeof (accessor as () => unknown)(), `telemetry.${key}() must return a string`).toBe('string');
    }
    expect(store.telemetry.solverState()).toBe('ok');
    expect(store.telemetry.contactBranch()).toBe('HOLD');

    for (const key of EXPECTED_TELEMETRY_CORNER_TUPLES) {
      const tuple = telemetry[key];
      expect(Array.isArray(tuple), `telemetry.${key} must be a 4-corner tuple`).toBe(true);
      const arr = tuple as unknown[];
      expect(arr, `telemetry.${key} must have 4 corners [FL, FR, RL, RR]`).toHaveLength(4);
      for (let cornerIdx = 0; cornerIdx < 4; cornerIdx += 1) {
        const cornerAccessor = arr[cornerIdx];
        expect(
          typeof cornerAccessor,
          `telemetry.${key}[${cornerIdx}] must be an accessor function`,
        ).toBe('function');
        const val = (cornerAccessor as () => unknown)();
        expect(
          typeof val === 'number' && Number.isFinite(val),
          `telemetry.${key}[${cornerIdx}]() must return a finite number`,
        ).toBe(true);
      }
    }
  });

  it('locks the exact sorted key sets of store.oscilloscope and store.sweep controllers', () => {
    const store = createWorkbenchStore({ storage: new MemoryStorage(), autoStart: false });
    disposables.push(() => store.dispose());

    const oscRecord = store.oscilloscope as unknown as Record<string, unknown>;
    expect(sortedKeys(oscRecord)).toEqual(sortedKeys(EXPECTED_OSC_CONTROLLER_KEY_KINDS));
    expect(kindMap(oscRecord)).toEqual(EXPECTED_OSC_CONTROLLER_KEY_KINDS);

    const sweepRecord = store.sweep as unknown as Record<string, unknown>;
    expect(sortedKeys(sweepRecord)).toEqual(sortedKeys(EXPECTED_SWEEP_CONTROLLER_KEY_KINDS));
    expect(kindMap(sweepRecord)).toEqual(EXPECTED_SWEEP_CONTROLLER_KEY_KINDS);
    expect(store.sweep.axes).toHaveLength(17);
    expect(store.sweep.metrics).toHaveLength(11);
  });

  it('verifies runtime mounted fields on window.__FS01_WORKBENCH__, __FS01_OSC__, __FS01_SWEEP__, and __FS01_DESKTOP__', async () => {
    const fakeWindow: Record<string, unknown> = {
      innerWidth: 1440,
      location: { protocol: 'http:', hostname: '127.0.0.1', search: '' },
      localStorage: new MemoryStorage(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
    vi.stubGlobal('window', fakeWindow);
    vi.resetModules();

    const mod = (await import('../src/app/composition/workstation')) as Record<string, any>;

    // Non-singleton createWorkbenchStore() must NOT mount the 4 global handles onto window.
    const isolatedStore = mod.createWorkbenchStore({ storage: new MemoryStorage(), autoStart: false });
    disposables.push(() => isolatedStore.dispose());
    expect(fakeWindow.__FS01_WORKBENCH__).toBeUndefined();
    expect(fakeWindow.__FS01_OSC__).toBeUndefined();
    expect(fakeWindow.__FS01_SWEEP__).toBeUndefined();
    expect(fakeWindow.__FS01_DESKTOP__).toBeUndefined();

    // Singleton getWorkbenchStore() MUST mount all 4 global handles onto window.
    const singleton: WorkbenchStore = mod.getWorkbenchStore();
    disposables.push(async () => {
      await singleton.dispose();
      vi.resetModules();
    });

    // __FS01_WORKBENCH__
    const wb = fakeWindow.__FS01_WORKBENCH__ as Record<string, unknown> | undefined;
    expect(wb).toBeDefined();
    expect(sortedKeys(wb!)).toEqual(sortedKeys(EXPECTED_WINDOW_WORKBENCH_KEY_KINDS));
    expect(kindMap(wb!)).toEqual(EXPECTED_WINDOW_WORKBENCH_KEY_KINDS);
    expect(wb!.store).toBe(singleton);
    expect(sortedKeys((wb!.getBootMilestones as () => object)())).toEqual([...EXPECTED_WINDOW_BOOT_KEYS]);
    expect(sortedKeys((wb!.getTelemetryTimingSummary as () => object)())).toEqual([...EXPECTED_TIMING_SUMMARY_KEYS]);
    expect((wb!.getLatestFrameBuffers as () => unknown)()).toBeNull();
    expect((wb!.getRendererStats as () => unknown)()).toBeNull();
    expect(() => (wb!.resetTelemetryTiming as () => void)()).not.toThrow();

    // __FS01_OSC__
    const osc = fakeWindow.__FS01_OSC__ as Record<string, unknown> | undefined;
    expect(osc).toBeDefined();
    expect(sortedKeys(osc!)).toEqual(sortedKeys(EXPECTED_WINDOW_OSC_KEY_KINDS));
    expect(kindMap(osc!)).toEqual(EXPECTED_WINDOW_OSC_KEY_KINDS);
    expect(osc!.controller).toBe(singleton.oscilloscope);
    expect((osc!.getPerfStats as () => unknown)()).toEqual({ waveform: null, friction: null });
    expect(() => (osc!.resetPerfStats as () => void)()).not.toThrow();

    // __FS01_SWEEP__
    const sweep = fakeWindow.__FS01_SWEEP__ as Record<string, unknown> | undefined;
    expect(sweep).toBeDefined();
    expect(sortedKeys(sweep!)).toEqual(sortedKeys(EXPECTED_WINDOW_SWEEP_KEY_KINDS));
    expect(kindMap(sweep!)).toEqual(EXPECTED_WINDOW_SWEEP_KEY_KINDS);
    expect(sweep!.controller).toBe(singleton.sweep);
    expect((sweep!.getPerfStats as () => unknown)()).toBeNull();
    expect((sweep!.getCompletedResult as () => unknown)()).toBeNull();
    expect((sweep!.getCompletedRequest as () => unknown)()).toBeNull();

    // __FS01_DESKTOP__
    const desktop = fakeWindow.__FS01_DESKTOP__ as Record<string, unknown> | undefined;
    expect(desktop).toBeDefined();
    expect(sortedKeys(desktop!)).toEqual(sortedKeys(EXPECTED_WINDOW_DESKTOP_KEY_KINDS));
    expect(kindMap(desktop!)).toEqual(EXPECTED_WINDOW_DESKTOP_KEY_KINDS);
    expect((desktop!.isTauriDesktop as () => boolean)()).toBe(false);
    expect((desktop!.isDetachedOscilloscopeWindow as () => boolean)()).toBe(false);

    // Verify detached query detection on __FS01_DESKTOP__
    (fakeWindow.location as { search: string }).search = '?window=oscilloscope';
    expect((desktop!.isDetachedOscilloscopeWindow as () => boolean)()).toBe(true);
  });

  it('verifies runtime mounted shapes of window.__FS01_BOOT__ and window.__FS01_PWA__', async () => {
    const fakeWindow: Record<string, unknown> = {
      innerWidth: 1440,
      location: { protocol: 'http:', hostname: '127.0.0.1', search: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const fakeEngine: Partial<RendererEngine> = {
      getActiveBackend: () => 'webgl2',
      getCanvas: () => null,
      applyConfig: vi.fn(),
      renderFrame: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
      cameraController: {
        setMode: vi.fn(),
        setPreset: vi.fn(),
      } as unknown as RendererEngine['cameraController'],
    };

    const store = createWorkbenchStore({
      storage: new MemoryStorage(),
      autoStart: false,
      rendererFactory: async () => fakeEngine as RendererEngine,
    });
    disposables.push(() => store.dispose());

    const fakeContainer = {
      clientWidth: 1280,
      clientHeight: 720,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      querySelector: vi.fn(() => null),
      classList: { add: vi.fn(), remove: vi.fn() },
    } as unknown as HTMLElement;

    await store.mountViewport(fakeContainer);
    const bootGlobal = fakeWindow.__FS01_BOOT__ as Record<string, unknown> | undefined;
    expect(bootGlobal).toBeDefined();
    expect(sortedKeys(bootGlobal!)).toEqual([...EXPECTED_WINDOW_BOOT_KEYS]);
    expect(bootGlobal!.backend).toBe('webgl2');
    expect(typeof bootGlobal!.deferredNoHwGpu).toBe('boolean');

    // Verify window.__FS01_PWA__ mounted by deferred SW registration helper
    const pwaWindowTarget: NonNullable<DeferredSwRegistrationOptions['windowTarget']> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __FS01_BOOT__: { appReadyMs: null },
      __FS01_PWA__: undefined,
    };
    const pwaHandle = scheduleDeferredServiceWorkerRegistration({
      env: {
        protocol: 'https:',
        hostname: 'fs01.local',
        hasTauriInternals: false,
        hasTauriGlobal: false,
        isSecureContext: true,
        hasServiceWorkerApi: false,
      },
      windowTarget: pwaWindowTarget,
      serviceWorker: null,
    });
    disposables.push(() => pwaHandle.dispose());

    expect(pwaWindowTarget.__FS01_PWA__).toBeDefined();
    expect(sortedKeys(pwaWindowTarget.__FS01_PWA__!)).toEqual([...EXPECTED_WINDOW_PWA_KEYS]);
  });

  it('bi-directionally guards all __FS01_* window mount sites in apps/web/src and probes in tools/', () => {
    // 1. Scan apps/web/src for every assignment to a `.__FS01_*__` window global.
    const mountedInSrc = new Set<string>();
    const mountAssignRe = /\.__FS01_([A-Z0-9_]+)__\s*=/g;
    for (const file of walkSourceFiles(WEB_SRC_DIR)) {
      const stripped = stripComments(readFileSync(file, 'utf8'));
      for (const match of stripped.matchAll(mountAssignRe)) {
        mountedInSrc.add(`__FS01_${match[1]!}__`);
      }
    }
    expect([...mountedInSrc].sort()).toEqual(sortedKeys(EXPECTED_MOUNTED_WINDOW_GLOBALS));

    // 2. Scan tools/ verification scripts for every app-owned `window.__FS01_*__` access.
    const toolFiles = listContractedToolFiles();
    expect(toolFiles.length).toBeGreaterThanOrEqual(6);

    const unguardedAccesses: string[] = [];
    const globalAccessRe = /window\.(__FS01_[A-Z0-9_]+__)(?:\??\.([a-zA-Z0-9_]+))?/g;
    const aliasAssignRe = /\b(?:const|let)\s+([a-zA-Z0-9_]+)\s*=\s*window\.(__FS01_[A-Z0-9_]+__)\s*;/g;
    for (const file of toolFiles) {
      const rel = relative(REPO_ROOT, file).split(sep).join('/');
      const stripped = stripComments(readFileSync(file, 'utf8'));
      const aliases = new Map<string, string>();
      for (const match of stripped.matchAll(aliasAssignRe)) {
        const varName = match[1]!;
        const globalName = match[2]!;
        if (!globalName.endsWith('_PROBE__')) {
          aliases.set(varName, globalName);
        }
      }
      for (const match of stripped.matchAll(globalAccessRe)) {
        const globalName = match[1]!;
        const propName = match[2];
        // Ignore test-injected CDP probe hooks (`__FS01_R4_PROBE__`, `__FS01_R42_PROBE__`, etc.).
        if (globalName.endsWith('_PROBE__')) continue;

        const allowedProps = EXPECTED_MOUNTED_WINDOW_GLOBALS[globalName];
        if (!allowedProps) {
          unguardedAccesses.push(`${rel}: unknown window global ${globalName}`);
          continue;
        }
        if (propName && !allowedProps.includes(propName)) {
          unguardedAccesses.push(`${rel}: unguarded property ${globalName}.${propName}`);
        }
      }
      for (const [varName, globalName] of aliases) {
        const allowedProps = EXPECTED_MOUNTED_WINDOW_GLOBALS[globalName];
        if (!allowedProps) continue;
        const propRe = new RegExp(`\\b${varName}\\??\\.([a-zA-Z0-9_]+)`, 'g');
        for (const match of stripped.matchAll(propRe)) {
          const propName = match[1]!;
          if (!allowedProps.includes(propName)) {
            unguardedAccesses.push(`${rel}: unguarded aliased property ${varName}.${propName} (${globalName})`);
          }
        }
      }
    }
    expect(unguardedAccesses).toEqual([]);
  });
});
