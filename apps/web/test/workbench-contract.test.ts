import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  SUBSYSTEM_IDS,
  SUBSYSTEM_REGISTRY,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createTrackGeometrySnapshot,
  hasActiveExcitation,
  type EpisodeBundleV1,
  type EpisodeSolveRequest,
  type SubsystemId,
} from '@fs01/protocol';
import { createWorkstationStore } from '../src/app/composition/workstation';
import { createDefaultRigConfig } from '../src/domain/persistence/defaults';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  SKETCH_PLATE_LIST,
  SKETCH_PLATE_PALETTE,
  SKETCH_PLATE_REGISTRY,
} from '../src/domain/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import {
  scheduleDeferredServiceWorkerRegistration,
  type DeferredSwRegistrationOptions,
} from '../src/platform/pwa/register';

function createSyntheticEpisodeHost(): EpisodeSolverHost {
  const buildTrack = (
    id: string,
    label: string,
    spec: ReturnType<typeof createDefaultRigConfig>['spec'],
    setup: ReturnType<typeof createDefaultRigConfig>['setup'],
    condition: ReturnType<typeof createDefaultRigConfig>['condition'],
    sampleCount: number,
  ) => {
    const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < sampleCount; i += 1) {
      const fBase = i * FRAME_PAIR_WORD_COUNT;
      framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
      framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
      framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
      const tBase = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
    }
    return {
      id,
      label,
      sampleCount,
      activeDurationS: sampleCount > 1 ? 0.6 : 0,
      totalDurationS: sampleCount > 1 ? (sampleCount - 1) * 0.01 : 0,
      truncatedByStop: false,
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      geometrySnapshot: {
        ...createTrackGeometrySnapshot({
          spec,
          setup,
          condition,
        }),
        configSnapshot: { ...createDefaultRigConfig(), spec, setup, condition },
      },
      staticFeatures: null,
      summary: null,
      framesF64,
      telemetryF64,
    };
  };

  return {
    backendKind: 'custom',
    async solve(request: EpisodeSolveRequest) {
      const dynamic = hasActiveExcitation(request.program);
      const count = dynamic ? 101 : 1;
      const bundle: EpisodeBundleV1 = {
        version: 1,
        episodeEpoch: request.episodeEpoch,
        sourceKind: 'live-experiment',
        mode: dynamic ? 'dynamic' : 'steady_trim',
        stepHz: request.stepHz,
        sampleHz: 100,
        frameStride: 174,
        telemetryStride: 84,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks: request.tracks.map((tr) =>
          buildTrack(tr.id, tr.label, tr.spec, tr.setup, request.condition, count),
        ),
      };
      return {
        episodeEpoch: request.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle,
      };
    },
    async cancel(episodeEpoch) {
      return { episodeEpoch, cancelled: true };
    },
    async decodeReplay(request) {
      const def = createDefaultRigConfig();
      const importedSetup = { ...def.setup, wheelRateF: 192 };
      const bundle: EpisodeBundleV1 = {
        version: 1,
        episodeEpoch: request.episodeEpoch,
        sourceKind: 'imported-file',
        mode: 'dynamic',
        stepHz: 500,
        sampleHz: 100,
        frameStride: 174,
        telemetryStride: 84,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks: [
          buildTrack('imported', request.fileName ?? 'Imported', def.spec, importedSetup, def.condition, 81),
        ],
      };
      return {
        episodeEpoch: request.episodeEpoch,
        status: 'ready',
        bundle,
      };
    },
    async dispose() {},
  };
}

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

const activeStores: Array<ReturnType<typeof createWorkstationStore>> = [];

afterEach(async () => {
  while (activeStores.length > 0) {
    const store = activeStores.pop();
    if (store) {
      await store.dispose();
    }
  }
});

