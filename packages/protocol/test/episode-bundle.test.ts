import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  EPISODE_BUNDLE_SAMPLE_HZ,
  FRAME_EXTENSION_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  MACRO_CAMERA_ANCHOR_IDS,
  STANDARD_CAMERA_ANCHOR_IDS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPlaybackState,
  decodeEpisodeBundle,
  decodeReplayContainer,
  evaluateCameraAnchorAlignment,
  isCursorAtStartAligned,
  isEventFlagAligned,
  normalizeAzimuthRad,
  packSolvedTrackToReplayContainer,
  readReplayHeaderMeta,
  type CameraPoseV1,
  type EpisodeTerminationKind,
  type SolvedEpisodeSnapshot,
} from '../src';
import {
  EPISODE_BUNDLE_MAGIC_BYTES,
  encodeEpisodeBundle,
  type EpisodeBundleEncodeInput,
  type EpisodeTrackEncodeInput,
} from '../src/episode-bundle';
import { encodeReplayContainer } from '../src/replay-codec';
import {
  EPISODE_BUNDLE_ALIGNMENT_BYTES,
  EPISODE_BUNDLE_FLAG_DYNAMIC,
  EPISODE_BUNDLE_FLAG_IMPORTED_FILE,
  EPISODE_BUNDLE_HEADER_BYTES,
  EPISODE_BUNDLE_MAGIC_U32,
  EPISODE_BUNDLE_VERSION,
  EPISODE_TERMINATION_KINDS,
  assertTrackGeometrySnapshotFields,
} from '../src/episode-bundle-constants';
import { FS01_REPLAY_MAGIC_BYTES } from '../src/messages';
import { INBOARD_CARTRIDGE_TEMPLATES } from '../src/schema';
import {
  HASH_A,
  HASH_B,
  makePhysicsInput,
  makeReplayHeader,
  makeStaticFeatures,
  makeSummary,
  makeTrimResult,
} from './fixtures';

function makeTrackPayload(
  id: string,
  label: string,
  sampleCount: number,
  seedOffset: number,
  overrides: Partial<EpisodeTrackEncodeInput> = {},
): EpisodeTrackEncodeInput {
  const input = makePhysicsInput();
  input.setup.tireCompound = (['C1', 'C3', 'C5', 'Inter'] as const)[seedOffset % 4]!;
  input.setup.cgHeight = 0.28 + seedOffset * 0.02;
  input.setup.arbRateF = 400 + seedOffset * 40;
  input.boundary.slopeDeg = seedOffset * 0.5;
  input.boundary.bankDeg = seedOffset === 0 ? 0 : -seedOffset * 0.25;

  const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);

  for (let k = 0; k < sampleCount; k += 1) {
    const fBase = k * FRAME_PAIR_WORD_COUNT;
    framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = k + 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = k / EPISODE_BUNDLE_SAMPLE_HZ;
    framesF64[fBase + CORE_FRAME_OFFSETS.geometry_revision] = 1 + seedOffset;
    framesF64[fBase + CORE_FRAME_OFFSETS.setup_revision] = 2 + seedOffset;
    framesF64[fBase + CORE_FRAME_OFFSETS.solver_flags] = 0x40;
    framesF64[fBase + CORE_FRAME_OFFSETS.body_pos] = k * 0.25 + seedOffset;
    framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 4] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 8] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.wheel_quat + 12] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.normal_load] = 1800 + k * 5 + seedOffset * 10;
    if (k === sampleCount - 1) {
      framesF64[fBase + CORE_FRAME_OFFSETS.motion_ratio] = Number.NaN;
      framesF64[fBase + CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_OFFSETS.rocker_residual_mm] = Number.NaN;
    }

    const tBase = k * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    telemetryF64[tBase] = k + 1;
    telemetryF64[tBase + 1] = k / EPISODE_BUNDLE_SAMPLE_HZ;
    telemetryF64[tBase + 2] = k * 5;
    telemetryF64[tBase + 83] = 44.0 + seedOffset * 0.3 + k * 0.01;
    telemetryF64[tBase + 84] = -1.5 + k * 0.1;
    telemetryF64[tBase + 85] = 0.08 * Math.sin(k * 0.2);
    telemetryF64[tBase + 86] = 0.25 * k * 0.01;
  }

  const isSteady = sampleCount === 1;
  return {
    id,
    label,
    sampleCount,
    terminationKind: isSteady ? 'steady_point' : 'settled',
    settlingTimeS: isSteady ? null : 0.04,
    activeExcitationDurationS: isSteady ? 0 : 0.1,
    totalDurationS: isSteady ? 0 : (sampleCount - 1) / EPISODE_BUNDLE_SAMPLE_HZ,
    truncatedDistanceM: null,
    divergedAtSample: null,
    failureReason: null,
    geometrySnapshot: compileTrackGeometrySnapshot(input),
    staticFeatures: makeStaticFeatures(),
    summary: isSteady ? null : makeSummary(sampleCount),
    framesF64,
    telemetryF64,
    ...overrides,
  };
}

