import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  F1_2026_DEFAULT_MECHANISM,
  FRAME_PAIR_WORD_COUNT,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
} from '@fs01/protocol';
import { createLinearPiecewiseCurve } from '../../../packages/protocol/src/excitation';
import {
  EPISODE_BYTES_PER_SAMPLE,
  EPISODE_CACHE_MAX_BYTES,
  EPISODE_CACHE_MAX_TRACKS,
  ExactEpisodeCache,
  PRODUCT_ENVELOPE_B,
  buildFeasibilityRanges,
  clampToProductEnvelope,
  computeEpisodeBundleByteWeight,
  createCameraMachine,
  createPhysicsMachine,
  createPlaybackMachine,
  createSceneOverlaysStore,
  type CameraExecutorPort,
  type OverlayStorageLike,
} from '../src/domain/machines';
import type { EpisodeSolverHost, EpisodeSolveHostResult } from '../src/domain/ports/episode-solver';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
} from '../src/domain/workstation/preset-library';

interface RawWasmFeasibilityExports {
  evaluate_feasibility_and_slices(requestJson: string): string;
  compute_input_hash(inputJson: string): string;
  __wbg_set_wasm(val: unknown): void;
}

async function loadRealWasmFeasibility(): Promise<RawWasmFeasibilityExports> {
  const wasmUrl = new URL('../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url);
  const wasmBytes = Uint8Array.from(readFileSync(wasmUrl));
  const bg = (await import(
    '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.js'
  )) as unknown as RawWasmFeasibilityExports & Record<string, unknown>;
  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    './fs01_wasm_bg.js': bg as unknown as WebAssembly.ModuleImports,
  });
  bg.__wbg_set_wasm(instance.exports);
  const start = (instance.exports as { __wbindgen_start?: () => void }).__wbindgen_start;
  if (typeof start === 'function') start();
  return bg;
}

const realWasmPromise = loadRealWasmFeasibility();

function makeSyntheticBundle(params: {
  episodeEpoch: number;
  sampleCount: number;
  trackCount?: number;
  mode?: 'steady_trim' | 'dynamic';
  input?: PhysicsInputV1;
}): EpisodeBundleV2 {
  const trackCount = params.trackCount ?? 1;
  const sampleCount = params.sampleCount;
  const mode = params.mode ?? (sampleCount > 1 ? 'dynamic' : 'steady_trim');
  const durationS = sampleCount > 1 ? (sampleCount - 1) / 100 : 0;
  const input = params.input ?? createDefaultPhysicsInputV1();
  const geometrySnapshot = compileTrackGeometrySnapshot(input, { includeInputSnapshot: true });
  const tracks = Array.from({ length: trackCount }, (_, idx) => ({
    id: idx === 0 ? 'primary' : `track-${idx}`,
    label: `Track ${idx}`,
    sampleCount,
    terminationKind: sampleCount > 1 ? ('settled' as const) : ('steady_point' as const),
    settlingTimeS: sampleCount > 1 ? 0.35 : null,
    activeExcitationDurationS: sampleCount > 1 ? Math.max(0, durationS - 0.35) : 0,
    totalDurationS: durationS,
    truncatedDistanceM: null,
    divergedAtSample: null,
    failureReason: null,
    geometrySnapshot,
    staticFeatures: null,
    summary: null,
    framesF64: new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT),
    telemetryF64: new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT),
  }));
  return {
    version: 2,
    episodeEpoch: params.episodeEpoch,
    mode,
    sourceKind: 'live-experiment',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks,
  };
}

