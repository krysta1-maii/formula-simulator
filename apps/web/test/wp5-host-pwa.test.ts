import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PhysicsWorkerClient,
  ProtocolException,
  createEmptyExcitationProgram,
  type EpisodeSolveRequest,
  type SweepRequestV1,
  type WorkerEndpoint,
  type WorkerResponse,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_2D_FALLBACK_ATTR,
  OSCILLOSCOPE_2D_FALLBACK_SYMBOL,
} from '../../../packages/oscilloscope/src/waveform';
import { makeReady, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import {
  STALE_APP_VERSION_PROMPT,
  createDefaultSweepPoolFactory,
  isCrossVersionWorkerLoadError,
} from '../src/app/composition/sweep-runtime';
import { createEpisodeWorkerClient } from '../src/runtime/episode-client';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
  type WasmBindings,
} from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const baseBindingsPromise = instantiateWasmBindings(wasmBytes);
const baseConfig = makeReady('transferable').config;

function makeDynamicProgram(spanS = 0.4, tailS = 0.1) {
  const prog = createEmptyExcitationProgram('time_t', spanS);
  prog.startTime = 0;
  prog.tailDurationS = tailS;
  const bump = {
    keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 20 }],
    clampOutside: false,
  };
  prog.road = {
    dispatchMode: 'left',
    corners: [bump, null, bump, null],
  };
  return prog;
}

function makeEpisodeRequest(overrides: Partial<EpisodeSolveRequest> = {}): EpisodeSolveRequest {
  return {
    episodeEpoch: 1,
    tracks: [
      {
        id: 'baseline',
        label: 'Baseline',
        spec: { ...baseConfig.spec },
        setup: { ...baseConfig.setup },
      },
    ],
    condition: {
      ...baseConfig.condition,
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: 160,
      speedHold: true,
    },
    program: null,
    input: null,
    durationS: null,
    stepHz: 500,
    seed: 0,
    chunkSamples: 32,
    ...overrides,
  };
}

