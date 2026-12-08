import {
  PROTOCOL_VERSION,
  PhysicsWorkerClient,
  createEmptyExcitationFunctions,
  decodeEpisodeBundle,
  validateFeasibilityReport,
  validateReplayExportResult,
  validateSelfTestReport,
  validateSweepResult,
  type BackendReady,
  type EpisodeSolveComplete,
  type SweepEventSink,
} from '@fs01/protocol';
import { makePhysicsInput, makeSweepRequest } from '../../../../packages/protocol/test/fixtures';
import { createPhysicsWorkerClient } from '../../src/runtime/worker-client';
import { SweepWorkerPool } from '../../src/runtime/sweep-worker-pool';
import { WasmSweepWorkerAdapter } from '../../src/runtime/wasm/sweep-pool-adapter';

type Client = PhysicsWorkerClient;
type Check = { name: string; ok: boolean; ms: number; detail?: unknown; error?: unknown };

const windowErrors: unknown[] = [];
const workerStats = { created: 0, terminated: 0, active: 0, errors: [] as unknown[] };
let sessionCounter = 0;

const NativeWorker = window.Worker;
window.Worker = class ObservedWorker extends NativeWorker {
  private counted = true;
  private readonly recordError = (event: ErrorEvent): void => {
    workerStats.errors.push({ message: event.message, filename: event.filename, lineno: event.lineno });
  };

  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    super(scriptURL, options);
    workerStats.created += 1;
    workerStats.active += 1;
    this.addEventListener('error', this.recordError);
  }

  override terminate(): void {
    this.removeEventListener('error', this.recordError);
    if (this.counted) {
      this.counted = false;
      workerStats.terminated += 1;
      workerStats.active -= 1;
    }
    super.terminate();
  }
};

window.addEventListener('error', (event) => {
  windowErrors.push({ message: event.message, filename: event.filename, lineno: event.lineno });
});
window.addEventListener('unhandledrejection', (event) => {
  windowErrors.push({ unhandledRejection: errorInfo(event.reason) });
});

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function errorInfo(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) {
    const value = error as { name?: unknown; message?: unknown; code?: unknown; details?: unknown; stack?: unknown };
    return {
      name: typeof value.name === 'string' ? value.name : undefined,
      message: typeof value.message === 'string' ? value.message : String(error),
      code: typeof value.code === 'string' ? value.code : undefined,
      details: value.details ?? undefined,
      stack: typeof value.stack === 'string' ? value.stack.split('\n').slice(0, 5).join('\n') : undefined,
    };
  }
  return { message: String(error) };
}

async function initClient(label: string): Promise<{ client: Client; ready: BackendReady }> {
  const client = createPhysicsWorkerClient({ requestTimeoutMs: 20_000, disposeTimeoutMs: 8_000 });
  const sessionId = `browser-${label}-${++sessionCounter}`;
  const ready = await client.init({
    protocolVersion: PROTOCOL_VERSION,
    sessionId,
    epoch: 1,
    stepHz: 500,
    seed: 17,
  });
  assert(ready.protocolVersion === PROTOCOL_VERSION, `protocolVersion must be ${PROTOCOL_VERSION}`);
  assert(ready.backend === 'wasm-worker', `real WASM backend required, got ${ready.backend}`);
  assert(ready.sessionId === sessionId, 'ready sessionId mismatch');
  return { client, ready };
}

