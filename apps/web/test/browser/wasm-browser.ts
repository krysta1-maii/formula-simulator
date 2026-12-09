import {
  CORE_FRAME_BYTE_LENGTH,
  FRAME_EXTENSION_BYTE_LENGTH,
  PROTOCOL_VERSION,
  PhysicsWorkerClient,
  ProtocolException,
  createEmptyExcitationFunctions,
  createSharedFrameBuffer,
  createTransferableBufferPairs,
  decodeEpisodeBundle,
  validateFeasibilityReport,
  validateReplayExportResult,
  validateSelfTestReport,
  validateSweepResult,
  type BackendReady,
  type EpisodeCancelAck,
  type EpisodeProgressChunk,
  type EpisodeSolveComplete,
  type EpisodeSolveRequest,
  type PhysicsInputV1,
  type SweepEventSink,
  type TransportInit,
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
let stripWorkerTransfers = false;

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

  override postMessage(message: unknown, transfer: Transferable[]): void;
  override postMessage(message: unknown, options?: StructuredSerializeOptions): void;
  override postMessage(message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions): void {
    if (stripWorkerTransfers) {
      super.postMessage(message);
      return;
    }
    if (Array.isArray(transferOrOptions)) {
      super.postMessage(message, transferOrOptions);
    } else if (transferOrOptions !== undefined) {
      super.postMessage(message, transferOrOptions);
    } else {
      super.postMessage(message);
    }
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

async function initClient(
  label: string,
  transport?: TransportInit,
): Promise<{ client: Client; ready: BackendReady }> {
  const client = createPhysicsWorkerClient({ requestTimeoutMs: 20_000, disposeTimeoutMs: 8_000 });
  const sessionId = `browser-${label}-${++sessionCounter}`;
  const initPayload = transport !== undefined
    ? { protocolVersion: PROTOCOL_VERSION, sessionId, epoch: 1, stepHz: 500 as const, seed: 17, transport }
    : { protocolVersion: PROTOCOL_VERSION, sessionId, epoch: 1, stepHz: 500 as const, seed: 17 };
  const ready = await client.init(initPayload);
  assert(ready.protocolVersion === PROTOCOL_VERSION, `protocolVersion must be ${PROTOCOL_VERSION}`);
  assert(ready.backend === 'wasm-worker', `real WASM backend required, got ${ready.backend}`);
  assert(ready.sessionId === sessionId, 'ready sessionId mismatch');
  return { client, ready };
}

function makeShortDynamicInput(): PhysicsInputV1 {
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
  return input;
}

function makeLongDynamicInput(): PhysicsInputV1 {
  const input = makePhysicsInput();
  input.boundary.speedKph = 160;
  input.boundary.speedHold = true;
  const exc = createEmptyExcitationFunctions('time_t', 4.0);
  const chirp = {
    keyframes: [{ x: 0.05, y: 0 }, { x: 3.95, y: 0 }],
    segments: [{ kind: 'chirp' as const, amplitude: 14, freqStart: 1.5, freqEnd: 4.5 }],
    clampOutside: false,
  };
  exc.road = { dispatchMode: 'left', corners: [chirp, null, chirp, null] };
  input.excitation = exc;
  return input;
}

function isCancelledResult(res: EpisodeSolveComplete | EpisodeCancelAck): res is EpisodeCancelAck {
  return 'cancelled' in res && res.cancelled === true;
}

function buffersEqual(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const ua = new Uint8Array(a);
  const ub = new Uint8Array(b);
  for (let i = 0; i < ua.length; i += 1) {
    if (ua[i] !== ub[i]) return false;
  }
  return true;
}

async function expectReplayIncompatible(
  client: Client,
  episodeEpoch: number,
  data: ArrayBuffer,
  fileName: string,
): Promise<string> {
  let caught: unknown = null;
  try {
    await client.decodeReplay({ episodeEpoch, data, fileName });
  } catch (error) {
    caught = error;
  }
  assert(caught !== null, `${fileName} must reject with E_REPLAY_INCOMPATIBLE`);
  const code = caught instanceof ProtocolException
    ? caught.code
    : (typeof caught === 'object' && caught !== null && 'code' in caught
      ? String((caught as { code?: unknown }).code)
      : '');
  const fatal = caught instanceof ProtocolException
    ? caught.fatal
    : (typeof caught === 'object' && caught !== null && 'fatal' in caught
      ? Boolean((caught as { fatal?: unknown }).fatal)
      : true);
  assert(
    code === 'E_REPLAY_INCOMPATIBLE',
    `${fileName} expected E_REPLAY_INCOMPATIBLE, got ${JSON.stringify(errorInfo(caught))}`,
  );
  assert(
    fatal === false,
    `${fileName} must be non-fatal (no WASM Trap), got ${JSON.stringify(errorInfo(caught))}`,
  );
  return code;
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

  await section('transport-shared-transferable-and-fallback', async () => {
    const input = makeShortDynamicInput();
    const solveReq = {
      episodeEpoch: 1,
      tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: input.excitation,
      stepHz: 500 as const,
      seed: 17,
      chunkSamples: 32,
    };

    const sab = createSharedFrameBuffer(1);
    const { client: sharedClient, ready: sharedReady } = await initClient('shared', {
      mode: 'shared',
      buffer: sab,
    });
    let sharedBundleBytes: ArrayBuffer;
    let exportedRawBytes: ArrayBuffer;
    let exportedSampleCount = 0;
    try {
      assert(sharedReady.capabilities.sharedTransport === true, 'sharedTransport capability must be true under COOP/COEP');
      assert(sharedReady.capabilities.transferableTransport === true, 'transferableTransport capability must be true');
      const sharedSolve = await sharedClient.solveEpisode(solveReq);
      assert(!isCancelledResult(sharedSolve), 'shared transport solve must complete');
      sharedBundleBytes = sharedSolve.bundleBuffer.slice(0);
      const exported = await sharedClient.exportReplay({
        input,
        stepHz: 500,
        seed: 17,
        format: 'fs01replay',
        compression: 'none',
      });
      validateReplayExportResult(exported);
      exportedRawBytes = exported.data.slice(0);
      exportedSampleCount = exported.sampleCount;
    } finally {
      await sharedClient.dispose();
    }

    const pairs = createTransferableBufferPairs();
    const { client: xferClient } = await initClient('transferable', {
      mode: 'transferable',
      core: pairs.core,
      extension: pairs.extension,
    });
    let xferProgressChunks = 0;
    let transferableDetached = false;
    let bitExact = false;
    try {
      assert(
        pairs.core[0].byteLength === 0
          && pairs.core[1].byteLength === 0
          && pairs.extension[0].byteLength === 0
          && pairs.extension[1].byteLength === 0,
        'transferable init must detach all four ArrayBuffers on main thread',
      );
      const xferSolve = await xferClient.solveEpisode(solveReq, {
        onProgress(chunk: EpisodeProgressChunk) {
          assert(chunk.framesBuffer instanceof ArrayBuffer && chunk.framesBuffer.byteLength > 0, 'progress framesBuffer must be non-empty ArrayBuffer');
          assert(chunk.telemetryBuffer instanceof ArrayBuffer && chunk.telemetryBuffer.byteLength > 0, 'progress telemetryBuffer must be non-empty ArrayBuffer');
          xferProgressChunks += 1;
        },
      });
      assert(!isCancelledResult(xferSolve), 'transferable solve must complete');
      assert(xferProgressChunks >= 1, 'transferable solve must stream progress chunks');
      assert(buffersEqual(xferSolve.bundleBuffer, sharedBundleBytes), 'transferable FS02 must be bit-exact with shared');

      const decodeTransferBuf = exportedRawBytes.slice(0);
      const decodedXfer = await xferClient.decodeReplay({
        episodeEpoch: 2,
        data: decodeTransferBuf,
        fileName: 'transferable.fs01replay',
      });
      transferableDetached = decodeTransferBuf.byteLength === 0;
      assert(transferableDetached, 'decodeReplay must transfer and detach input ArrayBuffer');
      const decodedXferBundle = decodeEpisodeBundle(decodedXfer.bundleBuffer);
      assert(decodedXferBundle.tracks[0]!.sampleCount === exportedSampleCount, 'transferable decoded sampleCount mismatch');
      bitExact = true;
    } finally {
      await xferClient.dispose();
    }

    let fallbackPreserved = false;
    stripWorkerTransfers = true;
    try {
      const { client: noTransportClient } = await initClient('fallback-none');
      try {
        const noTransportSolve = await noTransportClient.solveEpisode(solveReq);
        assert(!isCancelledResult(noTransportSolve), 'non-SAB fallback solve must complete');
        assert(buffersEqual(noTransportSolve.bundleBuffer, sharedBundleBytes), 'non-SAB fallback FS02 must match shared');
      } finally {
        await noTransportClient.dispose();
      }

      const fallbackPairs = createTransferableBufferPairs();
      const { client: cloneClient } = await initClient('fallback-clone', {
        mode: 'transferable',
        core: fallbackPairs.core,
        extension: fallbackPairs.extension,
      });
      try {
        assert(
          fallbackPairs.core[0].byteLength === CORE_FRAME_BYTE_LENGTH
            && fallbackPairs.extension[0].byteLength === FRAME_EXTENSION_BYTE_LENGTH,
          'non-Transferable fallback must preserve cloned init ArrayBuffers',
        );
        const cloneDecodeBuf = exportedRawBytes.slice(0);
        const decodedClone = await cloneClient.decodeReplay({
          episodeEpoch: 3,
          data: cloneDecodeBuf,
          fileName: 'fallback-clone.fs01replay',
        });
        fallbackPreserved = cloneDecodeBuf.byteLength === exportedRawBytes.byteLength;
        assert(fallbackPreserved, 'non-Transferable fallback must keep source ArrayBuffer intact');
        const decodedCloneBundle = decodeEpisodeBundle(decodedClone.bundleBuffer);
        assert(decodedCloneBundle.tracks[0]!.sampleCount === exportedSampleCount, 'fallback decoded sampleCount mismatch');
      } finally {
        await cloneClient.dispose();
      }
    } finally {
      stripWorkerTransfers = false;
    }

    return {
      sharedDetached: false,
      transferableDetached,
      fallbackPreserved,
      xferProgressChunks,
      bitExact,
    };
  });

  await section('episode-cancel-mid-solve-and-queued-v-p1-22', async () => {
    const { client } = await initClient('cancel-v-p1-22');
    const longInput = makeLongDynamicInput();
    const shortInput = makeShortDynamicInput();
    try {
      let midChunks = 0;
      const midCancelState: { promise: Promise<EpisodeCancelAck> | null } = { promise: null };
      const midSolvePromise = client.solveEpisode(
        {
          episodeEpoch: 1,
          tracks: [{ id: 'base', label: 'Base', vehicle: longInput.vehicle, setup: longInput.setup }],
          boundary: longInput.boundary,
          excitation: longInput.excitation,
          stepHz: 500,
          seed: 17,
          chunkSamples: 16,
        },
        {
          onProgress() {
            midChunks += 1;
            if (!midCancelState.promise) {
              midCancelState.promise = client.cancelEpisode(1);
            }
          },
        },
      );
      const midSolveRes = await midSolvePromise;
      const midCancelPromise = midCancelState.promise;
      assert(midCancelPromise !== null, 'long dynamic episode must emit at least one progress chunk before cancel');
      const midCancelAck = await midCancelPromise;
      assert(midChunks >= 1, 'mid-solve cancellation must observe >= 1 progress chunk');
      assert(
        isCancelledResult(midSolveRes) && midSolveRes.episodeEpoch === 1,
        `mid-solve episodeEpoch=1 must cancel cleanly, got ${JSON.stringify(midSolveRes)}`,
      );
      assert(
        midCancelAck.episodeEpoch === 1 && midCancelAck.cancelled === true,
        `mid-solve cancelAck must report cancelled=true, got ${JSON.stringify(midCancelAck)}`,
      );

      let queuedChunks = 0;
      const exportPromise = client.exportReplay({
        input: longInput,
        stepHz: 500,
        seed: 17,
        format: 'fs01replay',
        compression: 'gzip',
      });
      const queuedSolvePromise = client.solveEpisode(
        {
          episodeEpoch: 2,
          tracks: [{ id: 'base', label: 'Base', vehicle: longInput.vehicle, setup: longInput.setup }],
          boundary: longInput.boundary,
          excitation: longInput.excitation,
          stepHz: 500,
          seed: 17,
          chunkSamples: 16,
        },
        {
          onProgress() {
            queuedChunks += 1;
          },
        },
      );
      const queuedCancelPromise = client.cancelEpisode(2);
      const [exported, queuedSolveRes, queuedCancelAck] = await Promise.all([
        exportPromise,
        queuedSolvePromise,
        queuedCancelPromise,
      ]);
      validateReplayExportResult(exported);
      assert(
        isCancelledResult(queuedSolveRes) && queuedSolveRes.episodeEpoch === 2,
        `queued episodeEpoch=2 must be cancelled via >= check (V-P1-22), got ${JSON.stringify(queuedSolveRes)}`,
      );
      assert(queuedCancelAck.episodeEpoch === 2, 'queued cancelAck episodeEpoch mismatch');

      const afterRes = await client.solveEpisode({
        episodeEpoch: 3,
        tracks: [{ id: 'base', label: 'Base', vehicle: shortInput.vehicle, setup: shortInput.setup }],
        boundary: shortInput.boundary,
        excitation: shortInput.excitation,
        stepHz: 500,
        seed: 17,
        chunkSamples: 32,
      });
      assert(!isCancelledResult(afterRes), 'post-cancel solve must complete without stale cancel');
      assert(afterRes.episodeEpoch === 3 && afterRes.status === 'ready', 'post-cancel solve must be ready');
      const recoveredBundle = decodeEpisodeBundle(afterRes.bundleBuffer);
      assert(recoveredBundle.version === 2 && recoveredBundle.tracks[0]!.sampleCount > 40, 'post-cancel FS02 invalid');

      const feasAfter = await client.evaluateFeasibility({
        input: shortInput,
        parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
      });
      validateFeasibilityReport(feasAfter);
      assert(feasAfter.feasible === true, 'worker must remain healthy after cancellations');

      return {
        midCancelled: true,
        midChunks,
        queuedCancelled: true,
        queuedChunks,
        recoveredSamples: recoveredBundle.tracks[0]!.sampleCount,
      };
    } finally {
      await client.dispose();
    }
  });

  await section('replay-malformed-fs01rpl6-negative-cases', async () => {
    const { client } = await initClient('replay-negative');
    const input = makeShortDynamicInput();
    try {
      const exported = await client.exportReplay({
        input,
        stepHz: 500,
        seed: 17,
        format: 'fs01replay',
        compression: 'none',
      });
      validateReplayExportResult(exported);
      const validBytes = new Uint8Array(exported.data);
      assert(validBytes.byteLength > 64, 'exported raw FS01RPL6 must be > 64 bytes');
      const headerView = new DataView(exported.data);
      const payloadOff = headerView.getUint32(12, true);
      assert(payloadOff >= 16 && payloadOff + 48 < validBytes.byteLength, 'valid FS01RPL6 payloadOff out of range');

      let rejectedCases = 0;

      const badMagicV5 = validBytes.slice();
      badMagicV5[7] = 0x35;
      await expectReplayIncompatible(client, 10, badMagicV5.buffer, 'legacy-rpl5-magic.fs01replay');
      rejectedCases += 1;

      const randomGarbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]);
      await expectReplayIncompatible(client, 11, randomGarbage.buffer, 'bad-magic.fs01replay');
      rejectedCases += 1;

      await expectReplayIncompatible(client, 12, validBytes.slice(0, 12).buffer, 'truncated-prefix.fs01replay');
      rejectedCases += 1;

      await expectReplayIncompatible(
        client,
        13,
        validBytes.slice(0, payloadOff + 24).buffer,
        'truncated-fs02-header.fs01replay',
      );
      rejectedCases += 1;

      const craftedMetaLens = [0xffff_ffc9, 0xffff_ffd0, 0xffff_ffff];
      for (let i = 0; i < craftedMetaLens.length; i += 1) {
        const crafted = validBytes.slice();
        new DataView(crafted.buffer).setUint32(payloadOff + 32, craftedMetaLens[i]!, true);
        await expectReplayIncompatible(
          client,
          14 + i,
          crafted.buffer,
          `crafted-meta-len-${i}.fs01replay`,
        );
        rejectedCases += 1;
      }

      const bundlePayloadOff = headerView.getUint32(payloadOff + 36, true);
      const nanPayload = validBytes.slice();
      new DataView(nanPayload.buffer).setFloat64(payloadOff + bundlePayloadOff, Number.NaN, true);
      await expectReplayIncompatible(client, 18, nanPayload.buffer, 'nan-frame-payload.fs01replay');
      rejectedCases += 1;

      const validDecoded = await client.decodeReplay({
        episodeEpoch: 19,
        data: validBytes.slice().buffer,
        fileName: 'valid-recovery.fs01replay',
      });
      const recoveredBundle = decodeEpisodeBundle(validDecoded.bundleBuffer);
      assert(
        recoveredBundle.tracks[0]!.sampleCount === exported.sampleCount,
        'worker must decode intact FS01RPL6 cleanly after malformed cases (no WASM Trap)',
      );

      const feas = await client.evaluateFeasibility({
        input,
        parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
      });
      validateFeasibilityReport(feas);
      assert(feas.feasible === true, 'feasibility must remain operational after malformed replay cases');

      return {
        rejectedCases,
        recoveredAfterMalformed: true,
        episodeSamples: recoveredBundle.tracks[0]!.sampleCount,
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

type CanonicalEpisodeCase = {
  id: string;
  request: EpisodeSolveRequest;
  expectedSha256: string;
  expectedByteLength: number;
};

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let out = '';
  for (let i = 0; i < digest.length; i += 1) {
    out += digest[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

async function runCanonical(cases: CanonicalEpisodeCase[]): Promise<unknown> {
  const { client } = await initClient('canonical-l3');
  const results: Array<{
    id: string;
    ok: boolean;
    byteLength: number;
    expectedByteLength: number;
    sha256: string;
    expectedSha256: string;
    ms: number;
    error?: unknown;
  }> = [];
  try {
    for (const item of cases) {
      const started = performance.now();
      try {
        const solveRes = await client.solveEpisode(item.request);
        assert(!isCancelledResult(solveRes), `canonical ${item.id} cancelled unexpectedly`);
        assert(solveRes.status === 'ready', `canonical ${item.id} not ready`);
        const actualSha256 = await sha256Hex(solveRes.bundleBuffer);
        const actualByteLength = solveRes.bundleBuffer.byteLength;
        const ok = actualByteLength === item.expectedByteLength && actualSha256 === item.expectedSha256;
        results.push({
          id: item.id,
          ok,
          byteLength: actualByteLength,
          expectedByteLength: item.expectedByteLength,
          sha256: actualSha256,
          expectedSha256: item.expectedSha256,
          ms: performance.now() - started,
        });
      } catch (error) {
        results.push({
          id: item.id,
          ok: false,
          byteLength: 0,
          expectedByteLength: item.expectedByteLength,
          sha256: '',
          expectedSha256: item.expectedSha256,
          ms: performance.now() - started,
          error: errorInfo(error),
        });
      }
    }
  } finally {
    await client.dispose();
  }
  return {
    ok: results.length > 0 && results.every((r) => r.ok),
    count: results.length,
    results,
  };
}

(window as unknown as { __wasmBrowserTest: unknown }).__wasmBrowserTest = {
  ready: true,
  clientPrototype: PhysicsWorkerClient.prototype,
  run: runSuite,
  canonical: runCanonical,
  lifecycle: runLifecycle,
  measureMemory,
};
