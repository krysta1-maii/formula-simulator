import { describe, expect, it, vi } from 'vitest';
import {
  FS01_REPLAY_MAGIC_BYTES,
  ProtocolException,
  WORKER_PROTOCOL,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  type EpisodeBundleV2,
  type WorkerEndpoint,
  type WorkerRequest,
  type WorkerResponse,
} from '@fs01/protocol';
import {
  makeFeasibilityReport,
  makeInit,
  makePhysicsInput,
  makeReady,
} from '../../../packages/protocol/test/fixtures';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import { createReplayIoController, type ReplayIoHost } from '../src/domain/replay/controller';
import { createEpisodeWorkerClient } from '../src/runtime/episode-client';
import {
  PhysicsWorkerRuntime,
  type PhysicsWorkerAdapter,
  type WorkerHost,
} from '../src/runtime/worker-runtime';

interface MockEpisodeWorkerRecord {
  readonly endpoint: WorkerEndpoint;
  readonly requests: WorkerRequest[];
  readonly sendResponse: (
    type: WorkerResponse['type'],
    requestId: string | null,
    payload: unknown,
    sessionOverride?: string,
  ) => void;
  readonly triggerError: (message: string) => void;
  readonly triggerMessageError: () => void;
  readonly isTerminated: () => boolean;
}

function createMockEpisodeEndpoint(opts: {
  autoReady?: boolean;
  autoDisposeAck?: 'disposed' | 'error' | 'hold';
  onRequest?: (req: WorkerRequest, rec: MockEpisodeWorkerRecord) => void;
} = {}): MockEpisodeWorkerRecord {
  const autoReady = opts.autoReady ?? true;
  const autoDisposeAck = opts.autoDisposeAck ?? 'disposed';
  const requests: WorkerRequest[] = [];
  let terminated = false;
  let seq = 0;
  let activeSessionId = '';
  let activeEpoch = 1;

  const endpoint: WorkerEndpoint = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(message: unknown) {
      const req = message as WorkerRequest;
      requests.push(req);
      activeSessionId = req.sessionId;
      activeEpoch = req.epoch;
      if (req.type === 'init' && autoReady) {
        queueMicrotask(() => {
          rec.sendResponse('ready', req.requestId, {
            ...makeReady(),
            sessionId: req.sessionId,
            epoch: req.epoch,
          });
        });
        return;
      }
      if (req.type === 'dispose' && autoDisposeAck !== 'hold') {
        queueMicrotask(() => {
          if (autoDisposeAck === 'disposed') {
            rec.sendResponse('disposed', req.requestId, null);
          } else {
            rec.sendResponse('error', req.requestId, {
              code: 'E_DISPOSED',
              sessionId: null,
              requestId: null,
              fatal: false,
              message: 'already disposed',
              details: null,
            });
          }
        });
        return;
      }
      opts.onRequest?.(req, rec);
    },
    terminate() {
      terminated = true;
    },
  };

  const rec: MockEpisodeWorkerRecord = {
    endpoint,
    requests,
    sendResponse(type, requestId, payload, sessionOverride) {
      endpoint.onmessage?.({
        data: {
          protocol: WORKER_PROTOCOL,
          sessionId: sessionOverride ?? activeSessionId,
          epoch: activeEpoch,
          seq: ++seq,
          requestId,
          type,
          payload,
        },
      } as MessageEvent<unknown>);
    },
    triggerError(message: string) {
      endpoint.onerror?.({ message } as ErrorEvent);
    },
    triggerMessageError() {
      endpoint.onmessageerror?.({} as MessageEvent<unknown>);
    },
    isTerminated: () => terminated,
  };

  return rec;
}

function makeMockBundle(episodeEpoch: number): EpisodeBundleV2 {
  const input = createDefaultPhysicsInputV1();
  return {
    version: 2,
    episodeEpoch,
    mode: 'dynamic',
    sourceKind: 'imported-file',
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
        telemetryF64: new Float64Array(10 * 84),
      },
    ],
  };
}