async function runSuite(): Promise<unknown> {
  const checks: Check[] = [];
  const section = async (name: string, body: () => Promise<unknown>): Promise<unknown> => {
    const started = performance.now();
    try {
      const detail = await body();
      checks.push({ name, ok: true, ms: performance.now() - started, detail });
      return detail;
    } catch (error) {
      checks.push({ name, ok: false, ms: performance.now() - started, error: errorInfo(error) });
      return null;
    }
  };

  await section('worker-feasibility-episode-replay-selftest', async () => {
    const { client } = await initClient('v6');
    try {
      const input = makePhysicsInput();
      input.boundary.speedKph = 160;
      input.boundary.speedHold = true;
      const exc = createEmptyExcitationFunctions('time_t', 0.5);
      const bump = {
        keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }],
        segments: [{ kind: 'bump' as const, amplitude: 20 }],
        clampOutside: false,
      };
      exc.road = { dispatchMode: 'left', corners: [bump, null, bump, null] };
      input.excitation = exc;

      const feas = await client.evaluateFeasibility({
        input,
        parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
      });
      validateFeasibilityReport(feas);
      assert(feas.feasible === true, 'baseline input must be feasible');

      const solveRes = await client.solveEpisode({
        episodeEpoch: 1,
        tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: input.excitation,
        stepHz: 500,
        seed: 17,
        chunkSamples: 32,
      }) as EpisodeSolveComplete;
      const bundle = decodeEpisodeBundle(solveRes.bundleBuffer);
      assert(bundle.version === 2, 'FS02 version must be 2');
      assert(bundle.tracks[0]!.sampleCount > 40, 'dynamic episode must have > 40 samples');

      const exported = await client.exportReplay({
        input,
        stepHz: 500,
        seed: 17,
        format: 'fs01replay',
        compression: 'gzip',
      });
      validateReplayExportResult(exported);

      const decoded = await client.decodeReplay({
        episodeEpoch: 2,
        data: exported.data.slice(0),
        fileName: 'browser.fs01replay',
      });
      const decodedBundle = decodeEpisodeBundle(decoded.bundleBuffer);
      assert(decodedBundle.tracks[0]!.sampleCount === exported.sampleCount, 'decoded sampleCount mismatch');

      const report = await client.runSelfTests(input);
      validateSelfTestReport(report);
      assert(report.allPass === true, 'all 30 self-tests must pass');

      return {
        episodeSamples: bundle.tracks[0]!.sampleCount,
        terminationKind: bundle.tracks[0]!.terminationKind,
        settlingTimeS: bundle.tracks[0]!.settlingTimeS,
        replayBytes: exported.byteLength,
        selfTestsPassed: report.passed,
      };
    } finally {
      await client.dispose();
    }
  });

  await section('sweep-worker-pool-v6', async () => {
    const clients = [
      createPhysicsWorkerClient({ requestTimeoutMs: 20_000 }),
      createPhysicsWorkerClient({ requestTimeoutMs: 20_000 }),
    ];
    const pool = new SweepWorkerPool(clients, new WasmSweepWorkerAdapter(), {
      concurrency: 2,
      sessionIdPrefix: 'browser-pool',
    });
    const req = {
      ...makeSweepRequest(),
      runId: 'browser-sweep-1',
      axes: [
        { path: 'setup.torsionRateF' as const, start: 1100, end: 1800, count: 4 },
        { path: 'setup.torsionRateR' as const, start: 1300, end: 2100, count: 4 },
      ] as [
        { path: 'setup.torsionRateF'; start: number; end: number; count: number },
        { path: 'setup.torsionRateR'; start: number; end: number; count: number },
      ],
    };
    let cells = 0;
    const sink: SweepEventSink = {
      onCell() { cells += 1; },
      onProgress() {},
    };
    try {
      const result = await pool.startSweep(req, sink);
      validateSweepResult(result);
      assert(result.status === 'completed' && result.completedCount === 16, 'sweep must complete 16 cells');
      assert(cells === 16, 'sink must observe 16 cells');
      await pool.releaseResult(req.runId);
      return { completedCount: result.completedCount, inputHash: result.inputHash };
    } finally {
      await pool.dispose();
    }
  });

  const ok = checks.every((c) => c.ok) && windowErrors.length === 0 && workerStats.errors.length === 0;
  return {
    ok,
    checks,
    windowErrors,
    workers: {
      created: workerStats.created,
      terminated: workerStats.terminated,
      active: workerStats.active,
      errors: [...workerStats.errors],
    },
  };
}

async function runLifecycle(cycles: number): Promise<unknown> {
  const input = makePhysicsInput();
  let exportedFrames = 0;
  for (let i = 0; i < cycles; i += 1) {
    const { client } = await initClient(`lc-${i}`);
    try {
      const solveRes = await client.solveEpisode({
        episodeEpoch: i + 1,
        tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: null,
        stepHz: 500,
        seed: 17,
      }) as EpisodeSolveComplete;
      const bundle = decodeEpisodeBundle(solveRes.bundleBuffer);
      if (bundle.tracks[0] && bundle.tracks[0].sampleCount >= 1) {
        exportedFrames += 1;
      }
    } finally {
      await client.dispose();
    }
  }
  if (typeof performance.clearResourceTimings === 'function') {
    performance.clearResourceTimings();
  }
  return {
    cycles,
    exportedFrames,
    workers: {
      created: workerStats.created,
      terminated: workerStats.terminated,
      active: workerStats.active,
      errors: [...workerStats.errors],
    },
  };
}

async function measureMemory(): Promise<{ supported: boolean; bytes: number | null }> {
  const perf = performance as Performance & {
    measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
  };
  if (typeof perf.measureUserAgentSpecificMemory !== 'function') {
    return { supported: false, bytes: null };
  }
  try {
    const res = await perf.measureUserAgentSpecificMemory();
    return { supported: true, bytes: typeof res?.bytes === 'number' ? res.bytes : null };
  } catch {
    return { supported: false, bytes: null };
  }
}

(window as unknown as { __wasmBrowserTest: unknown }).__wasmBrowserTest = {
  ready: true,
  clientPrototype: PhysicsWorkerClient.prototype,
  run: runSuite,
  lifecycle: runLifecycle,
  measureMemory,
};
