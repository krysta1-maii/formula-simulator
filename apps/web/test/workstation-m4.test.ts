import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { createRoot } from 'solid-js';
import { describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_WORD_COUNT,
  CURVE_SEGMENT_KINDS,
  DEFAULT_GRAPHICS_SETTINGS,
  EXCITATION_PROGRAM_LIMITS,
  FRAME_EXTENSION_WORD_COUNT,
  GRAPHICS_SETTINGS_PRESETS,
  PhysicsWorkerClient,
  ProtocolException,
  SUBSYSTEM_IDS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_WORD_COUNT,
  createLinearPiecewiseCurve,
  encodeTelemetrySampleFlags,
  validateExcitationProgram,
  type GraphicsSettingsV1,
  type SubsystemId,
  type WorkerEndpoint,
} from '@fs01/protocol';
import type { KeypointAnchor } from '@fs01/oscilloscope';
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
  resetSubsystemToBaseline,
  resolveSketchPlateMode,
  saveExcitationPreset,
  saveVehiclePreset,
  updateCurveSegment,
  useWorkstation,
} from '../src/domain/workstation';
import { RIG_DEFAULTS, STORAGE_KEYS } from '../src/domain/persistence/defaults';
import type { StorageLike } from '../src/domain/persistence/storage';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings, type WasmBindings } from '../src/runtime/wasm/adapter';
import {
  PRESET_COMPARE_HEADER_BYTES,
  PRESET_COMPARE_MAGIC,
  PRESET_COMPARE_VERSION,
  decodePresetComparisonBinary,
  runPresetComparison,
  runPresetComparisonWasm,
  type PresetCompareRequest,
  type PresetCompareResult,
  type PresetCompareWorkerLike,
} from '../src/runtime/preset-compare';
import {
  CAMERA_PRESET_DEFAULT_PROJECTION,
  LIVE_DERIVED_REFRESH_INTERVAL_MS,
  computeFpsCapIntervalMs,
  createWorkstationStore,
  shouldRenderRigFrame,
} from '../src/app/composition/workstation';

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
  let hovered: SubsystemId | null = null;
  let selected: SubsystemId | null = null;
  const appliedConfigs: unknown[] = [];
  const appliedGraphics: GraphicsSettingsV1[] = [];
  let camPreset: CameraPresetName = 'threeQuarter';
  let camProjection: CameraProjection = 'perspective';
  const setPresetSpy = vi.fn((preset: CameraPresetName) => {
    camPreset = preset;
    camProjection = CAMERA_PRESETS[preset]?.projection ?? 'perspective';
  });
  const setProjectionSpy = vi.fn((projection: CameraProjection) => {
    camProjection = projection;
  });
  const setDraggingSpy = vi.fn();
  const orbitBySpy = vi.fn();
  const panBySpy = vi.fn();
  const zoomAtSpy = vi.fn();
  const cameraController = {
    get preset() {
      return camPreset;
    },
    get projection() {
      return camProjection;
    },
    setPreset: setPresetSpy,
    setProjection: setProjectionSpy,
    setDragging: setDraggingSpy,
    orbitBy: orbitBySpy,
    panBy: panBySpy,
    zoomAt: zoomAtSpy,
  };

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
    getTargetFrameIntervalMs: vi.fn(() => computeFpsCapIntervalMs(graphics.fpsCap)),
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
      targetFrameIntervalMs: computeFpsCapIntervalMs(graphics.fpsCap),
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
    cameraController,
    getCamera: () => cameraController,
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
    setDraggingSpy,
    orbitBySpy,
    panBySpy,
    zoomAtSpy,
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

  it('resetSubsystemToBaseline emits minimal diff patches and omits chassisPreset to prevent Rust SpecV3 wipes', () => {
    const editedSpec = {
      ...RIG_DEFAULTS.spec,
      chassisPreset: 'custom' as const,
      dryMass: 740,
      aeroRefClA: 4.35,
    };

    // Unmodified chassisAndDrivetrain (even with chassisPreset === 'custom' due to other subsystems) is a no-op.
    const unmodifiedRes = resetSubsystemToBaseline('chassisAndDrivetrain', {
      spec: editedSpec,
      setup: RIG_DEFAULTS.setup,
    });
    expect(unmodifiedRes.specPatch).toEqual({});
    expect(unmodifiedRes.setupPatch).toEqual({});
    expect(unmodifiedRes.spec.dryMass).toBe(740);
    expect(unmodifiedRes.spec.aeroRefClA).toBe(4.35);

    // Modified chassisAndDrivetrain emits ONLY differing numeric fields (no chassisPreset) and preserves other SpecV3 fields.
    const modifiedRes = resetSubsystemToBaseline('chassisAndDrivetrain', {
      spec: { ...editedSpec, wheelbase: 3.55, maxDriveTorque: 4700 },
      setup: RIG_DEFAULTS.setup,
    });
    expect(modifiedRes.specPatch).toEqual({
      wheelbase: RIG_DEFAULTS.spec.wheelbase,
      maxDriveTorque: RIG_DEFAULTS.spec.maxDriveTorque,
    });
    expect('chassisPreset' in modifiedRes.specPatch).toBe(false);
    expect(modifiedRes.setupPatch).toEqual({});
    expect(modifiedRes.spec.dryMass).toBe(740);
    expect(modifiedRes.spec.aeroRefClA).toBe(4.35);
    expect(modifiedRes.spec.chassisPreset).toBe('custom');

    // When only wheelbase was modified, nextSpec re-detects 'modern' while specPatch still omits chassisPreset.
    const chassisOnlyRes = resetSubsystemToBaseline('chassisAndDrivetrain', {
      spec: { ...RIG_DEFAULTS.spec, chassisPreset: 'custom', wheelbase: 3.55 },
      setup: RIG_DEFAULTS.setup,
    });
    expect(chassisOnlyRes.specPatch).toEqual({ wheelbase: RIG_DEFAULTS.spec.wheelbase });
    expect('chassisPreset' in chassisOnlyRes.specPatch).toBe(false);
    expect(chassisOnlyRes.spec.chassisPreset).toBe('modern');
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
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(false);
      expect(mockRenderer.getOverlay().elasticLayer).toBe(true);
      expect(mockRenderer.getOverlay().linkageLayer).toBe(true);
      expect(mockRenderer.getOverlay().opaqueBody).toBe(false);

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

  it('preserves other subsystems SpecV3 edits on chassisAndDrivetrain close, skips configure on unmodified close, and rolls back on failure', async () => {
    const conn = createConnectedWorker();
    const storage = new MemoryStorage();
    const mockRenderer = createMockRenderer('chassisAndDrivetrain');
    const configureSpy = vi.spyOn(conn.client, 'configure');

    const store = createWorkstationStore({
      storage,
      clientFactory: () => conn.client,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      await store.bootWorker();
      await store.rigViewport.mountViewport({} as HTMLElement);

      // 1. Closing unmodified subsystem tabs does NOT call configure and preserves activeVehiclePresetId.
      await store.setupTabs.applyPreset('builtin-stiff-front-antidive');
      expect(store.setupTabs.activePresetId()).toBe('builtin-stiff-front-antidive');
      configureSpy.mockClear();

      store.setupTabs.openTab('aeroWings');
      store.setupTabs.openTab('chassisAndDrivetrain');
      await store.setupTabs.closeTab('chassisAndDrivetrain');
      await store.setupTabs.closeTab('aeroWings');

      expect(configureSpy).not.toHaveBeenCalled();
      expect(store.setupTabs.activePresetId()).toBe('builtin-stiff-front-antidive');
      expect(store.setupTabs.openTabs()).not.toContain('chassisAndDrivetrain');
      expect(store.setupTabs.openTabs()).not.toContain('aeroWings');

      // 2. Edit dryMass (massAndCg) and aeroRefClA (aeroWings), then open & close chassisAndDrivetrain
      //    (both unmodified and modified) against real Rust WASM — dryMass & aeroRefClA must survive!
      await store.setupTabs.resetAllToBaseline();
      await store.setupTabs.updateSpecField('dryMass', 740);
      await store.setupTabs.updateSpecField('aeroRefClA', 4.35);
      expect(store.setupTabs.spec().dryMass).toBe(740);
      expect(store.setupTabs.spec().aeroRefClA).toBe(4.35);
      expect(store.setupTabs.spec().chassisPreset).toBe('custom');

      // 2a. Unmodified chassisAndDrivetrain open + close -> no configure call, SpecV3 edits intact.
      configureSpy.mockClear();
      store.setupTabs.openTab('chassisAndDrivetrain');
      await store.setupTabs.closeTab('chassisAndDrivetrain');
      expect(configureSpy).not.toHaveBeenCalled();
      expect(store.setupTabs.spec().dryMass).toBe(740);
      expect(store.setupTabs.spec().aeroRefClA).toBe(4.35);

      // 2b. Modified chassisAndDrivetrain open + close -> sends minimal specPatch without chassisPreset,
      //     resets only modified chassis fields, and preserves dryMass & aeroRefClA through Rust wire.rs!
      store.setupTabs.openTab('chassisAndDrivetrain');
      await store.setupTabs.updateSpecField('wheelbase', 3.55);
      await store.setupTabs.updateSpecField('maxDriveTorque', 4700);
      expect(store.setupTabs.spec().wheelbase).toBe(3.55);
      expect(store.setupTabs.spec().maxDriveTorque).toBe(4700);
      expect(store.setupTabs.spec().dryMass).toBe(740);
      expect(store.setupTabs.spec().aeroRefClA).toBe(4.35);

      configureSpy.mockClear();
      await store.setupTabs.closeTab('chassisAndDrivetrain');
      expect(configureSpy).toHaveBeenCalledTimes(1);
      const sentPatch = configureSpy.mock.calls[0]?.[0];
      expect(sentPatch?.spec).toEqual({
        wheelbase: RIG_DEFAULTS.spec.wheelbase,
        maxDriveTorque: RIG_DEFAULTS.spec.maxDriveTorque,
      });
      expect(sentPatch?.spec && 'chassisPreset' in sentPatch.spec).toBe(false);
      expect(store.setupTabs.spec().wheelbase).toBe(RIG_DEFAULTS.spec.wheelbase);
      expect(store.setupTabs.spec().maxDriveTorque).toBe(RIG_DEFAULTS.spec.maxDriveTorque);
      expect(store.setupTabs.spec().dryMass).toBe(740);
      expect(store.setupTabs.spec().aeroRefClA).toBe(4.35);
      expect(store.setupTabs.spec().chassisPreset).toBe('custom');

      // 3. Tab state, activePresetId, and setup values roll back cleanly if configure rejects during closeSetupTab.
      await store.setupTabs.applyPreset('builtin-stiff-front-antidive');
      store.setupTabs.activateTab('frontTorsion');
      const tabsBefore = [...store.setupTabs.openTabs()];
      const activeBefore = store.setupTabs.activeTab();
      const presetBefore = store.setupTabs.activePresetId();
      const wheelRateBefore = store.setupTabs.setup().wheelRateF;

      configureSpy.mockRejectedValueOnce(new Error('injected configure failure'));
      await expect(store.setupTabs.closeTab('frontTorsion')).rejects.toThrow('injected configure failure');

      expect(store.setupTabs.openTabs()).toEqual(tabsBefore);
      expect(store.setupTabs.activeTab()).toBe(activeBefore);
      expect(store.setupTabs.activePresetId()).toBe(presetBefore);
      expect(store.setupTabs.setup().wheelRateF).toBe(wheelRateBefore);
    } finally {
      configureSpy.mockRestore();
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('hardens decodePresetComparisonBinary against bad presetCount, metaLen overflow, and invalid sampleCount/wordOffset', () => {
    const buildPayload = (opts: {
      presetCount?: number;
      metaLenOverride?: number;
      totalWords?: number;
      metas?: unknown;
    }): ArrayBuffer => {
      const metaBytes = new TextEncoder().encode(JSON.stringify(opts.metas ?? []));
      const headerAndMeta = PRESET_COMPARE_HEADER_BYTES + metaBytes.byteLength;
      const dataOffset = Math.ceil(headerAndMeta / 8) * 8;
      const totalWords = opts.totalWords ?? 0;
      const buf = new ArrayBuffer(dataOffset + totalWords * 8);
      const view = new DataView(buf);
      view.setUint32(0, PRESET_COMPARE_MAGIC, true);
      view.setUint32(4, PRESET_COMPARE_VERSION, true);
      view.setUint32(8, opts.presetCount ?? 1, true);
      view.setUint32(12, TELEMETRY_SAMPLE_WORD_COUNT, true);
      view.setUint32(16, 100, true);
      view.setUint32(20, 500, true);
      view.setUint32(24, opts.metaLenOverride ?? metaBytes.byteLength, true);
      view.setUint32(28, totalWords, true);
      new Uint8Array(buf, PRESET_COMPARE_HEADER_BYTES, metaBytes.byteLength).set(metaBytes);
      return buf;
    };

    expect(() => decodePresetComparisonBinary(buildPayload({ presetCount: 0, metas: [] }))).toThrow(ProtocolException);
    expect(() => decodePresetComparisonBinary(buildPayload({ presetCount: 5, metas: [] }))).toThrow(ProtocolException);
    expect(() => decodePresetComparisonBinary(buildPayload({ presetCount: 1, metaLenOverride: 0xfffffff0 }))).toThrow(
      ProtocolException,
    );

    for (const badMeta of [
      { id: 'a', label: 'A', sampleCount: -1, wordOffset: 0, durationS: 1, truncatedByStop: false, totalDistanceM: 0, summary: null },
      { id: 'a', label: 'A', sampleCount: null, wordOffset: 0, durationS: 1, truncatedByStop: false, totalDistanceM: 0, summary: null },
      { id: 'a', label: 'A', sampleCount: 1.5, wordOffset: 0, durationS: 1, truncatedByStop: false, totalDistanceM: 0, summary: null },
      { id: 'a', label: 'A', sampleCount: 1, wordOffset: -1, durationS: 1, truncatedByStop: false, totalDistanceM: 0, summary: null },
      { id: 'a', label: 'A', sampleCount: 1, wordOffset: 0.5, durationS: 1, truncatedByStop: false, totalDistanceM: 0, summary: null },
    ]) {
      expect(() =>
        decodePresetComparisonBinary(buildPayload({
          presetCount: 1,
          totalWords: TELEMETRY_SAMPLE_WORD_COUNT * 4,
          metas: [badMeta],
        })),
      ).toThrow(ProtocolException);
    }
  });

  it('routes preset comparison over the Worker Transferable channel and wraps WASM/worker errors into ProtocolException', async () => {
    const bindings = await bindingsPromise;
    const receivedIds: string[] = [];
    const transferredByteLengths: number[] = [];
    let terminateCount = 0;

    const createMockCompareWorker = (mode: 'ok' | 'error' = 'ok'): PresetCompareWorkerLike => {
      const listeners = new Set<(event: MessageEvent<unknown> | ErrorEvent) => void>();
      return {
        postMessage(message: unknown) {
          const msg = message as { __fs01PresetCompareId?: string; requestJson?: string };
          if (!msg || typeof msg.__fs01PresetCompareId !== 'string' || typeof msg.requestJson !== 'string') return;
          const id = msg.__fs01PresetCompareId;
          receivedIds.push(id);
          queueMicrotask(() => {
            if (mode === 'error') {
              for (const fn of listeners) {
                fn({ data: { __fs01PresetCompareId: id, error: 'invalid preset payload', errorCode: 'E_BAD_CONFIG' } } as MessageEvent<unknown>);
              }
              return;
            }
            const raw = bindings.run_preset_comparison(msg.requestJson!);
            const copy = raw.slice().buffer;
            transferredByteLengths.push(copy.byteLength);
            for (const fn of listeners) {
              fn({ data: { __fs01PresetCompareId: id, buffer: copy } } as MessageEvent<unknown>);
            }
          });
        },
        addEventListener(type, listener) {
          if (type === 'message') listeners.add(listener);
        },
        removeEventListener(type, listener) {
          if (type === 'message') listeners.delete(listener);
        },
        terminate() {
          terminateCount += 1;
        },
      };
    };

    const req: PresetCompareRequest = {
      presets: [
        { id: 'std', label: 'Std', config: { spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup } },
        { id: 'stiff', label: 'Stiff', config: { spec: RIG_DEFAULTS.spec, setup: { ...RIG_DEFAULTS.setup, wheelRateF: 210 } } },
      ],
      durationS: 0.4,
      stepHz: 500,
      seed: 1,
    };

    // Direct runPresetComparison via Worker Transferable channel
    const workerRes = await runPresetComparison(req, {
      preferBackend: 'worker',
      workerFactory: () => createMockCompareWorker('ok'),
    });
    expect(receivedIds.length).toBe(1);
    expect(transferredByteLengths[0]).toBeGreaterThan(PRESET_COMPARE_HEADER_BYTES);
    expect(workerRes.items).toHaveLength(2);
    expect(workerRes.stride).toBe(TELEMETRY_SAMPLE_WORD_COUNT);

    // Worker error is wrapped into ProtocolException preserving valid errorCode
    await expect(
      runPresetComparison(req, {
        preferBackend: 'worker',
        workerFactory: () => createMockCompareWorker('error'),
      }),
    ).rejects.toMatchObject({ name: 'ProtocolError', code: 'E_BAD_CONFIG', message: 'invalid preset payload' });

    // Direct WASM fallback wraps thrown errors into ProtocolException
    const failingBindings = {
      run_preset_comparison: () => {
        throw new Error('simulated wasm trap');
      },
    } as unknown as WasmBindings;
    await expect(runPresetComparisonWasm(req, failingBindings)).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_INTERNAL',
      message: 'simulated wasm trap',
    });

    // Workstation store uses managed workerFactory channel and terminates worker on dispose()
    const storage = new MemoryStorage();
    const terminateBefore = terminateCount;
    const store = createWorkstationStore({
      storage,
      presetCompareOptions: { workerFactory: () => createMockCompareWorker('ok') },
      autoStart: false,
    });
    try {
      const tracks = await store.oscilloscopeStack.runPresetCompare([
        'builtin-standard-2026',
        'builtin-stiff-front-antidive',
      ]);
      expect(tracks).toHaveLength(2);
      expect(receivedIds.length).toBeGreaterThanOrEqual(2);
    } finally {
      await store.dispose();
    }
    expect(terminateCount).toBe(terminateBefore + 1);
  }, 30_000);

  it('guards runPresetCompare against out-of-order races, clearPresetCompare, returnToLive, and post-dispose writes', async () => {
    const makeResult = (ids: [string, string], durationS: number): PresetCompareResult => {
      const sampleCount = Math.max(10, Math.round(durationS * 100));
      const words = new Float64Array(sampleCount * TELEMETRY_SAMPLE_WORD_COUNT);
      for (let i = 0; i < sampleCount; i += 1) {
        words[i * TELEMETRY_SAMPLE_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
      }
      return {
        version: 1,
        stride: TELEMETRY_SAMPLE_WORD_COUNT,
        sampleHz: 100,
        stepHz: 500,
        buffer: words.buffer,
        items: ids.map((id) => ({
          id,
          label: id,
          sampleCount,
          durationS,
          truncatedByStop: false,
          totalDistanceM: 0,
          summary: null,
          words,
        })),
      };
    };

    const deferreds: Array<{ resolve: (res: PresetCompareResult) => void }> = [];
    const runner = vi.fn(
      () =>
        new Promise<PresetCompareResult>((resolve) => {
          deferreds.push({ resolve });
        }),
    );

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      presetCompareRunner: runner,
      autoStart: false,
    });

    try {
      // 1. Out-of-order race: slow req1 vs fast req2 -> req2 wins and stale req1 is discarded.
      const p1 = store.oscilloscopeStack.runPresetCompare(['builtin-standard-2026', 'builtin-stiff-front-antidive']);
      const p2 = store.oscilloscopeStack.runPresetCompare(['builtin-standard-2026', 'builtin-high-df-street']);
      expect(store.oscilloscopeStack.compareBusy()).toBe(true);

      deferreds[1]!.resolve(makeResult(['builtin-standard-2026', 'builtin-high-df-street'], 2.4));
      const res2 = await p2;
      expect(res2.map((t) => t.presetId)).toEqual(['builtin-standard-2026', 'builtin-high-df-street']);
      expect(store.oscilloscopeStack.compareBusy()).toBe(false);
      // Verify sharedViewportSignal synced automatically inside refreshLaneDerivedSignals()!
      expect(store.oscilloscopeStack.sharedViewport().viewWindowSec).toBeCloseTo(2.39, 1);

      // Now stale req1 resolves -> must be discarded without overwriting req2's results!
      deferreds[0]!.resolve(makeResult(['builtin-standard-2026', 'builtin-stiff-front-antidive'], 1.2));
      const res1 = await p1;
      expect(res1).toEqual([]);
      expect(store.oscilloscopeStack.compareResults().map((t) => t.presetId)).toEqual([
        'builtin-standard-2026',
        'builtin-high-df-street',
      ]);
      expect(store.oscilloscopeStack.compareBusy()).toBe(false);

      // 2. clearPresetCompare invalidates in-flight req3.
      const p3 = store.oscilloscopeStack.runPresetCompare(['builtin-standard-2026', 'builtin-stiff-front-antidive']);
      expect(store.oscilloscopeStack.compareBusy()).toBe(true);
      store.oscilloscopeStack.clearPresetCompare();
      expect(store.oscilloscopeStack.compareBusy()).toBe(false);
      expect(store.oscilloscopeStack.sourceMode()).toBe('live');

      deferreds[2]!.resolve(makeResult(['builtin-standard-2026', 'builtin-stiff-front-antidive'], 1.5));
      expect(await p3).toEqual([]);
      expect(store.oscilloscopeStack.sourceMode()).toBe('live');
      expect(store.oscilloscopeStack.compareResults()).toEqual([]);

      // 3. returnToLive invalidates in-flight req4.
      const p4 = store.oscilloscopeStack.runPresetCompare(['builtin-standard-2026', 'builtin-stiff-front-antidive']);
      await store.oscilloscopeStack.returnToLive();
      deferreds[3]!.resolve(makeResult(['builtin-standard-2026', 'builtin-stiff-front-antidive'], 1.8));
      expect(await p4).toEqual([]);
      expect(store.oscilloscopeStack.sourceMode()).toBe('live');

      // 4. dispose() invalidates in-flight req5 and prevents post-dispose state writes.
      const p5 = store.oscilloscopeStack.runPresetCompare(['builtin-standard-2026', 'builtin-stiff-front-antidive']);
      await store.dispose();
      deferreds[4]!.resolve(makeResult(['builtin-standard-2026', 'builtin-stiff-front-antidive'], 1.9));
      expect(await p5).toEqual([]);
      expect(store.oscilloscopeStack.compareResults()).toEqual([]);
    } finally {
      await store.dispose();
    }
  });

  it('resizes lane and G-G canvases on mount, responds to ResizeObserver updates, and disconnects on unmount & dispose', async () => {
    const origRO = globalThis.ResizeObserver;
    const origWindow = (globalThis as Record<string, unknown>).window;
    const observers: Array<{
      cb: ResizeObserverCallback;
      observed: Element[];
      disconnected: boolean;
    }> = [];

    class MockResizeObserver {
      readonly record: { cb: ResizeObserverCallback; observed: Element[]; disconnected: boolean };
      constructor(cb: ResizeObserverCallback) {
        this.record = { cb, observed: [], disconnected: false };
        observers.push(this.record);
      }
      observe(el: Element): void {
        this.record.observed.push(el);
      }
      unobserve(): void {}
      disconnect(): void {
        this.record.disconnected = true;
      }
    }

    (globalThis as Record<string, unknown>).ResizeObserver = MockResizeObserver;
    (globalThis as Record<string, unknown>).window = { devicePixelRatio: 2 };

    const makeMockCanvas = (w: number, h: number): HTMLCanvasElement =>
      ({
        width: 0,
        height: 0,
        clientWidth: w,
        clientHeight: h,
        style: {},
        getBoundingClientRect: () => ({ width: w, height: h, top: 0, left: 0, right: w, bottom: h, x: 0, y: 0, toJSON: () => ({}) }),
        getContext: () => null,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as HTMLCanvasElement;

    const store = createWorkstationStore({ storage: new MemoryStorage(), autoStart: false });
    try {
      const laneId = store.oscilloscopeStack.lanes()[0]!.id;
      const laneCanvas = makeMockCanvas(520, 140);
      const unmountLane = store.oscilloscopeStack.mountLaneCanvas(laneId, laneCanvas, { attachInteraction: false });

      expect(laneCanvas.width).toBe(1040);
      expect(laneCanvas.height).toBe(280);
      expect(observers).toHaveLength(1);
      expect(observers[0]!.observed).toContain(laneCanvas);

      // Simulate ResizeObserver resize event -> updates canvas pixels and refreshes lane snapshot viewport.
      observers[0]!.cb(
        [{ target: laneCanvas, contentRect: { width: 680, height: 190 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(laneCanvas.width).toBe(1360);
      expect(laneCanvas.height).toBe(380);
      const laneSnap = store.oscilloscopeStack.laneSnapshots().find((s) => s.id === laneId);
      expect(laneSnap?.viewport?.cssWidth).toBe(680);
      expect(laneSnap?.viewport?.cssHeight).toBe(190);

      // Unmount disconnects observer cleanly.
      unmountLane();
      expect(observers[0]!.disconnected).toBe(true);

      // Mount G-G canvas -> initial resize + ResizeObserver update.
      const ggCanvas = makeMockCanvas(260, 260);
      const unmountGg = store.oscilloscopeStack.mountGgCanvas(ggCanvas);
      expect(ggCanvas.width).toBe(520);
      expect(ggCanvas.height).toBe(520);
      expect(observers).toHaveLength(2);

      observers[1]!.cb(
        [{ target: ggCanvas, contentRect: { width: 320, height: 320 } } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
      expect(ggCanvas.width).toBe(640);
      expect(ggCanvas.height).toBe(640);
      unmountGg();
      expect(observers[1]!.disconnected).toBe(true);

      // Re-mount both and verify dispose() disconnects all active ResizeObservers.
      store.oscilloscopeStack.mountLaneCanvas(laneId, makeMockCanvas(400, 120), { attachInteraction: false });
      store.oscilloscopeStack.mountGgCanvas(makeMockCanvas(200, 200));
      expect(observers).toHaveLength(4);
      expect(observers[2]!.disconnected).toBe(false);
      expect(observers[3]!.disconnected).toBe(false);

      await store.dispose();
      expect(observers[2]!.disconnected).toBe(true);
      expect(observers[3]!.disconnected).toBe(true);
    } finally {
      await store.dispose();
      (globalThis as Record<string, unknown>).ResizeObserver = origRO;
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = origWindow;
      }
    }
  });

  it('proportionally rescales keyframes on setDomain/setSpan, memoizes derived reads, and keeps sanitizePiecewiseCurve within maxSpan', async () => {
    const store = createWorkstationStore({ storage: new MemoryStorage(), autoStart: false });
    try {
      // Memoization: repeated reads return exact same references until inputs change.
      const previewA = store.excitationTabs.preview();
      const previewB = store.excitationTabs.preview();
      expect(previewB).toBe(previewA);

      const modsA = store.setupTabs.modifiedSubsystems();
      const modsB = store.setupTabs.modifiedSubsystems();
      expect(modsB).toBe(modsA);

      const summaryA = store.setupTabs.vehicleSummary();
      const summaryB = store.setupTabs.vehicleSummary();
      expect(summaryB).toBe(summaryA);

      // Set up distance_x program with span=100 and active road + driver curves.
      store.excitationTabs.setDomain('distance_x');
      store.excitationTabs.openDimension('road');
      store.excitationTabs.openDimension('driver');
      expect(store.excitationTabs.program().span).toBe(100);
      const roadBefore = store.excitationTabs.program().road!.corners[0]!;
      expect(roadBefore.keyframes.map((k) => k.x)).toEqual([0, 20, 40, 100]);

      // Switch distance_x (100m) -> time_t (4s): keyframes proportionally rescale to [0, 0.8, 1.6, 4].
      store.excitationTabs.setDomain('time_t');
      expect(store.excitationTabs.program().span).toBe(4);
      const roadAfterDomain = store.excitationTabs.program().road!.corners[0]!;
      expect(roadAfterDomain.keyframes.map((k) => k.x)).toEqual([0, 0.8, 1.6, 4]);
      const previewAfterDomain = store.excitationTabs.preview();
      expect(previewAfterDomain).not.toBe(previewA);

      // Shrink span aggressively -> keyframes stay strictly monotonic in [0, 0.5].
      store.excitationTabs.setSpan(0.5);
      const roadShrunk = store.excitationTabs.program().road!.corners[0]!;
      expect(roadShrunk.keyframes[0]!.x).toBe(0);
      expect(roadShrunk.keyframes.at(-1)!.x).toBe(0.5);
      for (let i = 1; i < roadShrunk.keyframes.length; i += 1) {
        expect(roadShrunk.keyframes[i]!.x).toBeGreaterThan(roadShrunk.keyframes[i - 1]!.x);
      }

      // Updating a setup field invalidates modifiedSubsystems & vehicleSummary caches.
      await store.setupTabs.updateSetupField('wheelRateF', 205);
      expect(store.setupTabs.modifiedSubsystems()).not.toBe(modsA);
      expect(store.setupTabs.vehicleSummary()).not.toBe(summaryA);
    } finally {
      await store.dispose();
    }

    // P2-27: sanitizePiecewiseCurve nudges colliding keyframes backward from maxSpan (never > maxSpan).
    const maxSpan = EXCITATION_PROGRAM_LIMITS.maxSpan;
    const collidingJson = JSON.stringify({
      name: 'MaxSpan Collision Test',
      condition: { ...RIG_DEFAULTS.condition, venue: 'rig', speedKph: 120 },
      program: {
        version: 1,
        domain: 'distance_x',
        startTime: null,
        span: maxSpan,
        tailDurationS: 0.5,
        road: {
          dispatchMode: 'all',
          corners: [
            {
              keyframes: [
                { x: 0, y: 0 },
                { x: maxSpan, y: 10 },
                { x: maxSpan + 500, y: 20 },
                { x: maxSpan, y: 0 },
              ],
              segments: [{ kind: 'linear' }, { kind: 'linear' }, { kind: 'linear' }],
              clampOutside: true,
            },
            null,
            null,
            null,
          ],
        },
        grip: null,
        aero: null,
        driver: null,
      },
    });
    const imported = importExcitationPresetJson(collidingJson);
    const sanitizedCurve = imported.preset.program.road!.corners[0]!;
    expect(sanitizedCurve.keyframes).toHaveLength(4);
    expect(sanitizedCurve.keyframes.at(-1)!.x).toBeLessThanOrEqual(maxSpan);
    for (let i = 1; i < sanitizedCurve.keyframes.length; i += 1) {
      expect(sanitizedCurve.keyframes[i]!.x).toBeGreaterThan(sanitizedCurve.keyframes[i - 1]!.x);
    }
    expect(() => validateExcitationProgram(imported.preset.program)).not.toThrow();
  });

  it('serializes injectProgram/clearProgram via enqueueConfigTask and handles bootWorker failures & post-dispose cleanup', async () => {
    // 1. Serialize injectProgram() and clearProgram() in strict FIFO order.
    const events: string[] = [];
    let resolveConfigure!: () => void;
    const mockClient = {
      isReady: true,
      configure: vi.fn(
        () =>
          new Promise((resolve) => {
            events.push('configure:start');
            resolveConfigure = () => {
              events.push('configure:end');
              resolve({
                config: {
                  spec: RIG_DEFAULTS.spec,
                  setup: RIG_DEFAULTS.setup,
                  condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
                  input: RIG_DEFAULTS.input,
                  view: RIG_DEFAULTS.view,
                },
                revisions: { geometryRevision: 1, setupRevision: 1 },
                physicsConfigHash: 'h1',
                experimentConfigHash: 'e1',
                staticFeatures: null,
                warnings: [],
              });
            };
          }),
      ),
      setInput: vi.fn(async (patch: { program?: unknown }) => {
        events.push(patch.program ? 'setInput:inject' : 'setInput:clear');
        return {
          inputEventSeq: events.length,
          input: { ...RIG_DEFAULTS.input, program: patch.program ?? null },
        };
      }),
      control: vi.fn(async (cmd: string) => {
        events.push(`control:${cmd}`);
        return {};
      }),
      init: vi.fn(async () => ({
        protocolVersion: 5,
        sessionId: 'mock',
        transport: 'transferable',
        config: {
          spec: RIG_DEFAULTS.spec,
          setup: RIG_DEFAULTS.setup,
          condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
          input: RIG_DEFAULTS.input,
          view: RIG_DEFAULTS.view,
        },
        revisions: { geometryRevision: 0, setupRevision: 0 },
        physicsConfigHash: 'h0',
        experimentConfigHash: 'e0',
        staticFeatures: null,
        warnings: [],
      })),
      readLatestFrame: vi.fn(() => null),
      drainTelemetrySamples: vi.fn(() => null),
      dispose: vi.fn(async () => {}),
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => mockClient as unknown as PhysicsWorkerClient,
      autoStart: false,
    });
    try {
      await store.bootWorker();
      store.excitationTabs.openDimension('road');
      const pInject = store.excitationTabs.injectProgram();
      const pClear = store.excitationTabs.clearProgram();

      // Wait a tick for injectProgram to reach configure; clearProgram must NOT run yet.
      await Promise.resolve();
      await Promise.resolve();
      expect(events).toContain('configure:start');
      expect(events).not.toContain('setInput:clear');

      resolveConfigure();
      await Promise.all([pInject, pClear]);
      expect(events.indexOf('setInput:inject')).toBeLessThan(events.indexOf('setInput:clear'));
      expect(store.excitationTabs.isProgramActive()).toBe(false);
    } finally {
      await store.dispose();
    }

    // 2. bootWorker sets bootError and disposes client on init failure.
    const failingDispose = vi.fn(async () => {});
    const failStore = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () =>
        ({
          init: vi.fn(async () => {
            throw new Error('simulated worker init crash');
          }),
          dispose: failingDispose,
        }) as unknown as PhysicsWorkerClient,
      autoStart: false,
    });
    try {
      await expect(failStore.bootWorker()).rejects.toThrow('simulated worker init crash');
      expect(failStore.bootError()).toBe('simulated worker init crash');
      expect(failingDispose).toHaveBeenCalledTimes(1);
    } finally {
      await failStore.dispose();
    }

    // 3. bootWorker cleans up cleanly if store is disposed while init() is awaiting.
    let resolveDelayedInit!: (val: unknown) => void;
    const delayedDispose = vi.fn(async () => {});
    const raceStore = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () =>
        ({
          init: vi.fn(
            () =>
              new Promise((resolve) => {
                resolveDelayedInit = resolve;
              }),
          ),
          dispose: delayedDispose,
        }) as unknown as PhysicsWorkerClient,
      autoStart: false,
    });
    const bootPromise = raceStore.bootWorker();
    await raceStore.dispose();
    resolveDelayedInit({
      protocolVersion: 5,
      sessionId: 'delayed',
      transport: 'transferable',
      config: {
        spec: RIG_DEFAULTS.spec,
        setup: RIG_DEFAULTS.setup,
        condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
        input: RIG_DEFAULTS.input,
        view: RIG_DEFAULTS.view,
      },
      revisions: { geometryRevision: 0, setupRevision: 0 },
      physicsConfigHash: '',
      experimentConfigHash: '',
      staticFeatures: null,
      warnings: [],
    });
    await expect(bootPromise).rejects.toMatchObject({ name: 'ProtocolError', code: 'E_DISPOSED' });
    expect(raceStore.bootError()).toBeNull();
    expect(delayedDispose).toHaveBeenCalled();
  });

  it('forwards caller-supplied presetCompareOptions.worker even when preferBackend is worker', async () => {
    const bindings = await bindingsPromise;
    const workerListeners = new Set<(ev: MessageEvent<unknown>) => void>();
    const postMessageSpy = vi.fn((message: unknown) => {
      const msg = message as { __fs01PresetCompareId?: string; requestJson?: string };
      if (!msg || typeof msg.__fs01PresetCompareId !== 'string' || typeof msg.requestJson !== 'string') return;
      const raw = bindings.run_preset_comparison(msg.requestJson);
      const copy = raw.slice();
      const event = {
        data: {
          __fs01PresetCompareId: msg.__fs01PresetCompareId,
          buffer: copy.buffer,
        },
      } as MessageEvent<unknown>;
      queueMicrotask(() => {
        for (const fn of workerListeners) fn(event);
      });
    });

    const customWorker: PresetCompareWorkerLike = {
      postMessage: postMessageSpy,
      addEventListener(
        type: 'message' | 'error' | 'messageerror',
        listener: (event: MessageEvent<unknown> | ErrorEvent) => void,
      ) {
        if (type === 'message') {
          workerListeners.add(listener as (ev: MessageEvent<unknown>) => void);
        }
      },
      removeEventListener(
        type: 'message' | 'error' | 'messageerror',
        listener: (event: MessageEvent<unknown> | ErrorEvent) => void,
      ) {
        if (type === 'message') {
          workerListeners.delete(listener as (ev: MessageEvent<unknown>) => void);
        }
      },
      terminate: vi.fn(),
    };
    const unusedFactory = vi.fn(() => {
      throw new Error('workerFactory should not be invoked when presetCompareOptions.worker is supplied');
    });

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      autoStart: false,
      presetCompareOptions: {
        preferBackend: 'worker',
        worker: customWorker,
        workerFactory: unusedFactory,
      },
    });
    try {
      const presets = store.setupTabs.presets().slice(0, 2).map((p) => p.id);
      const tracks = await store.oscilloscopeStack.runPresetCompare(presets);
      expect(postMessageSpy).toHaveBeenCalledTimes(1);
      expect(unusedFactory).not.toHaveBeenCalled();
      expect(tracks).toHaveLength(2);
      expect(tracks.every((t) => t.sampleCount > 0 && t.series.sampleStride === TELEMETRY_SAMPLE_WORD_COUNT)).toBe(true);
    } finally {
      await store.dispose();
    }
  });

  it('throttles live-streaming derived signal refreshes to ~100ms, dedupes unchanged departure, and refreshes explicit actions immediately', async () => {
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

    const flushRaf = (nowMs: number) => {
      const entries = [...pendingRaf.entries()];
      pendingRaf.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
    };

    const sampleCount = 101;
    const framesF64 = new Float64Array(sampleCount * (CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_WORD_COUNT));
    const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_WORD_COUNT);
    for (let i = 0; i < sampleCount; i += 1) {
      const fBase = i * (CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_WORD_COUNT);
      framesF64[fBase + 0] = i + 1;
      framesF64[fBase + 1] = i * 0.01;
      framesF64[fBase + 8] = 1; // unit body_quat w
      const tBase = i * TELEMETRY_SAMPLE_WORD_COUNT;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.flags] =
        i === 40 ? encodeTelemetrySampleFlags({ departureKind: 'wheel_lockup', lockWheel: 'FL' }) : 0;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.pos_x_m] = i * 0.5;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.speed_kph] = 120;
    }

    const mockEpisodeSolver = {
      backendKind: 'custom' as const,
      async solve(req: { episodeEpoch: number; tracks: Array<{ id: string; label: string; spec: typeof RIG_DEFAULTS.spec; setup: typeof RIG_DEFAULTS.setup }> }) {
        const t0 = req.tracks[0]!;
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false as const,
          status: 'ready' as const,
          bundle: {
            version: 1 as const,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic' as const,
            sourceKind: 'live-experiment' as const,
            stepHz: 500 as const,
            sampleHz: 100 as const,
            frameStride: 174 as const,
            telemetryStride: 84 as const,
            buffer: new ArrayBuffer(0),
            byteOffset: 0,
            byteLength: 0,
            tracks: [
              {
                id: t0.id,
                label: t0.label,
                sampleCount,
                activeDurationS: 0.8,
                totalDurationS: 1.0,
                truncatedByStop: false,
                truncatedDistanceM: null,
                divergedAtSample: null,
                failureReason: null,
                geometrySnapshot: {
                  spec: { ...t0.spec },
                  setup: {
                    fuelMass: t0.setup.fuelMass,
                    frontWeightPct: t0.setup.frontWeightPct,
                    cgHeight: t0.setup.cgHeight,
                    cgLateral: t0.setup.cgLateral,
                    arbFront: t0.setup.arbFront,
                    arbRear: t0.setup.arbRear,
                    tireCompound: t0.setup.tireCompound,
                  },
                  slope: 0,
                  bank: 0,
                  venue: 'rig' as const,
                },
                staticFeatures: null,
                summary: null,
                framesF64,
                telemetryF64,
              },
            ],
          },
        };
      },
      async cancel(episodeEpoch: number) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
    };

    const mockRenderer = createMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: mockEpisodeSolver,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 800, clientHeight: 450 } as HTMLElement);
      store.transport.play();

      const snapInitial = store.oscilloscopeStack.laneSnapshots();
      const depInitial = store.oscilloscopeStack.departureDiagnosis();
      expect(depInitial.kind).toBe('wheel_lockup');
      expect(depInitial.wheel).toBe('FL');

      // First playing rAF tick at t=0 refreshes derived signals once; unchanged departure reference is deduped.
      flushRaf(0);
      const snapAt0 = store.oscilloscopeStack.laneSnapshots();
      expect(snapAt0).not.toBe(snapInitial);
      expect(store.oscilloscopeStack.departureDiagnosis()).toBe(depInitial);

      // High-rate playback ticks within LIVE_DERIVED_REFRESH_INTERVAL_MS (100ms) are throttled.
      flushRaf(16);
      flushRaf(32);
      flushRaf(64);
      flushRaf(LIVE_DERIVED_REFRESH_INTERVAL_MS - 1);
      expect(store.oscilloscopeStack.laneSnapshots()).toBe(snapAt0);
      expect(store.oscilloscopeStack.departureDiagnosis()).toBe(depInitial);

      // Crossing the 100ms threshold emits a fresh laneSnapshots while still deduping unchanged departure!
      flushRaf(LIVE_DERIVED_REFRESH_INTERVAL_MS);
      const snapAt100 = store.oscilloscopeStack.laneSnapshots();
      expect(snapAt100).not.toBe(snapAt0);
      expect(store.oscilloscopeStack.departureDiagnosis()).toBe(depInitial);

      // Next interval at t=200ms refreshes again and keeps departure deduped.
      flushRaf(LIVE_DERIVED_REFRESH_INTERVAL_MS * 2);
      const snapAt200 = store.oscilloscopeStack.laneSnapshots();
      expect(snapAt200).not.toBe(snapAt100);
      expect(store.oscilloscopeStack.departureDiagnosis()).toBe(depInitial);

      // Explicit non-streaming actions refresh immediately even within the 100ms window.
      flushRaf(LIVE_DERIVED_REFRESH_INTERVAL_MS * 2 + 16);
      expect(store.oscilloscopeStack.laneSnapshots()).toBe(snapAt200);
      store.oscilloscopeStack.addLane('aero');
      const snapAfterAdd = store.oscilloscopeStack.laneSnapshots();
      expect(snapAfterAdd).not.toBe(snapAt200);
      store.oscilloscopeStack.zoomIn();
      const snapAfterZoom = store.oscilloscopeStack.laneSnapshots();
      expect(snapAfterZoom).not.toBe(snapAfterAdd);
      await store.pause();
      const snapAfterPause = store.oscilloscopeStack.laneSnapshots();
      expect(snapAfterPause).not.toBe(snapAfterZoom);
    } finally {
      await store.dispose();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('enforces fpsCap frame pacing in stepRenderLoop while keeping initial and view-dirty renders unthrottled', async () => {
    // 1. Pure helper unit checks.
    expect(computeFpsCapIntervalMs('uncapped')).toBe(0);
    expect(computeFpsCapIntervalMs('vsync')).toBe(0);
    expect(computeFpsCapIntervalMs('60')).toBeCloseTo(1000 / 60, 6);
    expect(computeFpsCapIntervalMs('120')).toBeCloseTo(1000 / 120, 6);
    expect(computeFpsCapIntervalMs('144')).toBeCloseTo(1000 / 144, 6);
    expect(computeFpsCapIntervalMs('240')).toBeCloseTo(1000 / 240, 6);

    expect(shouldRenderRigFrame(0, Number.NEGATIVE_INFINITY, 16.667, false)).toBe(true);
    expect(shouldRenderRigFrame(8, 0, 0, false)).toBe(true);
    expect(shouldRenderRigFrame(8, 0, 16.667, false)).toBe(false);
    expect(shouldRenderRigFrame(16.2, 0, 16.667, false)).toBe(true);
    expect(shouldRenderRigFrame(8, 0, 16.667, true)).toBe(true);

    // 2. rAF loop pacing integration check.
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

    const flushRaf = async (nowMs: number) => {
      const entries = [...pendingRaf.entries()];
      pendingRaf.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
      // Allow renderFrame promise .then/.finally microtasks to clear renderInFlight.
      await Promise.resolve();
      await Promise.resolve();
    };

    const coreBuf = new Float64Array(CORE_FRAME_WORD_COUNT);
    const extBuf = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    let frameSeq = 1;
    const mockClient = {
      isReady: true,
      init: vi.fn(async () => ({
        protocolVersion: 5,
        sessionId: 'fps-cap-test',
        transport: 'transferable',
        config: {
          spec: RIG_DEFAULTS.spec,
          setup: RIG_DEFAULTS.setup,
          condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
          input: RIG_DEFAULTS.input,
          view: RIG_DEFAULTS.view,
        },
        revisions: { geometryRevision: 0, setupRevision: 0 },
        physicsConfigHash: 'h0',
        experimentConfigHash: 'e0',
        staticFeatures: null,
        warnings: [],
      })),
      control: vi.fn(async () => ({})),
      readLatestFrame: vi.fn(() => ({
        frameSeq: frameSeq++,
        read(cb: (core: Float64Array, ext: Float64Array) => void) {
          cb(coreBuf, extBuf);
        },
        release() {},
      })),
      drainTelemetrySamples: vi.fn(() => null),
      dispose: vi.fn(async () => {}),
    };

    const mockRenderer = createMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => mockClient as unknown as PhysicsWorkerClient,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: true,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);
      store.graphicsSettings.updateSettings({ fpsCap: '60' });
      expect(mockRenderer.mock.getTargetFrameIntervalMs()).toBeCloseTo(1000 / 60, 4);

      // Initial render is unthrottled.
      await flushRaf(0);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(1);

      // Next tick at 8ms (< 16.67 - 0.5) is skipped by fpsCap pacing.
      await flushRaf(8);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(1);

      // Tick at 17ms (>= 16.67 - 0.5) renders normally.
      await flushRaf(17);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(2);

      // Tick at 25ms (8ms delta) is skipped.
      await flushRaf(25);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(2);

      // View-dirty user action (overlay/camera change) bypasses throttle immediately on next tick!
      store.rigViewport.setOverlayVisibility({ showLabels: true });
      await flushRaf(26);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(3);

      // Switching back to uncapped removes pacing immediately.
      store.graphicsSettings.updateSettings({ fpsCap: 'uncapped' });
      await flushRaf(30);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(4);
      await flushRaf(34);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(5);
    } finally {
      await store.dispose();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('binds 3D viewport orbit/pan/zoom drag & wheel interactions, renders while paused, and removes all listeners on unmount/dispose', async () => {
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

    const flushRaf = async (nowMs: number) => {
      const entries = [...pendingRaf.entries()];
      pendingRaf.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
      await Promise.resolve();
      await Promise.resolve();
    };

    const createEventTargetMock = () => {
      const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
      const addEventListener = vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      });
      const removeEventListener = vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
        const set = listeners.get(type);
        if (!set) return;
        set.delete(cb);
        if (set.size === 0) listeners.delete(type);
      });
      const emit = (type: string, event: Record<string, unknown> = {}) => {
        for (const cb of [...(listeners.get(type) ?? [])]) {
          if (typeof cb === 'function') {
            cb(event as unknown as Event);
          } else {
            cb.handleEvent(event as unknown as Event);
          }
        }
      };
      const listenerCount = () => {
        let total = 0;
        for (const set of listeners.values()) total += set.size;
        return total;
      };
      return { addEventListener, removeEventListener, emit, listenerCount };
    };

    const createInteractiveContainer = () => {
      const host = createEventTargetMock();
      const containerClasses = new Set<string>();
      const canvasClasses = new Set<string>();
      const makeClassList = (set: Set<string>) => ({
        toggle: vi.fn((cls: string, force?: boolean) => {
          if (force === undefined) {
            if (set.has(cls)) {
              set.delete(cls);
              return false;
            }
            set.add(cls);
            return true;
          }
          if (force) set.add(cls);
          else set.delete(cls);
          return force;
        }),
      });
      const fakeCanvas = { classList: makeClassList(canvasClasses) };
      const setPointerCapture = vi.fn();
      const releasePointerCapture = vi.fn();
      const container = {
        clientWidth: 960,
        clientHeight: 640,
        classList: makeClassList(containerClasses),
        querySelector: vi.fn((sel: string) => (sel === 'canvas' ? fakeCanvas : null)),
        addEventListener: host.addEventListener,
        removeEventListener: host.removeEventListener,
        setPointerCapture,
        releasePointerCapture,
        getBoundingClientRect: vi.fn(() => ({ left: 40, top: 20, width: 960, height: 640 })),
      } as unknown as HTMLElement;
      return {
        container,
        host,
        containerClasses,
        canvasClasses,
        setPointerCapture,
        releasePointerCapture,
      };
    };

    const winHost = createEventTargetMock();
    vi.stubGlobal('window', {
      addEventListener: winHost.addEventListener,
      removeEventListener: winHost.removeEventListener,
      dispatchEvent: vi.fn(),
      devicePixelRatio: 1,
    });

    const coreBuf = new Float64Array(CORE_FRAME_WORD_COUNT);
    const extBuf = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    const mockClient = {
      isReady: true,
      init: vi.fn(async () => ({
        protocolVersion: 5,
        sessionId: 'viewport-orbit-test',
        transport: 'transferable',
        config: {
          spec: RIG_DEFAULTS.spec,
          setup: RIG_DEFAULTS.setup,
          condition: { ...RIG_DEFAULTS.condition, venue: 'rig', speedKph: 0 },
          input: RIG_DEFAULTS.input,
          view: RIG_DEFAULTS.view,
        },
        revisions: { geometryRevision: 0, setupRevision: 0 },
        physicsConfigHash: 'h0',
        experimentConfigHash: 'e0',
        staticFeatures: null,
        warnings: [],
      })),
      control: vi.fn(async () => ({})),
      readLatestFrame: vi.fn(() => ({
        frameSeq: 1,
        read(cb: (core: Float64Array, ext: Float64Array) => void) {
          cb(coreBuf, extBuf);
        },
        release() {},
      })),
      drainTelemetrySamples: vi.fn(() => null),
      dispose: vi.fn(async () => {}),
    };

    const mockRenderer = createMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => mockClient as unknown as PhysicsWorkerClient,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    const viewport = createInteractiveContainer();
    try {
      await store.bootWorker();
      expect(store.running()).toBe(false);
      await store.rigViewport.mountViewport(viewport.container);
      store.graphicsSettings.updateSettings({ fpsCap: '60' });

      // All 8 viewport listeners + 1 window blur listener are bound.
      expect(viewport.host.listenerCount()).toBe(8);
      expect(winHost.listenerCount()).toBe(1);

      // Initial render when paused.
      await flushRaf(0);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(1);

      // Idle frame within fpsCap window (6ms < 16.67ms) is throttled.
      await flushRaf(6);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(1);

      // 1. Left-drag orbit: setDragging(true) -> orbitBy -> setDragging(false), renders immediately while paused!
      viewport.host.emit('pointerdown', {
        button: 0,
        shiftKey: false,
        pointerId: 1,
        clientX: 200,
        clientY: 200,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.setDraggingSpy).toHaveBeenLastCalledWith(true);
      expect(viewport.canvasClasses.has('is-dragging')).toBe(true);
      expect(viewport.containerClasses.has('is-dragging')).toBe(true);

      viewport.host.emit('pointermove', {
        pointerId: 1,
        clientX: 264,
        clientY: 232,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.orbitBySpy).toHaveBeenCalledTimes(1);
      const [dTheta, dPhi] = mockRenderer.orbitBySpy.mock.calls[0] as [number, number];
      expect(dTheta).toBeCloseTo(64 * ((Math.PI * 2 * 0.65) / 640), 10);
      expect(dPhi).toBeCloseTo(-32 * ((Math.PI * 0.9) / 640), 10);

      // Even 2ms later (well inside 16.67ms fpsCap and while paused), dirty camera triggers immediate render!
      await flushRaf(8);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(2);

      viewport.host.emit('pointerup', { pointerId: 1 });
      expect(mockRenderer.setDraggingSpy).toHaveBeenLastCalledWith(false);
      expect(viewport.canvasClasses.has('is-dragging')).toBe(false);
      expect(viewport.containerClasses.has('is-dragging')).toBe(false);
      await flushRaf(10);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(3);

      // 2. Right-drag, middle-drag, and Shift+left-drag all invoke panBy(...) and toggle .is-panning.
      // 2a. Right-drag
      viewport.host.emit('pointerdown', {
        button: 2,
        shiftKey: false,
        pointerId: 2,
        clientX: 300,
        clientY: 300,
        preventDefault: vi.fn(),
      });
      expect(viewport.canvasClasses.has('is-panning')).toBe(true);
      viewport.host.emit('pointermove', {
        pointerId: 2,
        clientX: 324,
        clientY: 288,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.panBySpy).toHaveBeenNthCalledWith(1, 24, -12);
      viewport.host.emit('pointerup', { pointerId: 2 });
      expect(viewport.canvasClasses.has('is-panning')).toBe(false);

      // 2b. Middle-drag
      viewport.host.emit('pointerdown', {
        button: 1,
        shiftKey: false,
        pointerId: 3,
        clientX: 150,
        clientY: 150,
        preventDefault: vi.fn(),
      });
      viewport.host.emit('pointermove', {
        pointerId: 3,
        clientX: 135,
        clientY: 170,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.panBySpy).toHaveBeenNthCalledWith(2, -15, 20);
      viewport.host.emit('pointerup', { pointerId: 3 });

      // 2c. Shift + Left-drag
      viewport.host.emit('pointerdown', {
        button: 0,
        shiftKey: true,
        pointerId: 4,
        clientX: 400,
        clientY: 400,
        preventDefault: vi.fn(),
      });
      expect(viewport.canvasClasses.has('is-panning')).toBe(true);
      viewport.host.emit('pointermove', {
        pointerId: 4,
        clientX: 418,
        clientY: 406,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.panBySpy).toHaveBeenNthCalledWith(3, 18, 6);
      viewport.host.emit('pointerup', { pointerId: 4 });
      await flushRaf(12);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(4);

      // 3. Mouse wheel calls zoomAt(localX, localY, scale) and triggers immediate render while paused.
      viewport.host.emit('wheel', {
        deltaY: 120,
        clientX: 240,
        clientY: 120,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.zoomAtSpy).toHaveBeenNthCalledWith(1, 200, 100, 1.09);
      await flushRaf(14);
      expect(mockRenderer.mock.renderFrame).toHaveBeenCalledTimes(5);

      // Backend switch preserves active viewport bindings cleanly.
      await store.graphicsSettings.setRenderBackend('webgl2');
      viewport.host.emit('wheel', {
        deltaY: -120,
        clientX: 140,
        clientY: 70,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.zoomAtSpy).toHaveBeenNthCalledWith(2, 100, 50, 1 / 1.09);

      // 4. unmountViewport() removes all pointer/wheel/window listeners cleanly.
      store.rigViewport.unmountViewport();
      expect(viewport.host.listenerCount()).toBe(0);
      expect(winHost.listenerCount()).toBe(0);

      mockRenderer.orbitBySpy.mockClear();
      mockRenderer.zoomAtSpy.mockClear();
      viewport.host.emit('pointerdown', {
        button: 0,
        shiftKey: false,
        pointerId: 9,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      });
      viewport.host.emit('pointermove', {
        pointerId: 9,
        clientX: 180,
        clientY: 140,
        preventDefault: vi.fn(),
      });
      viewport.host.emit('wheel', {
        deltaY: 100,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      });
      expect(mockRenderer.orbitBySpy).not.toHaveBeenCalled();
      expect(mockRenderer.zoomAtSpy).not.toHaveBeenCalled();

      // 5. Re-mount then dispose() also cleans up all listeners cleanly.
      await store.rigViewport.mountViewport(viewport.container);
      expect(viewport.host.listenerCount()).toBe(8);
      expect(winHost.listenerCount()).toBe(1);
      await store.dispose();
      expect(viewport.host.listenerCount()).toBe(0);
      expect(winHost.listenerCount()).toBe(0);
    } finally {
      await store.dispose();
      vi.unstubAllGlobals();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });

  it('decouples opaqueBody (X-ray cutaway) from force layers, persists via view.xray, and supports front camera preset', async () => {
    const storage = new MemoryStorage();
    const mockRenderer = createMockRenderer('frontTorsion');
    const store = createWorkstationStore({
      storage,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    try {
      await store.rigViewport.mountViewport({} as HTMLElement);

      // ISSUE-01: switching to 'front' camera preset updates signal and forwards to cameraController.
      store.rigViewport.setCameraPreset('front');
      expect(store.rigViewport.cameraPreset()).toBe('front');
      expect(mockRenderer.setPresetSpy).toHaveBeenCalledWith('front');

      // ISSUE-02: opaqueBody defaults to true (view.xray === false).
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(true);
      expect(mockRenderer.getOverlay().opaqueBody).toBe(true);

      // Enabling force layers preserves opaqueBody: true and view.xray: false.
      store.rigViewport.setForceLayers({ elasticLayer: true, linkageLayer: true });
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(true);
      expect(store.rigViewport.forceLayers()).toEqual({ elasticLayer: true, linkageLayer: true });
      expect(mockRenderer.getOverlay().opaqueBody).toBe(true);
      expect(mockRenderer.mock.applyView).toHaveBeenLastCalledWith(
        expect.objectContaining({ xray: false }),
      );

      // Turning off force layers preserves opaqueBody: true.
      store.rigViewport.setForceLayers({ elasticLayer: false, linkageLayer: false });
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(true);

      // Toggling opaqueBody to false activates X-ray independently of force layers & persists view.xray = true.
      store.rigViewport.setOverlayVisibility({ opaqueBody: false });
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(false);
      expect(store.rigViewport.forceLayers()).toEqual({ elasticLayer: false, linkageLayer: false });
      expect(mockRenderer.getOverlay().opaqueBody).toBe(false);
      expect(mockRenderer.mock.applyView).toHaveBeenLastCalledWith(
        expect.objectContaining({ xray: true }),
      );

      // Reloading a new store from the same storage hydrates opaqueBody: false from persisted view.xray = true.
      const reloadedStore = createWorkstationStore({
        storage,
        rendererFactory: async () => createMockRenderer('frontTorsion').engine,
        autoStart: false,
      });
      try {
        expect(reloadedStore.rigViewport.overlayVisibility().opaqueBody).toBe(false);
      } finally {
        await reloadedStore.dispose();
      }

      // Restore opaqueBody: true, then verify highlightDualForceXray(true) opens X-ray + both force layers.
      store.rigViewport.setOverlayVisibility({ opaqueBody: true });
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(true);
      expect(mockRenderer.mock.applyView).toHaveBeenLastCalledWith(
        expect.objectContaining({ xray: false }),
      );

      store.rigViewport.highlightDualForceXray(true);
      expect(store.rigViewport.overlayVisibility()).toMatchObject({
        opaqueBody: false,
        elasticLayer: true,
        linkageLayer: true,
      });
      expect(mockRenderer.getOverlay().opaqueBody).toBe(false);
      expect(mockRenderer.mock.applyView).toHaveBeenLastCalledWith(
        expect.objectContaining({ xray: true }),
      );

      store.rigViewport.highlightDualForceXray(false);
      expect(store.rigViewport.overlayVisibility()).toMatchObject({
        opaqueBody: true,
        elasticLayer: false,
        linkageLayer: false,
      });
    } finally {
      await store.dispose();
    }
  });

  it('synchronizes cameraProjection with camera preset switches, manual overrides, and pre-mount state', async () => {
    // 1. Default projection lookup matches CAMERA_PRESETS in @fs01/renderer for every CameraPresetName.
    for (const [presetName, def] of Object.entries(CAMERA_PRESETS) as Array<
      [CameraPresetName, (typeof CAMERA_PRESETS)[CameraPresetName]]
    >) {
      expect(CAMERA_PRESET_DEFAULT_PROJECTION[presetName]).toBe(def.projection ?? 'perspective');
    }

    // 2. Mounted store syncs projection on orthographic and perspective presets & supports manual override.
    const storage = new MemoryStorage();
    const mockRenderer = createMockRenderer('frontTorsion');
    const store = createWorkstationStore({
      storage,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });

    try {
      await store.rigViewport.mountViewport({} as HTMLElement);
      expect(store.rigViewport.cameraPreset()).toBe('threeQuarter');
      expect(store.rigViewport.cameraProjection()).toBe('perspective');
      expect(mockRenderer.engine.cameraController.projection).toBe('perspective');

      for (const orthoPreset of ['front', 'side', 'top', 'rear'] as const) {
        store.rigViewport.setCameraPreset(orthoPreset);
        expect(store.rigViewport.cameraPreset()).toBe(orthoPreset);
        expect(store.rigViewport.cameraProjection()).toBe('orthographic');
        expect(mockRenderer.engine.cameraController.projection).toBe('orthographic');
      }

      for (const perspPreset of ['threeQuarter', 'inspectSteering', 'inspectArbRear'] as const) {
        store.rigViewport.setCameraPreset(perspPreset);
        expect(store.rigViewport.cameraPreset()).toBe(perspPreset);
        expect(store.rigViewport.cameraProjection()).toBe('perspective');
        expect(mockRenderer.engine.cameraController.projection).toBe('perspective');
      }

      // Manual setCameraProjection('perspective') while on 'front' overrides cleanly.
      store.rigViewport.setCameraPreset('front');
      expect(store.rigViewport.cameraProjection()).toBe('orthographic');
      store.rigViewport.setCameraProjection('perspective');
      expect(store.rigViewport.cameraPreset()).toBe('front');
      expect(store.rigViewport.cameraProjection()).toBe('perspective');
      expect(mockRenderer.setProjectionSpy).toHaveBeenLastCalledWith('perspective');
      expect(mockRenderer.engine.cameraController.projection).toBe('perspective');

      // Re-selecting 'front' resets back to orthographic in both controller and signal.
      store.rigViewport.setCameraPreset('front');
      expect(store.rigViewport.cameraProjection()).toBe('orthographic');
      expect(mockRenderer.engine.cameraController.projection).toBe('orthographic');
    } finally {
      await store.dispose();
    }

    // 3. Pre-mount preset selection syncs immediately and stays orthographic after mountViewport().
    const preMountPresetRenderer = createMockRenderer('frontTorsion');
    const preMountPresetStore = createWorkstationStore({
      storage: new MemoryStorage(),
      rendererFactory: async () => preMountPresetRenderer.engine,
      autoStart: false,
    });
    try {
      preMountPresetStore.rigViewport.setCameraPreset('side');
      expect(preMountPresetStore.rigViewport.cameraPreset()).toBe('side');
      expect(preMountPresetStore.rigViewport.cameraProjection()).toBe('orthographic');

      await preMountPresetStore.rigViewport.mountViewport({} as HTMLElement);
      expect(preMountPresetRenderer.setPresetSpy).toHaveBeenLastCalledWith('side', { immediate: true });
      expect(preMountPresetRenderer.setProjectionSpy).not.toHaveBeenCalled();
      expect(preMountPresetStore.rigViewport.cameraProjection()).toBe('orthographic');
      expect(preMountPresetRenderer.engine.cameraController.projection).toBe('orthographic');
    } finally {
      await preMountPresetStore.dispose();
    }

    // 4. Pre-mount manual setCameraProjection override is preserved across mountViewport().
    const preMountOverrideRenderer = createMockRenderer('frontTorsion');
    const preMountOverrideStore = createWorkstationStore({
      storage: new MemoryStorage(),
      rendererFactory: async () => preMountOverrideRenderer.engine,
      autoStart: false,
    });
    try {
      preMountOverrideStore.rigViewport.setCameraPreset('front');
      expect(preMountOverrideStore.rigViewport.cameraProjection()).toBe('orthographic');
      preMountOverrideStore.rigViewport.setCameraProjection('perspective');
      expect(preMountOverrideStore.rigViewport.cameraProjection()).toBe('perspective');

      await preMountOverrideStore.rigViewport.mountViewport({} as HTMLElement);
      expect(preMountOverrideRenderer.setPresetSpy).toHaveBeenLastCalledWith('front', { immediate: true });
      expect(preMountOverrideRenderer.setProjectionSpy).toHaveBeenLastCalledWith('perspective');
      expect(preMountOverrideStore.rigViewport.cameraProjection()).toBe('perspective');
      expect(preMountOverrideRenderer.engine.cameraController.projection).toBe('perspective');
    } finally {
      await preMountOverrideStore.dispose();
    }
  });
});
