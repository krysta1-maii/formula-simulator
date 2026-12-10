import { readFileSync } from 'node:fs';
import { createRoot } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  DEFAULT_GRAPHICS_SETTINGS,
  SUBSYSTEM_IDS,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  createEmptyExcitationFunctions,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type DisplayPreferencesV1,
  type GraphicsSettingsV1,
  type SceneOverlaysV1,
  type SubsystemId,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import type {
  CameraPoseChangeListener,
  GraphicsTelemetryStats,
  PickingStats,
  RendererEngine,
} from '@fs01/renderer';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  SKETCH_PLATE_LIST,
  SKETCH_PLATE_REGISTRY,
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
import type { StorageLike } from '../src/domain/persistence/storage';
import { instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import {
  PRESET_COMPARE_HEADER_BYTES,
  PRESET_COMPARE_MAGIC,
  PRESET_COMPARE_VERSION,
  decodePresetComparisonBinary,
  runPresetComparison,
  runPresetComparisonWasm,
  type PresetCompareRequest,
} from '../src/runtime/preset-compare';
import {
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

function createMockRenderer(hitSubsystem: SubsystemId | null = 'frontTorsion') {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlays: SceneOverlaysV1 = createDefaultSceneOverlays();
  let poseSnapshot: CameraPoseSnapshotV1 = createDefaultCameraPoseSnapshot();
  let trackGeometry: TrackGeometrySnapshot | null = null;
  const poseListeners = new Set<CameraPoseChangeListener>();
  const overlayHistory: SceneOverlaysV1[] = [];
  const geometryHistory: TrackGeometrySnapshot[] = [];

  const emitPose = (
    next: CameraPoseSnapshotV1,
    reason: Parameters<CameraPoseChangeListener>[1],
  ) => {
    poseSnapshot = next;
    for (const listener of poseListeners) {
      listener(poseSnapshot, reason);
    }
  };

  const buildAnchorPose = (id: CameraAnchorId): CameraPoseV1 => {
    const spec = CAMERA_ANCHOR_SPECS[id];
    return {
      theta: spec.theta,
      phi: spec.phi,
      zoom: spec.zoom,
      target: [spec.target[0], spec.target[1], spec.target[2]],
      projection: spec.projection,
    };
  };

  const driveToAnchorSpy = vi.fn((id: CameraAnchorId, opts?: { immediate?: boolean }) => {
    const targetPose = buildAnchorPose(id);
    const immediate = opts?.immediate === true;
    emitPose(
      {
        current: immediate ? targetPose : poseSnapshot.current,
        goal: targetPose,
        position: [0, 1.5, 4.5],
        dragging: false,
        transitioning: !immediate,
        poseRevision: poseSnapshot.poseRevision + 1,
      },
      'anchor',
    );
  });

  const setCameraProjectionSpy = vi.fn((mode: CameraProjectionMode) => {
    emitPose(
      {
        ...poseSnapshot,
        current: { ...poseSnapshot.current, projection: mode },
        goal: { ...poseSnapshot.goal, projection: mode },
        poseRevision: poseSnapshot.poseRevision + 1,
      },
      'projection',
    );
  });

  const setSceneOverlaysSpy = vi.fn((patch: Partial<SceneOverlaysV1>) => {
    overlays = { ...overlays, ...patch };
    overlayHistory.push({ ...overlays });
    return { ...overlays };
  });

  const setDisplayPreferencesSpy = vi.fn((patch: Partial<DisplayPreferencesV1>) => {
    if (patch.graphics) {
      graphics = { ...graphics, ...patch.graphics };
    }
    return {
      showBrakeGlow: patch.showBrakeGlow ?? true,
      showSparks: patch.showSparks ?? true,
      showTireMarks: patch.showTireMarks ?? true,
      units: patch.units ?? 'N',
      graphics: { ...graphics },
    };
  });

  const setTrackGeometrySpy = vi.fn((snapshot: TrackGeometrySnapshot) => {
    trackGeometry = snapshot;
    geometryHistory.push(snapshot);
    return snapshot;
  });

  const cameraController = {
    setDragging: vi.fn(),
    orbitBy: vi.fn(),
    panBy: vi.fn(),
    zoomAt: vi.fn(),
  };

  const engine = {
    cameraController,
    getActiveBackend: () => 'webgpu' as const,
    setRenderBackend: vi.fn(async (backend: 'auto' | 'webgpu' | 'webgl2') =>
      backend === 'webgl2' ? 'webgl2' : 'webgpu',
    ),
    driveToAnchor: driveToAnchorSpy,
    setCameraProjection: setCameraProjectionSpy,
    resolveCameraAnchorPose: (id: CameraAnchorId): CameraPoseV1 => buildAnchorPose(id),
    getCameraPoseSnapshot: () => poseSnapshot,
    onCameraPoseChange: (listener: CameraPoseChangeListener) => {
      poseListeners.add(listener);
      return () => {
        poseListeners.delete(listener);
      };
    },
    resetCamera: vi.fn(() => {
      driveToAnchorSpy('threeQuarter', { immediate: true });
    }),
    setSceneOverlays: setSceneOverlaysSpy,
    setDisplayPreferences: setDisplayPreferencesSpy,
    setTrackGeometry: setTrackGeometrySpy,
    getTrackGeometry: () => trackGeometry,
    hoverSubsystem: vi.fn(() => hitSubsystem),
    pickSubsystem: vi.fn(() => hitSubsystem),
    getPickingStats: vi.fn((): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    })),
    getGraphicsTelemetry: vi.fn((): GraphicsTelemetryStats => ({
      backend: 'webgpu',
      adapterName: 'Mock WebGPU',
      adapterVendor: 'mock',
      adapterArchitecture: 'mock',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 1280,
      effectiveRenderHeight: 720,
      effectiveRenderScalePct: graphics.renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: graphics.shadowResolution,
      geometryTier: graphics.geometryTier,
      antiAliasing: graphics.antiAliasing,
      gtaoTier: graphics.gtaoTier,
      bloomIntensity: graphics.bloomIntensity,
      fpsCap: graphics.fpsCap,
      targetFrameIntervalMs: computeFpsCapIntervalMs(graphics.fpsCap),
      fps: 60,
      cpuFrameMs: 1.2,
      gpuFrameMs: 0.8,
    })),
    renderFrame: vi.fn(),
    resize: vi.fn(),
    getCanvas: vi.fn(() => null),
    dispose: vi.fn(),
  } as unknown as RendererEngine;

  return {
    engine,
    driveToAnchorSpy,
    setCameraProjectionSpy,
    setSceneOverlaysSpy,
    setDisplayPreferencesSpy,
    setTrackGeometrySpy,
    overlayHistory,
    geometryHistory,
    simulateSettleToGoal() {
      emitPose(
        {
          ...poseSnapshot,
          current: { ...poseSnapshot.goal },
          dragging: false,
          transitioning: false,
          poseRevision: poseSnapshot.poseRevision + 1,
        },
        'settled',
      );
    },
    simulateUserDrag() {
      const draggedPose: CameraPoseV1 = {
        ...poseSnapshot.current,
        theta: poseSnapshot.current.theta + 0.35,
      };
      emitPose(
        {
          current: draggedPose,
          goal: draggedPose,
          position: [0.5, 1.5, 4.4],
          dragging: true,
          transitioning: false,
          poseRevision: poseSnapshot.poseRevision + 1,
        },
        'drag',
      );
    },
  };
}

