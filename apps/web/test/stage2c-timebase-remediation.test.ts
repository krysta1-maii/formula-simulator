import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asAlignedViewTimeSec,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  encodeTelemetrySampleFlags,
  type AlignedViewTimeSec,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type SimTimeSec,
} from '@fs01/protocol';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { PlaybackMachine } from '../src/domain/machines/playback-machine';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import type { KeypointFlagSnapshot } from '../src/domain/ports/viewport';
import {
  BUILTIN_VEHICLE_PRESETS,
  reconcileDepartureKeypoints,
  type OscilloscopeStackController,
  type PlaybackController,
} from '../src/domain/workstation';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;

const WEB_TIMEBASE_TYPE_CHECKS: readonly [
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], SimTimeSec>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['timeSec'], AlignedViewTimeSec>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackController['seekAndPause']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackController['seekAndPause']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackController['seekTime']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackController['seekTime']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackController['isFlagAligned']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackController['isFlagAligned']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<PlaybackMachine['seekAndPause']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<PlaybackMachine['seekAndPause']>[0]>>,
  AssertTrue<IsAssignable<KeypointFlagSnapshot['simTimeSec'], Parameters<OscilloscopeStackController['jumpToFlag']>[0]>>,
  AssertFalse<IsAssignable<KeypointFlagSnapshot['timeSec'], Parameters<OscilloscopeStackController['jumpToFlag']>[0]>>,
] = [true, true, true, false, true, false, true, false, true, false, true, false];

const O = TELEMETRY_SAMPLE_V6_OFFSETS;
const STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;

function buildTrackBundle(
  request: EpisodeSolveRequest,
  trackTriggerByIndex: readonly number[],
  departureSampleByIndex?: readonly (number | null)[],
): EpisodeBundleV2 {
  const sampleHz = 100;
  const sampleCount = 301;
  const durationS = 3.0;
  const defaultInput = createDefaultPhysicsInputV1();
  const trackSpecs = request.tracks.length > 0
    ? request.tracks
    : [{ id: 'primary', label: 'Primary', vehicle: defaultInput.vehicle, setup: defaultInput.setup }];

  const tracks = trackSpecs.map((spec, trackIdx) => {
    const triggerIdx = trackTriggerByIndex[trackIdx] ?? 100;
    const departureIdx = departureSampleByIndex?.[trackIdx] ?? null;
    const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    const telemetryF64 = new Float64Array(sampleCount * STRIDE);
    for (let i = 0; i < sampleCount; i += 1) {
      const fBase = i * FRAME_PAIR_WORD_COUNT;
      framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
      framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = i / sampleHz;
      framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
      const tBase = i * STRIDE;
      telemetryF64[tBase + O.sample_seq] = i + 1;
      telemetryF64[tBase + O.t] = i / sampleHz;
      telemetryF64[tBase + O.flags] = encodeTelemetrySampleFlags({
        bottomed: false,
        lifted: false,
        excitationActive: i >= triggerIdx,
        lockWheel: departureIdx !== null && i === departureIdx ? 'FL' : null,
        departureKind: departureIdx !== null && i === departureIdx ? 'wheel_lockup' : 'none',
      });
      telemetryF64[tBase + O.rh_f_mm] = i === 180 ? 4 : 28;
      telemetryF64[tBase + O.rh_r_mm] = 32;
      telemetryF64[tBase + O.speed_kph] = 180;
      for (let c = 0; c < 4; c += 1) {
        telemetryF64[tBase + O.loads + c] = 1600 + (i === 180 ? 1200 : 0);
        telemetryF64[tBase + O.rem_gap_mm + c] = 20;
        telemetryF64[tBase + O.tire_fmax + c] = 2200;
        telemetryF64[tBase + O.tire_usage + c] = 0.35;
      }
    }
    const trackInput = {
      vehicle: spec.vehicle,
      setup: spec.setup,
      boundary: request.boundary,
      excitation: request.excitation,
    };
    return {
      id: spec.id,
      label: spec.label,
      sampleCount,
      totalDurationS: durationS,
      activeExcitationDurationS: 2.0,
      settlingTimeS: 0.4,
      terminationKind: departureIdx !== null ? ('departed_cutoff' as const) : ('settled' as const),
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      geometrySnapshot: compileTrackGeometrySnapshot(trackInput, { includeInputSnapshot: true }),
      staticFeatures: null,
      summary: null,
      framesF64,
      telemetryF64,
    };
  });

  return {
    version: 2,
    episodeEpoch: request.episodeEpoch,
    mode: 'dynamic',
    sourceKind: 'live-experiment',
    sampleHz,
    stepHz: 500,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks,
  };
}

function createFakeHost(
  triggerByTrack: readonly number[],
  departureByTrack?: readonly (number | null)[],
): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
    solve: async (req) => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: buildTrackBundle(req, triggerByTrack, departureByTrack),
    }),
    cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
    decodeReplay: async () => {
      throw new Error('not used');
    },
    exportReplay: async () => {
      throw new Error('not used');
    },
    dispose: async () => {},
  };
}

