import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  WORKER_PROTOCOL, validateCommandAck, validateReplaySessionInfo, validateSweepResult,
  validateTelemetrySnapshot, validateTrimResponse,
  type CommandAck, type ConfigAck, type InputAck, type ReplaySessionInfo, type SweepResultV1,
  type TelemetrySnapshotV1, type TrimResponse, type WorkerRequest, type WorkerRequestType,
} from '@fs01/protocol';
import { makeInit, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { createWasmPhysicsAdapter, instantiateWasmBindings, type WasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindings = instantiateWasmBindings(wasmBytes);
let requestSequence = 0;

function request(type: WorkerRequestType, payload: unknown): WorkerRequest {
  const seq = ++requestSequence;
  return {
    protocol: WORKER_PROTOCOL, sessionId: 'session-1', seq, requestId: `real-${seq}`,
    epoch: 1, type, payload,
  };
}

describe('production WASM adapter with real generated fs01-wasm', () => {
  it('maps the complete implemented API without mock physics', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const init = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });
    const ready = await adapter.initialize(init);
    expect(ready).toMatchObject({
      backend: 'wasm-worker', transport: 'transferable', effectiveStep: 0, inputEventSeq: 0,
    });

    const core = new Float64Array(144);
    const extension = new Float64Array(30);
    // The suggested transport sequence is deliberately wrong: WASM is authoritative.
    expect(adapter.exportFrame(core, extension, 999)).toBe(1);
    expect(core[0]).toBe(1);
    expect(core[1]).toBe(0);

    const template = makeSweepRequest();
    const sweepRequest = {
      ...template,
      base: {
        spec: ready.config.spec, setup: ready.config.setup,
        condition: ready.config.condition, input: ready.config.input,
      },
      baseRevisions: ready.revisions,
      baseInputEventSeq: 0,
    };
    const templateResult = adapter.sweepTemplate(sweepRequest);
    validateSweepResult(templateResult, templateResult.runId);
    expect(templateResult.status).toBe('cancelled');
    expect(templateResult.completedCount).toBe(0);
    expect(templateResult.metrics[0]?.values.every(Number.isNaN)).toBe(true);

    const swept = await adapter.execute(request('sweepStart', sweepRequest)) as SweepResultV1;
    expect(swept.status).toBe('completed');
    expect(swept.completedCount).toBe(256);
    expect(swept.metrics[0]?.values).toBeInstanceOf(Float64Array);
    expect(swept.metrics[0]?.values).toHaveLength(256);
    expect(swept.cellStatus).toBeInstanceOf(Uint16Array);
    expect(swept.cellStatus).toHaveLength(256);
    validateSweepResult(swept, swept.runId);

    const single = adapter.execute(request('sweepStart', { ...sweepRequest, cellIndex: 17 })) as SweepResultV1;
    validateSweepResult(single, single.runId);
    expect(single.completedCount).toBe(1);
    expect(single.cellStatus[17]).toBe(swept.cellStatus[17]);
    expect(single.cellTrim[17]).toEqual(swept.cellTrim[17]);
    for (let index = 0; index < 256; index += 1) {
      for (let metric = 0; metric < single.metrics.length; metric += 1) {
        if (index === 17) expect(single.metrics[metric]?.values[index]).toBe(swept.metrics[metric]?.values[index]);
        else expect(Number.isNaN(single.metrics[metric]?.values[index])).toBe(true);
      }
    }

    expect(adapter.execute(request('sweepCancel', { runId: 'real-precancel' }))).toBeNull();
    const cancelled = await adapter.execute(request('sweepStart', {
      ...sweepRequest, runId: 'real-precancel',
    })) as SweepResultV1;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.completedCount).toBe(0);
    validateSweepResult(cancelled, cancelled.runId);

    expect(adapter.advance(0.02)).toBe(10);
    expect(adapter.exportFrame(core, extension, 2)).toBe(2);
    expect(core[0]).toBe(2);
    expect(core[1]).toBeCloseTo(0.02, 12);

    const paused = adapter.execute(request('control', { command: 'pause' })) as CommandAck;
    expect(paused).toMatchObject({ command: 'pause', effectiveStep: 10, frameSeq: 2 });
    expect(adapter.advance(1)).toBe(0);

    const stepped = adapter.execute(request('control', { command: 'stepForward' })) as CommandAck;
    expect(stepped).toMatchObject({ command: 'stepForward', effectiveStep: 15, frameSeq: 3 });
    expect(adapter.exportFrame(core, extension, 3)).toBe(3);
    expect(core[1]).toBeCloseTo(0.03, 12);

    const input = adapter.execute(request('input', {
      throttle: 0.4, steerDeg: 2,
    })) as InputAck;
    expect(input).toMatchObject({
      command: 'input', inputEventSeq: 1, frameSeq: 4,
      input: { throttle: 0.4, steerDeg: 2 },
    });
    validateCommandAck(input);

    const configured = adapter.execute(request('configure', {
      patch: { spec: { wheelbase: 3.5 }, setup: { fuelMass: 20 } },
      expected: { geometryRevision: 0, setupRevision: 0 },
    })) as ConfigAck;
    expect(configured).toMatchObject({
      command: 'configure', effectiveStep: 0, frameSeq: 5,
      revisions: { geometryRevision: 1, setupRevision: 1 },
      config: { spec: { wheelbase: 3.5 }, setup: { fuelMass: 20 } },
    });
    expect(adapter.getRevisions()).toEqual({ geometryRevision: 1, setupRevision: 1 });
    validateCommandAck(configured);

    expect(() => adapter.execute(request('configure', {
      patch: { setup: { fuelMass: 30 } },
      expected: { geometryRevision: 0, setupRevision: 0 },
    }))).toThrowError(expect.objectContaining({
      code: 'E_STALE_REVISION', requestId: expect.any(String),
      details: expect.objectContaining({ operation: 'configure' }),
    }));

    const trimmed = adapter.execute(request('trim', {
      expected: configured.revisions,
    })) as TrimResponse;
    expect(trimmed.result.regime).toBe('static');
    expect(trimmed.revisions).toEqual(configured.revisions);
    expect(trimmed.physicsConfigHash).toBe(configured.physicsConfigHash);
    validateTrimResponse(trimmed, trimmed.requestId);

    const snapshot = adapter.execute(request('snapshot', null)) as TelemetrySnapshotV1;
    expect(snapshot.frame.core).toBeInstanceOf(ArrayBuffer);
    expect(snapshot.frame.extension).toBeInstanceOf(ArrayBuffer);
    expect(snapshot.frame.core.byteLength).toBe(1152);
    expect(snapshot.frame.extension.byteLength).toBe(240);
    expect(snapshot.frame.frameSeq).toBe(5);
    expect(new Float64Array(snapshot.frame.core)[0]).toBe(5);
    expect(snapshot.replay.currentInput.throttle).toBe(0.4);
    validateTelemetrySnapshot(snapshot);

    expect(() => adapter.execute(request('replayClose', { replaySessionId: 'none' })))
      .toThrowError(expect.objectContaining({ code: 'E_NOT_READY' }));

    adapter.dispose();
    adapter.dispose();
    expect(() => adapter.exportFrame(core, extension, 6)).toThrowError(expect.objectContaining({
      code: 'E_NOT_READY',
    }));
  }, 30_000);

  it('opens, seeks, steps and closes a real live-ring replay without live pollution', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const init = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });
    await adapter.initialize(init);
    expect(adapter.advance(0.02)).toBe(10);
    const beforeCore = new Float64Array(144);
    const beforeExtension = new Float64Array(30);
    expect(adapter.exportFrame(beforeCore, beforeExtension, 2)).toBe(2);
    const before = adapter.execute(request('snapshot', null)) as TelemetrySnapshotV1;
    const opened = adapter.execute(request('replayOpen', {
      source: 'live-ring', initialSampleIndex: null,
    })) as ReplaySessionInfo;
    validateReplaySessionInfo(opened);
    expect(opened).toMatchObject({ source: 'live-ring', active: true, sampleCount: 3, sampleIndex: 2 });
    expect(opened.t).toBeCloseTo(0.02, 12);
    expect(opened).not.toHaveProperty('frameSeq');

    const core = new Float64Array(144);
    const extension = new Float64Array(30);
    expect(adapter.exportFrame(core, extension, 3)).toBe(3);
    expect(core[1]).toBeCloseTo(0.02, 12);
    expect((core[4] ?? 0) & (1 << 9)).not.toBe(0);
    expect(adapter.advance(0.02)).toBe(0);

    const backward = adapter.execute(request('control', { command: 'stepBackward' })) as CommandAck;
    validateCommandAck(backward);
    expect(backward).toMatchObject({ command: 'stepBackward', frameSeq: 4 });
    expect(adapter.exportFrame(core, extension, 4)).toBe(4);
    expect(core[1]).toBeCloseTo(0.01, 12);

    const forward = adapter.execute(request('control', { command: 'stepForward' })) as CommandAck;
    validateCommandAck(forward);
    expect(forward).toMatchObject({ command: 'stepForward', frameSeq: 5 });
    expect(adapter.exportFrame(core, extension, 5)).toBe(5);
    expect(core[1]).toBeCloseTo(0.02, 12);

    const sought = adapter.execute(request('replaySeek', {
      replaySessionId: opened.replaySessionId, sampleIndex: 0,
    })) as ReplaySessionInfo;
    validateReplaySessionInfo(sought);
    expect(sought).toMatchObject({ sampleIndex: 0, t: 0 });
    expect(sought).not.toHaveProperty('frameSeq');
    expect(adapter.exportFrame(core, extension, 6)).toBe(6);
    expect(core[1]).toBe(0);
    expect(() => adapter.execute(request('input', { throttle: 0.5 })))
      .toThrowError(expect.objectContaining({ code: 'E_BUSY' }));

    expect(adapter.execute(request('replayClose', { replaySessionId: opened.replaySessionId })))
      .toEqual({ revisions: { geometryRevision: 0, setupRevision: 0 }, running: true });
    expect(adapter.exportFrame(core, extension, 7)).toBe(7);
    expect(core[1]).toBeCloseTo(0.02, 12);
    expect((core[4] ?? 0) & (1 << 9)).toBe(0);
    expect(Array.from(core.slice(1))).toEqual(Array.from(beforeCore.slice(1)));
    expect(extension).toEqual(beforeExtension);
    const after = adapter.execute(request('snapshot', null)) as TelemetrySnapshotV1;
    validateTelemetrySnapshot(after);
    expect(after.replay).toEqual(before.replay);

    expect(() => adapter.execute(request('replayOpen', {
      source: 'fs01replay', data: new ArrayBuffer(8),
      expectedPhysicsConfigHash: null, expectedExperimentConfigHash: null,
    }))).toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));
    adapter.dispose();
  }, 30_000);

  it('passes recordReplay=false and rejects live-ring open explicitly', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const options = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });
    options.recordReplay = false;
    await adapter.initialize(options);
    expect(() => adapter.execute(request('replayOpen', {
      source: 'live-ring', initialSampleIndex: null,
    }))).toThrowError(expect.objectContaining({ code: 'E_UNSUPPORTED' }));
    adapter.dispose();
  }, 30_000);

  it('treats single-cell integration memory growth as fatal', async () => {
    const real = await bindings;
    const growing = Object.create(real) as WasmBindings;
    Object.defineProperty(growing, 'run_sweep_cell', { value: (handle: number, json: string, cellIndex: number) => {
      const result = real.run_sweep_cell(handle, json, cellIndex);
      real.memory.grow(1);
      return result;
    } });
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => Promise.resolve(growing) });
    const ready = await adapter.initialize(makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    }));
    const sweep = {
      ...makeSweepRequest(),
      base: {
        spec: ready.config.spec, setup: ready.config.setup,
        condition: ready.config.condition, input: ready.config.input,
      },
      baseRevisions: ready.revisions, baseInputEventSeq: 0,
    };
    expect(() => adapter.execute(request('sweepStart', { ...sweep, cellIndex: 0 })))
      .toThrowError(expect.objectContaining({
        code: 'E_INTERNAL',
        details: expect.objectContaining({ operation: 'run_sweep_cell', hotPath: true }),
      }));
    adapter.dispose();
  }, 30_000);

  it('rebuilds views after cold memory growth and stops hot-path growth', async () => {
    const realBindings = await bindings;
    const init = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });
    const cold = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    await cold.initialize(init);
    const previousBuffer = realBindings.memory.buffer;
    realBindings.memory.grow(1);
    expect(realBindings.memory.buffer).not.toBe(previousBuffer);
    const trimmed = cold.execute(request('trim', { expected: null })) as TrimResponse;
    validateTrimResponse(trimmed, trimmed.requestId);
    const core = new Float64Array(144);
    const extension = new Float64Array(30);
    expect(cold.exportFrame(core, extension, 1)).toBe(1);
    cold.dispose();

    const hot = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    await hot.initialize(init);
    realBindings.memory.grow(1);
    expect(() => hot.advance(0)).toThrowError(expect.objectContaining({
      code: 'E_INTERNAL',
      details: expect.objectContaining({ operation: 'plan_step', hotPath: true }),
    }));
    hot.dispose();
  }, 30_000);
});
