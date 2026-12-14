import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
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
  type ParameterFeasibilitySliceV1,
  type ParameterRangeSpecV1,
  type PhysicsInputV1,
} from '@fs01/protocol';
import { createLinearPiecewiseCurve } from '../../../packages/protocol/src/excitation';
import {
  BOUNDARY_NUMERIC_RANGES,
  EPISODE_BYTES_PER_SAMPLE,
  EPISODE_CACHE_MAX_BYTES,
  EPISODE_CACHE_MAX_TRACKS,
  ExactEpisodeCache,
  PRODUCT_ENVELOPE_B,
  areDriverSpecsEqual,
  buildFeasibilityRanges,
  clampToProductEnvelope,
  computeEpisodeBundleByteWeight,
  computePlantStage1Key,
  createCameraMachine,
  createPhysicsMachine,
  createPlaybackMachine,
  createSceneOverlaysStore,
  type CameraExecutorPort,
  type OverlayStorageLike,
} from '../src/domain/machines';
import type {
  AsyncFeasibilityPort,
  EpisodeSolverHost,
  EpisodeSolveHostResult,
} from '../src/domain/ports/episode-solver';
import { createWasmAsyncFeasibilityPort } from '../src/runtime/episode-client';
import type { WasmBindings } from '../src/runtime/wasm/adapter';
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
    version: 3,
    episodeEpoch: params.episodeEpoch,
    mode,
    sourceKind: 'live-experiment',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 87,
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
    expect(ranges).toHaveLength(30);
    expect(ranges.some((r) => r.path === 'setup.torsionRateF')).toBe(true);
    expect(ranges.some((r) => r.path === 'vehicle.dryMass')).toBe(true);
    expect(ranges.some((r) => r.path.startsWith('boundary.'))).toBe(false);
    expect(BOUNDARY_NUMERIC_RANGES.speedKph).toEqual([0, 330]);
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
    expect(EPISODE_BYTES_PER_SAMPLE).toBe((174 + 87) * 8);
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
    expect(oneWeight).toBe(6001 * (174 + 87) * 8 + 4096 + 512);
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

