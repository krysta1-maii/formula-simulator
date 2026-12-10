import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  PROTOCOL_VERSION,
  PhysicsWorkerClient,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  decodeEpisodeBundle,
  type CameraAnchorId,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type WorkerEndpoint,
} from '@fs01/protocol';
import type { RendererEngine } from '@fs01/renderer';
import { createWorkstationStore } from '../src/app/composition/workstation';
import {
  loadPersistedPhysicsInput,
  persistPhysicsInput,
  type StorageLike,
} from '../src/domain/persistence/storage';
import {
  scheduleDeferredServiceWorkerRegistration,
  type DeferredSwRegistrationOptions,
} from '../src/platform/pwa/register';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
  type WasmBindings,
} from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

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

function makeDynamicBundle(epoch: number, sampleCount: number): EpisodeBundleV2 {
  const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let i = 0; i < sampleCount; i += 1) {
    framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
    framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
    framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.body_quat] = 1;
    telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
  }
  const input = createDefaultPhysicsInputV1();
  return {
    version: 2,
    episodeEpoch: epoch,
    mode: 'dynamic',
    sourceKind: 'live-experiment',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks: [
      {
        id: 'primary',
        label: 'Primary',
        sampleCount,
        terminationKind: 'settled',
        settlingTimeS: 0.2,
        activeExcitationDurationS: 0.5,
        totalDurationS: (sampleCount - 1) * 0.01,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot: compileTrackGeometrySnapshot(input, { includeInputSnapshot: true }),
        staticFeatures: null,
        summary: null,
        framesF64,
        telemetryF64,
      },
    ],
  };
}