function createFakeContainer(width = 800, height = 500): HTMLElement {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    addEventListener(type: string, fn: EventListener) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
    style: {},
  } as unknown as HTMLElement;
}

const activeStores: Array<ReturnType<typeof createWorkstationStore>> = [];

afterEach(async () => {
  while (activeStores.length > 0) {
    const s = activeStores.pop();
    if (s) await s.dispose();
  }
});

describe('v0.11.0 M4: 11-subsystem sketch plate registry & fallback state machine', () => {
  it('registers all 11 SubsystemIds with unique FS01-SK-01..11 codes and warm-white #FAF8F2 blueprint specs', () => {
    expect(SKETCH_PLATE_LIST).toHaveLength(11);
    const codes = new Set<string>();
    for (const id of SUBSYSTEM_IDS) {
      const plate = SKETCH_PLATE_REGISTRY[id];
      expect(plate.subsystemId).toBe(id);
      expect(plate.placeholder.paperColor).toBe('#FAF8F2');
      expect(codes.has(plate.drawingCode)).toBe(false);
      codes.add(plate.drawingCode);
    }
  });

  it('silently falls back from video-loop to placeholder on video decode error and supports reset', () => {
    const desc = {
      ...SKETCH_PLATE_REGISTRY.frontTorsion,
      mode: 'video-loop' as const,
      videoSrc: '/assets/sketches/front-torsion.mp4',
    };
    expect(resolveSketchPlateMode(desc, false)).toBe('video-loop');
    expect(resolveSketchPlateMode(desc, true)).toBe('placeholder');

    const initial = createSketchPlateFallbackState(desc);
    expect(initial.effectiveMode).toBe('video-loop');
    expect(initial.videoFailed).toBe(false);

    const failed = markSketchPlateVideoError(initial, 'decode_failed');
    expect(failed.effectiveMode).toBe('placeholder');
    expect(failed.videoFailed).toBe(true);
    expect(failed.errorReason).toBe('decode_failed');

    const reset = resetSketchPlateFallback(desc);
    expect(reset.effectiveMode).toBe('video-loop');
    expect(reset.videoFailed).toBe(false);
  });
});