describe('PhysicsMachine: PR-3 async plant feasibility port, Stage-1 plant cache, priority & preemption', () => {
  const flushMicrotasks = async (turns = 6): Promise<void> => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  };

  it('aborts earlier 19 revisions across 20 rapid out-of-order async feasibility preemptions and publishes strictly the 20th slices', async () => {
    const pointPending: Array<{
      revision: number;
      input: PhysicsInputV1;
      signal: AbortSignal;
      resolve: (report: FeasibilityReportV1) => void;
    }> = [];
    const slicePending: Array<{
      revision: number;
      input: PhysicsInputV1;
      ranges: readonly ParameterRangeSpecV1[];
      signal: AbortSignal;
      onSliceBatch?: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
      resolve: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
    }> = [];

    const asyncPort: AsyncFeasibilityPort = {
      checkPlantPoint(req) {
        return new Promise<FeasibilityReportV1>((resolve) => {
          pointPending.push({
            revision: req.revision,
            input: req.input,
            signal: req.signal,
            resolve,
          });
        });
      },
      scanPlantSlices(req) {
        return new Promise<readonly ParameterFeasibilitySliceV1[]>((resolve) => {
          slicePending.push({
            revision: req.revision,
            input: req.input,
            ranges: req.ranges,
            signal: req.signal,
            ...(req.onSliceBatch ? { onSliceBatch: req.onSliceBatch } : {}),
            resolve,
          });
        });
      },
    };

    const machine = createPhysicsMachine({
      asyncFeasibility: asyncPort,
      parameterRanges: buildFeasibilityRanges({
        paths: ['setup.torsionRateF', 'setup.aeroLevel', 'vehicle.dryMass'],
      }),
    });

    for (let i = 1; i <= 20; i += 1) {
      const targetRate = 1000 + i * 50;
      const res = machine.patchSetup({ torsionRateF: targetRate });
      expect(res.accepted).toBe(true);
      expect(machine.setup().torsionRateF).toBe(targetRate);
      expect(machine.isFeasibilityScanning()).toBe(true);
    }

    expect(pointPending).toHaveLength(20);
    for (let i = 0; i < 19; i += 1) {
      expect(pointPending[i]!.signal.aborted).toBe(true);
    }
    expect(pointPending[19]!.signal.aborted).toBe(false);

    pointPending[19]!.resolve({ feasible: true, violations: [], slices: [] });
    for (let i = 18; i >= 0; i -= 1) {
      pointPending[i]!.resolve({ feasible: true, violations: [], slices: [] });
    }
    await flushMicrotasks();

    expect(slicePending).toHaveLength(1);
    const rev20Scan = slicePending[0]!;
    expect(rev20Scan.input.setup.torsionRateF).toBe(2000);
    expect(rev20Scan.signal.aborted).toBe(false);

    const rev20Slices: ParameterFeasibilitySliceV1[] = rev20Scan.ranges.map((r) => ({
      path: r.path,
      intervals: [[r.min + 20, r.max - 20]],
      bestApproachValue: 2000,
      minViolationMargin: 0,
    }));
    rev20Scan.onSliceBatch?.([rev20Slices[0]!]);
    expect(machine.getSliceForPath('setup.torsionRateF')?.bestApproachValue).toBe(2000);
    expect(machine.isFeasibilityScanning()).toBe(true);

    rev20Scan.resolve(rev20Slices);
    await flushMicrotasks();
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.feasibilityReport().slices).toHaveLength(3);
    expect(machine.getSliceForPath('setup.torsionRateF')?.intervals).toEqual([[520, 3580]]);

    const lateSliceScans: Array<{
      revision: number;
      signal: AbortSignal;
      onSliceBatch?: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
      resolve: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
    }> = [];
    const machine2 = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: async () => ({ feasible: true, violations: [], slices: [] }),
        scanPlantSlices: (req) =>
          new Promise<readonly ParameterFeasibilitySliceV1[]>((resolve) => {
            lateSliceScans.push({
              revision: req.revision,
              signal: req.signal,
              ...(req.onSliceBatch ? { onSliceBatch: req.onSliceBatch } : {}),
              resolve,
            });
          }),
      },
      parameterRanges: buildFeasibilityRanges({ paths: ['setup.torsionRateF'] }),
    });

    for (let i = 1; i <= 20; i += 1) {
      machine2.patchSetup({ torsionRateF: 1000 + i * 25 });
      await flushMicrotasks(2);
    }
    expect(lateSliceScans).toHaveLength(20);
    for (let i = 0; i < 19; i += 1) {
      expect(lateSliceScans[i]!.signal.aborted).toBe(true);
    }
    expect(lateSliceScans[19]!.signal.aborted).toBe(false);

    const finalSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [[620, 3520]],
      bestApproachValue: 1500,
      minViolationMargin: 0,
    };
    lateSliceScans[19]!.onSliceBatch?.([finalSlice]);
    lateSliceScans[19]!.resolve([finalSlice]);
    await flushMicrotasks();

    for (let i = 0; i < 19; i += 1) {
      const staleSlice: ParameterFeasibilitySliceV1 = {
        path: 'setup.torsionRateF',
        intervals: [[500 + i, 600 + i]],
        bestApproachValue: 500 + i,
        minViolationMargin: 0,
      };
      lateSliceScans[i]!.onSliceBatch?.([staleSlice]);
      lateSliceScans[i]!.resolve([staleSlice]);
    }
    await flushMicrotasks();

    expect(machine2.isFeasibilityScanning()).toBe(false);
    expect(machine2.getSliceForPath('setup.torsionRateF')).toEqual(finalSlice);

    machine.dispose();
    machine2.dispose();
  });

  it('achieves 100% Stage-1 plant cache hit with ZERO checkPlantPoint/scanPlantSlices calls on all boundary and excitation edits', async () => {
    const checkSpy = vi.fn(async (): Promise<FeasibilityReportV1> => ({
      feasible: true,
      violations: [],
      slices: [],
    }));
    const scanSpy = vi.fn(
      async (req: {
        readonly revision: number;
        readonly input: PhysicsInputV1;
        readonly ranges: readonly ParameterRangeSpecV1[];
        readonly signal: AbortSignal;
        readonly onSliceBatch?: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
      }): Promise<readonly ParameterFeasibilitySliceV1[]> => {
        const slices: ParameterFeasibilitySliceV1[] = req.ranges.map((r) => ({
          path: r.path,
          intervals: [[r.min, r.max]],
          bestApproachValue: (r.min + r.max) * 0.5,
          minViolationMargin: 0,
        }));
        req.onSliceBatch?.(slices);
        return slices;
      },
    );
    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticBundle({
        episodeEpoch: req.episodeEpoch,
        sampleCount: req.excitation ? 101 : 1,
        input: {
          vehicle: req.tracks[0]!.vehicle,
          setup: req.tracks[0]!.setup,
          boundary: req.boundary,
          excitation: req.excitation,
        },
      }),
    }));

    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: checkSpy,
        scanPlantSlices: scanSpy,
      },
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });

    const initial = machine.commitInput(machine.input());
    await initial.solvePromise;
    await flushMicrotasks();

    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(scanSpy.mock.calls[0]![0].ranges).toHaveLength(30);
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.feasibilityReport().slices).toHaveLength(30);
    expect(solveSpy).toHaveBeenCalledTimes(1);

    const baseKey = computePlantStage1Key(machine.vehicle(), machine.setup());

    const boundaryEdits: Array<Partial<PhysicsInputV1['boundary']>> = [
      { speedKph: 200 },
      { targetLatG: 1.8 },
      { slopeDeg: 4.5 },
      { bankDeg: -3.0 },
      { surfaceGrip: 0.75 },
      { speedHold: true },
    ];
    for (const patch of boundaryEdits) {
      const res = machine.patchBoundary(patch);
      expect(res.stage1Hit).toBe(true);
      expect(machine.isFeasibilityScanning()).toBe(false);
      expect(computePlantStage1Key(machine.vehicle(), machine.setup())).toBe(baseKey);
      expect(machine.feasibilityReport().slices).toHaveLength(30);
      await res.solvePromise;
    }

    const excRes = machine.patchExcitation(BUILTIN_EXCITATION_PRESETS[0]!.excitation);
    expect(excRes.stage1Hit).toBe(true);
    expect(excRes.stage2Hit).toBe(true);
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(computePlantStage1Key(machine.vehicle(), machine.setup())).toBe(baseKey);
    await excRes.solvePromise;

    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(scanSpy).toHaveBeenCalledTimes(1);
    expect(solveSpy).toHaveBeenCalledTimes(1 + boundaryEdits.length + 1);
    machine.dispose();
  });

  it('schedules prioritySlicePaths at the front of scanPlantSlices ranges', async () => {
    const capturedRangeOrders: string[][] = [];
    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: async () => ({ feasible: true, violations: [], slices: [] }),
        scanPlantSlices: async (req) => {
          capturedRangeOrders.push(req.ranges.map((r) => r.path));
          const slices = req.ranges.map((r): ParameterFeasibilitySliceV1 => ({
            path: r.path,
            intervals: [[r.min, r.max]],
            bestApproachValue: r.min,
            minViolationMargin: 0,
          }));
          req.onSliceBatch?.(slices);
          return slices;
        },
      },
    });

    machine.setPrioritySlicePaths([
      'setup.aeroLevel',
      'setup.aeroBalance',
      'vehicle.aeroRefClA',
      'setup.aeroLevel',
      'boundary.speedKph',
    ]);
    await machine.patchSetup({ aeroLevel: 72 }).solvePromise;
    await flushMicrotasks();

    expect(capturedRangeOrders).toHaveLength(1);
    expect(capturedRangeOrders[0]!.slice(0, 3)).toEqual([
      'setup.aeroLevel',
      'setup.aeroBalance',
      'vehicle.aeroRefClA',
    ]);
    expect(capturedRangeOrders[0]).toHaveLength(30);
    expect(capturedRangeOrders[0]!.some((p) => p.startsWith('boundary.'))).toBe(false);
    machine.dispose();
  });

  it('suspends HardwareInfeasible without calling solve, dispatches solve while slices stream, and clears stale slices across stage1Key changes', async () => {
    let allowHardwareFeasible = false;
    let releaseSlices!: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
    let emitBatch!: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
    let currentRanges: readonly ParameterRangeSpecV1[] = [];

    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticBundle({ episodeEpoch: req.episodeEpoch, sampleCount: 1 }),
    }));

    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: async () =>
          allowHardwareFeasible
            ? { feasible: true, violations: [], slices: [] }
            : {
                feasible: false,
                violations: [
                  {
                    id: 'plant.assembly_closure',
                    margin: 0.02,
                    unit: 'm',
                    message: 'Hardware assembly not closed',
                    involvedPaths: ['setup.rodLengthDeltaMmF'],
                  },
                ],
                slices: [],
              },
        scanPlantSlices: (req) => {
          currentRanges = req.ranges;
          emitBatch = (batch) => req.onSliceBatch?.(batch);
          return new Promise<readonly ParameterFeasibilitySliceV1[]>((resolve) => {
            releaseSlices = resolve;
          });
        },
      },
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      parameterRanges: buildFeasibilityRanges({
        paths: ['setup.rodLengthDeltaMmF', 'setup.torsionRateF'],
      }),
    });

    const badCommit = machine.patchSetup({ rodLengthDeltaMmF: 11 });
    expect(machine.isFeasibilityScanning()).toBe(true);
    expect(await badCommit.solvePromise).toBeNull();
    expect(machine.suspended()).toBe(true);
    expect(machine.status()).toBe('infeasible');
    expect(machine.feasibilityReport().violations[0]?.id).toBe('plant.assembly_closure');
    expect(solveSpy).not.toHaveBeenCalled();

    const badSlices: ParameterFeasibilitySliceV1[] = currentRanges.map((r) => ({
      path: r.path,
      intervals: [[-4, 4]],
      bestApproachValue: 0,
      minViolationMargin: 0.02,
    }));
    releaseSlices(badSlices);
    await flushMicrotasks();
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.getSliceForPath('setup.rodLengthDeltaMmF')?.intervals).toEqual([[-4, 4]]);

    allowHardwareFeasible = true;
    const goodCommit = machine.patchSetup({ rodLengthDeltaMmF: 0 });
    expect(machine.isFeasibilityScanning()).toBe(true);
    expect(machine.getSliceForPath('setup.rodLengthDeltaMmF')).toBeNull();
    expect(machine.getSliceForPath('setup.torsionRateF')).toBeNull();

    const solvedBundle = await goodCommit.solvePromise;
    expect(solvedBundle).not.toBeNull();
    expect(solveSpy).toHaveBeenCalledTimes(1);
    expect(machine.status()).toBe('ready');
    expect(machine.suspended()).toBe(false);
    expect(machine.isFeasibilityScanning()).toBe(true);

    const firstGoodSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.rodLengthDeltaMmF',
      intervals: [[-10, 10]],
      bestApproachValue: 0,
      minViolationMargin: 0,
    };
    emitBatch([firstGoodSlice]);
    expect(machine.getSliceForPath('setup.rodLengthDeltaMmF')).toEqual(firstGoodSlice);
    expect(machine.getSliceForPath('setup.torsionRateF')).toBeNull();
    expect(machine.isFeasibilityScanning()).toBe(true);

    const secondGoodSlice: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [[500, 3600]],
      bestApproachValue: 1800,
      minViolationMargin: 0,
    };
    releaseSlices([firstGoodSlice, secondGoodSlice]);
    await flushMicrotasks();
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.getSliceForPath('setup.torsionRateF')).toEqual(secondGoodSlice);

    const dynamicRejectHost: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(async () => {
        throw new ProtocolException('E_INFEASIBLE', 'trim.corner_grip_envelope: exceeds grip');
      }),
      cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
      decodeReplay: vi.fn(),
    };
    machine.setEpisodeHost(dynamicRejectHost);
    const dynBad = machine.patchBoundary({ speedKph: 260, targetLatG: 5.5, speedHold: true });
    expect(dynBad.stage1Hit).toBe(true);
    expect(await dynBad.solvePromise).toBeNull();
    expect(machine.status()).toBe('infeasible');
    expect(machine.suspended()).toBe(true);
    expect(machine.feasibilityReport().violations[0]?.id).toBe('trim.infeasible');
    expect(machine.getSliceForPath('setup.torsionRateF')).toEqual(secondGoodSlice);
    machine.dispose();
  });

  it('chunks scanPlantSlices via MessageChannel in createWasmAsyncFeasibilityPort and aborts cleanly', async () => {
    const chunkPaths: string[][] = [];
    const mockBindings: WasmBindings = {
      memory: new WebAssembly.Memory({ initial: 1 }),
      init: () => 6,
      evaluate_feasibility_and_slices: vi.fn(() => {
        throw new Error('Should call evaluate_plant_feasibility when available');
      }),
      evaluate_plant_feasibility: vi.fn((reqJson: string) => {
        const req = JSON.parse(reqJson) as FeasibilityEvalRequest;
        if (req.parameterRanges.length > 0) {
          chunkPaths.push(req.parameterRanges.map((r) => r.path));
        }
        return JSON.stringify({
          feasible: true,
          violations: [],
          slices: req.parameterRanges.map((r) => ({
            path: r.path,
            intervals: [[r.min, r.max]],
            bestApproachValue: (r.min + r.max) * 0.5,
            minViolationMargin: 0,
          })),
        });
      }),
      evaluate_excitation_preview: () => '{}',
      compute_input_hash: () => '0'.repeat(64),
      create_episode_job: () => 1,
      step_episode_job: () => JSON.stringify({ done: true }),
      finish_episode_job: () => new Uint8Array(0),
      cancel_episode_job: () => true,
      export_episode_replay: () => new Uint8Array(0),
      decode_replay_to_episode_bundle: () => new Uint8Array(0),
      run_self_tests: () => '{}',
    };

    const port = createWasmAsyncFeasibilityPort(async () => mockBindings);
    const input = createDefaultPhysicsInputV1();
    const ranges = buildFeasibilityRanges();

    const ptCtrl = new AbortController();
    const point = await port.checkPlantPoint({ revision: 1, input, signal: ptCtrl.signal });
    expect(point.feasible).toBe(true);
    expect(point.slices).toEqual([]);

    const heavyPaths = new Set([
      'vehicle.wheelRadius',
      'setup.rodLengthDeltaMmF',
      'setup.rodLengthDeltaMmR',
      'setup.tieRodDeltaMmF',
      'setup.tieRodDeltaMmR',
      'setup.camberShimDegF',
      'setup.camberShimDegR',
      'setup.cgLateral',
    ]);
    const turnBatches: string[][] = [];
    const scanCtrl = new AbortController();
    const allSlices = await port.scanPlantSlices({
      revision: 1,
      input,
      ranges,
      signal: scanCtrl.signal,
      onSliceBatch: (batch) => {
        turnBatches.push(batch.map((s) => s.path));
      },
    });
    expect(allSlices).toHaveLength(30);
    expect(turnBatches.length).toBeGreaterThanOrEqual(15);
    expect(chunkPaths.every((paths) => paths.length >= 1 && paths.length <= 2)).toBe(true);
    expect(turnBatches.every((paths) => paths.length >= 1 && paths.length <= 2)).toBe(true);
    for (const paths of chunkPaths) {
      if (paths.some((p) => heavyPaths.has(p))) {
        expect(paths).toHaveLength(1);
      }
    }
    for (const paths of turnBatches) {
      if (paths.some((p) => heavyPaths.has(p))) {
        expect(paths).toHaveLength(1);
      }
    }

    const abortCtrl = new AbortController();
    let abortedBatches = 0;
    await expect(
      port.scanPlantSlices({
        revision: 2,
        input,
        ranges,
        signal: abortCtrl.signal,
        onSliceBatch: () => {
          abortedBatches += 1;
          abortCtrl.abort();
        },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortedBatches).toBe(1);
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

  it('PR-5: driver mode/param changes preserve Stage-1 hardware plant cache while triggering Stage-3 re-solve', async () => {
    const seenDrivers: Array<{ mode: string; lagS: number }> = [];
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        seenDrivers.push({
          mode: req.driver?.mode ?? 'missing',
          lagS: req.driver?.params.actuatorLagS ?? -1,
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeSyntheticBundle({ episodeEpoch: req.episodeEpoch, sampleCount: 1 }),
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay(req) {
        return {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundle: makeSyntheticBundle({ episodeEpoch: req.episodeEpoch, sampleCount: 1 }),
        };
      },
    };
    const machine = createPhysicsMachine({ episodeHost: host });
    const initialCommit = machine.commitInput(machine.input(), { forceSolve: true });
    await initialCommit.solvePromise;
    expect(machine.driver().mode).toBe('open_loop_hold');

    const f1Commit = machine.setDriverMode('f1_benchmark');
    expect(f1Commit.accepted).toBe(true);
    expect(f1Commit.stage1Hit).toBe(true);
    expect(f1Commit.stage2Hit).toBe(true);
    expect(f1Commit.fromCache).toBe(false);
    await f1Commit.solvePromise;
    expect(machine.driver().mode).toBe('f1_benchmark');

    const customCommit = machine.patchDriverParams({ actuatorLagS: 0.12, maxSteerRateDegS: 5000 });
    expect(customCommit.accepted).toBe(true);
    expect(customCommit.stage1Hit).toBe(true);
    expect(customCommit.fromCache).toBe(false);
    await customCommit.solvePromise;
    expect(machine.driver().mode).toBe('custom');
    expect(machine.driver().params.actuatorLagS).toBeCloseTo(0.12, 6);
    expect(machine.driver().params.maxSteerRateDegS).toBe(1800);

    expect(seenDrivers).toEqual([
      { mode: 'open_loop_hold', lagS: 0.025 },
      { mode: 'f1_benchmark', lagS: 0.025 },
      { mode: 'custom', lagS: 0.12 },
    ]);
    machine.dispose();
  });

  it('PR-6: publishes one frozen SolvedEpisodeSnapshot atom with per-track ReplayHeaderV2 metadata and derives bundle/tracks/lastCommittedInput cleanly', async () => {
    const presetA = BUILTIN_VEHICLE_PRESETS[0]!;
    const presetB = BUILTIN_VEHICLE_PRESETS[1]!;
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        const sampleCount = req.tracks.length >= 2 ? 287 : 12;
        const tracks = req.tracks.map((tr, idx) => {
          const trackInput: PhysicsInputV1 = {
            vehicle: tr.vehicle,
            setup: tr.setup,
            boundary: req.boundary,
            excitation: req.excitation,
            ...(req.driver ? { driver: req.driver } : {}),
          };
          return {
            id: tr.id,
            label: tr.label,
            sampleCount,
            terminationKind: 'settled' as const,
            settlingTimeS: 0.4,
            activeExcitationDurationS: 0.2,
            totalDurationS: (sampleCount - 1) / 100,
            truncatedDistanceM: null,
            divergedAtSample: null,
            failureReason: null,
            geometrySnapshot: compileTrackGeometrySnapshot(trackInput, { includeInputSnapshot: true }),
            staticFeatures: null,
            summary: null,
            inputHash: String(idx + 1).repeat(64),
            framesF64: new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT),
            telemetryF64: new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT),
          };
        });
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 3,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'live-experiment',
            stepHz: req.stepHz,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 87,
            appVersion: '0.14.0',
            seed: req.seed,
            buffer: new ArrayBuffer(64),
            byteOffset: 0,
            byteLength: 64,
            tracks,
          },
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      decodeReplay: vi.fn(),
    };

    const machine = createPhysicsMachine({ episodeHost: host, seed: 7 });
    expect(machine.solvedSnapshot()).toBeNull();
    expect(machine.bundle()).toBeNull();
    expect(machine.tracks()).toEqual([]);
    expect(machine.lastCommittedInput()).toBeNull();

    const singleCommit = machine.patchSetup({ torsionRateF: 1775 });
    await singleCommit.solvePromise;
    const singleSnap = machine.solvedSnapshot();
    expect(singleSnap).not.toBeNull();
    expect(Object.isFrozen(singleSnap)).toBe(true);
    expect(Object.isFrozen(singleSnap!.trackHeaders)).toBe(true);
    expect(singleSnap!.episodeEpoch).toBe(singleCommit.episodeEpoch);
    expect(singleSnap!.seed).toBe(7);
    expect(singleSnap!.stepHz).toBe(500);
    expect(singleSnap!.inputHash).toBe('1'.repeat(64));
    expect(singleSnap!.bundle).toBe(machine.bundle());
    expect(singleSnap!.bundle.tracks).toBe(machine.tracks());
    expect(singleSnap!.solvedInput).toBe(machine.lastCommittedInput());
    expect(singleSnap!.trackHeaders.primary?.appVersion).toBe('0.14.0');
    expect(singleSnap!.trackHeaders.primary?.input.setup.torsionRateF).toBe(1775);

    const compareCommit = machine.setCompareTracks([
      { id: presetA.id, label: presetA.name, vehicle: presetA.vehicle, setup: presetA.setup },
      { id: presetB.id, label: presetB.name, vehicle: presetB.vehicle, setup: presetB.setup },
    ]);
    await compareCommit.solvePromise;
    const compareSnap = machine.solvedSnapshot();
    expect(compareSnap).not.toBeNull();
    expect(Object.keys(compareSnap!.trackHeaders).sort()).toEqual([presetA.id, presetB.id].sort());
    expect(compareSnap!.trackHeaders[presetA.id]?.sampleCount).toBe(287);
    expect(compareSnap!.trackHeaders[presetA.id]?.inputHash).toBe('1'.repeat(64));
    expect(compareSnap!.trackHeaders[presetB.id]?.sampleCount).toBe(287);
    expect(compareSnap!.trackHeaders[presetB.id]?.inputHash).toBe('2'.repeat(64));
    expect(compareSnap!.trackHeaders[presetB.id]?.input.setup.torsionRateF).toBe(
      presetB.setup.torsionRateF,
    );

    const importedBundle = makeSyntheticBundle({
      episodeEpoch: 42,
      sampleCount: 15,
      mode: 'dynamic',
      input: {
        vehicle: presetB.vehicle,
        setup: presetB.setup,
        boundary: machine.boundary(),
        excitation: machine.excitation(),
        driver: machine.driver(),
      },
    });
    machine.loadImportedEpisode(
      { ...importedBundle, sourceKind: 'imported-file' },
      { fileName: 'snap.fs01replay' },
    );
    const importedSnap = machine.solvedSnapshot();
    expect(importedSnap).not.toBeNull();
    expect(Object.isFrozen(importedSnap)).toBe(true);
    expect(importedSnap!.bundle.tracks[0]?.sampleCount).toBe(15);
    expect(importedSnap!.trackHeaders.primary?.sampleCount).toBe(15);
    expect(machine.bundle()).toBe(importedSnap!.bundle);
    machine.dispose();
  });
});