describe('Stage 2C Web branded timebases, G-P1-01, G-P1-05 & G-P1-08', () => {
  const stores: Array<ReturnType<typeof createWorkstationStore>> = [];

  afterEach(async () => {
    while (stores.length > 0) {
      await stores.pop()!.dispose();
    }
  });

  it('enforces compile-time SimTimeSec vs AlignedViewTimeSec contracts across web ports and machines', () => {
    expect(WEB_TIMEBASE_TYPE_CHECKS).toHaveLength(12);
    const flags = reconcileDepartureKeypoints(
      [],
      {
        kind: 'wheel_lockup',
        triggerTimeS: 1.8,
        triggerDistanceM: 42.5,
        wheel: 'FL',
        reason: 'FL 制动抱死',
        detail: 't=1.80s',
      },
      301,
      100,
      {
        alignToExcitationTrigger: true,
        excitationStartTimeS: 1.0,
        isFlagAligned: (simTime) => Math.abs(simTime - 1.8) < 0.005,
      },
    );
    expect(flags).toHaveLength(1);
    expect(flags[0]!.simTimeSec).toBeCloseTo(1.8, 9);
    expect(flags[0]!.timeSec).toBeCloseTo(0.8, 9);
    expect(flags[0]!.active).toBe(true);
  });

  it('G-P1-01: aligns keypoint flag highlights and seeks by simTimeSec under t=0 trigger alignment', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createFakeHost([100], [180]),
      autoStart: false,
    });
    stores.push(store);

    await store.bootWorker();
    const res = store.physics.commitInput(createDefaultPhysicsInputV1());
    await res.solvePromise;

    store.oscilloscopeStack.setAlignToTrigger(true);
    const depFlag = store.oscilloscopeStack.keypoints().find((f) => f.kind === 'departure')!;
    expect(depFlag).toBeDefined();
    expect(depFlag.simTimeSec).toBeCloseTo(1.8, 6);
    expect(depFlag.timeSec).toBeCloseTo(0.8, 6);

    store.playback.seekAndPause(asSimTimeSec(0.8));
    expect(store.playback.isFlagAligned(depFlag.simTimeSec)).toBe(false);
    const atAlignedOffset = store.oscilloscopeStack.keypoints().find((f) => f.kind === 'departure')!;
    expect(atAlignedOffset.active).toBe(false);

    store.playback.seekAndPause(depFlag.simTimeSec);
    expect(store.playback.cursorTimeS()).toBeCloseTo(1.8, 6);
    expect(store.playback.isFlagAligned(depFlag.simTimeSec)).toBe(true);
    const atSimTime = store.oscilloscopeStack.keypoints().find((f) => f.kind === 'departure')!;
    expect(atSimTime.active).toBe(true);
  });

  it('G-P1-05: switching focus track under t=0 trigger alignment keeps view time steady and advances cursor to target simTimeSec', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createFakeHost([100, 200]),
      autoStart: false,
    });
    stores.push(store);

    await store.bootWorker();
    const p0 = BUILTIN_VEHICLE_PRESETS[0]!.id;
    const p1 = BUILTIN_VEHICLE_PRESETS[1]!.id;
    store.oscilloscopeStack.setComparePresetIds([p0, p1]);
    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(2);
    });

    store.oscilloscopeStack.setAlignToTrigger(true);
    store.playback.setFocusTrack(p0);
    store.playback.seekAndPause(asSimTimeSec(1.5));
    expect(store.playback.cursorTimeS()).toBeCloseTo(1.5, 6);

    store.playback.setFocusTrack(p1);
    expect(store.playback.focusTrackId()).toBe(p1);
    expect(store.playback.cursorTimeS()).toBeCloseTo(2.5, 6);
    const readout = store.oscilloscopeStack.multiTrackReadout();
    expect(readout).not.toBeNull();
    expect(readout!.timeSec).toBeCloseTo(0.5, 6);
    expect(readout!.simTimeSec).toBeCloseTo(2.5, 6);
  });

  it('G-P1-08: exiting compare mode automatically resets deltaMode.enabled to false when no baselineA is pinned', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: createFakeHost([100, 100]),
      autoStart: false,
    });
    stores.push(store);

    await store.bootWorker();
    const p0 = BUILTIN_VEHICLE_PRESETS[0]!.id;
    const p1 = BUILTIN_VEHICLE_PRESETS[1]!.id;
    store.oscilloscopeStack.setComparePresetIds([p0, p1]);
    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(2);
    });

    store.oscilloscopeStack.setDeltaMode(true);
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(true);

    store.oscilloscopeStack.clearPresetCompare();
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(false);

    await vi.waitFor(() => {
      expect(store.physics.tracks().length).toBe(1);
    });
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(false);

    store.oscilloscopeStack.pinBaselineA('Pinned A');
    store.oscilloscopeStack.setDeltaMode(true);
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(true);

    store.oscilloscopeStack.clearBaselineA();
    expect(store.oscilloscopeStack.deltaMode().enabled).toBe(false);
  });

  it('G-P1-01 UI contract: RightOscilloscopeColumn and TopInstrumentBar seek and highlight by flag.simTimeSec', async () => {
    const { readFileSync } = await import('node:fs');
    const rightSrc = readFileSync(
      new URL('../src/ui/components/RightOscilloscopeColumn.tsx', import.meta.url),
      'utf8',
    );
    const topSrc = readFileSync(
      new URL('../src/ui/components/TopInstrumentBar.tsx', import.meta.url),
      'utf8',
    );
    expect(rightSrc).toContain('playback.isFlagAligned(flag.simTimeSec)');
    expect(rightSrc).toContain('playback.seekAndPause(flag.simTimeSec)');
    expect(rightSrc).not.toContain('playback.isFlagAligned(flag.timeSec)');
    expect(rightSrc).not.toContain('playback.seekAndPause(flag.timeSec)');
    expect(topSrc).toContain('playback.seekAndPause(flag.simTimeSec)');
    expect(topSrc).not.toContain('playback.seekAndPause(flag.timeSec)');
    const unused = asAlignedViewTimeSec(0.25);
    expect(unused).toBe(0.25);
  });
});