describe('v0.9.0 WorkstationStore lightweight contract', () => {
  it('exposes the 5 orthogonal domain controllers plus sweep & session lifecycle APIs', () => {
    const store = createWorkstationStore({ storage: new MemoryStorage() });
    activeStores.push(store);

    // 5 orthogonal domain controllers
    expect(typeof store.setupTabs.openTab).toBe('function');
    expect(typeof store.setupTabs.closeTab).toBe('function');
    expect(typeof store.setupTabs.applyPreset).toBe('function');
    expect(typeof store.setupTabs.savePreset).toBe('function');
    expect(typeof store.setupTabs.getSketchPlate).toBe('function');

    expect(typeof store.excitationTabs.updateCondition).toBe('function');
    expect(typeof store.excitationTabs.openDimension).toBe('function');
    expect(typeof store.excitationTabs.injectProgram).toBe('function');
    expect(typeof store.excitationTabs.applyPreset).toBe('function');

    expect(typeof store.oscilloscopeStack.addLane).toBe('function');
    expect(typeof store.oscilloscopeStack.removeLane).toBe('function');
    expect(typeof store.oscilloscopeStack.runPresetCompare).toBe('function');
    expect(typeof store.oscilloscopeStack.jumpToFlag).toBe('function');
    expect(typeof store.oscilloscopeStack.setBottomWidgetMode).toBe('function');

    expect(typeof store.rigViewport.mountViewport).toBe('function');
    expect(typeof store.rigViewport.hoverAt).toBe('function');
    expect(typeof store.rigViewport.pickAt).toBe('function');
    expect(typeof store.rigViewport.toggleVehicleSummary).toBe('function');
    expect(typeof store.rigViewport.toggleLayersPopover).toBe('function');
    expect(typeof store.rigViewport.setForceLayers).toBe('function');
    expect(typeof store.rigViewport.setOverlayVisibility).toBe('function');
    expect(typeof store.rigViewport.setCameraPreset).toBe('function');
    expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(true);
    store.rigViewport.setCameraPreset('front');
    expect(store.rigViewport.cameraPreset()).toBe('front');

    expect(typeof store.graphicsSettings.setPreset).toBe('function');
    expect(typeof store.graphicsSettings.updateSettings).toBe('function');
    expect(typeof store.graphicsSettings.togglePanel).toBe('function');

    // v0.10.0 orthogonal dual state machines + unified O(1) timeline transport
    expect(typeof store.physicsEpisode.solveNow).toBe('function');
    expect(typeof store.physicsEpisode.cancelSolve).toBe('function');
    expect(typeof store.physicsEpisode.setAutoSolve).toBe('function');
    expect(typeof store.physicsEpisode.cloneImportedToEditable).toBe('function');
    expect(typeof store.physicsEpisode.exitImportedFile).toBe('function');
    expect(store.physicsEpisode.autoSolve()).toBe(true);
    expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');

    expect(typeof store.transport.play).toBe('function');
    expect(typeof store.transport.pause).toBe('function');
    expect(typeof store.transport.togglePlay).toBe('function');
    expect(typeof store.transport.resetToStart).toBe('function');
    expect(typeof store.transport.step).toBe('function');
    expect(typeof store.transport.seekTime).toBe('function');
    expect(typeof store.transport.setLoop).toBe('function');
    expect(typeof store.transport.setPlaybackRate).toBe('function');
    expect(typeof store.transport.cyclePlaybackRate).toBe('function');
    expect(typeof store.transport.setFocusTrack).toBe('function');
    expect(store.transport.playState()).toBe('paused');
    expect(store.replaySession()).toBeNull();

    expect(typeof store.viewportObserver.setOverlayVisibility).toBe('function');
    expect(typeof store.viewportObserver.setForceLayers).toBe('function');
    expect(typeof store.viewportObserver.setOpaqueBody).toBe('function');
    expect(typeof store.viewportObserver.toggleOpaqueBody).toBe('function');
    expect(typeof store.viewportObserver.setCameraPreset).toBe('function');
    expect(typeof store.viewportObserver.setCameraProjection).toBe('function');
    expect(typeof store.viewportObserver.setViewportState).toBe('function');

    // Peer sweep controller & shared workstation lifecycle
    expect(typeof store.sweep.startSweep).toBe('function');
    expect(typeof store.setWorkspaceMode).toBe('function');
    expect(typeof store.setLeftBenchMode).toBe('function');
    expect(typeof store.bootWorker).toBe('function');
    expect(typeof store.markShellMounted).toBe('function');
    expect(typeof store.runSelfTests).toBe('function');
    expect(typeof store.exportPoster).toBe('function');
    expect(typeof store.dispose).toBe('function');
  });

  it('registers all 11 SubsystemIds and maps every subsystem to a warm-white sketch plate', () => {
    expect(SUBSYSTEM_IDS).toHaveLength(11);
    expect(Object.keys(SUBSYSTEM_REGISTRY)).toHaveLength(11);
    expect(SKETCH_PLATE_LIST).toHaveLength(11);
    expect(SKETCH_PLATE_PALETTE.paper).toBe('#FAF8F2');

    const drawingCodes = new Set<string>();
    for (const id of SUBSYSTEM_IDS) {
      const plate = SKETCH_PLATE_REGISTRY[id];
      expect(plate).toBeDefined();
      expect(plate.subsystemId).toBe(id);
      expect(plate.placeholder.paperColor).toBe('#FAF8F2');
      expect(plate.placeholder.highlightGeometry.length).toBeGreaterThan(0);
      expect(plate.placeholder.forceArrows.length).toBeGreaterThan(0);
      expect(drawingCodes.has(plate.drawingCode)).toBe(false);
      drawingCodes.add(plate.drawingCode);
    }

    const store = createWorkstationStore({ storage: new MemoryStorage() });
    activeStores.push(store);
    expect(store.setupTabs.availableSubsystems.map((s) => s.id)).toEqual([...SUBSYSTEM_IDS]);
  });

  it('provides independent built-in Vehicle Tuning and Excitation Program preset libraries', () => {
    expect(BUILTIN_VEHICLE_PRESETS.length).toBeGreaterThanOrEqual(4);
    expect(BUILTIN_EXCITATION_PRESETS.length).toBeGreaterThanOrEqual(4);

    const vehicleIds = new Set(BUILTIN_VEHICLE_PRESETS.map((p) => p.id));
    const excIds = new Set(BUILTIN_EXCITATION_PRESETS.map((p) => p.id));
    expect(vehicleIds.size).toBe(BUILTIN_VEHICLE_PRESETS.length);
    expect(excIds.size).toBe(BUILTIN_EXCITATION_PRESETS.length);

    for (const preset of BUILTIN_EXCITATION_PRESETS) {
      // v0.9.0 desktop workstation canonicalizes venue to the single rolling-drum 7-post rig.
      expect(preset.condition.venue).toBe('rig');
    }

    const store = createWorkstationStore({ storage: new MemoryStorage() });
    activeStores.push(store);
    expect(store.setupTabs.presets().length).toBe(BUILTIN_VEHICLE_PRESETS.length);
    expect(store.excitationTabs.presets().length).toBe(BUILTIN_EXCITATION_PRESETS.length);

    const subId: SubsystemId = 'frontTorsion';
    store.setupTabs.openTab(subId);
    expect(store.setupTabs.openTabs()).toContain(subId);
    expect(store.setupTabs.activeSketchPlate()?.subsystemId).toBe(subId);
  });

  it('defers PWA Service Worker registration strictly after fs01-app-ready', async () => {
    const registerMock = vi.fn().mockResolvedValue({ scope: '/', active: null });
    const listeners = new Map<string, Array<() => void>>();
    let appReady = false;
    const windowTarget: NonNullable<DeferredSwRegistrationOptions['windowTarget']> = {
      addEventListener(type: string, listener: () => void) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener(type: string, listener: () => void) {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter((fn) => fn !== listener));
      },
      requestIdleCallback: (cb: () => void) => { cb(); return 1; },
      cancelIdleCallback: () => undefined,
      get __FS01_BOOT__() {
        return appReady ? { appReadyMs: 120 } : { appReadyMs: null };
      },
    };

    const handle = scheduleDeferredServiceWorkerRegistration({
      env: {
        protocol: 'https:',
        hostname: 'fs01.local',
        hasTauriInternals: false,
        isSecureContext: true,
        hasServiceWorkerApi: true,
      },
      windowTarget,
      serviceWorker: { register: registerMock },
      setTimeoutFn: ((cb: () => void) => { cb(); return 1 as unknown as ReturnType<typeof setTimeout>; }) as typeof setTimeout,
      clearTimeoutFn: (() => undefined) as typeof clearTimeout,
    });

    expect(registerMock).not.toHaveBeenCalled();
    expect(handle.getSnapshot().state).toBe('waiting-app-ready');
    appReady = true;
    for (const fn of listeners.get('fs01-app-ready') ?? []) fn();
    await Promise.resolve();
    expect(registerMock).toHaveBeenCalledTimes(1);
    handle.dispose();
  });

  it('enforces v0.10.0 SteadyTrim play disable, manual autoSolve=false dirty state, multi-preset focus, imported clone/exit, and clearProgram', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createSyntheticEpisodeHost(),
      autoStart: false,
    });
    activeStores.push(store);

    await store.bootWorker();
    expect(store.physicsEpisode.mode()).toBe('steady_trim');
    expect(store.physicsEpisode.status()).toBe('ready');
    expect(store.physicsEpisode.isDirty()).toBe(false);
    expect(store.transport.durationS()).toBe(0);

    // SteadyTrim: play() must remain strictly paused.
    store.transport.play();
    expect(store.transport.playState()).toBe('paused');

    // Manual mode (`autoSolve = false`): editing inputs marks dirty without auto-solving until solveNow().
    store.physicsEpisode.setAutoSolve(false);
    expect(store.physicsEpisode.autoSolve()).toBe(false);
    await store.excitationTabs.applyPreset(BUILTIN_EXCITATION_PRESETS[0]!.id, { autoInject: false });
    expect(store.physicsEpisode.isDirty()).toBe(true);
    expect(store.physicsEpisode.status()).toBe('dirty');

    await store.physicsEpisode.solveNow({ resetCursor: true, autoPlay: false });
    expect(store.physicsEpisode.isDirty()).toBe(false);
    expect(store.physicsEpisode.status()).toBe('ready');
    expect(store.physicsEpisode.mode()).toBe('dynamic');
    expect(store.transport.durationS()).toBeCloseTo(1.0, 5);

    // Transport controls: step, loop, playbackRate, resetToStart.
    store.transport.step(5);
    expect(store.transport.cursorSampleIndex()).toBe(5);
    expect(store.transport.cursorTimeS()).toBeCloseTo(0.05, 5);
    store.transport.setLoop(true);
    expect(store.transport.loop()).toBe(true);
    const nextRate = store.transport.cyclePlaybackRate();
    expect(nextRate).not.toBe(1);
    store.transport.resetToStart();
    expect(store.transport.cursorSampleIndex()).toBe(0);

    // Multi-preset compare: tracks.length >= 2 & focus track switcher + exit compare.
    const compareIds = BUILTIN_VEHICLE_PRESETS.slice(0, 3).map((p) => p.id);
    await store.oscilloscopeStack.runPresetCompare(compareIds);
    expect(store.physicsEpisode.tracks().length).toBe(3);
    expect(store.transport.focusTrackId()).toBe(compareIds[0]);
    store.transport.setFocusTrack(compareIds[2]!);
    expect(store.transport.focusTrackId()).toBe(compareIds[2]);
    store.oscilloscopeStack.clearPresetCompare();
    await new Promise((r) => setTimeout(r, 20));
    expect(store.physicsEpisode.tracks().length).toBe(1);

    // Imported file mode -> exitImportedFile() and cloneImportedToEditable().
    const fakeReplay = new TextEncoder().encode('FS01RPL5-CONTRACT-TEST');
    await store.oscilloscopeStack.importReplayFile(fakeReplay, 'test-lap.fs01replay');
    expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
    expect(store.physicsEpisode.importedFileName()).toBe('test-lap.fs01replay');
    await store.physicsEpisode.exitImportedFile();
    expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');

    await store.oscilloscopeStack.importReplayFile(fakeReplay, 'clone-lap.fs01replay');
    expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
    await store.physicsEpisode.cloneImportedToEditable();
    expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
    expect(store.setupTabs.setup().wheelRateF).toBe(192);

    // clearProgram() returns to SteadyTrim (T=0, paused).
    store.physicsEpisode.setAutoSolve(true);
    await store.excitationTabs.clearProgram();
    expect(store.physicsEpisode.mode()).toBe('steady_trim');
    expect(store.transport.durationS()).toBe(0);
    expect(store.transport.playState()).toBe('paused');

    // ViewportObserver X-ray toggle & front camera preset.
    expect(store.viewportObserver.opaqueBody()).toBe(true);
    store.viewportObserver.setOpaqueBody(false);
    expect(store.viewportObserver.opaqueBody()).toBe(false);
    store.viewportObserver.setCameraPreset('front');
    expect(store.viewportObserver.cameraPreset()).toBe('front');
  });
});