describe('FS02 v3 EpisodeBundle binary codec, TrackGeometrySnapshot, and FS01RPL6 replay container', () => {
  it('compiles single-source 3D hardpoints, link lengths, and inboard cartridges accurately', () => {
    const baseline = makePhysicsInput();
    const baseSnap = compileTrackGeometrySnapshot(baseline);
    expect(() => assertTrackGeometrySnapshotFields(baseSnap, 'baseSnap')).not.toThrow();
    expect(baseSnap.dims.wheelbase).toBeCloseTo(3.4, 4);
    expect(baseSnap.dims.trackFront).toBeCloseTo(1.6, 4);
    expect(baseSnap.dims.trackRear).toBeCloseTo(1.51, 4);
    expect(baseSnap.corners[0].restHubCenter[1]).toBeCloseTo(
      baseline.vehicle.wheelRadius * Math.cos(baseSnap.corners[0].staticCamberRad),
      10,
    );

    const input = makePhysicsInput();
    input.setup.rodLengthDeltaMmF = 2;
    input.setup.tieRodDeltaMmR = -1.5;
    input.setup.camberShimDegF = -0.75;
    const snap = compileTrackGeometrySnapshot(input, { includeInputSnapshot: true });
    expect(() => assertTrackGeometrySnapshotFields(snap, 'snap')).not.toThrow();

    expect(snap.dims.trackFront).toBeCloseTo(1.6, 3);
    expect(snap.corners[0].restHubCenter[1]).toBeCloseTo(
      input.vehicle.wheelRadius * Math.cos(snap.corners[0].staticCamberRad),
      10,
    );
    expect(Math.abs(snap.corners[2].staticToeRad)).toBeGreaterThan(0.01);
    expect(snap.corners[0].staticCamberRad).toBeCloseTo(
      baseSnap.corners[0].staticCamberRad + 0.75 * (Math.PI / 180),
      3,
    );
    expect(baseSnap.corners.every((c) => Object.is(c.camberShimRad, 0))).toBe(true);
    expect(snap.corners[0].camberShimRad).toBeCloseTo(0.75 * (Math.PI / 180), 12);
    expect(snap.corners[1].camberShimRad).toBeCloseTo(-0.75 * (Math.PI / 180), 12);
    expect(Object.is(snap.corners[2].camberShimRad, 0)).toBe(true);
    expect(Object.is(snap.corners[3].camberShimRad, 0)).toBe(true);
    expect(snap.corners.map((c) => c.key)).toEqual(['FL', 'FR', 'RL', 'RR']);
    expect(snap.corners[0].zSign).toBe(-1);
    expect(snap.corners[1].zSign).toBe(1);
    expect(snap.corners[0].lowerFrontInner[2]).toBeCloseTo(-snap.corners[1].lowerFrontInner[2], 12);
    expect(snap.corners[0].rodLength).toBeCloseTo(input.vehicle.frontSuspension.rodLength + 0.002, 12);
    expect(snap.corners[2].tieRodLength).toBeCloseTo(input.vehicle.rearSuspension.tieRodLen - 0.0015, 12);
    expect(snap.cartridges[0].axle).toBe('front');
    expect(snap.cartridges[0].actuationMode).toBe('pushrod');
    expect(snap.cartridges[1].axle).toBe('rear');
    expect(snap.cartridges[1].actuationMode).toBe('pullrod');
    expect(snap.inputSnapshot).toEqual(input);

    const shiftedRocker = makePhysicsInput();
    shiftedRocker.vehicle.frontSuspension.cartridge.boxY += 0.015;
    const shiftedSnap = compileTrackGeometrySnapshot(shiftedRocker);
    expect(Math.abs(shiftedSnap.corners[0].rockerBaseAngleRad)).toBeGreaterThan(1e-3);

    expect(INBOARD_CARTRIDGE_TEMPLATES.front.pullrod.damperInnerOffset).toEqual([-0.36, -0.11, -0.024]);
    expect(INBOARD_CARTRIDGE_TEMPLATES.front.pullrod.pushArm).toEqual([-0.025, 0.013, 0]);
    expect(INBOARD_CARTRIDGE_TEMPLATES.front.pullrod.damperArm).toEqual([-0.034, -0.115, 0]);
    expect(INBOARD_CARTRIDGE_TEMPLATES.rear.pushrod.damperInnerOffset).toEqual([0.28, -0.12, -0.03]);
    expect(INBOARD_CARTRIDGE_TEMPLATES.rear.pushrod.pushArm).toEqual([-0.029, 0.021, 0]);
    expect(INBOARD_CARTRIDGE_TEMPLATES.rear.pushrod.damperArm).toEqual([0.052, 0.047, 0]);

    const narrowCartridge = makePhysicsInput();
    narrowCartridge.vehicle.frontSuspension.cartridge.boxZ = 0.02;
    narrowCartridge.vehicle.frontSuspension.rodLength += 0.085;
    const narrowSnap = compileTrackGeometrySnapshot(narrowCartridge);
    expect(narrowSnap.cartridges[0].arbArmZ).toBe(0.02);
    expect(narrowSnap.cartridges[0].arbLinkZSpan).toBe(0);
    expect(() => assertTrackGeometrySnapshotFields(narrowSnap, 'narrowSnap')).not.toThrow();

    const badRod = makePhysicsInput();
    badRod.setup.rodLengthDeltaMmF = -1000;
    expect(() => compileTrackGeometrySnapshot(badRod)).toThrowError(
      expect.objectContaining({ code: 'E_INFEASIBLE' }),
    );
    const badTie = makePhysicsInput();
    badTie.setup.tieRodDeltaMmR = -1000;
    expect(() => compileTrackGeometrySnapshot(badTie)).toThrowError(
      expect.objectContaining({ code: 'E_INFEASIBLE' }),
    );
    const badRockerReach = makePhysicsInput();
    badRockerReach.vehicle.frontSuspension.rodLength = 0.1;
    expect(() => compileTrackGeometrySnapshot(badRockerReach)).toThrowError(
      expect.objectContaining({ code: 'E_INFEASIBLE' }),
    );
  });

  it('round-trips a single-track dynamic FS02 v3 episode with exact header, zero-copy views, and termination metadata', () => {
    const track = makeTrackPayload('live', 'Active Setup', 15, 0, {
      terminationKind: 'settled',
      settlingTimeS: 0.04,
      activeExcitationDurationS: 0.1,
    });
    const encodeInput: EpisodeBundleEncodeInput = {
      episodeEpoch: 42,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 1000,
      tracks: [track],
    };

    const encoded = encodeEpisodeBundle(encodeInput);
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

    for (let p = EPISODE_BUNDLE_HEADER_BYTES + metaLen; p < payloadOffset; p += 1) {
      expect(bytes[p]).toBe(0);
    }

    const decoded = decodeEpisodeBundle(encoded);
    expect(decoded.version).toBe(3);
    expect(decoded.episodeEpoch).toBe(42);
    expect(decoded.mode).toBe('dynamic');
    expect(decoded.sourceKind).toBe('live-experiment');
    expect(decoded.stepHz).toBe(1000);
    expect(decoded.sampleHz).toBe(100);
    expect(decoded.frameStride).toBe(174);
    expect(decoded.telemetryStride).toBe(87);
    expect(decoded.buffer).toBe(encoded);

    const outTrack = decoded.tracks[0]!;
    expect(outTrack.terminationKind).toBe('settled');
    expect(outTrack.settlingTimeS).toBe(0.04);
    expect(outTrack.activeExcitationDurationS).toBe(0.1);
    expect(outTrack.totalDurationS).toBe(0.14);
    expect(outTrack.geometrySnapshot).toEqual(track.geometrySnapshot);
    expect(outTrack.framesF64.buffer).toBe(encoded);
    expect(outTrack.telemetryF64.buffer).toBe(encoded);
    expect(outTrack.framesF64.byteOffset % 8).toBe(0);
    expect(outTrack.telemetryF64.byteOffset % 8).toBe(0);
    expect(outTrack.framesF64[14 * 174 + CORE_FRAME_OFFSETS.motion_ratio]).toBeNaN();
    expect(
      outTrack.framesF64[14 * 174 + CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_OFFSETS.rocker_residual_mm],
    ).toBeNaN();
  });

  it('supports all 7 endogenous termination kinds and 4-track comparison bundles', () => {
    expect(EPISODE_TERMINATION_KINDS).toEqual([
      'steady_point',
      'settled',
      'stopped_and_settled',
      'departed_cutoff',
      'unsettled_tail_cap',
      'global_time_cap',
      'diverged',
    ]);

    const dynamicKinds: EpisodeTerminationKind[] = [
      'settled',
      'stopped_and_settled',
      'departed_cutoff',
      'unsettled_tail_cap',
    ];
    const tracks = dynamicKinds.map((kind, i) =>
      makeTrackPayload(`track-${i}`, `Track ${i}`, 8, i, {
        terminationKind: kind,
        settlingTimeS: kind === 'settled' || kind === 'stopped_and_settled' ? 0.03 : null,
        truncatedDistanceM: kind === 'stopped_and_settled' ? 42.5 : null,
      }),
    );
    const encoded = encodeEpisodeBundle({
      episodeEpoch: 7,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks,
    });
    const decoded = decodeEpisodeBundle(encoded);
    expect(decoded.tracks.map((t) => t.terminationKind)).toEqual(dynamicKinds);
    expect(decoded.tracks[1]!.truncatedDistanceM).toBe(42.5);
    expect(decoded.tracks[2]!.settlingTimeS).toBeNull();

    const steady = encodeEpisodeBundle({
      episodeEpoch: 8,
      mode: 'steady_trim',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('steady', 'Steady', 1, 0)],
    });
    const decodedSteady = decodeEpisodeBundle(steady);
    expect(decodedSteady.tracks[0]!.terminationKind).toBe('steady_point');
    expect(decodedSteady.tracks[0]!.settlingTimeS).toBeNull();
  });

  it('rejects stale FS02 v1/v2 (including 84-stride v2) bundles with E_PROTOCOL_VERSION, plus non-zero padding, unaligned slices, and detached buffers', () => {
    const encoded = encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [makeTrackPayload('t', 'T', 4, 0)],
    });

    const v1Copy = encoded.slice(0);
    new DataView(v1Copy).setUint32(4, 1, true);
    expect(() => decodeEpisodeBundle(v1Copy)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    const v2Copy = encoded.slice(0);
    new DataView(v2Copy).setUint32(4, 2, true);
    expect(() => decodeEpisodeBundle(v2Copy)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    const v2Stride84Copy = encoded.slice(0);
    new DataView(v2Stride84Copy).setUint32(4, 2, true);
    new DataView(v2Stride84Copy).setUint32(16, 84, true);
    expect(() => decodeEpisodeBundle(v2Stride84Copy)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    const unalignedBacking = new ArrayBuffer(encoded.byteLength + 4);
    const unalignedView = new Uint8Array(unalignedBacking, 4, encoded.byteLength);
    unalignedView.set(new Uint8Array(encoded));
    expect(() => decodeEpisodeBundle(unalignedView)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    const channel = new MessageChannel();
    try {
      const copy = encoded.slice(0);
      channel.port1.postMessage({}, [copy]);
      expect(() => decodeEpisodeBundle(copy)).toThrowError(
        expect.objectContaining({ code: 'E_BUFFER_DETACHED' }),
      );
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('round-trips deduplicated FS01RPL6 replay containers with zero-copy embedded FS02 payload', () => {
    const track = makeTrackPayload('replay', 'Replay Track', 15, 0);
    const bundleBuffer = encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'imported-file',
      stepHz: 500,
      tracks: [track],
    });
    expect(new DataView(bundleBuffer).getUint32(28, true)).toBe(
      EPISODE_BUNDLE_FLAG_DYNAMIC | EPISODE_BUNDLE_FLAG_IMPORTED_FILE,
    );

    const header = makeReplayHeader(15);
    const replayBytes = encodeReplayContainer(header, bundleBuffer);
    expect([...new Uint8Array(replayBytes, 0, 8)]).toEqual([...FS01_REPLAY_MAGIC_BYTES]);

    const decoded = decodeReplayContainer(replayBytes);
    expect(decoded.header).toEqual(header);
    expect(decoded.bundle.version).toBe(3);
    expect(decoded.bundle.sourceKind).toBe('imported-file');
    expect(decoded.bundle.tracks).toHaveLength(1);
    expect(decoded.bundle.tracks[0]!.framesF64.buffer).toBe(replayBytes);
    expect(decoded.bundle.tracks[0]!.framesF64.byteOffset % 8).toBe(0);

    const legacyMagic = replayBytes.slice(0);
    new Uint8Array(legacyMagic, 0, 8).set(new TextEncoder().encode('FS01RPL5'));
    expect(() => decodeReplayContainer(legacyMagic)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    expect(() => encodeReplayContainer({ ...header, activeExcitationDurationS: 0.99 }, bundleBuffer))
      .toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));
    expect(() => encodeReplayContainer({ ...header, totalDurationS: 0.99 }, bundleBuffer))
      .toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));
    expect(() => encodeReplayContainer({ ...header, settlingTimeS: 0.01 }, bundleBuffer))
      .toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));

    const buildTamperedReplay = (mutatedHeader: Record<string, unknown>): ArrayBuffer => {
      const hdrBytes = new TextEncoder().encode(JSON.stringify(mutatedHeader));
      const payloadOffset = Math.ceil((16 + hdrBytes.byteLength) / 8) * 8;
      const buf = new ArrayBuffer(payloadOffset + bundleBuffer.byteLength);
      const u8 = new Uint8Array(buf);
      u8.set(FS01_REPLAY_MAGIC_BYTES, 0);
      const dv = new DataView(buf, 0, 16);
      dv.setUint32(8, hdrBytes.byteLength, true);
      dv.setUint32(12, payloadOffset, true);
      u8.set(hdrBytes, 16);
      u8.set(new Uint8Array(bundleBuffer), payloadOffset);
      return buf;
    };

    const legacyV2Header = {
      ...header,
      formatMajor: 2,
      formatMinor: 0,
      contract: 'fs01.contracts.v0.11',
    } as unknown as Record<string, unknown>;
    const legacyV2Replay = buildTamperedReplay(legacyV2Header);
    expect(() => decodeReplayContainer(legacyV2Replay)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );
    expect(() => readReplayHeaderMeta(new Uint8Array(legacyV2Replay))).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    const v2InnerBundle = bundleBuffer.slice(0);
    new DataView(v2InnerBundle).setUint32(4, 2, true);
    new DataView(v2InnerBundle).setUint32(16, 84, true);
    const hdrBytesForV2Inner = new TextEncoder().encode(JSON.stringify(header));
    const v2InnerPayloadOff = Math.ceil((16 + hdrBytesForV2Inner.byteLength) / 8) * 8;
    const v3OuterV2Inner = new ArrayBuffer(v2InnerPayloadOff + v2InnerBundle.byteLength);
    new Uint8Array(v3OuterV2Inner).set(FS01_REPLAY_MAGIC_BYTES, 0);
    new DataView(v3OuterV2Inner, 0, 16).setUint32(8, hdrBytesForV2Inner.byteLength, true);
    new DataView(v3OuterV2Inner, 0, 16).setUint32(12, v2InnerPayloadOff, true);
    new Uint8Array(v3OuterV2Inner).set(hdrBytesForV2Inner, 16);
    new Uint8Array(v3OuterV2Inner).set(new Uint8Array(v2InnerBundle), v2InnerPayloadOff);
    expect(() => decodeReplayContainer(v3OuterV2Inner)).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    const missingSummary = { ...header } as Record<string, unknown>;
    delete missingSummary.summary;
    expect(() => decodeReplayContainer(buildTamperedReplay(missingSummary))).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const legacyInputNoDriver = { ...header.input } as Record<string, unknown>;
    delete legacyInputNoDriver.driver;
    const legacyHeaderNoDriver = { ...header, input: legacyInputNoDriver } as Record<string, unknown>;
    const decodedLegacy = decodeReplayContainer(buildTamperedReplay(legacyHeaderNoDriver));
    expect(decodedLegacy.header.input.driver).toEqual(header.input.driver);

    const badInput = { ...header, input: { vehicle: {} } } as unknown as Record<string, unknown>;
    expect(() => decodeReplayContainer(buildTamperedReplay(badInput))).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const badDryMassInput = {
      ...header,
      input: {
        ...header.input,
        vehicle: { ...header.input.vehicle, dryMass: -10 },
      },
    } as unknown as Record<string, unknown>;
    expect(() => decodeReplayContainer(buildTamperedReplay(badDryMassInput))).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const mismatchedSettling = { ...header, settlingTimeS: 0.02 } as unknown as Record<string, unknown>;
    expect(() => decodeReplayContainer(buildTamperedReplay(mismatchedSettling))).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const payloadOffset = new DataView(bundleBuffer).getUint32(36, true);
    const badNaNBundle = bundleBuffer.slice(0);
    new DataView(badNaNBundle).setFloat64(payloadOffset, Number.NaN, true);
    expect(() => decodeEpisodeBundle(badNaNBundle)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    const infAllowedBundle = bundleBuffer.slice(0);
    new DataView(infAllowedBundle).setFloat64(
      payloadOffset + (CORE_FRAME_WORD_COUNT + FRAME_EXTENSION_OFFSETS.rocker_residual_mm) * 8,
      Number.POSITIVE_INFINITY,
      true,
    );
    expect(() => decodeEpisodeBundle(infAllowedBundle)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
  });

  it('enforces replay duration timebase invariant in encodeReplayContainer, decodeReplayContainer, and readReplayHeaderMeta', () => {
    const buildRawReplay = (
      sampleCount: number,
      totalDurationS: number,
      mode: 'steady_trim' | 'dynamic',
    ): { header: ReturnType<typeof makeReplayHeader>; bundleBuffer: ArrayBuffer; container: ArrayBuffer } => {
      const track = makeTrackPayload('timebase', 'Timebase Track', sampleCount, 0, {
        terminationKind: mode === 'steady_trim' ? 'steady_point' : 'settled',
        settlingTimeS: mode === 'steady_trim' ? null : 0.04,
        activeExcitationDurationS: mode === 'steady_trim' ? 0 : 0.1,
        totalDurationS,
      });
      const bundleBuffer = encodeEpisodeBundle({
        episodeEpoch: 1,
        mode,
        sourceKind: 'imported-file',
        stepHz: 500,
        tracks: [track],
      });
      const header = {
        ...makeReplayHeader(sampleCount),
        terminationKind: track.terminationKind,
        settlingTimeS: track.settlingTimeS,
        activeExcitationDurationS: track.activeExcitationDurationS,
        totalDurationS,
      };
      const hdrBytes = new TextEncoder().encode(JSON.stringify(header));
      const payloadOffset = Math.ceil((16 + hdrBytes.byteLength) / 8) * 8;
      const container = new ArrayBuffer(payloadOffset + bundleBuffer.byteLength);
      const u8 = new Uint8Array(container);
      u8.set(FS01_REPLAY_MAGIC_BYTES, 0);
      const dv = new DataView(container, 0, 16);
      dv.setUint32(8, hdrBytes.byteLength, true);
      dv.setUint32(12, payloadOffset, true);
      u8.set(hdrBytes, 16);
      u8.set(new Uint8Array(bundleBuffer), payloadOffset);
      return { header, bundleBuffer, container };
    };

    const validSteady = buildRawReplay(1, 0, 'steady_trim');
    const encodedSteady = encodeReplayContainer(validSteady.header, validSteady.bundleBuffer);
    expect(decodeReplayContainer(encodedSteady).header.totalDurationS).toBe(0);

    const withinTolerance = buildRawReplay(15, 14 / EPISODE_BUNDLE_SAMPLE_HZ + 5e-10, 'dynamic');
    const encodedWithinTol = encodeReplayContainer(withinTolerance.header, withinTolerance.bundleBuffer);
    expect(decodeReplayContainer(encodedWithinTol).header.sampleCount).toBe(15);

    const outsideTolerance = buildRawReplay(15, 14 / EPISODE_BUNDLE_SAMPLE_HZ + 2e-9, 'dynamic');
    expect(() => decodeEpisodeBundle(outsideTolerance.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => encodeReplayContainer(outsideTolerance.header, outsideTolerance.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => decodeReplayContainer(outsideTolerance.container)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => readReplayHeaderMeta(new Uint8Array(outsideTolerance.container))).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const driftedDynamic = buildRawReplay(15, 0.5, 'dynamic');
    expect(() => decodeEpisodeBundle(driftedDynamic.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => encodeReplayContainer(driftedDynamic.header, driftedDynamic.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => decodeReplayContainer(driftedDynamic.container)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const offByOneSample = buildRawReplay(15, 15 / EPISODE_BUNDLE_SAMPLE_HZ, 'dynamic');
    expect(() => decodeEpisodeBundle(offByOneSample.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => encodeReplayContainer(offByOneSample.header, offByOneSample.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => decodeReplayContainer(offByOneSample.container)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const driftedSteady = buildRawReplay(1, 0.01, 'steady_trim');
    expect(() => decodeEpisodeBundle(driftedSteady.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => encodeReplayContainer(driftedSteady.header, driftedSteady.bundleBuffer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => decodeReplayContainer(driftedSteady.container)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const buildHeaderOnlyContainer = (mutatedHeader: Record<string, unknown>): ArrayBuffer => {
      const hdrBytes = new TextEncoder().encode(JSON.stringify(mutatedHeader));
      const payloadOffset = Math.ceil((16 + hdrBytes.byteLength) / 8) * 8;
      const container = new ArrayBuffer(payloadOffset + validSteady.bundleBuffer.byteLength);
      const u8 = new Uint8Array(container);
      u8.set(FS01_REPLAY_MAGIC_BYTES, 0);
      const dv = new DataView(container, 0, 16);
      dv.setUint32(8, hdrBytes.byteLength, true);
      dv.setUint32(12, payloadOffset, true);
      u8.set(hdrBytes, 16);
      u8.set(new Uint8Array(validSteady.bundleBuffer), payloadOffset);
      return container;
    };

    const zeroSampleContainer = buildHeaderOnlyContainer({
      ...validSteady.header,
      sampleCount: 0,
      totalDurationS: 0,
    });
    expect(() => decodeReplayContainer(zeroSampleContainer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => readReplayHeaderMeta(new Uint8Array(zeroSampleContainer))).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const negativeDurationContainer = buildHeaderOnlyContainer({
      ...validSteady.header,
      sampleCount: 1,
      totalDurationS: -1e-12,
    });
    expect(() => decodeReplayContainer(negativeDurationContainer)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
  });

  it('parses per-track FS02 replay metadata and round-trips aligned multi-track compare snapshot via packSolvedTrackToReplayContainer byte-identically', () => {
    const alignedSamples = 287;
    const alignedDurationS = (alignedSamples - 1) / EPISODE_BUNDLE_SAMPLE_HZ;
    const stiffInput = makePhysicsInput();
    stiffInput.setup.damperRateF = 4200;
    const softInput = makePhysicsInput();
    softInput.setup.damperRateF = 1800;

    const stiffTrim = makeTrimResult();
    const softTrim = { ...makeTrimResult(), achievedLatG: 0.4 };

    const stiffTrack = makeTrackPayload('stiff', 'Stiff Damper', alignedSamples, 0, {
      geometrySnapshot: compileTrackGeometrySnapshot(stiffInput, { includeInputSnapshot: true }),
      activeExcitationDurationS: 1.2,
      settlingTimeS: 0.42,
      totalDurationS: alignedDurationS,
      inputHash: HASH_A,
      initialTrim: stiffTrim,
      departureReason: null,
    });
    const softTrack = makeTrackPayload('soft', 'Soft Damper', alignedSamples, 1, {
      geometrySnapshot: compileTrackGeometrySnapshot(softInput, { includeInputSnapshot: true }),
      activeExcitationDurationS: 1.2,
      settlingTimeS: 1.66,
      totalDurationS: alignedDurationS,
      inputHash: HASH_B,
      initialTrim: softTrim,
      departureReason: null,
    });

    const compareBundleBuf = encodeEpisodeBundle({
      episodeEpoch: 11,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      appVersion: '0.14.0',
      protocolVersion: 6,
      seed: 7,
      tracks: [stiffTrack, softTrack],
    });
    const decodedBundle = decodeEpisodeBundle(compareBundleBuf);
    expect(decodedBundle.appVersion).toBe('0.14.0');
    expect(decodedBundle.protocolVersion).toBe(6);
    expect(decodedBundle.seed).toBe(7);
    expect(decodedBundle.tracks[0]!.inputHash).toBe(HASH_A);
    expect(decodedBundle.tracks[0]!.initialTrim).toEqual(stiffTrim);
    expect(decodedBundle.tracks[0]!.departureReason).toBeNull();
    expect(decodedBundle.tracks[1]!.inputHash).toBe(HASH_B);
    expect(decodedBundle.tracks[1]!.geometrySnapshot.inputSnapshot).toEqual(softInput);

    const stiffHeader = {
      ...makeReplayHeader(alignedSamples),
      appVersion: '0.14.0',
      stepHz: 500 as const,
      seed: 7,
      input: stiffInput,
      inputHash: HASH_A,
      terminationKind: stiffTrack.terminationKind,
      activeExcitationDurationS: stiffTrack.activeExcitationDurationS,
      totalDurationS: alignedDurationS,
      settlingTimeS: stiffTrack.settlingTimeS,
      initialTrim: stiffTrim,
      staticFeatures: stiffTrack.staticFeatures,
      summary: stiffTrack.summary,
    };
    const softHeader = {
      ...makeReplayHeader(alignedSamples),
      appVersion: '0.14.0',
      stepHz: 500 as const,
      seed: 7,
      input: softInput,
      inputHash: HASH_B,
      terminationKind: softTrack.terminationKind,
      activeExcitationDurationS: softTrack.activeExcitationDurationS,
      totalDurationS: alignedDurationS,
      settlingTimeS: softTrack.settlingTimeS,
      initialTrim: softTrim,
      staticFeatures: softTrack.staticFeatures,
      summary: softTrack.summary,
    };

    const snapshot: SolvedEpisodeSnapshot = Object.freeze({
      episodeEpoch: 11,
      solvedInput: stiffInput,
      inputHash: HASH_A,
      stepHz: 500,
      seed: 7,
      bundle: decodedBundle,
      trackHeaders: Object.freeze({
        stiff: stiffHeader,
        soft: softHeader,
      }),
    });

    const packedSoft = packSolvedTrackToReplayContainer(snapshot, 'soft');
    expect(packedSoft).toBeInstanceOf(Uint8Array);
    expect(packedSoft.byteOffset).toBe(0);
    expect([...packedSoft.subarray(0, 8)]).toEqual([...FS01_REPLAY_MAGIC_BYTES]);

    const repackedSoft = decodeReplayContainer(packedSoft);
    expect(repackedSoft.header).toEqual(softHeader);
    expect(repackedSoft.bundle.tracks).toHaveLength(1);
    const outSoft = repackedSoft.bundle.tracks[0]!;
    expect(outSoft.id).toBe('soft');
    expect(outSoft.sampleCount).toBe(alignedSamples);
    expect(outSoft.totalDurationS).toBe(alignedDurationS);
    expect(outSoft.inputHash).toBe(HASH_B);
    expect(outSoft.geometrySnapshot.inputSnapshot).toEqual(softInput);

    const srcFramesBytes = new Uint8Array(
      softTrack.framesF64.buffer,
      softTrack.framesF64.byteOffset,
      softTrack.framesF64.byteLength,
    );
    const dstFramesBytes = new Uint8Array(
      outSoft.framesF64.buffer,
      outSoft.framesF64.byteOffset,
      outSoft.framesF64.byteLength,
    );
    expect(dstFramesBytes).toEqual(srcFramesBytes);

    const srcTelBytes = new Uint8Array(
      softTrack.telemetryF64.buffer,
      softTrack.telemetryF64.byteOffset,
      softTrack.telemetryF64.byteLength,
    );
    const dstTelBytes = new Uint8Array(
      outSoft.telemetryF64.buffer,
      outSoft.telemetryF64.byteOffset,
      outSoft.telemetryF64.byteLength,
    );
    expect(dstTelBytes).toEqual(srcTelBytes);

    const packedDefault = packSolvedTrackToReplayContainer(snapshot);
    expect(decodeReplayContainer(packedDefault).header.inputHash).toBe(HASH_A);

    expect(() => packSolvedTrackToReplayContainer(snapshot, 'soft', 'gzip')).toThrowError(
      expect.objectContaining({ code: 'E_UNSUPPORTED' }),
    );
    expect(() => packSolvedTrackToReplayContainer(snapshot, 'unknown')).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() =>
      packSolvedTrackToReplayContainer({ ...snapshot, trackHeaders: {} }, 'soft'),
    ).toThrowError(expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }));

    const divergedTrack = makeTrackPayload('diverged', 'Diverged Track', 40, 2, {
      geometrySnapshot: compileTrackGeometrySnapshot(softInput, { includeInputSnapshot: true }),
      terminationKind: 'diverged',
      settlingTimeS: null,
      activeExcitationDurationS: 0.3,
      totalDurationS: 39 / EPISODE_BUNDLE_SAMPLE_HZ,
      divergedAtSample: 39,
      failureReason: 'non-finite simulation state',
      inputHash: HASH_B,
      initialTrim: softTrim,
      departureReason: null,
    });
    const divergedBundle = decodeEpisodeBundle(
      encodeEpisodeBundle({
        episodeEpoch: 12,
        mode: 'dynamic',
        sourceKind: 'live-experiment',
        stepHz: 500,
        appVersion: '0.14.0',
        protocolVersion: 6,
        seed: 7,
        tracks: [divergedTrack],
      }),
    );
    const divergedHeader = {
      ...makeReplayHeader(40),
      appVersion: '0.14.0',
      stepHz: 500 as const,
      seed: 7,
      input: softInput,
      inputHash: HASH_B,
      terminationKind: 'diverged' as const,
      activeExcitationDurationS: 0.3,
      totalDurationS: 39 / EPISODE_BUNDLE_SAMPLE_HZ,
      settlingTimeS: null,
      initialTrim: softTrim,
      staticFeatures: divergedTrack.staticFeatures,
      summary: divergedTrack.summary,
    };
    const divergedSnapshot: SolvedEpisodeSnapshot = {
      episodeEpoch: 12,
      solvedInput: softInput,
      inputHash: HASH_B,
      stepHz: 500,
      seed: 7,
      bundle: divergedBundle,
      trackHeaders: { diverged: divergedHeader },
    };
    const packedDiverged = packSolvedTrackToReplayContainer(divergedSnapshot, 'diverged');
    const decodedDiverged = decodeReplayContainer(packedDiverged);
    expect(decodedDiverged.bundle.tracks[0]!.terminationKind).toBe('diverged');
    expect(decodedDiverged.bundle.tracks[0]!.sampleCount).toBe(40);
    expect(decodedDiverged.bundle.tracks[0]!.failureReason).toBe('non-finite simulation state');
  });

  it('enforces PROTO-04 unconditional duration validation for failed/diverged and zero-sample tracks', () => {
    const failedDriftedTrack = makeTrackPayload('failed-drifted', 'Failed Drifted', 10, 0, {
      terminationKind: 'diverged',
      settlingTimeS: null,
      activeExcitationDurationS: 0.05,
      totalDurationS: 0.5,
      divergedAtSample: 9,
      failureReason: 'non-finite simulation state',
    });
    const failedDriftedBuf = encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [failedDriftedTrack],
    });
    expect(() => decodeEpisodeBundle(failedDriftedBuf)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    const zeroSampleOkTrack = makeTrackPayload('zero-ok', 'Zero Sample OK', 0, 0, {
      terminationKind: 'diverged',
      settlingTimeS: null,
      activeExcitationDurationS: 0,
      totalDurationS: 0,
      divergedAtSample: 0,
      failureReason: 'infeasible initial trim',
      summary: null,
    });
    const zeroSampleOkBuf = encodeEpisodeBundle({
      episodeEpoch: 2,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [zeroSampleOkTrack],
    });
    const decodedZeroOk = decodeEpisodeBundle(zeroSampleOkBuf);
    expect(decodedZeroOk.tracks[0]!.sampleCount).toBe(0);
    expect(decodedZeroOk.tracks[0]!.totalDurationS).toBe(0);

    const zeroSampleBadDurationTrack = makeTrackPayload('zero-bad', 'Zero Sample Bad', 0, 0, {
      terminationKind: 'diverged',
      settlingTimeS: null,
      activeExcitationDurationS: 0,
      totalDurationS: 0.05,
      divergedAtSample: 0,
      failureReason: 'infeasible initial trim',
      summary: null,
    });
    const zeroSampleBadBuf = encodeEpisodeBundle({
      episodeEpoch: 3,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 500,
      tracks: [zeroSampleBadDurationTrack],
    });
    expect(() => decodeEpisodeBundle(zeroSampleBadBuf)).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
  });

  it('enforces PROTO-05 pre-encode consistency assertions in packSolvedTrackToReplayContainer', () => {
    const input = makePhysicsInput();
    const track = makeTrackPayload('main', 'Main Track', 15, 0, {
      geometrySnapshot: compileTrackGeometrySnapshot(input, { includeInputSnapshot: true }),
      inputHash: HASH_A,
      initialTrim: makeTrimResult(),
    });
    const bundle = decodeEpisodeBundle(
      encodeEpisodeBundle({
        episodeEpoch: 9,
        mode: 'dynamic',
        sourceKind: 'live-experiment',
        stepHz: 500,
        appVersion: '0.14.0',
        protocolVersion: 6,
        seed: 7,
        tracks: [track],
      }),
    );
    const header = {
      ...makeReplayHeader(15),
      appVersion: '0.14.0',
      stepHz: 500 as const,
      seed: 7,
      input,
      inputHash: HASH_A,
      terminationKind: track.terminationKind,
      activeExcitationDurationS: track.activeExcitationDurationS,
      totalDurationS: track.totalDurationS,
      settlingTimeS: track.settlingTimeS,
      initialTrim: track.initialTrim ?? null,
      staticFeatures: track.staticFeatures,
      summary: track.summary,
    };
    const baseSnapshot: SolvedEpisodeSnapshot = {
      episodeEpoch: 9,
      solvedInput: input,
      inputHash: HASH_A,
      stepHz: 500,
      seed: 7,
      bundle,
      trackHeaders: { main: header },
    };

    expect(packSolvedTrackToReplayContainer(baseSnapshot, 'main')).toBeInstanceOf(Uint8Array);

    const invalidSnapshots: SolvedEpisodeSnapshot[] = [
      { ...baseSnapshot, stepHz: 1000 },
      { ...baseSnapshot, seed: 99 },
      { ...baseSnapshot, trackHeaders: { main: { ...header, stepHz: 1000 } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, sampleHz: 50 as 100 } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, seed: 8 } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, inputHash: HASH_B } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, sampleCount: 14, totalDurationS: 0.13 } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, terminationKind: 'unsettled_tail_cap' } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, activeExcitationDurationS: 0.2 } } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, totalDurationS: 0.25 } } },
      { ...baseSnapshot, bundle: { ...bundle, tracks: [{ ...bundle.tracks[0]!, totalDurationS: 0.25 }] } },
      { ...baseSnapshot, trackHeaders: { main: { ...header, settlingTimeS: 0.09 } } },
    ];
    for (const bad of invalidSnapshots) {
      expect(() => packSolvedTrackToReplayContainer(bad, 'main')).toThrowError(
        expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
      );
    }

    const { inputHash: _omittedTrackHash, ...trackWithoutHash } = bundle.tracks[0]!;
    const bundleNoTrackHash = {
      ...bundle,
      tracks: [trackWithoutHash],
    };
    const snapshotHashMismatch: SolvedEpisodeSnapshot = {
      ...baseSnapshot,
      bundle: bundleNoTrackHash,
      inputHash: HASH_B,
    };
    expect(() => packSolvedTrackToReplayContainer(snapshotHashMismatch, 'main')).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
  });

  it('enforces PROTO-07 inputSnapshot.driver validation inside assertTrackGeometrySnapshotFields', () => {
    const input = makePhysicsInput();
    const validSnap = compileTrackGeometrySnapshot(input, { includeInputSnapshot: true });
    expect(() => assertTrackGeometrySnapshotFields(validSnap, 'geom')).not.toThrow();

    const { driver: _omitted, ...inputNoDriver } = input;
    const snapNoDriver = { ...validSnap, inputSnapshot: inputNoDriver };
    expect(() => assertTrackGeometrySnapshotFields(snapNoDriver, 'geom')).not.toThrow();

    const validParams = input.driver!.params;
    const badDrivers: unknown[] = [
      null,
      'f1_benchmark',
      {},
      { mode: 'f1_benchmark' },
      { params: validParams },
      { mode: 'autopilot', params: validParams },
      { mode: 'custom', params: null },
      { mode: 'custom', params: { ...validParams, previewTimeS: 0.01 } },
      { mode: 'custom', params: { ...validParams, previewTimeS: 2.0 } },
      { mode: 'custom', params: { ...validParams, yawDampingRatio: Number.NaN } },
      { mode: 'custom', params: { ...validParams, actuatorLagS: 0.001 } },
      { mode: 'custom', params: { ...validParams, maxSteerRateDegS: 2000 } },
      { mode: 'custom', params: { ...validParams, speedTimeConstantS: 5.0 } },
      { mode: 'custom', params: { ...validParams, extra: 1 } },
      { mode: 'custom', params: validParams, extra: true },
      Object.assign(Object.create(null), { mode: 'custom', params: validParams, ['__proto__']: {} }),
    ];
    for (const badDriver of badDrivers) {
      const tampered = {
        ...validSnap,
        inputSnapshot: { ...input, driver: badDriver },
      };
      expect(() => assertTrackGeometrySnapshotFields(tampered, 'geom')).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
    }
  });
});

