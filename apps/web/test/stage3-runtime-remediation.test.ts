import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GRAPHICS_SETTINGS,
  ProtocolException,
  computeFpsCapIntervalMs as protocolComputeFpsCapIntervalMs,
  createDefaultPhysicsInputV1,
  type RenderBackend,
  type SelfTestReport,
} from '@fs01/protocol';
import type { RendererEngine } from '@fs01/renderer';
import {
  makeFeasibilityReport,
  makePhysicsInput,
  makeSweepResult,
} from '../../../packages/protocol/test/fixtures';
import {
  computeFpsCapIntervalMs as workstationComputeFpsCapIntervalMs,
  createWorkstationStore,
} from '../src/app/composition/workstation';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import { registerRuntimeDesktopHostBridge } from '../src/runtime/desktop-host-bridge';
import {
  decodeEpisodeReplayWasm,
  evaluateFeasibility,
  exportEpisodeReplayWasm,
  solveEpisodeBundleDesktop,
  solveEpisodeBundleWasm,
} from '../src/runtime/episode-client';
import {
  cancelPresetComparisonDesktop,
  runPresetComparisonDesktop,
  runPresetComparisonWasm,
} from '../src/runtime/preset-compare';
import {
  formatWasmErrorMessage,
  toWasmProtocolException,
  type WasmBindings,
} from '../src/runtime/wasm/adapter';

function makeMockWasmBindings(overrides: Partial<WasmBindings> = {}): WasmBindings {
  const memory = new WebAssembly.Memory({ initial: 1 });
  return {
    memory,
    init: () => 6,
    evaluate_feasibility_and_slices: () => JSON.stringify(makeFeasibilityReport()),
    compute_input_hash: () => 'a'.repeat(64),
    create_episode_job: () => 1,
    step_episode_job: () => JSON.stringify({
      episodeEpoch: 1,
      trackIndex: 0,
      trackId: 'main',
      startSampleIndex: 0,
      chunkSampleCount: 0,
      solvedSampleCount: 1,
      totalSampleCount: 1,
      progress: 1,
      done: true,
      diverged: false,
    }),
    finish_episode_job: () => new Uint8Array(0),
    cancel_episode_job: () => true,
    export_episode_replay: () => new Uint8Array(0),
    decode_replay_to_episode_bundle: () => new Uint8Array(0),
    run_self_tests: () => JSON.stringify({
      inputHash: 'a'.repeat(64),
      allPass: true,
      passed: 30,
      total: 30,
      staticTests: [],
      dynamicTests: [],
      evalDurationMs: 1,
    }),
    run_preset_comparison: () => new Uint8Array(0),
    ...overrides,
  };
}

