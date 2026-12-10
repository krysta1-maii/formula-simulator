import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  PLAYBACK_RATES,
  SUBSYSTEM_IDS,
  SUBSYSTEM_REGISTRY,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  hasActiveExcitation,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type PhysicsInputV1,
  type SubsystemId,
} from '@fs01/protocol';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  SKETCH_PLATE_LIST,
  SKETCH_PLATE_PALETTE,
  SKETCH_PLATE_REGISTRY,
} from '../src/domain/workstation';
import {
  scheduleDeferredServiceWorkerRegistration,
  type DeferredSwRegistrationOptions,
} from '../src/platform/pwa/register';

function createSyntheticEpisodeHost(): EpisodeSolverHost {
  const buildTrack = (
    id: string,
    label: string,
    input: PhysicsInputV1,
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
      activeExcitationDurationS: sampleCount > 1 ? 0.6 : 0,
      totalDurationS: sampleCount > 1 ? (sampleCount - 1) * 0.01 : 0,
      terminationKind: sampleCount > 1 ? ('settled' as const) : ('steady_point' as const),
      settlingTimeS: sampleCount > 1 ? 0.85 : null,
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      geometrySnapshot: {
        ...compileTrackGeometrySnapshot(input),
        inputSnapshot: input,
      },
      staticFeatures: null,
      summary: null,
      framesF64,
      telemetryF64,
    };
  };

  return {
    backendKind: 'custom',
    evaluateFeasibilitySync: () => ({
      feasible: true,
      violations: [],
      slices: [],
      evalDurationMs: 0.1,
    }),
    async solve(request: EpisodeSolveRequest) {
      const dynamic = hasActiveExcitation(request.excitation);
      const count = dynamic ? 101 : 1;
      const bundle: EpisodeBundleV2 = {
        version: 2,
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
          buildTrack(
            tr.id,
            tr.label,
            {
              vehicle: tr.vehicle,
              setup: tr.setup,
              boundary: request.boundary,
              excitation: request.excitation,
            },
            count,
          ),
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
      const def = createDefaultPhysicsInputV1();
      const importedInput: PhysicsInputV1 = {
        ...def,
        setup: { ...def.setup, torsionRateF: 2150 },
      };
      const bundle: EpisodeBundleV2 = {
        version: 2,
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
          buildTrack('imported', request.fileName ?? 'Imported', importedInput, 81),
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

describe('v0.11.0 WorkstationStore lightweight contract', () => {
  it('exposes the 3 orthogonal state machines + flat overlays + unified viewport without legacy duplicates', () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createSyntheticEpisodeHost(),
      autoStart: false,
    });
    activeStores.push(store);

    expect(typeof store.physics.commitInput).toBe('function');
    expect(typeof store.physics.patchSetup).toBe('function');
    expect(typeof store.physics.patchBoundary).toBe('function');
    expect(typeof store.physics.patchExcitation).toBe('function');
    expect(typeof store.physics.cancelSolve).toBe('function');
    expect(typeof store.physics.cloneImportedToEditable).toBe('function');
    expect(typeof store.physics.exitImportedFile).toBe('function');
    expect(store.physics.sourceKind()).toBe('live-experiment');

    expect(typeof store.playback.play).toBe('function');
    expect(typeof store.playback.pause).toBe('function');
    expect(typeof store.playback.togglePlay).toBe('function');
    expect(typeof store.playback.resetToStart).toBe('function');
    expect(typeof store.playback.step).toBe('function');
    expect(typeof store.playback.seekTime).toBe('function');
    expect(typeof store.playback.seekAndPause).toBe('function');
    expect(typeof store.playback.setLoop).toBe('function');
    expect(typeof store.playback.setRate).toBe('function');
    expect(typeof store.playback.setFocusTrack).toBe('function');
    expect(store.playback.mode()).toBe('paused');

    expect(typeof store.camera.driveToAnchor).toBe('function');
    expect(typeof store.camera.setProjection).toBe('function');
    expect(typeof store.camera.getAnchorState).toBe('function');
    expect(typeof store.camera.reset).toBe('function');

    expect(typeof store.overlays.setOverlay).toBe('function');
    expect(typeof store.overlays.toggleOverlay).toBe('function');
    expect(typeof store.overlays.patchOverlays).toBe('function');
    expect(typeof store.overlays.resetOverlays).toBe('function');
    expect(store.overlays.overlays().opaqueBody).toBe(true);

    expect(typeof store.viewport.mountViewport).toBe('function');
    expect(typeof store.viewport.hoverAt).toBe('function');
    expect(typeof store.viewport.pickAt).toBe('function');
    expect(typeof store.viewport.setGraphicsPreset).toBe('function');
    expect(typeof store.viewport.updateGraphicsSettings).toBe('function');
    expect(store.viewport.camera).toBe(store.camera);
    expect(store.viewport.overlays).toBe(store.overlays);

    expect(typeof store.setupTabs.openTab).toBe('function');
    expect(typeof store.setupTabs.closeTab).toBe('function');
    expect(typeof store.setupTabs.applyPreset).toBe('function');
    expect(typeof store.setupTabs.savePreset).toBe('function');
    expect(typeof store.setupTabs.getSketchPlate).toBe('function');

    expect(typeof store.excitationTabs.updateBoundary).toBe('function');
    expect(typeof store.excitationTabs.openDimension).toBe('function');
    expect(typeof store.excitationTabs.applyPreset).toBe('function');
    expect(typeof store.excitationTabs.clearExcitation).toBe('function');

    expect(typeof store.oscilloscopeStack.addLane).toBe('function');
    expect(typeof store.oscilloscopeStack.removeLane).toBe('function');
    expect(typeof store.oscilloscopeStack.setComparePresetIds).toBe('function');
    expect(typeof store.oscilloscopeStack.jumpToFlag).toBe('function');
    expect(typeof store.oscilloscopeStack.setBottomWidgetMode).toBe('function');

    expect(typeof store.sweep.startSweep).toBe('function');
    expect(typeof store.setWorkspaceMode).toBe('function');
    expect(typeof store.setLeftBenchMode).toBe('function');
    expect(typeof store.bootWorker).toBe('function');
    expect(typeof store.markShellMounted).toBe('function');
    expect(typeof store.runSelfTests).toBe('function');
    expect(typeof store.exportPoster).toBe('function');
    expect(typeof store.dispose).toBe('function');

    const raw = store as unknown as Record<string, unknown>;
    expect('rigViewport' in raw).toBe(false);
    expect('viewportObserver' in raw).toBe(false);
    expect('running' in raw).toBe(false);
    expect('simTime' in raw).toBe(false);
    expect('playbackRate' in raw).toBe(false);
    expect('frozenAtFlag' in raw).toBe(false);
    expect('autoSolve' in (store.physics as unknown as Record<string, unknown>)).toBe(false);
    expect('isDirty' in (store.physics as unknown as Record<string, unknown>)).toBe(false);
    expect('solveNow' in (store.physics as unknown as Record<string, unknown>)).toBe(false);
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

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createSyntheticEpisodeHost(),
      autoStart: false,
    });
    activeStores.push(store);
    expect(store.setupTabs.availableSubsystems.map((s) => s.id)).toEqual([...SUBSYSTEM_IDS]);
  });

  it('provides independent built-in Vehicle Tuning and Excitation Program preset libraries', () => {
    expect(BUILTIN_VEHICLE_PRESETS.length).toBeGreaterThanOrEqual(5);
    expect(BUILTIN_EXCITATION_PRESETS.length).toBeGreaterThanOrEqual(5);

    const vehicleIds = new Set(BUILTIN_VEHICLE_PRESETS.map((p) => p.id));
    const excIds = new Set(BUILTIN_EXCITATION_PRESETS.map((p) => p.id));
    expect(vehicleIds.size).toBe(BUILTIN_VEHICLE_PRESETS.length);
    expect(excIds.size).toBe(BUILTIN_EXCITATION_PRESETS.length);

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createSyntheticEpisodeHost(),
      autoStart: false,
    });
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

  it('enforces SteadyTrim T=0 play collapse, multi-preset focus, imported FS01RPL6 clone/exit, clearExcitation, and cross-machine isolation', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createSyntheticEpisodeHost(),
      autoStart: false,
    });
    activeStores.push(store);

    await store.bootWorker();
    expect(store.physics.mode()).toBe('steady_trim');
    expect(store.physics.status()).toBe('ready');
    expect(store.playback.durationS()).toBe(0);

    expect(store.playback.play()).toBe(false);
    expect(store.playback.mode()).toBe('paused');

    store.excitationTabs.applyPreset(BUILTIN_EXCITATION_PRESETS[0]!.id);
    await vi.waitFor(() => {
      expect(store.physics.mode()).toBe('dynamic');
      expect(store.physics.status()).toBe('ready');
    });
    expect(store.playback.durationS()).toBeCloseTo(1.0, 5);

    store.playback.pause();
    store.playback.resetToStart();
    store.playback.step(5);
    expect(store.playback.cursorSampleIndex()).toBe(5);
    expect(store.playback.cursorTimeS()).toBeCloseTo(0.05, 5);
    store.playback.setLoop(true);
    expect(store.playback.loop()).toBe(true);
    store.playback.setRate(PLAYBACK_RATES[4]);
    expect(store.playback.rate()).toBe(2);
    store.playback.resetToStart();
    expect(store.playback.cursorSampleIndex()).toBe(0);

    const compareIds = BUILTIN_VEHICLE_PRESETS.slice(0, 3).map((p) => p.id);
    store.oscilloscopeStack.setComparePresetIds(compareIds);
    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(3);
    });
    expect(store.playback.focusTrackId()).toBe(compareIds[0]);
    store.playback.setFocusTrack(compareIds[2]!);
    expect(store.playback.focusTrackId()).toBe(compareIds[2]);
    store.oscilloscopeStack.clearPresetCompare();
    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(1);
    });

    const fakeReplay = new TextEncoder().encode('FS01RPL6-CONTRACT-TEST');
    await store.oscilloscopeStack.importReplayFile(fakeReplay, 'test-lap.fs01replay');
    expect(store.physics.sourceKind()).toBe('imported-file');
    expect(store.physics.importedFileName()).toBe('test-lap.fs01replay');
    store.physics.exitImportedFile();
    expect(store.physics.sourceKind()).toBe('live-experiment');

    await store.oscilloscopeStack.importReplayFile(fakeReplay, 'clone-lap.fs01replay');
    expect(store.physics.sourceKind()).toBe('imported-file');
    store.physics.cloneImportedToEditable();
    expect(store.physics.sourceKind()).toBe('live-experiment');
    expect(store.setupTabs.setup().torsionRateF).toBe(2150);

    store.excitationTabs.clearExcitation();
    await vi.waitFor(() => {
      expect(store.physics.mode()).toBe('steady_trim');
    });
    expect(store.playback.durationS()).toBe(0);
    expect(store.playback.mode()).toBe('paused');

    const poseBeforeOverlay = store.camera.poseSnapshot();
    expect(store.overlays.overlays().opaqueBody).toBe(true);
    expect(store.overlays.overlays().opaqueWheels).toBe(true);
    store.overlays.setOverlay('opaqueBody', false);
    store.overlays.setOverlay('opaqueWheels', false);
    expect(store.overlays.overlays().opaqueBody).toBe(false);
    expect(store.overlays.overlays().opaqueWheels).toBe(false);
    expect(store.camera.poseSnapshot()).toEqual(poseBeforeOverlay);

    const overlaysBeforeSeek = store.overlays.overlays();
    store.oscilloscopeStack.jumpToFlag(asSimTimeSec(0));
    expect(store.overlays.overlays()).toEqual(overlaysBeforeSeek);
  });
});