describe('14-anchor full-sphere camera 3-state alignment and playback helpers', () => {
  it('defines 6 standard views (including bottom) and 8 macro anchors and evaluates 3-state alignment strictly', () => {
    expect(STANDARD_CAMERA_ANCHOR_IDS).toEqual([
      'threeQuarter',
      'front',
      'rear',
      'side',
      'top',
      'bottom',
    ]);
    expect(MACRO_CAMERA_ANCHOR_IDS).toHaveLength(8);
    expect(CAMERA_ANCHOR_IDS).toHaveLength(14);
    expect(CAMERA_ANCHOR_SPECS.bottom.phi).toBeGreaterThan(Math.PI / 2);
    expect(CAMERA_ANCHOR_SPECS.macroFrontUnderfloor.phi).toBeGreaterThan(Math.PI / 2);
    expect(CAMERA_ANCHOR_SPECS.macroUnderfloorDiffuser.phi).toBeGreaterThan(Math.PI / 2);

    const anchor3Q = CAMERA_ANCHOR_SPECS.threeQuarter;
    const pose3Q: CameraPoseV1 = {
      theta: anchor3Q.theta,
      phi: anchor3Q.phi,
      zoom: anchor3Q.zoom,
      target: [anchor3Q.target[0], anchor3Q.target[1], anchor3Q.target[2]],
      projection: anchor3Q.projection,
    };

    const alignedSnap = createDefaultCameraPoseSnapshot();
    expect(evaluateCameraAnchorAlignment(alignedSnap, pose3Q)).toBe('aligned');

    const transitioningSnap = {
      ...alignedSnap,
      transitioning: true,
      current: { ...alignedSnap.current, theta: 1.2 },
    };
    expect(evaluateCameraAnchorAlignment(transitioningSnap, pose3Q)).toBe('transitioning');

    const draggingSnap = { ...alignedSnap, dragging: true };
    expect(evaluateCameraAnchorAlignment(draggingSnap, pose3Q)).toBe('idle');

    const wrongProjSnap = {
      ...alignedSnap,
      current: { ...alignedSnap.current, projection: 'orthographic' as const },
      goal: { ...alignedSnap.goal, projection: 'orthographic' as const },
    };
    expect(evaluateCameraAnchorAlignment(wrongProjSnap, pose3Q)).toBe('idle');

    expect(normalizeAzimuthRad(Math.PI * 3)).toBeCloseTo(Math.PI, 12);
    expect(normalizeAzimuthRad(-Math.PI)).toBeCloseTo(Math.PI, 12);
    expect(normalizeAzimuthRad(0)).toBe(0);
  });

  it('evaluates playback start and event-flag alignment rules cleanly', () => {
    const state = {
      ...createDefaultPlaybackState(),
      durationS: 3.5,
      activeExcitationDurationS: 2.0,
      cursorTimeS: 0,
      mode: 'paused' as const,
      suspended: false,
    };
    expect(isCursorAtStartAligned(state)).toBe(true);
    expect(isEventFlagAligned({ ...state, cursorTimeS: 1.252 }, asSimTimeSec(1.25))).toBe(true);
    expect(isEventFlagAligned({ ...state, cursorTimeS: 1.26 }, asSimTimeSec(1.25))).toBe(false);
    expect(isEventFlagAligned({ ...state, cursorTimeS: 1.25, mode: 'playing' }, asSimTimeSec(1.25))).toBe(false);
    expect(isEventFlagAligned({ ...state, cursorTimeS: 1.25, suspended: true }, asSimTimeSec(1.25))).toBe(false);
    expect(isCursorAtStartAligned({ ...state, suspended: true })).toBe(false);
  });
});
