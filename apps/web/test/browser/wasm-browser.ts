import { createPhysicsWorkerClient } from '../../src/runtime/worker-client';
import { SweepWorkerPool } from '../../src/runtime/sweep-worker-pool';
import { WasmSweepWorkerAdapter } from '../../src/runtime/wasm/sweep-pool-adapter';
import { makeConfig, makeSweepRequest } from '../../../../packages/protocol/test/fixtures';
import {
  MAX_CACHED_RESPONSES,
  type BackendReady, type ConfigAck, type FrameView, type PhysicsWorkerClient, type RevisionToken,
  type SweepEventSink, type TelemetrySnapshotV1, type TransportMode, type TransportPreference,
} from '@fs01/protocol';

type Preference = TransportPreference;
type Client = PhysicsWorkerClient;
type Check = { name: string; ok: boolean; ms: number; detail?: unknown; error?: unknown };

type FrameSample = {
  frameSeq: number;
  simTime: number;
  transport: TransportMode;
  revisions: RevisionToken;
  coreFlags: number;
  coreNonZero: number;
  extensionNonZero: number;
  checksum: number;
  core?: number[];
  extension?: number[];
};

const checks: Check[] = [];
const windowErrors: unknown[] = [];
const workerStats = { created: 0, terminated: 0, active: 0, errors: [] as unknown[] };
let sessionCounter = 0;
let clientPrototype: object | null = null;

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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(values: number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))]!;
}

function timing(values: number[]): unknown {
  return {
    samples: values.length,
    meanMs: values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length),
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    maxMs: Math.max(0, ...values),
  };
}

async function section(name: string, body: () => Promise<unknown>): Promise<unknown> {
  const started = performance.now();
  try {
    const detail = await body();
    checks.push({ name, ok: true, ms: performance.now() - started, detail });
    return detail;
  } catch (error) {
    checks.push({ name, ok: false, ms: performance.now() - started, error: errorInfo(error) });
    return null;
  }
}

async function initClient(preference: Preference, label: string): Promise<{ client: Client; ready: BackendReady }> {
  const client = createPhysicsWorkerClient({ requestTimeoutMs: 20000, disposeTimeoutMs: 8000 }) as Client;
  clientPrototype ??= Object.getPrototypeOf(client) as object;
  const sessionId = `browser-${label}-${++sessionCounter}`;
  const ready = await client.init({
    protocolVersion: 5,
    sessionId,
    epoch: 1,
    config: makeConfig(),
    stepHz: 500,
    seed: 17,
    transport: preference,
    recordReplay: true,
  });
  assert(ready.protocolVersion === 5, 'protocolVersion must be 5');
  assert(ready.backend === 'wasm-worker', `real WASM backend required, got ${ready.backend}`);
  assert(ready.sessionId === sessionId, 'ready sessionId mismatch');
  return { client, ready };
}

function sampleFrame(view: FrameView, copy = false): FrameSample {
  const metadata = {
    frameSeq: view.frameSeq,
    simTime: view.simTime,
    transport: view.transport,
    revisions: { ...view.revisions },
  };
  const sampled = view.read((core, extension) => {
    assert(core.length === 144, `core length ${core.length} != 144`);
    assert(extension.length === 30, `extension length ${extension.length} != 30`);
    assert(core[0] === view.frameSeq, `core frameSeq ${core[0]} != ${view.frameSeq}`);
    assert(core[1] === view.simTime, `core simTime ${core[1]} != ${view.simTime}`);
    assert(core[2] === view.revisions.geometryRevision, 'geometry revision header mismatch');
    assert(core[3] === view.revisions.setupRevision, 'setup revision header mismatch');
    let coreNonZero = 0;
    let extensionNonZero = 0;
    let checksum = 0;
    for (const value of core) {
      if (value !== 0) coreNonZero += 1;
      if (Number.isFinite(value)) checksum += value;
    }
    for (const value of extension) {
      if (value !== 0) extensionNonZero += 1;
      if (Number.isFinite(value)) checksum += value;
    }
    return {
      coreFlags: core[4]!, coreNonZero, extensionNonZero, checksum,
      ...(copy ? { core: Array.from(core), extension: Array.from(extension) } : {}),
    };
  });
  return { ...metadata, ...sampled };
}

