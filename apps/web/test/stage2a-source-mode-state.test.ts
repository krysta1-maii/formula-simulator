import { createEffect, createRoot, createSignal } from 'solid-js';
import { isServer } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  F1_2026_DEFAULT_MECHANISM,
  FRAME_PAIR_WORD_COUNT,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  compressDeterministicGzip,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  encodeReplayContainer,
  type CameraAnchorId,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type EpisodeSourceKind,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
  type PiecewiseCurveV1,
  type ReplayExportResult,
  type StaticFeatures,
} from '@fs01/protocol';
import { encodeEpisodeBundle } from '../../../packages/protocol/src/episode-bundle';
import type { RendererEngine } from '@fs01/renderer';
import { makeStaticFeatures } from '../../../packages/protocol/test/fixtures';
import { createWorkstationStore } from '../src/app/composition/workstation';
import {
  loadPersistedPhysicsInput,
  type StorageLike,
} from '../src/domain/persistence/storage';
import {
  PRODUCT_ENVELOPE_B,
  createPhysicsMachine,
  createPlaybackMachine,
  matchAlignedExcitationPresetId,
} from '../src/domain/machines';
import type {
  EpisodeSolveHostResult,
  EpisodeSolverHost,
} from '../src/domain/ports/episode-solver';
import type { FileSink } from '../src/domain/ports/file-sink';
import { createReplayIoController } from '../src/domain/replay/controller';
import {
  CORNER_DEFAULT_SPEED_KPH,
  resolveSpeedInputPatch,
  resolveTargetLatGInputPatch,
} from '../src/domain/rules';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  createWorkstationSourceModeMachine,
  deriveWorkstationPermissions,
  deriveWorkstationSourceMode,
  resolveStorePermissions,
  resolveStoreSourceMode,
  updateCurveSegment,
  type WorkspaceSurface,
  type WorkstationPermissions,
  type WorkstationSourceMode,
} from '../src/domain/workstation';

function makeStaticFeaturesFixture(heaveHz: number, frontWeightPct: number): StaticFeatures {
  const base = makeStaticFeatures();
  return {
    ...base,
    frontWeightPct,
    frequencies: {
      ...base.frequencies,
      heave: heaveHz,
    },
  };
}

function makeBundle(params: {
  episodeEpoch: number;
  sourceKind?: EpisodeSourceKind;
  mode?: 'steady_trim' | 'dynamic';
  tracks: ReadonlyArray<{
    id: string;
    label: string;
    sampleCount: number;
    input?: PhysicsInputV1;
    staticFeatures?: StaticFeatures | null;
    divergedAtSample?: number | null;
  }>;
}): EpisodeBundleV2 {
  const mode = params.mode ?? 'dynamic';
  const sourceKind = params.sourceKind ?? 'live-experiment';
  const trackInputs = params.tracks.map((tr) => {
    const framesF64 = new Float64Array(tr.sampleCount * FRAME_PAIR_WORD_COUNT);
    const telemetryF64 = new Float64Array(tr.sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < tr.sampleCount; i += 1) {
      framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
      framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
      framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.body_quat] = 1;
      telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
      telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
    }
    const input = tr.input ?? createDefaultPhysicsInputV1();
    return {
      id: tr.id,
      label: tr.label,
      sampleCount: tr.sampleCount,
      terminationKind:
        tr.divergedAtSample != null
          ? ('diverged' as const)
          : mode === 'steady_trim'
            ? ('steady_point' as const)
            : ('settled' as const),
      settlingTimeS: mode === 'steady_trim' ? null : 0.2,
      activeExcitationDurationS: mode === 'steady_trim' ? 0 : Math.max(0, (tr.sampleCount - 1) * 0.005),
      totalDurationS: mode === 'steady_trim' ? 0 : (tr.sampleCount - 1) * 0.01,
      truncatedDistanceM: null,
      divergedAtSample: tr.divergedAtSample ?? null,
      failureReason: tr.divergedAtSample != null ? 'diverged' : null,
      geometrySnapshot: compileTrackGeometrySnapshot(input, { includeInputSnapshot: true }),
      staticFeatures: tr.staticFeatures ?? null,
      summary: null,
      framesF64,
      telemetryF64,
    };
  });
  const encoded = encodeEpisodeBundle({
    episodeEpoch: params.episodeEpoch,
    mode,
    sourceKind,
    stepHz: 500,
    tracks: trackInputs,
  });
  return {
    version: 2,
    episodeEpoch: params.episodeEpoch,
    mode,
    sourceKind,
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 84,
    buffer: encoded,
    byteOffset: 0,
    byteLength: encoded.byteLength,
    tracks: trackInputs,
  };
}

function makeReplayContainerWithHash(
  input: PhysicsInputV1,
  inputHash: string,
): { rawBytes: Uint8Array; bundle: EpisodeBundleV2 } {
  const bundle = makeBundle({
    episodeEpoch: 1,
    sourceKind: 'imported-file',
    mode: 'dynamic',
    tracks: [{ id: 'imported', label: 'Imported', sampleCount: 12, input }],
  });
  const track = bundle.tracks[0]!;
  const rawBuf = encodeReplayContainer(
    {
      formatMajor: FS01_REPLAY_FORMAT_MAJOR,
      formatMinor: FS01_REPLAY_FORMAT_MINOR,
      contract: FS01_REPLAY_CONTRACT_ID,
      appVersion: '0.12.0',
      createdAt: '2026-12-10T00:00:00.000Z',
      stepHz: bundle.stepHz,
      sampleHz: bundle.sampleHz,
      seed: 0,
      input,
      inputHash,
      terminationKind: track.terminationKind,
      activeExcitationDurationS: track.activeExcitationDurationS,
      totalDurationS: track.totalDurationS,
      settlingTimeS: track.settlingTimeS,
      sampleCount: track.sampleCount,
      thermalModel: 'brake-disc-v1',
      initialTrim: null,
      staticFeatures: track.staticFeatures,
      summary: track.summary,
    },
    new Uint8Array(bundle.buffer, bundle.byteOffset, bundle.byteLength).slice().buffer,
  );
  return { rawBytes: new Uint8Array(rawBuf), bundle };
}