function makeFakeCanvas(): HTMLCanvasElement {
  const ctx2d = {
    save() {},
    restore() {},
    scale() {},
    clearRect() {},
    fillRect() {},
    strokeRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    arc() {},
    closePath() {},
    fill() {},
    stroke() {},
    setLineDash() {},
    fillText() {},
    measureText: () => ({ width: 20 }),
    createLinearGradient: () => ({ addColorStop() {} }),
  };
  return {
    width: 300,
    height: 150,
    style: {},
    clientWidth: 300,
    clientHeight: 150,
    getBoundingClientRect: () => ({ width: 300, height: 150, left: 0, top: 0, right: 300, bottom: 150 }),
    getContext: (kind: string) => (kind === '2d' ? ctx2d : null),
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLCanvasElement;
}

function makeSelfTestReport(): SelfTestReport {
  return {
    inputHash: 'b'.repeat(64),
    allPass: true,
    passed: 30,
    total: 30,
    staticCount: 14,
    dynamicCount: 16,
    durationMs: 2.5,
    tests: [],
  };
}

describe('Stage 3 runtime & workstation remediation (WR-P2-08/11/12 & DH-P2-09)', () => {
  afterEach(() => {
    registerRuntimeDesktopHostBridge(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('WR-P2-11 formats plain WASM { code, message, fatal } errors cleanly without [object Object]', async () => {
    const wasmErr = { code: 'E_BAD_CONFIG', message: 'stepHz must be 500, 1000, or 2000', fatal: false };
    expect(formatWasmErrorMessage(wasmErr)).toBe('stepHz must be 500, 1000, or 2000');
    expect(formatWasmErrorMessage({ code: 'E_CUSTOM', message: 'custom detail', fatal: true })).toBe('custom detail');
    expect(formatWasmErrorMessage({ code: 'E_NUMERICS', message: '', fatal: true })).toBe('E_NUMERICS');

    const mapped = toWasmProtocolException(wasmErr, 'E_INTERNAL', 'test');
    expect(mapped).toBeInstanceOf(ProtocolException);
    expect(mapped.code).toBe('E_BAD_CONFIG');
    expect(mapped.message).toBe('stepHz must be 500, 1000, or 2000');
    expect(mapped.fatal).toBe(false);

    const failingBindings = makeMockWasmBindings({
      create_episode_job: () => {
        throw wasmErr;
      },
      export_episode_replay: () => {
        throw { code: 'E_INFEASIBLE', message: 'configuration infeasible', fatal: false };
      },
      decode_replay_to_episode_bundle: () => {
        throw { code: 'E_REPLAY_INCOMPATIBLE', message: 'bad replay stream', fatal: false };
      },
      run_preset_comparison: () => {
        throw { code: 'E_BAD_CONFIG', message: 'invalid comparison preset', fatal: false };
      },
    });

    const input = createDefaultPhysicsInputV1();
    await expect(solveEpisodeBundleWasm({
      episodeEpoch: 1,
      tracks: [{ id: 'main', label: 'Main', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: null,
      stepHz: 500,
      seed: 0,
    }, failingBindings)).rejects.toMatchObject({
      code: 'E_BAD_CONFIG',
      message: 'stepHz must be 500, 1000, or 2000',
      fatal: false,
    });

    await expect(exportEpisodeReplayWasm({
      input,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'none',
    }, failingBindings)).rejects.toMatchObject({
      code: 'E_INFEASIBLE',
      message: 'configuration infeasible',
      fatal: false,
    });

    const rawReplayMagic = new Uint8Array(16);
    rawReplayMagic.set([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x36], 0);
    await expect(decodeEpisodeReplayWasm({
      episodeEpoch: 1,
      data: rawReplayMagic.buffer,
    }, failingBindings)).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
      message: 'bad replay stream',
      fatal: false,
    });

    await expect(runPresetComparisonWasm({
      presets: [{ id: 'a', label: 'A', input }],
    }, failingBindings)).rejects.toMatchObject({
      code: 'E_BAD_CONFIG',
      message: 'invalid comparison preset',
      fatal: false,
    });
  });

  it('forwards timeoutMs through RuntimeDesktopHostBridge.invoke for desktop calls', async () => {
    const invocations: Array<{ cmd: string; options: unknown }> = [];
    registerRuntimeDesktopHostBridge({
      isDesktopHost: () => true,
      invoke: async (cmd, _args, options) => {
        invocations.push({ cmd, options });
        throw new ProtocolException('E_CANCELLED', 'cancelled');
      },
    });

    await expect(solveEpisodeBundleDesktop({
      episodeEpoch: 1,
      tracks: [{
        id: 'main',
        label: 'Main',
        vehicle: createDefaultPhysicsInputV1().vehicle,
        setup: createDefaultPhysicsInputV1().setup,
      }],
      boundary: createDefaultPhysicsInputV1().boundary,
      excitation: null,
      stepHz: 500,
      seed: 0,
    }, 2345)).rejects.toThrow();
    await expect(runPresetComparisonDesktop({
      presets: [{ id: 'a', label: 'A', input: makePhysicsInput() }],
    }, 3456)).rejects.toThrow();

    expect(invocations).toEqual([
      { cmd: 'fs01_solve_episode_bundle', options: { timeoutMs: 2345 } },
      { cmd: 'fs01_run_preset_comparison', options: { timeoutMs: 3456 } },
    ]);
  });

  it('converges evaluateFeasibility on desktop hosts to in-process WASM without Tauri IPC or Worker spawn', async () => {
    const tauriInvocations: string[] = [];
    registerRuntimeDesktopHostBridge({
      isDesktopHost: () => true,
      invoke: async (cmd) => {
        tauriInvocations.push(cmd);
        throw new Error(`Unexpected Tauri invoke ${cmd}`);
      },
    });

    const originalWorker = (globalThis as unknown as { Worker?: unknown }).Worker;
    const workerCtor = vi.fn(() => {
      throw new Error('Unexpected Worker spawn during desktop evaluateFeasibility');
    });
    (globalThis as unknown as { Worker?: unknown }).Worker = workerCtor;

    try {
      let autoWasmAttempted = false;
      try {
        const autoReport = await evaluateFeasibility({
          input: makePhysicsInput(),
          parameterRanges: [],
        });
        expect(autoReport.feasible).toBe(true);
        autoWasmAttempted = true;
      } catch (error) {
        expect(error).toBeInstanceOf(ProtocolException);
        expect((error as ProtocolException).code).toBe('E_WASM_INIT');
        autoWasmAttempted = true;
      }
      expect(autoWasmAttempted).toBe(true);
      expect(tauriInvocations).toEqual([]);
      expect(workerCtor).not.toHaveBeenCalled();

      const mockBindings = makeMockWasmBindings({
        evaluate_feasibility_and_slices: vi.fn(() => JSON.stringify(makeFeasibilityReport())),
      });
      const directReport = await evaluateFeasibility(
        {
          input: makePhysicsInput(),
          parameterRanges: [],
        },
        { bindings: mockBindings },
      );
      expect(directReport.feasible).toBe(true);
      expect(mockBindings.evaluate_feasibility_and_slices).toHaveBeenCalledTimes(1);

      const host = createWorkstationEpisodeSolverHost({
        preferBackend: 'tauri',
        loadBindings: async () => mockBindings,
      });
      expect(host.evaluateFeasibility).toBeTypeOf('function');
      const hostReport = await host.evaluateFeasibility!({
        input: makePhysicsInput(),
        parameterRanges: [],
      });
      expect(hostReport.feasible).toBe(true);
      expect(mockBindings.evaluate_feasibility_and_slices).toHaveBeenCalledTimes(2);
      expect(tauriInvocations).toEqual([]);
      expect(workerCtor).not.toHaveBeenCalled();
      await host.dispose?.();
    } finally {
      if (originalWorker === undefined) {
        delete (globalThis as unknown as { Worker?: unknown }).Worker;
      } else {
        (globalThis as unknown as { Worker?: unknown }).Worker = originalWorker;
      }
    }
  });

  it('DH-P2-09 wires runId, sessionToken, and AbortSignal cancellation for desktop preset comparison', async () => {
    const calls: Array<{ cmd: string; args: Record<string, unknown> | undefined }> = [];
    let rejectRun!: (err: unknown) => void;
    registerRuntimeDesktopHostBridge({
      isDesktopHost: () => true,
      getSessionToken: () => 'desktop-sess-42',
      invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
        calls.push({ cmd, args });
        if (cmd === 'fs01_run_preset_comparison') {
          return new Promise<T>((_resolve, reject) => {
            rejectRun = reject;
          });
        }
        if (cmd === 'fs01_cancel_preset_comparison') {
          rejectRun?.(new ProtocolException('E_CANCELLED', 'preset comparison cancelled'));
          return Promise.resolve(true as unknown as T);
        }
        return Promise.resolve(null as unknown as T);
      },
    });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(runPresetComparisonDesktop(
      { presets: [{ id: 'a', label: 'A', input: makePhysicsInput() }] },
      { runId: 'cmp-preaborted', signal: preAborted.signal },
    )).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(calls).toHaveLength(0);

    const controller = new AbortController();
    const pending = runPresetComparisonDesktop(
      { presets: [{ id: 'a', label: 'A', input: makePhysicsInput() }] },
      { runId: 'cmp-mid-abort', signal: controller.signal },
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.cmd).toBe('fs01_run_preset_comparison');
    expect(calls[0]!.args).toMatchObject({
      runId: 'cmp-mid-abort',
      sessionToken: 'desktop-sess-42',
    });
    expect(calls[1]).toEqual({
      cmd: 'fs01_cancel_preset_comparison',
      args: {
        runId: 'cmp-mid-abort',
        sessionToken: 'desktop-sess-42',
      },
    });

    const explicitCancelled = await cancelPresetComparisonDesktop('cmp-explicit');
    expect(explicitCancelled).toBe(true);
    expect(calls[2]).toEqual({
      cmd: 'fs01_cancel_preset_comparison',
      args: {
        runId: 'cmp-explicit',
        sessionToken: 'desktop-sess-42',
      },
    });
    await expect(cancelPresetComparisonDesktop('   ')).rejects.toMatchObject({ code: 'E_BAD_MESSAGE' });

    const timeoutPending = runPresetComparisonDesktop(
      { presets: [{ id: 'a', label: 'A', input: makePhysicsInput() }] },
      { runId: 'cmp-timeout', timeoutMs: 1200 },
    );
    rejectRun(new ProtocolException('E_INTERNAL', 'host invoke stalled', {
      details: { timedOut: true, command: 'fs01_run_preset_comparison', timeoutMs: 1200 },
    }));
    await expect(timeoutPending).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect(calls.at(-1)).toEqual({
      cmd: 'fs01_cancel_preset_comparison',
      args: {
        runId: 'cmp-timeout',
        sessionToken: 'desktop-sess-42',
      },
    });
  });

  it('WR-P2-08 & WR-P2-12 harden setRenderBackend unmount, canvas closure identity, dispose dedup, and runSelfTests locking', async () => {
    expect(workstationComputeFpsCapIntervalMs).toBe(protocolComputeFpsCapIntervalMs);

    let resolveBackendSwitch!: (next: 'webgpu' | 'webgl2') => void;
    let resolveSelfTest!: (report: SelfTestReport) => void;
    let resolveOwnedDispose!: () => void;
    let selfTestCalls = 0;
    let ownedDisposeCalls = 0;
    const telemetryCalls: number[] = [];

    const mockHost: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => makeFeasibilityReport(),
      evaluateFeasibility: async () => makeFeasibilityReport(),
      solve: async (req) => ({ episodeEpoch: req.episodeEpoch, cancelled: true }),
      cancel: async (epoch) => ({ episodeEpoch: epoch, cancelled: true }),
      decodeReplay: async () => {
        throw new ProtocolException('E_UNSUPPORTED', 'unused');
      },
      exportReplay: async () => {
        throw new ProtocolException('E_UNSUPPORTED', 'unused');
      },
      runSelfTests: () => {
        selfTestCalls += 1;
        return new Promise<SelfTestReport>((resolve) => {
          resolveSelfTest = resolve;
        });
      },
    };

    const mockRenderer = {
      getActiveBackend: () => 'webgpu' as const,
      getGraphicsSettings: () => ({ ...DEFAULT_GRAPHICS_SETTINGS }),
      getGraphicsTelemetry: () => {
        telemetryCalls.push(1);
        return {
          backend: 'webgl2',
          adapterName: 'mock',
          adapterVendor: 'mock',
          adapterArchitecture: 'mock',
          maxTextureDimension2D: 4096,
          effectiveRenderWidth: 800,
          effectiveRenderHeight: 600,
          requestedRenderScalePct: 100,
          effectiveRenderScalePct: 100,
          renderScaleClamped: false,
          devicePixelRatio: 1,
          shadowResolution: 2048,
          effectiveShadowResolution: 2048,
          gtaoTier: 'half_16',
          antiAliasing: 'smaa',
          geometryTier: 'standard',
          bloomIntensity: 0.6,
          fpsCap: 'vsync',
          effectiveFpsCap: 'vsync',
          targetFrameIntervalMs: 0,
          measuredFps: 60,
          frameTimeMs: 16,
          gpuMemoryEstimateMb: 64,
        };
      },
      getStats: () => ({ drawCalls: 1, triangles: 10, frameMs: 1, fps: 60 }),
      getPickingStats: () => ({ totalPicks: 0, hitCount: 0, lastHitId: null }),
      getCameraPoseSnapshot: () => ({
        current: { theta: 0.62, phi: 1.22, zoom: 5.79, target: [0, 0.55, 0], projection: 'perspective' },
        goal: { theta: 0.62, phi: 1.22, zoom: 5.79, target: [0, 0.55, 0], projection: 'perspective' },
        position: [3, 2, 3],
        transitioning: false,
        dragging: false,
        poseRevision: 1,
      }),
      driveToAnchor() {},
      setCameraProjection() {},
      resolveCameraAnchorPose: () => ({
        theta: 0.62,
        phi: 1.22,
        zoom: 5.79,
        target: [0, 0.55, 0] as [number, number, number],
        projection: 'perspective' as const,
      }),
      onCameraPoseChange: () => () => {},
      resetCamera() {},
      setDisplayPreferences() {},
      setGraphicsSettings() {},
      setSceneOverlays() {},
      setTrackGeometrySnapshot() {},
      setTrackComparisonGhosts() {},
      applyFrame() {},
      renderFrame() {},
      resize() {},
      pickAt() {
        return null;
      },
      setHighlightedSubsystems() {},
      setRenderBackend: (_backend: RenderBackend) => new Promise<'webgpu' | 'webgl2'>((resolve) => {
        resolveBackendSwitch = resolve;
      }),
      dispose() {},
    } as unknown as RendererEngine;

    const fakeWindow: Record<string, unknown> = {
      addEventListener() {},
      removeEventListener() {},
    };
    vi.stubGlobal('window', fakeWindow);

    const store = createWorkstationStore({
      autoStart: false,
      attachGlobals: true,
      storage: null,
      episodeSolver: mockHost,
      evaluateFeasibility: () => makeFeasibilityReport(),
      rendererFactory: async () => mockRenderer,
    });

    const container = {
      clientWidth: 800,
      clientHeight: 600,
      getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0, right: 800, bottom: 600 }),
      appendChild() {},
      removeChild() {},
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLElement;

    await store.viewport.mountViewport(container);
    telemetryCalls.length = 0;
    const switchPromise = store.viewport.setRenderBackend('webgl2');
    store.viewport.unmountViewport();
    resolveBackendSwitch('webgl2');
    await expect(switchPromise).resolves.toBe('webgl2');
    expect(telemetryCalls).toHaveLength(0);

    const oscDebug = fakeWindow.__FS01_OSC__ as {
      getFrictionRenderer: () => unknown;
      getGgRenderer: () => unknown;
    };
    const cleanupFrictionA = store.oscilloscopeStack.mountFrictionCanvas(makeFakeCanvas());
    const frictionA = oscDebug.getFrictionRenderer();
    const cleanupFrictionB = store.oscilloscopeStack.mountFrictionCanvas(makeFakeCanvas());
    const frictionB = oscDebug.getFrictionRenderer();
    expect(frictionB).not.toBeNull();
    expect(Object.is(frictionB, frictionA)).toBe(false);
    cleanupFrictionA();
    expect(Object.is(oscDebug.getFrictionRenderer(), frictionB)).toBe(true);
    cleanupFrictionB();
    expect(oscDebug.getFrictionRenderer()).toBeNull();

    const cleanupGgA = store.oscilloscopeStack.mountGgCanvas(makeFakeCanvas());
    const ggA = oscDebug.getGgRenderer();
    const cleanupGgB = store.oscilloscopeStack.mountGgCanvas(makeFakeCanvas());
    const ggB = oscDebug.getGgRenderer();
    expect(ggB).not.toBeNull();
    expect(Object.is(ggB, ggA)).toBe(false);
    cleanupGgA();
    expect(Object.is(oscDebug.getGgRenderer(), ggB)).toBe(true);
    cleanupGgB();
    expect(oscDebug.getGgRenderer()).toBeNull();

    const selfTestA = store.runSelfTests();
    const selfTestB = store.runSelfTests();
    expect(selfTestA).toBe(selfTestB);
    expect(selfTestCalls).toBe(1);
    expect(store.selfTestLoading()).toBe(true);
    resolveSelfTest(makeSelfTestReport());
    const report = await selfTestA;
    expect(report?.allPass).toBe(true);
    expect(store.selfTestLoading()).toBe(false);

    const pendingAfterDispose = store.runSelfTests();
    expect(selfTestCalls).toBe(2);
    await store.dispose();
    resolveSelfTest(makeSelfTestReport());
    await expect(pendingAfterDispose).resolves.toBeNull();

    const ownedDisposeStore = createWorkstationStore({
      autoStart: false,
      storage: null,
      episodeSolver: mockHost,
      evaluateFeasibility: () => makeFeasibilityReport(),
      sweepOptions: {
        nativeSweepRunner: {
          activeRunId: null,
          isDisposed: false,
          startSweep: async () => makeSweepResult('completed'),
          cancelSweep: async () => undefined,
          releaseResult: async () => undefined,
          exportParquet: async () => ({ saved: false, path: null, byteLength: 0, cancelled: true }),
          dispose: () => {
            ownedDisposeCalls += 1;
            return new Promise<void>((resolve) => {
              resolveOwnedDispose = resolve;
            });
          },
        },
      },
    });
    const disposeA = ownedDisposeStore.dispose();
    const disposeB = ownedDisposeStore.dispose();
    expect(disposeA).toBe(disposeB);
    let disposeAResolved = false;
    let disposeBResolved = false;
    void disposeA.then(() => { disposeAResolved = true; });
    void disposeB.then(() => { disposeBResolved = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(ownedDisposeCalls).toBe(1);
    expect(disposeAResolved).toBe(false);
    expect(disposeBResolved).toBe(false);
    resolveOwnedDispose();
    await Promise.all([disposeA, disposeB]);
    expect(disposeAResolved).toBe(true);
    expect(disposeBResolved).toBe(true);
    expect(ownedDisposeCalls).toBe(1);
  });

  it('WR-P2-11 & WR-P2-12 formats plain WASM self-test rejection cleanly and skips state mutation after dispose', async () => {
    let rejectSelfTest!: (err: unknown) => void;
    const hostWithWasmErr: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => makeFeasibilityReport(),
      evaluateFeasibility: async () => makeFeasibilityReport(),
      solve: async (req) => ({ episodeEpoch: req.episodeEpoch, cancelled: true }),
      cancel: async (epoch) => ({ episodeEpoch: epoch, cancelled: true }),
      decodeReplay: async () => {
        throw new ProtocolException('E_UNSUPPORTED', 'unused');
      },
      exportReplay: async () => {
        throw new ProtocolException('E_UNSUPPORTED', 'unused');
      },
      runSelfTests: () => new Promise<SelfTestReport>((_resolve, reject) => {
        rejectSelfTest = reject;
      }),
    };

    const store = createWorkstationStore({
      autoStart: false,
      storage: null,
      episodeSolver: hostWithWasmErr,
      evaluateFeasibility: () => makeFeasibilityReport(),
    });

    const p1 = store.runSelfTests();
    rejectSelfTest({ code: 'E_NUMERICS', message: 'self-test diverged', fatal: false });
    await expect(p1).resolves.toBeNull();
    expect(store.selfTestError()).toBe('self-test diverged');
    expect(store.selfTestLoading()).toBe(false);

    const p2 = store.runSelfTests();
    await store.dispose();
    rejectSelfTest({ code: 'E_INTERNAL', message: 'late error after dispose', fatal: true });
    await expect(p2).resolves.toBeNull();
    expect(store.selfTestError()).toBeNull();
  });
});