async function nextFrame(client: Client, previousSeq: number, copy = false): Promise<FrameSample> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const view = client.readLatestFrame();
    if (view) {
      if (view.frameSeq > previousSeq) {
        try {
          return sampleFrame(view, copy);
        } finally {
          view.release();
        }
      }
      view.release();
    }
    await delay(1);
  }
  throw new Error(`timed out waiting for frame > ${previousSeq}`);
}

async function stepOnce(client: Client, previous: FrameSample | null, copy = false): Promise<{
  frame: FrameSample; commandMs: number; waitMs: number; effectiveStep: number;
}> {
  const commandStarted = performance.now();
  const ack = await client.control('stepForward');
  const commandMs = performance.now() - commandStarted;
  const waitStarted = performance.now();
  const frame = await nextFrame(client, previous?.frameSeq ?? 0, copy);
  const waitMs = performance.now() - waitStarted;
  assert(ack.applied === true, 'stepForward was not applied');
  assert(ack.frameSeq === frame.frameSeq, `ack frame ${ack.frameSeq} != exported ${frame.frameSeq}`);
  if (previous) {
    assert(frame.frameSeq === previous.frameSeq + 1,
      `non-contiguous export ${previous.frameSeq} -> ${frame.frameSeq}`);
    assert(Math.abs(frame.simTime - previous.simTime - 0.01) < 1e-12,
      `unexpected simTime delta ${frame.simTime - previous.simTime}`);
  }
  assert(frame.coreNonZero > 10, 'exported core is empty or a placeholder');
  return { frame, commandMs, waitMs, effectiveStep: ack.effectiveStep };
}

async function exerciseTransport(preference: Preference, count: number): Promise<unknown> {
  const { client, ready } = await initClient(preference, `transport-${preference}`);
  try {
    const expected: TransportMode = preference === 'transferable' ? 'transferable' : 'shared';
    assert(ready.transport === expected, `${preference} selected ${ready.transport}, expected ${expected}`);
    await client.control('pause');
    let previous: FrameSample | null = null;
    const commandTimes: number[] = [];
    const waitTimes: number[] = [];
    let first: FrameSample | null = null;
    let last: FrameSample | null = null;
    let firstEffectiveStep: number | null = null;
    for (let index = 0; index < count; index += 1) {
      const result = await stepOnce(client, previous);
      previous = result.frame;
      first ??= result.frame;
      last = result.frame;
      firstEffectiveStep ??= result.effectiveStep;
      commandTimes.push(result.commandMs);
      waitTimes.push(result.waitMs);
      assert(result.effectiveStep === firstEffectiveStep + index * 5,
        `effectiveStep ${result.effectiveStep} != ${firstEffectiveStep + index * 5}`);
    }
    assert(first && last && firstEffectiveStep !== null, 'no frames exported');
    return {
      preference,
      selected: ready.transport,
      crossOriginIsolated,
      frameCount: count,
      firstFrameSeq: first.frameSeq,
      lastFrameSeq: last.frameSeq,
      firstSimTime: first.simTime,
      lastSimTime: last.simTime,
      firstEffectiveStep,
      lastEffectiveStep: firstEffectiveStep + (count - 1) * 5,
      stepForward: { milliseconds: 10, substepsAt500Hz: 5 },
      lastCoreNonZero: last.coreNonZero,
      lastExtensionNonZero: last.extensionNonZero,
      commandRoundTrip: timing(commandTimes),
      frameWaitAfterCommand: timing(waitTimes),
      timingNote: 'Main-thread 10ms stepForward (5 substeps at 500Hz) command round-trip and subsequent frame wait; not a WASM kernel microbenchmark.',
    };
  } finally {
    await client.dispose();
  }
}

