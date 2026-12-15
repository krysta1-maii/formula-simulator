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
  type CameraAnchorId,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type EpisodeSourceKind,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
  type PiecewiseCurveV1,
  type ReplayHeaderV2,
  type SolvedEpisodeSnapshot,
  type StaticFeatures,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import { encodeEpisodeBundle } from '../../../packages/protocol/src/episode-bundle';
import { encodeReplayContainer } from '../../../packages/protocol/src/replay-codec';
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
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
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
    version: 3,
    episodeEpoch: params.episodeEpoch,
    mode,
    sourceKind,
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 87,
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
        expect(deriveWorkstationPermissions(mode, surface, true)).toEqual(expectedTable[mode][surface]);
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
        rigPresenting: () => true,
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
          viewport: { presenting: () => true },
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

  it('derives suspended and compareTrackCount from single authoritative physics source without OR-chains or Math.max', () => {
    const stalePlaybackStore = {
      workspaceMode: () => 'rig' as const,
      physics: {
        sourceKind: () => 'live-experiment' as const,
        suspended: () => false,
        compareTrackCount: () => 0,
        tracks: () => [{ id: 'a' }, { id: 'b' }],
      },
      playback: {
        suspended: () => true,
      },
      oscilloscopeStack: {
        suspended: () => true,
        comparePresetIds: () => ['preset-a', 'preset-b'],
      },
    };
    expect(resolveStoreSourceMode(stalePlaybackStore)).toBe('live-single');
    expect(resolveStorePermissions(stalePlaybackStore).canExportTrajectory).toBe(true);
    expect(resolveStorePermissions(stalePlaybackStore).canManageCompare).toBe(true);

    const compareStore = {
      workspaceMode: () => 'rig' as const,
      physics: {
        sourceKind: () => 'live-experiment' as const,
        suspended: () => false,
        compareTrackCount: () => 2,
      },
      oscilloscopeStack: {
        comparePresetIds: () => [],
      },
    };
    expect(resolveStoreSourceMode(compareStore)).toBe('live-compare');

    const suspendedStore = {
      workspaceMode: () => 'rig' as const,
      physics: {
        sourceKind: () => 'live-experiment' as const,
        suspended: () => true,
        compareTrackCount: () => 2,
      },
    };
    expect(resolveStoreSourceMode(suspendedStore)).toBe('live-suspended');
    expect(resolveStorePermissions(suspendedStore).canExportTrajectory).toBe(false);
  });

  it('gates canExportPoster and canUseRigShortcuts on rigPresenting and fails closed when omitted or false', () => {
    const modes: readonly WorkstationSourceMode[] = [
      'live-single',
      'live-compare',
      'live-suspended',
      'imported-readonly',
    ];
    const surfaces: readonly WorkspaceSurface[] = ['rig', 'sweep'];

    for (const mode of modes) {
      for (const surface of surfaces) {
        const presenting = deriveWorkstationPermissions(mode, surface, true);
        const notPresenting = deriveWorkstationPermissions(mode, surface, false);
        const runtimeOmitted = deriveWorkstationPermissions(
          mode,
          surface,
          undefined as unknown as boolean,
        );

        expect(notPresenting).toEqual({
          canEditSetup: presenting.canEditSetup,
          canManageCompare: presenting.canManageCompare,
          canExportTrajectory: presenting.canExportTrajectory,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });
        expect(runtimeOmitted).toEqual(notPresenting);
      }
    }

    const observed: Array<{
      rigPresenting: boolean;
      perms: WorkstationPermissions;
    }> = [];

    let disposeRoot: (() => void) | null = null;
    let runChecks: (() => void) | null = null;
    createRoot((dispose) => {
      disposeRoot = dispose;
      const [sourceKind, setSourceKind] = createSignal<EpisodeSourceKind>('live-experiment');
      const [suspended, setSuspended] = createSignal(false);
      const [compareTrackCount, setCompareTrackCount] = createSignal(0);
      const [surface, setSurface] = createSignal<WorkspaceSurface>('rig');
      const [rigPresenting, setRigPresenting] = createSignal(false);

      const gatedMachine = createWorkstationSourceModeMachine({
        sourceKind,
        suspended,
        compareTrackCount,
        surface,
        rigPresenting,
      });

      const alwaysPresentingMachine = createWorkstationSourceModeMachine({
        sourceKind,
        suspended,
        compareTrackCount,
        surface,
        rigPresenting: () => true,
      });

      createEffect(() => {
        observed.push({
          rigPresenting: rigPresenting(),
          perms: gatedMachine.permissions(),
        });
      });

      runChecks = () => {
        expect(alwaysPresentingMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        });

        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        setCompareTrackCount(2);
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        setSourceKind('imported-file');
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: false,
          canManageCompare: false,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        setRigPresenting(true);
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: false,
          canManageCompare: false,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        });

        setSourceKind('live-experiment');
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        });

        setSuspended(true);
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: false,
          canExportTrajectory: false,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        setSuspended(false);
        setSurface('sweep');
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        setSurface('rig');
        setRigPresenting(false);
        expect(gatedMachine.permissions()).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        const baseStore = {
          workspaceMode: surface,
          physics: { sourceKind, suspended, compareTrackCount },
        };
        expect(resolveStorePermissions(baseStore)).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });
        expect(resolveStorePermissions({ ...baseStore, viewport: {} })).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });
        expect(resolveStorePermissions({ ...baseStore, viewport: { presenting: rigPresenting } })).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: false,
          canUseRigShortcuts: false,
        });

        setRigPresenting(true);
        expect(resolveStorePermissions({ ...baseStore, viewport: { presenting: rigPresenting } })).toEqual({
          canEditSetup: true,
          canManageCompare: true,
          canExportTrajectory: true,
          canExportPoster: true,
          canUseRigShortcuts: true,
        });
      };
    });

    runChecks!();
    disposeRoot!();

    expect(observed.some((entry) => !entry.rigPresenting && !entry.perms.canExportPoster)).toBe(true);
    expect(observed.some((entry) => entry.rigPresenting && entry.perms.canExportPoster)).toBe(true);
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

    let activeSnapshot: SolvedEpisodeSnapshot | null = null;
    let sourceKind: EpisodeSourceKind = 'live-experiment';
    const buildTestSnapshot = (b: EpisodeBundleV2, hash: string): SolvedEpisodeSnapshot => {
      const headers: Record<string, ReplayHeaderV2> = {};
      for (const tr of b.tracks) {
        headers[tr.id] = Object.freeze({
          formatMajor: FS01_REPLAY_FORMAT_MAJOR,
          formatMinor: FS01_REPLAY_FORMAT_MINOR,
          contract: FS01_REPLAY_CONTRACT_ID,
          appVersion: '0.13.1',
          createdAt: '2026-12-10T00:00:00.000Z',
          stepHz: b.stepHz,
          sampleHz: b.sampleHz,
          seed: 0,
          input: tr.geometrySnapshot.inputSnapshot ?? input,
          inputHash: hash,
          terminationKind: tr.terminationKind,
          activeExcitationDurationS: tr.activeExcitationDurationS,
          totalDurationS: tr.totalDurationS,
          settlingTimeS: tr.settlingTimeS,
          sampleCount: tr.sampleCount,
          thermalModel: 'brake-disc-v1',
          initialTrim: null,
          staticFeatures: tr.staticFeatures,
          summary: tr.summary,
        });
      }
      return Object.freeze({
        episodeEpoch: b.episodeEpoch,
        solvedInput: input,
        inputHash: hash,
        stepHz: b.stepHz,
        seed: 0,
        bundle: b,
        trackHeaders: Object.freeze(headers),
      });
    };
    const toasts: string[] = [];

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
      }),
      getSolvedSnapshot: () => activeSnapshot,
      getActiveBundle: () => activeSnapshot?.bundle ?? null,
      getFocusTrackId: () => activeSnapshot?.bundle.tracks[0]?.id ?? null,
      getSourceKind: () => sourceKind,
      onImportedBundle: (res) => {
        activeSnapshot = buildTestSnapshot(res.bundle, res.replayHeader?.inputHash ?? expectedHash);
        sourceKind = 'imported-file';
      },
      onExitImported: () => {
        activeSnapshot = null;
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
    activeSnapshot = buildTestSnapshot(multiTrackImported, expectedHash);
    sourceKind = 'imported-file';

    await expect(ctrl.exportReplayFile('fs01replay', 'gzip', false)).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
    });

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
      slopeDeg: 0,
      bankDeg: 0,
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

    const flushRafOnce = (timestamp: number): void => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(timestamp);
      }
    };

    expect(rendererFactory).toHaveBeenCalledTimes(1);
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
    expect(rafQueue.size).toBe(2);

    flushRafOnce(16);
    await vi.waitFor(() => expect(store.viewport.presenting?.()).toBe(true));
    expect(rafQueue.size).toBe(1);
    expect(store.permissions?.().canExportPoster).toBe(true);
    expect(store.permissions?.().canUseRigShortcuts).toBe(true);

    store.setWorkspaceMode('sweep');
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
    expect(await store.exportPoster({ download: false })).toBeNull();
    expect(cancelRafSpy).toHaveBeenCalled();
    expect(rafQueue.size).toBe(0);
    expect(renderSpies.dispose).not.toHaveBeenCalled();

    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
    expect(rendererFactory).toHaveBeenCalledTimes(1);
    expect(renderSpies.dispose).not.toHaveBeenCalled();
    expect(renderSpies.resize).toHaveBeenCalledWith(800, 500);
    await vi.waitFor(() => expect(rafQueue.size).toBe(2));

    flushRafOnce(32);
    await vi.waitFor(() => expect(store.viewport.presenting?.()).toBe(true));
    expect(store.permissions?.().canExportPoster).toBe(true);
    expect(store.permissions?.().canUseRigShortcuts).toBe(true);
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

