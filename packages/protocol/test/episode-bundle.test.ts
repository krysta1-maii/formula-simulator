import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_VIEWPORT_OBSERVER_STATE,
  EPISODE_BUNDLE_ALIGNMENT_BYTES,
  EPISODE_BUNDLE_FLAG_DYNAMIC,
  EPISODE_BUNDLE_FLAG_IMPORTED_FILE,
  EPISODE_BUNDLE_HEADER_BYTES,
  EPISODE_BUNDLE_MAGIC_BYTES,
  EPISODE_BUNDLE_MAGIC_U32,
  EPISODE_BUNDLE_MAX_SAMPLES,
  EPISODE_BUNDLE_SAMPLE_HZ,
  EPISODE_BUNDLE_VERSION,
  F64_BYTES,
  FRAME_EXTENSION_OFFSETS,
  FRAME_PAIR_BYTE_LENGTH,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createDefaultViewportObserverState,
  createEmptyExcitationProgram,
  createLinearPiecewiseCurve,
  createNoDepartureDiagnosis,
  createTrackGeometrySnapshot,
  decodeEpisodeBundle,
  encodeEpisodeBundle,
  hasActiveExcitation,
  validateEpisodeCancelRequest,
  validateEpisodeProgressChunk,
  validateEpisodeSolveComplete,
  validateEpisodeSolveRequest,
  validateTrackGeometrySnapshot,
  validateViewportObserverState,
  type EpisodeBundleEncodeInput,
  type EpisodeTrackEncodeInput,
  type ExcitationProgramV1,
  type ManeuverSummaryV1,
} from '../src';
import { makeConfig, makeStaticFeatures } from './fixtures';

function makeSummary(samples: number): ManeuverSummaryV1 {
  return {
    samples,
    cplvN: 412.5,
    minGapMm: 14.2,
    minRideHeightMm: 22.8,
    bottomMs: 0,
    liftMs: 0,
    peakHeaveMm: 11.4,
    peakRollDeg: 1.35,
    peakPitchDeg: 0.92,
    settleS: 0.48,
    brakeDistM: 0,
    peakDecelG: 0.15,
    peakLatG: 1.85,
    firstLockup: null,
    yawDelayMs: 32,
    steadyUndersteerDeg: 0.7,
    departure: createNoDepartureDiagnosis(),
  };
}

function makeTrackPayload(
  id: string,
  label: string,
  sampleCount: number,
  seedOffset: number,
  overrides: Partial<EpisodeTrackEncodeInput> = {},
): EpisodeTrackEncodeInput {
  const cfg = makeConfig();
  cfg.spec.wheelbase = 3.4 + seedOffset * 0.05;
  cfg.setup.tireCompound = (['C1', 'C3', 'C5', 'Inter'] as const)[seedOffset % 4]!;
  cfg.setup.cgHeight = 0.28 + seedOffset * 0.02;
  cfg.setup.arbFront = 50 + seedOffset * 10;
  cfg.condition.slope = seedOffset * 0.5;
  cfg.condition.bank = seedOffset === 0 ? 0 : -seedOffset * 0.25;

  const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);

  for (let k = 0; k < sampleCount; k += 1) {
    const fBase = k * FRAME_PAIR_WORD_COUNT;
    framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = k + 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = k / EPISODE_BUNDLE_SAMPLE_HZ;
    framesF64[fBase + CORE_FRAME_OFFSETS.geometry_revision] = 1 + seedOffset;
    framesF64[fBase + CORE_FRAME_OFFSETS.setup_revision] = 2 + seedOffset;
    framesF64[fBase + CORE_FRAME_OFFSETS.solver_flags] = 0x40; // finite=1
    framesF64[fBase + CORE_FRAME_OFFSETS.body_pos] = k * 0.25 + seedOffset;
    framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 4] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 8] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 12] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.normal_load] = 1800 + k * 5 + seedOffset * 10;
    // Exercise quiet NaN preservation on allowed diagnostic slots
    if (k === sampleCount - 1) {
      framesF64[fBase + CORE_FRAME_OFFSETS.motion_ratio] = Number.NaN;
      framesF64[fBase + CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_OFFSETS.rocker_residual_mm] = Number.NaN;
    }

    const tBase = k * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    telemetryF64[tBase] = k + 1;
    telemetryF64[tBase + 1] = k / EPISODE_BUNDLE_SAMPLE_HZ;
    telemetryF64[tBase + 2] = k * 5;
    telemetryF64[tBase + 83] = 44.0 + seedOffset * 0.3 + k * 0.01;
  }

  return {
    id,
    label,
    sampleCount,
    activeDurationS: sampleCount > 1 ? (sampleCount - 1) * 0.008 : 0,
    totalDurationS: sampleCount > 1 ? (sampleCount - 1) / EPISODE_BUNDLE_SAMPLE_HZ : 0,
    truncatedByStop: false,
    truncatedDistanceM: null,
    divergedAtSample: null,
    failureReason: null,
    geometrySnapshot: createTrackGeometrySnapshot(cfg),
    staticFeatures: makeStaticFeatures(),
    summary: sampleCount > 1 ? makeSummary(sampleCount) : null,
    framesF64,
    telemetryF64,
    ...overrides,
  };
}