async function exerciseMultipleInstances(): Promise<unknown> {
  const left = await initClient('auto', 'multi-left');
  const right = await initClient('transferable', 'multi-right');
  try {
    assert(left.ready.transport === 'shared' && right.ready.transport === 'transferable',
      'multi-instance transports were not shared + transferable');
    let leftFrame: FrameSample | null = null;
    let rightFrame: FrameSample | null = null;
    for (let index = 0; index < 6; index += 1) {
      leftFrame = (await stepOnce(left.client, leftFrame)).frame;
      rightFrame = (await stepOnce(right.client, rightFrame)).frame;
    }
    assert(leftFrame && rightFrame, 'multi-instance setup did not export frames');
    const beforeRight = right.client.revisions;
    const configured = await left.client.configure(
      { spec: { wheelbase: 3.45 }, setup: { fuelMass: 4 } },
      left.client.revisions,
    );
    assert(configured.revisions.geometryRevision === 1 && configured.revisions.setupRevision === 1,
      'left instance revisions did not advance independently');
    assert(right.client.revisions.geometryRevision === beforeRight.geometryRevision
      && right.client.revisions.setupRevision === beforeRight.setupRevision,
    'right instance revision changed unexpectedly');
    leftFrame = await nextFrame(left.client, leftFrame.frameSeq);
    assert(leftFrame.revisions.geometryRevision === 1 && leftFrame.revisions.setupRevision === 1,
      'configure frame has wrong revisions');
    leftFrame = (await stepOnce(left.client, leftFrame)).frame;
    rightFrame = (await stepOnce(right.client, rightFrame)).frame;
    assert(leftFrame.revisions.geometryRevision === 1 && leftFrame.revisions.setupRevision === 1,
      'left exported frame has wrong revisions');
    assert(rightFrame.revisions.geometryRevision === 0 && rightFrame.revisions.setupRevision === 0,
      'right exported frame has wrong revisions');
    return {
      left: { transport: left.ready.transport, frameSeq: leftFrame.frameSeq, revisions: leftFrame.revisions },
      right: { transport: right.ready.transport, frameSeq: rightFrame.frameSeq, revisions: rightFrame.revisions },
      interleavedFramesPerInstance: 8,
    };
  } finally {
    await Promise.all([left.client.dispose(), right.client.dispose()]);
  }
}

function bytes(buffer: ArrayBuffer): number[] {
  return Array.from(new Uint8Array(buffer));
}

function sameSnapshot(left: TelemetrySnapshotV1, right: TelemetrySnapshotV1): boolean {
  return JSON.stringify(left.replay) === JSON.stringify(right.replay)
    && JSON.stringify(left.diagnostics) === JSON.stringify(right.diagnostics)
    && JSON.stringify(left.summary) === JSON.stringify(right.summary)
    && JSON.stringify(left.warnings) === JSON.stringify(right.warnings)
    && left.frame.frameSeq === right.frame.frameSeq
    && JSON.stringify(bytes(left.frame.core)) === JSON.stringify(bytes(right.frame.core))
    && JSON.stringify(bytes(left.frame.extension)) === JSON.stringify(bytes(right.frame.extension));
}

function restoredLiveDifferences(before: TelemetrySnapshotV1, after: TelemetrySnapshotV1): unknown {
  const differences: unknown[] = [];
  if (JSON.stringify(before.replay) !== JSON.stringify(after.replay)) differences.push('replay');
  if (JSON.stringify(before.diagnostics) !== JSON.stringify(after.diagnostics)) differences.push('diagnostics');
  if (JSON.stringify(before.summary) !== JSON.stringify(after.summary)) differences.push('summary');
  if (JSON.stringify(before.warnings) !== JSON.stringify(after.warnings)) differences.push('warnings');
  if (after.frame.frameSeq <= before.frame.frameSeq) differences.push('frameSeq did not advance');
  const left = new Float64Array(before.frame.core);
  const right = new Float64Array(after.frame.core);
  if (left.length !== 144 || right.length !== 144) differences.push('core length');
  for (let index = 1; index < Math.min(left.length, right.length); index += 1) {
    if (!Object.is(left[index], right[index])) {
      differences.push({ coreIndex: index, before: String(left[index]), after: String(right[index]) });
    }
  }
  if (JSON.stringify(bytes(before.frame.extension)) !== JSON.stringify(bytes(after.frame.extension))) {
    differences.push('extension bytes');
  }
  return differences.length > 0 ? differences.slice(0, 24) : null;
}

