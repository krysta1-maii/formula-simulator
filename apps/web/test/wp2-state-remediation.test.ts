import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  validatePhysicsInput,
  type EpisodeBundleV2,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PiecewiseCurveV1,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../../packages/protocol/src/telemetry-ring';
import { createWorkstationStore } from '../src/app/composition/workstation';
import {
  clampToProductEnvelope,
  createPhysicsMachine,
} from '../src/domain/machines';
import type { StorageLike } from '../src/domain/persistence/storage';
import type {
  EpisodeSolveHostOptions,
  EpisodeSolveHostResult,
  EpisodeSolverHost,
} from '../src/domain/ports/episode-solver';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  applyWheelDispatch,
  computeExperimentFingerprint,
  computeVehicleKeySummary,
  deleteExcitationPreset,
  deleteVehiclePreset,
  diffModifiedSubsystems,
  exportExcitationPresetJson,
  exportVehiclePresetJson,
  extractDepartureFromTelemetryWords,
  formatTerminationLabel,
  importExcitationPresetJson,
  importVehiclePresetJson,
  invertPiecewiseCurve,
  isCornerEditableForDispatch,
  loadExcitationPresetLibrary,
  loadVehiclePresetLibrary,
  matchExcitationPresetId,
  matchVehiclePresetId,
  reconcileDepartureKeypoints,
  resetSubsystemToBaseline,
  resolveEditableCornerForDispatch,
  resolvePostSolveCursor,
  saveExcitationPreset,
  saveVehiclePreset,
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