describe('FS02 EpisodeBundleV1 binary codec', () => {
  it('round-trips a single-track dynamic episode with exact header, zero-copy views, and quiet NaNs', () => {
    const track = makeTrackPayload('live', 'Active Setup', 15, 0);
    const input: EpisodeBundleEncodeInput = {
      episodeEpoch: 42,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 1000,
      tracks: [track],
    };

    const encoded = encodeEpisodeBundle(input);
    const bytes = new Uint8Array(encoded);
    const header = new DataView(encoded, 0, EPISODE_BUNDLE_HEADER_BYTES);

    expect([...bytes.subarray(0, 4)]).toEqual([...EPISODE_BUNDLE_MAGIC_BYTES]);
    expect(header.getUint32(0, true)).toBe(EPISODE_BUNDLE_MAGIC_U32);
    expect(header.getUint32(4, true)).toBe(EPISODE_BUNDLE_VERSION);
    expect(header.getUint32(8, true)).toBe(1);
    expect(header.getUint32(12, true)).toBe(FRAME_PAIR_WORD_COUNT);
    expect(header.getUint32(16, true)).toBe(TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(header.getUint32(20, true)).toBe(EPISODE_BUNDLE_SAMPLE_HZ);
    expect(header.getUint32(24, true)).toBe(1000);
    expect(header.getUint32(28, true)).toBe(EPISODE_BUNDLE_FLAG_DYNAMIC);
    const metaLen = header.getUint32(32, true);
    const payloadOffset = header.getUint32(36, true);
    expect(payloadOffset % EPISODE_BUNDLE_ALIGNMENT_BYTES).toBe(0);
    expect(payloadOffset).toBe(Math.ceil((EPISODE_BUNDLE_HEADER_BYTES + metaLen) / 8) * 8);
    expect(header.getUint32(40, true)).toBe(15 * FRAME_PAIR_WORD_COUNT);
    expect(header.getUint32(44, true)).toBe(15 * TELEMETRY_SAMPLE_V6_WORD_COUNT);

    // Padding bytes must be strictly zero
    for (let p = EPISODE_BUNDLE_HEADER_BYTES + metaLen; p < payloadOffset; p += 1) {
      expect(bytes[p]).toBe(0);
    }

    const decoded = decodeEpisodeBundle(encoded);
    expect(decoded.version).toBe(1);
    expect(decoded.episodeEpoch).toBe(42);
    expect(decoded.mode).toBe('dynamic');
    expect(decoded.sourceKind).toBe('live-experiment');
    expect(decoded.stepHz).toBe(1000);
    expect(decoded.sampleHz).toBe(100);
    expect(decoded.frameStride).toBe(174);
    expect(decoded.telemetryStride).toBe(84);
    expect(decoded.buffer).toBe(encoded);
    expect(decoded.byteOffset).toBe(0);
    expect(decoded.byteLength).toBe(encoded.byteLength);
    expect(decoded.tracks).toHaveLength(1);

    const outTrack = decoded.tracks[0]!;
    expect(outTrack.id).toBe('live');
    expect(outTrack.label).toBe('Active Setup');
    expect(outTrack.sampleCount).toBe(15);
    expect(outTrack.activeDurationS).toBe(track.activeDurationS);
    expect(outTrack.totalDurationS).toBe(track.totalDurationS);
    expect(outTrack.truncatedByStop).toBe(false);
    expect(outTrack.truncatedDistanceM).toBeNull();
    expect(outTrack.divergedAtSample).toBeNull();
    expect(outTrack.failureReason).toBeNull();
    expect(outTrack.geometrySnapshot).toEqual(track.geometrySnapshot);
    expect(outTrack.staticFeatures).toEqual(JSON.parse(JSON.stringify(track.staticFeatures)));
    expect(outTrack.summary).toEqual(track.summary);

    // Zero-copy view check: directly backed by `encoded` on 8-byte boundary
    expect(outTrack.framesF64.buffer).toBe(encoded);
    expect(outTrack.telemetryF64.buffer).toBe(encoded);
    expect(outTrack.framesF64.byteOffset % 8).toBe(0);
    expect(outTrack.telemetryF64.byteOffset % 8).toBe(0);
    expect(outTrack.framesF64.length).toBe(15 * 174);
    expect(outTrack.telemetryF64.length).toBe(15 * 84);

    // Bitwise float check including quiet NaN
    expect(outTrack.framesF64[14 * 174 + CORE_FRAME_OFFSETS.motion_ratio]).toBeNaN();
    expect(
      outTrack.framesF64[14 * 174 + CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_OFFSETS.rocker_residual_mm],
    ).toBeNaN();
    for (let i = 0; i < track.framesF64.length; i += 1) {
      if (Number.isNaN(track.framesF64[i]!)) {
        expect(outTrack.framesF64[i]).toBeNaN();
      } else {
        expect(outTrack.framesF64[i]).toBe(track.framesF64[i]);
      }
    }
    expect(Array.from(outTrack.telemetryF64)).toEqual(Array.from(track.telemetryF64));

    // Mutating backing buffer reflects immediately in decoded view (true zero-copy)
    const probeView = new Float64Array(encoded, outTrack.framesF64.byteOffset, 1);
    probeView[0] = 9999;
    expect(outTrack.framesF64[0]).toBe(9999);
  });

  it('round-trips a 4-track multi-preset comparison with varying sample counts and stop truncation', () => {
    const tracks = [
      makeTrackPayload('preset-soft', 'Soft Kerb', 12, 0),
      makeTrackPayload('preset-stiff', 'Stiff Aero', 8, 1, {
        truncatedByStop: true,
        truncatedDistanceM: 76.4,
      }),
      makeTrackPayload('preset-wet', 'Wet Inter', 15, 2),
      makeTrackPayload('preset-low', 'Low Drag', 5, 3),
    ];

    const encoded = encodeEpisodeBundle({
      episodeEpoch: 7,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 2000,
      tracks,
    });

    // Also test zero-copy decode from an 8-byte-aligned Uint8Array slice inside a larger buffer
    const outer = new ArrayBuffer(encoded.byteLength + 16);
    new Uint8Array(outer, 8, encoded.byteLength).set(new Uint8Array(encoded));
    const alignedSlice = new Uint8Array(outer, 8, encoded.byteLength);

    const decoded = decodeEpisodeBundle(alignedSlice);
    expect(decoded.buffer).toBe(outer);
    expect(decoded.byteOffset).toBe(8);
    expect(decoded.tracks).toHaveLength(4);
    expect(decoded.stepHz).toBe(2000);

    for (let i = 0; i < 4; i += 1) {
      const src = tracks[i]!;
      const dst = decoded.tracks[i]!;
      expect(dst.id).toBe(src.id);
      expect(dst.label).toBe(src.label);
      expect(dst.sampleCount).toBe(src.sampleCount);
      expect(dst.truncatedByStop).toBe(src.truncatedByStop);
      expect(dst.truncatedDistanceM).toBe(src.truncatedDistanceM ?? null);
      expect(dst.geometrySnapshot).toEqual(src.geometrySnapshot);
      expect(dst.framesF64.buffer).toBe(outer);
      expect(dst.telemetryF64.buffer).toBe(outer);
      expect(dst.framesF64.byteOffset % 8).toBe(0);
      expect(dst.telemetryF64.byteOffset % 8).toBe(0);
      expect(dst.framesF64[CORE_FRAME_OFFSETS.normal_load]).toBe(
        src.framesF64[CORE_FRAME_OFFSETS.normal_load],
      );
      expect(dst.telemetryF64[83]).toBe(src.telemetryF64[83]);
    }
  });

  it('round-trips steady_trim (N = 1, T = 0) and imported-file with full configSnapshot', () => {
    const cfg = makeConfig();
    const trimTrack = makeTrackPayload('trim', 'Steady Trim', 1, 0, {
      activeDurationS: 0,
      totalDurationS: 0,
      summary: null,
      geometrySnapshot: createTrackGeometrySnapshot(cfg, { includeConfigSnapshot: true }),
    });

    const trimBuf = encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'steady_trim',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [trimTrack],
    });
    const trimHeader = new DataView(trimBuf, 0, EPISODE_BUNDLE_HEADER_BYTES);
    expect(trimHeader.getUint32(28, true)).toBe(0);

    const trimDecoded = decodeEpisodeBundle(trimBuf);
    expect(trimDecoded.mode).toBe('steady_trim');
    expect(trimDecoded.sourceKind).toBe('live-experiment');
    expect(trimDecoded.tracks[0]!.sampleCount).toBe(1);
    expect(trimDecoded.tracks[0]!.totalDurationS).toBe(0);
    expect(trimDecoded.tracks[0]!.geometrySnapshot.configSnapshot?.setup).toEqual(cfg.setup);
    expect(trimDecoded.tracks[0]!.geometrySnapshot.configSnapshot?.condition).toEqual(cfg.condition);

    const importedTrack = makeTrackPayload('file-track', 'Imported .fs01replay', 6, 1, {
      geometrySnapshot: createTrackGeometrySnapshot(cfg, { includeConfigSnapshot: true }),
    });
    const importedBuf = encodeEpisodeBundle({
      episodeEpoch: 9,
      mode: 'dynamic',
      sourceKind: 'imported-file',
      stepHz: 500,
      tracks: [importedTrack],
    });
    const importedHeader = new DataView(importedBuf, 0, EPISODE_BUNDLE_HEADER_BYTES);
    expect(importedHeader.getUint32(28, true)).toBe(
      EPISODE_BUNDLE_FLAG_DYNAMIC | EPISODE_BUNDLE_FLAG_IMPORTED_FILE,
    );
    const importedDecoded = decodeEpisodeBundle(importedBuf);
    expect(importedDecoded.sourceKind).toBe('imported-file');
    expect(importedDecoded.tracks[0]!.geometrySnapshot.configSnapshot?.spec).toEqual(cfg.spec);
  });

  it('round-trips partial diverged tracks cleanly (including divergedAtSample and failureReason)', () => {
    const partialTrack = makeTrackPayload('diverged', 'Diverged Track', 10, 0, {
      divergedAtSample: 10,
      failureReason: 'solver_failed: non-finite wheel velocity at t=0.10s',
    });
    const zeroTrack = makeTrackPayload('failed-init', 'Failed Init', 0, 1, {
      activeDurationS: 0,
      totalDurationS: 0,
      divergedAtSample: 0,
      failureReason: 'trim_failed: infeasible initial state',
      staticFeatures: null,
      summary: null,
    });

    const encoded = encodeEpisodeBundle({
      episodeEpoch: 12,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [partialTrack, zeroTrack],
    });
    const decoded = decodeEpisodeBundle(encoded);
    expect(decoded.tracks[0]!.divergedAtSample).toBe(10);
    expect(decoded.tracks[0]!.failureReason).toContain('non-finite wheel velocity');
    expect(decoded.tracks[1]!.sampleCount).toBe(0);
    expect(decoded.tracks[1]!.divergedAtSample).toBe(0);
    expect(decoded.tracks[1]!.framesF64.length).toBe(0);
    expect(decoded.tracks[1]!.telemetryF64.length).toBe(0);
    expect(decoded.tracks[1]!.staticFeatures).toBeNull();
  });

  it('rejects malformed, truncated, non-zero-padded, and misaligned containers', () => {
    const valid = encodeEpisodeBundle({
      episodeEpoch: 3,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('t1', 'Track 1', 4, 0)],
    });

    // 1. Misaligned Uint8Array view (byteOffset not divisible by 8)
    const outer = new ArrayBuffer(valid.byteLength + 16);
    new Uint8Array(outer, 4, valid.byteLength).set(new Uint8Array(valid));
    expect(() => decodeEpisodeBundle(new Uint8Array(outer, 4, valid.byteLength))).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => decodeEpisodeBundle(new Uint8Array(outer, 1, valid.byteLength))).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 2. Truncated header / payload / trailing garbage
    expect(() => decodeEpisodeBundle(valid.slice(0, 24))).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => decodeEpisodeBundle(valid.slice(0, valid.byteLength - 8))).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    const withGarbage = new ArrayBuffer(valid.byteLength + 8);
    new Uint8Array(withGarbage).set(new Uint8Array(valid));
    expect(() => decodeEpisodeBundle(withGarbage)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 3. Bad magic ("FS01")
    const badMagic = valid.slice(0);
    new DataView(badMagic).setUint32(0, 0x31305346, true);
    expect(() => decodeEpisodeBundle(badMagic)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 4. Unsupported version
    const badVersion = valid.slice(0);
    new DataView(badVersion).setUint32(4, 2, true);
    expect(() => decodeEpisodeBundle(badVersion)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    // 5. Invalid trackCount / frameStride / telemetryStride / sampleHz / stepHz / reserved flags
    for (const [offset, value] of [
      [8, 0],
      [8, 5],
      [12, 144],
      [16, 72],
      [20, 60],
      [24, 250],
      [28, 0x4],
      [28, 0x80000001],
    ] as const) {
      const tampered = valid.slice(0);
      new DataView(tampered).setUint32(offset, value, true);
      expect(() => decodeEpisodeBundle(tampered)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
    }

    // 6. Tampered misaligned payloadByteOffset in header
    const badAlignHeader = valid.slice(0);
    const dvAlign = new DataView(badAlignHeader);
    dvAlign.setUint32(36, dvAlign.getUint32(36, true) - 4, true);
    expect(() => decodeEpisodeBundle(badAlignHeader)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 7. Non-zero alignment padding byte between JSON metadata and payloadByteOffset
    let paddedBuf = valid;
    let padStart = 0;
    let padEnd = 0;
    for (let padProbe = 0; padProbe < 8; padProbe += 1) {
      const candidate = encodeEpisodeBundle({
        episodeEpoch: 3,
        mode: 'dynamic',
        sourceKind: 'live-experiment',
        stepHz: 500,
        tracks: [makeTrackPayload('t1', 'X'.repeat(padProbe + 1), 2, 0)],
      });
      const dv = new DataView(candidate);
      const mLen = dv.getUint32(32, true);
      const pOff = dv.getUint32(36, true);
      if (pOff > EPISODE_BUNDLE_HEADER_BYTES + mLen) {
        paddedBuf = candidate;
        padStart = EPISODE_BUNDLE_HEADER_BYTES + mLen;
        padEnd = pOff;
        break;
      }
    }
    expect(padEnd).toBeGreaterThan(padStart);
    const nonZeroPad = paddedBuf.slice(0);
    new Uint8Array(nonZeroPad)[padStart] = 0x01;
    expect(() => decodeEpisodeBundle(nonZeroPad)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 8. Header mode disagrees with JSON mode
    const modeMismatch = valid.slice(0);
    new DataView(modeMismatch).setUint32(28, 0, true); // steady_trim flag vs dynamic JSON
    expect(() => decodeEpisodeBundle(modeMismatch)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 9. Corrupt JSON metadata
    const badJson = valid.slice(0);
    new Uint8Array(badJson)[EPISODE_BUNDLE_HEADER_BYTES] = 0x5b; // '[' breaks object JSON
    expect(() => decodeEpisodeBundle(badJson)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 9b. Tampered non-canonical frameWordOffset inside metadata JSON
    const headerValid = new DataView(valid);
    const metaLenValid = headerValid.getUint32(32, true);
    const parsedMeta = JSON.parse(
      new TextDecoder().decode(new Uint8Array(valid, EPISODE_BUNDLE_HEADER_BYTES, metaLenValid)),
    ) as { tracks: Array<{ frameWordOffset: number }> };
    parsedMeta.tracks[0]!.frameWordOffset = 1;
    const tamperedMetaBytes = new TextEncoder().encode(JSON.stringify(parsedMeta));
    const tamperedPayloadOffset = Math.ceil((EPISODE_BUNDLE_HEADER_BYTES + tamperedMetaBytes.byteLength) / 8) * 8;
    const origPayloadOffset = headerValid.getUint32(36, true);
    const payloadByteLen = valid.byteLength - origPayloadOffset;
    const nonCanonical = new ArrayBuffer(tamperedPayloadOffset + payloadByteLen);
    new Uint8Array(nonCanonical, 0, EPISODE_BUNDLE_HEADER_BYTES).set(
      new Uint8Array(valid, 0, EPISODE_BUNDLE_HEADER_BYTES),
    );
    const dvNc = new DataView(nonCanonical);
    dvNc.setUint32(32, tamperedMetaBytes.byteLength, true);
    dvNc.setUint32(36, tamperedPayloadOffset, true);
    new Uint8Array(nonCanonical, EPISODE_BUNDLE_HEADER_BYTES, tamperedMetaBytes.byteLength).set(tamperedMetaBytes);
    new Uint8Array(nonCanonical, tamperedPayloadOffset, payloadByteLen).set(
      new Uint8Array(valid, origPayloadOffset, payloadByteLen),
    );
    expect(() => decodeEpisodeBundle(nonCanonical)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    // 10. Invalid encode inputs: duplicate track IDs, steady_trim with N!=1, N > 6001, 0 samples without failureReason
    expect(() => encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('dup', 'A', 2, 0), makeTrackPayload('dup', 'B', 2, 1)],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    expect(() => encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'steady_trim',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('t1', 'A', 2, 0)],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    expect(() => encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('t1', 'A', 0, 0)],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    expect(() => encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [{
        ...makeTrackPayload('t1', 'A', 1, 0),
        sampleCount: EPISODE_BUNDLE_MAX_SAMPLES + 1,
      }],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    expect(() => encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('t1', 'A', 3, 0, { divergedAtSample: 4 })],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });
});

describe('hasActiveExcitation', () => {
  const curve = createLinearPiecewiseCurve(0, 0, 2, 1, 'linear');

  it('returns false for null, undefined, empty program, and empty channel wrappers', () => {
    expect(hasActiveExcitation(null)).toBe(false);
    expect(hasActiveExcitation(undefined)).toBe(false);
    expect(hasActiveExcitation(createEmptyExcitationProgram('time_t', 4))).toBe(false);
    expect(hasActiveExcitation(createEmptyExcitationProgram('distance_x', 100))).toBe(false);

    const emptyWrappers: ExcitationProgramV1 = {
      version: 1,
      domain: 'time_t',
      startTime: null,
      span: 4,
      tailDurationS: 0.6,
      road: { dispatchMode: 'all', corners: [null, null, null, null] },
      grip: { dispatchMode: 'independent', corners: [null, null, null, null] },
      aero: { clScale: null, copDeltaPct: null },
      driver: { steerDeg: null, throttle: null, brake: null },
    };
    expect(hasActiveExcitation(emptyWrappers)).toBe(false);
  });

  it('returns true when any single leaf curve in road, grip, aero, or driver is non-null', () => {
    const base = createEmptyExcitationProgram('time_t', 4);

    // Every corner in road[0..3]
    for (let corner = 0; corner < 4; corner += 1) {
      const corners: [typeof curve | null, typeof curve | null, typeof curve | null, typeof curve | null] = [
        null, null, null, null,
      ];
      corners[corner] = curve;
      expect(hasActiveExcitation({ ...base, road: { dispatchMode: 'independent', corners } })).toBe(true);
    }

    // Every corner in grip[0..3]
    for (let corner = 0; corner < 4; corner += 1) {
      const corners: [typeof curve | null, typeof curve | null, typeof curve | null, typeof curve | null] = [
        null, null, null, null,
      ];
      corners[corner] = createLinearPiecewiseCurve(0, 1, 2, 0.5, 'smooth');
      expect(hasActiveExcitation({ ...base, grip: { dispatchMode: 'independent', corners } })).toBe(true);
    }

    // Aero sub-dimensions
    expect(hasActiveExcitation({ ...base, aero: { clScale: curve, copDeltaPct: null } })).toBe(true);
    expect(hasActiveExcitation({ ...base, aero: { clScale: null, copDeltaPct: curve } })).toBe(true);

    // Driver sub-dimensions
    expect(hasActiveExcitation({ ...base, driver: { steerDeg: curve, throttle: null, brake: null } })).toBe(true);
    expect(hasActiveExcitation({ ...base, driver: { steerDeg: null, throttle: curve, brake: null } })).toBe(true);
    expect(hasActiveExcitation({ ...base, driver: { steerDeg: null, throttle: null, brake: curve } })).toBe(true);
  });
});

describe('dual state-machine and episode worker message validators', () => {
  it('validates TrackGeometrySnapshot, ViewportObserverState, and chunked episode messages', () => {
    const cfg = makeConfig();
    const geom = createTrackGeometrySnapshot(cfg, { includeConfigSnapshot: true });
    expect(validateTrackGeometrySnapshot(geom)).toBe(geom);
    expect(geom.setup).toEqual({
      fuelMass: cfg.setup.fuelMass,
      frontWeightPct: cfg.setup.frontWeightPct,
      cgHeight: cfg.setup.cgHeight,
      cgLateral: cfg.setup.cgLateral,
      arbFront: cfg.setup.arbFront,
      arbRear: cfg.setup.arbRear,
      tireCompound: cfg.setup.tireCompound,
    });

    const viewport = createDefaultViewportObserverState();
    expect(viewport).toEqual(DEFAULT_VIEWPORT_OBSERVER_STATE);
    expect(validateViewportObserverState(viewport)).toBe(viewport);

    const solveReq = {
      episodeEpoch: 5,
      tracks: [{ id: 'base', label: 'Base', spec: cfg.spec, setup: cfg.setup }],
      condition: cfg.condition,
      program: createEmptyExcitationProgram('time_t', 4),
      stepHz: 500 as const,
      seed: 1,
      chunkSamples: 50,
    };
    expect(validateEpisodeSolveRequest(solveReq)).toBe(solveReq);

    const chunk = {
      episodeEpoch: 5,
      trackIndex: 0,
      trackId: 'base',
      startSampleIndex: 0,
      chunkSampleCount: 10,
      solvedSampleCount: 10,
      totalSampleCount: 100,
      progress: 0.1,
      framesBuffer: new ArrayBuffer(10 * FRAME_PAIR_BYTE_LENGTH),
      telemetryBuffer: new ArrayBuffer(10 * TELEMETRY_SAMPLE_V6_BYTE_LENGTH),
    };
    expect(validateEpisodeProgressChunk(chunk)).toBe(chunk);

    const complete = {
      episodeEpoch: 5,
      status: 'ready' as const,
      bundleBuffer: new ArrayBuffer(EPISODE_BUNDLE_HEADER_BYTES + 64 * F64_BYTES),
      solveDurationMs: 18.4,
    };
    expect(validateEpisodeSolveComplete(complete)).toBe(complete);

    const cancel = { episodeEpoch: 5 };
    expect(validateEpisodeCancelRequest(cancel)).toBe(cancel);

    expect(() => validateEpisodeProgressChunk({
      ...chunk,
      framesBuffer: new ArrayBuffer(10 * FRAME_PAIR_BYTE_LENGTH - 8),
    })).toThrowError(expect.objectContaining({ code: 'E_BUFFER_DETACHED' }));

    expect(() => validateEpisodeSolveRequest({
      ...solveReq,
      tracks: [],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));
  });
});