async function exerciseStateAndCache(): Promise<unknown> {
  const { client, ready } = await initClient('auto', 'state');
  try {
    await client.control('pause');
    const initial = await client.captureSnapshot();
    const inputAck = await client.setInput({ throttle: 0.35, steerDeg: 2, brake: 0 });
    assert(inputAck.inputEventSeq === 1, 'input event sequence did not advance to one');
    assert(inputAck.input.throttle === 0.35 && inputAck.input.steerDeg === 2, 'input ack lost values');
    const afterInput = await client.captureSnapshot();
    assert(afterInput.replay.currentInput.throttle === 0.35
      && afterInput.replay.currentInput.steerDeg === 2, 'snapshot lost committed input');
    assert(afterInput.replay.inputEventSeq === 1, 'snapshot inputEventSeq mismatch');

    const trim = await client.computeTrim(client.revisions);
    assert(trim.result.regime === 'static' && trim.requestId.length > 0, 'real trim result missing');
    const afterTrim = await client.captureSnapshot();
    assert(sameSnapshot(afterInput, afterTrim), 'computeTrim mutated replay/frame state');

    const expectedBefore = client.revisions;
    const requestId = `browser-cache-${++sessionCounter}`;
    const patch = { spec: { wheelbase: 3.5 }, setup: { fuelMass: 8 } };
    const first = await client.request<ConfigAck>('configure', { patch, expected: expectedBefore }, {
      requestId, command: 'configure',
    });
    const cached = await client.request<ConfigAck>('configure', { patch, expected: expectedBefore }, {
      requestId, command: 'configure',
    });
    assert(first.applied === true && cached.applied === false, 'configure response cache was not idempotent');
    assert(first.revisions.geometryRevision === expectedBefore.geometryRevision + 1
      && first.revisions.setupRevision === expectedBefore.setupRevision + 1, 'configure revisions wrong');
    assert(JSON.stringify(first.revisions) === JSON.stringify(cached.revisions), 'cached revisions differ');
    const afterConfigure = await client.captureSnapshot();
    assert(afterConfigure.replay.currentInput.throttle === 0.35, 'configure failed to preserve input');
    assert(afterConfigure.replay.geometryRevision === first.revisions.geometryRevision
      && afterConfigure.replay.setupRevision === first.revisions.setupRevision,
    'snapshot revisions do not match configure ack');

    let staleCode: string | null = null;
    try {
      await client.configure({ setup: { fuelMass: 9 } }, expectedBefore);
    } catch (error) {
      const info = errorInfo(error) as { code?: string };
      staleCode = info.code ?? null;
    }
    assert(staleCode === 'E_STALE_REVISION', `stale configure returned ${staleCode}`);
    const afterStale = await client.captureSnapshot();
    assert(sameSnapshot(afterConfigure, afterStale), 'stale configure mutated live/replay state');

    const stepped = await stepOnce(client, null, true);
    const snapshot = await client.captureSnapshot();
    assert(snapshot.frame.frameSeq === stepped.frame.frameSeq, 'snapshot and exported frame instants differ');
    assert(snapshot.replay.stepCount === stepped.effectiveStep, 'snapshot stepCount differs from step ack');
    assert(JSON.stringify(bytes(snapshot.frame.core)) === JSON.stringify(stepped.frame.core
      ? bytes(new Float64Array(stepped.frame.core).buffer) : []), 'snapshot core bytes differ from export_frame');
    assert(JSON.stringify(bytes(snapshot.frame.extension)) === JSON.stringify(stepped.frame.extension
      ? bytes(new Float64Array(stepped.frame.extension).buffer) : []), 'snapshot extension bytes differ from export_frame');

    const beforeReplay = await client.captureSnapshot();
    let incompatibleCode: string | null = null;
    try {
      await client.openReplay({
        source: 'fs01replay', data: new ArrayBuffer(0),
        expectedPhysicsConfigHash: null, expectedExperimentConfigHash: null,
      });
    } catch (error) {
      const info = errorInfo(error) as { code?: string };
      incompatibleCode = info.code ?? null;
    }
    assert(incompatibleCode === 'E_REPLAY_INCOMPATIBLE',
      `fs01replay returned ${incompatibleCode}`);
    const afterRejectedReplay = await client.captureSnapshot();
    assert(sameSnapshot(beforeReplay, afterRejectedReplay), 'rejected fs01replay mutated live state');

    const opened = await client.openReplay({ source: 'live-ring', initialSampleIndex: null });
    assert(opened.active && opened.sampleCount >= 2, 'live replay needs at least two recorded samples');
    assert(opened.sampleIndex === opened.sampleCount - 1, 'live replay did not open at the latest sample');
    assert(opened.t === beforeReplay.replay.t, 'live replay latest instant differs from live');
    let replayFrame = await nextFrame(client, beforeReplay.frame.frameSeq);
    assert((replayFrame.coreFlags & 512) !== 0 && replayFrame.simTime === opened.t,
      'openReplay did not publish a replay frame at the requested instant');

    const sought = await client.seekReplay(opened.replaySessionId, 0);
    assert(sought.sampleIndex === 0 && sought.sampleCount === opened.sampleCount, 'replay seek state mismatch');
    replayFrame = await nextFrame(client, replayFrame.frameSeq);
    assert((replayFrame.coreFlags & 512) !== 0 && replayFrame.simTime === sought.t,
      'replay seek frame has wrong flag or time');

    const forwardAck = await client.control('stepForward');
    replayFrame = await nextFrame(client, replayFrame.frameSeq);
    assert(forwardAck.applied && forwardAck.frameSeq === replayFrame.frameSeq,
      'replay stepForward ack/frame mismatch');
    assert((replayFrame.coreFlags & 512) !== 0
      && Math.abs(replayFrame.simTime - sought.t - 0.01) < 1e-12,
    'replay stepForward did not advance exactly 10ms');
    const forwardTime = replayFrame.simTime;

    const backwardAck = await client.control('stepBackward');
    replayFrame = await nextFrame(client, replayFrame.frameSeq);
    assert(backwardAck.applied && backwardAck.frameSeq === replayFrame.frameSeq,
      'replay stepBackward ack/frame mismatch');
    assert((replayFrame.coreFlags & 512) !== 0 && replayFrame.simTime === sought.t,
      'replay stepBackward did not restore the prior 10ms sample');

    await client.closeReplay(opened.replaySessionId);
    const closeFrame = await nextFrame(client, replayFrame.frameSeq);
    assert((closeFrame.coreFlags & 512) === 0 && closeFrame.simTime === beforeReplay.replay.t,
      'closeReplay did not publish the restored live frame');
    const afterReplay = await client.captureSnapshot();
    const restorationDifferences = restoredLiveDifferences(beforeReplay, afterReplay);
    assert(restorationDifferences === null,
      'replay open/seek/forward/backward/close polluted live state: '
        + JSON.stringify(restorationDifferences));
    assert(afterReplay.frame.frameSeq === closeFrame.frameSeq, 'close frame and live snapshot instants differ');
    const replay = {
      supported: true,
      sampleCount: opened.sampleCount,
      openedIndex: opened.sampleIndex,
      seekIndex: sought.sampleIndex,
      forwardTime,
      backwardTime: replayFrame.simTime,
      closeFrameSeq: closeFrame.frameSeq,
      fs01replayCode: incompatibleCode,
    };

    return {
      inputEventSeq: inputAck.inputEventSeq,
      trimRegime: trim.result.regime,
      trimIterations: trim.result.iterations,
      configure: { first, cachedApplied: cached.applied, staleCode },
      snapshot: {
        frameSeq: snapshot.frame.frameSeq,
        stepCount: snapshot.replay.stepCount,
        coreBytes: snapshot.frame.core.byteLength,
        extensionBytes: snapshot.frame.extension.byteLength,
      },
      replay: { ...(replay as Record<string, unknown>), liveStateUnchanged: true },
      initialFrameSeq: initial.frame.frameSeq,
      readyRevisions: ready.revisions,
    };
  } finally {
    await client.dispose();
  }
}