describe('Stage 2A WorkstationSourceMode orthogonal state machine', () => {
  it('derives exact permissions across all 4 WorkstationSourceMode x 2 WorkspaceSurface states reactively', () => {
    expect(isServer).toBe(false);

    const expectedTable: Record<
      WorkstationSourceMode,
      Record<WorkspaceSurface, WorkstationPermissions>
    > = {
      'live-single': {
        rig: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        },
        sweep: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
      'live-compare': {
        rig: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        },
        sweep: {
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
      'live-suspended': {
        rig: {
          canEditSetup: true,
          canManageCompare: false,
          canExportTrajectory: false,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
        sweep: {
          canEditSetup: true,
          canManageCompare: false,
          canExportTrajectory: false,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
      'imported-readonly': {
        rig: {
          canEditSetup: false,
          canManageCompare: false,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        },
        sweep: {
          canEditSetup: false,
          canManageCompare: false,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        },
      },
    };

    const modes: readonly WorkstationSourceMode[] = [
      'live-single',
      'live-compare',
      'live-suspended',
      'imported-readonly',
    ];
    const surfaces: readonly WorkspaceSurface[] = ['rig', 'sweep'];
    for (const mode of modes) {
      for (const surface of surfaces) {
        expect(deriveWorkstationPermissions(mode, surface)).toEqual(expectedTable[mode][surface]);
      }
    }

    expect(
      deriveWorkstationSourceMode({
        sourceKind: 'imported-file',
        suspended: true,
        compareTrackCount: 3,
      }),
    ).toBe('imported-readonly');
    expect(
      deriveWorkstationSourceMode({
        sourceKind: 'live-experiment',
        suspended: true,
        compareTrackCount: 3,
      }),
    ).toBe('live-suspended');
    expect(
      deriveWorkstationSourceMode({
        sourceKind: 'live-experiment',
        suspended: false,
        compareTrackCount: 1,
      }),
    ).toBe('live-single');
    expect(
      deriveWorkstationSourceMode({
        sourceKind: 'live-experiment',
        suspended: false,
        compareTrackCount: 2,
      }),
    ).toBe('live-compare');

    const observed: Array<{
      mode: WorkstationSourceMode;
      surface: WorkspaceSurface;
      perms: WorkstationPermissions;
    }> = [];

    let disposeRoot: (() => void) | null = null;
    let runTransitions: (() => void) | null = null;
    createRoot((dispose) => {
      disposeRoot = dispose;
      const [sourceKind, setSourceKind] = createSignal<EpisodeSourceKind>('live-experiment');
      const [suspended, setSuspended] = createSignal(false);
      const [compareTrackCount, setCompareTrackCount] = createSignal(0);
      const [surface, setSurface] = createSignal<WorkspaceSurface>('rig');

      const machine = createWorkstationSourceModeMachine({
        sourceKind,
        suspended,
        compareTrackCount,
        surface,
      });

      createEffect(() => {
        observed.push({
          mode: machine.sourceMode(),
          surface: surface(),
          perms: machine.permissions(),
        });
      });

      runTransitions = () => {
        const transitions: Array<() => void> = [
          () => setSurface('sweep'),
          () => {
            setCompareTrackCount(2);
            setSurface('rig');
          },
          () => setSurface('sweep'),
          () => {
            setSuspended(true);
            setSurface('rig');
          },
          () => setSurface('sweep'),
          () => {
            setSourceKind('imported-file');
            setSurface('rig');
          },
          () => setSurface('sweep'),
          () => {
            setSourceKind('live-experiment');
            setSuspended(false);
            setCompareTrackCount(0);
            setSurface('rig');
          },
        ];

        for (const step of transitions) {
          step();
          const curMode = machine.sourceMode();
          const curSurface = surface();
          expect(machine.permissions()).toEqual(expectedTable[curMode][curSurface]);
        }

        const fallbackStore = {
          workspaceMode: surface,
          physics: { sourceKind, suspended },
          oscilloscopeStack: { comparePresetIds: () => (compareTrackCount() >= 2 ? ['a', 'b'] : []) },
        };
        expect(resolveStoreSourceMode(fallbackStore)).toBe('live-single');
        expect(resolveStorePermissions(fallbackStore)).toEqual(expectedTable['live-single'].rig);

        setSurface('sweep');
        expect(resolveStorePermissions(fallbackStore)).toEqual(expectedTable['live-single'].sweep);

        const wiredStore = {
          ...fallbackStore,
          sourceMode: machine.sourceMode,
          permissions: machine.permissions,
        };
        setSuspended(true);
        expect(resolveStoreSourceMode(wiredStore)).toBe('live-suspended');
        expect(resolveStorePermissions(wiredStore).canExportPoster).toBe(false);
        expect(resolveStorePermissions(wiredStore).canExportTrajectory).toBe(false);
        expect(resolveStorePermissions(wiredStore).canUseRigShortcuts).toBe(false);
      };
    });

    runTransitions!();
    disposeRoot!();

    expect(observed.length).toBeGreaterThanOrEqual(8);
  });
});

describe('Stage 2A PhysicsMachine state remediation (WB-P1-05, WB-P1-06, WB-P1-07, WB-P2-01, WB-P2-02)', () => {
  it('WB-P1-07: rolls back input atomically on cancelActiveSolve and host cancel, and never restores ready without committed bundle', async () => {
    const pending: Array<{
      req: EpisodeSolveRequest;
      resolve: (res: EpisodeSolveHostResult) => void;
    }> = [];
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: (req) =>
        new Promise<EpisodeSolveHostResult>((resolve) => {
          pending.push({ req, resolve });
        }),
      cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
      decodeReplay: vi.fn(),
    };

    const machineNoBundle = createPhysicsMachine({
      episodeHost: host,
      setupPresets: BUILTIN_VEHICLE_PRESETS,
    });
    const firstSolve = machineNoBundle.patchSetup({ torsionRateF: 1990 });
    expect(machineNoBundle.status()).toBe('solving');
    expect(machineNoBundle.setup().torsionRateF).toBe(1990);
    expect(machineNoBundle.bundle()).toBeNull();

    await machineNoBundle.cancelActiveSolve();
    expect(machineNoBundle.status()).toBe('error');
    expect(machineNoBundle.status()).not.toBe('ready');
    expect(machineNoBundle.suspended()).toBe(true);
    expect(machineNoBundle.setup().torsionRateF).toBe(createDefaultPhysicsInputV1().setup.torsionRateF);
    expect(machineNoBundle.lastCommittedInput()).toBeNull();
    pending.shift()!.resolve({ episodeEpoch: firstSolve.episodeEpoch, cancelled: true });
    await firstSolve.solvePromise;
    machineNoBundle.dispose();

    const machine = createPhysicsMachine({
      episodeHost: host,
      setupPresets: BUILTIN_VEHICLE_PRESETS,
    });
    const c1 = machine.patchSetup({ torsionRateF: 1710 });
    const solve1 = pending.shift()!;
    solve1.resolve({
      episodeEpoch: solve1.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: solve1.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [
          {
            id: 'primary',
            label: 'Primary',
            sampleCount: 1,
            input: c1.input,
            staticFeatures: makeStaticFeaturesFixture(3.2, 46.0),
          },
        ],
      }),
    });
    await c1.solvePromise;
    expect(machine.status()).toBe('ready');
    expect(machine.setup().torsionRateF).toBe(1710);
    expect(machine.lastCommittedInput()?.setup.torsionRateF).toBe(1710);

    const c2 = machine.patchSetup({ torsionRateF: 2150 });
    expect(machine.status()).toBe('solving');
    expect(machine.setup().torsionRateF).toBe(2150);
    expect(machine.lastCommittedInput()?.setup.torsionRateF).toBe(1710);

    await machine.cancelActiveSolve();
    expect(machine.status()).toBe('ready');
    expect(machine.suspended()).toBe(false);
    expect(machine.setup().torsionRateF).toBe(1710);
    expect(machine.input().setup.torsionRateF).toBe(1710);
    pending.shift()!.resolve({ episodeEpoch: c2.episodeEpoch, cancelled: true });
    await c2.solvePromise;

    const c3 = machine.patchSetup({ torsionRateF: 2220 });
    expect(machine.setup().torsionRateF).toBe(2220);
    pending.shift()!.resolve({ episodeEpoch: c3.episodeEpoch, cancelled: true });
    await c3.solvePromise;
    expect(machine.status()).toBe('ready');
    expect(machine.setup().torsionRateF).toBe(1710);
    machine.dispose();
  });

  it('WB-P1-05, WB-P1-06, WB-P2-02: projects importedInputSnapshot, clears compare tracks on import/clone, and clears stale imported bundle on infeasible exit', async () => {
    const solvedRequests: EpisodeSolveRequest[] = [];
    let allowFeasible = true;
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: async (req) => {
        solvedRequests.push(req);
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeBundle({
            episodeEpoch: req.episodeEpoch,
            mode: req.excitation ? 'dynamic' : 'steady_trim',
            tracks: req.tracks.map((tr) => ({
              id: tr.id,
              label: tr.label,
              sampleCount: 1,
              input: {
                vehicle: tr.vehicle,
                setup: tr.setup,
                boundary: req.boundary,
                excitation: req.excitation,
              },
            })),
          }),
        };
      },
      cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
      decodeReplay: vi.fn(),
    };

    const machine = createPhysicsMachine({
      episodeHost: host,
      evaluateFeasibility: (req: FeasibilityEvalRequest): FeasibilityReportV1 => ({
        feasible: allowFeasible,
        violations: allowFeasible
          ? []
          : [
              {
                id: 'trim.test',
                margin: 1,
                unit: 'G',
                message: 'infeasible',
                involvedPaths: ['boundary.targetLatG'],
              },
            ],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: allowFeasible ? [[r.min, r.max]] : [],
          bestApproachValue: r.min,
          minViolationMargin: allowFeasible ? 0 : 1,
        })),
      }),
      setupPresets: BUILTIN_VEHICLE_PRESETS,
      excitationPresets: BUILTIN_EXCITATION_PRESETS,
    });

    const presetA = BUILTIN_VEHICLE_PRESETS[0]!;
    const presetB = BUILTIN_VEHICLE_PRESETS[1]!;
    const presetC = BUILTIN_VEHICLE_PRESETS[2]!;
    const excPreset = BUILTIN_EXCITATION_PRESETS[0]!;

    await machine.setCompareTracks([
      { id: presetA.id, label: presetA.name, vehicle: presetA.vehicle, setup: presetA.setup },
      { id: presetB.id, label: presetB.name, vehicle: presetB.vehicle, setup: presetB.setup },
    ]).solvePromise;
    expect(machine.isCompareActive()).toBe(true);
    expect(machine.compareTrackCount()).toBe(2);

    const importedInput: PhysicsInputV1 = {
      vehicle: presetC.vehicle,
      setup: presetC.setup,
      boundary: excPreset.boundary,
      excitation: excPreset.excitation,
    };
    const importedBundle = makeBundle({
      episodeEpoch: 77,
      sourceKind: 'imported-file',
      mode: 'dynamic',
      tracks: [{ id: 'imp', label: 'Imported C', sampleCount: 10, input: importedInput }],
    });

    machine.loadImportedEpisode(importedBundle, {
      fileName: 'presetC.fs01replay',
      input: importedInput,
    });

    expect(machine.sourceKind()).toBe('imported-file');
    expect(machine.setup().aeroLevel).toBe(presetC.setup.aeroLevel);
    expect(machine.boundary().speedKph).toBe(excPreset.boundary.speedKph);
    expect(machine.alignedSetupPresetId()).toBe(presetC.id);
    expect(machine.alignedExcitationPresetId()).toBe(excPreset.id);
    expect(machine.isCompareActive()).toBe(false);
    expect(machine.compareTrackCount()).toBe(0);
    expect(machine.getCompareTracks()).toHaveLength(0);

    const callsBeforeClone = solvedRequests.length;
    const cloned = machine.cloneImportedToEditable();
    expect(cloned?.accepted).toBe(true);
    await cloned?.solvePromise;
    expect(machine.sourceKind()).toBe('live-experiment');
    expect(machine.isCompareActive()).toBe(false);
    expect(solvedRequests.length).toBe(callsBeforeClone + 1);
    const cloneReq = solvedRequests[solvedRequests.length - 1]!;
    expect(cloneReq.tracks).toHaveLength(1);
    expect(cloneReq.tracks[0]?.id).toBe('primary');
    expect(cloneReq.tracks[0]?.setup.aeroLevel).toBe(presetC.setup.aeroLevel);

    allowFeasible = false;
    machine.patchBoundary({ targetLatG: 4.5 });
    expect(machine.status()).toBe('infeasible');
    expect(machine.suspended()).toBe(true);

    machine.loadImportedEpisode(importedBundle, {
      fileName: 'reimport.fs01replay',
      input: importedInput,
    });
    expect(machine.sourceKind()).toBe('imported-file');
    expect(machine.bundle()).toBe(importedBundle);
    expect(machine.suspended()).toBe(false);

    const exited = machine.exitImportedFile();
    expect(exited.accepted).toBe(true);
    expect(exited.feasible).toBe(false);
    expect(exited.suspended).toBe(true);
    expect(exited.bundle).toBeNull();
    expect(machine.sourceKind()).toBe('live-experiment');
    expect(machine.status()).toBe('infeasible');
    expect(machine.bundle()).toBeNull();
    expect(machine.tracks()).toEqual([]);
    expect(machine.staticFeatures()).toBeNull();
    machine.dispose();
  });

  it('WB-P2-01: isolates primary stage1Slot/staticFeatures in compare mode and clamps compare track inputs to envelope', async () => {
    const solvedRequests: EpisodeSolveRequest[] = [];
    const primarySf = makeStaticFeaturesFixture(3.15, 45.2);
    const compareASf = makeStaticFeaturesFixture(4.88, 51.0);
    const compareBSf = makeStaticFeaturesFixture(2.65, 43.0);

    const machine = createPhysicsMachine({
      episodeHost: {
        backendKind: 'custom',
        solve: async (req) => {
          solvedRequests.push(req);
          const isCompare = req.tracks.length >= 2;
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: makeBundle({
              episodeEpoch: req.episodeEpoch,
              mode: 'steady_trim',
              tracks: req.tracks.map((tr, idx) => ({
                id: tr.id,
                label: tr.label,
                sampleCount: 1,
                input: {
                  vehicle: tr.vehicle,
                  setup: tr.setup,
                  boundary: req.boundary,
                  excitation: req.excitation,
                },
                staticFeatures: isCompare ? (idx === 0 ? compareASf : compareBSf) : primarySf,
              })),
            }),
          };
        },
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
    });

    await machine.commitInput(machine.input()).solvePromise;
    expect(machine.staticFeatures()).toEqual(primarySf);
    expect(machine.getStage1Slot()?.staticFeatures).toEqual(primarySf);

    const rawA = createDefaultPhysicsInputV1();
    rawA.vehicle.dryMass = 1999;
    rawA.vehicle.frontSuspension.rodLength = 0.25;
    rawA.setup.torsionRateF = 9999;

    const rawB = createDefaultPhysicsInputV1();
    rawB.setup.torsionRateF = 1850;

    await machine.setCompareTracks([
      { id: 'cmp-a', label: 'Cmp A', vehicle: rawA.vehicle, setup: rawA.setup },
      { id: 'cmp-b', label: 'Cmp B', vehicle: rawB.vehicle, setup: rawB.setup },
    ]).solvePromise;

    const cmpReq = solvedRequests[solvedRequests.length - 1]!;
    expect(cmpReq.tracks).toHaveLength(2);
    expect(cmpReq.tracks[0]?.vehicle.dryMass).toBe(PRODUCT_ENVELOPE_B.vehicle.dryMass[1]);
    expect(cmpReq.tracks[0]?.vehicle.frontSuspension.rodLength).toBe(
      F1_2026_DEFAULT_MECHANISM.front.rodLength,
    );
    expect(cmpReq.tracks[0]?.setup.torsionRateF).toBe(PRODUCT_ENVELOPE_B.setup.torsionRateF[1]);

    expect(machine.getStage1Slot()?.staticFeatures).toEqual(primarySf);
    expect(machine.staticFeatures()).toEqual(primarySf);
    machine.dispose();
  });
});