class MemoryStorage implements OverlayStorageLike {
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

describe('PhysicsMachine: L1/L2/L3 3-layer pruning & real WASM multi-coupled feasibility', () => {
  it('hard-rejects L1 malformed inputs without mutating state', () => {
    const machine = createPhysicsMachine();
    const before = machine.input();

    const nanInput = createDefaultPhysicsInputV1();
    nanInput.setup.torsionRateF = Number.NaN;
    expect(() => machine.commitInput(nanInput)).toThrowError(ProtocolException);
    expect(machine.input()).toEqual(before);

    const negMass = createDefaultPhysicsInputV1();
    negMass.vehicle.dryMass = -10;
    expect(() => machine.commitInput(negMass)).toThrowError(ProtocolException);
    expect(machine.input()).toEqual(before);

    const negSpeed = createDefaultPhysicsInputV1();
    negSpeed.boundary.speedKph = -5;
    expect(() => machine.commitInput(negSpeed)).toThrowError(ProtocolException);

    const badCurveInput = createDefaultPhysicsInputV1();
    badCurveInput.excitation = {
      domain: 'time_t',
      span: 4,
      road: {
        dispatchMode: 'all',
        corners: [
          {
            keyframes: [
              { x: 2, y: 0 },
              { x: 1, y: 10 },
            ],
            segments: [{ kind: 'linear' }],
          },
          null,
          null,
          null,
        ],
      },
      grip: null,
      aero: null,
      driver: null,
    };
    expect(() => machine.commitInput(badCurveInput)).toThrowError(ProtocolException);

    const badSpan = createDefaultPhysicsInputV1();
    badSpan.excitation = {
      domain: 'time_t',
      span: 0,
      road: null,
      grip: null,
      aero: null,
      driver: null,
    };
    expect(() => machine.commitInput(badSpan)).toThrowError(ProtocolException);

    const protoPolluted = JSON.parse(
      `{"vehicle":${JSON.stringify(before.vehicle)},"setup":${JSON.stringify(before.setup)},"boundary":${JSON.stringify(before.boundary)},"excitation":null,"__proto__":{"polluted":true}}`,
    ) as PhysicsInputV1;
    expect(() => machine.commitInput(protoPolluted)).toThrowError(ProtocolException);
    expect(machine.input()).toEqual(before);
  });

  it('clamps finite out-of-envelope values to L2 PRODUCT_ENVELOPE_B and locks Phase 1 suspension geometry', () => {
    const raw = createDefaultPhysicsInputV1();
    raw.vehicle.dryMass = 1500;
    raw.vehicle.frontSuspension.rodLength = 0.25;
    raw.setup.fuelMass = 250;
    raw.setup.brakeBias = 90;
    raw.setup.torsionRateF = 9999;
    raw.setup.rodLengthDeltaMmF = 40;
    raw.boundary.speedKph = 500;
    raw.boundary.slopeDeg = -25;
    raw.boundary.targetLatG = 9.0;
    raw.boundary.surfaceGrip = 3.5;
    raw.excitation = {
      domain: 'time_t',
      span: 120,
      road: null,
      grip: null,
      aero: null,
      driver: {
        steerDeg: createLinearPiecewiseCurve(0, 0, 120, 45),
        throttle: null,
        brake: null,
      },
    };

    const clamped = clampToProductEnvelope(raw);
    expect(clamped.vehicle.dryMass).toBe(PRODUCT_ENVELOPE_B.vehicle.dryMass[1]);
    expect(clamped.vehicle.frontSuspension.rodLength).toBe(
      F1_2026_DEFAULT_MECHANISM.front.rodLength,
    );
    expect(clamped.setup.fuelMass).toBe(PRODUCT_ENVELOPE_B.setup.fuelMass[1]);
    expect(clamped.setup.brakeBias).toBe(PRODUCT_ENVELOPE_B.setup.brakeBias[1]);
    expect(clamped.setup.torsionRateF).toBe(PRODUCT_ENVELOPE_B.setup.torsionRateF[1]);
    expect(clamped.setup.rodLengthDeltaMmF).toBe(PRODUCT_ENVELOPE_B.setup.rodLengthDeltaMmF[1]);
    expect(PRODUCT_ENVELOPE_B.boundary.surfaceGrip).toEqual([0.2, 2.2]);
    expect(PRODUCT_ENVELOPE_B.boundary.targetLatG).toEqual([-5.5, 5.5]);
    expect(clamped.boundary.speedKph).toBe(PRODUCT_ENVELOPE_B.boundary.speedKph[1]);
    expect(clamped.boundary.slopeDeg).toBe(PRODUCT_ENVELOPE_B.boundary.slopeDeg[0]);
    expect(clamped.boundary.targetLatG).toBe(5.5);
    expect(clamped.boundary.surfaceGrip).toBe(2.2);

    const lowBoundaryRaw = createDefaultPhysicsInputV1();
    lowBoundaryRaw.boundary.speedKph = 200;
    lowBoundaryRaw.boundary.targetLatG = -9.0;
    lowBoundaryRaw.boundary.surfaceGrip = 0.05;
    const lowBoundaryClamped = clampToProductEnvelope(lowBoundaryRaw);
    expect(lowBoundaryClamped.boundary.targetLatG).toBe(-5.5);
    expect(lowBoundaryClamped.boundary.surfaceGrip).toBe(0.2);
    expect(clamped.excitation?.span).toBe(PRODUCT_ENVELOPE_B.excitation.maxTimeSpanS);
    expect(clamped.excitation?.driver?.steerDeg?.keyframes[1]?.x).toBe(60);
    expect(clamped.excitation?.driver?.steerDeg?.keyframes[1]?.y).toBe(
      PRODUCT_ENVELOPE_B.excitation.steerDeg[1],
    );

    const staticRaw = createDefaultPhysicsInputV1();
    staticRaw.boundary.speedKph = 0;
    staticRaw.boundary.targetLatG = 2.5;
    staticRaw.boundary.speedHold = true;
    const staticClamped = clampToProductEnvelope(staticRaw);
    expect(staticClamped.boundary.speedKph).toBe(0);
    expect(staticClamped.boundary.targetLatG).toBe(0);
    expect(staticClamped.boundary.speedHold).toBe(false);

    const ranges = buildFeasibilityRanges();
    expect(ranges.some((r) => r.path === 'setup.torsionRateF')).toBe(true);
    expect(ranges.some((r) => r.path === 'boundary.speedKph')).toBe(true);
    expect(ranges.some((r) => r.path === 'vehicle.dryMass')).toBe(true);
  });

  it('evaluates real WASM L3 feasibility on all builtin presets and deep-water multi-coupled cornering', async () => {
    const wasm = await realWasmPromise;
    const evalSync = (req: FeasibilityEvalRequest): FeasibilityReportV1 =>
      JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify(req))) as FeasibilityReportV1;

    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticBundle({ episodeEpoch: req.episodeEpoch, sampleCount: 1 }),
    }));
    const suspendedEvents: boolean[] = [];

    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: solveSpy,
      cancel: vi.fn(async (episodeEpoch: number) => ({ episodeEpoch, cancelled: true })),
      decodeReplay: vi.fn(),
    };

    const machine = createPhysicsMachine({
      evaluateFeasibility: evalSync,
      computeInputHash: (u) => wasm.compute_input_hash(JSON.stringify(u)),
      episodeHost: host,
      parameterRanges: buildFeasibilityRanges({
        paths: [
          'boundary.surfaceGrip',
          'boundary.targetLatG',
          'setup.aeroLevel',
          'setup.brakeBias',
          'setup.torsionRateF',
        ],
      }),
      setupPresets: BUILTIN_VEHICLE_PRESETS,
      excitationPresets: BUILTIN_EXCITATION_PRESETS,
      onSuspendedChange: (s) => suspendedEvents.push(s),
    });

    for (const preset of BUILTIN_VEHICLE_PRESETS) {
      const res = machine.applyPreset({ vehicle: preset.vehicle, setup: preset.setup });
      expect(res.feasible, preset.id).toBe(true);
      expect(res.report.violations, preset.id).toEqual([]);
      expect(machine.alignedSetupPresetId()).toBe(preset.id);
    }

    for (const excPreset of BUILTIN_EXCITATION_PRESETS) {
      const res = machine.applyPreset({
        boundary: excPreset.boundary,
        excitation: excPreset.excitation,
      });
      expect(res.feasible, excPreset.id).toBe(true);
      expect(machine.alignedExcitationPresetId()).toBe(excPreset.id);
    }

    const callsBeforeInfeasible = solveSpy.mock.calls.length;
    const deep = createDefaultPhysicsInputV1();
    deep.boundary.speedKph = 120;
    deep.boundary.targetLatG = 4.2;
    deep.boundary.surfaceGrip = 0.5;
    deep.setup.aeroLevel = 10;

    const badRes = machine.commitInput(deep);
    expect(badRes.feasible).toBe(false);
    expect(badRes.suspended).toBe(true);
    expect(badRes.solvePromise).toBeNull();
    expect(machine.suspended()).toBe(true);
    expect(machine.status()).toBe('infeasible');
    expect(solveSpy.mock.calls.length).toBe(callsBeforeInfeasible);
    expect(suspendedEvents[suspendedEvents.length - 1]).toBe(true);
    expect(badRes.report.violations.some((v) => v.id === 'trim.corner_grip_envelope')).toBe(true);

    const gripSlice = machine.getSliceForPath('boundary.surfaceGrip');
    expect(gripSlice).not.toBeNull();
    expect(gripSlice!.intervals).toEqual([]);
    expect(gripSlice!.bestApproachValue).toBeGreaterThan(1.25);
    expect(gripSlice!.minViolationMargin).toBeGreaterThan(0);

    const aeroSlice = machine.getSliceForPath('setup.aeroLevel');
    expect(aeroSlice).not.toBeNull();
    expect(aeroSlice!.intervals).toEqual([]);
    expect(aeroSlice!.bestApproachValue).toBeGreaterThan(85);

    const brakeSlice = machine.getSliceForPath('setup.brakeBias');
    expect(brakeSlice).not.toBeNull();
    expect(brakeSlice!.intervals).toEqual([[48, 68]]);

    const latGSlice = machine.getSliceForPath('boundary.targetLatG');
    expect(latGSlice).not.toBeNull();
    expect(latGSlice!.intervals.length).toBeGreaterThan(0);
    const [latLo, latHi] = latGSlice!.intervals[0]!;
    expect(latLo).toBeLessThan(0);
    expect(latHi).toBeGreaterThan(0);

    const badCornerGripMargin = badRes.report.violations.find(
      (v) => v.id === 'trim.corner_grip_envelope',
    )!.margin;
    const gripApproach = machine.patchBoundary({
      surfaceGrip: gripSlice!.bestApproachValue,
    });
    const approachCornerGripMargin =
      gripApproach.report.violations.find((v) => v.id === 'trim.corner_grip_envelope')?.margin ?? 0;
    expect(approachCornerGripMargin).toBeLessThan(badCornerGripMargin);
    expect(
      gripApproach.report.violations.some(
        (v) => v.id === 'vehicle.frontSuspension.friction_spragging',
      ),
    ).toBe(true);
    expect(gripApproach.feasible).toBe(false);
    expect(gripApproach.suspended).toBe(true);

    const recovery = machine.patchBoundary({
      surfaceGrip: deep.boundary.surfaceGrip,
      targetLatG: (latLo + latHi) * 0.5,
    });
    expect(recovery.feasible).toBe(true);
    expect(recovery.report.violations).toEqual([]);
    expect(recovery.suspended).toBe(false);
    expect(machine.suspended()).toBe(false);
    expect(suspendedEvents[suspendedEvents.length - 1]).toBe(false);
    await recovery.solvePromise;
    machine.dispose();
  }, 25_000);

  it('clears alignedSetupPresetId and alignedExcitationPresetId immediately upon editing any single field', () => {
    const machine = createPhysicsMachine({
      setupPresets: BUILTIN_VEHICLE_PRESETS,
      excitationPresets: BUILTIN_EXCITATION_PRESETS,
    });
    expect(machine.alignedSetupPresetId()).toBe('builtin-standard-2026');
    expect(machine.alignedExcitationPresetId()).toBeNull();

    machine.patchSetup({ brakeBias: 56.5 });
    expect(machine.alignedSetupPresetId()).toBeNull();

    const stiff = BUILTIN_VEHICLE_PRESETS[1]!;
    machine.applyPreset({ vehicle: stiff.vehicle, setup: stiff.setup });
    expect(machine.alignedSetupPresetId()).toBe(stiff.id);
    machine.patchVehicle({ dryMass: 799 });
    expect(machine.alignedSetupPresetId()).toBeNull();

    const excPreset = BUILTIN_EXCITATION_PRESETS[0]!;
    machine.applyPreset({ boundary: excPreset.boundary, excitation: excPreset.excitation });
    expect(machine.alignedExcitationPresetId()).toBe(excPreset.id);
    machine.patchBoundary({ surfaceGrip: 1.35 });
    expect(machine.alignedExcitationPresetId()).toBeNull();
    machine.dispose();
  });
});