describe('HOST-01: Batch Episode Worker zero-clock idle', () => {
  it('runs 0 plan_step ticks and emits 0 unsubscribed frame/telemetry messages across 1s idle after steady & dynamic solves', async () => {
    const rawBindings = await baseBindingsPromise;
    let planStepCalls = 0;
    const countingBindings: WasmBindings = new Proxy(rawBindings, {
      get(target, prop, receiver) {
        if (prop === 'plan_step') {
          return (handle: number, dt: number) => {
            planStepCalls += 1;
            return target.plan_step(handle, dt);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const channel = new MessageChannel();
    const emittedResponses: WorkerResponse[] = [];
    const workerHost: WorkerHost = {
      onmessage: null,
      postMessage(message, transfer = []) {
        emittedResponses.push(message as WorkerResponse);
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
    channel.port1.on('message', (data) => {
      clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port2.on('message', (data) => {
      workerHost.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port1.start();
    channel.port2.start();

    const runningChanges: boolean[] = [];
    const adapter = createWasmPhysicsAdapter({
      loadBindings: async () => countingBindings,
      onRunningChange: (running) => runningChanges.push(running),
    });
    const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
    const client = createEpisodeWorkerClient({ endpoint: clientEndpoint, initConfig: baseConfig });

    try {
      // 1. Steady-trim solve
      const steady = await client.solve(makeEpisodeRequest({ episodeEpoch: 1, program: null }));
      expect(steady.cancelled).toBe(false);
      expect(adapter.isClockRunning()).toBe(false);
      expect(runtime.isClockAutoStarted).toBe(false);
      expect(runningChanges).toEqual([false]);

      // Simulate 1.0 s of 60 Hz wall-clock worker ticks while idle
      for (let i = 0; i < 60; i += 1) {
        if (runtime.isReady && !adapter.isEpisodeSolving()) {
          if (adapter.advance(1 / 60) > 0) {
            runtime.publishLatest();
            runtime.publishTelemetrySamples();
          }
        }
      }
      expect(planStepCalls).toBe(0);

      // 2. Dynamic episode solve
      const dyn = await client.solve(
        makeEpisodeRequest({ episodeEpoch: 2, program: makeDynamicProgram(0.4, 0.1) }),
      );
      expect(dyn.cancelled).toBe(false);
      expect(adapter.isClockRunning()).toBe(false);

      // Simulate another 1.0 s of 60 Hz wall-clock worker ticks while idle
      for (let i = 0; i < 60; i += 1) {
        if (runtime.isReady && !adapter.isEpisodeSolving()) {
          if (adapter.advance(1 / 60) > 0) {
            runtime.publishLatest();
            runtime.publishTelemetrySamples();
          }
        }
      }
      expect(planStepCalls).toBe(0);

      // Verify zero unsubscribed live `frame` or `telemetrySamples` messages were ever sent
      const unsubscribed = emittedResponses.filter(
        (m) => m.type === 'frame' || m.type === 'telemetrySamples',
      );
      expect(unsubscribed).toHaveLength(0);
    } finally {
      await client.dispose();
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('preserves legacy realtime autoStartClock=true default, play/pause, and stepForward', async () => {
    const rawBindings = await baseBindingsPromise;
    let planStepCalls = 0;
    const countingBindings: WasmBindings = new Proxy(rawBindings, {
      get(target, prop, receiver) {
        if (prop === 'plan_step') {
          return (handle: number, dt: number) => {
            planStepCalls += 1;
            return target.plan_step(handle, dt);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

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
    channel.port1.on('message', (data) => {
      clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port2.on('message', (data) => {
      workerHost.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port1.start();
    channel.port2.start();

    const runningChanges: boolean[] = [];
    const adapter = createWasmPhysicsAdapter({
      loadBindings: async () => countingBindings,
      onRunningChange: (running) => runningChanges.push(running),
    });
    const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
    const client = new PhysicsWorkerClient(clientEndpoint, { crossOriginIsolated: false });

    try {
      await client.init({
        protocolVersion: 5,
        sessionId: 'legacy-realtime',
        epoch: 1,
        config: baseConfig,
        stepHz: 500,
        seed: 0,
        transport: 'transferable',
        recordReplay: false,
      });
      expect(adapter.isClockRunning()).toBe(true);
      expect(runtime.isClockAutoStarted).toBe(true);
      expect(runningChanges[0]).toBe(true);

      expect(adapter.advance(1 / 60)).toBeGreaterThan(0);
      expect(planStepCalls).toBe(1);

      await client.control('pause');
      expect(adapter.isClockRunning()).toBe(false);
      expect(adapter.advance(1 / 60)).toBe(0);
      expect(planStepCalls).toBe(1);

      await client.control('stepForward');
      expect(adapter.isClockRunning()).toBe(false);

      await client.control('play');
      expect(adapter.isClockRunning()).toBe(true);
      expect(adapter.advance(1 / 60)).toBeGreaterThan(0);
      expect(planStepCalls).toBe(2);
    } finally {
      await client.dispose();
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    }
  });
});

describe('HOST-02: Tauri episode cancellation IPC wiring', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      globalThis.window = originalWindow;
    }
  });

  it('invokes fs01_cancel_episode_bundle and converts E_CANCELLED IPC rejections into clean cancelled outcomes', async () => {
    const invoked: Array<{ cmd: string; payload: unknown }> = [];
    let rejectPendingSolve!: (err: unknown) => void;

    const mockInternals = {
      invoke: vi.fn((cmd: string, payload?: unknown) => {
        invoked.push({ cmd, payload });
        if (cmd === 'fs01_solve_episode_bundle') {
          return new Promise<unknown>((_resolve, reject) => {
            rejectPendingSolve = reject;
          });
        }
        if (cmd === 'fs01_cancel_episode_bundle') {
          return Promise.resolve(true);
        }
        return Promise.resolve(null);
      }),
      transformCallback: () => 1,
      unregisterCallback: () => undefined,
    };

    (globalThis as { window: unknown }).window = {
      __TAURI_INTERNALS__: mockInternals,
      location: { protocol: 'tauri:', hostname: 'localhost' },
    };

    const host = createWorkstationEpisodeSolverHost({ preferBackend: 'tauri' });
    expect(host.backendKind).toBe('tauri');

    const solvePromise = host.solve(makeEpisodeRequest({ episodeEpoch: 9 }));
    // Cancel in-flight epoch 9 via host.cancel()
    const cancelAck = await host.cancel(9);
    expect(cancelAck).toEqual({ episodeEpoch: 9, cancelled: true });
    expect(invoked.some((i) => i.cmd === 'fs01_cancel_episode_bundle' && (i.payload as { episodeEpoch: number }).episodeEpoch === 9)).toBe(true);

    // Rust native handler rejects with DesktopError { code: 'E_CANCELLED', ... }
    rejectPendingSolve({ code: 'E_CANCELLED', message: 'episode bundle solve cancelled', fatal: false });
    const solveOutcome = await solvePromise;
    expect(solveOutcome).toEqual({ episodeEpoch: 9, cancelled: true });

    await host.dispose?.();
  });
});

describe('HOST-03: Cross-version 404 lazy Worker load recovery prompts', () => {
  it('wraps SweepWorkerPool cross-version 404 / chunk load errors with actionable save-and-reload prompt', async () => {
    expect(isCrossVersionWorkerLoadError(new Error('HTTP 404 Not Found: /assets/physics.worker-a1b2c3d4.js'))).toBe(true);
    expect(isCrossVersionWorkerLoadError(new ProtocolException('E_WASM_INIT', 'Failed to fetch wasm'))).toBe(true);
    expect(isCrossVersionWorkerLoadError(new ProtocolException('E_SWEEP_INVALID', 'bad axis'))).toBe(false);

    const detectedPrompts: string[] = [];
    const factory = createDefaultSweepPoolFactory({
      onStaleVersionDetected: (prompt) => detectedPrompts.push(prompt),
      sweepClientFactory: () => {
        throw new Error('Failed to load script /assets/physics.worker-aaaa1111.js (404 Not Found)');
      },
    });

    expect(() => factory({ concurrency: 1, view: baseConfig.view })).toThrowError(
      expect.objectContaining({
        code: 'E_WASM_INIT',
        message: STALE_APP_VERSION_PROMPT,
      }),
    );
    expect(detectedPrompts).toEqual([STALE_APP_VERSION_PROMPT]);

    // Also test async rejection during startSweep (e.g., WASM chunk 404 inside worker init)
    const detectedAsync: string[] = [];
    const asyncFactory = createDefaultSweepPoolFactory({
      onStaleVersionDetected: (prompt) => detectedAsync.push(prompt),
      loadBindings: async () => {
        throw new ProtocolException('E_WASM_INIT', 'HTTP 404 for /assets/fs01_wasm_bg-aaaa1111.wasm');
      },
      sweepClientFactory: () => ({
        isReady: false,
        async init() {
          throw new ProtocolException('E_INTERNAL', 'Physics Worker error', {
            details: { message: 'Failed to fetch dynamically imported module (404)' },
          });
        },
        async dispose() {},
      } as never),
    });

    const runner = asyncFactory({ concurrency: 1, view: baseConfig.view });
    const req: SweepRequestV1 = makeSweepRequest();
    await expect(runner.startSweep(req)).rejects.toMatchObject({
      code: 'E_WASM_INIT',
      message: STALE_APP_VERSION_PROMPT,
    });
    expect(detectedAsync).toEqual([STALE_APP_VERSION_PROMPT]);
    await runner.dispose();
  });

  it('surfaces actionable recovery prompt when EpisodeWorkerClient encounters a cold 404 worker load error', async () => {
    let onErrorHandler: WorkerEndpoint['onerror'] = null;
    const fakeEndpoint: WorkerEndpoint = {
      onmessage: null,
      set onerror(fn) {
        onErrorHandler = fn;
      },
      get onerror() {
        return onErrorHandler;
      },
      onmessageerror: null,
      postMessage() {
        queueMicrotask(() => {
          onErrorHandler?.({ message: '' } as ErrorEvent);
        });
      },
      terminate() {},
    };

    const client = createEpisodeWorkerClient({ endpoint: fakeEndpoint, initConfig: baseConfig });
    try {
      await expect(client.solve(makeEpisodeRequest())).rejects.toMatchObject({
        code: 'E_WASM_INIT',
        message: STALE_APP_VERSION_PROMPT,
      });
    } finally {
      await client.dispose();
    }
  });
});

describe('ENG-04: CDP Canvas2D oscilloscope fallback separation & gate-report PASS/FAIL status', () => {
  it('counts tagged oscilloscope 2D fallback separately while keeping 3D texture uploads strictly zero-tolerance', async () => {
    const cdpUrl = new URL('../../../tools/lib/cdp.mjs', import.meta.url).href;
    const cdpModule = (await import(/* @vite-ignore */ cdpUrl)) as {
      buildCanvas2dUploadProbeScript: (opts: { globalName: string; trackLongTasks: boolean }) => string;
    };
    const script = cdpModule.buildCanvas2dUploadProbeScript({
      globalName: '__FS01_TEST_PROBE__',
      trackLongTasks: false,
    });

    class FakeCanvas {
      id = '';
      attrs = new Map<string, string>();
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      getAttribute(k: string) {
        return this.attrs.get(k) ?? null;
      }
      getContext(type: string) {
        if (type === '2d') {
          return {
            getImageData: () => ({ data: { buffer: new ArrayBuffer(16) } }),
          };
        }
        return null;
      }
    }
    class FakeWebGL2 {
      texImage2D(_target: number, _level: number, _internal: number, _format: number, _type: number, _source: unknown) {
        return undefined;
      }
    }
    class FakeGPUQueue {
      copyExternalImageToTexture(_source: { source: unknown }) {
        return undefined;
      }
    }

    const sandbox: Record<string, unknown> = {
      HTMLCanvasElement: FakeCanvas,
      WebGL2RenderingContext: FakeWebGL2,
      GPUQueue: FakeGPUQueue,
      WeakSet,
      Object,
      Symbol,
      Error,
      window: {},
    };
    (sandbox.window as Record<string, unknown>).window = sandbox.window;
    vm.runInNewContext(script, sandbox);

    const probe = (sandbox.window as { __FS01_TEST_PROBE__: { snapshot: () => Record<string, unknown> } }).__FS01_TEST_PROBE__;

    // 1. Legitimate oscilloscope 2D fallback canvas -> counted in oscilloscope2dFallbackContexts, NOT nonExempt
    const oscCanvas = new FakeCanvas();
    oscCanvas.setAttribute(OSCILLOSCOPE_2D_FALLBACK_ATTR, 'true');
    Object.defineProperty(oscCanvas, OSCILLOSCOPE_2D_FALLBACK_SYMBOL, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    expect(oscCanvas.getContext('2d')).toBeTruthy();
    expect(probe.snapshot()).toMatchObject({
      canvas2dContexts: 1,
      oscilloscope2dFallbackContexts: 1,
      nonExemptCanvas2dContexts: 0,
      canvas2dTextureUploads: 0,
    });

    // 2. Untagged rogue 2D canvas -> counted in nonExemptCanvas2dContexts
    const rogueCanvas = new FakeCanvas();
    rogueCanvas.id = 'rogue3dBaker';
    expect(rogueCanvas.getContext('2d')).toBeTruthy();
    expect(probe.snapshot()).toMatchObject({
      canvas2dContexts: 2,
      oscilloscope2dFallbackContexts: 1,
      nonExemptCanvas2dContexts: 1,
      canvas2dTextureUploads: 0,
    });

    // 3. Uploading EVEN a tagged oscilloscope 2D canvas to 3D WebGL2 or WebGPU IMMEDIATELY trips canvas2dTextureUploads
    const gl2 = new FakeWebGL2();
    gl2.texImage2D(0, 0, 0, 0, 0, oscCanvas);
    const gpuQ = new FakeGPUQueue();
    gpuQ.copyExternalImageToTexture({ source: oscCanvas });
    expect(probe.snapshot()).toMatchObject({
      canvas2dTextureUploads: 2,
      sources: ['webgl:texImage2D', 'webgpu:copyExternalImageToTexture'],
    });
  });

  it('prints PASS when report.ok is true and FAIL when report.ok is false in finalizeGateReport', async () => {
    const gateReportUrl = new URL('../../../tools/lib/gate-report.mjs', import.meta.url).href;
    const gateReport = (await import(/* @vite-ignore */ gateReportUrl)) as {
      finalizeGateReport: (opts: {
        reportPath: string;
        report: { ok: boolean; checks: Array<{ name: string; ok: boolean }> };
        label: string;
        checks: Array<{ name: string; ok: boolean }>;
      }) => Promise<void>;
    };
    const dir = mkdtempSync(join(tmpdir(), 'fs01-eng04-report-'));
    const logs: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    const prevExitCode = process.exitCode;
    try {
      await gateReport.finalizeGateReport({
        reportPath: join(dir, 'fail.json'),
        report: { ok: false, checks: [{ name: 'a', ok: true }, { name: 'b', ok: false }] },
        label: 'Test Gate',
        checks: [{ name: 'a', ok: true }, { name: 'b', ok: false }],
      });
      expect(logs[0]).toContain('Test Gate: 1/2 checks FAIL');
      expect(process.exitCode).toBe(1);

      process.exitCode = 0;
      await gateReport.finalizeGateReport({
        reportPath: join(dir, 'pass.json'),
        report: { ok: true, checks: [{ name: 'a', ok: true }] },
        label: 'Test Gate',
        checks: [{ name: 'a', ok: true }],
      });
      expect(logs[1]).toContain('Test Gate: 1/1 checks PASS');
    } finally {
      process.exitCode = prevExitCode;
      logSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