describe('Stage 2A ReplayIoController, PlaybackMachine, CurveSegment, and ConditionTrim fixes', () => {
  it('GA-P2-03 & WB-P2-04: releases imported buffer on returnToLive/cloneToEditable, suppresses cancel toast, preserves gzip inputHash, and rejects uncached multi-track re-export', async () => {
    const expectedHash = 'e'.repeat(64);
    const input = createDefaultPhysicsInputV1();
    const { rawBytes, bundle } = makeReplayContainerWithHash(input, expectedHash);
    const gzipBuf = await compressDeterministicGzip(rawBytes);

    let activeBundle: EpisodeBundleV2 | null = null;
    let sourceKind: EpisodeSourceKind = 'live-experiment';
    const toasts: string[] = [];
    const exportReplaySpy = vi.fn(async (): Promise<ReplayExportResult> => ({
      format: 'fs01replay',
      compression: 'none',
      mimeType: 'application/octet-stream',
      suggestedFileName: 'fallback.fs01replay',
      byteLength: 8,
      sampleCount: 1,
      inputHash: '1'.repeat(64),
      data: new ArrayBuffer(8),
    }));

    let nativeSaveResult = { saved: false, path: null as string | null, byteLength: 0 };
    const fileSink: FileSink = {
      hasNativeDialog: true,
      saveBinary: vi.fn(async () => nativeSaveResult),
    };

    const ctrl = createReplayIoController({
      getSolverHost: () => ({
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: vi.fn(),
        decodeReplay: vi.fn(async (req) => ({
          episodeEpoch: req.episodeEpoch,
          status: 'ready' as const,
          bundle,
        })),
        exportReplay: exportReplaySpy,
      }),
      getPhysicsInput: () => input,
      getActiveBundle: () => activeBundle,
      getFocusTrackId: () => activeBundle?.tracks[0]?.id ?? null,
      getSourceKind: () => sourceKind,
      onImportedBundle: (res) => {
        activeBundle = res.bundle;
        sourceKind = 'imported-file';
      },
      onExitImported: () => {
        activeBundle = null;
        sourceKind = 'live-experiment';
      },
      onCloneImportedToEditable: () => {
        sourceKind = 'live-experiment';
      },
      showToast: (msg) => toasts.push(msg),
      fileSink,
    });

    await ctrl.importReplayFile(gzipBuf, 'compressed.fs01replay');
    expect(ctrl.getImportedContainerByteLength()).toBe(gzipBuf.byteLength);

    toasts.length = 0;
    const reExportGzipCancelled = await ctrl.exportReplayFile('fs01replay', 'gzip', true);
    expect(reExportGzipCancelled.inputHash).toBe(expectedHash);
    expect(toasts).toEqual([]);

    nativeSaveResult = { saved: true, path: '/tmp/out.fs01replay', byteLength: reExportGzipCancelled.byteLength };
    const reExportRawSaved = await ctrl.exportReplayFile('fs01replay', 'none', true);
    expect(reExportRawSaved.inputHash).toBe(expectedHash);
    expect(toasts.some((t) => t.includes('已导出'))).toBe(true);

    const reExportCsv = await ctrl.exportReplayFile('csv', 'none', false);
    expect(reExportCsv.inputHash).toBe(expectedHash);

    ctrl.returnToLive();
    expect(ctrl.getImportedContainerByteLength()).toBe(0);

    await ctrl.importReplayFile(gzipBuf, 'compressed2.fs01replay');
    expect(ctrl.getImportedContainerByteLength()).toBe(gzipBuf.byteLength);
    ctrl.cloneToEditable();
    expect(ctrl.getImportedContainerByteLength()).toBe(0);

    const multiTrackImported = makeBundle({
      episodeEpoch: 9,
      sourceKind: 'imported-file',
      mode: 'dynamic',
      tracks: [
        { id: 't1', label: 'Track 1', sampleCount: 10, input },
        { id: 't2', label: 'Track 2', sampleCount: 10, input },
      ],
    });
    activeBundle = multiTrackImported;
    sourceKind = 'imported-file';

    await expect(ctrl.exportReplayFile('fs01replay', 'gzip', false)).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
    });
    expect(exportReplaySpy).not.toHaveBeenCalled();

    ctrl.dispose();
  });

  it('WB-P2-05: cleans leftover waveform fields when switching segment type in updateCurveSegment', () => {
    const baseCurve: PiecewiseCurveV1 = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 1, y: 10 },
      ],
      segments: [{ kind: 'chirp', amplitude: 14, freqStart: 2, freqEnd: 12 }],
      clampOutside: true,
    };

    const asLinear = updateCurveSegment(baseCurve, 0, { kind: 'linear' });
    expect(asLinear.segments[0]).toEqual({ kind: 'linear' });
    expect('amplitude' in asLinear.segments[0]!).toBe(false);
    expect('cycles' in asLinear.segments[0]!).toBe(false);
    expect('freqStart' in asLinear.segments[0]!).toBe(false);
    expect('freqEnd' in asLinear.segments[0]!).toBe(false);

    const asSawtooth = updateCurveSegment(baseCurve, 0, { kind: 'sawtooth' });
    expect(asSawtooth.segments[0]).toEqual({ kind: 'sawtooth', amplitude: 14, cycles: 5 });
    expect('freqStart' in asSawtooth.segments[0]!).toBe(false);
    expect('freqEnd' in asSawtooth.segments[0]!).toBe(false);

    const asBump = updateCurveSegment(asSawtooth, 0, { kind: 'bump' });
    expect(asBump.segments[0]).toEqual({ kind: 'bump', amplitude: 14 });
    expect('cycles' in asBump.segments[0]!).toBe(false);

    const asSmooth = updateCurveSegment(asBump, 0, { kind: 'smooth' });
    expect(asSmooth.segments[0]).toEqual({ kind: 'smooth' });

    const excPreset = BUILTIN_EXCITATION_PRESETS.find((p) => p.excitation?.road?.corners[0]);
    if (excPreset?.excitation?.road?.corners[0]) {
      const origCorner = excPreset.excitation.road.corners[0];
      const origKind = origCorner.segments[0]!.kind;
      const mutated = updateCurveSegment(origCorner, 0, { kind: 'chirp', amplitude: 9, freqStart: 1, freqEnd: 8 });
      const restored = updateCurveSegment(mutated, 0, origCorner.segments[0]!);
      expect(restored.segments[0]).toEqual(origCorner.segments[0]);
      if (origKind === 'linear' || origKind === 'smooth') {
        const excCopy = structuredClone(excPreset.excitation);
        excCopy.road!.corners[0] = restored;
        expect(
          matchAlignedExcitationPresetId(excPreset.boundary, excCopy, BUILTIN_EXCITATION_PRESETS),
        ).toBe(excPreset.id);
      }
    }
  });

  it('WB-P2-06: PlaybackMachine.bindEpisode honors autoPlay: true when resetCursor: false', () => {
    const pb = createPlaybackMachine();
    pb.bindEpisode({ durationS: 2.0, activeExcitationDurationS: 1.5, sampleCount: 201 });
    pb.seekAndPause(asSimTimeSec(0.75));
    expect(pb.mode()).toBe('paused');
    expect(pb.cursorTimeS()).toBeCloseTo(0.75, 6);

    pb.bindEpisode(
      { durationS: 2.5, activeExcitationDurationS: 2.0, sampleCount: 251 },
      { resetCursor: false, autoPlay: true },
    );
    expect(pb.mode()).toBe('playing');
    expect(pb.cursorTimeS()).toBeCloseTo(0.75, 6);

    pb.seekAndPause(asSimTimeSec(2.5));
    pb.bindEpisode(
      { durationS: 2.5, activeExcitationDurationS: 2.0, sampleCount: 251 },
      { resetCursor: false, autoPlay: true },
    );
    expect(pb.mode()).toBe('playing');
    expect(pb.cursorTimeS()).toBe(0);

    pb.setSuspended(true);
    pb.bindEpisode(
      { durationS: 2.5, activeExcitationDurationS: 2.0, sampleCount: 251 },
      { resetCursor: false, autoPlay: true },
    );
    expect(pb.mode()).toBe('paused');
    pb.dispose();
  });

  it('WB-P2-07: resolveTargetLatGInputPatch rejects non-finite numbers cleanly', () => {
    expect(resolveTargetLatGInputPatch(Number.NaN, { speedKph: 200 })).toEqual({});
    expect(resolveTargetLatGInputPatch(Number.POSITIVE_INFINITY, { speedKph: 200 })).toEqual({});
    expect(resolveTargetLatGInputPatch(Number.NEGATIVE_INFINITY, { speedKph: 0 })).toEqual({});

    expect(resolveTargetLatGInputPatch(1.5, { speedKph: 0 })).toEqual({
      targetLatG: 1.5,
      speedKph: CORNER_DEFAULT_SPEED_KPH,
    });
    expect(resolveSpeedInputPatch(0.05, { targetLatG: 1.2, speedHold: true })).toEqual({
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    });
  });
});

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