describe('v0.11.0 workstation domain helpers, preset library CRUD, and episode diagnostics', () => {
  it('supports vehicle & excitation preset CRUD, JSON round-trip, and exact field-by-field alignment', () => {
    const storage = new MemoryStorage();
    const vehLoaded = loadVehiclePresetLibrary(storage);
    expect(vehLoaded.presets).toHaveLength(BUILTIN_VEHICLE_PRESETS.length);

    const base = createDefaultPhysicsInputV1();
    expect(matchVehiclePresetId(base.vehicle, base.setup, vehLoaded.presets)).toBe(
      'builtin-standard-2026',
    );

    const customSetup = { ...base.setup, torsionRateF: 1995, brakeBias: 59.5 };
    expect(matchVehiclePresetId(base.vehicle, customSetup, vehLoaded.presets)).toBeNull();

    const saved = saveVehiclePreset(
      vehLoaded.presets,
      { name: 'Monaco Spec', vehicle: base.vehicle, setup: customSetup },
      storage,
    );
    expect(saved.result.persisted).toBe(true);
    expect(matchVehiclePresetId(base.vehicle, customSetup, saved.presets)).toBe(
      saved.result.preset.id,
    );

    const exportedJson = exportVehiclePresetJson(saved.result.preset);
    const reimported = importVehiclePresetJson(vehLoaded.presets, exportedJson, storage);
    expect(reimported.result.preset.setup.torsionRateF).toBe(1995);

    const delBuiltin = deleteVehiclePreset(saved.presets, 'builtin-standard-2026', storage);
    expect(delBuiltin.result.deleted).toBe(false);
    const delUser = deleteVehiclePreset(saved.presets, saved.result.preset.id, storage);
    expect(delUser.result.deleted).toBe(true);

    const excLoaded = loadExcitationPresetLibrary(storage);
    expect(excLoaded.presets).toHaveLength(BUILTIN_EXCITATION_PRESETS.length);
    const firstExc = BUILTIN_EXCITATION_PRESETS[0]!;
    expect(
      matchExcitationPresetId(firstExc.boundary, firstExc.excitation, excLoaded.presets),
    ).toBe(firstExc.id);

    const savedExc = saveExcitationPreset(
      excLoaded.presets,
      {
        name: 'Custom Brake',
        boundary: { ...firstExc.boundary, speedKph: 220 },
        excitation: firstExc.excitation,
      },
      storage,
    );
    expect(savedExc.result.persisted).toBe(true);
    const excJson = exportExcitationPresetJson(savedExc.result.preset);
    const excImp = importExcitationPresetJson(excLoaded.presets, excJson, storage);
    expect(excImp.result.preset.boundary.speedKph).toBe(220);
    expect(deleteExcitationPreset(savedExc.presets, savedExc.result.preset.id, storage).result.deleted).toBe(
      true,
    );
  });

  it('computes subsystem diffs, resets subsystems to baseline, and dispatches wheel curves cleanly', () => {
    const base = createDefaultPhysicsInputV1();
    const modified = {
      vehicle: base.vehicle,
      setup: { ...base.setup, torsionRateF: 2100, aeroLevel: 85 },
    };
    const mods = diffModifiedSubsystems(modified);
    expect(mods).toContain('frontTorsion');
    expect(mods).toContain('aeroWings');

    const summary = computeVehicleKeySummary(modified, null);
    expect(summary.activeModCount).toBe(2);

    const resetFront = resetSubsystemToBaseline('frontTorsion', modified);
    expect(resetFront.setup.torsionRateF).toBe(base.setup.torsionRateF);
    expect(resetFront.setup.aeroLevel).toBe(85);

    const curve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1, y: 20 },
      ],
      segments: [{ kind: 'bump', amplitude: 15 }],
      clampOutside: true,
    };
    const inv = invertPiecewiseCurve(curve, 0, [-100, 100]);
    expect(inv.keyframes[1]?.y).toBe(-20);
    expect(inv.segments[0]?.amplitude).toBe(-15);

    const anti = applyWheelDispatch(curve, 'antiPhase', 0, [-100, 100]);
    expect(anti[0]?.keyframes[1]?.y).toBe(20);
    expect(anti[1]?.keyframes[1]?.y).toBe(-20);

    expect(isCornerEditableForDispatch(0, 'left')).toBe(true);
    expect(isCornerEditableForDispatch(1, 'left')).toBe(false);
    expect(resolveEditableCornerForDispatch(1, 'left')).toBe(0);
    expect(resolveEditableCornerForDispatch(0, 'right')).toBe(1);
  });

  it('extracts departure diagnostics, formats termination labels, fingerprints experiments, and resolves post-solve cursor', () => {
    const words = new Float64Array(10 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < 10; i += 1) {
      const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      words[base + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
      words[base + TELEMETRY_SAMPLE_V6_OFFSETS.pos_x_m] = i * 0.5;
      if (i === 4) {
        words[base + TELEMETRY_SAMPLE_V6_OFFSETS.flags] = encodeTelemetrySampleFlags({
          departureKind: 'wheel_lockup',
          lockWheel: 'FL',
        });
      }
    }
    const diag = extractDepartureFromTelemetryWords(words, 10, 100);
    expect(diag.kind).toBe('wheel_lockup');
    expect(diag.wheel).toBe('FL');
    expect(diag.triggerTimeS).toBeCloseTo(0.04, 6);

    const flags = reconcileDepartureKeypoints([], diag, 10, 100);
    expect(flags).toHaveLength(1);
    expect(flags[0]?.kind).toBe('departure');
    expect(flags[0]?.sampleIndex).toBe(4);

    expect(formatTerminationLabel('settled', 0.42)).toContain('0.42s');
    expect(formatTerminationLabel('departed_cutoff', null)).toBe('失控终止');
    expect(formatTerminationLabel('unsettled_tail_cap', null)).toContain('未收敛');

    const input = createDefaultPhysicsInputV1();
    const fp = computeExperimentFingerprint({
      tracks: [{ id: 'primary', label: 'A', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: null,
      stepHz: 500,
      seed: 0,
    });
    expect(fp.length).toBeGreaterThan(20);

    const collapsed = resolvePostSolveCursor({
      episodeMode: 'steady_trim',
      sampleCount: 1,
      sampleHz: 100,
      totalDurationS: 0,
      prevMode: 'playing',
      prevCursorTimeS: 1.2,
      loop: false,
      resetCursor: false,
    });
    expect(collapsed).toEqual({ cursorTimeS: 0, cursorSampleIndex: 0, mode: 'paused' });

    const preserved = resolvePostSolveCursor({
      episodeMode: 'dynamic',
      sampleCount: 101,
      sampleHz: 100,
      totalDurationS: 1.0,
      prevMode: 'paused',
      prevCursorTimeS: 2.5,
      loop: false,
      resetCursor: false,
    });
    expect(preserved).toEqual({ cursorTimeS: 1.0, cursorSampleIndex: 100, mode: 'paused' });
  });
});

function makeSyntheticEpisodeBundle(params: {
  episodeEpoch: number;
  sourceKind?: 'live-experiment' | 'imported-file';
  mode?: 'steady_trim' | 'dynamic';
  tracks: ReadonlyArray<{
    id: string;
    label: string;
    sampleCount: number;
    loadValue: number;
    divergedAtSample?: number | null;
    terminationKind?: 'steady_point' | 'settled' | 'departed_cutoff' | 'diverged';
    input?: ReturnType<typeof createDefaultPhysicsInputV1>;
  }>;
}): EpisodeBundleV2 {
  const mode = params.mode ?? 'dynamic';
  return {
    version: 2,
    episodeEpoch: params.episodeEpoch,
    mode,
    sourceKind: params.sourceKind ?? 'live-experiment',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks: params.tracks.map((tr) => {
      const framesF64 = new Float64Array(tr.sampleCount * FRAME_PAIR_WORD_COUNT);
      const telemetryF64 = new Float64Array(tr.sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
      for (let i = 0; i < tr.sampleCount; i += 1) {
        const fBase = i * FRAME_PAIR_WORD_COUNT;
        framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
        framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
        framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
        const tBase = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
        telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
        telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
        telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.loads] = tr.loadValue + i;
      }
      const input = tr.input ?? createDefaultPhysicsInputV1();
      return {
        id: tr.id,
        label: tr.label,
        sampleCount: tr.sampleCount,
        terminationKind: tr.terminationKind ?? (mode === 'steady_trim' ? 'steady_point' : 'settled'),
        settlingTimeS: mode === 'steady_trim' ? null : 0.25,
        activeExcitationDurationS: mode === 'steady_trim' ? 0 : Math.min(0.5, (tr.sampleCount - 1) * 0.01),
        totalDurationS: mode === 'steady_trim' ? 0 : (tr.sampleCount - 1) * 0.01,
        truncatedDistanceM: null,
        divergedAtSample: tr.divergedAtSample ?? null,
        failureReason: tr.divergedAtSample != null ? 'numeric divergence' : null,
        geometrySnapshot: compileTrackGeometrySnapshot(input, { includeInputSnapshot: true }),
        staticFeatures: null,
        summary: null,
        framesF64,
        telemetryF64,
      };
    }),
  };
}

function makeChunkTelemetryWords(startSample: number, count: number, baseLoad: number): ArrayBuffer {
  const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let i = 0; i < count; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const sampleIdx = startSample + i;
    words[base + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = sampleIdx + 1;
    words[base + TELEMETRY_SAMPLE_V6_OFFSETS.t] = sampleIdx * 0.01;
    words[base + TELEMETRY_SAMPLE_V6_OFFSETS.loads] = baseLoad + sampleIdx;
  }
  return words.buffer;
}

describe('v0.11.1 WP-2 behavioral regressions (SIM-02, STATE-01, STATE-03, RT-06, RT-07, V-P1-13)', () => {
  const disposables: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (disposables.length > 0) {
      await disposables.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it('SIM-02 / V-P1-06: antiPhase editing on FR/RR via workstation preserves right sign and mirrors left', async () => {
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: {
        backendKind: 'custom',
        evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeSyntheticEpisodeBundle({
            episodeEpoch: req.episodeEpoch,
            mode: req.excitation ? 'dynamic' : 'steady_trim',
            tracks: [{ id: 'primary', label: 'Primary', sampleCount: req.excitation ? 20 : 1, loadValue: 2000 }],
          }),
        }),
        cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    disposables.push(() => store.dispose());

    await store.boot();
    store.excitationTabs.openDimension('road');
    store.excitationTabs.setRoadDispatchMode('antiPhase');

    const rightRoadCurve: PiecewiseCurveV1 = {
      keyframes: [{ x: 0, y: 0 }, { x: 0.5, y: -12 }, { x: 1.0, y: 0 }],
      segments: [{ kind: 'linear' }, { kind: 'linear' }],
      clampOutside: true,
    };
    store.excitationTabs.setCurve({ dimension: 'road', corner: 1 }, rightRoadCurve);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })?.keyframes[1]?.y).toBe(-12);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 3 })?.keyframes[1]?.y).toBe(-12);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })?.keyframes[1]?.y).toBe(12);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 2 })?.keyframes[1]?.y).toBe(12);

    store.excitationTabs.moveKeyframe({ dimension: 'road', corner: 3 }, 1, 0.5, -18);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 3 })?.keyframes[1]?.y).toBe(-18);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })?.keyframes[1]?.y).toBe(-18);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })?.keyframes[1]?.y).toBe(18);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 2 })?.keyframes[1]?.y).toBe(18);

    store.excitationTabs.setSegment({ dimension: 'road', corner: 1 }, 0, { kind: 'bump', amplitude: -15 });
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 1 })?.segments[0]?.amplitude).toBe(-15);
    expect(store.excitationTabs.getCurve({ dimension: 'road', corner: 0 })?.segments[0]?.amplitude).toBe(15);

    store.excitationTabs.openDimension('grip');
    store.excitationTabs.setGripDispatchMode('antiPhase');
    const rightGripCurve: PiecewiseCurveV1 = {
      keyframes: [{ x: 0, y: 1.0 }, { x: 0.5, y: 0.6 }, { x: 1.0, y: 1.0 }],
      segments: [{ kind: 'linear' }, { kind: 'linear' }],
      clampOutside: true,
    };
    store.excitationTabs.setCurve({ dimension: 'grip', corner: 3 }, rightGripCurve);
    expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 3 })?.keyframes[1]?.y).toBeCloseTo(0.6, 8);
    expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 1 })?.keyframes[1]?.y).toBeCloseTo(0.6, 8);
    expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 0 })?.keyframes[1]?.y).toBeCloseTo(1.4, 8);
    expect(store.excitationTabs.getCurve({ dimension: 'grip', corner: 2 })?.keyframes[1]?.y).toBeCloseTo(1.4, 8);
  });

  it('STATE-01 / V-P1-05: isolates 64-sample streaming progress slices in preview and rolls back on cancel, error, and infeasible preemption', async () => {
    const winObj: Record<string, unknown> = {};
    vi.stubGlobal('window', winObj);

    interface PendingSolve {
      req: EpisodeSolveRequest;
      onProgress: ((chunk: EpisodeProgressChunk) => void) | undefined;
      resolve: (res: EpisodeSolveHostResult) => void;
      reject: (err: Error) => void;
    }
    const pending: PendingSolve[] = [];
    let allowFeasible = true;

    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: (req: FeasibilityEvalRequest): FeasibilityReportV1 => ({
        feasible: allowFeasible,
        violations: allowFeasible
          ? []
          : [{ id: 'trim.test', margin: 1, unit: 'G', message: 'infeasible', involvedPaths: ['boundary.targetLatG'] }],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: allowFeasible ? [[r.min, r.max]] : [],
          bestApproachValue: r.min,
          minViolationMargin: allowFeasible ? 0 : 1,
        })),
      }),
      solve: (req: EpisodeSolveRequest, opts?: EpisodeSolveHostOptions) =>
        new Promise<EpisodeSolveHostResult>((resolve, reject) => {
          pending.push({ req, onProgress: opts?.onProgress, resolve, reject });
        }),
      cancel: vi.fn(async (episodeEpoch: number) => ({ episodeEpoch, cancelled: true })),
      decodeReplay: vi.fn(),
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: host,
      attachGlobals: true,
      autoStart: false,
    });
    disposables.push(() => store.dispose());

    const oscHandle = (winObj.__FS01_OSC__ as {
      getMultiLane: () => {
        isPreviewActive: () => boolean;
        getPreviewEpisodeEpoch: () => number | null;
        getCommittedEpisodeTracks: () => ReadonlyArray<{
          id: string;
          series: { count: number; getFieldAt(index: number, wordOffset: number): number };
        }>;
        getEpisodeTracks: () => ReadonlyArray<{
          id: string;
          series: { count: number; getFieldAt(index: number, wordOffset: number): number };
        }>;
      };
    }).getMultiLane();

    const bootP = store.boot();
    await vi.waitFor(() => expect(pending.length).toBe(1));
    const initialSolve = pending.shift()!;
    initialSolve.resolve({
      episodeEpoch: initialSolve.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticEpisodeBundle({
        episodeEpoch: initialSolve.req.episodeEpoch,
        mode: 'dynamic',
        tracks: [{ id: 'primary', label: 'Committed A', sampleCount: 128, loadValue: 1000 }],
      }),
    });
    await bootP;

    expect(oscHandle.isPreviewActive()).toBe(false);
    expect(oscHandle.getCommittedEpisodeTracks()[0]?.series.count).toBe(128);
    expect(oscHandle.getCommittedEpisodeTracks()[0]?.series.getFieldAt(0, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(1000);

    const exc = createEmptyExcitationFunctions('time_t', 2.0);
    exc.driver = {
      steerDeg: { keyframes: [{ x: 0, y: 0 }, { x: 1, y: 3 }], segments: [{ kind: 'linear' }] },
      throttle: null,
      brake: null,
    };
    const c2 = store.physics.patchExcitation(exc);
    await vi.waitFor(() => expect(pending.length).toBe(1));
    const solve2 = pending.shift()!;

    solve2.onProgress?.({
      episodeEpoch: solve2.req.episodeEpoch,
      trackIndex: 0,
      trackId: 'primary',
      startSampleIndex: 0,
      chunkSampleCount: 64,
      solvedSampleCount: 64,
      totalSampleCount: 128,
      progress: 0.5,
      telemetryBuffer: makeChunkTelemetryWords(0, 64, 5000),
    });
    solve2.onProgress?.({
      episodeEpoch: solve2.req.episodeEpoch,
      trackIndex: 0,
      trackId: 'primary',
      startSampleIndex: 64,
      chunkSampleCount: 64,
      solvedSampleCount: 128,
      totalSampleCount: 128,
      progress: 1.0,
      telemetryBuffer: makeChunkTelemetryWords(64, 64, 5000),
    });

    expect(oscHandle.isPreviewActive()).toBe(true);
    expect(oscHandle.getPreviewEpisodeEpoch()).toBe(solve2.req.episodeEpoch);
    const previewSeries = oscHandle.getEpisodeTracks()[0]!.series;
    expect(previewSeries.getFieldAt(0, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(5000);
    expect(previewSeries.getFieldAt(64, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(5064);
    expect(oscHandle.getCommittedEpisodeTracks()[0]?.series.getFieldAt(0, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(1000);

    await store.physics.cancelSolve();
    expect(oscHandle.isPreviewActive()).toBe(false);
    expect(oscHandle.getEpisodeTracks()[0]?.series.getFieldAt(0, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(1000);
    expect(store.physics.status()).toBe('ready');
    solve2.resolve({ episodeEpoch: solve2.req.episodeEpoch, cancelled: true });
    await c2.solvePromise;

    const c3 = store.physics.patchSetup({ torsionRateF: 1850 });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    const solve3 = pending.shift()!;
    solve3.onProgress?.({
      episodeEpoch: solve3.req.episodeEpoch,
      trackIndex: 0,
      trackId: 'primary',
      startSampleIndex: 0,
      chunkSampleCount: 64,
      solvedSampleCount: 64,
      totalSampleCount: 128,
      progress: 0.5,
      telemetryBuffer: makeChunkTelemetryWords(0, 64, 7000),
    });
    expect(oscHandle.isPreviewActive()).toBe(true);
    solve3.reject(new Error('WASM solver exploded'));
    await c3.solvePromise;
    expect(store.physics.status()).toBe('error');
    expect(store.physics.suspended()).toBe(true);
    expect(oscHandle.isPreviewActive()).toBe(false);
    expect(oscHandle.getEpisodeTracks()[0]?.series.getFieldAt(0, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(1000);

    const c4 = store.physics.patchSetup({ torsionRateF: 1920 });
    await vi.waitFor(() => expect(pending.length).toBe(1));
    const solve4 = pending.shift()!;
    solve4.onProgress?.({
      episodeEpoch: solve4.req.episodeEpoch,
      trackIndex: 0,
      trackId: 'primary',
      startSampleIndex: 0,
      chunkSampleCount: 64,
      solvedSampleCount: 64,
      totalSampleCount: 128,
      progress: 0.5,
      telemetryBuffer: makeChunkTelemetryWords(0, 64, 8000),
    });
    expect(oscHandle.isPreviewActive()).toBe(true);
    allowFeasible = false;
    store.physics.patchBoundary({ speedKph: 200, targetLatG: 4.4 });
    expect(store.physics.status()).toBe('infeasible');
    expect(store.physics.suspended()).toBe(true);
    expect(oscHandle.isPreviewActive()).toBe(false);
    expect(oscHandle.getEpisodeTracks()[0]?.series.getFieldAt(0, TELEMETRY_SAMPLE_V6_OFFSETS.loads)).toBe(1000);
    solve4.resolve({ episodeEpoch: solve4.req.episodeEpoch, cancelled: true });
    await c4.solvePromise;
  });

  it('STATE-03 / V-P1-08: enforces hard domain-layer readonly lock on all PhysicsMachine mutators and preserves liveInputBackup', async () => {
    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeSyntheticEpisodeBundle({
        episodeEpoch: req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [{ id: 'primary', label: 'Live', sampleCount: 1, loadValue: 2500 }],
      }),
    }));

    const machine = createPhysicsMachine({
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });
    disposables.push(() => machine.dispose());

    await machine.patchSetup({ torsionRateF: 1777 }).solvePromise;
    expect(machine.setup().torsionRateF).toBe(1777);

    const importedInput = createDefaultPhysicsInputV1();
    importedInput.setup.torsionRateF = 2444;
    const importedBundle = makeSyntheticEpisodeBundle({
      episodeEpoch: 99,
      sourceKind: 'imported-file',
      mode: 'dynamic',
      tracks: [
        {
          id: 'imported',
          label: 'Imported Clip',
          sampleCount: 40,
          loadValue: 3300,
          divergedAtSample: 35,
          terminationKind: 'diverged',
          input: importedInput,
        },
      ],
    });
    machine.loadImportedEpisode(importedBundle, { fileName: 'lap.fs01replay', input: importedInput });
    expect(machine.sourceKind()).toBe('imported-file');
    expect(machine.status()).toBe('partial_diverged');
    const callsBefore = solveSpy.mock.calls.length;

    const attempt1 = machine.commitInput(createDefaultPhysicsInputV1());
    const attempt2 = machine.patchVehicle({ dryMass: 810 });
    const attempt3 = machine.patchSetup({ torsionRateF: 2000 });
    const attempt4 = machine.patchBoundary({ speedKph: 200 });
    const attempt5 = machine.patchExcitation(null);
    const attempt6 = machine.applyPreset({ setup: BUILTIN_VEHICLE_PRESETS[1]!.setup });
    const attempt7 = machine.loadImportedInput(createDefaultPhysicsInputV1());
    const attempt8 = machine.setCompareTracks([
      { id: 'a', label: 'A', vehicle: BUILTIN_VEHICLE_PRESETS[0]!.vehicle, setup: BUILTIN_VEHICLE_PRESETS[0]!.setup },
      { id: 'b', label: 'B', vehicle: BUILTIN_VEHICLE_PRESETS[1]!.vehicle, setup: BUILTIN_VEHICLE_PRESETS[1]!.setup },
    ]);
    machine.setFeasibilityEvaluator(() => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }), {
      reevaluate: true,
    });

    for (const attempt of [attempt1, attempt2, attempt3, attempt4, attempt5, attempt6, attempt7, attempt8]) {
      expect(attempt.accepted).toBe(false);
      expect(attempt.rejectedReason).toBe('readonly-imported');
    }
    expect(machine.sourceKind()).toBe('imported-file');
    expect(machine.importedFileName()).toBe('lap.fs01replay');
    expect(machine.bundle()).toBe(importedBundle);
    expect(machine.getCompareTracks()).toHaveLength(0);
    expect(solveSpy.mock.calls.length).toBe(callsBefore);

    const exited = machine.exitImportedFile();
    expect(exited.accepted).toBe(true);
    await exited.solvePromise;
    expect(machine.sourceKind()).toBe('live-experiment');
    expect(machine.setup().torsionRateF).toBe(1777);
  });

  it('RT-06 & RT-07: preserves partial_diverged on stage3 hit, bumps epoch on cancelActiveSolve, and clamps negative keyframes & cycles=0 validly', async () => {
    let releaseSolve!: () => void;
    let callCount = 0;
    const machine = createPhysicsMachine({
      episodeHost: {
        backendKind: 'custom',
        solve: async (req) => {
          callCount += 1;
          if (callCount === 1) {
            return {
              episodeEpoch: req.episodeEpoch,
              cancelled: false,
              status: 'partial_diverged',
              bundle: makeSyntheticEpisodeBundle({
                episodeEpoch: req.episodeEpoch,
                mode: 'dynamic',
                tracks: [{ id: 'primary', label: 'Div', sampleCount: 30, loadValue: 1800, divergedAtSample: 25, terminationKind: 'diverged' }],
              }),
            };
          }
          await new Promise<void>((r) => {
            releaseSolve = r;
          });
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: true,
          };
        },
        cancel: vi.fn(async (e: number) => ({ episodeEpoch: e, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });
    disposables.push(() => machine.dispose());

    await machine.patchSetup({ torsionRateF: 1650 }).solvePromise;
    expect(machine.status()).toBe('partial_diverged');

    const hitRes = machine.commitInput(machine.input());
    expect(hitRes.fromCache).toBe(true);
    expect(hitRes.cacheHitLayer).toBe('stage3');
    expect(machine.status()).toBe('partial_diverged');

    const slowRes = machine.patchSetup({ torsionRateF: 1700 });
    expect(machine.status()).toBe('solving');
    const epochBeforeCancel = machine.episodeEpoch();
    await machine.cancelActiveSolve();
    expect(machine.episodeEpoch()).toBeGreaterThan(epochBeforeCancel);
    expect(machine.status()).toBe('partial_diverged');
    releaseSolve();
    await slowRes.solvePromise;

    const negCurveInput = createDefaultPhysicsInputV1();
    negCurveInput.excitation = {
      domain: 'time_t',
      span: 2.0,
      road: {
        dispatchMode: 'all',
        corners: [
          {
            keyframes: [{ x: -3, y: 0 }, { x: -1, y: 10 }, { x: 1, y: 0 }],
            segments: [
              { kind: 'sawtooth', amplitude: 15, cycles: 0 },
              { kind: 'linear' },
            ],
            clampOutside: true,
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
    const clamped = clampToProductEnvelope(negCurveInput);
    expect(() => validatePhysicsInput(clamped)).not.toThrow();
    const kfs = clamped.excitation!.road!.corners[0]!.keyframes;
    expect(kfs[0]!.x).toBeGreaterThanOrEqual(0);
    expect(kfs[1]!.x).toBeGreaterThan(kfs[0]!.x);
    expect(kfs[2]!.x).toBeGreaterThan(kfs[1]!.x);
    expect(clamped.excitation!.road!.corners[0]!.segments[0]!.cycles).toBeGreaterThan(0);
  });

  it('V-P1-13: 1 compare preset stays standby without replacing live track, >=2 presets run L3 precheck, and uneven tracks expose focused duration metadata', async () => {
    const solvedRequests: EpisodeSolveRequest[] = [];
    const evalFeas = vi.fn((req: FeasibilityEvalRequest): FeasibilityReportV1 => {
      const badCompareTrack = req.input.setup.torsionRateF >= 2100 && req.input.boundary.speedKph >= 260;
      return {
        feasible: !badCompareTrack,
        violations: badCompareTrack
          ? [{ id: 'trim.compare_infeasible', margin: 0.5, unit: 'G', message: 'compare track infeasible', involvedPaths: ['setup.torsionRateF'] }]
          : [],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: [[r.min, r.max]],
          bestApproachValue: r.min,
          minViolationMargin: 0,
        })),
      };
    });

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      evaluateFeasibility: evalFeas,
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => {
          solvedRequests.push(req);
          const tracks = req.tracks.map((tr, idx) => ({
            id: tr.id,
            label: tr.label,
            sampleCount: idx === 1 ? 121 : 301,
            loadValue: 2000 + idx * 500,
            terminationKind: (idx === 1 ? 'departed_cutoff' : 'settled') as 'departed_cutoff' | 'settled',
            input: { vehicle: tr.vehicle, setup: tr.setup, boundary: req.boundary, excitation: req.excitation },
          }));
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: makeSyntheticEpisodeBundle({
              episodeEpoch: req.episodeEpoch,
              mode: 'dynamic',
              tracks,
            }),
          };
        },
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    disposables.push(() => store.dispose());

    await store.boot();
    const liveKf = 1612;
    await store.physics.patchSetup({ torsionRateF: liveKf }).solvePromise;

    const reqCountBeforeOne = solvedRequests.length;
    store.oscilloscopeStack.setComparePresetIds([BUILTIN_VEHICLE_PRESETS[1]!.id]);
    expect(store.oscilloscopeStack.comparePresetIds()).toEqual([BUILTIN_VEHICLE_PRESETS[1]!.id]);
    expect(solvedRequests.length).toBe(reqCountBeforeOne);

    await store.physics.patchSetup({ torsionRateF: 1645 }).solvePromise;
    const lastLiveReq = solvedRequests[solvedRequests.length - 1]!;
    expect(lastLiveReq.tracks).toHaveLength(1);
    expect(lastLiveReq.tracks[0]?.id).toBe('primary');
    expect(lastLiveReq.tracks[0]?.setup.torsionRateF).toBe(1645);

    store.oscilloscopeStack.setComparePresetIds([
      BUILTIN_VEHICLE_PRESETS[0]!.id,
      BUILTIN_VEHICLE_PRESETS[1]!.id,
    ]);
    await vi.waitFor(() => expect(store.physics.tracks().length).toBe(2));
    expect(store.playback.durationS()).toBeCloseTo(3.0, 6);
    expect(store.playback.focusedTrackDurationS()).toBeCloseTo(3.0, 6);
    expect(store.playback.isCursorPastFocusedTrackEnd()).toBe(false);

    store.playback.setFocusTrack(BUILTIN_VEHICLE_PRESETS[1]!.id);
    expect(store.playback.durationS()).toBeCloseTo(3.0, 6);
    expect(store.playback.focusedTrackDurationS()).toBeCloseTo(1.2, 6);
    expect(store.playback.focusedTrackSampleCount()).toBe(121);
    store.playback.seekTime(asSimTimeSec(2.0));
    expect(store.playback.isCursorPastFocusedTrackEnd()).toBe(true);
    store.playback.seekTime(asSimTimeSec(0.8));
    expect(store.playback.isCursorPastFocusedTrackEnd()).toBe(false);

    const callsBeforeInfeasibleCompare = solvedRequests.length;
    store.physics.patchBoundary({ speedKph: 280 });
    expect(store.physics.status()).toBe('infeasible');
    expect(store.physics.suspended()).toBe(true);
    expect(solvedRequests.length).toBe(callsBeforeInfeasibleCompare);
  });
});