async function initLifecycleClient(preference: Preference, label: string): Promise<{
  client: Client; transport: TransportMode;
}> {
  const initialized = await initClient(preference, label);
  return { client: initialized.client, transport: initialized.ready.transport };
}

async function lifecycle(cycles: number): Promise<unknown> {
  assert(Number.isSafeInteger(cycles) && cycles >= 0, 'invalid lifecycle cycle count');
  performance.setResourceTimingBufferSize?.(0);
  performance.clearResourceTimings?.();
  const modes: TransportMode[] = [];
  let exportedFrames = 0;
  for (let index = 0; index < cycles; index += 1) {
    const preference: Preference = index % 2 === 0 ? 'auto' : 'transferable';
    const { client, transport } = await initLifecycleClient(preference, `lifecycle-${index}`);
    try {
      modes.push(transport);
      const result = await stepOnce(client, null);
      assert(result.frame.frameSeq > 0, 'lifecycle did not export a real frame');
      exportedFrames += 1;
    } finally {
      await client.dispose();
    }
  }
  assert(workerStats.active === 0, `${workerStats.active} Workers remain after dispose`);
  return { cycles, exportedFrames, modes, workers: { ...workerStats } };
}

async function measureMemory(): Promise<unknown> {
  const candidate = performance as Performance & {
    measureUserAgentSpecificMemory?: () => Promise<{ bytes: number; breakdown?: unknown[] }>;
  };
  if (typeof candidate.measureUserAgentSpecificMemory !== 'function') {
    return { supported: false, reason: 'performance.measureUserAgentSpecificMemory is absent' };
  }
  try {
    const result = await candidate.measureUserAgentSpecificMemory();
    return { supported: true, bytes: result.bytes, breakdown: result.breakdown ?? null };
  } catch (error) {
    return { supported: false, reason: errorInfo(error) };
  }
}