describe('v0.11.1 state, boot, runtime cancellation, fpsCap, and protocol parity regressions', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it('V-P1-07: never persists infeasible transient inputs, falls back on infeasible cold boot, and still signals fs01-app-ready for PWA', async () => {
    const storage = new MemoryStorage();
    const goodInput = createDefaultPhysicsInputV1();
    goodInput.setup.torsionRateF = 1600;
    persistPhysicsInput(goodInput, storage);

    const store1 = createWorkstationStore({
      storage,
      evaluateFeasibility: (req) => {
        const bad = req.input.boundary.targetLatG > 4.0 && req.input.boundary.surfaceGrip < 0.5;
        return {
          feasible: !bad,
          violations: bad
            ? [{ id: 'trim.grip', margin: 1, unit: 'G', message: 'infeasible', involvedPaths: ['boundary.targetLatG'] }]
            : [],
          slices: [],
        };
      },
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeDynamicBundle(req.episodeEpoch, 20),
        }),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    cleanups.push(() => store1.dispose());

    await store1.bootWorker();
    store1.physics.patchBoundary({ speedKph: 220, targetLatG: 4.3, surfaceGrip: 0.3 });
    expect(store1.physics.status()).toBe('infeasible');
    expect(loadPersistedPhysicsInput(storage).value.setup.torsionRateF).toBe(1600);
    expect(loadPersistedPhysicsInput(storage).value.boundary.targetLatG).toBe(0);

    const badPersisted = createDefaultPhysicsInputV1();
    badPersisted.boundary.speedKph = 240;
    badPersisted.boundary.targetLatG = 4.4;
    badPersisted.boundary.surfaceGrip = 0.25;
    persistPhysicsInput(badPersisted, storage);

    const bindings = await bindingsPromise;
    const store2 = createWorkstationStore({
      storage,
      loadEpisodeBindings: async () => bindings,
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeDynamicBundle(req.episodeEpoch, 20),
        }),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    cleanups.push(() => store2.dispose());

    await store2.bootWorker();
    expect(store2.physics.feasibilityReport().feasible).toBe(true);
    expect(store2.physics.boundary().targetLatG).toBe(0);
    expect(store2.appReady()).toBe(true);
    expect(loadPersistedPhysicsInput(storage).value.boundary.targetLatG).toBe(0);

    const listeners = new Map<string, Set<() => void>>();
    const fakeWin: Record<string, unknown> = {
      addEventListener(type: string, fn: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener(type: string, fn: () => void) {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent(ev: { type: string }) {
        for (const fn of listeners.get(ev.type) ?? []) fn();
        return true;
      },
    };
    vi.stubGlobal('window', fakeWin);

    const registerSw = vi.fn(async () => ({} as ServiceWorkerRegistration));
    const pwaHandle = scheduleDeferredServiceWorkerRegistration({
      env: { protocol: 'https:', hostname: 'sim.local', isSecureContext: true, hasServiceWorkerApi: true },
      serviceWorker: { register: registerSw },
      windowTarget: fakeWin as unknown as NonNullable<DeferredSwRegistrationOptions['windowTarget']>,
      minDelayAfterAppReadyMs: 1,
      setTimeoutFn: ((cb: () => void) => {
        cb();
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutFn: (() => undefined) as typeof clearTimeout,
    });
    cleanups.push(() => pwaHandle.dispose());

    const store3 = createWorkstationStore({
      storage: null,
      evaluateFeasibility: () => ({
        feasible: false,
        violations: [{ id: 'always.bad', margin: 1, unit: '', message: 'always infeasible', involvedPaths: [] }],
        slices: [],
      }),
      episodeSolver: {
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      attachGlobals: true,
      autoStart: false,
    });
    cleanups.push(() => store3.dispose());

    await store3.bootWorker();
    expect(store3.physics.status()).toBe('infeasible');
    expect(store3.appReady()).toBe(true);
    await Promise.resolve();
    expect(registerSw).toHaveBeenCalledTimes(1);
  });

  it('V-P1-22: cancels a queued episodeEpoch in WASM Worker messageQueue using >= instead of strict >', async () => {
    const bindings = await bindingsPromise;
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message: unknown) {
        queueMicrotask(() => {
          endpoint.onmessage?.({ data: message } as MessageEvent<unknown>);
        });
      },
    };
    const endpoint: WorkerEndpoint = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(message: unknown) {
        queueMicrotask(() => {
          host.onmessage?.({ data: message } as MessageEvent<unknown>);
        });
      },
      terminate() {
        host.onmessage = null;
      },
    };
    const createdEpochs: number[] = [];
    const spiedBindings = new Proxy(bindings, {
      get(target, prop, receiver) {
        if (prop === 'create_episode_job') {
          return (reqJson: string) => {
            createdEpochs.push((JSON.parse(reqJson) as { episodeEpoch: number }).episodeEpoch);
            return target.create_episode_job(reqJson);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const adapter = createWasmPhysicsAdapter({ loadBindings: async () => spiedBindings });
    const runtime = new PhysicsWorkerRuntime(host, adapter);
    const client = new PhysicsWorkerClient(endpoint);
    cleanups.push(async () => {
      await client.dispose();
      await runtime.dispose();
    });

    await client.init({
      protocolVersion: PROTOCOL_VERSION,
      sessionId: 'session-v-p1-22',
      epoch: 1,
      stepHz: 500,
      seed: 0,
    });

    const makeReq = (episodeEpoch: number): EpisodeSolveRequest => {
      const input = createDefaultPhysicsInputV1();
      input.boundary.speedKph = 180;
      input.boundary.speedHold = true;
      const exc = createEmptyExcitationFunctions('time_t', 1.2);
      exc.road = {
        dispatchMode: 'all',
        corners: [
          { keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }], segments: [{ kind: 'bump', amplitude: 20 }] },
          { keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }], segments: [{ kind: 'bump', amplitude: 20 }] },
          { keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }], segments: [{ kind: 'bump', amplitude: 20 }] },
          { keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }], segments: [{ kind: 'bump', amplitude: 20 }] },
        ],
      };
      return {
        episodeEpoch,
        tracks: [{ id: 'primary', label: 'Primary', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: exc,
        stepHz: 500,
        seed: 0,
        chunkSamples: 8,
      };
    };

    const solve1P = client.solveEpisode(makeReq(1));
    const solve2P = client.solveEpisode(makeReq(2));
    const cancel2P = client.cancelEpisode(2);

    const [res1, res2, ack2] = await Promise.all([solve1P, solve2P, cancel2P]);
    expect('cancelled' in res1 && res1.cancelled).toBe(true);
    expect('cancelled' in res2 && res2.cancelled).toBe(true);
    expect(ack2).toEqual({ episodeEpoch: 2, cancelled: true });

    expect(createdEpochs).not.toContain(2);
  }, 20_000);

  it('UI-01 / VIEW-03: honors user fpsCap during continuous playback RAF without forcing every frame, while interactive seek still renders immediately', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafSeq += 1;
      rafQueue.set(rafSeq, cb);
      return rafSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });

    const renderFrameSpy = vi.fn();
    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeDynamicBundle(req.episodeEpoch, 201),
        }),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      rendererFactory: async () =>
        ({
          cameraController: { setDragging: vi.fn(), orbitBy: vi.fn(), panBy: vi.fn(), zoomAt: vi.fn() },
          getActiveBackend: () => 'webgpu',
          setRenderBackend: vi.fn(async () => 'webgpu'),
          driveToAnchor: vi.fn(),
          setCameraProjection: vi.fn(),
          resolveCameraAnchorPose: (id: CameraAnchorId) => {
            const spec = CAMERA_ANCHOR_SPECS[id];
            return {
              theta: spec.theta,
              phi: spec.phi,
              zoom: spec.zoom,
              target: [spec.target[0], spec.target[1], spec.target[2]],
              projection: spec.projection,
            };
          },
          getCameraPoseSnapshot: () => createDefaultCameraPoseSnapshot(),
          onCameraPoseChange: () => () => {},
          resetCamera: vi.fn(),
          setSceneOverlays: vi.fn(),
          setDisplayPreferences: vi.fn(),
          setTrackGeometry: vi.fn(),
          hoverSubsystem: () => null,
          pickSubsystem: () => null,
          getPickingStats: () => ({ obbCount: 17, subsystemCount: 11, raycasterCalls: 0 }),
          getGraphicsTelemetry: () => ({
            backend: 'webgpu',
            adapterName: 'Test GPU',
            adapterVendor: '',
            adapterArchitecture: '',
            maxTextureDimension2D: 8192,
            effectiveRenderWidth: 800,
            effectiveRenderHeight: 500,
            effectiveRenderScalePct: 100,
            clampedByHardwareLimit: false,
            shadowResolution: 1024,
            geometryTier: 'high',
            antiAliasing: 'smaa',
            gtaoTier: 'medium',
            bloomIntensity: 0.3,
            fpsCap: '60',
            targetFrameIntervalMs: 1000 / 60,
            fps: 60,
            cpuFrameMs: 1,
            gpuFrameMs: null,
          }),
          getStats: () => ({ drawCalls: 24, mainSceneDrawCalls: 24, triangles: 1000, cpuFrameMs: 1 }),
          resize: vi.fn(),
          renderFrame: renderFrameSpy,
          captureFrameCanvas: vi.fn(),
          dispose: vi.fn(),
        }) as unknown as RendererEngine,
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    await store.bootWorker();
    await store.viewport.mountViewport({
      clientWidth: 800,
      clientHeight: 500,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 500 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLElement);

    store.viewport.updateGraphicsSettings({ fpsCap: '60' });
    store.playback.play();
    expect(store.playback.mode()).toBe('playing');

    const stepRaf = (nowMs: number) => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(nowMs);
    };

    stepRaf(1000);
    renderFrameSpy.mockClear();

    for (let i = 1; i <= 24; i += 1) {
      stepRaf(1000 + i * (1000 / 240));
    }
    expect(renderFrameSpy.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(renderFrameSpy.mock.calls.length).toBeLessThanOrEqual(7);

    const beforeSeek = renderFrameSpy.mock.calls.length;
    store.playback.seekTime(asSimTimeSec(0.5));
    stepRaf(1102);
    expect(renderFrameSpy.mock.calls.length).toBe(beforeSeek + 1);
  });

  it('RT-10 & V-P1-08 bootWorker: surfaces WASM feasibility load failure fail-closed and guards post-await imported-file/disposed states', async () => {
    const storeFail = createWorkstationStore({
      storage: null,
      loadEpisodeBindings: async () => {
        throw new Error('WASM binary 404');
      },
      episodeSolver: {
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    cleanups.push(() => storeFail.dispose());

    await expect(storeFail.bootWorker()).rejects.toThrow('WASM binary 404');
    expect(storeFail.bootError()).toContain('WASM binary 404');
    const postFailCommit = storeFail.physics.patchSetup({ torsionRateF: 1700 });
    expect(postFailCommit.feasible).toBe(false);
    expect(postFailCommit.report.violations[0]?.id).toBe('runtime.feasibility_evaluator_unavailable');

    const badJsonStore = createWorkstationStore({
      storage: null,
      loadEpisodeBindings: async () =>
        ({
          evaluate_feasibility_and_slices: () => JSON.stringify({ feasible: 'not-a-boolean' }),
          compute_input_hash: () => 'a'.repeat(64),
        }) as unknown as WasmBindings,
      episodeSolver: {
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    cleanups.push(() => badJsonStore.dispose());
    await expect(badJsonStore.bootWorker()).rejects.toThrow();

    let resolveBindings!: (b: WasmBindings) => void;
    const bindings = await bindingsPromise;
    const solveSpy = vi.fn();
    const storeReadonlyBoot = createWorkstationStore({
      storage: null,
      loadEpisodeBindings: () =>
        new Promise<WasmBindings>((r) => {
          resolveBindings = r;
        }),
      episodeSolver: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: async () => ({
          episodeEpoch: 1,
          status: 'ready',
          bundle: {
            ...makeDynamicBundle(1, 20),
            sourceKind: 'imported-file',
          },
        }),
      },
      autoStart: false,
    });
    cleanups.push(() => storeReadonlyBoot.dispose());

    const bootP = storeReadonlyBoot.bootWorker();
    await storeReadonlyBoot.oscilloscopeStack.importReplayFile(
      new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x36, 1, 2]),
      'mid-boot.fs01replay',
    );
    expect(storeReadonlyBoot.physics.sourceKind()).toBe('imported-file');
    resolveBindings(bindings);
    await bootP;
    expect(storeReadonlyBoot.physics.sourceKind()).toBe('imported-file');
    expect(solveSpy).not.toHaveBeenCalled();
  });

  it('RT-09 & V-P1-16: TS compileTrackGeometrySnapshot aligns with Rust WASM across tieRodDelta, camberShim, and non-default Pushrod/Pullrod templates', async () => {
    const bindings = await bindingsPromise;
    const input = createDefaultPhysicsInputV1();
    input.setup.tieRodDeltaMmF = 1.25;
    input.setup.tieRodDeltaMmR = -1.5;
    input.setup.camberShimDegF = -0.8;
    input.setup.camberShimDegR = 0.5;
    input.vehicle.frontSuspension.cartridge.actuationMode = 'pullrod';
    input.vehicle.rearSuspension.cartridge.actuationMode = 'pushrod';

    const tsSnap = compileTrackGeometrySnapshot(input);
    const jobId = bindings.create_episode_job(
      JSON.stringify({
        episodeEpoch: 1,
        tracks: [{ id: 'primary', label: 'Primary', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: null,
        stepHz: 500,
        seed: 0,
      }),
    );
    bindings.step_episode_job(jobId, 1, null, null);
    const fs02 = bindings.finish_episode_job(jobId);
    const decoded = decodeEpisodeBundle(fs02.slice().buffer);
    const rustSnap = decoded.tracks[0]!.geometrySnapshot;

    expect(tsSnap.dims.wheelbase).toBeCloseTo(rustSnap.dims.wheelbase, 8);
    expect(tsSnap.dims.trackFront).toBeCloseTo(rustSnap.dims.trackFront, 8);
    expect(tsSnap.dims.trackRear).toBeCloseTo(rustSnap.dims.trackRear, 8);
    for (let i = 0; i < 4; i += 1) {
      expect(tsSnap.corners[i]!.rockerBaseAngleRad).toBeCloseTo(rustSnap.corners[i]!.rockerBaseAngleRad, 8);
      expect(tsSnap.corners[i]!.staticCamberRad).toBeCloseTo(rustSnap.corners[i]!.staticCamberRad, 8);
      expect(tsSnap.corners[i]!.staticToeRad).toBeCloseTo(rustSnap.corners[i]!.staticToeRad, 8);
      expect(tsSnap.corners[i]!.damperInner[1]).toBeCloseTo(rustSnap.corners[i]!.damperInner[1], 8);
      expect(tsSnap.corners[i]!.rockerPushArm[0]).toBeCloseTo(rustSnap.corners[i]!.rockerPushArm[0], 8);
      expect(tsSnap.corners[i]!.rockerDamperArm[0]).toBeCloseTo(rustSnap.corners[i]!.rockerDamperArm[0], 8);
    }
    for (let a = 0; a < 2; a += 1) {
      expect(tsSnap.cartridges[a]!.arbPlanarLinkLength).toBeCloseTo(rustSnap.cartridges[a]!.arbPlanarLinkLength, 8);
      expect(tsSnap.cartridges[a]!.damperMidpointLeft[0]).toBeCloseTo(rustSnap.cartridges[a]!.damperMidpointLeft[0], 8);
      expect(tsSnap.cartridges[a]!.damperMidpointLeft[1]).toBeCloseTo(rustSnap.cartridges[a]!.damperMidpointLeft[1], 8);
    }
  });
});
