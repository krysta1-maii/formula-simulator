import { describe, expect, it, vi } from 'vitest';
import {
  ProtocolException,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  type EpisodeBundleV2,
} from '@fs01/protocol';
import { FS01_REPLAY_MAGIC_BYTES } from '../../../packages/protocol/src/messages';
import {
  makeFeasibilityReport,
  makePhysicsInput,
} from '../../../packages/protocol/test/fixtures';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import { createReplayIoController, type ReplayIoHost } from '../src/domain/replay/controller';
import type { WasmBindings } from '../src/runtime/wasm/adapter';

function makeMockWasmBindings(overrides: Partial<WasmBindings> = {}): WasmBindings {
  const base: WasmBindings = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    init: () => 6,
    evaluate_feasibility_and_slices: () => JSON.stringify(makeFeasibilityReport(true)),
    evaluate_excitation_preview: () => '{}',
    compute_input_hash: () => 'a'.repeat(64),
    create_episode_job: () => 1,
    step_episode_job: () => JSON.stringify({
      episodeEpoch: 1,
      trackIndex: 0,
      trackId: 'primary',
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
      staticCount: 14,
      dynamicCount: 16,
      durationMs: 1,
      tests: [],
    }),
  };
  return Object.assign(base, overrides);
}

function makeMockBundle(episodeEpoch: number): EpisodeBundleV2 {
  const input = createDefaultPhysicsInputV1();
  return {
    version: 3,
    episodeEpoch,
    mode: 'dynamic',
    sourceKind: 'imported-file',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 87,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks: [
      {
        id: 'primary',
        label: 'Imported',
        sampleCount: 10,
        terminationKind: 'settled',
        settlingTimeS: 0.1,
        activeExcitationDurationS: 0.05,
        totalDurationS: 0.09,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot: compileTrackGeometrySnapshot(input, { includeInputSnapshot: true }),
        staticFeatures: null,
        summary: null,
        framesF64: new Float64Array(10 * 174),
        telemetryF64: new Float64Array(10 * 87),
      },
    ],
  };
}