describe('PR-4: WEB-02/03/05a/05b/06/09 state machine remediation', () => {
  const flushMicrotasks = async (turns = 8): Promise<void> => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  };

  const makeAbortError = (): Error => {
    const err = new Error('Backend preempted');
    err.name = 'AbortError';
    return err;
  };

  it('WEB-02: recovers from same-stage1Key backend preemption and settles isFeasibilityScanning to false after at most one retry', async () => {
    const pointQueue: Array<{
      revision: number;
      resolve: (report: FeasibilityReportV1) => void;
    }> = [];
    const scanQueue: Array<{
      revision: number;
      ranges: readonly ParameterRangeSpecV1[];
      signal: AbortSignal;
      resolve: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
      reject: (err: unknown) => void;
    }> = [];

    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: (req) =>
          new Promise<FeasibilityReportV1>((resolve) => {
            pointQueue.push({ revision: req.revision, resolve });
          }),
        scanPlantSlices: (req) =>
          new Promise<readonly ParameterFeasibilitySliceV1[]>((resolve, reject) => {
            scanQueue.push({
              revision: req.revision,
              ranges: req.ranges,
              signal: req.signal,
              resolve,
              reject,
            });
          }),
      },
      parameterRanges: buildFeasibilityRanges({
        paths: ['setup.torsionRateF', 'setup.aeroLevel'],
      }),
    });

    machine.commitInput(machine.input());
    expect(pointQueue).toHaveLength(1);
    const firstPoint = pointQueue.shift()!;
    firstPoint.resolve({ feasible: true, violations: [], slices: [] });
    await flushMicrotasks();

    expect(scanQueue).toHaveLength(1);
    const scan1 = scanQueue[0]!;
    expect(scan1.revision).toBeGreaterThan(firstPoint.revision);
    expect(machine.isFeasibilityScanning()).toBe(true);

    const presetA = BUILTIN_VEHICLE_PRESETS[0]!;
    const presetB = BUILTIN_VEHICLE_PRESETS[1]!;
    machine.setCompareTracks([
      { id: presetA.id, label: presetA.name, vehicle: presetA.vehicle, setup: presetA.setup },
      { id: presetB.id, label: presetB.name, vehicle: presetB.vehicle, setup: presetB.setup },
    ]);
    await flushMicrotasks();
    expect(pointQueue.length).toBeGreaterThanOrEqual(1);
    const comparePoint = pointQueue.shift()!;
    expect(comparePoint.revision).toBeGreaterThan(scan1.revision);
    comparePoint.resolve({ feasible: true, violations: [], slices: [] });
    await flushMicrotasks();
    while (pointQueue.length > 0) {
      pointQueue.shift()!.resolve({ feasible: true, violations: [], slices: [] });
      await flushMicrotasks();
    }

    expect(scanQueue).toHaveLength(2);
    expect(scan1.signal.aborted).toBe(true);
    const scan2 = scanQueue[1]!;
    expect(scan2.revision).toBeGreaterThan(comparePoint.revision);
    expect(scan2.signal.aborted).toBe(false);

    scan2.reject(makeAbortError());
    await flushMicrotasks();

    expect(scanQueue).toHaveLength(3);
    const scan3 = scanQueue[2]!;
    expect(scan3.revision).toBeGreaterThan(scan2.revision);
    expect(machine.isFeasibilityScanning()).toBe(true);

    scan3.reject(makeAbortError());
    await flushMicrotasks();

    expect(scanQueue).toHaveLength(3);
    expect(machine.isFeasibilityScanning()).toBe(false);
    machine.dispose();
  });

  it('WEB-03: enforces O(1) 1D-slice precheck, setPlantPointSyncEvaluator, and non-mutating atomic tryApplySetupPatch', async () => {
    let allowPointFeasible = true;
    let solveShouldFail = false;
    const scanSpy = vi.fn(async (req: {
      readonly ranges: readonly ParameterRangeSpecV1[];
    }): Promise<readonly ParameterFeasibilitySliceV1[]> =>
      req.ranges.map((r) => ({
        path: r.path,
        intervals: r.path === 'setup.torsionRateF' ? [[1000, 2000]] : [[r.min, r.max]],
        bestApproachValue: 1500,
        minViolationMargin: 0,
      })),
    );
    const checkSpy = vi.fn(async (): Promise<FeasibilityReportV1> =>
      allowPointFeasible
        ? { feasible: true, violations: [], slices: [] }
        : {
            feasible: false,
            violations: [
              {
                id: 'plant.assembly_closure',
                margin: 0.03,
                unit: 'm',
                message: 'Hardware infeasible',
                involvedPaths: ['setup.torsionRateF', 'setup.torsionRateR'],
              },
            ],
            slices: [],
          },
    );
    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => {
      if (solveShouldFail) {
        throw new ProtocolException('E_INFEASIBLE', 'trim unreachable for candidate cell');
      }
      return {
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: makeSyntheticBundle({
          episodeEpoch: req.episodeEpoch,
          sampleCount: 1,
          input: {
            vehicle: req.tracks[0]!.vehicle,
            setup: req.tracks[0]!.setup,
            boundary: req.boundary,
            excitation: req.excitation,
            ...(req.driver ? { driver: req.driver } : {}),
          },
        }),
      };
    });
    const suspendedEvents: boolean[] = [];

    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: checkSpy,
        scanPlantSlices: scanSpy,
      },
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      parameterRanges: buildFeasibilityRanges({
        paths: ['setup.torsionRateF', 'setup.torsionRateR'],
      }),
      onSuspendedChange: (s) => suspendedEvents.push(s),
    });

    await machine.commitInput(machine.input()).solvePromise;
    await flushMicrotasks();

    const syncEvalSpy = vi.fn((): FeasibilityReportV1 => ({
      feasible: true,
      violations: [],
      slices: [],
    }));
    machine.setPlantPointSyncEvaluator(syncEvalSpy);

    expect(machine.canApplySetupPatch({ torsionRateF: 2500 })).toBe(false);
    expect(syncEvalSpy).toHaveBeenCalledTimes(0);

    expect(machine.canApplySetupPatch({ torsionRateF: 1600, torsionRateR: 1900 })).toBe(true);
    expect(syncEvalSpy).toHaveBeenCalledTimes(1);

    machine.setPlantPointSyncEvaluator(null);

    const origF = machine.setup().torsionRateF;
    const origR = machine.setup().torsionRateR;
    const origEpoch = machine.episodeEpoch();
    const scanCallsBefore = scanSpy.mock.calls.length;
    const listenerSnapshots: Array<{ f: number; suspended: boolean; status: string }> = [];
    const unsubscribe = machine.subscribe((snap) => {
      listenerSnapshots.push({
        f: snap.input.setup.torsionRateF,
        suspended: snap.suspended,
        status: snap.status,
      });
    });

    allowPointFeasible = false;
    const rejectedByPlant = await machine.tryApplySetupPatch({
      torsionRateF: 1750,
      torsionRateR: 2050,
    });
    expect(rejectedByPlant).toBe(false);
    expect(machine.setup().torsionRateF).toBe(origF);
    expect(machine.setup().torsionRateR).toBe(origR);
    expect(machine.suspended()).toBe(false);
    expect(machine.episodeEpoch()).toBe(origEpoch);
    expect(scanSpy.mock.calls.length).toBe(scanCallsBefore);
    expect(suspendedEvents).toEqual([]);
    expect(listenerSnapshots).toEqual([]);

    allowPointFeasible = true;
    solveShouldFail = true;
    const rejectedBySolve = await machine.tryApplySetupPatch({
      torsionRateF: 1760,
      torsionRateR: 2060,
    });
    expect(rejectedBySolve).toBe(false);
    expect(machine.setup().torsionRateF).toBe(origF);
    expect(machine.setup().torsionRateR).toBe(origR);
    expect(machine.suspended()).toBe(false);
    expect(machine.status()).toBe('ready');
    expect(machine.episodeEpoch()).toBe(origEpoch);
    expect(scanSpy.mock.calls.length).toBe(scanCallsBefore);
    expect(suspendedEvents).toEqual([]);
    expect(listenerSnapshots).toEqual([]);

    solveShouldFail = false;
    const applied = await machine.tryApplySetupPatch({
      torsionRateF: 1770,
      torsionRateR: 2070,
    });
    expect(applied).toBe(true);
    expect(machine.setup().torsionRateF).toBe(1770);
    expect(machine.setup().torsionRateR).toBe(2070);
    expect(machine.suspended()).toBe(false);
    expect(machine.status()).toBe('ready');
    expect(machine.solvedSnapshot()?.solvedInput.setup.torsionRateF).toBe(1770);
    expect(listenerSnapshots[0]).toEqual({ f: 1770, suspended: false, status: 'ready' });
    await flushMicrotasks();
    expect(machine.isFeasibilityScanning()).toBe(false);

    unsubscribe();
    machine.dispose();
  });

  it('WEB-05a: writes completed slices back to lastCommitted.report and merges/restarts incomplete slices on cancelActiveSolve rollback', async () => {
    const scanReqs: Array<{
      ranges: readonly ParameterRangeSpecV1[];
      onSliceBatch?: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
      resolve: (slices: readonly ParameterFeasibilitySliceV1[]) => void;
    }> = [];
    const solveReqs: Array<{
      req: EpisodeSolveRequest;
      resolve: (res: EpisodeSolveHostResult) => void;
    }> = [];

    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: async () => ({ feasible: true, violations: [], slices: [] }),
        scanPlantSlices: (req) =>
          new Promise<readonly ParameterFeasibilitySliceV1[]>((resolve) => {
            scanReqs.push({
              ranges: req.ranges,
              ...(req.onSliceBatch ? { onSliceBatch: req.onSliceBatch } : {}),
              resolve,
            });
          }),
      },
      episodeHost: {
        backendKind: 'custom',
        solve: (req) =>
          new Promise<EpisodeSolveHostResult>((resolve) => {
            solveReqs.push({ req, resolve });
          }),
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      parameterRanges: buildFeasibilityRanges({
        paths: ['setup.torsionRateF', 'setup.torsionRateR'],
      }),
    });

    const firstCommit = machine.commitInput(machine.input());
    await flushMicrotasks();
    expect(solveReqs).toHaveLength(1);
    expect(scanReqs).toHaveLength(1);

    const solve1 = solveReqs.shift()!;
    solve1.resolve({
      episodeEpoch: solve1.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticBundle({
        episodeEpoch: solve1.req.episodeEpoch,
        sampleCount: 1,
        input: firstCommit.input,
      }),
    });
    await firstCommit.solvePromise;

    const sliceF: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateF',
      intervals: [[900, 2600]],
      bestApproachValue: 1600,
      minViolationMargin: 0,
    };
    scanReqs[0]!.onSliceBatch?.([sliceF]);
    expect(machine.getSliceForPath('setup.torsionRateF')).toEqual(sliceF);
    expect(machine.getSliceForPath('setup.torsionRateR')).toBeNull();

    const secondCommit = machine.patchSetup({ torsionRateF: 2100 });
    await flushMicrotasks();
    expect(solveReqs).toHaveLength(1);

    await machine.cancelActiveSolve();
    await flushMicrotasks();

    expect(machine.setup().torsionRateF).toBe(firstCommit.input.setup.torsionRateF);
    expect(machine.getSliceForPath('setup.torsionRateF')).toEqual(sliceF);
    expect(machine.isFeasibilityScanning()).toBe(true);
    expect(scanReqs.length).toBeGreaterThanOrEqual(2);

    const resumedScan = scanReqs[scanReqs.length - 1]!;
    expect(resumedScan.ranges.map((r) => r.path)).toEqual(['setup.torsionRateR']);
    const sliceR: ParameterFeasibilitySliceV1 = {
      path: 'setup.torsionRateR',
      intervals: [[1100, 2900]],
      bestApproachValue: 1800,
      minViolationMargin: 0,
    };
    resumedScan.resolve([sliceR]);
    await flushMicrotasks();

    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.getSliceForPath('setup.torsionRateF')).toEqual(sliceF);
    expect(machine.getSliceForPath('setup.torsionRateR')).toEqual(sliceR);

    void secondCommit.solvePromise;
    machine.dispose();
  });

  it('WEB-05b: keeps suspended=true across async checkPlantPoint without overlay flicker and keeps failed slices null', async () => {
    const pointQueue: Array<{
      input: PhysicsInputV1;
      resolve: (report: FeasibilityReportV1) => void;
    }> = [];
    const suspendedEvents: boolean[] = [];

    const machine = createPhysicsMachine({
      asyncFeasibility: {
        checkPlantPoint: (req) =>
          new Promise<FeasibilityReportV1>((resolve) => {
            pointQueue.push({ input: req.input, resolve });
          }),
        scanPlantSlices: async () => {
          throw new ProtocolException('E_INTERNAL', 'slice scanner failure');
        },
      },
      parameterRanges: buildFeasibilityRanges({
        paths: ['setup.rodLengthDeltaMmF', 'setup.torsionRateF'],
      }),
      onSuspendedChange: (s) => suspendedEvents.push(s),
    });

    const bad1 = machine.patchSetup({ rodLengthDeltaMmF: 10 });
    pointQueue.shift()!.resolve({
      feasible: false,
      violations: [
        {
          id: 'plant.assembly_closure',
          margin: 0.02,
          unit: 'm',
          message: 'Bad 1',
          involvedPaths: ['setup.rodLengthDeltaMmF'],
        },
      ],
      slices: [],
    });
    await bad1.solvePromise;
    await flushMicrotasks();

    expect(machine.suspended()).toBe(true);
    expect(suspendedEvents).toEqual([true]);
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.getSliceForPath('setup.rodLengthDeltaMmF')).toBeNull();
    expect(machine.getSliceForPath('setup.torsionRateF')).toBeNull();

    const bad2 = machine.patchSetup({ rodLengthDeltaMmF: 11 });
    expect(bad2.suspended).toBe(true);
    expect(machine.suspended()).toBe(true);
    expect(suspendedEvents).toEqual([true]);

    pointQueue.shift()!.resolve({
      feasible: false,
      violations: [
        {
          id: 'plant.assembly_closure',
          margin: 0.03,
          unit: 'm',
          message: 'Bad 2',
          involvedPaths: ['setup.rodLengthDeltaMmF'],
        },
      ],
      slices: [],
    });
    await bad2.solvePromise;
    await flushMicrotasks();
    expect(machine.suspended()).toBe(true);
    expect(suspendedEvents).toEqual([true]);

    const recover = machine.patchSetup({ rodLengthDeltaMmF: 0 });
    expect(recover.suspended).toBe(true);
    expect(machine.suspended()).toBe(true);
    expect(suspendedEvents).toEqual([true]);

    pointQueue.shift()!.resolve({ feasible: true, violations: [], slices: [] });
    await recover.solvePromise;
    await flushMicrotasks();
    expect(machine.suspended()).toBe(false);
    expect(suspendedEvents).toEqual([true, false]);
    expect(machine.isFeasibilityScanning()).toBe(false);
    expect(machine.getSliceForPath('setup.rodLengthDeltaMmF')).toBeNull();
    machine.dispose();
  });

  it('WEB-06: passes (input, stepHz, seed) to SynchronousInputHashEvaluator, computes SHA-256 after solve, and prefers authoritative track hash in compare mode', async () => {
    const hashCalls: Array<{ stepHz: number | undefined; seed: number | undefined }> = [];
    let bindingsLoaded = false;
    const trueSingleHash = 'a1'.repeat(32);

    const webMachine = createPhysicsMachine({
      stepHz: 1000,
      seed: 42,
      computeInputHash: (_inp, sHz, sd) => {
        hashCalls.push({ stepHz: sHz, seed: sd });
        return bindingsLoaded ? trueSingleHash : '';
      },
      episodeHost: {
        backendKind: 'wasm',
        async solve(req) {
          bindingsLoaded = true;
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: {
              ...makeSyntheticBundle({ episodeEpoch: req.episodeEpoch, sampleCount: 1 }),
              stepHz: req.stepHz,
              seed: req.seed,
            },
          };
        },
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });

    const webCommit = webMachine.commitInput(webMachine.input(), { forceSolve: true });
    await webCommit.solvePromise;

    expect(webMachine.solvedSnapshot()?.inputHash).toBe(trueSingleHash);
    expect(hashCalls.some((c) => c.stepHz === 1000 && c.seed === 42)).toBe(true);
    webMachine.dispose();

    const presetA = BUILTIN_VEHICLE_PRESETS[0]!;
    const presetB = BUILTIN_VEHICLE_PRESETS[1]!;
    const authHashA = 'b2'.repeat(32);
    const authHashB = 'c3'.repeat(32);
    const tauriCompareMachine = createPhysicsMachine({
      computeInputHash: null,
      episodeHost: {
        backendKind: 'tauri',
        async solve(req) {
          const base = makeSyntheticBundle({
            episodeEpoch: req.episodeEpoch,
            sampleCount: 1,
            trackCount: req.tracks.length,
          });
          const tracks = req.tracks.map((tr, idx) => ({
            ...base.tracks[idx]!,
            id: tr.id,
            label: tr.label,
            geometrySnapshot: compileTrackGeometrySnapshot(
              {
                vehicle: tr.vehicle,
                setup: tr.setup,
                boundary: req.boundary,
                excitation: req.excitation,
                ...(req.driver ? { driver: req.driver } : {}),
              },
              { includeInputSnapshot: true },
            ),
            inputHash: idx === 0 ? authHashA : authHashB,
          }));
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: { ...base, tracks },
          };
        },
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });

    const cmpCommit = tauriCompareMachine.setCompareTracks([
      { id: presetA.id, label: presetA.name, vehicle: presetA.vehicle, setup: presetA.setup },
      { id: presetB.id, label: presetB.name, vehicle: presetB.vehicle, setup: presetB.setup },
    ]);
    await cmpCommit.solvePromise;
    expect(tauriCompareMachine.solvedSnapshot()?.inputHash).toBe(authHashA);
    tauriCompareMachine.dispose();
  });

  it('WEB-09: preserves lastCustomDriverParams across mode switches and normalizes non-custom params for cache equivalence', async () => {
    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticBundle({ episodeEpoch: req.episodeEpoch, sampleCount: 1 }),
    }));
    const machine = createPhysicsMachine({
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });

    await machine.commitInput(machine.input(), { forceSolve: true }).solvePromise;
    expect(solveSpy).toHaveBeenCalledTimes(1);

    await machine.setDriverMode('f1_benchmark').solvePromise;
    expect(solveSpy).toHaveBeenCalledTimes(2);
    expect(machine.driver().params).toEqual(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS);

    await machine.patchDriverParams({
      actuatorLagS: 0.14,
      previewTimeS: 0.44,
      yawDampingRatio: 1.15,
    }).solvePromise;
    expect(solveSpy).toHaveBeenCalledTimes(3);
    expect(machine.driver().mode).toBe('custom');
    expect(machine.driver().params.actuatorLagS).toBeCloseTo(0.14, 6);

    const backToF1 = machine.setDriverMode('f1_benchmark');
    expect(backToF1.fromCache).toBe(true);
    expect(solveSpy).toHaveBeenCalledTimes(3);
    expect(machine.driver().mode).toBe('f1_benchmark');
    expect(machine.driver().params).toEqual(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS);

    const backToOpen = machine.setDriverMode('open_loop_hold');
    expect(backToOpen.fromCache).toBe(true);
    expect(solveSpy).toHaveBeenCalledTimes(3);
    expect(machine.driver().params).toEqual(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS);

    const backToCustom = machine.setDriverMode('custom');
    expect(backToCustom.fromCache).toBe(true);
    expect(solveSpy).toHaveBeenCalledTimes(3);
    expect(machine.driver().mode).toBe('custom');
    expect(machine.driver().params.actuatorLagS).toBeCloseTo(0.14, 6);
    expect(machine.driver().params.previewTimeS).toBeCloseTo(0.44, 6);
    expect(machine.driver().params.yawDampingRatio).toBeCloseTo(1.15, 6);

    expect(
      areDriverSpecsEqual(
        { mode: 'f1_benchmark', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, actuatorLagS: 0.14 } },
        { mode: 'f1_benchmark', params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS },
      ),
    ).toBe(true);
    machine.dispose();
  });
});