describe('WP-1.4 runtime lifecycle remediation', () => {
  it('WR-P1-02: completes dispose immediately on disposed/error ACK and shares disposePromise across concurrent callers', async () => {
    const worker = createMockEpisodeEndpoint({
      autoDisposeAck: 'hold',
      onRequest(req, rec) {
        if (req.type === 'evaluateFeasibility') {
          queueMicrotask(() => {
            rec.sendResponse('feasibilityResult', req.requestId, makeFeasibilityReport(true));
          });
        }
      },
    });
    const client = createEpisodeWorkerClient({ endpointFactory: () => worker.endpoint });

    const feas = await client.evaluateFeasibility({
      input: makePhysicsInput(),
      parameterRanges: [],
    });
    expect(feas.feasible).toBe(true);

    const started = performance.now();
    const p1 = client.dispose();
    const p2 = client.dispose();
    expect(p1).toBe(p2);

    await expect(
      client.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] }),
    ).rejects.toMatchObject({ code: 'E_DISPOSED' });

    const disposeReq = worker.requests.find((r) => r.type === 'dispose');
    expect(disposeReq).toBeDefined();
    worker.sendResponse('disposed', disposeReq!.requestId, null);

    await Promise.all([p1, p2]);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    expect(worker.isTerminated()).toBe(true);

    const errorAckWorker = createMockEpisodeEndpoint({
      autoDisposeAck: 'error',
      onRequest(req, rec) {
        if (req.type === 'evaluateFeasibility') {
          queueMicrotask(() => {
            rec.sendResponse('feasibilityResult', req.requestId, makeFeasibilityReport(true));
          });
        }
      },
    });
    const client2 = createEpisodeWorkerClient({ endpointFactory: () => errorAckWorker.endpoint });
    await client2.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] });
    const started2 = performance.now();
    await client2.dispose();
    expect(performance.now() - started2).toBeLessThan(500);
    expect(errorAckWorker.isTerminated()).toBe(true);
  });

  it('WR-P1-01: terminates crashed owned worker, resets seq to 0, rotates sessionId, and auto-recovers on next call', async () => {
    const spawned: MockEpisodeWorkerRecord[] = [];
    const client = createEpisodeWorkerClient({
      endpointFactory: () => {
        const idx = spawned.length;
        const rec = createMockEpisodeEndpoint({
          onRequest(req, current) {
            if (req.type === 'evaluateFeasibility') {
              queueMicrotask(() => {
                if (idx === 0) {
                  current.sendResponse('error', req.requestId, {
                    code: 'E_NUMERICS',
                    sessionId: null,
                    requestId: null,
                    fatal: true,
                    message: 'simulated fatal crash',
                    details: null,
                  });
                } else if (idx === 1) {
                  current.triggerError('worker uncaught runtime error');
                } else if (idx === 2) {
                  current.triggerMessageError();
                } else {
                  current.sendResponse('feasibilityResult', req.requestId, makeFeasibilityReport(true));
                }
              });
            }
          },
        });
        spawned.push(rec);
        return rec.endpoint;
      },
    });

    try {
      await expect(
        client.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({ code: 'E_NUMERICS', fatal: true });
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.isTerminated()).toBe(true);

      await expect(
        client.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({ code: 'E_INTERNAL' });
      expect(spawned).toHaveLength(2);
      expect(spawned[1]!.isTerminated()).toBe(true);
      expect(spawned[1]!.requests[0]!.type).toBe('init');
      expect(spawned[1]!.requests[0]!.seq).toBe(1);
      expect(spawned[1]!.requests[0]!.sessionId).not.toBe(spawned[0]!.requests[0]!.sessionId);

      await expect(
        client.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({ code: 'E_BAD_MESSAGE' });
      expect(spawned).toHaveLength(3);
      expect(spawned[2]!.isTerminated()).toBe(true);
      expect(spawned[2]!.requests[0]!.seq).toBe(1);
      expect(spawned[2]!.requests[0]!.sessionId).not.toBe(spawned[1]!.requests[0]!.sessionId);

      const recovered = await client.evaluateFeasibility({
        input: makePhysicsInput(),
        parameterRanges: [],
      });
      expect(recovered.feasible).toBe(true);
      expect(spawned).toHaveLength(4);
      expect(spawned[3]!.requests[0]!.type).toBe('init');
      expect(spawned[3]!.requests[0]!.seq).toBe(1);
      expect(spawned[3]!.requests[0]!.sessionId).not.toBe(spawned[2]!.requests[0]!.sessionId);
    } finally {
      await client.dispose();
    }
  });

  it('WR-P1-03: backfills requestId/sessionId in worker-runtime error envelopes and resolves envelope requestId fallback in episode-client', async () => {
    const messages: WorkerResponse[] = [];
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        messages.push(message as WorkerResponse);
      },
    };
    const adapter: PhysicsWorkerAdapter = {
      initialize(init) {
        if (init.sessionId === 'fail-init-sess') {
          throw new ProtocolException('E_WASM_INIT', 'init failed without ids');
        }
        return { ...makeReady(), sessionId: init.sessionId, epoch: init.epoch };
      },
      execute() {
        throw new ProtocolException('E_BAD_CONFIG', 'non-fatal execute error without ids');
      },
    };

    const failInitRuntime = new PhysicsWorkerRuntime(host, adapter);
    host.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId: 'fail-init-sess',
        seq: 1,
        requestId: 'req-init-fail',
        epoch: 1,
        type: 'init',
        payload: { ...makeInit(), sessionId: 'fail-init-sess' },
      },
    } as MessageEvent<unknown>);
    await new Promise((r) => setTimeout(r, 15));
    expect(messages[0]).toMatchObject({
      type: 'error',
      sessionId: 'fail-init-sess',
      requestId: 'req-init-fail',
      payload: {
        code: 'E_WASM_INIT',
        sessionId: 'fail-init-sess',
        requestId: 'req-init-fail',
        fatal: true,
      },
    });
    await failInitRuntime.dispose();

    const activeMessages: WorkerResponse[] = [];
    const activeHost: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        activeMessages.push(message as WorkerResponse);
      },
    };
    const activeRuntime = new PhysicsWorkerRuntime(activeHost, adapter);
    activeHost.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId: 'sess-live',
        seq: 1,
        requestId: 'req-init-ok',
        epoch: 1,
        type: 'init',
        payload: { ...makeInit(), sessionId: 'sess-live' },
      },
    } as MessageEvent<unknown>);
    activeHost.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId: 'sess-live',
        seq: 2,
        requestId: 'req-feas-err',
        epoch: 1,
        type: 'evaluateFeasibility',
        payload: { input: makePhysicsInput(), parameterRanges: [] },
      },
    } as MessageEvent<unknown>);
    await new Promise((r) => setTimeout(r, 15));
    const errEnv = activeMessages.find((m) => m.type === 'error');
    expect(errEnv).toMatchObject({
      sessionId: 'sess-live',
      requestId: 'req-feas-err',
      payload: {
        code: 'E_BAD_CONFIG',
        sessionId: 'sess-live',
        requestId: 'req-feas-err',
        fatal: false,
      },
    });
    expect(activeRuntime.isStopped).toBe(false);
    await activeRuntime.dispose();

    let callCount = 0;
    const worker = createMockEpisodeEndpoint({
      onRequest(req, rec) {
        if (req.type === 'evaluateFeasibility') {
          callCount += 1;
          queueMicrotask(() => {
            if (callCount === 1) {
              rec.sendResponse('error', req.requestId, {
                code: 'E_BAD_CONFIG',
                sessionId: null,
                requestId: null,
                fatal: false,
                message: 'payload missing requestId',
                details: null,
              });
            } else if (callCount === 2) {
              rec.sendResponse('error', req.requestId, { invalidPayload: 123 });
            } else {
              rec.sendResponse('feasibilityResult', req.requestId, makeFeasibilityReport(true));
            }
          });
        }
      },
    });
    const client = createEpisodeWorkerClient({ endpointFactory: () => worker.endpoint });
    try {
      await expect(
        client.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({
        code: 'E_BAD_CONFIG',
        fatal: false,
      });
      expect(worker.isTerminated()).toBe(false);

      await expect(
        client.evaluateFeasibility({ input: makePhysicsInput(), parameterRanges: [] }),
      ).rejects.toMatchObject({
        code: 'E_BAD_MESSAGE',
        fatal: false,
      });
      expect(worker.isTerminated()).toBe(false);

      const ok = await client.evaluateFeasibility({
        input: makePhysicsInput(),
        parameterRanges: [],
      });
      expect(ok.feasible).toBe(true);
    } finally {
      await client.dispose();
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
      getPhysicsInput: () => createDefaultPhysicsInputV1(),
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
    });
    try {
      await expect(store.bootWorker()).rejects.toThrow('initial solver trap');
      expect(store.appReady()).toBe(false);
      expect(store.bootError()).toContain('initial solver trap');

      solveMode = 'cancel';
      await expect(store.bootWorker()).rejects.toMatchObject({ code: 'E_CANCELLED' });
      expect(store.appReady()).toBe(false);
      expect(store.bootError()).not.toBeNull();

      solveMode = 'ready';
      await store.bootWorker();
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
    });
    try {
      await infeasibleStore.bootWorker();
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
      await storeUnmount.bootWorker();
      expect(storeUnmount.appReady()).toBe(true);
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
      expect(storeFailViewport.bootError()).toContain('WebGL2 context unavailable');

      await storeFailViewport.bootWorker();
      expect(storeFailViewport.bootError()).toContain('WebGL2 context unavailable');
      expect(storeFailViewport.appReady()).toBe(true);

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