describe('v0.11.0 M4: Fan-curve editor & pure-TS x -> t premapper preview estimator', () => {
  it('supports keypoint add/move/delete, segment waveforms, and wheel dispatch modes', () => {
    const limits = { minX: 0, maxX: 2.0, minY: -100, maxY: 100 };
    const base = {
      keyframes: [{ x: 0, y: 0 }, { x: 2.0, y: 0 }],
      segments: [{ kind: 'linear' as const }],
      clampOutside: true,
    };
    const added = addCurveKeyframe(base, 1.0, 25, limits);
    expect(added.keyframes).toHaveLength(3);
    expect(added.segments).toHaveLength(2);

    const moved = moveCurveKeyframe(added, 1, 0.8, 35, limits);
    expect(moved.keyframes[1]!.x).toBeCloseTo(0.8, 5);
    expect(moved.keyframes[1]!.y).toBeCloseTo(35, 5);

    const bumped = updateCurveSegment(moved, 0, { kind: 'bump', amplitude: 20 });
    expect(bumped.segments[0]!.kind).toBe('bump');
    const midEval = evaluatePiecewiseCurve(bumped, 0.4, [-100, 100]);
    expect(Number.isFinite(midEval.y)).toBe(true);

    const antiPhase = applyWheelDispatch(bumped, 'antiPhase', 0, [-100, 100]);
    expect(antiPhase[0]?.keyframes[1]?.y).toBeCloseTo(35, 5);
    expect(antiPhase[1]?.keyframes[1]?.y).toBeCloseTo(-35, 5);

    const deleted = deleteCurveKeyframe(moved, 1);
    expect(deleted.keyframes).toHaveLength(2);
  });

  it('estimates x -> t duration, rear delay, and braking stop truncation accurately', () => {
    const input = createDefaultPhysicsInputV1();
    const exc = createEmptyExcitationFunctions('distance_x', 180);
    exc.driver = {
      steerDeg: null,
      throttle: null,
      brake: {
        keyframes: [{ x: 0, y: 0.9 }, { x: 180, y: 0.9 }],
        segments: [{ kind: 'linear' }],
        clampOutside: true,
      },
    };
    const preview = estimateExcitationPreview(
      exc,
      { ...input.boundary, speedKph: 140, speedHold: false },
      input.vehicle,
      input.setup,
    );
    expect(preview.domain).toBe('distance_x');
    expect(preview.truncatedByStop).toBe(true);
    expect(preview.stopDistanceM).not.toBeNull();
    expect(preview.rearDelayAtStartS).not.toBeNull();
    expect(preview.maxEstimatedDurationS).toBeGreaterThan(preview.activeDurationS);
  });
});