describe('WP-1.4 runtime lifecycle remediation', () => {
  it('WR-P1-02: completes direct WASM EpisodeSolverHost dispose deterministically and rejects post-dispose calls with E_DISPOSED', async () => {
    const bindings = makeMockWasmBindings();
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      loadBindings: async () => bindings,
    });
    expect(host.backendKind).toBe('wasm');

    const feas = await host.evaluateFeasibility!({
      input: makePhysicsInput(),
      parameterRanges: [],
    });
    expect(feas.feasible).toBe(true);

    const started = performance.now();
    await Promise.all([host.dispose!(), host.dispose!()]);
    expect(performance.now() - started).toBeLessThan(200);

    await expect(
      host.evaluateFeasibility!({ input: makePhysicsInput(), parameterRanges: [] }),
    ).rejects.toMatchObject({ code: 'E_DISPOSED' });
    await expect(host.runSelfTests!(makePhysicsInput())).rejects.toMatchObject({
      code: 'E_DISPOSED',
    });
  });

  it('WR-P1-01: clears failed bindings load promise and recovers cleanly on subsequent call', async () => {
    let attempts = 0;
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      loadBindings: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new ProtocolException('E_WASM_INIT', 'transient wasm fetch error');
        }
        return makeMockWasmBindings();
      },
    });

    try {
      await expect(
        host.evaluateFeasibility!({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({ code: 'E_WASM_INIT' });
      expect(attempts).toBe(1);

      const recovered = await host.evaluateFeasibility!({
        input: makePhysicsInput(),
        parameterRanges: [],
      });
      expect(recovered.feasible).toBe(true);
      expect(attempts).toBe(2);
    } finally {
      await host.dispose?.();
    }
  });

  it('WR-P1-03: maps plain WASM non-fatal errors without poisoning subsequent direct host calls', async () => {
    let callCount = 0;
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings: makeMockWasmBindings({
        evaluate_feasibility_and_slices: () => {
          callCount += 1;
          if (callCount === 1) {
            throw { code: 'E_BAD_CONFIG', message: 'invalid setup range', fatal: false };
          }
          if (callCount === 2) {
            return '{not-json';
          }
          return JSON.stringify(makeFeasibilityReport(true));
        },
      }),
    });

    try {
      await expect(
        host.evaluateFeasibility!({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({
        code: 'E_BAD_CONFIG',
        fatal: false,
      });

      await expect(
        host.evaluateFeasibility!({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({
        code: 'E_INTERNAL',
      });

      const ok = await host.evaluateFeasibility!({
        input: makePhysicsInput(),
        parameterRanges: [],
      });
      expect(ok.feasible).toBe(true);
    } finally {
      await host.dispose?.();
    }
  });

  it('DH-P1-01: derives replay decode epoch monotonically from host episodeEpoch instead of separate importEpoch', async () => {
    let hostEpoch = 20;
    const seenDecodeEpochs: number[] = [];
    const secondDecodeGate: { release: (() => void) | null } = { release: null };

    const solver: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(),
      cancel: vi.fn(),
      decodeReplay: vi.fn(async (req) => {
        seenDecodeEpochs.push(req.episodeEpoch);
        if (seenDecodeEpochs.length === 2) {
          await new Promise<void>((resolve) => {
            secondDecodeGate.release = resolve;
          });
        }
        return {
          episodeEpoch: req.episodeEpoch,
          status: 'ready' as const,
          bundle: makeMockBundle(req.episodeEpoch),
        };
      }),
    };

    const host: ReplayIoHost = {
      getSolverHost: () => solver,
      getActiveBundle: () => null,
      getFocusTrackId: () => 'primary',
      getEpisodeEpoch: () => hostEpoch,
      onImportedBundle: () => {
        hostEpoch += 1;
      },
      onExitImported: vi.fn(),
      onCloneImportedToEditable: vi.fn(),
      showToast: vi.fn(),
    };

    const ctrl = createReplayIoController(host);
    const rawBytes = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 0, 1, 2, 3]);

    const first = await ctrl.importReplayFile(rawBytes, 'run1.fs01replay');
    expect(first.bundle.episodeEpoch).toBe(21);
    expect(seenDecodeEpochs).toEqual([21]);
    expect(hostEpoch).toBe(21);

    const secondPromise = ctrl.importReplayFile(rawBytes, 'run2.fs01replay');
    await Promise.resolve();
    await Promise.resolve();
    expect(seenDecodeEpochs).toEqual([21, 22]);
    hostEpoch = 23;
    secondDecodeGate.release?.();
    await expect(secondPromise).rejects.toMatchObject({ code: 'E_CANCELLED' });

    const third = await ctrl.importReplayFile(rawBytes, 'run3.fs01replay');
    expect(third.bundle.episodeEpoch).toBe(24);
    expect(seenDecodeEpochs).toEqual([21, 22, 24]);
    expect(hostEpoch).toBe(24);

    ctrl.dispose();
  });

  it('WR-P1-04: guards cold-boot readiness against solve errors and cancellations while allowing legal infeasible suspend', async () => {
    let solveMode: 'throw' | 'cancel' | 'ready' = 'throw';
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => makeFeasibilityReport(true),
      solve: async (req) => {
        if (solveMode === 'throw') {
          throw new ProtocolException('E_NUMERICS', 'initial solver trap');
        }
        if (solveMode === 'cancel') {
          return { episodeEpoch: req.episodeEpoch, cancelled: true };
        }
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: { ...makeMockBundle(req.episodeEpoch), sourceKind: 'live-experiment' },
        };
      },
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: vi.fn(),
    };

    const store = createWorkstationStore({
      storage: null,
      episodeSolver: host,
      autoStart: false,
      headlessViewport: true,
    });
    try {
      await expect(store.boot()).rejects.toThrow('initial solver trap');
      expect(store.appReady()).toBe(false);
      expect(store.bootError()).toContain('initial solver trap');

      solveMode = 'cancel';
      await expect(store.boot()).rejects.toMatchObject({ code: 'E_CANCELLED' });
      expect(store.appReady()).toBe(false);
      expect(store.bootError()).not.toBeNull();

      solveMode = 'ready';
      await store.boot();
      expect(store.appReady()).toBe(true);
      expect(store.bootError()).toBeNull();
    } finally {
      store.dispose();
    }

    const infeasibleStore = createWorkstationStore({
      storage: null,
      episodeSolver: {
        backendKind: 'custom',
        evaluateFeasibilitySync: () => makeFeasibilityReport(false),
        solve: vi.fn(),
        cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
      headlessViewport: true,
    });
    try {
      await infeasibleStore.boot();
      expect(infeasibleStore.physics.suspended()).toBe(true);
      expect(infeasibleStore.appReady()).toBe(true);
      expect(infeasibleStore.bootError()).toBeNull();
    } finally {
      infeasibleStore.dispose();
    }
  });

  it('WR-P1-05: resets viewportMountStarted on unmountViewport and catches mountViewport renderer failures cleanly', async () => {
    const okHost: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => makeFeasibilityReport(true),
      solve: async (req) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: { ...makeMockBundle(req.episodeEpoch), sourceKind: 'live-experiment' },
      }),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: vi.fn(),
    };

    const fakeContainer = { clientWidth: 800, clientHeight: 500 } as unknown as HTMLElement;
    let releaseFactory!: () => void;
    const storeUnmount = createWorkstationStore({
      storage: null,
      episodeSolver: okHost,
      rendererFactory: () =>
        new Promise((resolve) => {
          releaseFactory = () =>
            resolve({
              dispose: vi.fn(),
            } as never);
        }),
      autoStart: false,
    });
    try {
      const mountP = storeUnmount.viewport.mountViewport(fakeContainer);
      storeUnmount.viewport.unmountViewport();
      await storeUnmount.boot();
      expect(storeUnmount.viewport.presentationState()).toBe('dormant');
      expect(storeUnmount.appReady()).toBe(false);
      releaseFactory();
      await mountP;
      expect(storeUnmount.viewport.mounted()).toBe(false);
    } finally {
      storeUnmount.dispose();
    }

    const storeFailViewport = createWorkstationStore({
      storage: null,
      episodeSolver: okHost,
      rendererFactory: async () => {
        throw new Error('WebGL2 context unavailable');
      },
      autoStart: false,
    });
    try {
      await storeFailViewport.viewport.mountViewport(fakeContainer);
      expect(storeFailViewport.viewport.mounted()).toBe(false);
      expect(storeFailViewport.viewport.presentationState()).toBe('failed');
      expect(storeFailViewport.viewport.presenting()).toBe(false);
      expect(storeFailViewport.bootError()).toContain('WebGL2 context unavailable');

      await storeFailViewport.boot();
      expect(storeFailViewport.bootError()).toContain('WebGL2 context unavailable');
      expect(storeFailViewport.viewport.presentationState()).toBe('failed');
      expect(storeFailViewport.appReady()).toBe(false);

      storeFailViewport.excitationTabs.openDimension('driver');
      storeFailViewport.excitationTabs.addKeyframe({ dimension: 'driver', channel: 'throttle' }, 0.5, 0.8);
      const throttleCurve = storeFailViewport.excitationTabs.getCurve({ dimension: 'driver', channel: 'throttle' });
      expect(throttleCurve).not.toBeNull();
      expect(throttleCurve!.keyframes.every((kf) => kf.y >= 0 && kf.y <= 1)).toBe(true);

      storeFailViewport.excitationTabs.applyModalHammerPulse('heave', 20);
      expect(storeFailViewport.excitationTabs.getCurve({ dimension: 'driver', channel: 'throttle' })).not.toBeNull();
      expect(storeFailViewport.excitationTabs.getCurve({ dimension: 'road', corner: 0 })).not.toBeNull();

      expect(typeof storeFailViewport.oscilloscopeStack.resizeLane).toBe('function');
      expect(typeof storeFailViewport.oscilloscopeStack.resizeFrictionCanvas).toBe('function');
      expect(typeof storeFailViewport.oscilloscopeStack.resizeGgCanvas).toBe('function');
    } finally {
      storeFailViewport.dispose();
    }
  });
});