function makeCompletedSweepResult(req: SweepRequest): SweepResult {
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
  const cellStatus = new Uint16Array(total);
  return {
    runId: req.runId,
    status: 'completed',
    axes: [
      { ...req.axes[0], values: xValues },
      { ...req.axes[1], values: yValues },
    ],
    metrics: req.metrics.map((metric, mIdx) => {
      const values = new Float64Array(total);
      for (let i = 0; i < total; i += 1) {
        values[i] = (mIdx + 1) * 10 + i * 0.25;
      }
      return { metric, values };
    }),
    cellStatus,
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
}

function makeInstantNativeSweepRunner(): NativeSweepRunner {
  let disposed = false;
  return {
    get activeRunId() {
      return null;
    },
    get isDisposed() {
      return disposed;
    },
    async startSweep(request) {
      return makeCompletedSweepResult(request);
    },
    async cancelSweep() {},
    async releaseResult() {},
    async exportParquet() {
      return { saved: false, path: null, byteLength: 0 };
    },
    async dispose() {
      disposed = true;
    },
  };
}

describe('PR-2 A1 PhysicsMachine canApplySetupPatch pre-check and workstation safe restore', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('evaluates single-point feasibility with zero slices and zero side effects, allows lenient hosts, and rejects disposed/imported/compare states', async () => {
    const lenient = createPhysicsMachine();
    cleanups.push(() => lenient.dispose());
    expect(lenient.canApplySetupPatch({ aeroLevel: 0, brakeBias: 52 })).toBe(true);
    expect(lenient.canApplySetupPatch({ aeroLevel: Number.NaN })).toBe(false);
    lenient.dispose();
    expect(lenient.canApplySetupPatch({ aeroLevel: 50 })).toBe(false);

    const evalCalls: Array<{ req: FeasibilityEvalRequest; report: FeasibilityReportV1 }> = [];
    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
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
    }));

    const machine = createPhysicsMachine({
      episodeHost: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      evaluateFeasibility: (req: FeasibilityEvalRequest): FeasibilityReportV1 => {
        const infeasible =
          req.input.boundary.speedKph >= 180
          && Math.abs(req.input.boundary.targetLatG) >= 1.5
          && req.input.setup.aeroLevel <= 10;
        const report: FeasibilityReportV1 = {
          feasible: !infeasible,
          violations: infeasible
            ? [
                {
                  id: 'trim.corner_grip_envelope',
                  margin: 0.45,
                  unit: 'G',
                  message: '高速弯道下压力不足',
                  involvedPaths: ['setup.aeroLevel', 'boundary.targetLatG'],
                },
              ]
            : [],
          slices: req.parameterRanges.map((r) => ({
            path: r.path,
            intervals: infeasible ? [] : [[r.min, r.max]],
            bestApproachValue: r.min,
            minViolationMargin: infeasible ? 0.45 : 0,
          })),
        };
        evalCalls.push({ req, report });
        return report;
      },
    });
    cleanups.push(() => machine.dispose());

    await machine.patchBoundary({ speedKph: 200, targetLatG: 1.8, speedHold: true }).solvePromise;
    expect(machine.status()).toBe('ready');
    expect(machine.suspended()).toBe(false);

    const listenerSpy = vi.fn();
    const unsub = machine.subscribe(listenerSpy);
    const setupBefore = { ...machine.setup() };
    const epochBefore = machine.episodeEpoch();
    const cacheStatsBefore = { ...machine.cacheStats() };
    const solveCallsBefore = solveSpy.mock.calls.length;
    evalCalls.length = 0;

    expect(machine.canApplySetupPatch({ aeroLevel: 0, brakeBias: 52 })).toBe(false);
    expect(evalCalls).toHaveLength(1);
    expect(evalCalls[0]!.req.parameterRanges).toEqual([]);
    expect(evalCalls[0]!.report.slices).toHaveLength(0);
    expect(evalCalls[0]!.req.input.setup.aeroLevel).toBe(0);
    expect(evalCalls[0]!.req.input.setup.brakeBias).toBe(52);
    expect(evalCalls[0]!.req.input.boundary.speedKph).toBe(200);
    expect(evalCalls[0]!.req.input.boundary.targetLatG).toBe(1.8);
    expect(machine.setup()).toEqual(setupBefore);
    expect(machine.episodeEpoch()).toBe(epochBefore);
    expect(machine.status()).toBe('ready');
    expect(machine.suspended()).toBe(false);
    expect(machine.cacheStats()).toEqual(cacheStatsBefore);
    expect(listenerSpy).not.toHaveBeenCalled();
    expect(solveSpy).toHaveBeenCalledTimes(solveCallsBefore);

    evalCalls.length = 0;
    expect(machine.canApplySetupPatch({ aeroLevel: 72, brakeBias: 54 })).toBe(true);
    expect(evalCalls).toHaveLength(1);
    expect(evalCalls[0]!.req.parameterRanges).toEqual([]);
    expect(evalCalls[0]!.report.slices).toHaveLength(0);
    expect(machine.setup()).toEqual(setupBefore);
    expect(machine.episodeEpoch()).toBe(epochBefore);
    expect(listenerSpy).not.toHaveBeenCalled();
    unsub();

    const presetA = BUILTIN_VEHICLE_PRESETS[0]!;
    const presetB = BUILTIN_VEHICLE_PRESETS[1]!;
    await machine.setCompareTracks([
      { id: presetA.id, label: presetA.name, vehicle: presetA.vehicle, setup: presetA.setup },
      { id: presetB.id, label: presetB.name, vehicle: presetB.vehicle, setup: presetB.setup },
    ]).solvePromise;
    expect(machine.isCompareActive()).toBe(true);
    evalCalls.length = 0;
    expect(machine.canApplySetupPatch({ aeroLevel: 72 })).toBe(false);
    expect(evalCalls).toHaveLength(0);

    await machine.setCompareTracks([]).solvePromise;
    expect(machine.isCompareActive()).toBe(false);
    expect(machine.canApplySetupPatch({ aeroLevel: 72 })).toBe(true);

    const importedBundle = makeBundle({
      episodeEpoch: 99,
      sourceKind: 'imported-file',
      mode: 'dynamic',
      tracks: [{ id: 'imp', label: 'Imported', sampleCount: 10, input: machine.input() }],
    });
    machine.loadImportedEpisode(importedBundle, { fileName: 'readonly.fs01replay' });
    expect(machine.sourceKind()).toBe('imported-file');
    evalCalls.length = 0;
    expect(machine.canApplySetupPatch({ aeroLevel: 72 })).toBe(false);
    expect(evalCalls).toHaveLength(0);

    await machine.exitImportedFile().solvePromise;
    expect(machine.sourceKind()).toBe('live-experiment');
    expect(machine.canApplySetupPatch({ aeroLevel: 72 })).toBe(true);

    machine.dispose();
    evalCalls.length = 0;
    expect(machine.canApplySetupPatch({ aeroLevel: 72 })).toBe(false);
    expect(evalCalls).toHaveLength(0);
  });

  it('rejects cross-regime infeasible sweep cell and active compare apply in workstation with zero side effects and zero slice scans', async () => {
    const evalCalls: Array<{ req: FeasibilityEvalRequest; report: FeasibilityReportV1 }> = [];
    const solveSpy = vi.fn(async (req: EpisodeSolveRequest): Promise<EpisodeSolveHostResult> => ({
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
    }));

    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility: (req: FeasibilityEvalRequest): FeasibilityReportV1 => {
        const infeasible =
          req.input.boundary.speedKph >= 180
          && Math.abs(req.input.boundary.targetLatG) >= 1.5
          && req.input.setup.aeroLevel <= 10;
        const report: FeasibilityReportV1 = {
          feasible: !infeasible,
          violations: infeasible
            ? [
                {
                  id: 'trim.corner_grip_envelope',
                  margin: 0.4,
                  unit: 'G',
                  message: '高速弯道不可行',
                  involvedPaths: ['setup.aeroLevel'],
                },
              ]
            : [],
          slices: req.parameterRanges.map((r) => ({
            path: r.path,
            intervals: infeasible ? [] : [[r.min, r.max]],
            bestApproachValue: r.min,
            minViolationMargin: infeasible ? 0.4 : 0,
          })),
        };
        evalCalls.push({ req, report });
        return report;
      },
      episodeSolver: {
        backendKind: 'custom',
        solve: solveSpy,
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      sweepOptions: {
        nativeSweepRunner: makeInstantNativeSweepRunner(),
      },
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    await store.boot();
    await store.physics.patchBoundary({ speedKph: 200, targetLatG: 1.8, speedHold: true }).solvePromise;
    expect(store.physics.status()).toBe('ready');

    store.sweep.setXAxis('setup.aeroLevel');
    store.sweep.setYAxis('setup.brakeBias');
    store.sweep.setXRange(0, 100);
    store.sweep.setYRange(52, 68);
    store.sweep.setManeuver('launch');
    await store.sweep.startSweep();

    const setupBefore = { ...store.physics.setup() };
    const epochBefore = store.physics.episodeEpoch();
    const solveCallsBefore = solveSpy.mock.calls.length;
    evalCalls.length = 0;

    const rejected = await store.sweep.applyCell(0, 0);
    expect(rejected).toBeNull();
    expect(store.toastMessage()).toContain('未套用');
    expect(store.physics.setup()).toEqual(setupBefore);
    expect(store.physics.episodeEpoch()).toBe(epochBefore);
    expect(store.physics.status()).toBe('ready');
    expect(store.physics.suspended()).toBe(false);
    expect(solveSpy).toHaveBeenCalledTimes(solveCallsBefore);
    expect(evalCalls).toHaveLength(1);
    expect(evalCalls[0]!.req.parameterRanges).toEqual([]);
    expect(evalCalls[0]!.report.slices).toHaveLength(0);

    store.oscilloscopeStack.setComparePresetIds([
      BUILTIN_VEHICLE_PRESETS[0]!.id,
      BUILTIN_VEHICLE_PRESETS[1]!.id,
    ]);
    await vi.waitFor(() => expect(store.sourceMode?.()).toBe('live-compare'));

    const compareSetupBefore = { ...store.physics.setup() };
    const compareEpochBefore = store.physics.episodeEpoch();
    const compareSolveCallsBefore = solveSpy.mock.calls.length;
    evalCalls.length = 0;

    const compareRejected = await store.sweep.applyCell(15, 15);
    expect(compareRejected).toBeNull();
    expect(store.toastMessage()).toContain('未套用');
    expect(store.physics.setup()).toEqual(compareSetupBefore);
    expect(store.physics.episodeEpoch()).toBe(compareEpochBefore);
    expect(store.physics.status()).toBe('ready');
    expect(solveSpy).toHaveBeenCalledTimes(compareSolveCallsBefore);
    expect(evalCalls).toHaveLength(0);
  });

  it('safely restores original input when sweep apply settles into error or suspended with unchanged input reference', async () => {
    const pending: Array<{
      req: EpisodeSolveRequest;
      resolve: (res: EpisodeSolveHostResult) => void;
      reject: (err: Error) => void;
    }> = [];

    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility: (req) => ({
        feasible: true,
        violations: [],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: [[r.min, r.max]],
          bestApproachValue: r.min,
          minViolationMargin: 0,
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
      sweepOptions: {
        nativeSweepRunner: makeInstantNativeSweepRunner(),
      },
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    const bootPromise = store.boot();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const bootSolve = pending.shift()!;
    bootSolve.resolve({
      episodeEpoch: bootSolve.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: bootSolve.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1, input: store.physics.input() }],
      }),
    });
    await bootPromise;

    const originalAero = store.physics.setup().aeroLevel;
    const originalBias = store.physics.setup().brakeBias;

    store.sweep.setXAxis('setup.aeroLevel');
    store.sweep.setYAxis('setup.brakeBias');
    store.sweep.setXRange(20, 80);
    store.sweep.setYRange(52, 60);
    await store.sweep.startSweep();

    const errorApplyPromise = store.sweep.applyCell(0, 0);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    expect(store.sweep.applyingCell()).toBe(true);
    expect(pending[0]!.req.tracks[0]!.setup.aeroLevel).toBe(20);
    expect(pending[0]!.req.tracks[0]!.setup.brakeBias).toBe(52);
    expect(store.physics.setup().aeroLevel).toBe(originalAero);
    expect(store.physics.setup().brakeBias).toBe(originalBias);
    expect(store.physics.status()).toBe('ready');
    expect(store.physics.suspended()).toBe(false);

    pending.shift()!.reject(new Error('solver crashed mid-flight'));
    const errorApplyResult = await errorApplyPromise;
    expect(errorApplyResult).toBeNull();
    expect(store.toastMessage()).toContain('未套用');
    expect(store.physics.setup().aeroLevel).toBe(originalAero);
    expect(store.physics.setup().brakeBias).toBe(originalBias);
    expect(store.physics.status()).toBe('ready');
    expect(store.physics.suspended()).toBe(false);

    const suspendedStore = createWorkstationStore({
      storage: null,
      evaluateFeasibility: (req) => {
        const failFullCheck = req.parameterRanges.length > 0 && req.input.setup.aeroLevel <= 25;
        return {
          feasible: !failFullCheck,
          violations: failFullCheck
            ? [
                {
                  id: 'trim.full_check_infeasible',
                  margin: 0.5,
                  unit: 'G',
                  message: '完整可行域校验失败',
                  involvedPaths: ['setup.aeroLevel'],
                },
              ]
            : [],
          slices: req.parameterRanges.map((r) => ({
            path: r.path,
            intervals: failFullCheck ? [] : [[r.min, r.max]],
            bestApproachValue: r.min,
            minViolationMargin: failFullCheck ? 0.5 : 0,
          })),
        };
      },
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: makeBundle({
            episodeEpoch: req.episodeEpoch,
            mode: 'steady_trim',
            tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1 }],
          }),
        }),
        cancel: vi.fn(async (episodeEpoch) => ({ episodeEpoch, cancelled: true })),
        decodeReplay: vi.fn(),
      },
      sweepOptions: {
        nativeSweepRunner: makeInstantNativeSweepRunner(),
      },
      autoStart: false,
    });
    cleanups.push(() => suspendedStore.dispose());

    await suspendedStore.boot();
    const origSuspendedAero = suspendedStore.physics.setup().aeroLevel;
    const origSuspendedBias = suspendedStore.physics.setup().brakeBias;

    suspendedStore.sweep.setXAxis('setup.aeroLevel');
    suspendedStore.sweep.setYAxis('setup.brakeBias');
    suspendedStore.sweep.setXRange(20, 80);
    suspendedStore.sweep.setYRange(52, 60);
    await suspendedStore.sweep.startSweep();

    const suspendedApplyResult = await suspendedStore.sweep.applyCell(0, 0);
    expect(suspendedApplyResult).toBeNull();
    expect(suspendedStore.toastMessage()).toContain('未套用');
    expect(suspendedStore.physics.setup().aeroLevel).toBe(origSuspendedAero);
    expect(suspendedStore.physics.setup().brakeBias).toBe(origSuspendedBias);
    expect(suspendedStore.physics.status()).toBe('ready');
    expect(suspendedStore.physics.suspended()).toBe(false);
  });

  it('does not roll back when the user makes a newer edit before a failing sweep apply resolves', async () => {
    const pending: Array<{
      req: EpisodeSolveRequest;
      resolve: (res: EpisodeSolveHostResult) => void;
      reject: (err: Error) => void;
    }> = [];
    let allowFeasible = true;

    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility: (req) => ({
        feasible: allowFeasible,
        violations: allowFeasible
          ? []
          : [
              {
                id: 'trim.user_infeasible',
                margin: 1,
                unit: 'G',
                message: '用户新编辑不可行',
                involvedPaths: ['setup.aeroLevel'],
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
      sweepOptions: {
        nativeSweepRunner: makeInstantNativeSweepRunner(),
      },
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    const bootPromise = store.boot();
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const bootSolve = pending.shift()!;
    bootSolve.resolve({
      episodeEpoch: bootSolve.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: bootSolve.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1, input: store.physics.input() }],
      }),
    });
    await bootPromise;

    store.sweep.setXAxis('setup.aeroLevel');
    store.sweep.setYAxis('setup.brakeBias');
    store.sweep.setXRange(20, 80);
    store.sweep.setYRange(52, 60);
    await store.sweep.startSweep();

    const applyPromise1 = store.sweep.applyCell(0, 0);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const sweepSolve1 = pending.shift()!;

    const newerEdit1 = store.physics.patchSetup({ aeroLevel: 77 });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const userSolve1 = pending.shift()!;

    sweepSolve1.reject(new Error('preempted sweep solve error'));
    userSolve1.resolve({
      episodeEpoch: userSolve1.req.episodeEpoch,
      cancelled: false,
      status: 'ready',
      bundle: makeBundle({
        episodeEpoch: userSolve1.req.episodeEpoch,
        mode: 'steady_trim',
        tracks: [{ id: 'primary', label: 'Primary', sampleCount: 1, input: newerEdit1.input }],
      }),
    });
    expect(await applyPromise1).toBeNull();
    await newerEdit1.solvePromise;
    expect(store.physics.setup().aeroLevel).toBe(77);
    expect(store.physics.status()).toBe('ready');

    const applyPromise2 = store.sweep.applyCell(0, 0);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const sweepSolve2 = pending.shift()!;

    allowFeasible = false;
    store.physics.patchSetup({ aeroLevel: 88 });
    expect(store.physics.status()).toBe('infeasible');
    expect(store.physics.suspended()).toBe(true);
    expect(store.physics.setup().aeroLevel).toBe(88);

    sweepSolve2.reject(new Error('preempted sweep solve 2 error'));
    expect(await applyPromise2).toBeNull();
    expect(store.physics.setup().aeroLevel).toBe(88);
    expect(store.physics.status()).toBe('infeasible');
    expect(store.physics.suspended()).toBe(true);
  });
});