describe('v0.11.0 M4: Dual independent preset libraries (persistence & JSON round-trip)', () => {
  it('ships 5 built-in vehicle & 5 built-in excitation presets and diffs/resets modified subsystems', () => {
    expect(BUILTIN_VEHICLE_PRESETS).toHaveLength(5);
    expect(BUILTIN_EXCITATION_PRESETS).toHaveLength(5);

    const base = BUILTIN_VEHICLE_PRESETS[0]!;
    const modified = {
      vehicle: structuredClone(base.vehicle),
      setup: { ...base.setup, torsionRateF: base.setup.torsionRateF + 250 },
    };
    expect(diffModifiedSubsystems(modified, base)).toContain('frontTorsion');

    const restored = resetSubsystemToBaseline('frontTorsion', modified, base);
    expect(restored.setup.torsionRateF).toBe(base.setup.torsionRateF);
    expect(diffModifiedSubsystems(restored, base)).toEqual([]);
  });

  it('persists user presets, blocks deleting built-ins, and round-trips v4 JSON', () => {
    const storage = new MemoryStorage();
    const loadedVeh = loadVehiclePresetLibrary(storage);
    const savedVeh = saveVehiclePreset(
      loadedVeh.presets,
      {
        name: 'Monza Low Drag Test',
        vehicle: BUILTIN_VEHICLE_PRESETS[0]!.vehicle,
        setup: { ...BUILTIN_VEHICLE_PRESETS[0]!.setup, aeroLevel: 25 },
      },
      storage,
    );
    expect(savedVeh.result.persisted).toBe(true);

    const delBuiltin = deleteVehiclePreset(savedVeh.presets, BUILTIN_VEHICLE_PRESETS[0]!.id, storage);
    expect(delBuiltin.result.deleted).toBe(false);

    const vehJson = exportVehiclePresetJson(savedVeh.result.preset);
    const importedVeh = importVehiclePresetJson(savedVeh.presets, vehJson, storage);
    expect(importedVeh.result.preset.setup.aeroLevel).toBe(25);

    const delUser = deleteVehiclePreset(importedVeh.presets, savedVeh.result.preset.id, storage);
    expect(delUser.result.deleted).toBe(true);

    const loadedExc = loadExcitationPresetLibrary(storage);
    const savedExc = saveExcitationPreset(
      loadedExc.presets,
      {
        name: 'Custom Kerb',
        boundary: BUILTIN_EXCITATION_PRESETS[0]!.boundary,
        excitation: BUILTIN_EXCITATION_PRESETS[0]!.excitation,
      },
      storage,
    );
    expect(savedExc.result.persisted).toBe(true);
    const excJson = exportExcitationPresetJson(savedExc.result.preset);
    const importedExc = importExcitationPresetJson(savedExc.presets, excJson, storage);
    expect(importedExc.result.preset.name).toBe('Custom Kerb');
    expect(deleteExcitationPreset(importedExc.presets, savedExc.result.preset.id, storage).result.deleted).toBe(true);

    expect(loadPersistedGraphicsSettings(storage).preset).toBe(DEFAULT_GRAPHICS_SETTINGS.preset);
  });
});