function makeMockRenderer(spies: {
  readonly renderFrame: ReturnType<typeof vi.fn>;
  readonly resize: ReturnType<typeof vi.fn>;
  readonly dispose: ReturnType<typeof vi.fn>;
}): RendererEngine {
  return {
    cameraController: { setDragging: vi.fn(), orbitBy: vi.fn(), panBy: vi.fn(), zoomAt: vi.fn() },
    getActiveBackend: () => 'webgpu',
    setRenderBackend: vi.fn(async () => 'webgpu'),
    driveToAnchor: vi.fn(),
    setCameraProjection: vi.fn(),
    resolveCameraAnchorPose: (id: CameraAnchorId) => {
      const spec = CAMERA_ANCHOR_SPECS[id];
      return {
        theta: spec.theta,
        phi: spec.phi,
        zoom: spec.zoom,
        target: [spec.target[0], spec.target[1], spec.target[2]],
        projection: spec.projection,
      };
    },
    getCameraPoseSnapshot: () => createDefaultCameraPoseSnapshot(),
    onCameraPoseChange: () => () => {},
    resetCamera: vi.fn(),
    setSceneOverlays: vi.fn(),
    setDisplayPreferences: vi.fn(),
    setTrackGeometry: vi.fn(),
    hoverSubsystem: () => null,
    pickSubsystem: () => null,
    getPickingStats: () => ({ obbCount: 17, subsystemCount: 11, raycasterCalls: 0 }),
    getGraphicsTelemetry: () => ({
      backend: 'webgpu',
      adapterName: 'Test GPU',
      adapterVendor: '',
      adapterArchitecture: '',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 800,
      effectiveRenderHeight: 500,
      effectiveRenderScalePct: 100,
      clampedByHardwareLimit: false,
      shadowResolution: 1024,
      geometryTier: 'high',
      antiAliasing: 'smaa',
      gtaoTier: 'medium',
      bloomIntensity: 0.3,
      fpsCap: 'uncapped',
      targetFrameIntervalMs: 0,
      fps: 60,
      cpuFrameMs: 1,
      gpuFrameMs: null,
    }),
    getStats: () => ({ drawCalls: 24, mainSceneDrawCalls: 24, triangles: 1000, cpuFrameMs: 1 }),
    resize: spies.resize,
    renderFrame: spies.renderFrame,
    captureFrameCanvas: async () => ({ width: 1280, height: 720 } as unknown as HTMLCanvasElement),
    dispose: spies.dispose,
  } as unknown as RendererEngine;
}

