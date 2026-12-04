import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS, PhysicsWorkerClient, type WorkerEndpoint,
} from '@fs01/protocol';
import type { ProjectedScreenPoint, RendererEngine } from '@fs01/renderer';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { createWorkbenchStore } from '../src/app/composition/workbench';
import { PLAYBACK_RATES, STORAGE_KEYS } from '../src/domain/persistence/defaults';
import type { StorageLike } from '../src/domain/persistence/storage';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  failWriteKeys = new Set<string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void {
    if (this.failWriteKeys.has(key)) throw new Error(`Simulated write failure on ${key}`);
    this.data.set(key, value);
  }
  removeItem(key: string): void { this.data.delete(key); }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function createConnectedClient(): {
  client: PhysicsWorkerClient;
  runtime: PhysicsWorkerRuntime;
  adapter: ReturnType<typeof createWasmPhysicsAdapter>;
  close(): Promise<void>;
} {
  const channel = new MessageChannel();
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
      channel.port2.postMessage(message, transfer as ArrayBuffer[]);
    },
  };
  const clientEndpoint: WorkerEndpoint = {
    onmessage: null, onerror: null, onmessageerror: null,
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
    crossOriginIsolated: false,
    requestTimeoutMs: 15_000,
  });

  return {
    client,
    runtime,
    adapter,
    async close() {
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe('SolidJS workbench store with real WASM Worker', () => {
  it('boots worker, fires shell-ready, handles presets/restore/self-tests/rates/responsive panels and fast telemetry sync', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      const ready = await store.bootWorker();
      expect(store.shellReady()).toBe(true);
      expect(store.getBootMilestones().shellReadyMs).not.toBeNull();
      expect(store.staticFeatures()?.levelLoads).toHaveLength(4);
      expect(store.transportMode()).toBe(ready.transport);

      // 30-item self-test modal via Worker on default baseline config.
      const report = await store.runSelfTests();
      expect(report).not.toBeNull();
      expect(report?.passed).toBe(30);
      expect(report?.allPass).toBe(true);
      expect(store.selfTestOpen()).toBe(true);
      store.closeSelfTestModal();
      expect(store.selfTestOpen()).toBe(false);

      // All 6 playback rates.
      for (const rate of PLAYBACK_RATES) {
        await store.setPlaybackRate(rate);
        expect(store.playbackRate()).toBe(rate);
        expect(conn.adapter.getPlaybackRate()).toBe(rate);
      }

      // Persist a custom user setup first.
      await store.updateSetup({ rideHeightF: 33, aeroLevel: 55 });
      expect(store.setup().rideHeightF).toBe(33);
      const savedBeforePreset = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(savedBeforePreset.setup.rideHeightF).toBe(33);

      // Trigger aeroHighSpeedKerb -> non-destructive temporary preset override.
      await store.triggerExcitationPreset('aeroHighSpeedKerb');
      expect(store.tempPreset()).not.toBeNull();
      expect(store.setup().rideHeightF).toBe(24);
      expect(store.setup().aeroLevel).toBe(80);
      // Persisted garage setup MUST stay untouched during temporary preset!
      const persistedDuringPreset = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(persistedDuringPreset.setup.rideHeightF).toBe(33);
      expect(persistedDuringPreset.setup.aeroLevel).toBe(55);

      // Restore user's original garage setup.
      await store.restoreTempPreset();
      expect(store.tempPreset()).toBeNull();
      expect(store.setup().rideHeightF).toBe(33);
      expect(store.setup().aeroLevel).toBe(55);

      // JSON setup export / import round-trip.
      const exportedJson = store.exportSetupJson(false);
      await store.updateSetup({ wheelRateF: 250 });
      expect(store.setup().wheelRateF).toBe(250);
      await store.importSetupJson(exportedJson);
      expect(store.setup().wheelRateF).toBe(store.defaults.setup.wheelRateF);
      expect(store.setup().rideHeightF).toBe(33);

      // Responsive layout: 1280px mutually exclusive panels & <=980px mobile drawer.
      store.updateViewportWidth(1280);
      expect(store.isExclusivePanelLayout()).toBe(true);
      store.setLeftPanelOpen(true);
      expect(store.leftPanelOpen()).toBe(true);
      expect(store.rightPanelOpen()).toBe(false);
      store.setRightPanelOpen(true);
      expect(store.rightPanelOpen()).toBe(true);
      expect(store.leftPanelOpen()).toBe(false);

      store.updateViewportWidth(800);
      expect(store.isMobileLayout()).toBe(true);
      store.toggleLeftPanel();
      expect(store.mobileDrawerOpen()).toBe(true);
      expect(store.mobileDrawerSide()).toBe('left');
      store.toggleRightPanel();
      expect(store.mobileDrawerOpen()).toBe(true);
      expect(store.mobileDrawerSide()).toBe('right');

      // Zero-alloc telemetry signal sync performance check (30 warmup + 300 frames).
      const core = new Float64Array(144);
      const ext = new Float64Array(30);
      for (let i = 0; i < 330; i += 1) {
        conn.adapter.advance(1 / 60);
        const seq = Number(conn.adapter.exportFrame(core, ext, i + 1) ?? i + 1);
        store.syncTelemetryFromBuffers(core, ext, seq, core[CORE_FRAME_OFFSETS.sim_time]!);
      }
      const timing = store.getTelemetryTimingSummary();
      expect(timing.count).toBeGreaterThanOrEqual(300);
      expect(timing.medianMs).toBeLessThan(2.0); // Node/vitest loose sanity; browser gate verifies <=0.15ms
      expect(store.telemetry.frameSeq()).toBeGreaterThan(0);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('R4-F01: reads pitchDeg from euler_deg[1] (not yaw) and heaveMm directly from body_pos[1]*1000', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      autoStart: false,
    });

    try {
      await store.bootWorker();

      // 1. Resting static equilibrium from real WASM must show ~0 mm heave (NOT -300 mm).
      const core = new Float64Array(144);
      const ext = new Float64Array(30);
      conn.adapter.advance(1 / 60);
      const seq = Number(conn.adapter.exportFrame(core, ext, 1) ?? 1);
      store.syncTelemetryFromBuffers(core, ext, seq, core[CORE_FRAME_OFFSETS.sim_time]!);
      expect(Math.abs(store.telemetry.heaveMm())).toBeLessThan(5);
      expect(store.telemetry.heaveMm()).toBeCloseTo(core[CORE_FRAME_OFFSETS.body_pos + 1]! * 1000, 6);

      // 2. Explicit distinct roll/pitch/yaw & body_pos[1] must map 1:1 without yaw bleed or -300 offset.
      core[CORE_FRAME_OFFSETS.body_pos + 1] = 0.0125; // +12.5 mm
      ext[FRAME_EXTENSION_OFFSETS.euler_deg] = 1.75; // roll
      ext[FRAME_EXTENSION_OFFSETS.euler_deg + 1] = -2.4; // pitch
      ext[FRAME_EXTENSION_OFFSETS.euler_deg + 2] = 37.5; // yaw
      store.syncTelemetryFromBuffers(core, ext, seq + 1, 0.5);
      expect(store.telemetry.heaveMm()).toBeCloseTo(12.5, 6);
      expect(store.telemetry.rollDeg()).toBeCloseTo(1.75, 6);
      expect(store.telemetry.pitchDeg()).toBeCloseTo(-2.4, 6);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 20_000);

  it('R4-F10: bootWorker catches worker init/factory failures and populates bootError', async () => {
    const storage = new MemoryStorage();
    const store = createWorkbenchStore({
      storage,
      clientFactory: () => ({
        isReady: false,
        init: async () => {
          throw new Error('WASM worker boot boom');
        },
        dispose: async () => {},
      } as unknown as PhysicsWorkerClient),
      autoStart: false,
    });

    try {
      await store.bootWorker().catch(() => {});
      expect(store.bootError()).toContain('WASM worker boot boom');
    } finally {
      await store.dispose();
    }
  });

  it('R4-F11: isolates localStorage during tempPreset across edits and merges consecutive preset overrides', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      autoStart: false,
      maneuverSetupPresets: {
        aeroHighSpeedKerb: {
          rideHeightF: 24,
          aeroLevel: 80,
        },
        aeroHeavyBrake: {
          aeroLevel: 92,
          brakeBias: 61,
        },
      },
    });

    try {
      await store.bootWorker();
      await store.updateSetup({ rideHeightF: 34, aeroLevel: 55, brakeBias: 54 });
      const persistedBefore = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(persistedBefore.setup.rideHeightF).toBe(34);
      expect(persistedBefore.setup.aeroLevel).toBe(55);
      expect(persistedBefore.setup.brakeBias).toBe(54);

      // 1. Trigger first temporary maneuver preset.
      await store.triggerExcitationPreset('aeroHighSpeedKerb');
      expect(store.tempPreset()?.kind).toBe('aeroHighSpeedKerb');
      expect(store.setup().rideHeightF).toBe(24);
      expect(store.setup().aeroLevel).toBe(80);

      // 2. Manual edits during tempPreset MUST NOT leak temporary overrides into fs01.rig.setup.v3.
      await store.updateSetup({ wheelRateF: 210 });
      await store.updateSpec({ dryMass: 820 });
      await store.applyChassisPreset('lightweight');
      const persistedDuring = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(persistedDuring.setup.rideHeightF).toBe(34);
      expect(persistedDuring.setup.aeroLevel).toBe(55);
      expect(persistedDuring.setup.wheelRateF).toBe(persistedBefore.setup.wheelRateF);
      expect(persistedDuring.spec.dryMass).toBe(persistedBefore.spec.dryMass);

      // 3. Trigger a second maneuver preset with overlapping + new override keys -> merges savedSetup & updates label.
      await store.triggerExcitationPreset('aeroHeavyBrake');
      expect(store.tempPreset()?.kind).toBe('aeroHeavyBrake');
      expect(store.tempPreset()?.label).toContain('300');
      expect(store.tempPreset()?.savedSetup.rideHeightF).toBe(34);
      expect(store.tempPreset()?.savedSetup.aeroLevel).toBe(55);
      expect(store.tempPreset()?.savedSetup.brakeBias).toBe(54);
      expect(store.setup().aeroLevel).toBe(92);
      expect(store.setup().brakeBias).toBe(61);

      // 4. Restore recovers all originally saved keys and persists cleanly.
      await store.restoreTempPreset();
      expect(store.tempPreset()).toBeNull();
      expect(store.setup().rideHeightF).toBe(34);
      expect(store.setup().aeroLevel).toBe(55);
      expect(store.setup().brakeBias).toBe(54);
      const persistedAfterRestore = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(persistedAfterRestore.setup.rideHeightF).toBe(34);
      expect(persistedAfterRestore.setup.aeroLevel).toBe(55);
      expect(persistedAfterRestore.setup.brakeBias).toBe(54);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('R4-F12: bounds User Timing marks/measures, supports resetTelemetryTiming, and stops redundant paused sync', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      store.resetTelemetryTiming();

      const core = new Float64Array(144);
      const ext = new Float64Array(30);
      core[CORE_FRAME_OFFSETS.solver_flags] = 64;
      for (let i = 0; i < 650; i += 1) {
        store.syncTelemetryFromBuffers(core, ext, i + 1, i * 0.016);
      }

      // Marks must be cleared immediately and measures strictly capped (<= 400).
      expect(performance.getEntriesByName('fs01-ui-telemetry-start').length).toBe(0);
      expect(performance.getEntriesByName('fs01-ui-telemetry-end').length).toBe(0);
      expect(performance.getEntriesByName('fs01-ui-telemetry').length).toBeLessThanOrEqual(400);
      expect(store.getTelemetryTimingSummary().count).toBe(600);

      // Pause and verify repeated pullLatestFrame(false) with no new frame does NOT resync.
      await store.pause();
      store.resetTelemetryTiming();
      expect(performance.getEntriesByName('fs01-ui-telemetry').length).toBe(0);
      expect(store.getTelemetryTimingSummary().count).toBe(0);

      // Sync once to pull current frame, then verify subsequent paused polls do not resync.
      const latestBufsBefore = store.getLatestFrameBuffers();
      expect(latestBufsBefore).toBeNull(); // no frame pulled from client yet in headless test
      await store.stepFrame('forward'); // steps +10ms and calls pullLatestFrame(true)
      const countAfterStep = store.getTelemetryTimingSummary().count;
      expect(countAfterStep).toBeGreaterThanOrEqual(1);
      expect(store.getLatestFrameBuffers()?.core).toHaveLength(144);
      expect(store.getLatestFrameBuffers()?.extension).toHaveLength(30);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 20_000);

  it('R4-F13, R4-F25, R4-F35, R4-F36, P3: mutex screenshot, WebGPU fallback probe, road-frame CG projection, persistence/backend sync & remount cleanup', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();

    let renderResolve: ((stats: any) => void) | null = null;
    const events: string[] = [];
    const roadProjectCalls: Array<[number, number, number]> = [];
    const worldProjectCalls: Array<[number, number, number]> = [];
    let disposedCount = 0;
    const setRenderBackendCalls: string[] = [];
    const capturedCanvases: Array<{ width: number; height: number }> = [];

    const createMockEngine = (backend: 'webgpu' | 'webgl2'): RendererEngine => {
      const mockEngine = {
        renderer: backend === 'webgpu'
          ? {
              backend: {
                adapter: {
                  isFallbackAdapter: true,
                  info: { vendor: 'google', architecture: 'swiftshader', description: 'SwiftShader Device' },
                },
              },
            }
          : {},
        getActiveBackend: () => backend,
        getCanvas: () => ({
          getContext: () => {
            if (backend === 'webgpu') {
              throw new Error('Should not probe webgl2 on a WebGPU canvas');
            }
            return null;
          },
        }),
        applyConfig: vi.fn(),
        applyView: vi.fn(),
        setQualityPreset: vi.fn(),
        setRenderBackend: vi.fn(async (next: string) => {
          setRenderBackendCalls.push(next);
          return next === 'webgl2' ? 'webgl2' : 'webgpu';
        }),
        resize: vi.fn(),
        getFx: () => ({ reset: vi.fn() }),
        cameraController: {
          projection: 'perspective',
          setMode: vi.fn(),
          setPreset: vi.fn(),
          setDragging: vi.fn(),
          panBy: vi.fn(),
          orbitBy: vi.fn(),
          zoomAt: vi.fn(),
        },
        projectRoadToScreen: vi.fn((pt: readonly [number, number, number], out: ProjectedScreenPoint) => {
          roadProjectCalls.push([pt[0], pt[1], pt[2]]);
          out.x = 120;
          out.y = 80;
          out.z = 0.5;
          out.visible = true;
          return out;
        }),
        projectWorldToScreen: vi.fn((pt: readonly [number, number, number], out: ProjectedScreenPoint) => {
          worldProjectCalls.push([pt[0], pt[1], pt[2]]);
          out.visible = true;
          return out;
        }),
        renderFrame: vi.fn(() => {
          events.push('renderFrame:start');
          return new Promise((resolve) => {
            renderResolve = (stats) => {
              events.push('renderFrame:end');
              resolve(stats);
            };
          });
        }),
        captureFrameCanvas: vi.fn(async () => {
          events.push('captureFrameCanvas');
          const c = { width: 640, height: 360 };
          capturedCanvases.push(c);
          return c as unknown as HTMLCanvasElement;
        }),
        dispose: vi.fn(() => {
          disposedCount += 1;
        }),
      };
      return mockEngine as unknown as RendererEngine;
    };

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const container = {
      clientWidth: 1280,
      clientHeight: 720,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    } as unknown as HTMLElement;

    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      rendererFactory: async () => createMockEngine('webgpu'),
      autoStart: false,
    });

    try {
      store.markShellMounted();
      await store.bootWorker();
      await store.mountViewport(container);

      // R4-F25: WebGPU software fallback detected via adapter without touching canvas.getContext('webgl2').
      expect(store.getBootMilestones().backend).toBe('webgpu');
      expect(store.getBootMilestones().deferredNoHwGpu).toBe(true);
      expect(store.getBootMilestones().gpuAdapterInfo).toContain('swiftshader');

      // Enable showLabels and trigger one rAF so renderFrame starts, then concurrently call exportScreenshot.
      store.updateView({ showLabels: true });
      await store.stepFrame('forward');
      const nextRaf = rafCallbacks.shift();
      nextRaf?.(16);
      expect(events).toEqual(['renderFrame:start']);

      // Make document.createElement throw inside poster.ts so exportScreenshot rejects after captureFrameCanvas.
      vi.stubGlobal('document', {
        createElement: () => {
          throw new Error('Simulated poster canvas failure');
        },
      });
      const exportPromise = store.exportScreenshot(false);
      // Give microtasks a turn: captureFrameCanvas MUST NOT run while renderFrame is still in flight.
      await Promise.resolve();
      expect(events).toEqual(['renderFrame:start']);

      // Finish renderFrame -> updateLabels3D runs (R4-F35: CG uses projectRoadToScreen) and exportScreenshot proceeds.
      const finishRender = renderResolve as ((stats: unknown) => void) | null;
      finishRender?.({ drawCalls: 10 });
      await expect(exportPromise).rejects.toThrow('Simulated poster canvas failure');
      expect(events).toEqual(['renderFrame:start', 'renderFrame:end', 'captureFrameCanvas']);
      // R4-F13: captured canvas MUST be released in finally even when poster export throws!
      expect(capturedCanvases[0]!.width).toBe(0);
      expect(capturedCanvases[0]!.height).toBe(0);
      // R4-F35: CG + CoP + 4 corners all project via projectRoadToScreen, zero projectWorldToScreen calls!
      expect(roadProjectCalls.length).toBe(6);
      expect(worldProjectCalls.length).toBe(0);

      // R4-F12: while paused (!running()) with unchanged frameSeq, rAF ticks MUST NOT re-sync telemetry signals.
      expect(store.running()).toBe(false);
      const countBeforeIdleRafs = store.getTelemetryTimingSummary().count;
      rafCallbacks.shift()?.(32);
      rafCallbacks.shift()?.(48);
      expect(store.getTelemetryTimingSummary().count).toBe(countBeforeIdleRafs);

      // R4-F17: play(), togglePlayPause() (resume), and resetSimulation() invoke oscilloscope.clearCursor().
      const clearCursorSpy = vi.fn();
      const oscAny = store.oscilloscope as Record<string, unknown>;
      const origClearCursor = oscAny.clearCursor;
      oscAny.clearCursor = clearCursorSpy;
      try {
        await store.play();
        expect(clearCursorSpy).toHaveBeenCalledTimes(1);
        await store.togglePlayPause(); // running -> paused (should not clear)
        expect(clearCursorSpy).toHaveBeenCalledTimes(1);
        await store.togglePlayPause(); // paused -> running (must clear)
        expect(clearCursorSpy).toHaveBeenCalledTimes(2);
        await store.resetSimulation(); // reset (must clear)
        expect(clearCursorSpy).toHaveBeenCalledTimes(3);
      } finally {
        oscAny.clearCursor = origClearCursor;
      }

      // R4-F36: stale selfTestReport cleared on config edit.
      const report = await store.runSelfTests();
      expect(report?.allPass).toBe(true);
      expect(store.selfTestReport()).not.toBeNull();
      await store.updateSetup({ wheelRateF: 175 });
      expect(store.selfTestReport()).toBeNull();

      // R4-F36: stale warnings cleared on subsequent clean configure.
      const exportedWithWarn = JSON.parse(store.exportSetupJson(false));
      exportedWithWarn.spec.tireWidthF = 0.20; // clamped -> emits warning
      await store.importSetupJson(JSON.stringify(exportedWithWarn));
      expect(store.warnings().length).toBeGreaterThan(0);
      await store.updateSetup({ wheelRateF: 180 });
      expect(store.warnings()).toEqual([]);

      // P3: selectCameraPreset persists cameraMode='preset'.
      store.selectCameraMode('chase');
      expect(JSON.parse(storage.getItem(STORAGE_KEYS.viewV3)!).view.cameraMode).toBe('chase');
      store.selectCameraPreset('front');
      expect(JSON.parse(storage.getItem(STORAGE_KEYS.viewV3)!).view.cameraMode).toBe('preset');

      // R4-F36: importSetupJson & resetAllDefaults sync renderBackend on renderer.
      const exported = JSON.parse(store.exportSetupJson(false));
      exported.view.renderBackend = 'webgl2';
      await store.importSetupJson(JSON.stringify(exported));
      expect(setRenderBackendCalls).toContain('webgl2');
      await store.resetAllDefaults();
      expect(setRenderBackendCalls).toContain('auto');

      // R4-F36: persistence write failure surfaces persistenceError & toast instead of silent ignore.
      storage.failWriteKeys.add(STORAGE_KEYS.viewV3);
      store.updateView({ xray: true });
      expect(store.persistenceError()).toContain('view');
      storage.failWriteKeys.clear();

      // P3: remounting mountViewport disposes previous renderer, and unmountViewport disposes active renderer.
      expect(disposedCount).toBe(0);
      await store.mountViewport(container);
      expect(disposedCount).toBe(1);
      store.unmountViewport(container);
      expect(disposedCount).toBe(2);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('R4-F25 race guard: populates deferredNoHwGpu & gpuAdapterInfo before renderer binds to rAF / fires app-ready, and exports pullLatestFrame', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();

    let resolveAdapterInfo!: (info: Record<string, unknown>) => void;
    const adapterInfoPromise = new Promise<Record<string, unknown>>((resolve) => {
      resolveAdapterInfo = resolve;
    });
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    let renderFrameCalls = 0;
    const mockEngine = {
      renderer: {
        backend: {
          adapter: {
            isFallbackAdapter: false,
            requestAdapterInfo: () => adapterInfoPromise,
          },
        },
      },
      getActiveBackend: () => 'webgpu',
      getCanvas: () => ({ getContext: () => null }),
      applyConfig: vi.fn(),
      applyView: vi.fn(),
      setQualityPreset: vi.fn(),
      resize: vi.fn(),
      cameraController: {
        projection: 'perspective',
        setMode: vi.fn(),
        setPreset: vi.fn(),
        setDragging: vi.fn(),
        panBy: vi.fn(),
        orbitBy: vi.fn(),
        zoomAt: vi.fn(),
      },
      renderFrame: vi.fn(async () => {
        renderFrameCalls += 1;
        return { drawCalls: 1 };
      }),
      dispose: vi.fn(),
    } as unknown as RendererEngine;

    const container = {
      clientWidth: 1280,
      clientHeight: 720,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    } as unknown as HTMLElement;

    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      rendererFactory: async () => mockEngine,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      await store.bootWorker();
      expect(typeof store.pullLatestFrame).toBe('function');
      await store.stepFrame('forward');
      expect(store.pullLatestFrame(true)).toBe(true);

      // Start mountViewport; it suspends on async adapter.requestAdapterInfo().
      const mountPromise = store.mountViewport(container);
      await Promise.resolve();
      await Promise.resolve();

      // Fire rAF while GPU probe is still in flight: renderer MUST NOT run or fire app-ready yet!
      rafCallbacks.shift()?.(16);
      await Promise.resolve();
      expect(renderFrameCalls).toBe(0);
      expect(store.appReady()).toBe(false);
      expect(store.getBootMilestones().appReadyMs).toBeNull();

      // Now complete async adapter probe with SwiftShader info.
      resolveAdapterInfo({ vendor: 'google', architecture: 'swiftshader', description: 'SwiftShader Device' });
      await mountPromise;

      expect(store.getBootMilestones().deferredNoHwGpu).toBe(true);
      expect(store.getBootMilestones().gpuAdapterInfo).toContain('swiftshader');

      // Next rAF renders frame 1 and fires app-ready with deferredNoHwGpu ALREADY true!
      rafCallbacks.shift()?.(32);
      await Promise.resolve();
      await Promise.resolve();
      expect(renderFrameCalls).toBe(1);
      expect(store.appReady()).toBe(true);
      expect(store.getBootMilestones().appReadyMs).not.toBeNull();
      expect(store.getBootMilestones().deferredNoHwGpu).toBe(true);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 20_000);

  it('P2-6: rolls back optimistic spec/setup/condition on configure failure and serializes sweep applyCell through configQueue', async () => {
    const storage = new MemoryStorage();
    const events: string[] = [];
    let currentRev = { geometryRevision: 1, setupRevision: 1 };
    let resolveApply!: () => void;
    const applyGate = new Promise<void>((resolve) => {
      resolveApply = resolve;
    });
    let configureShouldFail = false;
    let lastConfigureSetupRev: number | null = null;

    const baseCfg = {
      spec: {
        chassisPreset: 'modern' as const,
        wheelbase: 3.6,
        trackFront: 1.62,
        trackRear: 1.56,
        wheelRadius: 0.36,
        tireWidthF: 0.305,
        tireWidthR: 0.405,
        dryMass: 798,
        inertiaScale: 1,
        maxDriveTorque: 12000,
        maxBrakeTorque: 26000,
        aeroRefClA: 3.85,
        aeroRefCdA: 1.15,
      },
      setup: {
        fuelMass: 55,
        frontWeightPct: 46,
        rideHeightF: 28,
        rideHeightR: 42,
        wheelRateF: 160,
        wheelRateR: 140,
        damperBumpF: 45,
        damperReboundF: 55,
        damperBumpR: 42,
        damperReboundR: 52,
        arbFront: 50,
        arbRear: 50,
        bumpGapF: 18,
        bumpGapR: 22,
        aeroLevel: 50,
        aeroBalance: 44,
        brakeBias: 56,
        tireCompound: 'C3' as const,
      },
      condition: {
        venue: 'rig' as const,
        regime: 'static' as const,
        speedKph: 0,
        speedHold: false,
        targetLatG: 0,
        slope: 0,
        bank: 0,
        roadGrip: 1.4,
      },
      input: {
        steerDeg: 0,
        steerHold: false,
        throttle: 0,
        brake: 0,
        excitationLoop: false,
        excitation: null,
      },
      view: {
        units: 'N' as const,
        cameraMode: 'preset' as const,
        qualityPreset: 'balanced' as const,
        renderBackend: 'auto' as const,
        playbackRate: 1 as const,
        xray: false,
        showLabels: false,
        showForces: true,
        showAero: true,
        showTires: true,
      },
    };

    const fakeClient = {
      isReady: true,
      async init() {
        return {
          protocolVersion: 5,
          sessionId: 'p2-6-test',
          transport: 'transferable',
          config: structuredClone(baseCfg),
          revisions: { ...currentRev },
          physicsConfigHash: 'p'.repeat(64),
          experimentConfigHash: 'e'.repeat(64),
          staticFeatures: null,
          warnings: [],
        };
      },
      async configure(
        patch: { spec?: Record<string, unknown>; setup?: Record<string, unknown>; condition?: Record<string, unknown> },
        expectedRev: { geometryRevision: number; setupRevision: number },
      ) {
        events.push(`configure:start:rev=${expectedRev.setupRevision}`);
        lastConfigureSetupRev = expectedRev.setupRevision;
        if (configureShouldFail) {
          throw new Error('E_BAD_CONFIG: rejected by worker');
        }
        currentRev = { ...currentRev, setupRevision: currentRev.setupRevision + 1 };
        const merged = {
          spec: { ...baseCfg.spec, ...(patch.spec ?? {}) },
          setup: { ...baseCfg.setup, ...(patch.setup ?? {}) },
          condition: { ...baseCfg.condition, ...(patch.condition ?? {}) },
        };
        events.push(`configure:end:rev=${currentRev.setupRevision}`);
        return {
          config: merged,
          revisions: { ...currentRev },
          physicsConfigHash: 'p'.repeat(64),
          experimentConfigHash: 'e'.repeat(64),
          staticFeatures: null,
          warnings: [],
        };
      },
      async applySweepCell(req: { cellIndex: number }) {
        events.push('applySweepCell:start');
        await applyGate;
        currentRev = { ...currentRev, setupRevision: currentRev.setupRevision + 1 };
        events.push(`applySweepCell:end:rev=${currentRev.setupRevision}`);
        return {
          revisions: { ...currentRev },
          cellIndex: req.cellIndex,
          metrics: Array.from({ length: 11 }, () => 100),
          totalSteps: 100,
          sampleCount: 20,
        };
      },
      async captureSnapshot() {
        return {
          replay: {
            currentInput: baseCfg.input,
            physicsConfigHash: 'q'.repeat(64),
            experimentConfigHash: 'r'.repeat(64),
            inputEventSeq: 1,
          },
        };
      },
      readLatestFrame: () => null,
      drainTelemetrySamples: () => null,
      dispose: async () => undefined,
    } as unknown as PhysicsWorkerClient;

    const mockNativeRunner = {
      activeRunId: null,
      isDisposed: false,
      async startSweep(req: any) {
        const total = req.axes[0].count * req.axes[1].count;
        return {
          runId: req.runId,
          status: 'completed' as const,
          axes: [
            { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => req.axes[0].start + i) },
            { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => req.axes[1].start + i) },
          ] as [any, any],
          metrics: req.metrics.map((metric: any) => ({
            metric,
            values: Float64Array.from({ length: total }, () => 100),
          })),
          cellStatus: new Uint16Array(total),
          cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
          physicsConfigHash: 'p'.repeat(64),
          experimentConfigHash: 'e'.repeat(64),
          sweepRequestHash: 's'.repeat(64),
          durationS: req.durationS,
          stepHz: req.stepHz,
          seed: req.seed,
          totalSteps: 100,
          activeSteps: 0,
          tailSteps: 0,
          sampleStride: 5,
          completedCount: total,
          error: null,
          baseRevisions: req.baseRevisions,
          baseInputEventSeq: 0,
        };
      },
      cancelSweep: async () => undefined,
      releaseResult: async () => undefined,
      exportParquet: async () => ({ saved: true, path: '/tmp/a.parquet', byteLength: 128 }),
      dispose: async () => undefined,
    };

    const store = createWorkbenchStore({
      storage,
      clientFactory: () => fakeClient,
      autoStart: false,
      sweepOptions: {
        nativeSweepRunner: mockNativeRunner,
        registerSweepResult: () => undefined,
      },
    });

    try {
      await store.bootWorker();
      const origWheelRateF = store.setup().wheelRateF;
      const origDryMass = store.spec().dryMass;
      const origSpeed = store.condition().speedKph;

      // 1. Failed configure must roll back optimistic spec/setup/condition signals.
      configureShouldFail = true;
      await expect(store.updateSetup({ wheelRateF: 250 })).rejects.toThrow('E_BAD_CONFIG');
      expect(store.setup().wheelRateF).toBe(origWheelRateF);
      await expect(store.updateSpec({ dryMass: 999 })).rejects.toThrow('E_BAD_CONFIG');
      expect(store.spec().dryMass).toBe(origDryMass);
      await expect(store.updateCondition({ speedKph: 310 })).rejects.toThrow('E_BAD_CONFIG');
      expect(store.condition().speedKph).toBe(origSpeed);

      // 2. Sweep applyCell must serialize through configQueue so a concurrent updateSetup
      //    waits for onSweepApplied to commit the incremented revision before running.
      configureShouldFail = false;
      store.sweep.setGridSize('16x16');
      await store.sweep.startSweep({ durationS: 0.1 });

      events.length = 0;
      const applyPromise = store.sweep.applyCell(0, 0);
      const editPromise = store.updateSetup({ brakeBias: 58 });

      await Promise.resolve();
      await Promise.resolve();
      // While applySweepCell is in flight, updateSetup MUST wait on configQueue.
      expect(events).toEqual(['applySweepCell:start']);

      resolveApply();
      await Promise.all([applyPromise, editPromise]);

      expect(events).toEqual([
        'applySweepCell:start',
        'applySweepCell:end:rev=2',
        'configure:start:rev=2',
        'configure:end:rev=3',
      ]);
      expect(lastConfigureSetupRev).toBe(2);
      expect(store.revisions().setupRevision).toBe(3);
    } finally {
      await store.dispose();
    }
  });

  it('pointer drag orbits with scene-following direction and supports middle-button pan without autoscroll', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();

    const orbitBy = vi.fn();
    const panBy = vi.fn();
    const setDragging = vi.fn();

    const rendererFactory = async () => ({
      backend: 'webgl2',
      getActiveBackend: () => 'webgl2',
      applyConfig: vi.fn(),
      setRenderBackend: vi.fn(async () => 'webgl2'),
      resize: vi.fn(),
      getFx: () => ({ reset: vi.fn() }),
      cameraController: {
        projection: 'perspective',
        setMode: vi.fn(),
        setPreset: vi.fn(),
        setDragging,
        panBy,
        orbitBy,
        zoomAt: vi.fn(),
      },
      projectRoadToScreen: vi.fn(),
      projectWorldToScreen: vi.fn(),
      renderFrame: vi.fn(async () => ({})),
      captureFrameCanvas: vi.fn(),
      dispose: vi.fn(),
    } as unknown as RendererEngine);

    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const listeners = new Map<string, Set<(ev: any) => void>>();
    const canvasClasses = new Set<string>();
    const fakeCanvas = {
      classList: {
        toggle: (name: string, force?: boolean) => {
          if (force) canvasClasses.add(name);
          else canvasClasses.delete(name);
        },
      },
    };
    const container = {
      clientWidth: 1280,
      clientHeight: 720,
      querySelector: () => fakeCanvas,
      addEventListener: (type: string, cb: (ev: any) => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener: (type: string, cb: (ev: any) => void) => {
        listeners.get(type)?.delete(cb);
      },
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    } as unknown as HTMLElement;

    const emit = (type: string, event: Record<string, unknown>) => {
      for (const cb of listeners.get(type) ?? []) {
        cb(event);
      }
    };

    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      rendererFactory,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      await store.mountViewport(container);

      // 1. Left-button drag right (+dx) and down (+dy):
      //    scene follows pointer => +dTheta (> 0) and -dPhi (< 0).
      const leftPrevent = vi.fn();
      emit('pointerdown', {
        button: 0,
        shiftKey: false,
        pointerId: 1,
        clientX: 200,
        clientY: 200,
        preventDefault: leftPrevent,
      });
      expect(leftPrevent).toHaveBeenCalledTimes(1);
      expect(canvasClasses.has('is-dragging')).toBe(true);
      expect(canvasClasses.has('is-panning')).toBe(false);

      emit('pointermove', {
        pointerId: 1,
        clientX: 250,
        clientY: 230,
        preventDefault: vi.fn(),
      });
      expect(orbitBy).toHaveBeenCalledTimes(1);
      const [dTheta, dPhi] = orbitBy.mock.calls[0] as [number, number];
      expect(dTheta).toBeGreaterThan(0);
      expect(dPhi).toBeLessThan(0);
      expect(panBy).not.toHaveBeenCalled();

      emit('pointerup', { pointerId: 1 });
      expect(canvasClasses.has('is-dragging')).toBe(false);

      // 2. Middle-button drag (button === 1): pans camera and blocks native autoscroll.
      const midMouseDownPrevent = vi.fn();
      emit('mousedown', { button: 1, preventDefault: midMouseDownPrevent });
      expect(midMouseDownPrevent).toHaveBeenCalledTimes(1);

      const midAuxPrevent = vi.fn();
      emit('auxclick', { button: 1, preventDefault: midAuxPrevent });
      expect(midAuxPrevent).toHaveBeenCalledTimes(1);

      const midPointerPrevent = vi.fn();
      emit('pointerdown', {
        button: 1,
        shiftKey: false,
        pointerId: 2,
        clientX: 300,
        clientY: 300,
        preventDefault: midPointerPrevent,
      });
      expect(midPointerPrevent).toHaveBeenCalledTimes(1);
      expect(canvasClasses.has('is-panning')).toBe(true);
      expect(canvasClasses.has('is-dragging')).toBe(false);

      emit('pointermove', {
        pointerId: 2,
        clientX: 340,
        clientY: 280,
        preventDefault: vi.fn(),
      });
      expect(panBy).toHaveBeenCalledTimes(1);
      expect(panBy).toHaveBeenCalledWith(40, -20);

      emit('pointerup', { pointerId: 2 });
      expect(canvasClasses.has('is-panning')).toBe(false);

      // 3. Right-button drag (button === 2) and Shift+Left drag also pan.
      emit('pointerdown', {
        button: 2,
        shiftKey: false,
        pointerId: 3,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      });
      emit('pointermove', {
        pointerId: 3,
        clientX: 115,
        clientY: 125,
        preventDefault: vi.fn(),
      });
      emit('pointerup', { pointerId: 3 });
      expect(panBy).toHaveBeenLastCalledWith(15, 25);

      emit('pointerdown', {
        button: 0,
        shiftKey: true,
        pointerId: 4,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      });
      emit('pointermove', {
        pointerId: 4,
        clientX: 90,
        clientY: 110,
        preventDefault: vi.fn(),
      });
      emit('pointerup', { pointerId: 4 });
      expect(panBy).toHaveBeenLastCalledWith(-10, 10);
    } finally {
      await store.dispose();
      await conn.close();
      vi.unstubAllGlobals();
    }
  });

  it('clears cameraPreset highlight when CameraController notifies manual drag/pan', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    let capturedOnCameraChange: ((reason: string) => void) | undefined;
    const rendererFactory = async (opts: { onCameraChange?: (reason: string) => void }) => {
      capturedOnCameraChange = opts.onCameraChange;
      return {
        backend: 'webgpu',
        getActiveBackend: () => 'webgpu',
        applyConfig: vi.fn(),
        setRenderBackend: vi.fn(async () => 'webgpu'),
        resize: vi.fn(),
        getFx: () => ({ reset: vi.fn() }),
        cameraController: {
          projection: 'orthographic',
          setMode: vi.fn(),
          setPreset: vi.fn(),
          setSafeArea: vi.fn(),
          setDragging: vi.fn(),
          orbitBy: vi.fn(),
          panBy: vi.fn(),
          zoomAt: vi.fn(),
        },
        projectRoadToScreen: vi.fn(),
        projectWorldToScreen: vi.fn(),
        renderFrame: vi.fn(async () => ({})),
        captureFrameCanvas: vi.fn(),
        dispose: vi.fn(),
      } as unknown as RendererEngine;
    };

    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const fakeContainer = {
      clientWidth: 1280,
      clientHeight: 720,
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      setPointerCapture: vi.fn(),
      releasePointerCapture: vi.fn(),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    } as unknown as HTMLElement;

    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      rendererFactory: rendererFactory as any,
      autoStart: false,
    });

    try {
      await store.bootWorker();
      await store.mountViewport(fakeContainer);
      store.selectCameraPreset('front');
      expect(store.cameraPreset()).toBe('front');
      expect(typeof capturedOnCameraChange).toBe('function');

      capturedOnCameraChange?.('manual');
      expect(store.cameraPreset()).toBeNull();
    } finally {
      await store.dispose();
      await conn.close();
      vi.unstubAllGlobals();
    }
  });
});