describe('PhysicsMachine: 3-stage prefix cache, 64MB/6-track exact hash cache, and epoch preemption', () => {
  it('hits Stage 1 on speed change, hits Stage 2 on excitation-only change, and hits exact hash cache on transient return and preset toggle', async () => {
    let feasibilityCalls = 0;
    const evalFeas = vi.fn((req: FeasibilityEvalRequest): FeasibilityReportV1 => {
      feasibilityCalls += 1;
      const infeasible = req.input.boundary.targetLatG > 4.0 && req.input.boundary.surfaceGrip < 0.6;
      return {
        feasible: !infeasible,
        violations: infeasible
          ? [
              {
                id: 'trim.corner_grip_envelope',
                margin: 1.2,
                unit: 'G',
                message: 'exceeds grip',
                involvedPaths: ['boundary.targetLatG', 'boundary.surfaceGrip'],
              },
            ]
          : [],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: infeasible ? [] : [[r.min, r.max]],
          bestApproachValue: r.min,
          minViolationMargin: infeasible ? 1.2 : 0,
        })),
      };
    });

    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticBundle({
        episodeEpoch: req.episodeEpoch,
        sampleCount: req.excitation ? 601 : 1,
        input: {
          vehicle: req.tracks[0]!.vehicle,
          setup: req.tracks[0]!.setup,
          boundary: req.boundary,
          excitation: req.excitation,
        },
      }),
    }));

    const machine = createPhysicsMachine({
      evaluateFeasibility: evalFeas,
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      parameterRanges: buildFeasibilityRanges({ paths: ['setup.torsionRateF', 'boundary.speedKph'] }),
    });

    const initialCalls = feasibilityCalls;
    const r1 = machine.patchBoundary({ speedKph: 180 });
    expect(r1.stage1Hit).toBe(true);
    expect(r1.stage2Hit).toBe(false);
    expect(feasibilityCalls).toBe(initialCalls + 1);
    await r1.solvePromise;
    expect(solveSpy).toHaveBeenCalledTimes(1);

    const exc = BUILTIN_EXCITATION_PRESETS[3]!.excitation;
    const r2 = machine.patchExcitation(exc);
    expect(r2.stage1Hit).toBe(true);
    expect(r2.stage2Hit).toBe(true);
    expect(feasibilityCalls).toBe(initialCalls + 1);
    await r2.solvePromise;
    expect(solveSpy).toHaveBeenCalledTimes(2);
    const savedInputA = machine.input();

    const rBad = machine.patchBoundary({ targetLatG: 4.3, surfaceGrip: 0.4 });
    expect(rBad.feasible).toBe(false);
    expect(rBad.suspended).toBe(true);
    expect(solveSpy).toHaveBeenCalledTimes(2);

    const rReturn = machine.commitInput(savedInputA);
    expect(rReturn.feasible).toBe(true);
    expect(rReturn.suspended).toBe(false);
    expect(rReturn.fromCache).toBe(true);
    expect(rReturn.cacheHitLayer).toBe('stage3');
    expect(solveSpy).toHaveBeenCalledTimes(2);

    const rPresetB = machine.patchSetup({ torsionRateF: 2100 });
    await rPresetB.solvePromise;
    expect(solveSpy).toHaveBeenCalledTimes(3);

    const rBackToA = machine.commitInput(savedInputA);
    expect(rBackToA.fromCache).toBe(true);
    expect(rBackToA.cacheHitLayer).toBe('exactHash');
    expect(solveSpy).toHaveBeenCalledTimes(3);
    expect(machine.cacheStats().exactCacheHits).toBe(1);
    machine.dispose();
  });

  it('enforces exact byte weight, <= 64 MB cap, and <= 6 track eviction on ExactEpisodeCache', () => {
    expect(EPISODE_BYTES_PER_SAMPLE).toBe((174 + 84) * 8);
    expect(EPISODE_CACHE_MAX_BYTES).toBe(64 * 1024 * 1024);
    expect(EPISODE_CACHE_MAX_TRACKS).toBe(6);

    const trackCache = new ExactEpisodeCache();
    for (let i = 0; i < 7; i += 1) {
      const bundle = makeSyntheticBundle({ episodeEpoch: i + 1, sampleCount: 601, trackCount: 1 });
      expect(trackCache.set(`k-${i}`, `h-${i}`, bundle)).toBe(true);
    }
    expect(trackCache.trackCount).toBe(6);
    expect(trackCache.size).toBe(6);
    expect(trackCache.evictionCount).toBe(1);
    expect(trackCache.has('k-0')).toBe(false);
    expect(trackCache.has('k-6')).toBe(true);

    const multiTrack = makeSyntheticBundle({ episodeEpoch: 10, sampleCount: 601, trackCount: 3 });
    expect(trackCache.set('multi-3', 'hm', multiTrack)).toBe(true);
    expect(trackCache.trackCount).toBeLessThanOrEqual(6);
    expect(trackCache.has('multi-3')).toBe(true);

    const byteCache = new ExactEpisodeCache();
    const full60s = makeSyntheticBundle({ episodeEpoch: 1, sampleCount: 6001, trackCount: 1 });
    const oneWeight = computeEpisodeBundleByteWeight(full60s);
    expect(oneWeight).toBe(6001 * (174 + 84) * 8 + 4096 + 512);
    expect(oneWeight).toBeGreaterThan(12_000_000);
    expect(oneWeight).toBeLessThan(13_000_000);

    for (let i = 0; i < 6; i += 1) {
      const b = makeSyntheticBundle({ episodeEpoch: i + 1, sampleCount: 6001, trackCount: 1 });
      expect(byteCache.set(`big-${i}`, `hb-${i}`, b)).toBe(true);
    }
    expect(byteCache.byteCount).toBeLessThanOrEqual(EPISODE_CACHE_MAX_BYTES);
    expect(byteCache.size).toBe(5);
    expect(byteCache.evictionCount).toBe(1);
    expect(byteCache.has('big-0')).toBe(false);
  });

  it('preempts in-flight solves by monotonic episodeEpoch and drops stale results', async () => {
    const resolvers: Array<{
      epoch: number;
      resolve: (res: EpisodeSolveHostResult) => void;
    }> = [];
    const cancelledEpochs: number[] = [];

    const machine = createPhysicsMachine({
      episodeHost: {
        backendKind: 'custom',
        solve: (req) =>
          new Promise<EpisodeSolveHostResult>((resolve) => {
            resolvers.push({ epoch: req.episodeEpoch, resolve });
          }),
        cancel: async (epoch) => {
          cancelledEpochs.push(epoch);
          return { episodeEpoch: epoch, cancelled: true };
        },
        decodeReplay: vi.fn(),
      },
    });

    const first = machine.patchSetup({ torsionRateF: 1600 });
    const second = machine.patchSetup({ torsionRateF: 1800 });
    expect(second.episodeEpoch).toBeGreaterThan(first.episodeEpoch);
    expect(cancelledEpochs).toContain(first.episodeEpoch);

    const staleBundle = makeSyntheticBundle({ episodeEpoch: first.episodeEpoch, sampleCount: 50 });
    const freshBundle = makeSyntheticBundle({ episodeEpoch: second.episodeEpoch, sampleCount: 120 });

    resolvers[0]!.resolve({
      episodeEpoch: first.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: staleBundle,
    });
    expect(await first.solvePromise).toBeNull();
    expect(machine.bundle()).toBeNull();

    resolvers[1]!.resolve({
      episodeEpoch: second.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: freshBundle,
    });
    expect(await second.solvePromise).toBe(freshBundle);
    expect(machine.bundle()?.tracks[0]?.sampleCount).toBe(120);
    expect(machine.status()).toBe('ready');
    machine.dispose();
  });

  it('discards a late-resolving solve racing against a subsequent infeasible commit and keeps status infeasible/suspended', async () => {
    let resolveInFlight!: (res: EpisodeSolveHostResult) => void;
    let progressCb: ((chunk: {
      episodeEpoch: number;
      trackIndex: number;
      trackId: string;
      startSampleIndex: number;
      chunkSampleCount: number;
      solvedSampleCount: number;
      totalSampleCount: number;
      progress: number;
    }) => void) | undefined;
    const onEpisodeReady = vi.fn();

    const machine = createPhysicsMachine({
      evaluateFeasibility: (req) => {
        const bad = req.input.boundary.targetLatG > 4.0;
        return {
          feasible: !bad,
          violations: bad
            ? [
                {
                  id: 'trim.corner_grip_envelope',
                  margin: 1.5,
                  unit: 'G',
                  message: 'infeasible cornering',
                  involvedPaths: ['boundary.targetLatG'],
                },
              ]
            : [],
          slices: [],
        };
      },
      episodeHost: {
        backendKind: 'custom',
        solve: (_req, opts) => {
          progressCb = opts?.onProgress;
          return new Promise<EpisodeSolveHostResult>((resolve) => {
            resolveInFlight = resolve;
          });
        },
        cancel: async (epoch) => ({ episodeEpoch: epoch, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      onEpisodeReady,
    });

    const feasibleCommit = machine.patchBoundary({ speedKph: 180, targetLatG: 1.2 });
    expect(feasibleCommit.feasible).toBe(true);
    expect(machine.status()).toBe('solving');

    const infeasibleCommit = machine.patchBoundary({ targetLatG: 4.4 });
    expect(infeasibleCommit.feasible).toBe(false);
    expect(infeasibleCommit.suspended).toBe(true);
    expect(infeasibleCommit.episodeEpoch).toBeGreaterThan(feasibleCommit.episodeEpoch);
    expect(machine.status()).toBe('infeasible');
    expect(machine.suspended()).toBe(true);

    progressCb?.({
      episodeEpoch: feasibleCommit.episodeEpoch,
      trackIndex: 0,
      trackId: 'primary',
      startSampleIndex: 0,
      chunkSampleCount: 20,
      solvedSampleCount: 20,
      totalSampleCount: 100,
      progress: 0.2,
    });
    expect(machine.progress()).toBe(0);

    const lateBundle = makeSyntheticBundle({
      episodeEpoch: feasibleCommit.episodeEpoch,
      sampleCount: 100,
    });
    resolveInFlight({
      episodeEpoch: feasibleCommit.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: lateBundle,
    });

    expect(await feasibleCommit.solvePromise).toBeNull();
    expect(machine.status()).toBe('infeasible');
    expect(machine.suspended()).toBe(true);
    expect(machine.bundle()).toBeNull();
    expect(onEpisodeReady).not.toHaveBeenCalled();
    machine.dispose();
  });
});

describe('CameraMachine: 14 anchors, three-state alignment, and user drag interruption', () => {
  it('evaluates all 14 anchors purely from renderer pose snapshots and drops to idle on drag interruption', () => {
    let listener: ((snap: CameraPoseSnapshotV1) => void) | null = null;
    let currentSnap = createDefaultCameraPoseSnapshot();

    const resolveAnchor = (id: CameraAnchorId): CameraPoseV1 => {
      const s = CAMERA_ANCHOR_SPECS[id];
      return {
        theta: s.theta,
        phi: s.phi,
        zoom: s.zoom,
        target: [s.target[0], s.target[1], s.target[2]],
        projection: s.projection,
      };
    };

    const push = (next: CameraPoseSnapshotV1) => {
      currentSnap = next;
      listener?.(next);
    };

    const mockExecutor: CameraExecutorPort = {
      driveToAnchor(anchorId, opts) {
        const goal = resolveAnchor(anchorId);
        const immediate = Boolean(opts?.immediate);
        push({
          ...currentSnap,
          current: immediate ? goal : currentSnap.current,
          goal,
          transitioning: !immediate,
          dragging: false,
          poseRevision: currentSnap.poseRevision + 1,
        });
      },
      setProjection(mode: CameraProjectionMode) {
        push({
          ...currentSnap,
          current: { ...currentSnap.current, projection: mode },
          goal: { ...currentSnap.goal, projection: mode },
          poseRevision: currentSnap.poseRevision + 1,
        });
      },
      resolveAnchorPose: resolveAnchor,
      getSnapshot: () => currentSnap,
      onPoseChange(cb) {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    };

    const cam = createCameraMachine({ executor: mockExecutor });
    expect(Object.keys(cam.anchorStates())).toHaveLength(CAMERA_ANCHOR_IDS.length);
    expect(CAMERA_ANCHOR_IDS).toHaveLength(14);
    expect(cam.alignedAnchorId()).toBe('threeQuarter');
    expect(cam.getAnchorState('threeQuarter')).toBe('aligned');
    expect(cam.getAnchorState('bottom')).toBe('idle');
    expect(cam.projection()).toBe('perspective');

    cam.driveToAnchor('bottom');
    expect(cam.getAnchorState('bottom')).toBe('transitioning');
    expect(cam.transitioningAnchorId()).toBe('bottom');
    expect(cam.alignedAnchorId()).toBeNull();

    push({
      ...currentSnap,
      dragging: true,
      transitioning: false,
      goal: { ...currentSnap.current, theta: currentSnap.current.theta + 0.15 },
      poseRevision: currentSnap.poseRevision + 1,
    });
    expect(cam.getAnchorState('bottom')).toBe('idle');
    expect(cam.transitioningAnchorId()).toBeNull();
    expect(cam.alignedAnchorId()).toBeNull();
    expect(cam.dragging()).toBe(true);

    cam.driveToAnchor('macroUnderfloorDiffuser');
    expect(cam.getAnchorState('macroUnderfloorDiffuser')).toBe('transitioning');
    const diffGoal = resolveAnchor('macroUnderfloorDiffuser');
    push({
      ...currentSnap,
      current: diffGoal,
      goal: diffGoal,
      transitioning: false,
      dragging: false,
      poseRevision: currentSnap.poseRevision + 1,
    });
    expect(cam.getAnchorState('macroUnderfloorDiffuser')).toBe('aligned');
    expect(cam.alignedAnchorId()).toBe('macroUnderfloorDiffuser');

    cam.setProjection('orthographic');
    expect(cam.projection()).toBe('orthographic');
    expect(cam.getAnchorState('macroUnderfloorDiffuser')).toBe('idle');
    cam.dispose();
  });
});

describe('PlaybackMachine: T=0 collapse, end-pause, play-from-end restart, paused preservation, and suspend gate', () => {
  it('enforces all playback state invariants', () => {
    const pb = createPlaybackMachine();

    pb.bindEpisode({ durationS: 0, activeExcitationDurationS: 0, sampleCount: 1 });
    expect(pb.cursorTimeS()).toBe(0);
    expect(pb.mode()).toBe('paused');
    expect(pb.play()).toBe(false);
    expect(pb.isStartAligned()).toBe(false);

    pb.bindEpisode({
      durationS: 2.0,
      activeExcitationDurationS: 1.5,
      sampleCount: 201,
      trackIds: ['primary', 'alt'],
    });
    expect(pb.isStartAligned()).toBe(true);
    expect(pb.focusTrackId()).toBe('primary');

    expect(pb.play()).toBe(true);
    expect(pb.mode()).toBe('playing');
    pb.advanceWallTime(1.0);
    expect(pb.cursorTimeS()).toBeCloseTo(1.0, 6);
    expect(pb.cursorSampleIndex()).toBe(100);

    pb.advanceWallTime(2.0);
    expect(pb.cursorTimeS()).toBe(2.0);
    expect(pb.cursorSampleIndex()).toBe(200);
    expect(pb.mode()).toBe('paused');

    expect(pb.play()).toBe(true);
    expect(pb.mode()).toBe('playing');
    expect(pb.cursorTimeS()).toBe(0);
    expect(pb.cursorSampleIndex()).toBe(0);

    pb.setLoop(true);
    pb.setRate(2);
    pb.advanceWallTime(1.25);
    expect(pb.mode()).toBe('playing');
    expect(pb.cursorTimeS()).toBeCloseTo(0.5, 6);

    pb.seekAndPause(asSimTimeSec(1.25));
    expect(pb.mode()).toBe('paused');
    expect(pb.cursorTimeS()).toBeCloseTo(1.25, 6);
    expect(pb.isFlagAligned(asSimTimeSec(1.252))).toBe(true);
    expect(pb.isFlagAligned(asSimTimeSec(1.26))).toBe(false);

    pb.bindEpisode({
      durationS: 3.0,
      activeExcitationDurationS: 2.0,
      sampleCount: 301,
      trackIds: ['primary'],
    });
    expect(pb.mode()).toBe('paused');
    expect(pb.cursorTimeS()).toBeCloseTo(1.25, 6);

    pb.bindEpisode({
      durationS: 0.8,
      activeExcitationDurationS: 0.5,
      sampleCount: 81,
      trackIds: ['primary'],
    });
    expect(pb.mode()).toBe('paused');
    expect(pb.cursorTimeS()).toBeCloseTo(0.8, 6);

    pb.play();
    expect(pb.mode()).toBe('playing');
    pb.setSuspended(true);
    expect(pb.suspended()).toBe(true);
    expect(pb.mode()).toBe('paused');
    expect(pb.play()).toBe(false);
    const frozenT = pb.cursorTimeS();
    pb.seekTime(asSimTimeSec(0.4));
    pb.seekAndPause(asSimTimeSec(0.2));
    pb.step(5);
    pb.advanceWallTime(0.5);
    expect(pb.cursorTimeS()).toBe(frozenT);
    expect(pb.isFlagAligned(asSimTimeSec(frozenT))).toBe(false);

    pb.setSuspended(false);
    expect(pb.suspended()).toBe(false);
    expect(pb.mode()).toBe('paused');
    expect(pb.play()).toBe(true);
    expect(pb.mode()).toBe('playing');
    pb.dispose();
  });
});

describe('SceneOverlaysStore & Cross-Machine Zero-Contamination', () => {
  it('isolates overlay toggles, camera movement, playback flag seeks, and physics commits', () => {
    const storage = new MemoryStorage();
    const overlays = createSceneOverlaysStore({ storage });
    const camera = createCameraMachine();
    const playback = createPlaybackMachine();
    const physics = createPhysicsMachine({
      onSuspendedChange: (s) => playback.setSuspended(s),
    });

    playback.bindEpisode({ durationS: 4.0, activeExcitationDurationS: 3.0, sampleCount: 401 });
    camera.driveToAnchor('side', { immediate: true });
    const camBeforeOverlay = camera.poseSnapshot();
    const physBeforeOverlay = physics.input();
    const epochBeforeOverlay = physics.episodeEpoch();
    const pbBeforeOverlay = playback.getSnapshot();

    overlays.setOverlay('opaqueBody', false);
    overlays.toggleOverlay('elasticLayer');
    overlays.patchOverlays({ linkageLayer: true, showLabels: true });

    expect(overlays.overlays().opaqueBody).toBe(false);
    expect(overlays.overlays().elasticLayer).toBe(true);
    expect(overlays.overlays().linkageLayer).toBe(true);
    expect(overlays.overlays().showLabels).toBe(true);

    expect(camera.poseSnapshot()).toEqual(camBeforeOverlay);
    expect(camera.alignedAnchorId()).toBe('side');
    expect(physics.input()).toEqual(physBeforeOverlay);
    expect(physics.episodeEpoch()).toBe(epochBeforeOverlay);
    expect(playback.getSnapshot()).toEqual(pbBeforeOverlay);

    const overlaysBeforeFlagSeek = overlays.getSnapshot();
    playback.seekAndPause(asSimTimeSec(1.75));
    expect(playback.mode()).toBe('paused');
    expect(playback.cursorTimeS()).toBeCloseTo(1.75, 6);
    expect(overlays.getSnapshot()).toEqual(overlaysBeforeFlagSeek);
    expect(camera.poseSnapshot()).toEqual(camBeforeOverlay);

    camera.driveToAnchor('bottom', { immediate: true });
    expect(camera.alignedAnchorId()).toBe('bottom');
    expect(overlays.getSnapshot()).toEqual(overlaysBeforeFlagSeek);
    expect(playback.cursorTimeS()).toBeCloseTo(1.75, 6);
    expect(physics.episodeEpoch()).toBe(epochBeforeOverlay);

    const reloaded = createSceneOverlaysStore({ storage });
    expect(reloaded.getSnapshot()).toEqual(overlays.getSnapshot());
    expect(storage.data.has('fs01.rig.view.v3')).toBe(false);

    overlays.dispose();
    reloaded.dispose();
    camera.dispose();
    playback.dispose();
    physics.dispose();
  });
});