describe('Stage 2A WorkstationStore integration (WR-P2-10, WB-P1-07/08/13, GA-P2-03)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it('WR-P2-10 & WB-P1-07: eliminates compareBusy race, populates compareError, prunes deleted compare preset, and never persists un-solved drafts', async () => {
    const storage = new MemoryStorage();
    const pending: Array<{
      req: EpisodeSolveRequest;
      resolve: (res: EpisodeSolveHostResult) => void;
      reject: (err: Error) => void;
    }> = [];
    let allowFeasible = true;

    const store = createWorkstationStore({
      storage,
      evaluateFeasibility: (req) => ({
        feasible: allowFeasible,
        violations: allowFeasible
          ? []
          : [
              {
                id: 'trim.compare_fail',
                margin: 1,
                unit: 'G',
                message: '对比工况超限',
                involvedPaths: ['boundary.targetLatG'],
              },
            ],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: allowFeasible ? [[r.min, r.max]] : [],
          bestApproachValue: r.min,
          minViolationMargin: allowFeasible ? 0 : 1,
        })),
      }),
      episodeSolver: {
        backendKind: 'custom',
        solve: (req) =>
          new Promise<EpisodeSolveHostResult>((resolve, reject) => {
            pending.push({ req, resolve, reject });
          }),
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    const bootP = store.boot();
    await vi.waitFor(() => expect(pending.length).toBe(1));
    const initSolve = pending.shift()!;
    initSolve.resolve({
      episodeEpoch: initSolve.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: initSolve.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1 }],
      }),
    });
    await bootP;

    const committedEdit = store.physics.patchSetup({ torsionRateF: 1730 });
    const solveEdit = pending.shift()!;
    solveEdit.resolve({
      episodeEpoch: solveEdit.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: solveEdit.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1, input: committedEdit.input }],
      }),
    });
    await committedEdit.solvePromise;
    expect(loadPersistedPhysicsInput(storage).value.setup.torsionRateF).toBe(1730);

    const draftEdit = store.physics.patchSetup({ torsionRateF: 2190 });
    expect(store.physics.status()).toBe('solving');
    expect(loadPersistedPhysicsInput(storage).value.setup.torsionRateF).toBe(1730);
    await store.physics.cancelSolve();
    expect(store.physics.setup().torsionRateF).toBe(1730);
    expect(loadPersistedPhysicsInput(storage).value.setup.torsionRateF).toBe(1730);
    pending.shift()!.resolve({ episodeEpoch: draftEdit.episodeEpoch, cancelled: true });
    await draftEdit.solvePromise;

    const saved = store.setupTabs.savePreset('User Compare Spec');
    expect(saved.preset.id).toBeTruthy();

    store.oscilloscopeStack.setComparePresetIds([
      BUILTIN_VEHICLE_PRESETS[0]!.id,
      BUILTIN_VEHICLE_PRESETS[1]!.id,
    ]);
    expect(store.oscilloscopeStack.compareBusy()).toBe(true);
    const cmpSolve1 = pending.shift()!;

    store.oscilloscopeStack.setComparePresetIds([
      BUILTIN_VEHICLE_PRESETS[0]!.id,
      saved.preset.id,
    ]);
    expect(store.oscilloscopeStack.compareBusy()).toBe(true);
    const cmpSolve2 = pending.shift()!;

    cmpSolve1.resolve({ episodeEpoch: cmpSolve1.req.episodeEpoch, cancelled: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.oscilloscopeStack.compareBusy()).toBe(true);

    cmpSolve2.resolve({
      episodeEpoch: cmpSolve2.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: cmpSolve2.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: cmpSolve2.req.tracks.map((tr) => ({
          id: tr.id,
          label: tr.label,
          sampleCount: 1,
        })),
      }),
    });
    await vi.waitFor(() => expect(store.oscilloscopeStack.compareBusy()).toBe(false));
    expect(store.sourceMode?.()).toBe('live-compare');
    expect(store.oscilloscopeStack.compareError()).toBeNull();

    const del = store.setupTabs.deletePreset(saved.preset.id);
    expect(del.deleted).toBe(true);
    expect(store.oscilloscopeStack.comparePresetIds()).not.toContain(saved.preset.id);
    expect(store.oscilloscopeStack.compareResults()).toEqual([]);
    expect(store.sourceMode?.()).toBe('live-single');
    if (pending.length > 0) {
      const afterDel = pending.shift()!;
      afterDel.resolve({
        episodeEpoch: afterDel.req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: makeBundle({
          episodeEpoch: afterDel.req.episodeEpoch,
          mode: 'steady_trim',
          tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1 }],
        }),
      });
    }

    store.oscilloscopeStack.setComparePresetIds([
      BUILTIN_VEHICLE_PRESETS[0]!.id,
      BUILTIN_VEHICLE_PRESETS[2]!.id,
    ]);
    const failingCmp = pending.shift()!;
    failingCmp.reject(new Error('compare solver exploded'));
    await vi.waitFor(() => expect(store.oscilloscopeStack.compareBusy()).toBe(false));
    expect(store.oscilloscopeStack.compareError()).toContain('compare solver exploded');

    allowFeasible = false;
    store.physics.patchSetup({ torsionRateF: 1750 });
    expect(store.sourceMode?.()).toBe('live-suspended');
    expect(store.oscilloscopeStack.addLane('loads')).toBeNull();
    expect(store.permissions?.().canManageCompare).toBe(false);
    expect(store.permissions?.().canExportTrajectory).toBe(false);
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
  });

  it('WB-P1-13 & GA-P2-03 & WB-P1-05/06: pauses/resumes RAF without rebuilding renderer on sweep switch, disables poster in sweep, and routes exit/clone through replayIo', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    const cancelRafSpy = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafSeq += 1;
      rafQueue.set(rafSeq, cb);
      return rafSeq;
    });
    vi.stubGlobal('cancelAnimationFrame', cancelRafSpy);

    const renderSpies = {
      renderFrame: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
    };
    const rendererFactory = vi.fn(async () => makeMockRenderer(renderSpies));

    const presetC = BUILTIN_VEHICLE_PRESETS[2]!;
    const importedInput = createDefaultPhysicsInputV1();
    importedInput.vehicle = structuredClone(presetC.vehicle);
    importedInput.setup = { ...presetC.setup };
    const { rawBytes, bundle: importedBundle } = makeReplayContainerWithHash(
      importedInput,
      'f'.repeat(64),
    );

    const solvedRequests: EpisodeSolveRequest[] = [];
    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => {
          solvedRequests.push(req);
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: makeBundle({
              episodeEpoch: req.episodeEpoch,
              mode: 'steady_trim',
              tracks: req.tracks.map((tr) => ({
                id: tr.id,
                label: tr.label,
                sampleCount: 1,
                input: {
                  vehicle: tr.vehicle,
                  setup: tr.setup,
                  boundary: req.boundary,
                  excitation: req.excitation,
                },
              })),
            }),
          };
        },
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: async () => ({
          episodeEpoch: 1,
          status: 'ready',
          bundle: importedBundle,
        }),
      },
      rendererFactory,
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    await store.boot();
    await store.viewport.mountViewport({
      clientWidth: 800,
      clientHeight: 500,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 500 }),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLElement);

    expect(rendererFactory).toHaveBeenCalledTimes(1);
    expect(rafQueue.size).toBe(1);
    expect(store.permissions?.().canExportPoster).toBe(true);

    store.setWorkspaceMode('sweep');
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
    expect(await store.exportPoster({ download: false })).toBeNull();
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(rafQueue.size).toBe(0);
    expect(renderSpies.dispose).not.toHaveBeenCalled();

    store.setWorkspaceMode('rig');
    expect(store.permissions?.().canExportPoster).toBe(true);
    expect(rendererFactory).toHaveBeenCalledTimes(1);
    expect(renderSpies.dispose).not.toHaveBeenCalled();
    expect(renderSpies.resize).toHaveBeenCalledWith(800, 500);
    expect(rafQueue.size).toBe(1);

    store.oscilloscopeStack.setComparePresetIds([
      BUILTIN_VEHICLE_PRESETS[0]!.id,
      BUILTIN_VEHICLE_PRESETS[1]!.id,
    ]);
    await vi.waitFor(() => expect(store.sourceMode?.()).toBe('live-compare'));

    await store.oscilloscopeStack.importReplayFile(rawBytes, 'presetC.fs01replay');
    expect(store.sourceMode?.()).toBe('imported-readonly');
    expect(store.permissions?.().canEditSetup).toBe(false);
    expect(store.permissions?.().canManageCompare).toBe(false);
    expect(store.oscilloscopeStack.comparePresetIds()).toEqual([]);
    expect(store.setupTabs.alignedPresetId()).toBe(presetC.id);
    expect(store.physics.setup().aeroLevel).toBe(presetC.setup.aeroLevel);

    const exited = store.physics.exitImportedFile();
    expect(exited.accepted).toBe(true);
    await exited.solvePromise;
    expect(store.sourceMode?.()).toBe('live-single');
    expect(store.physics.setup().aeroLevel).toBe(createDefaultPhysicsInputV1().setup.aeroLevel);

    await store.oscilloscopeStack.importReplayFile(rawBytes, 'presetC2.fs01replay');
    expect(store.sourceMode?.()).toBe('imported-readonly');
    const cloned = store.physics.cloneImportedToEditable();
    expect(cloned?.accepted).toBe(true);
    await cloned?.solvePromise;
    expect(store.sourceMode?.()).toBe('live-single');
    expect(store.oscilloscopeStack.comparePresetIds()).toEqual([]);
    const lastSolve = solvedRequests[solvedRequests.length - 1]!;
    expect(lastSolve.tracks).toHaveLength(1);
    expect(lastSolve.tracks[0]?.setup.aeroLevel).toBe(presetC.setup.aeroLevel);
  });
});