describe('v0.11.0 M4: WorkstationStore 3-state-machine composition & cross-machine isolation', () => {
  it('wires renderer camera alignment/drag interrupt, zero-side-effect overlays, OBB pick -> Setup tab, suspended recovery, and WorkstationContext', async () => {
    const storage = new MemoryStorage();
    const bindings = await bindingsPromise;
    const mockRenderer = createMockRenderer('frontTorsion');
    const store = createWorkstationStore({
      storage,
      episodeBindings: bindings,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });
    activeStores.push(store);

    const container = createFakeContainer(1024, 640);
    await store.bootWorker();
    await store.viewport.mountViewport(container);

    expect(store.viewport.mounted()).toBe(true);
    expect(mockRenderer.setTrackGeometrySpy).toHaveBeenCalled();

    const driveCountBeforeOverlay = mockRenderer.driveToAnchorSpy.mock.calls.length;
    store.overlays.setOverlay('opaqueBody', false);
    store.overlays.setOverlay('elasticLayer', true);
    expect(store.overlays.overlays().opaqueBody).toBe(false);
    expect(store.overlays.overlays().elasticLayer).toBe(true);
    expect(mockRenderer.setSceneOverlaysSpy).toHaveBeenCalled();
    expect(mockRenderer.driveToAnchorSpy.mock.calls.length).toBe(driveCountBeforeOverlay);

    store.viewport.pickAt(400, 300);
    expect(store.viewport.selectedSubsystem()).toBe('frontTorsion');
    expect(store.setupTabs.activeTab()).toBe('frontTorsion');
    expect(mockRenderer.driveToAnchorSpy.mock.calls.length).toBe(driveCountBeforeOverlay);

    store.camera.driveToAnchor('bottom');
    expect(store.camera.getAnchorState('bottom')).toBe('transitioning');
    mockRenderer.simulateSettleToGoal();
    expect(store.camera.getAnchorState('bottom')).toBe('aligned');
    expect(store.camera.alignedAnchorId()).toBe('bottom');

    mockRenderer.simulateUserDrag();
    expect(store.camera.dragging()).toBe(true);
    expect(store.camera.getAnchorState('bottom')).toBe('idle');
    expect(store.camera.alignedAnchorId()).toBeNull();

    store.camera.setProjection('orthographic');
    expect(store.camera.projection()).toBe('orthographic');

    store.viewport.setGraphicsPreset('high');
    expect(store.viewport.graphics().shadowResolution).toBe(4096);
    expect(loadPersistedGraphicsSettings(storage).shadowResolution).toBe(4096);

    store.physics.patchBoundary({ speedKph: 200, targetLatG: 4.5, surfaceGrip: 0.2 });
    expect(store.physics.suspended()).toBe(true);
    expect(store.playback.suspended()).toBe(true);
    expect(store.playback.mode()).toBe('paused');
    expect(store.oscilloscopeStack.suspended()).toBe(true);

    store.physics.patchBoundary({ speedKph: 100, targetLatG: 0, surfaceGrip: 1.0 });
    expect(store.physics.suspended()).toBe(false);
    expect(store.playback.suspended()).toBe(false);
    expect(store.oscilloscopeStack.suspended()).toBe(false);

    createRoot((disposeRoot) => {
      let captured: unknown = null;
      const provided = WorkstationContext.Provider({
        value: store,
        get children() {
          captured = useWorkstation();
          return null;
        },
      });
      if (typeof provided === 'function') {
        (provided as () => unknown)();
      }
      expect(captured).toBe(store);
      disposeRoot();
    });
  }, 20_000);
});

