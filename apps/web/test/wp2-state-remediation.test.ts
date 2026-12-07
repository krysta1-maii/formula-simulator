import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  EXCITATION_PROGRAM_LIMITS,
  FRAME_PAIR_WORD_COUNT,
  PhysicsWorkerClient,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createEmptyExcitationProgram,
  createTrackGeometrySnapshot,
  encodeTelemetrySampleFlags,
  type DepartureDiagnosisV1,
  type EpisodeBundleV1,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type GraphicsSettingsV1,
  type InputV3,
  type ManeuverSummaryV1,
  type PiecewiseCurveV1,
  type TrackGeometrySnapshot,
  type ViewportObserverState,
  type WheelDispatchMode,
  type WorkerEndpoint,
} from '@fs01/protocol';
import {
  CAMERA_PRESETS,
  type CameraPresetName,
  type CameraProjection,
  type ForceVisualizationLayers,
  type GraphicsTelemetryStats,
  type PickingStats,
  type RendererEngine,
  type RendererOverlayVisibility,
} from '@fs01/renderer';
import { RIG_DEFAULTS } from '../src/domain/persistence/defaults';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import {
  BUILTIN_VEHICLE_PRESETS,
  applyWheelDispatch,
  computeExperimentFingerprint,
  deleteExcitationPreset,
  deleteVehiclePreset,
  invertPiecewiseCurve,
  isCornerEditableForDispatch,
  loadExcitationPresetLibrary,
  loadVehiclePresetLibrary,
  resolveEditableCornerForDispatch,
  saveExcitationPreset,
  saveVehiclePreset,
  tryConvertLegacyExcitationToProgram,
} from '../src/domain/workstation';
import { SWEEP_MANEUVER_BY_ID } from '../src/domain/sweep/catalog';
import { solveEpisodeBundleWasm } from '../src/runtime/episode-client';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWorkstationStore } from '../src/app/composition/workstation';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = resolve(HERE, '../src');
const wasmBytes = Uint8Array.from(
  readFileSync(new URL('../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url)),
);
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class ControllableStorage implements StorageLike {
  readonly data = new Map<string, string>();
  throwOnSet: Error | null = null;

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwOnSet) {
      throw this.throwOnSet;
    }
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

async function waitUntil(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

function makeMockRenderer() {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlay: RendererOverlayVisibility = {
    opaqueBody: true,
    elasticLayer: false,
    linkageLayer: false,
    showLabels: false,
    showLoads: true,
    showTireForces: true,
    showCG: true,
    showAeroCoP: true,
    showAeroFlow: true,
  };
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let camPreset: CameraPresetName = 'threeQuarter';
  let camProjection: CameraProjection = 'perspective';

  const cameraController = {
    get preset() {
      return camPreset;
    },
    get projection() {
      return camProjection;
    },
    setPreset: vi.fn((preset: CameraPresetName) => {
      camPreset = preset;
      camProjection = CAMERA_PRESETS[preset]?.projection ?? 'perspective';
    }),
    setProjection: vi.fn((projection: CameraProjection) => {
      camProjection = projection;
    }),
    setDragging: vi.fn(),
    orbitBy: vi.fn(),
    panBy: vi.fn(),
    zoomAt: vi.fn(),
  };

  const engine = {
    backend: 'webgl2' as const,
    getActiveBackend: () => 'webgl2' as const,
    cameraController,
    getGraphicsSettings: () => graphics,
    applyGraphicsSettings: vi.fn((patch: Partial<GraphicsSettingsV1>) => {
      graphics = { ...graphics, ...patch };
      return graphics;
    }),
    getGraphicsTelemetry: (): GraphicsTelemetryStats => ({
      backend: 'webgl2',
      adapterName: 'WP2-Mock-GPU',
      adapterVendor: 'FS01-Mock',
      adapterArchitecture: 'mock',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 800,
      effectiveRenderHeight: 600,
      effectiveRenderScalePct: graphics.renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: graphics.shadowResolution,
      geometryTier: graphics.geometryTier,
      antiAliasing: graphics.antiAliasing,
      gtaoTier: graphics.gtaoTier,
      bloomIntensity: graphics.bloomIntensity,
      fpsCap: graphics.fpsCap,
      targetFrameIntervalMs: 0,
      fps: 60,
      cpuFrameMs: 1.0,
      gpuFrameMs: 1.0,
    }),
    getForceLayers: (): ForceVisualizationLayers => ({
      elasticLayer: overlay.elasticLayer,
      linkageLayer: overlay.linkageLayer,
    }),
    setForceLayers: vi.fn((patch: Partial<ForceVisualizationLayers>) => {
      overlay = { ...overlay, ...patch };
    }),
    getOverlayVisibility: () => ({ ...overlay }),
    setOverlayVisibility: vi.fn((patch: Partial<RendererOverlayVisibility>) => {
      overlay = { ...overlay, ...patch };
    }),
    setTrackGeometry: vi.fn((snapshot: TrackGeometrySnapshot) => {
      trackGeometry = snapshot;
    }),
    getTrackGeometry: () => trackGeometry,
    setViewportState: vi.fn((_patch: Partial<ViewportObserverState>) => {}),
    getViewportState: () => ({}),
    isVisualSettled: vi.fn(() => true),
    getTargetFrameIntervalMs: vi.fn(() => 0),
    setConfig: vi.fn(),
    resize: vi.fn(),
    renderFrame: vi.fn(),
    hoverSubsystem: vi.fn(() => null),
    pickSubsystem: vi.fn(() => null),
    getPickingStats: (): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    }),
    captureFrameCanvas: vi.fn(async () => ({ width: 800, height: 600 } as unknown as HTMLCanvasElement)),
    dispose: vi.fn(),
  } as unknown as RendererEngine;

  return {
    engine,
    getTrackGeometry: () => trackGeometry,
  };
}

function makeSyntheticTrackPayload(params: {
  id: string;
  label: string;
  sampleCount: number;
  spec?: typeof RIG_DEFAULTS.spec;
  setup?: typeof RIG_DEFAULTS.setup;
  condition?: typeof RIG_DEFAULTS.condition;
  input?: InputV3 | null;
  includeConfigSnapshot?: boolean;
  summary?: ManeuverSummaryV1 | null;
  flagsAt?: (i: number) => number;
  loadBase?: number;
}) {
  const n = params.sampleCount;
  const framesF64 = new Float64Array(n * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(n * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  const loadBase = params.loadBase ?? 2000;
  for (let i = 0; i < n; i += 1) {
    const fOff = i * FRAME_PAIR_WORD_COUNT;
    framesF64[fOff + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
    framesF64[fOff + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
    framesF64[fOff + CORE_FRAME_OFFSETS.body_quat + 3] = 1;
    framesF64[fOff + CORE_FRAME_OFFSETS.vel_road + 0] = 30;
    framesF64[fOff + CORE_FRAME_OFFSETS.ride_height_mm + 0] = 28;
    framesF64[fOff + CORE_FRAME_OFFSETS.ride_height_mm + 1] = 44;
    framesF64[fOff + CORE_FRAME_OFFSETS.normal_load + 0] = loadBase + i * 10;
    framesF64[fOff + CORE_FRAME_OFFSETS.normal_load + 1] = loadBase + i * 10;
    framesF64[fOff + CORE_FRAME_OFFSETS.normal_load + 2] = loadBase + 500 + i * 10;
    framesF64[fOff + CORE_FRAME_OFFSETS.normal_load + 3] = loadBase + 500 + i * 10;

    const tOff = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.flags] = params.flagsAt ? params.flagsAt(i) : 0;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.pos_x_m] = i * 0.3;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.speed_kph] = 120;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.loads + 0] = loadBase + i * 10;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.loads + 1] = loadBase + i * 10;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.loads + 2] = loadBase + 500 + i * 10;
    telemetryF64[tOff + TELEMETRY_SAMPLE_V6_OFFSETS.loads + 3] = loadBase + 500 + i * 10;
  }

  const geometrySnapshot = createTrackGeometrySnapshot(
    {
      spec: params.spec ?? RIG_DEFAULTS.spec,
      setup: params.setup ?? RIG_DEFAULTS.setup,
      condition: params.condition ?? { ...RIG_DEFAULTS.condition, venue: 'rig' },
      ...(params.input !== undefined ? { input: params.input } : {}),
    },
    { includeConfigSnapshot: Boolean(params.includeConfigSnapshot) },
  );

  return {
    id: params.id,
    label: params.label,
    sampleCount: n,
    activeDurationS: n > 1 ? (n - 1) * 0.01 : 0,
    totalDurationS: n > 1 ? (n - 1) * 0.01 : 0,
    truncatedByStop: false,
    truncatedDistanceM: null,
    divergedAtSample: null,
    failureReason: null,
    geometrySnapshot,
    staticFeatures: null,
    summary: params.summary ?? null,
    framesF64,
    telemetryF64,
  };
}

