import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_LAYOUT,
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS,
  EPISODE_BUNDLE_HEADER_BYTES,
  EPISODE_BUNDLE_SAMPLE_HZ,
  FRAME_EXTENSION_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  FS01_REPLAY_HEADER_PREFIX_BYTES,
  FS01_REPLAY_MAGIC_BYTES,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  PhysicsWorkerClient,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  TransferableFrameConsumer,
  TransferableFrameProducer,
  WORKER_PROTOCOL,
  compileTrackGeometrySnapshot,
  computeFpsCapIntervalMs,
  createDefaultCameraPoseSnapshot,
  createTransferableBufferPairs,
  decodeEpisodeBundle,
  decodeReplayContainer,
  encodeEpisodeBundle,
  encodeReplayContainer,
  evaluateCameraAnchorAlignment,
  findForbiddenOwnKey,
  hasForbiddenKeys,
  hasOwnSafeKey,
  isDegradedNaNAllowedFramePairSlot,
  isForbiddenPrototypeKey,
  readFrameArray,
  readFrameScalar,
  readReplayHeaderMeta,
  resolveGraphicsSettings,
  validateReplayHeader,
  validateSweepRequest,
  writeFrameArray,
  writeFrameHeader,
  writeFrameScalar,
  type EpisodeBundleEncodeInput,
  type EpisodeTrackEncodeInput,
  type FrameMessagePayload,
  type ReplayHeaderV2,
  type SweepMetric,
  type WorkerEndpoint,
  type WorkerRequest,
  type WorkerResponse,
} from '../src';
import {
  makeInit,
  makePhysicsInput,
  makeReady,
  makeReplayHeader,
  makeStaticFeatures,
  makeSummary,
  makeSweepRequest,
  makeSweepResult,
} from './fixtures';

function makeValidTrack(sampleCount = 4): EpisodeTrackEncodeInput {
  const input = makePhysicsInput();
  const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let k = 0; k < sampleCount; k += 1) {
    const fBase = k * FRAME_PAIR_WORD_COUNT;
    framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = k + 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = k / EPISODE_BUNDLE_SAMPLE_HZ;
    framesF64[fBase + CORE_FRAME_OFFSETS.geometry_revision] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.setup_revision] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.solver_flags] = 0x40;
    framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 4] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 8] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 12] = 1;
    const tBase = k * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    telemetryF64[tBase] = k + 1;
    telemetryF64[tBase + 1] = k / EPISODE_BUNDLE_SAMPLE_HZ;
    telemetryF64[tBase + 2] = k * 5;
  }
  return {
    id: 'main',
    label: 'Main',
    sampleCount,
    terminationKind: 'settled',
    settlingTimeS: 0.02,
    activeExcitationDurationS: 0.02,
    totalDurationS: (sampleCount - 1) / EPISODE_BUNDLE_SAMPLE_HZ,
    truncatedDistanceM: null,
    divergedAtSample: null,
    failureReason: null,
    geometrySnapshot: compileTrackGeometrySnapshot(input),
    staticFeatures: makeStaticFeatures(),
    summary: makeSummary(sampleCount),
    framesF64,
    telemetryF64,
  };
}

function makeValidBundle(sampleCount = 4): ArrayBuffer {
  const input: EpisodeBundleEncodeInput = {
    episodeEpoch: 1,
    mode: 'dynamic',
    sourceKind: 'live-experiment',
    stepHz: 500,
    tracks: [makeValidTrack(sampleCount)],
  };
  return encodeEpisodeBundle(input);
}

function makeRawReplayFromHeader(
  headerObj: Record<string, unknown>,
  bundleBuf: ArrayBuffer,
): ArrayBuffer {
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const prefixAndHeader = FS01_REPLAY_HEADER_PREFIX_BYTES + headerBytes.byteLength;
  const payloadOffset = Math.ceil(prefixAndHeader / 8) * 8;
  const out = new ArrayBuffer(payloadOffset + bundleBuf.byteLength);
  const bytes = new Uint8Array(out);
  bytes.set(FS01_REPLAY_MAGIC_BYTES, 0);
  const dv = new DataView(out, 0, FS01_REPLAY_HEADER_PREFIX_BYTES);
  dv.setUint32(8, headerBytes.byteLength, true);
  dv.setUint32(12, payloadOffset, true);
  bytes.set(headerBytes, FS01_REPLAY_HEADER_PREFIX_BYTES);
  bytes.set(new Uint8Array(bundleBuf), payloadOffset);
  return out;
}

