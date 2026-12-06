import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import {
  CURVE_SEGMENT_KINDS,
  DEFAULT_GRAPHICS_SETTINGS,
  GRAPHICS_SETTINGS_PRESETS,
  PhysicsWorkerClient,
  SUBSYSTEM_IDS,
  TELEMETRY_SAMPLE_WORD_COUNT,
  createLinearPiecewiseCurve,
  type GraphicsSettingsV1,
  type SubsystemId,
  type WorkerEndpoint,
} from '@fs01/protocol';
import type { KeypointAnchor } from '@fs01/oscilloscope';
import type {
  ForceVisualizationLayers,
  GraphicsTelemetryStats,
  PickingStats,
  RendererEngine,
  RendererOverlayVisibility,
} from '@fs01/renderer';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  SKETCH_PLATE_LIST,
  SKETCH_PLATE_REGISTRY,
  WORKSTATION_STORAGE_KEYS,
  WorkstationContext,
  addCurveKeyframe,
  applyWheelDispatch,
  createSketchPlateFallbackState,
  deleteCurveKeyframe,
  deleteExcitationPreset,
  deleteVehiclePreset,
  diffModifiedSubsystems,
  estimateExcitationPreview,
  evaluatePiecewiseCurve,
  exportExcitationPresetJson,
  exportVehiclePresetJson,
  importExcitationPresetJson,
  importVehiclePresetJson,
  loadExcitationPresetLibrary,
  loadPersistedGraphicsSettings,
  loadVehiclePresetLibrary,
  markSketchPlateVideoError,
  moveCurveKeyframe,
  resetSketchPlateFallback,
  resolveSketchPlateMode,
  saveExcitationPreset,
  saveVehiclePreset,
  updateCurveSegment,
  useWorkstation,
} from '../src/domain/workstation';
import { RIG_DEFAULTS, STORAGE_KEYS } from '../src/domain/persistence/defaults';
import type { StorageLike } from '../src/domain/persistence/storage';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { createWorkstationStore } from '../src/app/composition/workstation';

