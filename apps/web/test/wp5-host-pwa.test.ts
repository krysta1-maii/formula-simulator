import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  type EpisodeSolveRequest,
  type ExcitationFunctionsV1,
  type WorkerEndpoint,
  type WorkerResponse,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_2D_FALLBACK_ATTR,
  OSCILLOSCOPE_2D_FALLBACK_SYMBOL,
} from '../../../packages/oscilloscope/src/waveform';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { createEpisodeWorkerClient } from '../src/runtime/episode-client';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const baseBindingsPromise = instantiateWasmBindings(wasmBytes);
const baseInput = createDefaultPhysicsInputV1();

function makeDynamicExcitation(spanS = 0.4): ExcitationFunctionsV1 {
  const exc = createEmptyExcitationFunctions('time_t', spanS);
  const bump = {
    keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 20 }],
    clampOutside: false,
  };
  exc.road = {
    dispatchMode: 'left',
    corners: [bump, null, bump, null],
  };
  return exc;
}

function makeEpisodeRequest(overrides: Partial<EpisodeSolveRequest> = {}): EpisodeSolveRequest {
  return {
    episodeEpoch: 1,
    tracks: [
      {
        id: 'baseline',
        label: 'Baseline',
        vehicle: structuredClone(baseInput.vehicle),
        setup: { ...baseInput.setup },
      },
    ],
    boundary: {
      ...baseInput.boundary,
      speedKph: 160,
      speedHold: true,
    },
    excitation: null,
    stepHz: 500,
    seed: 0,
    chunkSamples: 32,
    ...overrides,
  };
}

describe('HOST-01: v0.11.0 Batch Episode Worker zero-clock idle', () => {
  it('emits only explicit episode/protocol responses with zero background timer messages across steady & dynamic solves', async () => {
    const rawBindings = await baseBindingsPromise;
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

    const adapter = createWasmPhysicsAdapter({
      loadBindings: async () => rawBindings,
    });
    const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
    const client = createEpisodeWorkerClient({ endpoint: clientEndpoint });

    try {
      const steady = await client.solve(makeEpisodeRequest({ episodeEpoch: 1, excitation: null }));
      expect(steady.cancelled).toBe(false);
      expect(adapter.isEpisodeSolving()).toBe(false);

      const countAfterSteady = emittedResponses.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(emittedResponses.length).toBe(countAfterSteady);

      const dyn = await client.solve(
        makeEpisodeRequest({ episodeEpoch: 2, excitation: makeDynamicExcitation(0.4) }),
      );
      expect(dyn.cancelled).toBe(false);
      expect(adapter.isEpisodeSolving()).toBe(false);

      const countAfterDynamic = emittedResponses.length;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(emittedResponses.length).toBe(countAfterDynamic);

      const allowedTypes = new Set([
        'ready',
        'episodeProgress',
        'episodeComplete',
        'episodeCancelled',
        'feasibilityResult',
        'selfTestReport',
        'replayExported',
        'disposed',
      ]);
      for (const msg of emittedResponses) {
        expect(allowedTypes.has(msg.type)).toBe(true);
      }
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
    const cancelAck = await host.cancel(9);
    expect(cancelAck).toEqual({ episodeEpoch: 9, cancelled: true });
    expect(
      invoked.some(
        (i) => i.cmd === 'fs01_cancel_episode_bundle' && (i.payload as { episodeEpoch: number }).episodeEpoch === 9,
      ),
    ).toBe(true);

    rejectPendingSolve({ code: 'E_CANCELLED', message: 'episode bundle solve cancelled', fatal: false });
    const solveOutcome = await solvePromise;
    expect(solveOutcome).toEqual({ episodeEpoch: 9, cancelled: true });

    await host.dispose?.();
  });
});

describe('ENG-04: CDP Canvas2D oscilloscope fallback separation & gate-report PASS/FAIL status', () => {
  it('counts tagged oscilloscope 2D fallback separately while keeping 3D texture uploads strictly zero-tolerance', async () => {
    const cdpUrl = new URL('../../../tools/lib/cdp.mjs', import.meta.url).href;
    const cdpModule = (await import(cdpUrl)) as {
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

    const rogueCanvas = new FakeCanvas();
    rogueCanvas.id = 'rogue3dBaker';
    expect(rogueCanvas.getContext('2d')).toBeTruthy();
    expect(probe.snapshot()).toMatchObject({
      canvas2dContexts: 2,
      oscilloscope2dFallbackContexts: 1,
      nonExemptCanvas2dContexts: 1,
      canvas2dTextureUploads: 0,
    });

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
    const gateReport = (await import(gateReportUrl)) as {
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