function makeMatchingReplayHeader(sampleCount = 4): ReplayHeaderV2 {
  const base = makeReplayHeader();
  return {
    ...base,
    sampleCount,
    terminationKind: 'settled',
    activeExcitationDurationS: 0.02,
    totalDurationS: (sampleCount - 1) / EPISODE_BUNDLE_SAMPLE_HZ,
    settlingTimeS: 0.02,
  };
}

class Stage3MockEndpoint implements WorkerEndpoint {
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null = null;
  onerror: ((event: ErrorEvent) => unknown) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null = null;
  terminated = false;
  seq = 0;
  readonly received: WorkerRequest[] = [];
  private readonly responder: (request: WorkerRequest, endpoint: Stage3MockEndpoint) => void;

  constructor(responder: (request: WorkerRequest, endpoint: Stage3MockEndpoint) => void) {
    this.responder = responder;
  }

  postMessage(message: unknown): void {
    const req = message as WorkerRequest;
    this.received.push(req);
    queueMicrotask(() => {
      if (this.terminated) return;
      this.responder(req, this);
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(
    type: WorkerResponse['type'],
    requestId: string | null,
    payload: unknown,
    sessionId = 'sess-s3',
    epoch = 1,
  ): void {
    this.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId,
        seq: ++this.seq,
        requestId,
        epoch,
        type,
        payload,
      },
    } as MessageEvent<unknown>);
  }
}