function makeSummaryWithDeparture(departure: DepartureDiagnosisV1): ManeuverSummaryV1 {
  return {
    samples: 65,
    cplvN: 100,
    minGapMm: 0,
    minRideHeightMm: 20,
    bottomMs: 120,
    liftMs: 0,
    peakHeaveMm: 4,
    peakRollDeg: 0.5,
    peakPitchDeg: 0.4,
    settleS: 0.5,
    brakeDistM: 0,
    peakDecelG: 0,
    peakLatG: 0,
    firstLockup: null,
    yawDelayMs: 0,
    steadyUndersteerDeg: 0,
    departure,
  };
}

function installMockPosterCanvas() {
  const fillTextCalls: string[] = [];
  const mockDoc = {
    createElement(tag: string) {
      if (tag !== 'canvas') throw new Error(`Unexpected tag: ${tag}`);
      const ctx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        font: '',
        textBaseline: 'alphabetic',
        createLinearGradient: () => ({ addColorStop() {} }),
        createRadialGradient: () => ({ addColorStop() {} }),
        fillRect() {},
        drawImage() {},
        beginPath() {},
        moveTo() {},
        arcTo() {},
        closePath() {},
        fill() {},
        stroke() {},
        save() {},
        restore() {},
        clip() {},
        fillText(text: string) {
          fillTextCalls.push(text);
        },
      };
      return {
        width: 0,
        height: 0,
        getContext(kind: string) {
          return kind === '2d' ? ctx : null;
        },
        toBlob(cb: (blob: Blob | null) => void, mimeType?: string) {
          cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType ?? 'image/png' }));
        },
      };
    },
  };
  vi.stubGlobal('document', mockDoc);
  return fillTextCalls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('WP-2 Remediation Regression Suite (SIM-01 UI, SIM-02/03/05, STATE-01..04, IO-03/04)', () => {
  it('SIM-01 (UI): BottomLeftBench disables/zero-displays speed & speedHold in static regime and FanCurveEditor treats static as zero speed', () => {
    const benchSrc = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/BottomLeftBench.tsx'), 'utf8');
    const fanSrc = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/FanCurveEditor.tsx'), 'utf8');

    expect(benchSrc).toContain("const isStaticRegime = () => cond().regime === 'static';");
    expect(benchSrc).toContain('disabled={isStaticRegime() || isImportedReadonly()}');
    expect(benchSrc).toContain('value={isStaticRegime() ? 0 : Math.round(cond().speedKph)}');
    expect(benchSrc).toContain('resolveRegimeSwitchPatch(nextRegime, cond())');
    expect(benchSrc).toContain("定速 {!isStaticRegime() && cond().speedHold ? '开' : '关'}");
    expect(fanSrc).toContain("exc.condition().regime === 'static' || exc.condition().speedKph <= 0.5");
  });

  it('SIM-02: enforces 5 dispatch modes x 4 corners x 2 dimensions (road & grip) with involutive right-corner inversion in antiPhase', async () => {
    // 1. Pure helper matrix verification
    expect(isCornerEditableForDispatch(0, 'left')).toBe(true);
    expect(isCornerEditableForDispatch(1, 'left')).toBe(false);
    expect(isCornerEditableForDispatch(2, 'left')).toBe(true);
    expect(isCornerEditableForDispatch(3, 'left')).toBe(false);
    expect(resolveEditableCornerForDispatch(1, 'left')).toBe(0);
    expect(resolveEditableCornerForDispatch(3, 'left')).toBe(2);

    expect(isCornerEditableForDispatch(0, 'right')).toBe(false);
    expect(isCornerEditableForDispatch(1, 'right')).toBe(true);
    expect(isCornerEditableForDispatch(2, 'right')).toBe(false);
    expect(isCornerEditableForDispatch(3, 'right')).toBe(true);
    expect(resolveEditableCornerForDispatch(0, 'right')).toBe(1);
    expect(resolveEditableCornerForDispatch(2, 'right')).toBe(3);

    for (const mode of ['all', 'antiPhase', 'independent'] as const satisfies readonly WheelDispatchMode[]) {
      for (const corner of [0, 1, 2, 3] as const) {
        expect(isCornerEditableForDispatch(corner, mode)).toBe(true);
        expect(resolveEditableCornerForDispatch(corner, mode)).toBe(corner);
      }
    }

    // Involutive check: invert(invert(c, b), b) === c
    const roadSample: PiecewiseCurveV1 = {
      keyframes: [{ x: 0, y: 0 }, { x: 1, y: -12 }, { x: 2, y: 0 }],
      segments: [{ kind: 'bump', amplitude: -15 }, { kind: 'linear' }],
      clampOutside: true,
    };
    const roadDoubleInv = invertPiecewiseCurve(invertPiecewiseCurve(roadSample, 0), 0);
    expect(roadDoubleInv.keyframes[1]!.y).toBeCloseTo(-12, 9);
    expect(roadDoubleInv.segments[0]!.amplitude).toBeCloseTo(-15, 9);

    const gripSample: PiecewiseCurveV1 = {
      keyframes: [{ x: 0, y: 1.0 }, { x: 1, y: 0.6 }, { x: 2, y: 1.0 }],
      segments: [{ kind: 'smooth' }, { kind: 'smooth' }],
      clampOutside: true,
    };
    const gripDoubleInv = invertPiecewiseCurve(invertPiecewiseCurve(gripSample, 1.0), 1.0);
    expect(gripDoubleInv.keyframes[1]!.y).toBeCloseTo(0.6, 9);

    // 2. Store-level verification across all 5 modes, 4 corners, road & grip + solved request check
    const capturedRequests: EpisodeSolveRequest[] = [];
    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        capturedRequests.push(req);
        const track = makeSyntheticTrackPayload({
          id: req.tracks[0]!.id,
          label: req.tracks[0]!.label,
          sampleCount: req.program ? 11 : 1,
          spec: req.tracks[0]!.spec,
          setup: req.tracks[0]!.setup,
          condition: req.condition,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: req.program ? 'dynamic' : 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
    };

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      autoStart: false,
    });
    try {
      await store.bootWorker();
      store.physicsEpisode.setAutoSolve(false);

      // 2a. Road antiPhase: editing FR (corner=1) to -12mm MUST produce FR/RR = -12mm and FL/RL = +12mm!
      store.excitationTabs.openDimension('road');
      store.excitationTabs.setRoadDispatchMode('antiPhase');
      store.excitationTabs.setCurve({ dimension: 'road', corner: 1 }, roadSample);

      const roadAnti = store.excitationTabs.program().road!.corners;
      expect(roadAnti[1]!.keyframes[1]!.y).toBeCloseTo(-12, 6);
      expect(roadAnti[3]!.keyframes[1]!.y).toBeCloseTo(-12, 6);
      expect(roadAnti[0]!.keyframes[1]!.y).toBeCloseTo(+12, 6);
      expect(roadAnti[2]!.keyframes[1]!.y).toBeCloseTo(+12, 6);
      expect(roadAnti[1]!.segments[0]!.amplitude).toBeCloseTo(-15, 6);
      expect(roadAnti[0]!.segments[0]!.amplitude).toBeCloseTo(+15, 6);

      // Verify exact signs reach EpisodeSolveRequest!
      await store.physicsEpisode.solveNow();
      const solvedRoad = capturedRequests[capturedRequests.length - 1]!.program!.road!.corners;
      expect(solvedRoad[1]!.keyframes[1]!.y).toBeCloseTo(-12, 6);
      expect(solvedRoad[0]!.keyframes[1]!.y).toBeCloseTo(+12, 6);

      // Editing RR (corner=3) via moveKeyframe in antiPhase keeps RR sign and inverts FL/RL
      store.excitationTabs.moveKeyframe({ dimension: 'road', corner: 3 }, 1, 1.0, -18);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 3 })!.keyframes[1]!.y).toBeCloseTo(-18, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })!.keyframes[1]!.y).toBeCloseTo(-18, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })!.keyframes[1]!.y).toBeCloseTo(+18, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 2 })!.keyframes[1]!.y).toBeCloseTo(+18, 6);

      // Editing FL (corner=0) in antiPhase writes FL/RL = -8 and FR/RR = +8
      store.excitationTabs.moveKeyframe({ dimension: 'road', corner: 0 }, 1, 1.0, -8);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })!.keyframes[1]!.y).toBeCloseTo(-8, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })!.keyframes[1]!.y).toBeCloseTo(+8, 6);

      // 2b. Road 'left': FR/RR edits are rejected (no-op); FL/RL edits update [c, null, c, null]
      store.excitationTabs.setRoadDispatchMode('left');
      const leftFlBefore = store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })!.keyframes.length;
      store.excitationTabs.addKeyframe({ dimension: 'road', corner: 1 }, 1.5, 33);
      store.excitationTabs.setCurve({ dimension: 'road', corner: 3 }, roadSample);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })!.keyframes.length).toBe(leftFlBefore);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })).toBeNull();
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 3 })).toBeNull();

      store.excitationTabs.setCurve({ dimension: 'road', corner: 2 }, roadSample);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })!.keyframes[1]!.y).toBeCloseTo(-12, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 2 })!.keyframes[1]!.y).toBeCloseTo(-12, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })).toBeNull();

      // 2c. Grip default 'right': FL/RL edits are NO-OPs (never silently add points to FR!); FR/RR edits update [null, c, null, c]
      store.excitationTabs.openDimension('grip');
      expect(store.excitationTabs.program().grip!.dispatchMode).toBe('right');
      const gripFrCountBefore = store.excitationTabs.getCurve({ dimension: 'grip', corner: 1 })!.keyframes.length;
      store.excitationTabs.addKeyframe({ dimension: 'grip', corner: 0 }, 0.8, 0.4);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 1 })!.keyframes.length).toBe(gripFrCountBefore);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 0 })).toBeNull();

      store.excitationTabs.setCurve({ dimension: 'grip', corner: 1 }, gripSample);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 0 })).toBeNull();
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 1 })!.keyframes[1]!.y).toBeCloseTo(0.6, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 3 })!.keyframes[1]!.y).toBeCloseTo(0.6, 6);

      // 2d. Grip antiPhase around baseline 1.0: editing FR to 0.6 gives FR/RR = 0.6 and FL/RL = 1.4
      store.excitationTabs.setGripDispatchMode('antiPhase');
      store.excitationTabs.setCurve({ dimension: 'grip', corner: 1 }, gripSample);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 1 })!.keyframes[1]!.y).toBeCloseTo(0.6, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 3 })!.keyframes[1]!.y).toBeCloseTo(0.6, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 0 })!.keyframes[1]!.y).toBeCloseTo(1.4, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 2 })!.keyframes[1]!.y).toBeCloseTo(1.4, 6);

      // Extreme grip FR=2.0 clamps inverted FL/RL safely to GRIP_SCALE_MIN (0.05) so Rust validation always passes.
      const extremeGrip: PiecewiseCurveV1 = {
        keyframes: [{ x: 0, y: 1.0 }, { x: 1, y: 2.0 }, { x: 2, y: 1.0 }],
        segments: [{ kind: 'linear' }, { kind: 'linear' }],
        clampOutside: true,
      };
      const gripCornersExtreme = applyWheelDispatch(
        invertPiecewiseCurve(extremeGrip, 1.0, EXCITATION_PROGRAM_LIMITS.gripScale),
        'antiPhase',
        1.0,
        EXCITATION_PROGRAM_LIMITS.gripScale,
      );
      expect(gripCornersExtreme[0]!.keyframes[1]!.y).toBeGreaterThanOrEqual(EXCITATION_PROGRAM_LIMITS.gripScale[0]);
      expect(gripCornersExtreme[1]!.keyframes[1]!.y).toBeLessThanOrEqual(EXCITATION_PROGRAM_LIMITS.gripScale[1]);

      // 2e. 'all' and 'independent' modes
      store.excitationTabs.setRoadDispatchMode('all');
      store.excitationTabs.setCurve({ dimension: 'road', corner: 3 }, roadSample);
      for (const c of [0, 1, 2, 3] as const) {
        expect(store.excitationTabs.getCurve({ dimension: 'road', corner: c })!.keyframes[1]!.y).toBeCloseTo(-12, 6);
      }

      store.excitationTabs.setRoadDispatchMode('independent');
      const customRr: PiecewiseCurveV1 = {
        keyframes: [{ x: 0, y: 0 }, { x: 1, y: 25 }, { x: 2, y: 0 }],
        segments: [{ kind: 'linear' }, { kind: 'linear' }],
        clampOutside: true,
      };
      store.excitationTabs.setCurve({ dimension: 'road', corner: 3 }, customRr);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 3 })!.keyframes[1]!.y).toBeCloseTo(25, 6);
      expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })!.keyframes[1]!.y).toBeCloseTo(-12, 6);
    } finally {
      await store.dispose();
    }

    // 3. Structural check that FanCurveEditor binds disabled corners & auto-selects active side
    const fanSrc = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/FanCurveEditor.tsx'), 'utf8');
    expect(fanSrc).toContain('resolveEditableCornerForDispatch');
    expect(fanSrc).toContain('isCornerEditableForDispatch');
    expect(fanSrc).toContain('disabled={!cornerEditable()}');
  });

  it('SIM-03: preserves legacy input.excitation across sweep applyCell and cloneImportedToEditable (real WASM) and losslessly converts exact heaveSweep/rollWarp', async () => {
    const bindings = await bindingsPromise;
    const capturedSolveRequests: EpisodeSolveRequest[] = [];
    const kerbInput = SWEEP_MANEUVER_BY_ID.kerbStrike.buildInput();

    // 1. Lossless conversion tests: heaveSweep & rollWarp convert cleanly; kerbStrike stays parametric
    const heaveInput: InputV3 = {
      ...RIG_DEFAULTS.input,
      excitation: {
        kind: 'heaveSweep',
        startTime: 0,
        duration: 4.0,
        loop: false,
        loopMode: 'continuous',
        cycleCount: 1,
        params: {
          amplitudeMm: 10,
          speedKph: 120,
          side: 'left',
          pulseLengthM: 2.2,
          freqHz: 8,
          cycles: 6,
          fStartHz: 1.0,
          fEndHz: 8.0,
          sweepDuration: 3.2,
          scale: 1,
          steerDeg: 0,
          throttlePeak: 0,
          brakePeak: 0,
          speedHold: false,
          impulseKind: null,
        },
      },
    };
    const convertedHeave = tryConvertLegacyExcitationToProgram(heaveInput);
    expect(convertedHeave).not.toBeNull();
    expect(convertedHeave!.road!.dispatchMode).toBe('all');
    expect(convertedHeave!.road!.corners[0]!.segments[0]!.kind).toBe('chirp');

    const rollInput: InputV3 = {
      ...heaveInput,
      excitation: { ...heaveInput.excitation!, kind: 'rollWarp', duration: 3.5, params: { ...heaveInput.excitation!.params, sweepDuration: 2.7, fEndHz: 6.0 } },
    };
    const convertedRoll = tryConvertLegacyExcitationToProgram(rollInput);
    expect(convertedRoll).not.toBeNull();
    expect(convertedRoll!.road!.dispatchMode).toBe('antiPhase');
    expect(tryConvertLegacyExcitationToProgram(kerbInput)).toBeNull();

    // Fingerprint includes legacy input.excitation and distinguishes different excitations
    const fpSteady = computeExperimentFingerprint({
      tracks: [{ id: 'primary', label: 'p', spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup }],
      condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
      program: null,
      input: null,
      stepHz: 500,
      seed: 0,
    });
    const fpKerb = computeExperimentFingerprint({
      tracks: [{ id: 'primary', label: 'p', spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup }],
      condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
      program: null,
      input: kerbInput,
      durationS: 1.8,
      stepHz: 500,
      seed: 0,
    });
    expect(fpKerb).not.toBe(fpSteady);

    // 2. Real WASM episode solver host + real WASM PhysicsWorkerClient for sweep applyCell AND cloneImportedToEditable!
    const channel = new MessageChannel();
    const workerHost: WorkerHost = {
      onmessage: null,
      postMessage(message, transfer = []) {
        channel.port2.postMessage(message, transfer as ArrayBuffer[]);
      },
    };
    const clientEndpoint: WorkerEndpoint = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(message, transfer = []) {
        channel.port1.postMessage(message, transfer as ArrayBuffer[]);
      },
      terminate() {},
    };
    channel.port1.on('message', (data) => clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>));
    channel.port2.on('message', (data) => workerHost.onmessage?.({ data } as MessageEvent<unknown>));
    channel.port1.start();
    channel.port2.start();

    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
    const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
    const liveClient = new PhysicsWorkerClient(clientEndpoint, {
      crossOriginIsolated: false,
      requestTimeoutMs: 30_000,
    });

    let legacyDecodeBundle: EpisodeBundleV1 | null = null;
    const wasmEpisodeHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        capturedSolveRequests.push(req);
        const bundle = await solveEpisodeBundleWasm(req, bindings);
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: bundle.tracks.some((t) => t.divergedAtSample !== null) ? 'partial_diverged' : 'ready',
          bundle,
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay(req) {
        return {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundle: legacyDecodeBundle!,
        };
      },
    };

    const poolWorkers: Array<{ close(): Promise<void> }> = [];
    const makeConnectedSweepClient = () => {
      const ch = new MessageChannel();
      const wh: WorkerHost = {
        onmessage: null,
        postMessage(message, transfer = []) {
          ch.port2.postMessage(message, transfer as ArrayBuffer[]);
        },
      };
      const ep: WorkerEndpoint = {
        onmessage: null,
        onerror: null,
        onmessageerror: null,
        postMessage(message, transfer = []) {
          ch.port1.postMessage(message, transfer as ArrayBuffer[]);
        },
        terminate() {},
      };
      ch.port1.on('message', (data) => ep.onmessage?.({ data } as MessageEvent<unknown>));
      ch.port2.on('message', (data) => wh.onmessage?.({ data } as MessageEvent<unknown>));
      ch.port1.start();
      ch.port2.start();
      const ad = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
      const rt = new PhysicsWorkerRuntime(wh, ad);
      const cl = new PhysicsWorkerClient(ep, { crossOriginIsolated: false, requestTimeoutMs: 30_000 });
      poolWorkers.push({
        async close() {
          await rt.dispose();
          ch.port1.close();
          ch.port2.close();
        },
      });
      return cl;
    };

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      clientFactory: () => liveClient,
      episodeSolver: wasmEpisodeHost,
      sweepOptions: {
        workerCount: 2,
        loadBindings: () => bindingsPromise,
        sweepClientFactory: makeConnectedSweepClient,
        registerSweepResult: (request, result) => {
          adapter.registerSweepResult(request, result);
        },
      },
      autoStart: false,
    });

    try {
      await store.bootWorker();
      await waitUntil(() => store.physicsEpisode.status() === 'ready');

      // Open an unrelated stale curve draft BEFORE running/applying sweep and let its episode settle!
      const beforeAeroCount = capturedSolveRequests.length;
      store.excitationTabs.openDimension('aero');
      expect(store.excitationTabs.openTabs()).toContain('aero');
      await waitUntil(
        () => capturedSolveRequests.length > beforeAeroCount && store.physicsEpisode.status() === 'ready',
      );

      // Run a real 16x16 kerbStrike sweep and apply cell (0, 0)
      store.sweep.setManeuver('kerbStrike');
      store.sweep.setGridSize('16x16');
      const runResult = await store.sweep.startSweep({ durationS: 1.8 });
      expect(runResult, `sweep lastError=${store.sweep.lastError()}`).not.toBeNull();
      expect(runResult!.status).toBe('completed');

      const beforeApplyCount = capturedSolveRequests.length;
      const applySummary = await store.sweep.applyCell(0, 0);
      expect(applySummary).not.toBeNull();
      expect(applySummary!.bitExact).toBe(true);

      try {
        await waitUntil(
          () => capturedSolveRequests.length > beforeApplyCount && store.physicsEpisode.status() === 'ready',
          4000,
        );
      } catch {
        throw new Error(
          `after applyCell: reqs=${capturedSolveRequests.length} (before=${beforeApplyCount}), status=${store.physicsEpisode.status()}, err=${store.physicsEpisode.failureReason()}, param=${JSON.stringify(store.excitationTabs.activeParametricExcitation())}, lastReq=${JSON.stringify(capturedSolveRequests[capturedSolveRequests.length - 1]?.input)}`,
        );
      }

      // Stale 'aero' curve draft MUST be cleared, and EpisodeSolveRequest MUST carry kerbStrike input!
      expect(store.excitationTabs.openTabs()).toEqual([]);
      expect(store.excitationTabs.activeParametricExcitation()?.kind).toBe('kerbStrike');
      expect(store.excitationTabs.isProgramActive()).toBe(true);

      const appliedReq = capturedSolveRequests[capturedSolveRequests.length - 1]!;
      expect(appliedReq.program).toBeNull();
      expect(appliedReq.input).not.toBeNull();
      expect(appliedReq.input!.excitation?.kind).toBe('kerbStrike');
      expect(appliedReq.durationS).toBeCloseTo(1.8, 6);

      // Solved episode MUST be dynamic (181 samples for 1.80s), NOT 1-frame steady_trim, with non-zero road kerb!
      const appliedBundle = store.physicsEpisode.bundle()!;
      expect(appliedBundle.mode).toBe('dynamic');
      expect(appliedBundle.tracks[0]!.sampleCount).toBe(181);
      let maxRoadFlMm = 0;
      const tel = appliedBundle.tracks[0]!.telemetryF64;
      for (let i = 0; i < appliedBundle.tracks[0]!.sampleCount; i += 1) {
        const roadFl = tel[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.road_mm + 0]!;
        if (roadFl > maxRoadFlMm) maxRoadFlMm = roadFl;
      }
      expect(maxRoadFlMm).toBeGreaterThan(20); // 25mm kerb strike actually applied!

      // Editing a new curve dimension exits parametric mode cleanly
      store.excitationTabs.openDimension('road');
      expect(store.excitationTabs.activeParametricExcitation()).toBeNull();

      // 3. cloneImportedToEditable with legacy input.excitation (while stale 'road' curve exists in draft!)
      const legacyTrack = makeSyntheticTrackPayload({
        id: 'imported-0',
        label: 'Legacy Kerb Replay',
        sampleCount: 181,
        spec: RIG_DEFAULTS.spec,
        setup: { ...RIG_DEFAULTS.setup, wheelRateF: 185 },
        condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
        input: kerbInput,
        includeConfigSnapshot: true,
      });
      legacyDecodeBundle = {
        version: 1,
        episodeEpoch: 99,
        mode: 'dynamic',
        sourceKind: 'imported-file',
        stepHz: 500,
        sampleHz: 100,
        frameStride: 174,
        telemetryStride: 84,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks: [legacyTrack],
      };

      await store.oscilloscopeStack.importReplayFile(new TextEncoder().encode('FS01RPL5-LEGACY'), 'legacy-kerb.fs01replay');
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');

      const clonedBundle = await store.physicsEpisode.cloneImportedToEditable();
      expect(clonedBundle).not.toBeNull();
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.excitationTabs.openTabs()).toEqual([]); // stale road curve cleared!
      expect(store.excitationTabs.activeParametricExcitation()?.kind).toBe('kerbStrike');
      expect(clonedBundle!.mode).toBe('dynamic');
      expect(clonedBundle!.tracks[0]!.sampleCount).toBe(181);
      expect(store.setupTabs.setup().wheelRateF).toBe(185);
    } finally {
      await store.dispose();
      await Promise.all(poolWorkers.map((w) => w.close()));
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    }
  }, 30_000);

  it('SIM-05: binds departureDiagnosis and lamp jump target strictly to authoritative track.summary.departure and distinguishes streaming preview', async () => {
    let solveMode: 'mild12' | 'mild15' | 'lockThenSpin' | 'streamPreview' = 'mild12';
    let releaseStream!: () => void;

    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req, opts) {
        if (solveMode === 'streamPreview') {
          const chunkTel = new Float64Array(5 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
          chunkTel[TELEMETRY_SAMPLE_V6_OFFSETS.flags] = encodeTelemetrySampleFlags({
            bottomed: true,
            departureKind: 'bottoming_instability',
          });
          opts?.onProgress?.({
            episodeEpoch: req.episodeEpoch,
            trackIndex: 0,
            trackId: req.tracks[0]!.id,
            startSampleIndex: 0,
            chunkSampleCount: 5,
            solvedSampleCount: 5,
            totalSampleCount: 50,
            progress: 0.1,
            telemetryBuffer: chunkTel.buffer,
          });
          await new Promise<void>((r) => {
            releaseStream = r;
          });
        }

        let flagsAt: (i: number) => number;
        let summary: ManeuverSummaryV1;
        if (solveMode === 'mild12' || solveMode === 'streamPreview') {
          // 12 frames mild bottoming (< 15-frame Rust threshold) => authoritative departure is NONE!
          flagsAt = (i) =>
            i < 12
              ? encodeTelemetrySampleFlags({ bottomed: true, departureKind: 'bottoming_instability' })
              : 0;
          summary = makeSummaryWithDeparture({
            kind: 'none',
            triggerTimeS: null,
            triggerDistanceM: null,
            wheel: null,
            reason: '',
            detail: null,
          });
        } else if (solveMode === 'mild15') {
          // 15 frames mild bottoming (>= 15-frame Rust threshold) => confirmed bottoming_instability @ t=0.05s!
          flagsAt = (i) =>
            i >= 5 && i < 20
              ? encodeTelemetrySampleFlags({ bottomed: true, departureKind: 'bottoming_instability' })
              : 0;
          summary = makeSummaryWithDeparture({
            kind: 'bottoming_instability',
            triggerTimeS: 0.05,
            triggerDistanceM: 1.5,
            wheel: null,
            reason: 'Sustained plank/bump-stop bottoming instability',
            detail: 'remGapMm <= 0 at speed',
          });
        } else {
          // Brief 4-frame wheel lockup @ t=0.05s followed by sustained rear_oversteer_spin @ t=0.40s!
          flagsAt = (i) => {
            if (i >= 5 && i < 9) {
              return encodeTelemetrySampleFlags({ departureKind: 'wheel_lockup', lockWheel: 'FL' });
            }
            if (i >= 40 && i < 60) {
              return encodeTelemetrySampleFlags({ departureKind: 'rear_oversteer_spin' });
            }
            return 0;
          };
          summary = makeSummaryWithDeparture({
            kind: 'rear_oversteer_spin',
            triggerTimeS: 0.4,
            triggerDistanceM: 12.0,
            wheel: null,
            reason: 'Rear axle saturated: chassis sideslip exceeded 25 deg',
            detail: '|beta| > 25 deg',
          });
        }

        const track = makeSyntheticTrackPayload({
          id: req.tracks[0]!.id,
          label: req.tracks[0]!.label,
          sampleCount: 65,
          spec: req.tracks[0]!.spec,
          setup: req.tracks[0]!.setup,
          condition: req.condition,
          summary,
          flagsAt,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
    };

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      autoStart: false,
    });
    try {
      // 1. 12 frames mild bottoming -> authoritative NONE (no false alarm, no departure keypoint!)
      solveMode = 'mild12';
      await store.bootWorker();
      expect(store.oscilloscopeStack.departureDiagnosis().kind).toBe('none');
      expect(store.oscilloscopeStack.keypoints().find((k) => k.kind === 'departure')).toBeUndefined();

      // 2. 15 frames mild bottoming -> confirmed bottoming_instability @ 0.05s, lamp jumps to sample #5
      solveMode = 'mild15';
      await store.physicsEpisode.solveNow({ resetCursor: true });
      const dep15 = store.oscilloscopeStack.departureDiagnosis();
      expect(dep15.kind).toBe('bottoming_instability');
      expect(dep15.triggerTimeS).toBeCloseTo(0.05, 6);
      expect(dep15.triggerDistanceM).toBeCloseTo(1.5, 6);
      const flag15 = store.oscilloscopeStack.keypoints().find((k) => k.kind === 'departure')!;
      expect(flag15).toBeDefined();
      expect(flag15.sampleIndex).toBe(5);
      await store.oscilloscopeStack.jumpToFlag(flag15);
      expect(store.transport.cursorSampleIndex()).toBe(5);

      // 3. Brief lockup @ 0.05s followed by sustained spin @ 0.40s -> authoritative rear_oversteer_spin @ 0.40s!
      solveMode = 'lockThenSpin';
      await store.physicsEpisode.solveNow({ resetCursor: true });
      const depSpin = store.oscilloscopeStack.departureDiagnosis();
      expect(depSpin.kind).toBe('rear_oversteer_spin');
      expect(depSpin.triggerTimeS).toBeCloseTo(0.4, 6);
      const flagSpin = store.oscilloscopeStack.keypoints().find((k) => k.kind === 'departure')!;
      expect(flagSpin.sampleIndex).toBe(40);
      await store.oscilloscopeStack.jumpToFlag(flagSpin);
      expect(store.transport.cursorSampleIndex()).toBe(40);

      // 4. Streaming progressive preview distinguishes transient mark, then atomically commits authoritative NONE
      solveMode = 'streamPreview';
      const streamPromise = store.physicsEpisode.solveNow({ resetCursor: true });
      await waitUntil(() => store.physicsEpisode.status() === 'solving' && store.physicsEpisode.solvedSampleCount() === 5);
      const transientDep = store.oscilloscopeStack.departureDiagnosis();
      expect(transientDep.kind).toBe('bottoming_instability');
      expect(transientDep.reason).toContain('预览/瞬时');
      expect(transientDep.detail).toContain('瞬时预览');

      releaseStream();
      await streamPromise;
      expect(store.physicsEpisode.status()).toBe('ready');
      expect(store.oscilloscopeStack.departureDiagnosis().kind).toBe('none');
    } finally {
      await store.dispose();
    }
  });

  it('STATE-01: atomically rolls back oscilloscope, cursor, baseline A, and progress counts on progressive cancel, result.cancelled, error, and preemption', async () => {
    let mode: 'commit11' | 'stream4Cancel' | 'stream4ResultCancelled' | 'stream4Error' | 'commit21' = 'commit11';
    let releasePending!: () => void;

    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req, opts) {
        if (mode === 'commit11' || mode === 'commit21') {
          const n = mode === 'commit11' ? 11 : 21;
          const track = makeSyntheticTrackPayload({
            id: req.tracks[0]!.id,
            label: req.tracks[0]!.label,
            sampleCount: n,
            spec: req.tracks[0]!.spec,
            setup: req.tracks[0]!.setup,
            condition: req.condition,
            loadBase: mode === 'commit11' ? 2000 : 4000,
          });
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: {
              version: 1,
              episodeEpoch: req.episodeEpoch,
              mode: 'dynamic',
              sourceKind: 'live-experiment',
              stepHz: req.stepHz,
              sampleHz: 100,
              frameStride: 174,
              telemetryStride: 84,
              buffer: new ArrayBuffer(0),
              byteOffset: 0,
              byteLength: 0,
              tracks: [track],
            },
          };
        }

        // Stream 4 progressive frames (distinct loadBase=9000) into oscilloscope before stalling!
        const partial = makeSyntheticTrackPayload({
          id: req.tracks[0]!.id,
          label: req.tracks[0]!.label,
          sampleCount: 4,
          loadBase: 9000,
        });
        const chunk: EpisodeProgressChunk = {
          episodeEpoch: req.episodeEpoch,
          trackIndex: 0,
          trackId: req.tracks[0]!.id,
          startSampleIndex: 0,
          chunkSampleCount: 4,
          solvedSampleCount: 4,
          totalSampleCount: 50,
          progress: 0.08,
          telemetryBuffer: partial.telemetryF64.slice().buffer,
        };
        opts?.onProgress?.(chunk);

        await new Promise<void>((r) => {
          releasePending = r;
        });

        if (mode === 'stream4ResultCancelled') {
          return { episodeEpoch: req.episodeEpoch, cancelled: true };
        }
        if (mode === 'stream4Error') {
          throw new Error('Simulated worker OOM during chunk 2');
        }
        return { episodeEpoch: req.episodeEpoch, cancelled: true };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
    };

    const mockRenderer = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 800, clientHeight: 450 } as HTMLElement);
      const committedEpoch = store.physicsEpisode.episodeEpoch();

      const loadsLaneId = store.oscilloscopeStack.lanes().find((l) => l.channelGroup === 'loads')!.id;

      // Move cursor to sample #7 (t=0.07s) on committed 11-frame bundle & pin Baseline A!
      store.transport.seekTime(0.07, true);
      expect(store.transport.cursorSampleIndex()).toBe(7);
      expect(store.oscilloscopeStack.cursorIndex()).toBe(7);
      expect(store.oscilloscopeStack.pinBaselineA('Base-11')).not.toBeNull();
      const loadAt7Before = store.oscilloscopeStack.multiTrackReadout()!.primary!.laneReadouts[loadsLaneId]!.traces[0]!.valueB;
      expect(loadAt7Before).toBeCloseTo(2070, 5);

      // 1. Explicit cancelSolve() after 4 progressive frames -> atomic rollback to 11 frames @ #7!
      mode = 'stream4Cancel';
      const pCancel = store.physicsEpisode.solveNow({ resetCursor: false });
      await waitUntil(() => store.physicsEpisode.solvedSampleCount() === 4);
      expect(store.oscilloscopeStack.cursorIndex()).toBe(3); // clamped during progressive preview

      await store.physicsEpisode.cancelSolve();
      releasePending();
      await pCancel;

      expect(store.physicsEpisode.status()).toBe('ready');
      expect(store.physicsEpisode.episodeEpoch()).toBe(committedEpoch);
      expect(store.physicsEpisode.solvedSampleCount()).toBe(11);
      expect(store.physicsEpisode.totalSampleCount()).toBe(11);
      expect(store.transport.cursorSampleIndex()).toBe(7);
      expect(store.oscilloscopeStack.cursorIndex()).toBe(7);
      expect(store.oscilloscopeStack.multiTrackReadout()!.sampleIndex).toBe(7);
      expect(store.oscilloscopeStack.multiTrackReadout()!.primary!.solvedSampleCount).toBe(11);
      expect(store.oscilloscopeStack.multiTrackReadout()!.primary!.laneReadouts[loadsLaneId]!.traces[0]!.valueB).toBeCloseTo(2070, 5);
      expect(store.oscilloscopeStack.baselineA()?.label).toBe('Base-11');

      // 2. Solver resolves { cancelled: true } after 4 progressive frames -> atomic rollback to 11 frames @ #7!
      mode = 'stream4ResultCancelled';
      const pResCancelled = store.physicsEpisode.solveNow({ resetCursor: false });
      await waitUntil(() => store.physicsEpisode.solvedSampleCount() === 4);
      releasePending();
      await pResCancelled;

      expect(store.physicsEpisode.solvedSampleCount()).toBe(11);
      expect(store.oscilloscopeStack.cursorIndex()).toBe(7);
      expect(store.oscilloscopeStack.multiTrackReadout()!.primary!.laneReadouts[loadsLaneId]!.traces[0]!.valueB).toBeCloseTo(2070, 5);

      // 3. Solver rejects with error after 4 progressive frames -> status='error', oscilloscope rolled back to 11 frames @ #7!
      mode = 'stream4Error';
      const pErr = store.physicsEpisode.solveNow({ resetCursor: false });
      await waitUntil(() => store.physicsEpisode.solvedSampleCount() === 4);
      releasePending();
      await expect(pErr).rejects.toThrow('Simulated worker OOM');

      expect(store.physicsEpisode.status()).toBe('error');
      expect(store.physicsEpisode.failureReason()).toContain('Simulated worker OOM');
      expect(store.physicsEpisode.solvedSampleCount()).toBe(11);
      expect(store.oscilloscopeStack.cursorIndex()).toBe(7);
      expect(store.oscilloscopeStack.multiTrackReadout()!.primary!.laneReadouts[loadsLaneId]!.traces[0]!.valueB).toBeCloseTo(2070, 5);

      // 4. Preempted by a 3rd solve that succeeds -> cleanly commits 21-frame batch!
      mode = 'stream4Cancel';
      const pPreempted = store.physicsEpisode.solveNow({ resetCursor: false });
      await waitUntil(() => store.physicsEpisode.solvedSampleCount() === 4);
      const releasePreempted = releasePending;
      mode = 'commit21';
      const b21 = await store.physicsEpisode.solveNow({ resetCursor: false });
      releasePreempted();
      await pPreempted;

      expect(b21!.tracks[0]!.sampleCount).toBe(21);
      expect(store.physicsEpisode.solvedSampleCount()).toBe(21);
      expect(store.oscilloscopeStack.cursorIndex()).toBe(7);
      expect(store.oscilloscopeStack.multiTrackReadout()!.primary!.laneReadouts[loadsLaneId]!.traces[0]!.valueB).toBeCloseTo(4070, 5);
    } finally {
      await store.dispose();
    }

    // 5. No prior committed bundle -> streaming 4 frames then failing clears preview cleanly!
    mode = 'stream4Error';
    const freshStore = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      autoStart: false,
    });
    try {
      const pFirstErr = freshStore.physicsEpisode.solveNow({ resetCursor: true });
      await waitUntil(() => freshStore.physicsEpisode.solvedSampleCount() === 4);
      releasePending();
      await expect(pFirstErr).rejects.toThrow('Simulated worker OOM');
      expect(freshStore.physicsEpisode.bundle()).toBeNull();
      expect(freshStore.physicsEpisode.solvedSampleCount()).toBe(0);
      expect(freshStore.oscilloscopeStack.cursorIndex()).toBeNull();
      expect(freshStore.oscilloscopeStack.multiTrackReadout()).toBeNull();
    } finally {
      await freshStore.dispose();
    }
  });

  it('STATE-02: importReplayFile enforces monotonic episodeEpoch fence against concurrent newer solves', async () => {
    let releaseDecode!: (fail?: boolean) => void;
    let releaseSolve!: () => void;
    let holdNextSolve = false;

    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        if (holdNextSolve) {
          await new Promise<void>((r) => {
            releaseSolve = r;
          });
        }
        const track = makeSyntheticTrackPayload({
          id: req.tracks[0]!.id,
          label: req.tracks[0]!.label,
          sampleCount: 15,
          spec: req.tracks[0]!.spec,
          setup: req.tracks[0]!.setup,
          condition: req.condition,
          loadBase: 3000 + req.episodeEpoch * 100,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay(req) {
        const shouldFail = await new Promise<boolean>((r) => {
          releaseDecode = (f = false) => r(f);
        });
        if (shouldFail) {
          throw new Error('Corrupt replay payload');
        }
        const track = makeSyntheticTrackPayload({
          id: 'imported-0',
          label: 'Slow Imported Replay',
          sampleCount: 9,
          includeConfigSnapshot: true,
          loadBase: 7777,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'imported-file',
            stepHz: 500,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
    };

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      autoStart: false,
    });
    const fakeReplay = new TextEncoder().encode('FS01RPL5-SLOW-IMPORT');

    try {
      await store.bootWorker();
      expect(store.physicsEpisode.episodeEpoch()).toBe(1);

      // Case A: Slow import (epoch 2) starts -> newer solve (epoch 3) finishes FIRST -> slow import MUST NOT overwrite!
      const pImportA = store.oscilloscopeStack.importReplayFile(fakeReplay, 'stale-a.fs01replay');
      await waitUntil(() => typeof releaseDecode === 'function');

      const bundle3 = await store.physicsEpisode.solveNow({ resetCursor: false });
      expect(bundle3!.episodeEpoch).toBe(3);
      expect(store.physicsEpisode.episodeEpoch()).toBe(3);
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');

      releaseDecode(false);
      await expect(pImportA).rejects.toMatchObject({ code: 'E_CANCELLED' });

      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.physicsEpisode.importedFileName()).toBeNull();
      expect(store.physicsEpisode.episodeEpoch()).toBe(3);
      expect(store.physicsEpisode.bundle()!.episodeEpoch).toBe(3);

      // Case B: Slow import (epoch 4) starts -> epoch 5 starts & holds -> epoch 4 resolves BEFORE epoch 5 finishes!
      releaseDecode = undefined as unknown as (fail?: boolean) => void;
      const pImportB = store.oscilloscopeStack.importReplayFile(fakeReplay, 'stale-b.fs01replay');
      await waitUntil(() => typeof releaseDecode === 'function');

      holdNextSolve = true;
      const pSolve5 = store.physicsEpisode.solveNow({ resetCursor: false });
      await waitUntil(() => typeof releaseSolve === 'function');

      // Epoch 4 finishes while epoch 5 is still in flight -> epoch 4 MUST still be rejected!
      releaseDecode(false);
      await expect(pImportB).rejects.toMatchObject({ code: 'E_CANCELLED' });
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');

      // Epoch 5 now finishes and commits cleanly!
      releaseSolve();
      const bundle5 = await pSolve5;
      expect(bundle5!.episodeEpoch).toBe(5);
      expect(store.physicsEpisode.episodeEpoch()).toBe(5);
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');

      // Case C: Decode failure with no superseding solve preserves live state cleanly
      holdNextSolve = false;
      releaseDecode = undefined as unknown as (fail?: boolean) => void;
      const pImportFail = store.oscilloscopeStack.importReplayFile(fakeReplay, 'broken.fs01replay');
      await waitUntil(() => typeof releaseDecode === 'function');
      releaseDecode(true);
      await expect(pImportFail).rejects.toThrow('Corrupt replay payload');
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.physicsEpisode.bundle()!.episodeEpoch).toBe(5);
    } finally {
      await store.dispose();
    }
  });

  it('STATE-03: blocks clearProgram, preset compare, and direct edits during imported-file readonly mode while keeping explicit clone/exit intact', async () => {
    const rawBytes = new TextEncoder().encode('FS01RPL5-READONLY-BYTES-PAYLOAD');
    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        const track = makeSyntheticTrackPayload({
          id: req.tracks[0]!.id,
          label: req.tracks[0]!.label,
          sampleCount: req.program ? 31 : 1,
          spec: req.tracks[0]!.spec,
          setup: req.tracks[0]!.setup,
          condition: req.condition,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: req.program ? 'dynamic' : 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay(req) {
        const track = makeSyntheticTrackPayload({
          id: 'imported-0',
          label: 'Imported Lap',
          sampleCount: 51,
          spec: RIG_DEFAULTS.spec,
          setup: { ...RIG_DEFAULTS.setup, wheelRateF: 215, tireCompound: 'C5' },
          condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
          includeConfigSnapshot: true,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'imported-file',
            stepHz: 500,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
    };

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      autoStart: false,
    });
    try {
      await store.bootWorker();
      // Keep an active local draft before importing
      store.excitationTabs.openDimension('road');
      const liveWheelRateBefore = store.setupTabs.setup().wheelRateF;

      await store.oscilloscopeStack.importReplayFile(rawBytes, 'readonly-lap.fs01replay');
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
      expect(store.physicsEpisode.importedFileName()).toBe('readonly-lap.fs01replay');

      store.transport.seekTime(0.25, true);
      expect(store.transport.cursorSampleIndex()).toBe(25);

      // 1. clearProgram MUST be blocked!
      await store.excitationTabs.clearProgram();
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
      expect(store.physicsEpisode.importedFileName()).toBe('readonly-lap.fs01replay');
      expect(store.transport.cursorSampleIndex()).toBe(25);
      expect(store.excitationTabs.openTabs()).toContain('road'); // local draft untouched

      // 2. runPresetCompare & toggleComparePreset MUST be blocked!
      const compareOut = await store.oscilloscopeStack.runPresetCompare(
        BUILTIN_VEHICLE_PRESETS.slice(0, 2).map((p) => p.id),
      );
      expect(compareOut).toEqual([]);
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
      expect(store.oscilloscopeStack.sourceMode()).toBe('file');
      expect(store.transport.cursorSampleIndex()).toBe(25);

      // 3. Direct left-panel edits MUST be blocked!
      await store.setupTabs.updateSetupField('wheelRateF', 299);
      await store.setupTabs.updateSpecField('dryMass', 910);
      await store.excitationTabs.updateCondition({ speedKph: 260 });
      store.excitationTabs.openDimension('grip');
      await store.excitationTabs.injectProgram();
      expect(store.setupTabs.setup().wheelRateF).toBe(liveWheelRateBefore);
      expect(store.setupTabs.spec().dryMass).toBe(RIG_DEFAULTS.spec.dryMass);
      expect(store.excitationTabs.openTabs()).not.toContain('grip');
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');

      // 4. Cached raw re-export bytes MUST still be intact!
      const reExported = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'none', false);
      expect(new Uint8Array(reExported.data)).toEqual(rawBytes);

      // 5. Explicit exitImportedFile & cloneImportedToEditable transitions still work!
      await store.physicsEpisode.exitImportedFile();
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.setupTabs.setup().wheelRateF).toBe(liveWheelRateBefore);

      await store.oscilloscopeStack.importReplayFile(rawBytes, 'readonly-lap-2.fs01replay');
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
      await store.physicsEpisode.cloneImportedToEditable();
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.setupTabs.setup().wheelRateF).toBe(215);
      expect(store.setupTabs.setup().tireCompound).toBe('C5');
    } finally {
      await store.dispose();
    }

    // Structural UI check: BottomLeftBench disables #btnClearExcitation when imported-file readonly
    const benchSrc = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/BottomLeftBench.tsx'), 'utf8');
    expect(benchSrc).toContain('disabled={isImportedReadonly() || !hasAnyExcitation()}');
  });

  it('STATE-04: setAutoSolve(false) immediately cancels queued dynamic debounce and steady RAF/microtask timers', async () => {
    let solveCalls = 0;
    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        solveCalls += 1;
        const track = makeSyntheticTrackPayload({
          id: req.tracks[0]!.id,
          label: req.tracks[0]!.label,
          sampleCount: req.program ? 11 : 1,
          spec: req.tracks[0]!.spec,
          setup: req.tracks[0]!.setup,
          condition: req.condition,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: req.program ? 'dynamic' : 'steady_trim',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
    };

    // Fake RAF to deterministically test SteadyTrim RAF cancellation
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const pendingRaf = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      pendingRaf.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      pendingRaf.delete(id);
    }) as typeof cancelAnimationFrame;

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      dynamicDebounceMs: 40,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      expect(solveCalls).toBe(1);

      // 1. SteadyTrim RAF window: edit setup while autoSolve=true, then switch autoSolve=false BEFORE RAF fires!
      await store.setupTabs.updateSetupField('wheelRateF', 175);
      expect(pendingRaf.size).toBeGreaterThan(0);
      store.physicsEpisode.setAutoSolve(false);
      expect(pendingRaf.size).toBe(0); // immediately cancelled!

      // Even if a stale callback were invoked manually, callback re-checks autoSolveSig() === true.
      for (const cb of [...pendingRaf.values()]) cb(16);
      await new Promise((r) => setTimeout(r, 20));
      expect(solveCalls).toBe(1);
      expect(store.physicsEpisode.isDirty()).toBe(true);
      expect(store.physicsEpisode.status()).toBe('dirty');

      // Manual solveNow() runs exactly ONCE
      await store.physicsEpisode.solveNow();
      expect(solveCalls).toBe(2);
      expect(store.physicsEpisode.isDirty()).toBe(false);

      // 2. Dynamic debounce window: re-enable autoSolve, edit curve, then disable autoSolve BEFORE 40ms fires!
      store.physicsEpisode.setAutoSolve(true);
      store.excitationTabs.openDimension('road');
      store.excitationTabs.addKeyframe({ dimension: 'road', corner: 0 }, 1.0, 15);
      // Immediately disable autoSolve within debounce window!
      store.physicsEpisode.setAutoSolve(false);

      // Wait well past 40ms debounce window -> solve count MUST stay 2!
      await new Promise((r) => setTimeout(r, 90));
      expect(solveCalls).toBe(2);
      expect(store.physicsEpisode.isDirty()).toBe(true);
      expect(store.physicsEpisode.status()).toBe('dirty');

      // Manual solveNow() runs exactly ONCE
      await store.physicsEpisode.solveNow();
      expect(solveCalls).toBe(3);
      expect(store.physicsEpisode.isDirty()).toBe(false);
    } finally {
      await store.dispose();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('IO-03: stores complete configSnapshot on normal solve commit and exportPoster prints strictly the focused solved track (never uncommitted draft)', async () => {
    const fillTextCalls = installMockPosterCanvas();
    const mockRenderer = makeMockRenderer();

    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        // Deliberately omit configSnapshot from raw solver track (just like Rust EpisodeStepper::new)
        // to prove commitSolvedBundle attaches complete { spec, setup, condition }!
        const tracks = req.tracks.map((ts, idx) =>
          makeSyntheticTrackPayload({
            id: ts.id,
            label: ts.label,
            sampleCount: 11,
            spec: ts.spec,
            setup: ts.setup,
            condition: req.condition,
            includeConfigSnapshot: false,
            loadBase: 2000 + idx * 500,
          }),
        );
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks,
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay(req) {
        const track = makeSyntheticTrackPayload({
          id: 'imported-0',
          label: 'Imported C1 Car',
          sampleCount: 11,
          spec: RIG_DEFAULTS.spec,
          setup: { ...RIG_DEFAULTS.setup, tireCompound: 'C1', wheelRateF: 142, wheelRateR: 162 },
          condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
          includeConfigSnapshot: true,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundle: {
            version: 1,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'imported-file',
            stepHz: 500,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 84,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [track],
          },
        };
      },
    };

    const store = createWorkstationStore({
      storage: new ControllableStorage(),
      episodeSolver: mockHost,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 800, clientHeight: 600 } as HTMLElement);

      // 1. Solve with C3, wheelRateF=160, wheelRateR=180
      await store.setupTabs.updateSetupField('tireCompound', 'C3');
      await store.setupTabs.updateSetupField('wheelRateF', 160);
      await store.setupTabs.updateSetupField('wheelRateR', 180);
      await store.physicsEpisode.solveNow({ resetCursor: true });

      const committedSnap = store.physicsEpisode.bundle()!.tracks[0]!.geometrySnapshot.configSnapshot;
      expect(committedSnap).not.toBeNull();
      expect(committedSnap!.setup.tireCompound).toBe('C3');
      expect(committedSnap!.setup.wheelRateF).toBe(160);

      // 2. Switch to manual mode, mutate draft to C5 & 240/260 WITHOUT solving, and switch UI unit to 'kg'
      store.physicsEpisode.setAutoSolve(false);
      await store.setupTabs.updateSetupField('tireCompound', 'C5');
      await store.setupTabs.updateSetupField('wheelRateF', 240);
      await store.setupTabs.updateSetupField('wheelRateR', 260);
      store.oscilloscopeStack.setUnits('kg');

      fillTextCalls.length = 0;
      const posterManual = await store.exportPoster({ download: false });
      expect(posterManual).not.toBeNull();
      const joinedManual = fillTextCalls.join('\n');
      expect(joinedManual).toContain('TYRE C3');
      expect(joinedManual).toContain('SPR F/R 160/180 N/mm');
      expect(joinedManual).not.toContain('TYRE C5');
      expect(joinedManual).not.toContain('240/260');
      expect(joinedManual).toContain(' kg'); // UI unit preference respected!

      // 3. Multi-preset compare: switching focusTrackId updates poster config strictly to focused preset!
      const p0 = BUILTIN_VEHICLE_PRESETS[0]!;
      const p2 = BUILTIN_VEHICLE_PRESETS[2]!; // high-df street: C5, distinct spring rates
      await store.oscilloscopeStack.runPresetCompare([p0.id, p2.id]);
      expect(store.transport.focusTrackId()).toBe(p0.id);

      fillTextCalls.length = 0;
      await store.exportPoster({ download: false });
      expect(fillTextCalls.join('\n')).toContain(`TYRE ${p0.setup.tireCompound}`);
      expect(fillTextCalls.join('\n')).toContain(
        `SPR F/R ${p0.setup.wheelRateF.toFixed(0)}/${p0.setup.wheelRateR.toFixed(0)} N/mm`,
      );

      store.transport.setFocusTrack(p2.id);
      fillTextCalls.length = 0;
      await store.exportPoster({ download: false });
      expect(fillTextCalls.join('\n')).toContain(`TYRE ${p2.setup.tireCompound}`);
      expect(fillTextCalls.join('\n')).toContain(
        `SPR F/R ${p2.setup.wheelRateF.toFixed(0)}/${p2.setup.wheelRateR.toFixed(0)} N/mm`,
      );

      // 4. Readonly imported replay: poster prints imported C1 / 142/162, NOT draft C5 / 240/260!
      await store.oscilloscopeStack.importReplayFile(
        new TextEncoder().encode('FS01RPL5-POSTER-IMPORT'),
        'c1-lap.fs01replay',
      );
      fillTextCalls.length = 0;
      await store.exportPoster({ download: false });
      const joinedImport = fillTextCalls.join('\n');
      expect(joinedImport).toContain('TYRE C1');
      expect(joinedImport).toContain('SPR F/R 142/162 N/mm');
      expect(joinedImport).not.toContain('TYRE C5');
    } finally {
      await store.dispose();
    }
  });

  it('IO-04: propagates persisted=false on QuotaExceededError, warns instead of fake success toast, retains session state, and persists on retry', async () => {
    const storage = new ControllableStorage();
    const quotaErr = new Error('QuotaExceededError');
    quotaErr.name = 'QuotaExceededError';

    // 1. Direct preset-library persistence propagation
    storage.throwOnSet = quotaErr;
    const vehLoad = loadVehiclePresetLibrary(storage);
    const vehFail = saveVehiclePreset(
      vehLoad.presets,
      { name: '配额测试车辆', spec: RIG_DEFAULTS.spec, setup: { ...RIG_DEFAULTS.setup, wheelRateF: 188 } },
      storage,
    );
    expect(vehFail.persisted).toBe(false);
    expect(vehFail.presets.some((p) => p.id === vehFail.saved.id)).toBe(true);
    expect(loadVehiclePresetLibrary(storage).presets.some((p) => p.name === '配额测试车辆')).toBe(false);

    const vehDelFail = deleteVehiclePreset(vehFail.presets, vehFail.saved.id, storage);
    expect(vehDelFail.deleted).toBe(true);
    expect(vehDelFail.persisted).toBe(false);

    const excLoad = loadExcitationPresetLibrary(storage);
    const excFail = saveExcitationPreset(
      excLoad.presets,
      {
        name: '配额测试激励',
        condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
        program: createEmptyExcitationProgram('time_t', 4),
      },
      storage,
    );
    expect(excFail.persisted).toBe(false);
    expect(excFail.presets.some((p) => p.id === excFail.saved.id)).toBe(true);

    const excDelFail = deleteExcitationPreset(excFail.presets, excFail.saved.id, storage);
    expect(excDelFail.deleted).toBe(true);
    expect(excDelFail.persisted).toBe(false);

    // 2. WorkstationStore controller behavior on QuotaExceededError -> warning toast -> recovery & retry!
    const store = createWorkstationStore({
      storage,
      autoStart: false,
    });
    try {
      // Vehicle preset save under quota failure
      const vResFail = store.setupTabs.savePreset('低阻力测试');
      expect(vResFail.persisted).toBe(false);
      expect(store.setupTabs.presets().some((p) => p.id === vResFail.preset.id)).toBe(true);
      expect(store.toastMessage()).toContain('本地存储写入失败');
      expect(store.toastMessage()).not.toContain('已保存调校预设');

      // Excitation preset save under quota failure
      const eResFail = store.excitationTabs.savePreset('高速路肩测试');
      expect(eResFail.persisted).toBe(false);
      expect(store.excitationTabs.presets().some((p) => p.id === eResFail.preset.id)).toBe(true);
      expect(store.toastMessage()).toContain('本地存储写入失败');
      expect(store.toastMessage()).not.toContain('已保存激励预设');

      // Delete under quota failure warns explicitly
      const vDel = store.setupTabs.deletePreset(vResFail.preset.id);
      expect(vDel).toEqual({ deleted: true, persisted: false });
      expect(store.toastMessage()).toContain('本地存储同步失败');

      // Recover storage & retry saving -> succeeds, persists across reload, and emits real success toast!
      storage.throwOnSet = null;
      const vResOk = store.setupTabs.savePreset('低阻力测试');
      expect(vResOk.persisted).toBe(true);
      expect(store.toastMessage()).toContain('已保存调校预设：低阻力测试');
      expect(loadVehiclePresetLibrary(storage).presets.some((p) => p.name === '低阻力测试')).toBe(true);

      const eResOk = store.excitationTabs.savePreset('高速路肩测试');
      expect(eResOk.persisted).toBe(true);
      expect(eResOk.preset.id).toBe(eResFail.preset.id); // updated same preset on retry (no duplicate!)
      expect(store.toastMessage()).toContain('已保存激励预设：高速路肩测试');
      expect(loadExcitationPresetLibrary(storage).presets.some((p) => p.name === '高速路肩测试')).toBe(true);
    } finally {
      await store.dispose();
    }

    // 3. Structural UI check: BottomLeftBench does not emit fake success toast and retains draft/retry on failure
    const benchSrc = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/BottomLeftBench.tsx'), 'utf8');
    expect(benchSrc).toContain('if (res.persisted)');
    expect(benchSrc).toContain('重试保存');
    expect(benchSrc).toContain('id="savePresetError"');
    expect(benchSrc).not.toContain('store.showToast(`已保存调校预设');
    expect(benchSrc).not.toContain('store.showToast(`已保存激励预设');
  });
});