describe('v0.11.0 M4: FS01 v2 preset comparison & FPS cap pacing', () => {
  it('runs real WASM runPresetComparisonWasm and returns endogenous settlingTimeS + terminationKind', async () => {
    const bindings = await bindingsPromise;
    const base = BUILTIN_EXCITATION_PRESETS[0]!;
    const req: PresetCompareRequest = {
      boundary: base.boundary,
      excitation: base.excitation,
      stepHz: 500,
      seed: 0,
      presets: BUILTIN_VEHICLE_PRESETS.slice(0, 2).map((p) => ({
        id: p.id,
        label: p.name,
        input: {
          vehicle: p.vehicle,
          setup: p.setup,
          boundary: base.boundary,
          excitation: base.excitation,
        },
      })),
    };
    const result = await runPresetComparisonWasm(req, bindings);
    expect(result.items).toHaveLength(2);
    expect(result.items[0]!.sampleCount).toBeGreaterThan(10);
    expect(result.items[0]!.terminationKind).toBeTruthy();
    expect(result.items[0]!.words.length).toBe(result.items[0]!.sampleCount * 84);
  }, 20_000);

  it('hardens decodePresetComparisonBinary against bad magic, version, presetCount, and metaLen overflow', () => {
    const empty = new ArrayBuffer(8);
    expect(() => decodePresetComparisonBinary(empty)).toThrow();

    const badBuf = new ArrayBuffer(PRESET_COMPARE_HEADER_BYTES + 16);
    const view = new DataView(badBuf);
    view.setUint32(0, PRESET_COMPARE_MAGIC, true);
    view.setUint16(4, PRESET_COMPARE_VERSION, true);
    view.setUint16(6, 0, true);
    view.setUint32(8, 500, true);
    view.setUint32(12, 84, true);
    view.setUint32(16, 999999, true);
    expect(() => decodePresetComparisonBinary(badBuf)).toThrow();
  });

  it('routes preset comparison through direct WASM bindings and wraps errors cleanly', async () => {
    const bindings = await bindingsPromise;
    const base = BUILTIN_EXCITATION_PRESETS[0]!;
    const req: PresetCompareRequest = {
      boundary: base.boundary,
      excitation: base.excitation,
      stepHz: 500,
      seed: 0,
      presets: [
        {
          id: BUILTIN_VEHICLE_PRESETS[0]!.id,
          label: BUILTIN_VEHICLE_PRESETS[0]!.name,
          input: {
            vehicle: BUILTIN_VEHICLE_PRESETS[0]!.vehicle,
            setup: BUILTIN_VEHICLE_PRESETS[0]!.setup,
            boundary: base.boundary,
            excitation: base.excitation,
          },
        },
      ],
    };

    const result = await runPresetComparison(req, {
      preferBackend: 'wasm',
      bindings,
    });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]!.sampleCount).toBeGreaterThan(10);

    const failingBindings = new Proxy(bindings, {
      get(target, prop, receiver) {
        if (prop === 'run_preset_comparison') {
          return () => {
            throw { code: 'E_BAD_CONFIG', message: 'invalid preset payload', fatal: false };
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(
      runPresetComparison(req, { preferBackend: 'wasm', bindings: failingBindings }),
    ).rejects.toMatchObject({
      code: 'E_BAD_CONFIG',
      message: 'invalid preset payload',
    });
  });

  it('computes FPS cap intervals and gates rig frames while preserving forced renders', () => {
    expect(computeFpsCapIntervalMs('uncapped')).toBe(0);
    expect(computeFpsCapIntervalMs('vsync')).toBe(0);
    expect(computeFpsCapIntervalMs('60')).toBeCloseTo(1000 / 60, 4);
    expect(computeFpsCapIntervalMs('120')).toBeCloseTo(1000 / 120, 4);

    const interval60 = computeFpsCapIntervalMs('60');
    expect(shouldRenderRigFrame(100, Number.NaN, interval60, false)).toBe(true);
    expect(shouldRenderRigFrame(105, 100, interval60, false)).toBe(false);
    expect(shouldRenderRigFrame(105, 100, interval60, true)).toBe(true);
    expect(shouldRenderRigFrame(117, 100, interval60, false)).toBe(true);
  });
});