describe('Stage 3 protocol remediation (Base 6, PW-P1-03, PW-P2-02/06/07)', () => {
  it('unifies prototype-pollution detection in prototype-guard.ts', () => {
    expect(isForbiddenPrototypeKey('__proto__')).toBe(true);
    expect(isForbiddenPrototypeKey('constructor')).toBe(true);
    expect(isForbiddenPrototypeKey('prototype')).toBe(true);
    expect(isForbiddenPrototypeKey('toString')).toBe(false);

    expect(hasForbiddenKeys(null)).toBe(false);
    expect(hasForbiddenKeys(42)).toBe(false);
    expect(hasForbiddenKeys({ a: 1, nested: [{ b: 'ok' }] })).toBe(false);
    expect(hasForbiddenKeys(JSON.parse('{"__proto__":{"polluted":true}}'))).toBe(true);
    expect(hasForbiddenKeys({ nested: [{ constructor: {} }] })).toBe(true);
    expect(hasForbiddenKeys({ deep: { prototype: 1 } })).toBe(true);

    const hiddenKeyObj: Record<string, unknown> = {};
    Object.defineProperty(hiddenKeyObj, 'prototype', { value: 1, enumerable: false });
    expect(findForbiddenOwnKey(hiddenKeyObj)).toBe('prototype');
    expect(hasForbiddenKeys(hiddenKeyObj)).toBe(true);

    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    expect(hasForbiddenKeys(cyclic)).toBe(false);

    const safeMap = { balanced: 1 };
    expect(hasOwnSafeKey(safeMap, 'balanced')).toBe(true);
    expect(hasOwnSafeKey(safeMap, 'constructor')).toBe(false);
    expect(hasOwnSafeKey(safeMap, 'toString')).toBe(false);
  });

  it('PW-P1-03 rejects malformed sampleCount, >64 MiB buffers, and non-finite payloads without RangeError or E_BAD_MESSAGE leaks', () => {
    const validBundle = makeValidBundle(4);
    const dv = new DataView(validBundle);
    const metaLen = dv.getUint32(32, true);
    const payloadOffset = dv.getUint32(36, true);
    const meta = JSON.parse(
      new TextDecoder().decode(new Uint8Array(validBundle, EPISODE_BUNDLE_HEADER_BYTES, metaLen)),
    ) as { tracks: Array<{ sampleCount: number }> };
    meta.tracks[0]!.sampleCount = 6000;
    const tamperedMetaBytes = new TextEncoder().encode(JSON.stringify(meta));
    const tamperedHeaderAndMeta = EPISODE_BUNDLE_HEADER_BYTES + tamperedMetaBytes.byteLength;
    const tamperedPayloadOffset = Math.ceil(tamperedHeaderAndMeta / 8) * 8;
    const tinyWordCount = 10;
    const malformedBundle = new ArrayBuffer(tamperedPayloadOffset + tinyWordCount * 8);
    const mDv = new DataView(malformedBundle);
    mDv.setUint32(0, dv.getUint32(0, true), true);
    mDv.setUint32(4, dv.getUint32(4, true), true);
    mDv.setUint32(8, 1, true);
    mDv.setUint32(12, FRAME_PAIR_WORD_COUNT, true);
    mDv.setUint32(16, TELEMETRY_SAMPLE_V6_WORD_COUNT, true);
    mDv.setUint32(20, EPISODE_BUNDLE_SAMPLE_HZ, true);
    mDv.setUint32(24, 500, true);
    mDv.setUint32(28, dv.getUint32(28, true), true);
    mDv.setUint32(32, tamperedMetaBytes.byteLength, true);
    mDv.setUint32(36, tamperedPayloadOffset, true);
    mDv.setUint32(40, tinyWordCount, true);
    mDv.setUint32(44, 0, true);
    new Uint8Array(malformedBundle, EPISODE_BUNDLE_HEADER_BYTES, tamperedMetaBytes.byteLength)
      .set(tamperedMetaBytes);

    let bundleErr: unknown;
    try {
      decodeEpisodeBundle(malformedBundle);
    } catch (err) {
      bundleErr = err;
    }
    expect(bundleErr).toBeInstanceOf(ProtocolException);
    expect((bundleErr as ProtocolException).code).toBe('E_BAD_MESSAGE');

    const replayWithMalformedBundle = makeRawReplayFromHeader(
      makeMatchingReplayHeader(4) as unknown as Record<string, unknown>,
      malformedBundle,
    );
    expect(() => decodeReplayContainer(replayWithMalformedBundle)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const oversized = new Uint8Array(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 8);
    expect(() => decodeEpisodeBundle(oversized)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => decodeReplayContainer(oversized)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => readReplayHeaderMeta(oversized)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const baseHeader = makeMatchingReplayHeader(4) as unknown as Record<string, unknown>;
    for (const mutated of [
      { ...baseHeader, stepHz: 750 },
      { ...baseHeader, seed: -1 },
      { ...baseHeader, terminationKind: 'unknown_kind' },
      { ...baseHeader, activeExcitationDurationS: -0.5 },
      { ...baseHeader, totalDurationS: Number.NaN },
      { ...baseHeader, settlingTimeS: -1 },
      { ...baseHeader, sampleCount: 99_999 },
    ]) {
      const buf = makeRawReplayFromHeader(mutated, validBundle);
      expect(() => decodeReplayContainer(buf)).toThrowError(
        expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
      );
    }

    const badVersionBuf = makeRawReplayFromHeader({ ...baseHeader, formatMajor: 99 }, validBundle);
    expect(() => decodeReplayContainer(badVersionBuf)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    expect(() => validateReplayHeader({ ...baseHeader, inputHash: 'not-a-sha256' })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => validateReplayHeader({ ...baseHeader, initialTrim: { bad: true } })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => validateReplayHeader({ ...baseHeader, staticFeatures: { bad: true } })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const degradedBundle = validBundle.slice(0);
    const degradedFrames = new Float64Array(degradedBundle, payloadOffset, 4 * FRAME_PAIR_WORD_COUNT);
    for (const slot of DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS) {
      expect(isDegradedNaNAllowedFramePairSlot(slot)).toBe(true);
      degradedFrames[slot] = Number.NaN;
    }
    const validReplay = encodeReplayContainer(makeMatchingReplayHeader(4), degradedBundle);
    expect(decodeReplayContainer(validReplay).bundle.tracks[0]!.sampleCount).toBe(4);

    const infInAllowed = validBundle.slice(0);
    new Float64Array(infInAllowed, payloadOffset, 4 * FRAME_PAIR_WORD_COUNT)[
      CORE_FRAME_OFFSETS.motion_ratio
    ] = Number.POSITIVE_INFINITY;
    expect(() => decodeEpisodeBundle(infInAllowed)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => decodeReplayContainer(
      makeRawReplayFromHeader(baseHeader, infInAllowed),
    )).toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));

    const nanInTelemetry = validBundle.slice(0);
    const telemetryByteOffset = payloadOffset + 4 * FRAME_PAIR_WORD_COUNT * 8;
    new Float64Array(nanInTelemetry, telemetryByteOffset, 4 * TELEMETRY_SAMPLE_V6_WORD_COUNT)[5] = Number.NaN;
    expect(() => decodeEpisodeBundle(nanInTelemetry)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => decodeReplayContainer(
      makeRawReplayFromHeader(baseHeader, nanInTelemetry),
    )).toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));

    const nanInDisallowedFrame = validBundle.slice(0);
    new Float64Array(nanInDisallowedFrame, payloadOffset, 4 * FRAME_PAIR_WORD_COUNT)[
      CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_OFFSETS.aero_flap_rad
    ] = Number.NaN;
    expect(() => decodeEpisodeBundle(nanInDisallowedFrame)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
  });

  it('PW-P2-02 rejects duplicate sweep metrics and >12 metrics while accepting 12 unique metrics', () => {
    const allTwelve: SweepMetric[] = [
      'cplvN',
      'minGapMm',
      'minRideHeightMm',
      'bottomMs',
      'liftMs',
      'brakeDistM',
      'peakDecelG',
      'peakLatG',
      'maxLatG',
      'yawDelayMs',
      'steadyUndersteerDeg',
      'settlingTimeS',
    ];
    expect(validateSweepRequest({ ...makeSweepRequest(), metrics: allTwelve }).metrics).toHaveLength(12);

    expect(() => validateSweepRequest({
      ...makeSweepRequest(),
      metrics: ['cplvN', 'cplvN'],
    })).toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));

    expect(() => validateSweepRequest({
      ...makeSweepRequest(),
      metrics: [...allTwelve, 'cplvN'],
    })).toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
  });

  it('PW-P2-06 validates sweepCellFastResult alignment and isolates throwing UI callbacks', async () => {
    const callbackErrors: unknown[] = [];
    const endpoint = new Stage3MockEndpoint((req, ep) => {
      if (req.type === 'init') {
        ep.emit('ready', req.requestId, { ...makeReady(), sessionId: req.sessionId, epoch: req.epoch }, req.sessionId, req.epoch);
        return;
      }
      if (req.type === 'sweepStart') {
        const sweepReq = req.payload as ReturnType<typeof makeSweepRequest>;
        ep.emit('sweepCell', req.requestId, {
          runId: sweepReq.runId,
          cellIndex: 0,
          metrics: [100, 0.4],
          status: 0,
        }, req.sessionId, req.epoch);
        ep.emit('sweepProgress', req.requestId, {
          runId: sweepReq.runId,
          completedCount: 1,
          total: 4,
          lastCellIndex: 0,
        }, req.sessionId, req.epoch);
        ep.emit('sweepResult', req.requestId, makeSweepResult('completed'), req.sessionId, req.epoch);
        return;
      }
      if (req.type === 'sweepCellFast') {
        ep.emit('sweepCellFastResult', req.requestId, {
          cellIndex: 0,
          words: new ArrayBuffer(12),
        }, req.sessionId, req.epoch);
        return;
      }
      if (req.type === 'dispose') {
        ep.emit('disposed', req.requestId, null, req.sessionId, req.epoch);
      }
    });

    const client = new PhysicsWorkerClient(endpoint, {
      onCallbackError: (err) => callbackErrors.push(err),
    });
    await client.init({ ...makeInit(), sessionId: 'sess-s3' });

    const sweepReq = makeSweepRequest();
    const sweepRes = await client.startSweep(sweepReq, {
      onCell: () => {
        throw new Error('ui cell boom');
      },
      onProgress: () => {
        throw new Error('ui progress boom');
      },
    });
    expect(sweepRes.status).toBe('completed');
    expect(client.isReady).toBe(true);
    expect(endpoint.terminated).toBe(false);
    expect(callbackErrors).toHaveLength(2);

    await expect(client.runSweepCellFast('grid-1', 0)).rejects.toMatchObject({
      code: 'E_BAD_MESSAGE',
    });
    await client.dispose();
  });

  it('PW-P2-07 hardens frame-io, graphics, camera NaN alignment, and transferable exception cleanup', () => {
    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    for (const forbidden of ['__proto__', 'constructor', 'prototype', 'toString']) {
      expect(() => readFrameScalar(CORE_FRAME_LAYOUT, core, forbidden)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
      expect(() => writeFrameScalar(CORE_FRAME_LAYOUT, core, forbidden, 1)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
      expect(() => readFrameArray(CORE_FRAME_LAYOUT, core, forbidden)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
      expect(() => writeFrameArray(CORE_FRAME_LAYOUT, core, forbidden, [1])).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
    }

    for (const badPreset of ['__proto__', 'constructor', 'prototype', 'toString']) {
      const resolved = resolveGraphicsSettings({ preset: badPreset as never });
      expect(resolved.preset).toBe('balanced');
      expect(Number.isFinite(resolved.renderScalePct)).toBe(true);
      expect(Number.isFinite(resolved.bloomIntensity)).toBe(true);
    }
    expect(computeFpsCapIntervalMs('vsync')).toBe(0);
    expect(computeFpsCapIntervalMs('uncapped')).toBe(0);
    expect(computeFpsCapIntervalMs('60')).toBeCloseTo(1000 / 60, 8);
    expect(computeFpsCapIntervalMs('144')).toBeCloseTo(1000 / 144, 8);

    const baseSnap = createDefaultCameraPoseSnapshot();
    const anchor = { ...baseSnap.current, target: [...baseSnap.current.target] as [number, number, number] };
    expect(evaluateCameraAnchorAlignment(baseSnap, anchor)).toBe('aligned');
    for (const badPose of [
      { ...anchor, theta: Number.NaN },
      { ...anchor, phi: Number.NaN },
      { ...anchor, zoom: Number.NaN },
      { ...anchor, zoom: 0 },
      { ...anchor, zoom: Number.POSITIVE_INFINITY },
      { ...anchor, target: [Number.NaN, 0.55, 0] as [number, number, number] },
    ]) {
      expect(evaluateCameraAnchorAlignment({
        ...baseSnap,
        current: badPose,
        goal: badPose,
      }, anchor)).toBe('idle');
    }

    const makeFramePayload = (frameSeq: number): FrameMessagePayload => {
      const pairs = createTransferableBufferPairs();
      const coreView = new Float64Array(pairs.core[0]);
      writeFrameHeader(coreView, {
        frameSeq,
        simTime: frameSeq * 0.01,
        revisions: { geometryRevision: 1, setupRevision: 1 },
        solverFlags: 0,
      });
      return {
        frameSeq,
        revisions: { geometryRevision: 1, setupRevision: 1 },
        core: pairs.core[0],
        extension: pairs.extension[0],
      };
    };

    let throwOnRecycle = false;
    const consumer = new TransferableFrameConsumer(() => {
      if (throwOnRecycle) throw new Error('recycle failed');
    });
    consumer.install(makeFramePayload(1));
    const lease = consumer.readLatestFrame();
    expect(lease?.frameSeq).toBe(1);
    consumer.install(makeFramePayload(2));
    throwOnRecycle = true;
    expect(() => lease!.release()).toThrow('recycle failed');
    throwOnRecycle = false;
    const promoted = consumer.readLatestFrame();
    expect(promoted?.frameSeq).toBe(2);
    promoted?.release();
    consumer.dispose();

    const prodPairs = createTransferableBufferPairs();
    const producer = new TransferableFrameProducer(prodPairs, () => {
      throw new Error('postMessage transfer failed');
    });
    expect(() => producer.publishFrame((coreWords) => {
      writeFrameHeader(coreWords, {
        frameSeq: 1,
        simTime: 0.01,
        revisions: { geometryRevision: 1, setupRevision: 1 },
        solverFlags: 0,
      });
    }, { geometryRevision: 1, setupRevision: 1 })).toThrowError(
      expect.objectContaining({ code: 'E_BUFFER_DETACHED' }),
    );
    expect(producer.availablePairs).toBe(0);
    expect(() => producer.publishFrame(() => undefined, {
      geometryRevision: 1,
      setupRevision: 1,
    })).toThrowError(expect.objectContaining({ code: 'E_DISPOSED' }));
  });
});
