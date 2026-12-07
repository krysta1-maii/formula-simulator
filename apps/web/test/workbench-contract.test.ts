import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SUBSYSTEM_IDS,
  SUBSYSTEM_REGISTRY,
  type SubsystemId,
} from '@fs01/protocol';
import { createWorkstationStore } from '../src/app/composition/workstation';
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
});