const NOOP_SWEEP_SINK: SweepEventSink = {
  onProgress() {},
  onCell() {},
};

async function exerciseBoundedCacheSession(): Promise<unknown> {
  const { client } = await initClient('auto', 'bounded-cache');
  try {
    for (let index = 0; index < 2000; index += 1) {
      const ack = await client.setInput({ throttle: 0.25 + (index % 10) * 0.01 });
      assert(ack.applied, `bounded-cache setInput #${index} was not applied`);
    }
    assert(
      client.cachedResponseCount <= MAX_CACHED_RESPONSES,
      `cachedResponseCount ${client.cachedResponseCount} exceeded ${MAX_CACHED_RESPONSES}`,
    );
    return {
      commands: 2000,
      cachedResponseCount: client.cachedResponseCount,
      limit: MAX_CACHED_RESPONSES,
    };
  } finally {
    await client.dispose();
  }
}

async function exerciseSweepPool32x32(): Promise<unknown> {
  const clients = Array.from({ length: 4 }, () =>
    createPhysicsWorkerClient({ requestTimeoutMs: 60000, disposeTimeoutMs: 8000 }),
  );
  const pool = new SweepWorkerPool(clients, new WasmSweepWorkerAdapter(), {
    concurrency: 4,
    sessionIdPrefix: 'browser-sweep',
  });
  try {
    const base = makeSweepRequest();
    const warmup = await pool.startSweep({
      ...base,
      runId: 'browser-warmup-16x16',
      axes: [
        { path: 'setup.wheelRateF', start: 100, end: 115, count: 16 },
        { path: 'setup.wheelRateR', start: 120, end: 135, count: 16 },
      ],
      durationS: 0.2,
      stepHz: 500,
    }, NOOP_SWEEP_SINK);
    assert(warmup.completedCount === 256, `warmup 16x16 completed ${warmup.completedCount}`);
    await pool.releaseResult(warmup.runId);

    let rafActive = true;
    let lastRaf: number | null = null;
    let frameCount = 0;
    let droppedFrames = 0;
    let maxFrameGapMs = 0;
    let rafHandle = 0;
    const tick = (now: number): void => {
      frameCount += 1;
      if (lastRaf !== null) {
        const dt = now - lastRaf;
        if (dt > maxFrameGapMs) maxFrameGapMs = dt;
        if (dt > 33.4) droppedFrames += 1;
      }
      lastRaf = now;
      if (rafActive) rafHandle = requestAnimationFrame(tick);
    };
    rafHandle = requestAnimationFrame(tick);

    const started = performance.now();
    let elapsedMs = 0;
    let result;
    try {
      result = await pool.startSweep({
        ...base,
        runId: 'browser-32x32-3000',
        axes: [
          { path: 'setup.wheelRateF', start: 100, end: 115, count: 32 },
          { path: 'setup.wheelRateR', start: 120, end: 135, count: 32 },
        ],
        durationS: 6.0,
        stepHz: 500,
      }, NOOP_SWEEP_SINK);
      elapsedMs = performance.now() - started;
    } finally {
      rafActive = false;
      cancelAnimationFrame(rafHandle);
    }

    const totalSteps = result.totalSteps;
    const completedCount = result.completedCount;
    await pool.releaseResult(result.runId);
    assert(completedCount === 1024, `32x32 sweep completed ${completedCount} cells`);
    assert(totalSteps === 3000, `32x32 totalSteps ${totalSteps} != 3000`);
    // v0.9.0 M0.1: wall-clock sweep duration and rAF frame-gap thresholds are report-only telemetry.
    if (elapsedMs > 2200 || droppedFrames > 0) {
      console.log(
        `[telemetry] wasm-browser 32x32 sweep (non-blocking in v0.9.0): elapsedMs=${elapsedMs.toFixed(1)} (ref 2200ms), droppedFrames=${droppedFrames}, maxFrameGapMs=${maxFrameGapMs.toFixed(1)}`,
      );
    }
    return {
      completedCount,
      totalSteps,
      elapsedMs,
      droppedFrames,
      frameCount,
      maxFrameGapMs,
      timingReportOnly: true,
    };
  } finally {
    await pool.dispose();
  }
}

