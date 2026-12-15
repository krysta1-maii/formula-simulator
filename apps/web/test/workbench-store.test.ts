import { readFileSync } from 'node:fs';
import { createEffect, createRoot } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FRAME_PAIR_WORD_COUNT,
  PLAYBACK_RATES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type PhysicsInputV1,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import { createWorkstationStore } from '../src/app/composition/workstation';
import {
  persistPhysicsInput,
  type StorageLike,
} from '../src/domain/persistence/storage';
import type { EpisodeSolveHostResult } from '../src/domain/ports/episode-solver';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
import { instantiateWasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WorkstationStore integration with direct fs01-wasm bindings', () => {
  it('boots direct WASM runtime, runs 31-item self-test, sets all 5 playback rates, switches setup/excitation presets, and round-trips FS01RPL6 replay', async () => {
    const storage = new MemoryStorage();
    const bindings = await bindingsPromise;
    const store = createWorkstationStore({
      storage,
      episodeBindings: bindings,
      autoStart: false,
      headlessViewport: true,
    });

    try {
      store.markShellMounted();
      await store.boot();
      expect(store.transportMode()).toBe('direct-wasm');
      expect(store.shellReady()).toBe(true);
      expect(store.appReady()).toBe(true);
      expect(store.viewport.presentationState()).toBe('booting');
      expect(store.staticFeatures()?.levelLoads).toHaveLength(4);
      expect(store.physics.status()).toBe('ready');

      const report = await store.runSelfTests();
      expect(report).not.toBeNull();
      expect(report?.passed).toBe(31);
      expect(report?.allPass).toBe(true);
      expect(store.selfTestOpen()).toBe(true);
      store.setSelfTestOpen(false);
      expect(store.selfTestOpen()).toBe(false);

      for (const rate of PLAYBACK_RATES) {
        store.playback.setRate(rate);
        expect(store.playback.rate()).toBe(rate);
      }

      store.setupTabs.openTab('frontTorsion');
      expect(store.setupTabs.openTabs()).toContain('frontTorsion');
      const baselineKf = store.setupTabs.baselineSetup().torsionRateF;
      store.setupTabs.updateSetupField('torsionRateF', baselineKf + 120);
      expect(store.setupTabs.setup().torsionRateF).toBe(baselineKf + 120);
      expect(store.setupTabs.modifiedSubsystems()).toContain('frontTorsion');

      store.setupTabs.resetSubsystem('frontTorsion');
      expect(store.setupTabs.setup().torsionRateF).toBe(baselineKf);

      const excPresets = store.excitationTabs.presets();
      expect(excPresets.length).toBeGreaterThanOrEqual(5);
      store.excitationTabs.applyPreset(excPresets[0]!.id);
      expect(store.excitationTabs.alignedPresetId()).toBe(excPresets[0]!.id);
      expect(store.excitationTabs.preview()?.maxEstimatedDurationS ?? 0).toBeGreaterThan(0);

      await vi.waitFor(() => {
        expect(store.physics.status()).toBe('ready');
        expect(store.physics.mode()).toBe('dynamic');
      }, { timeout: 15_000 });
      expect(store.playback.durationS()).toBeGreaterThan(0);

      const exported = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'gzip', false);
      expect(exported.format).toBe('fs01replay');
      expect(exported.data.byteLength).toBeGreaterThan(64);

      const imported = await store.oscilloscopeStack.importReplayFile(exported.data, 'roundtrip.fs01replay');
      expect(imported.bundle.version).toBe(3);
      expect(store.physics.sourceKind()).toBe('imported-file');
      expect(store.physics.importedFileName()).toBe('roundtrip.fs01replay');

      store.physics.cloneImportedToEditable();
      expect(store.physics.sourceKind()).toBe('live-experiment');

      store.setWorkspaceMode('sweep');
      expect(store.workspaceMode()).toBe('sweep');
      store.setWorkspaceMode('rig');
      store.viewport.setGraphicsPreset('high');
      expect(store.viewport.graphics().geometryTier).toBe('highPoly');
      expect(store.viewport.graphics().shadowResolution).toBe(4096);
    } finally {
      await store.dispose();
    }
  }, 30_000);

  it('WEB-04: awaits async solvePromise before auto-falling back from invalid persisted input without polluting lastFeasibleInput', async () => {
    const storage = new MemoryStorage();
    const invalidPersisted = createDefaultPhysicsInputV1();
    invalidPersisted.setup.rodLengthDeltaMmF = 11.5;
    persistPhysicsInput(invalidPersisted, storage);

    const makeSteadyBundle = (epoch: number, inp: PhysicsInputV1): EpisodeBundleV2 => ({
      version: 3,
      episodeEpoch: epoch,
      mode: 'steady_trim',
      sourceKind: 'live-experiment',
      stepHz: 500,
      sampleHz: 100,
      frameStride: 174,
      telemetryStride: 87,
      buffer: new ArrayBuffer(64),
      byteOffset: 0,
      byteLength: 64,
      tracks: [
        {
          id: 'primary',
          label: 'Primary',
          sampleCount: 1,
          terminationKind: 'steady_point',
          settlingTimeS: null,
          activeExcitationDurationS: 0,
          totalDurationS: 0,
          truncatedDistanceM: null,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot: compileTrackGeometrySnapshot(inp, { includeInputSnapshot: true }),
          staticFeatures: null,
          summary: null,
          framesF64: new Float64Array(FRAME_PAIR_WORD_COUNT),
          telemetryF64: new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT),
        },
      ],
    });

    const store = createWorkstationStore({
      storage,
      asyncFeasibility: {
        checkPlantPoint: async ({ input }) => {
          await Promise.resolve();
          if (Math.abs(input.setup.rodLengthDeltaMmF - 11.5) < 1e-6) {
            return {
              feasible: false,
              violations: [
                {
                  id: 'plant.assembly_closure',
                  margin: 0.05,
                  unit: 'm',
                  message: 'Persisted rod length infeasible',
                  involvedPaths: ['setup.rodLengthDeltaMmF'],
                },
              ],
              slices: [],
            };
          }
          return { feasible: true, violations: [], slices: [] };
        },
        scanPlantSlices: async ({ ranges }) =>
          ranges.map((r) => ({
            path: r.path,
            intervals: [[r.min, r.max]],
            bestApproachValue: (r.min + r.max) * 0.5,
            minViolationMargin: 0,
          })),
      },
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeSteadyBundle(req.episodeEpoch, {
            vehicle: req.tracks[0]!.vehicle,
            setup: req.tracks[0]!.setup,
            boundary: req.boundary,
            excitation: req.excitation,
            ...(req.driver ? { driver: req.driver } : {}),
          }),
        }),
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
      headlessViewport: true,
    });

    try {
      expect(store.physics.setup().rodLengthDeltaMmF).toBe(11.5);
      await store.boot();

      const baseline = createDefaultPhysicsInputV1();
      expect(store.physics.setup().rodLengthDeltaMmF).toBe(baseline.setup.rodLengthDeltaMmF);
      expect(store.physics.suspended()).toBe(false);
      expect(store.physics.status()).toBe('ready');
      expect(store.appReady()).toBe(true);
      expect(store.toastMessage()).toContain('自动回退');
    } finally {
      await store.dispose();
    }
  });

  it('WEB-06 & WEB-08: produces true Rust SHA-256 on initial Web boot, defers preview bindings out of boot(), and catches throwing sync preview evaluators', async () => {
    const bindings = await bindingsPromise;
    const loadSpy = vi.fn(async () => bindings);
    const webStore = createWorkstationStore({
      storage: null,
      loadEpisodeBindings: loadSpy,
      autoStart: false,
    });

    try {
      await webStore.boot();
      const snap = webStore.physics.solvedSnapshot();
      expect(snap).not.toBeNull();
      const expectedHash = bindings.compute_input_hash(
        JSON.stringify(webStore.physics.input()),
        500,
        0,
      );
      expect(snap!.inputHash).toBe(expectedHash);
      expect(loadSpy).toHaveBeenCalledTimes(1);
    } finally {
      await webStore.dispose();
    }

    const lazyLoadSpy = vi.fn(async () => bindings);
    const makeBundle = (epoch: number, inp: PhysicsInputV1): EpisodeBundleV2 => ({
      version: 3,
      episodeEpoch: epoch,
      mode: 'steady_trim',
      sourceKind: 'live-experiment',
      stepHz: 500,
      sampleHz: 100,
      frameStride: 174,
      telemetryStride: 87,
      buffer: new ArrayBuffer(64),
      byteOffset: 0,
      byteLength: 64,
      tracks: [
        {
          id: 'primary',
          label: 'Primary',
          sampleCount: 1,
          terminationKind: 'steady_point',
          settlingTimeS: null,
          activeExcitationDurationS: 0,
          totalDurationS: 0,
          truncatedDistanceM: null,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot: compileTrackGeometrySnapshot(inp, { includeInputSnapshot: true }),
          staticFeatures: null,
          summary: null,
          framesF64: new Float64Array(FRAME_PAIR_WORD_COUNT),
          telemetryF64: new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT),
        },
      ],
    });
    const lazyStore = createWorkstationStore({
      storage: null,
      loadEpisodeBindings: lazyLoadSpy,
      evaluateFeasibility: () => ({ feasible: true, violations: [], slices: [] }),
      episodeSolver: {
        backendKind: 'tauri',
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeBundle(req.episodeEpoch, {
            vehicle: req.tracks[0]!.vehicle,
            setup: req.tracks[0]!.setup,
            boundary: req.boundary,
            excitation: req.excitation,
            ...(req.driver ? { driver: req.driver } : {}),
          }),
        }),
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    const effectDisposers: Array<() => void> = [];
    try {
      await lazyStore.boot();
      expect(lazyStore.leftBenchMode()).toBe('setup');
      expect(lazyLoadSpy).toHaveBeenCalledTimes(0);

      lazyStore.setLeftBenchMode('excitation');
      expect(lazyLoadSpy).toHaveBeenCalledTimes(1);

      const exc = createEmptyExcitationFunctions('time_t', 1.2);
      const bump = {
        keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }],
        segments: [{ kind: 'bump' as const, amplitude: 15 }],
        clampOutside: false,
      };
      exc.road = { dispatchMode: 'all', corners: [bump, bump, bump, bump] };
      lazyStore.physics.patchExcitation(exc);

      const seen: Array<number | null> = [];
      createRoot((dispose) => {
        effectDisposers.push(dispose);
        createEffect(() => {
          seen.push(lazyStore.excitationTabs.preview()?.activeDurationS ?? null);
        });
      });

      await vi.waitFor(() => {
        expect(lazyStore.excitationTabs.preview()?.activeDurationS).toBeCloseTo(1.2, 6);
      });
      expect(seen.some((v) => v !== null && Math.abs(v - 1.2) < 1e-6)).toBe(true);
    } finally {
      for (const dispose of effectDisposers) {
        dispose();
      }
      await lazyStore.dispose();
    }

    const throwingStore = createWorkstationStore({
      storage: null,
      evaluateExcitationPreview: () => {
        throw new Error('preview boom');
      },
      evaluateFeasibility: () => ({ feasible: true, violations: [], slices: [] }),
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeBundle(req.episodeEpoch, createDefaultPhysicsInputV1()),
        }),
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    try {
      const exc = createEmptyExcitationFunctions('time_t', 1.0);
      const bump = {
        keyframes: [{ x: 0.1, y: 0 }, { x: 0.3, y: 0 }],
        segments: [{ kind: 'bump' as const, amplitude: 10 }],
        clampOutside: false,
      };
      exc.road = { dispatchMode: 'all', corners: [bump, bump, bump, bump] };
      throwingStore.physics.patchExcitation(exc);
      expect(() => throwingStore.excitationTabs.preview()).not.toThrow();
      expect(throwingStore.excitationTabs.preview()).toBeNull();
    } finally {
      await throwingStore.dispose();
    }
  });

  it('WEB-03: delegates sweep.applyCell to non-mutating tryApplySetupPatch without flickering suspended on rejected cell', async () => {
    const makeSweepResult = (req: SweepRequest): SweepResult => {
      const nx = req.axes[0].count;
      const ny = req.axes[1].count;
      const total = nx * ny;
      const xValues = Array.from(
        { length: nx },
        (_, i) => req.axes[0].start + ((req.axes[0].end - req.axes[0].start) * i) / (nx - 1),
      );
      const yValues = Array.from(
        { length: ny },
        (_, i) => req.axes[1].start + ((req.axes[1].end - req.axes[1].start) * i) / (ny - 1),
      );
      return {
        runId: req.runId,
        status: 'completed',
        axes: [
          { ...req.axes[0], values: xValues },
          { ...req.axes[1], values: yValues },
        ],
        metrics: req.metrics.map((metric) => ({ metric, values: new Float64Array(total).fill(10) })),
        cellStatus: new Uint16Array(total),
        cellOutcome: new Uint8Array(total),
        cellTrim: Array.from({ length: total }, () => ({
          achievedLatG: 0,
          maxLatG: 2.5,
          limitAxle: null,
        })),
        inputHash: 'a'.repeat(64),
        sweepRequestHash: 'b'.repeat(64),
        stepHz: req.stepHz,
        seed: req.seed,
        completedCount: total,
        error: null,
      };
    };
    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: async (req) => makeSweepResult(req),
      cancelSweep: async () => {},
      releaseResult: async () => {},
      exportParquet: async () => ({ saved: false, path: null, byteLength: 0 }),
      dispose: async () => {},
    };
    const store = createWorkstationStore({
      storage: null,
      asyncFeasibility: {
        checkPlantPoint: async ({ input }) => ({
          feasible: input.setup.aeroLevel > 25,
          violations:
            input.setup.aeroLevel <= 25
              ? [
                  {
                    id: 'plant.assembly_closure',
                    margin: 0.02,
                    unit: 'm',
                    message: 'cell hardware infeasible',
                    involvedPaths: ['setup.aeroLevel'],
                  },
                ]
              : [],
          slices: [],
        }),
        scanPlantSlices: async ({ ranges }) =>
          ranges.map((r) => ({
            path: r.path,
            intervals: [[r.min, r.max]],
            bestApproachValue: (r.min + r.max) * 0.5,
            minViolationMargin: 0,
          })),
      },
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => {
          if (req.tracks[0]!.setup.aeroLevel <= 30) {
            throw new ProtocolException('E_INFEASIBLE', 'trim failed');
          }
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: {
              version: 3,
              episodeEpoch: req.episodeEpoch,
              mode: 'steady_trim',
              sourceKind: 'live-experiment',
              stepHz: 500,
              sampleHz: 100,
              frameStride: 174,
              telemetryStride: 87,
              buffer: new ArrayBuffer(64),
              byteOffset: 0,
              byteLength: 64,
              tracks: [
                {
                  id: 'primary',
                  label: 'Primary',
                  sampleCount: 1,
                  terminationKind: 'steady_point',
                  settlingTimeS: null,
                  activeExcitationDurationS: 0,
                  totalDurationS: 0,
                  truncatedDistanceM: null,
                  divergedAtSample: null,
                  failureReason: null,
                  geometrySnapshot: compileTrackGeometrySnapshot(
                    {
                      vehicle: req.tracks[0]!.vehicle,
                      setup: req.tracks[0]!.setup,
                      boundary: req.boundary,
                      excitation: req.excitation,
                      ...(req.driver ? { driver: req.driver } : {}),
                    },
                    { includeInputSnapshot: true },
                  ),
                  staticFeatures: null,
                  summary: null,
                  framesF64: new Float64Array(FRAME_PAIR_WORD_COUNT),
                  telemetryF64: new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT),
                },
              ],
            },
          };
        },
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      sweepOptions: { nativeSweepRunner: nativeRunner },
      autoStart: false,
    });

    try {
      await store.boot();
      const origAero = store.physics.setup().aeroLevel;
      const origBias = store.physics.setup().brakeBias;

      store.sweep.setXAxis('setup.aeroLevel');
      store.sweep.setYAxis('setup.brakeBias');
      store.sweep.setXRange(20, 80);
      store.sweep.setYRange(52, 60);
      await store.sweep.startSweep();

      const rejectedByPlant = await store.sweep.applyCell(0, 0);
      expect(rejectedByPlant).toBeNull();
      expect(store.physics.setup().aeroLevel).toBe(origAero);
      expect(store.physics.setup().brakeBias).toBe(origBias);
      expect(store.physics.suspended()).toBe(false);
      expect(store.physics.status()).toBe('ready');

      const rejectedBySolve = await store.sweep.applyCell(2, 0);
      expect(rejectedBySolve).toBeNull();
      expect(store.physics.setup().aeroLevel).toBe(origAero);
      expect(store.physics.setup().brakeBias).toBe(origBias);
      expect(store.physics.suspended()).toBe(false);
      expect(store.physics.status()).toBe('ready');

      const accepted = await store.sweep.applyCell(15, 15);
      expect(accepted).not.toBeNull();
      expect(store.physics.setup().aeroLevel).toBe(80);
      expect(store.physics.setup().brakeBias).toBe(60);
      expect(store.physics.suspended()).toBe(false);
      expect(store.physics.status()).toBe('ready');
    } finally {
      await store.dispose();
    }
  });

  it('closes headless rigRequirementMet escape unless headlessViewport is explicitly true and never treats dormant rig as ready', async () => {
    const makeReadySolver = () => ({
      backendKind: 'custom' as const,
      evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [] }),
      solve: async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: {
          version: 3,
          episodeEpoch: req.episodeEpoch,
          mode: 'steady_trim',
          sourceKind: 'live-experiment',
          stepHz: 500,
          sampleHz: 100,
          frameStride: 174,
          telemetryStride: 87,
          buffer: new ArrayBuffer(64),
          byteOffset: 0,
          byteLength: 64,
          tracks: [
            {
              id: 'primary',
              label: 'Primary',
              sampleCount: 1,
              terminationKind: 'steady_point',
              settlingTimeS: null,
              activeExcitationDurationS: 0,
              totalDurationS: 0,
              truncatedDistanceM: null,
              divergedAtSample: null,
              failureReason: null,
              geometrySnapshot: compileTrackGeometrySnapshot(createDefaultPhysicsInputV1(), {
                includeInputSnapshot: true,
              }),
              staticFeatures: null,
              summary: null,
              framesF64: new Float64Array(FRAME_PAIR_WORD_COUNT),
              telemetryF64: new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT),
            },
          ],
        },
      }),
      cancel: vi.fn(async (episodeEpoch: number) => ({ episodeEpoch, cancelled: true })),
      decodeReplay: vi.fn(),
    });

    const nonHeadlessStore = createWorkstationStore({
      storage: null,
      episodeSolver: makeReadySolver(),
      autoStart: false,
    });
    try {
      nonHeadlessStore.markShellMounted();
      await nonHeadlessStore.boot();
      expect(nonHeadlessStore.workspaceMode()).toBe('rig');
      expect(nonHeadlessStore.viewport.presentationState()).toBe('booting');
      expect(nonHeadlessStore.appReady()).toBe(false);
    } finally {
      await nonHeadlessStore.dispose();
    }

    const fakeContainer = { clientWidth: 800, clientHeight: 500 } as unknown as HTMLElement;
    const dormantHeadlessStore = createWorkstationStore({
      storage: null,
      episodeSolver: makeReadySolver(),
      rendererFactory: () => new Promise(() => {}),
      autoStart: false,
      headlessViewport: true,
    });
    try {
      void dormantHeadlessStore.viewport.mountViewport(fakeContainer);
      dormantHeadlessStore.viewport.unmountViewport();
      await dormantHeadlessStore.boot();
      expect(dormantHeadlessStore.workspaceMode()).toBe('rig');
      expect(dormantHeadlessStore.viewport.presentationState()).toBe('dormant');
      expect(dormantHeadlessStore.appReady()).toBe(false);
    } finally {
      await dormantHeadlessStore.dispose();
    }

    const explicitHeadlessStore = createWorkstationStore({
      storage: null,
      episodeSolver: makeReadySolver(),
      autoStart: false,
      headlessViewport: true,
    });
    try {
      explicitHeadlessStore.markShellMounted();
      await explicitHeadlessStore.boot();
      expect(explicitHeadlessStore.workspaceMode()).toBe('rig');
      expect(explicitHeadlessStore.viewport.presentationState()).toBe('booting');
      expect(explicitHeadlessStore.appReady()).toBe(true);
    } finally {
      await explicitHeadlessStore.dispose();
    }
  });
});