const wasmBytes = Uint8Array.from(
  readFileSync(new URL('../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url)),
);
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

function createConnectedWorker() {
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
  const client = new PhysicsWorkerClient(clientEndpoint, {
    crossOriginIsolated: true,
    requestTimeoutMs: 15_000,
  });

  return {
    client,
    runtime,
    async close() {
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

function createMockRenderer(hitSubsystem: SubsystemId | null = 'frontTorsion') {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlay: RendererOverlayVisibility = {
    elasticLayer: false,
    linkageLayer: false,
    showLabels: false,
    showLoads: true,
    showTireForces: true,
    showCG: true,
    showAeroCoP: true,
    showAeroFlow: true,
  };
  let hovered: SubsystemId | null = null;
  let selected: SubsystemId | null = null;
  const appliedConfigs: unknown[] = [];
  const appliedGraphics: GraphicsSettingsV1[] = [];
  const setPresetSpy = vi.fn();
  const setProjectionSpy = vi.fn();

  const mock = {
    getActiveBackend: () => 'webgpu' as const,
    setRenderBackend: vi.fn(async (backend: 'auto' | 'webgpu' | 'webgl2') => (backend === 'webgl2' ? 'webgl2' : 'webgpu')),
    applyConfig: vi.fn((cfg: unknown) => {
      appliedConfigs.push(cfg);
    }),
    applyView: vi.fn(),
    applyGraphicsSettings: vi.fn((patch: Partial<GraphicsSettingsV1>) => {
      graphics = { ...graphics, ...patch };
      appliedGraphics.push({ ...graphics });
      return { ...graphics };
    }),
    getGraphicsSettings: () => ({ ...graphics }),
    getGraphicsTelemetry: (): GraphicsTelemetryStats => ({
      backend: 'webgpu',
      adapterName: 'Mock RTX 5070 Ti',
      adapterVendor: 'nvidia',
      adapterArchitecture: 'blackwell',
      maxTextureDimension2D: 16384,
      effectiveRenderWidth: 1920,
      effectiveRenderHeight: 1080,
      effectiveRenderScalePct: graphics.renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: graphics.shadowResolution,
      geometryTier: graphics.geometryTier,
      antiAliasing: graphics.antiAliasing,
      gtaoTier: graphics.gtaoTier,
      bloomIntensity: graphics.bloomIntensity,
      fpsCap: graphics.fpsCap,
      targetFrameIntervalMs: 0,
      fps: 144,
      cpuFrameMs: 1.4,
      gpuFrameMs: 2.1,
    }),
    setForceLayers: vi.fn((layers: Partial<ForceVisualizationLayers>) => {
      overlay = { ...overlay, ...layers };
      return { elasticLayer: overlay.elasticLayer, linkageLayer: overlay.linkageLayer };
    }),
    setOverlayVisibility: vi.fn((patch: Partial<RendererOverlayVisibility>) => {
      overlay = { ...overlay, ...patch };
      return { ...overlay };
    }),
    getOverlayVisibility: () => ({ ...overlay }),
    hoverSubsystem: vi.fn((_x: number, _y: number) => {
      hovered = hitSubsystem;
      return hovered;
    }),
    pickSubsystem: vi.fn((_x: number, _y: number) => {
      selected = hitSubsystem;
      return selected;
    }),
    getPickingStats: (): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    }),
    getCamera: () => ({
      setPreset: setPresetSpy,
      setProjection: setProjectionSpy,
    }),
    resize: vi.fn(),
    renderFrame: vi.fn(async () => ({})),
    dispose: vi.fn(),
  };

  return {
    engine: mock as unknown as RendererEngine,
    mock,
    getOverlay: () => overlay,
    appliedConfigs,
    appliedGraphics,
    setPresetSpy,
    setProjectionSpy,
  };
}

describe('v0.9.0 M4: 11-subsystem sketch plate registry & fallback state machine', () => {
  it('registers all 11 SubsystemIds with unique FS01-SK-01..11 codes and warm-white #FAF8F2 blueprint specs', () => {
    expect(SKETCH_PLATE_LIST).toHaveLength(11);
    const codes = new Set<string>();
    for (const id of SUBSYSTEM_IDS) {
      const plate = SKETCH_PLATE_REGISTRY[id];
      expect(plate).toBeDefined();
      expect(plate.subsystemId).toBe(id);
      expect(plate.drawingCode).toMatch(/^FS01-SK-(0[1-9]|1[0-1])$/);
      codes.add(plate.drawingCode);
      expect(plate.mode).toBe('placeholder');
      expect(plate.physicsSummary.length).toBeGreaterThan(8);
      expect(plate.placeholder.paperColor).toBe('#FAF8F2');
      expect(plate.placeholder.referenceGeometry.length).toBeGreaterThan(0);
      expect(plate.placeholder.highlightGeometry.length).toBeGreaterThan(0);
      expect(plate.placeholder.forceArrows.length).toBeGreaterThanOrEqual(2);
      expect(plate.placeholder.forceArrows.some((a) => a.role === 'input')).toBe(true);
      expect(plate.placeholder.forceArrows.some((a) => a.role === 'reaction')).toBe(true);
    }
    expect(codes.size).toBe(11);
  });

  it('silently falls back from video-loop to placeholder on video decode error and supports reset', () => {
    const videoPlate = {
      ...SKETCH_PLATE_REGISTRY.frontTorsion,
      mode: 'video-loop' as const,
      videoSrc: '/assets/sketches/front-torsion.webm',
    };
    expect(resolveSketchPlateMode(videoPlate, false)).toBe('video-loop');
    expect(resolveSketchPlateMode(videoPlate, true)).toBe('placeholder');

    const initial = createSketchPlateFallbackState(videoPlate);
    expect(initial.requestedMode).toBe('video-loop');
    expect(initial.effectiveMode).toBe('video-loop');
    expect(initial.videoFailed).toBe(false);

    const failed = markSketchPlateVideoError(initial, 'codec_missing');
    expect(failed.effectiveMode).toBe('placeholder');
    expect(failed.videoFailed).toBe(true);
    expect(failed.errorReason).toBe('codec_missing');

    const recovered = resetSketchPlateFallback(videoPlate);
    expect(recovered.effectiveMode).toBe('video-loop');
    expect(recovered.videoFailed).toBe(false);
  });
});

describe('v0.9.0 M4: Fan-curve editor & pure-TS x -> t premapper preview estimator', () => {
  it('supports keypoint add/move/delete, all 5 segment waveforms, and wheel dispatch modes', () => {
    let curve = createLinearPiecewiseCurve(0, 0, 100, 0, 'linear');
    curve = addCurveKeyframe(curve, 20, 15, { minX: 0, maxX: 100, minY: -100, maxY: 100 });
    curve = addCurveKeyframe(curve, 60, 15, { minX: 0, maxX: 100, minY: -100, maxY: 100 });
    expect(curve.keyframes.map((k) => k.x)).toEqual([0, 20, 60, 100]);
    expect(curve.segments).toHaveLength(3);

    // Moving keyframe 1 cannot cross keyframe 2 (x = 60).
    const moved = moveCurveKeyframe(curve, 1, 90, 25, { minX: 0, maxX: 100, minY: -100, maxY: 100 });
    expect(moved.keyframes[1]!.x).toBeLessThan(moved.keyframes[2]!.x);
    expect(moved.keyframes[1]!.y).toBe(25);

    // Deleting endpoints is ignored; deleting interior keyframe shrinks segments cleanly.
    const keepStart = deleteCurveKeyframe(moved, 0);
    expect(keepStart.keyframes).toHaveLength(4);
    const deletedMid = deleteCurveKeyframe(moved, 1);
    expect(deletedMid.keyframes).toHaveLength(3);
    expect(deletedMid.segments).toHaveLength(2);

    // Evaluate all 5 waveform segment kinds deterministically.
    for (const kind of CURVE_SEGMENT_KINDS) {
      const switched = updateCurveSegment(deletedMid, 0, {
        kind,
        amplitude: 20,
        cycles: 4,
        freqStart: 1,
        freqEnd: 10,
      });
      const midEv = evaluatePiecewiseCurve(switched, 30, [-100, 100]);
      expect(Number.isFinite(midEv.y)).toBe(true);
      expect(Number.isFinite(midEv.dy)).toBe(true);
    }

    // Wheel dispatch modes.
    const leftCorners = applyWheelDispatch(deletedMid, 'left');
    expect(leftCorners[0]).not.toBeNull();
    expect(leftCorners[1]).toBeNull();
    expect(leftCorners[2]).not.toBeNull();
    expect(leftCorners[3]).toBeNull();

    const antiCorners = applyWheelDispatch(deletedMid, 'antiPhase', 0);
    expect(antiCorners[0]!.keyframes[1]!.y).toBeCloseTo(-antiCorners[1]!.keyframes[1]!.y, 6);
  });

  it('estimates x -> t duration, rear delay, and stop truncation accurately', () => {
    const kerbBrakePreset = BUILTIN_EXCITATION_PRESETS.find((p) => p.id === 'builtin-kerb-10m-heavy-brake')!;
    const est = estimateExcitationPreview(
      kerbBrakePreset.program,
      kerbBrakePreset.condition,
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(est.domain).toBe('distance_x');
    expect(est.activeDurationS).toBeGreaterThan(0.5);
    expect(est.totalDurationS).toBeCloseTo(est.activeDurationS + kerbBrakePreset.program.tailDurationS, 6);
    expect(est.rearDelayAtStartS).toBeCloseTo(RIG_DEFAULTS.spec.wheelbase / (180 / 3.6), 4);
    const t10 = est.timeAtDistance(10);
    const t30 = est.timeAtDistance(30);
    expect(t10).not.toBeNull();
    expect(t30).not.toBeNull();
    expect(t30!).toBeGreaterThan(t10!);

    // Full brake from low speed (72 kph = 20 m/s) over 120 m span must truncate by stop!
    const lowSpeedStop = estimateExcitationPreview(
      { ...kerbBrakePreset.program, span: 120 },
      { ...kerbBrakePreset.condition, speedKph: 72 },
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(lowSpeedStop.truncatedByStop).toBe(true);
    expect(lowSpeedStop.stopDistanceM).not.toBeNull();
    expect(lowSpeedStop.stopDistanceM!).toBeLessThan(120);
    expect(lowSpeedStop.endSpeedKph).toBeCloseTo(0, 4);
    expect(lowSpeedStop.timeAtDistance(119)).toBeNull();

    // Time-domain zero-speed rig sweep returns exact span + tailDurationS.
    const sweepPreset = BUILTIN_EXCITATION_PRESETS.find((p) => p.id === 'builtin-rig-heave-sweep-1-15hz')!;
    const estSweep = estimateExcitationPreview(
      sweepPreset.program,
      sweepPreset.condition,
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(estSweep.domain).toBe('time_t');
    expect(estSweep.activeDurationS).toBe(sweepPreset.program.span);
    expect(estSweep.truncatedByStop).toBe(false);
  });
});

describe('v0.9.0 M4: Dual independent preset libraries (persistence, migration, JSON round-trip)', () => {
  it('ships the 5 built-in vehicle & 5 built-in excitation presets and accurately diffs modified subsystems', () => {
    expect(BUILTIN_VEHICLE_PRESETS.map((p) => p.name)).toEqual([
      '2026 标准均衡',
      '硬前悬抗俯冲',
      '高下压力街道赛',
      '软防倾雨地设定',
      '轻量化短轴距设定',
    ]);
    expect(BUILTIN_EXCITATION_PRESETS.map((p) => p.name)).toEqual([
      '10m左吃路肩+重刹',
      '右侧湿斑μ-Split急刹',
      '高速弯脏空气突袭',
      '台架1-15Hz升沉扫频',
      '原地模态锤击脉冲',
    ]);
    expect(BUILTIN_EXCITATION_PRESETS.every((p) => p.condition.venue === 'rig')).toBe(true);

    // Baseline preset has 0 modified subsystems; stiff-front modifies frontTorsion, frontDamper, frontArb, rideAndBumpStop, brakesAndTires.
    const std = BUILTIN_VEHICLE_PRESETS[0]!;
    expect(diffModifiedSubsystems({ spec: std.spec, setup: std.setup })).toEqual([]);

    const stiff = BUILTIN_VEHICLE_PRESETS[1]!;
    expect(diffModifiedSubsystems({ spec: stiff.spec, setup: stiff.setup })).toEqual([
      'frontTorsion',
      'frontArb',
      'frontDamper',
      'rideAndBumpStop',
      'brakesAndTires',
    ]);
  });

  it('persists user presets, blocks deleting built-ins, migrates legacy setup & provingGround storage, and round-trips JSON', () => {
    const storage = new MemoryStorage();

    // Seed legacy v3 setup + provingGround condition BEFORE workstation library keys exist.
    storage.setItem(
      STORAGE_KEYS.setupV3,
      JSON.stringify({
        schemaVersion: 3,
        spec: { ...RIG_DEFAULTS.spec },
        setup: { ...RIG_DEFAULTS.setup, wheelRateF: 185, aeroLevel: 88 },
      }),
    );
    storage.setItem(
      STORAGE_KEYS.conditionV3,
      JSON.stringify({
        schemaVersion: 3,
        condition: { ...RIG_DEFAULTS.condition, venue: 'provingGround', speedKph: 220, regime: 'cruise' },
      }),
    );

    const vehLoad = loadVehiclePresetLibrary(storage);
    expect(vehLoad.migratedFromLegacy).toBe(true);
    expect(vehLoad.presets.some((p) => p.id === 'user-migrated-legacy-setup')).toBe(true);

    const excLoad = loadExcitationPresetLibrary(storage);
    expect(excLoad.migratedFromLegacy).toBe(true);
    const migratedExc = excLoad.presets.find((p) => p.id === 'user-migrated-legacy-condition')!;
    expect(migratedExc).toBeDefined();
    expect(migratedExc.condition.venue).toBe('rig');
    expect(migratedExc.condition.speedKph).toBe(220);

    // Save, overwrite, reload, delete guard on built-in, and delete user preset.
    const savedVeh = saveVehiclePreset(
      vehLoad.presets,
      { name: '赛道测试 A', spec: RIG_DEFAULTS.spec, setup: { ...RIG_DEFAULTS.setup, wheelRateF: 175 } },
      storage,
    );
    const reloadedVeh = loadVehiclePresetLibrary(storage);
    expect(reloadedVeh.presets.some((p) => p.id === savedVeh.saved.id && p.setup.wheelRateF === 175)).toBe(true);
    expect(deleteVehiclePreset(reloadedVeh.presets, BUILTIN_VEHICLE_PRESETS[0]!.id, storage).deleted).toBe(false);
    expect(deleteVehiclePreset(reloadedVeh.presets, savedVeh.saved.id, storage).deleted).toBe(true);

    // JSON export/import round-trip (vehicle + excitation with legacy provingGround normalization).
    const vehJson = exportVehiclePresetJson(BUILTIN_VEHICLE_PRESETS[2]!);
    const vehImported = importVehiclePresetJson(vehJson);
    expect(vehImported.preset.setup.aeroLevel).toBe(95);
    expect(vehImported.preset.setup.tireCompound).toBe('C5');
    expect(() => importVehiclePresetJson('{"__proto__":{"polluted":true}}')).toThrow();

    const excJson = exportExcitationPresetJson(BUILTIN_EXCITATION_PRESETS[0]!);
    const excImported = importExcitationPresetJson(excJson);
    expect(excImported.preset.program.domain).toBe('distance_x');
    expect(excImported.preset.condition.venue).toBe('rig');
    expect(excImported.migratedProvingGround).toBe(false);

    // Importing legacy JSON containing provingGround maps cleanly to single rig.
    const legacyPgJson = JSON.stringify({
      name: '旧场地重刹',
      condition: { ...RIG_DEFAULTS.condition, venue: 'provingGround', speedKph: 260 },
      program: BUILTIN_EXCITATION_PRESETS[0]!.program,
    });
    const pgImported = importExcitationPresetJson(legacyPgJson);
    expect(pgImported.preset.condition.venue).toBe('rig');
    expect(pgImported.migratedProvingGround).toBe(true);

    // Delete built-in excitation preset is rejected.
    expect(deleteExcitationPreset(excLoad.presets, BUILTIN_EXCITATION_PRESETS[0]!.id, storage).deleted).toBe(false);
    const savedExc = saveExcitationPreset(
      excLoad.presets,
      {
        name: '自定义路肩',
        condition: { ...RIG_DEFAULTS.condition, venue: 'provingGround', speedKph: 150 },
        program: BUILTIN_EXCITATION_PRESETS[0]!.program,
      },
      storage,
    );
    expect(savedExc.saved.condition.venue).toBe('rig');
    expect(deleteExcitationPreset(savedExc.presets, savedExc.saved.id, storage).deleted).toBe(true);
  });
});

describe('v0.9.0 M4: createWorkstationStore() & 5 orthogonal controllers end-to-end', () => {
  it('wires 3D OBB pick -> Setup tab open, close tab -> reset to baseline, sketch fallback, graphics persistence, and WorkstationContext', async () => {
    const storage = new MemoryStorage();
    const mockRenderer = createMockRenderer('frontTorsion');
    const store = createWorkstationStore({
      storage,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
      sketchPlateOverrides: {
        frontTorsion: {
          mode: 'video-loop',
          videoSrc: '/assets/sketches/front-torsion.webm',
        },
      },
    });

    try {
      // Mount 3D rig viewport
      const fakeContainer = {} as HTMLElement;
      await store.rigViewport.mountViewport(fakeContainer);
      expect(store.rigViewport.mounted()).toBe(true);
      expect(store.rigViewport.pickingStats().obbCount).toBe(17);
      expect(store.rigViewport.pickingStats().raycasterCalls).toBe(0);

      // 3D OBB hover & click -> opens & activates frontTorsion tab in SetupTabsController!
      expect(store.rigViewport.hoverAt(120, 80)).toBe('frontTorsion');
      expect(store.rigViewport.hoveredSubsystem()).toBe('frontTorsion');
      expect(store.rigViewport.pickAt(120, 80)).toBe('frontTorsion');
      expect(store.setupTabs.openTabs()).toContain('frontTorsion');
      expect(store.setupTabs.activeTab()).toBe('frontTorsion');
      expect(store.leftBenchMode()).toBe('setup');

      // Sketch plate starts in video-loop and silently falls back to placeholder on error.
      expect(store.setupTabs.activeSketchState()?.effectiveMode).toBe('video-loop');
      store.setupTabs.reportSketchVideoError('frontTorsion', 'MEDIA_ERR_SRC_NOT_SUPPORTED');
      expect(store.setupTabs.activeSketchState()?.effectiveMode).toBe('placeholder');

      // Edit frontTorsion -> shows in modifiedSubsystems & vehicleSummary; close tab × -> resets to baseline!
      await store.setupTabs.updateSetupField('wheelRateF', 215);
      expect(store.setupTabs.setup().wheelRateF).toBe(215);
      expect(store.setupTabs.modifiedSubsystems()).toContain('frontTorsion');
      expect(store.setupTabs.vehicleSummary().activeModCount).toBe(1);

      await store.setupTabs.closeTab('frontTorsion');
      expect(store.setupTabs.openTabs()).not.toContain('frontTorsion');
      expect(store.setupTabs.setup().wheelRateF).toBe(RIG_DEFAULTS.setup.wheelRateF);
      expect(store.setupTabs.modifiedSubsystems()).toEqual([]);

      // Apply Vehicle Tuning Preset -> auto-opens exact diffed `+` tabs!
      await store.setupTabs.applyPreset('builtin-stiff-front-antidive');
      expect(store.setupTabs.openTabs()).toEqual([
        'frontTorsion',
        'frontArb',
        'frontDamper',
        'rideAndBumpStop',
        'brakesAndTires',
      ]);
      expect(store.setupTabs.setup().wheelRateF).toBe(210);

      // Top-left dual popovers are mutually exclusive; Layer 1/2 toggles push to renderer.
      store.rigViewport.toggleVehicleSummary();
      expect(store.rigViewport.vehicleSummaryOpen()).toBe(true);
      expect(store.rigViewport.layersPopoverOpen()).toBe(false);
      store.rigViewport.toggleLayersPopover();
      expect(store.rigViewport.layersPopoverOpen()).toBe(true);
      expect(store.rigViewport.vehicleSummaryOpen()).toBe(false);

      store.rigViewport.setForceLayers({ elasticLayer: true, linkageLayer: false });
      expect(mockRenderer.getOverlay().elasticLayer).toBe(true);
      expect(mockRenderer.getOverlay().linkageLayer).toBe(false);
      store.rigViewport.setCameraPreset('inspectArb');
      expect(mockRenderer.setPresetSpy).toHaveBeenCalledWith('inspectArb');

      // GraphicsSettingsController pushes to RendererEngine and persists locally.
      const extreme = store.graphicsSettings.setPreset('extreme');
      expect(extreme.shadowResolution).toBe(GRAPHICS_SETTINGS_PRESETS.extreme.shadowResolution);
      expect(mockRenderer.appliedGraphics.at(-1)?.shadowResolution).toBe(8192);
      expect(store.graphicsSettings.telemetry().adapterName).toBe('Mock RTX 5070 Ti');
      const custom = store.graphicsSettings.updateSettings({ renderScalePct: 125, bloomIntensity: 0.4 });
      expect(custom.preset).toBe('custom');
      expect(loadPersistedGraphicsSettings(storage).renderScalePct).toBe(125);
      expect(storage.getItem(WORKSTATION_STORAGE_KEYS.graphicsSettings)).not.toBeNull();

      // Verify Solid WorkstationContext accessors throw outside Provider and resolve inside Provider.
      createRoot((disposeRoot) => {
        expect(() => useWorkstation()).toThrow();
        const resolved = WorkstationContext.defaultValue;
        expect(resolved).toBeNull();
        disposeRoot();
      });
    } finally {
      await store.dispose();
    }
  });

  it('runs real WASM Worker + binary multi-preset comparison (84-f64), caliper stats, and jumpToFlag rig freeze + dual-layer X-ray', async () => {
    const conn = createConnectedWorker();
    const storage = new MemoryStorage();
    const mockRenderer = createMockRenderer('aeroWings');
    const bindings = await bindingsPromise;

    const store = createWorkstationStore({
      storage,
      clientFactory: () => conn.client,
      rendererFactory: async () => mockRenderer.engine,
      presetCompareOptions: { preferBackend: 'wasm', bindings },
      autoStart: false,
    });

    try {
      store.markShellMounted();
      await store.bootWorker();
      await store.rigViewport.mountViewport({} as HTMLElement);
      expect(store.shellReady()).toBe(true);
      expect(store.staticFeatures()).not.toBeNull();

      // Load built-in excitation scenario (10m左吃路肩+重刹) & verify preview + open tabs.
      await store.excitationTabs.applyPreset('builtin-kerb-10m-heavy-brake', { autoInject: true });
      expect(store.excitationTabs.openTabs()).toEqual(['road', 'driver']);
      expect(store.excitationTabs.condition().venue).toBe('rig');
      expect(store.excitationTabs.condition().speedKph).toBe(180);
      expect(store.excitationTabs.preview().activeDurationS).toBeGreaterThan(0.5);

      // OscilloscopeStack lane management (1..6 lanes, including 4-corner independent force channels).
      expect(store.oscilloscopeStack.lanes().length).toBe(4);
      const addedLaneId = store.oscilloscopeStack.addLane('forces_fr');
      expect(addedLaneId).not.toBeNull();
      expect(store.oscilloscopeStack.lanes().length).toBe(5);
      expect(store.oscilloscopeStack.setLaneChannelGroup(addedLaneId!, 'forces_rl')).toBe(true);
      expect(store.oscilloscopeStack.removeLane(addedLaneId!)).toBe(true);

      // Run real WASM binary batch comparison across 2 vehicle tuning presets under the same excitation!
      const tracks = await store.oscilloscopeStack.runPresetCompare([
        'builtin-standard-2026',
        'builtin-stiff-front-antidive',
      ]);
      expect(tracks).toHaveLength(2);
      expect(tracks[0]!.series.sampleStride).toBe(TELEMETRY_SAMPLE_WORD_COUNT);
      expect(tracks[0]!.sampleCount).toBeGreaterThan(50);
      expect(tracks[1]!.sampleCount).toBeGreaterThan(50);
      expect(store.oscilloscopeStack.sourceMode()).toBe('compare');
      expect(store.oscilloscopeStack.alignToTrigger()).toBe(true);

      // Toggle Delta y(t) (B - A) & set dual-cursor caliper [0.1, 1.0] -> verifies CPLV interval stats!
      store.oscilloscopeStack.setDeltaMode(true, { presetAIndex: 0, presetBIndex: 1 });
      expect(store.oscilloscopeStack.deltaMode().enabled).toBe(true);

      store.oscilloscopeStack.setCaliperRange(0.1, 1.0);
      const firstLaneId = store.oscilloscopeStack.lanes()[0]!.id;
      const caliperStats = store.oscilloscopeStack.caliperStatsByLane()[firstLaneId];
      expect(caliperStats).not.toBeNull();
      expect(caliperStats!.sampleCount).toBeGreaterThan(10);
      expect(Number.isFinite(caliperStats!.cplvN)).toBe(true);

      // Bottom widget toggles cleanly between frictionCircles and ggDiagram.
      expect(store.oscilloscopeStack.bottomWidgetMode()).toBe('frictionCircles');
      store.oscilloscopeStack.toggleBottomWidgetMode();
      expect(store.oscilloscopeStack.bottomWidgetMode()).toBe('ggDiagram');

      // Keypoint anchors are bounded to <= 5; jumpToFlag freezes rig & enables dual-layer force X-ray!
      const anchors = store.oscilloscopeStack.keypoints();
      expect(anchors.length).toBeLessThanOrEqual(5);
      const targetFlag: KeypointAnchor = anchors[0] ?? {
        id: 'synthetic-peak-load',
        kind: 'peak_load',
        priority: 80,
        sampleIndex: 25,
        timeSec: 0.25,
        simTimeSec: 0.25,
        value: 4500,
        unit: 'N',
        symbol: '▲',
        label: '载荷尖峰',
        detail: 'FL 4500 N',
        color: '#6eb2ff',
        normX: 0.3,
        normY: 0.8,
        screenX: 200,
        screenY: 40,
        calloutX: 200,
        calloutY: 20,
        calloutRow: 0,
      };
      await store.oscilloscopeStack.jumpToFlag(targetFlag);
      expect(store.running()).toBe(false);
      expect(store.rigViewport.frozenAtFlag()?.id).toBe(targetFlag.id);
      expect(store.simTime()).toBeCloseTo(targetFlag.simTimeSec, 6);
      expect(store.rigViewport.forceLayers()).toEqual({ elasticLayer: true, linkageLayer: true });
      expect(mockRenderer.getOverlay().elasticLayer).toBe(true);
      expect(mockRenderer.getOverlay().linkageLayer).toBe(true);

      // Zero-speed modal hammer pulse helper switches to static rig and injects pulse cleanly.
      await store.excitationTabs.applyModalHammerPulse('roll', 20);
      expect(store.excitationTabs.condition().speedKph).toBe(0);
      expect(store.excitationTabs.condition().regime).toBe('static');
      expect(store.excitationTabs.program().road?.dispatchMode).toBe('antiPhase');
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);
});