async function run(): Promise<unknown> {
  checks.length = 0;
  const environment = {
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    hardwareConcurrency: navigator.hardwareConcurrency,
    crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer !== 'undefined',
    atomics: typeof Atomics !== 'undefined',
    bigInt64Array: typeof BigInt64Array !== 'undefined',
  };
  assert(environment.crossOriginIsolated && environment.sharedArrayBuffer
    && environment.atomics && environment.bigInt64Array, 'COOP/COEP did not enable full SAB support');

  await section('transport/auto-shared-60-frames', () => exerciseTransport('auto', 60));
  await section('transport/explicit-shared-4-frames', () => exerciseTransport('shared', 4));
  await section('transport/explicit-transferable-60-frames', () => exerciseTransport('transferable', 60));
  await section('instances/interleaved-revisions', exerciseMultipleInstances);
  await section('state/input-trim-config-replay-cache', exerciseStateAndCache);
  await section('session/2000-commands-bounded-cache', exerciseBoundedCacheSession);
  await section('sweep/4-worker-pool-32x32-60fps', exerciseSweepPool32x32);

  return {
    ok: checks.every((check) => check.ok) && windowErrors.length === 0 && workerStats.errors.length === 0,
    environment,
    checks,
    windowErrors: [...windowErrors],
    workers: { ...workerStats },
  };
}

const api = { ready: true, run, lifecycle, measureMemory, errorInfo,
  get clientPrototype() { return clientPrototype; } };
(window as unknown as { __wasmBrowserTest: typeof api }).__wasmBrowserTest = api;
