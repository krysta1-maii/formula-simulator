import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  decodeReplayContainer,
  decodeReplayContainerBytes,
  detectReplayContainerFormat,
  formatTelemetrySeriesCsv,
  validateEpisodeExportReplayRequest,
  type CameraAnchorId,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type EpisodeStatus,
  type PhysicsInputV1,
  type ReplayExportResult,
  type ReplayHeaderV2,
  type SolvedEpisodeSnapshot,
  type StaticFeatures,
} from '@fs01/protocol';
import { encodeEpisodeBundle } from '../../../packages/protocol/src/episode-bundle';
import { encodeReplayContainer } from '../../../packages/protocol/src/replay-codec';
import {
  EPISODE_REPLAY_MAX_SAMPLES,
  FS01_REPLAY_MAGIC_BYTES,
  GZIP_MAGIC_BYTES,
} from '../../../packages/protocol/src/messages';
import { makeStaticFeatures } from '../../../packages/protocol/test/fixtures';
import type { RendererEngine } from '@fs01/renderer';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
import { createReplayIoController } from '../src/domain/replay/controller';
import { createSweepController } from '../src/domain/sweep/controller';
import {
  BUILTIN_EXCITATION_PRESETS,
  BUILTIN_VEHICLE_PRESETS,
  deleteExcitationPreset,
  deleteVehiclePreset,
  exportExcitationPresetJson,
  exportVehiclePresetJson,
  importExcitationPresetJson,
  importVehiclePresetJson,
  saveExcitationPreset,
  saveVehiclePreset,
} from '../src/domain/workstation';
import { exportEpisodeReplayWasm, solveEpisodeBundleWasm } from '../src/runtime/episode-client';
import { instantiateWasmBindings, type WasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const wasmBindingsPromise = instantiateWasmBindings(wasmBytes);

function makeDynamicBumpInput(): PhysicsInputV1 {
  const input = createDefaultPhysicsInputV1();
  input.boundary.speedKph = 160;
  input.boundary.speedHold = true;
  const exc = createEmptyExcitationFunctions('time_t', 0.8);
  const bump = {
    keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 20 }],
    clampOutside: false,
  };
  exc.road = {
    dispatchMode: 'left',
    corners: [bump, null, bump, null],
  };
  input.excitation = exc;
  return input;
}

describe('WP-3 domain contract: FS01RPL6 replay I/O guards & Parquet export guards', () => {
  it('enforces FS01RPL6 container detection and 6001-sample cap', () => {
    expect(EPISODE_REPLAY_MAX_SAMPLES).toBe(6001);
    expect(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES).toBe(64 * 1024 * 1024);

    expect(detectReplayContainerFormat(new Uint8Array(FS01_REPLAY_MAGIC_BYTES))).toBe('raw');
    expect(detectReplayContainerFormat(new Uint8Array(GZIP_MAGIC_BYTES))).toBe('gzip');
    expect(detectReplayContainerFormat(new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35]))).toBe(
      'unknown',
    );

    const req = validateEpisodeExportReplayRequest({
      input: createDefaultPhysicsInputV1(),
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
      appVersion: '0.11.0',
      createdAt: '2026-12-09T00:00:00.000Z',
    });
    expect(req.format).toBe('fs01replay');
    expect(req.compression).toBe('gzip');
  });

  it('guards against concurrent replay I/O and non-native Parquet export', async () => {
    let releaseDecode!: () => void;
    const decodeBlocked = new Promise<void>((r) => {
      releaseDecode = r;
    });

    const replayCtrl = createReplayIoController({
      getSolverHost: () => ({
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: vi.fn(),
        decodeReplay: vi.fn(async (req) => {
          await decodeBlocked;
          return {
            episodeEpoch: req.episodeEpoch,
            status: 'ready' as const,
            bundle: {
              version: 2 as const,
              episodeEpoch: req.episodeEpoch,
              mode: 'steady_trim' as const,
              sourceKind: 'imported-file' as const,
              stepHz: 500 as const,
              sampleHz: 100 as const,
              frameStride: 174 as const,
              telemetryStride: 87 as const,
              buffer: new ArrayBuffer(16),
              byteOffset: 0,
              byteLength: 16,
              tracks: [],
            },
          };
        }),
      }),
      getPhysicsInput: () => createDefaultPhysicsInputV1(),
      getActiveBundle: () => null,
      getFocusTrackId: () => null,
      onImportedBundle: vi.fn(),
      onExitImported: vi.fn(),
      onCloneImportedToEditable: vi.fn(),
      showToast: vi.fn(),
    });

    const payload = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 1, 2, 3, 4]);
    const p1 = replayCtrl.importReplayFile(payload, 'first.fs01replay');
    await expect(replayCtrl.importReplayFile(payload, 'second.fs01replay')).rejects.toThrow(
      ProtocolException,
    );
    releaseDecode();
    await p1;

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(),
      cancelSweep: vi.fn(),
      releaseResult: vi.fn(),
      exportParquet: vi.fn(),
      dispose: vi.fn(async () => {}),
    };
    const sweepCtrl = createSweepController(
      {
        getPhysicsInput: () => createDefaultPhysicsInputV1(),
        applySetupPatch: () => {},
        showToast: vi.fn(),
      },
      { nativeSweepRunner: nativeRunner },
    );
    const failedExport = await sweepCtrl.exportParquet();
    expect(failedExport).toEqual({ saved: false, path: null, byteLength: 0 });
    await sweepCtrl.dispose();
  });
});

function makeValidFs01ReplayContainer(input: PhysicsInputV1, loadBase: number): {
  rawBytes: Uint8Array;
  bundle: EpisodeBundleV2;
} {
  const sampleCount = 15;
  const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let i = 0; i < sampleCount; i += 1) {
    framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
    framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
    framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.body_quat] = 1;
    telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
    telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
    telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.loads] = loadBase + i;
  }
  const geometrySnapshot = compileTrackGeometrySnapshot(input, { includeInputSnapshot: true });
  const fs02Buffer = encodeEpisodeBundle({
    episodeEpoch: 1,
    mode: 'dynamic',
    sourceKind: 'imported-file',
    stepHz: 500,
    tracks: [
      {
        id: 'imported-track',
        label: 'Imported Track',
        sampleCount,
        terminationKind: 'settled',
        settlingTimeS: 0.1,
        activeExcitationDurationS: 0.08,
        totalDurationS: 0.14,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot,
        staticFeatures: null,
        summary: null,
        framesF64,
        telemetryF64,
      },
    ],
  });
  const containerBuf = encodeReplayContainer(
    {
      formatMajor: FS01_REPLAY_FORMAT_MAJOR,
      formatMinor: FS01_REPLAY_FORMAT_MINOR,
      contract: FS01_REPLAY_CONTRACT_ID,
      appVersion: '0.11.0',
      createdAt: '2026-12-09T00:00:00.000Z',
      stepHz: 500,
      sampleHz: 100,
      seed: 0,
      input,
      inputHash: 'b'.repeat(64),
      terminationKind: 'settled',
      activeExcitationDurationS: 0.08,
      totalDurationS: 0.14,
      settlingTimeS: 0.1,
      sampleCount,
      thermalModel: 'brake-disc-v1',
      initialTrim: null,
      staticFeatures: null,
      summary: null,
    },
    fs02Buffer,
  );
  const bundle: EpisodeBundleV2 = {
    version: 2,
    episodeEpoch: 1,
    mode: 'dynamic',
    sourceKind: 'imported-file',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 87,
    buffer: fs02Buffer,
    byteOffset: 0,
    byteLength: fs02Buffer.byteLength,
    tracks: [
      {
        id: 'imported-track',
        label: 'Imported Track',
        sampleCount,
        terminationKind: 'settled',
        settlingTimeS: 0.1,
        activeExcitationDurationS: 0.08,
        totalDurationS: 0.14,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot,
        staticFeatures: null,
        summary: null,
        framesF64,
        telemetryF64,
      },
    ],
  };
  return { rawBytes: new Uint8Array(containerBuf), bundle };
}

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

describe('v0.11.1 WP-3 behavioral regressions (IO-03, IO-04, STATE-02, RT-12, E_STALE_REVISION)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    vi.unstubAllGlobals();
  });

  it('IO-03 / V-P1-09: poster and replay/CSV export read committed focus track snapshot and re-export imported bytes directly', async () => {
    const posterTexts: string[] = [];
    const mockCanvas = {
      width: 1280,
      height: 720,
      getContext() {
        const grad = { addColorStop() {} };
        return {
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 1,
          font: '',
          textBaseline: 'alphabetic',
          createLinearGradient: () => grad,
          createRadialGradient: () => grad,
          fillRect() {},
          drawImage() {},
          beginPath() {},
          moveTo() {},
          arcTo() {},
          closePath() {},
          fill() {},
          stroke() {},
          save() {},
          restore() {},
          clip() {},
          fillText(text: string) {
            posterTexts.push(text);
          },
        };
      },
      toBlob(cb: (blob: Blob | null) => void) {
        cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));
      },
    };
    vi.stubGlobal('document', { createElement: () => mockCanvas });

    const exportReplaySpy = vi.fn(async (req): Promise<ReplayExportResult> => ({
      format: req.format,
      compression: req.compression,
      mimeType: 'application/octet-stream',
      suggestedFileName: 'exported.fs01replay',
      byteLength: 12,
      sampleCount: 10,
      inputHash: 'c'.repeat(64),
      data: new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 9, 9, 9, 9]).buffer,
    }));

    const importedInput = createDefaultPhysicsInputV1();
    importedInput.setup.aeroLevel = 33;
    importedInput.setup.torsionRateF = 2321;
    const { rawBytes: importedRawBytes, bundle: importedBundle } = makeValidFs01ReplayContainer(
      importedInput,
      4444,
    );

    let allowFeasible = true;
    const store = createWorkstationStore({
      storage: null,
      evaluateFeasibility: (req) => ({
        feasible: allowFeasible,
        violations: allowFeasible
          ? []
          : [{ id: 'trim.bad', margin: 1, unit: 'G', message: 'infeasible', involvedPaths: ['boundary.targetLatG'] }],
        slices: req.parameterRanges.map((r) => ({
          path: r.path,
          intervals: allowFeasible ? [[r.min, r.max]] : [],
          bestApproachValue: r.min,
          minViolationMargin: allowFeasible ? 0 : 1,
        })),
      }),
      episodeSolver: {
        backendKind: 'custom',
        solve: async (req: EpisodeSolveRequest) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready',
          bundle: {
            version: 2,
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sourceKind: 'live-experiment',
            stepHz: 500,
            sampleHz: 100,
            frameStride: 174,
            telemetryStride: 87,
            buffer: new ArrayBuffer(64),
            byteOffset: 0,
            byteLength: 64,
            tracks: req.tracks.map((tr, idx) => {
              const count = 20;
              const framesF64 = new Float64Array(count * FRAME_PAIR_WORD_COUNT);
              const telemetryF64 = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
              for (let i = 0; i < count; i += 1) {
                framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.body_quat] = 1;
                telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
                telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.loads] =
                  (idx + 1) * 1000 + i;
              }
              const trackInput: PhysicsInputV1 = {
                vehicle: tr.vehicle,
                setup: tr.setup,
                boundary: req.boundary,
                excitation: req.excitation,
              };
              return {
                id: tr.id,
                label: tr.label,
                sampleCount: count,
                terminationKind: 'settled',
                settlingTimeS: 0.1,
                activeExcitationDurationS: 0.1,
                totalDurationS: 0.19,
                truncatedDistanceM: null,
                divergedAtSample: null,
                failureReason: null,
                geometrySnapshot: compileTrackGeometrySnapshot(trackInput, { includeInputSnapshot: true }),
                staticFeatures: makeStaticFeaturesFixture(3.1 + idx * 0.9, idx === 0 ? 45.5 : 49.2),
                summary: null,
                framesF64,
                telemetryF64,
              };
            }),
          },
        }),
        cancel: async (e) => ({ episodeEpoch: e, cancelled: true }),
        decodeReplay: async () => ({
          episodeEpoch: 1,
          status: 'ready',
          bundle: importedBundle,
        }),
        exportReplay: exportReplaySpy,
      },
      rendererFactory: async () =>
        ({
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
          resize: vi.fn(),
          renderFrame: vi.fn(),
          captureFrameCanvas: async () => ({ width: 1280, height: 720 } as unknown as HTMLCanvasElement),
          dispose: vi.fn(),
        }) as unknown as RendererEngine,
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

    const presetA = BUILTIN_VEHICLE_PRESETS[0]!;
    const presetB = BUILTIN_VEHICLE_PRESETS[2]!;
    store.oscilloscopeStack.setComparePresetIds([presetA.id, presetB.id]);
    await vi.waitFor(() => expect(store.physics.tracks().length).toBe(2));
    store.playback.setFocusTrack(presetB.id);

    posterTexts.length = 0;
    await store.exportPoster({ download: false });
    const joinedPoster = posterTexts.join(' | ');
    expect(joinedPoster).toContain(presetB.setup.tireCompound);
    expect(joinedPoster).toContain('FREQ H/R/P 4.00/');
    expect(joinedPoster).toContain('AERO 95%');
    expect(joinedPoster).not.toContain('AERO 12%');

    const liveReplay = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    const decodedLiveReplay = decodeReplayContainer(liveReplay.data);
    expect(decodedLiveReplay.header.input.setup.aeroLevel).toBe(presetB.setup.aeroLevel);
    expect(decodedLiveReplay.header.input.setup.tireCompound).toBe(presetB.setup.tireCompound);
    expect(decodedLiveReplay.header.sampleCount).toBe(20);
    expect(decodedLiveReplay.bundle.tracks[0]?.sampleCount).toBe(20);

    const csvLive = await store.oscilloscopeStack.exportReplayFile('csv', 'none', false);
    const csvText = new TextDecoder().decode(csvLive.data);
    expect(csvText).toContain(',2000,');
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    allowFeasible = false;
    store.physics.patchSetup({ aeroLevel: 12 });
    expect(store.physics.suspended()).toBe(true);
    expect(store.sourceMode?.()).toBe('live-suspended');
    expect(await store.exportPoster({ download: false })).toBeNull();
    await expect(
      store.oscilloscopeStack.exportReplayFile('fs01replay', 'none', false),
    ).rejects.toMatchObject({ code: 'E_INFEASIBLE' });
    await expect(
      store.oscilloscopeStack.exportReplayFile('csv', 'none', false),
    ).rejects.toMatchObject({ code: 'E_INFEASIBLE' });
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    allowFeasible = true;
    await store.oscilloscopeStack.importReplayFile(importedRawBytes, 'external.fs01replay');
    expect(store.physics.sourceKind()).toBe('imported-file');

    const reExportRaw = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    expect(new Uint8Array(reExportRaw.data)).toEqual(importedRawBytes);

    const reExportCsv = await store.oscilloscopeStack.exportReplayFile('csv', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    expect(new TextDecoder().decode(reExportCsv.data)).toContain(',4444,');
  });

  it('IO-04: propagates persisted=false when storage throws or is null across vehicle and excitation presets', () => {
    const throwingStorage: StorageLike = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
      removeItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const base = createDefaultPhysicsInputV1();
    const savedVeh = saveVehiclePreset(
      BUILTIN_VEHICLE_PRESETS,
      { name: 'Quota Test', vehicle: base.vehicle, setup: { ...base.setup, brakeBias: 60 } },
      throwingStorage,
    );
    expect(savedVeh.result.persisted).toBe(false);

    const delVeh = deleteVehiclePreset(savedVeh.presets, savedVeh.result.preset.id, throwingStorage);
    expect(delVeh.result.deleted).toBe(true);
    expect(delVeh.result.persisted).toBe(false);

    const vehJson = exportVehiclePresetJson(savedVeh.result.preset);
    const impVeh = importVehiclePresetJson(BUILTIN_VEHICLE_PRESETS, vehJson, null);
    expect(impVeh.result.persisted).toBe(false);

    const firstExc = BUILTIN_EXCITATION_PRESETS[0]!;
    const savedExc = saveExcitationPreset(
      BUILTIN_EXCITATION_PRESETS,
      { name: 'Exc Quota', boundary: firstExc.boundary, excitation: firstExc.excitation },
      throwingStorage,
    );
    expect(savedExc.result.persisted).toBe(false);

    const delExc = deleteExcitationPreset(savedExc.presets, savedExc.result.preset.id, throwingStorage);
    expect(delExc.result.deleted).toBe(true);
    expect(delExc.result.persisted).toBe(false);

    const excJson = exportExcitationPresetJson(savedExc.result.preset);
    const impExc = importExcitationPresetJson(BUILTIN_EXCITATION_PRESETS, excJson, null);
    expect(impExc.result.persisted).toBe(false);
  });

  it('STATE-02 / RT-12 & E_STALE_REVISION: enforces post-await disposed/epoch guards, sync factory catch, stale cell rejection, and eager episode-client dispose', async () => {
    let releaseDecode!: () => void;
    let currentHostEpoch = 10;
    const onImported = vi.fn();
    const validPayload = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 1, 2, 3, 4]);

    const makeCtrl = () =>
      createReplayIoController({
        getSolverHost: () => ({
          backendKind: 'custom',
          solve: vi.fn(),
          cancel: vi.fn(),
          decodeReplay: vi.fn(async (req) => {
            await new Promise<void>((r) => {
              releaseDecode = r;
            });
            return {
              episodeEpoch: req.episodeEpoch,
              status: 'ready' as const,
              bundle: makeValidFs01ReplayContainer(createDefaultPhysicsInputV1(), 1234).bundle,
            };
          }),
        }),
        getPhysicsInput: () => createDefaultPhysicsInputV1(),
        getActiveBundle: () => null,
        getFocusTrackId: () => null,
        getEpisodeEpoch: () => currentHostEpoch,
        onImportedBundle: onImported,
        onExitImported: vi.fn(),
        onCloneImportedToEditable: vi.fn(),
        showToast: vi.fn(),
      });

    const ctrlStaleEpoch = makeCtrl();
    const staleImportP = ctrlStaleEpoch.importReplayFile(validPayload, 'stale.fs01replay');
    await vi.waitFor(() => expect(releaseDecode).toBeTypeOf('function'));
    currentHostEpoch = 11;
    releaseDecode();
    await expect(staleImportP).rejects.toMatchObject({ code: 'E_CANCELLED' });
    expect(onImported).not.toHaveBeenCalled();

    const ctrlDispose = makeCtrl();
    const disposedImportP = ctrlDispose.importReplayFile(validPayload, 'disposed.fs01replay');
    await vi.waitFor(() => expect(releaseDecode).toBeTypeOf('function'));
    ctrlDispose.dispose();
    releaseDecode();
    await expect(disposedImportP).rejects.toMatchObject({ code: 'E_DISPOSED' });
    expect(onImported).not.toHaveBeenCalled();

    const sweepThrowCtrl = createSweepController(
      {
        getPhysicsInput: () => createDefaultPhysicsInputV1(),
        applySetupPatch: vi.fn(),
        showToast: vi.fn(),
      },
      {
        nativeSweepRunnerFactory: () => {
          throw new Error('synchronous native sweep runner factory failure');
        },
      },
    );
    const failedSweep = await sweepThrowCtrl.startSweep();
    expect(failedSweep).toBeNull();
    expect(sweepThrowCtrl.status()).toBe('error');
    expect(sweepThrowCtrl.activeRunId()).toBeNull();
    await sweepThrowCtrl.dispose();

    const applyPatchSpy = vi.fn();
    const sweepStaleCtrl = createSweepController(
      {
        getPhysicsInput: () => createDefaultPhysicsInputV1(),
        applySetupPatch: applyPatchSpy,
        showToast: vi.fn(),
      },
      {
        nativeSweepRunnerFactory: () => ({
          activeRunId: null,
          isDisposed: false,
          startSweep: async (req) => ({
            runId: req.runId,
            status: 'completed',
            inputHash: 'a'.repeat(64),
            sweepRequestHash: 'b'.repeat(64),
            stepHz: req.stepHz,
            seed: req.seed,
            axes: [
              { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => i) },
              { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => i) },
            ],
            completedCount: req.axes[0].count * req.axes[1].count,
            cellStatus: new Uint16Array(req.axes[0].count * req.axes[1].count),
            cellOutcome: new Uint8Array(req.axes[0].count * req.axes[1].count),
            cellTrim: new Array(req.axes[0].count * req.axes[1].count).fill({
              achievedLatG: 0,
              maxLatG: 2,
              limitAxle: null,
            }),
            metrics: req.metrics.map((m) => ({
              metric: m,
              values: new Float64Array(req.axes[0].count * req.axes[1].count).fill(100),
            })),
            error: null,
          }),
          cancelSweep: async () => {},
          releaseResult: async () => {},
          exportParquet: async () => ({ saved: false, path: null, byteLength: 0 }),
          dispose: async () => {},
        }),
      },
    );
    await sweepStaleCtrl.startSweep();
    expect(sweepStaleCtrl.status()).toBe('completed');
    sweepStaleCtrl.markConfigChanged();
    expect(sweepStaleCtrl.stale()).toBe(true);
    const applied = await sweepStaleCtrl.applyCell(0, 0);
    expect(applied).toBeNull();
    expect(sweepStaleCtrl.staleError()).toContain('E_STALE_REVISION');
    expect(applyPatchSpy).not.toHaveBeenCalled();
    await sweepStaleCtrl.dispose();

    let evalCalls = 0;
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings: {
        memory: new WebAssembly.Memory({ initial: 1 }),
        init: () => 6,
        evaluate_feasibility_and_slices: () => {
          evalCalls += 1;
          return JSON.stringify({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 });
        },
        evaluate_excitation_preview: () => '{}',
        compute_input_hash: () => 'a'.repeat(64),
        create_episode_job: () => 1,
        step_episode_job: () => JSON.stringify({ done: true }),
        finish_episode_job: () => new Uint8Array(0),
        cancel_episode_job: () => true,
        export_episode_replay: () => new Uint8Array(0),
        decode_replay_to_episode_bundle: () => new Uint8Array(0),
        run_self_tests: () => '{}',
      } as WasmBindings,
    });
    await host.cancel(0);
    const evalOk = await host.evaluateFeasibility!({
      input: createDefaultPhysicsInputV1(),
      parameterRanges: [],
    });
    expect(evalOk.feasible).toBe(true);
    expect(evalCalls).toBe(1);
    await host.dispose?.();
    await host.dispose?.();
    await expect(
      host.evaluateFeasibility!({
        input: createDefaultPhysicsInputV1(),
        parameterRanges: [],
      }),
    ).rejects.toMatchObject({ code: 'E_DISPOSED' });
  });

  it('serves .csv directly from committed ready WASM EpisodeBundleV2 with 0 exportReplay calls and byte-for-byte WASM equality', async () => {
    const bindings = await wasmBindingsPromise;
    const rawHost = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings,
    });
    cleanups.push(() => rawHost.dispose?.());

    const exportReplaySpy = vi.fn(rawHost.exportReplay!);
    const spiedHost = {
      ...rawHost,
      exportReplay: exportReplaySpy,
    };

    const store = createWorkstationStore({
      storage: null,
      episodeSolver: spiedHost,
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    await store.boot();
    const dynamicInput = makeDynamicBumpInput();
    const commitRes = store.physics.commitInput(dynamicInput);
    expect(commitRes.accepted).toBe(true);
    expect(commitRes.feasible).toBe(true);
    if (commitRes.solvePromise) {
      await commitRes.solvePromise;
    }
    expect(store.physics.status()).toBe('ready');
    expect(store.physics.bundle()?.mode).toBe('dynamic');

    const directCsv = await store.oscilloscopeStack.exportReplayFile('csv', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    const wasmCsv = await exportEpisodeReplayWasm(
      {
        input: store.physics.input(),
        stepHz: 500,
        seed: 0,
        format: 'csv',
        compression: 'none',
      },
      bindings,
    );

    expect(directCsv.format).toBe('csv');
    expect(directCsv.compression).toBe('none');
    expect(directCsv.mimeType).toBe('text/csv;charset=utf-8');
    expect(directCsv.suggestedFileName).toBe('fs01-replay.csv');
    expect(directCsv.sampleCount).toBe(wasmCsv.sampleCount);
    expect(directCsv.byteLength).toBe(wasmCsv.byteLength);
    expect(directCsv.inputHash).toBe(wasmCsv.inputHash);
    expect(new Uint8Array(directCsv.data)).toEqual(new Uint8Array(wasmCsv.data));

    const replayArchive = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'none', false);
    expect(replayArchive.format).toBe('fs01replay');
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    const decodedSingle = decodeReplayContainer(replayArchive.data);
    expect(decodedSingle.header.sampleCount).toBe(directCsv.sampleCount);
    expect(decodedSingle.header.inputHash).toBe(directCsv.inputHash);
    const reEncodedFromReplay = formatTelemetrySeriesCsv(
      decodedSingle.bundle.tracks[0]!.telemetryF64,
      decodedSingle.bundle.tracks[0]!.sampleCount,
    );
    expect(new Uint8Array(reEncodedFromReplay)).toEqual(new Uint8Array(directCsv.data));
  }, 30_000);

  it('PR-6 B1: round-trips compare-mode aligned focus track via .csv and .fs01replay with 0 exportReplay calls and zero tail truncation', async () => {
    const bindings = await wasmBindingsPromise;
    const rawHost = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings,
    });
    cleanups.push(() => rawHost.dispose?.());

    const exportReplaySpy = vi.fn(rawHost.exportReplay!);
    const spiedHost = {
      ...rawHost,
      exportReplay: exportReplaySpy,
    };

    const store = createWorkstationStore({
      storage: null,
      episodeSolver: spiedHost,
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    await store.boot();

    const excInput = makeDynamicBumpInput();
    const stiffBase = createDefaultPhysicsInputV1();
    stiffBase.setup.torsionRateF = 2400;
    stiffBase.setup.torsionRateR = 2600;
    stiffBase.setup.damperRateF = 8500;
    stiffBase.setup.damperRateR = 9000;
    await store.physics.applyPreset({
      vehicle: stiffBase.vehicle,
      setup: stiffBase.setup,
      boundary: excInput.boundary,
      excitation: excInput.excitation,
    }).solvePromise;
    const savedStiff = store.setupTabs.savePreset('PR6 Stiff Damper');
    const stiffPresetId = savedStiff.preset.id;
    const stiffSingleSampleCount = store.physics.solvedSnapshot()!.bundle.tracks[0]!.sampleCount;

    const softInput = createDefaultPhysicsInputV1();
    softInput.setup.torsionRateF = 1100;
    softInput.setup.torsionRateR = 1200;
    softInput.setup.damperRateF = 500;
    softInput.setup.damperRateR = 550;
    await store.physics.applyPreset({ vehicle: softInput.vehicle, setup: softInput.setup }).solvePromise;
    const savedSoft = store.setupTabs.savePreset('PR6 Soft Damper');
    const softPresetId = savedSoft.preset.id;

    store.oscilloscopeStack.setComparePresetIds([stiffPresetId, softPresetId]);
    await vi.waitFor(() => {
      expect(store.physics.status()).toBe('ready');
      expect(store.physics.tracks().length).toBe(2);
    }, { timeout: 20_000 });

    const compareSnapshot = store.physics.solvedSnapshot();
    expect(compareSnapshot).not.toBeNull();
    const alignedStiffTrack = compareSnapshot!.bundle.tracks.find((t) => t.id === stiffPresetId)!;
    const alignedSoftTrack = compareSnapshot!.bundle.tracks.find((t) => t.id === softPresetId)!;
    expect(alignedStiffTrack.sampleCount).toBe(alignedSoftTrack.sampleCount);
    expect(alignedStiffTrack.sampleCount).toBeGreaterThan(stiffSingleSampleCount);
    expect(alignedStiffTrack.totalDurationS).toBeCloseTo((alignedStiffTrack.sampleCount - 1) / 100, 9);

    store.playback.setFocusTrack(stiffPresetId);
    expect(store.playback.focusTrackId()).toBe(stiffPresetId);

    const exportedCsv = await store.oscilloscopeStack.exportReplayFile('csv', 'none', false);
    const exportedRaw = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'none', false);
    const exportedGzip = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'gzip', false);

    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    expect(exportedCsv.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(exportedRaw.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(exportedGzip.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(exportedRaw.inputHash).toBe(exportedCsv.inputHash);
    expect(exportedGzip.inputHash).toBe(exportedCsv.inputHash);

    const decodedRaw = decodeReplayContainer(exportedRaw.data);
    expect(decodedRaw.header.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(decodedRaw.header.totalDurationS).toBeCloseTo(alignedStiffTrack.totalDurationS, 9);
    expect(decodedRaw.bundle.tracks).toHaveLength(1);
    expect(decodedRaw.bundle.tracks[0]!.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(decodedRaw.bundle.tracks[0]!.totalDurationS).toBeCloseTo(alignedStiffTrack.totalDurationS, 9);
    const csvFromDecodedRaw = formatTelemetrySeriesCsv(
      decodedRaw.bundle.tracks[0]!.telemetryF64,
      decodedRaw.bundle.tracks[0]!.sampleCount,
    );
    expect(new Uint8Array(csvFromDecodedRaw)).toEqual(new Uint8Array(exportedCsv.data));

    const decodedGzip = decodeReplayContainer(await decodeReplayContainerBytes(exportedGzip.data));
    expect(decodedGzip.header.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(decodedGzip.header.totalDurationS).toBeCloseTo(alignedStiffTrack.totalDurationS, 9);

    const reImported = await store.oscilloscopeStack.importReplayFile(exportedGzip.data, 'aligned-stiff.fs01replay');
    expect(reImported.bundle.tracks).toHaveLength(1);
    expect(reImported.bundle.tracks[0]!.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(reImported.bundle.tracks[0]!.totalDurationS).toBeCloseTo(alignedStiffTrack.totalDurationS, 9);
    expect(store.physics.solvedSnapshot()?.bundle.tracks[0]?.sampleCount).toBe(alignedStiffTrack.sampleCount);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
  }, 30_000);

  it('serves .csv and .fs01replay directly on ready/partial_diverged snapshots and refuses solving/error/null snapshots with 0 exportReplay calls', async () => {
    const bindings = await wasmBindingsPromise;
    const baseInput = makeDynamicBumpInput();
    const solvedBundle = await solveEpisodeBundleWasm(
      {
        episodeEpoch: 1,
        tracks: [
          {
            id: 'primary',
            label: 'Primary',
            vehicle: baseInput.vehicle,
            setup: baseInput.setup,
          },
        ],
        boundary: baseInput.boundary,
        excitation: baseInput.excitation,
        stepHz: 500,
        seed: 0,
      },
      bindings,
    );
    const wasmCsv = await exportEpisodeReplayWasm(
      {
        input: baseInput,
        stepHz: 500,
        seed: 0,
        format: 'csv',
        compression: 'none',
      },
      bindings,
    );
    const computedHash = bindings.compute_input_hash(JSON.stringify(baseInput), 500, 0);

    const makeSnapshotForBundle = (b: EpisodeBundleV2): SolvedEpisodeSnapshot => {
      const tr = b.tracks[0]!;
      const header: ReplayHeaderV2 = Object.freeze({
        formatMajor: FS01_REPLAY_FORMAT_MAJOR,
        formatMinor: FS01_REPLAY_FORMAT_MINOR,
        contract: FS01_REPLAY_CONTRACT_ID,
        appVersion: '0.13.1',
        createdAt: '2026-12-13T00:00:00.000Z',
        stepHz: b.stepHz,
        sampleHz: b.sampleHz,
        seed: 0,
        input: tr.geometrySnapshot.inputSnapshot ?? baseInput,
        inputHash: computedHash,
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
      return Object.freeze({
        episodeEpoch: b.episodeEpoch,
        solvedInput: baseInput,
        inputHash: computedHash,
        stepHz: b.stepHz,
        seed: 0,
        bundle: b,
        trackHeaders: Object.freeze({ [tr.id]: header }),
      });
    };

    const solvedTrack = solvedBundle.tracks[0]!;
    const partialDivergedBundle: EpisodeBundleV2 = {
      ...solvedBundle,
      tracks: [
        {
          ...solvedTrack,
          terminationKind: 'diverged',
          divergedAtSample: Math.max(1, solvedTrack.sampleCount - 1),
          failureReason: 'non-finite simulation state',
        },
      ],
    };

    let activeSnapshot: SolvedEpisodeSnapshot | null = makeSnapshotForBundle(partialDivergedBundle);
    let episodeStatus: EpisodeStatus = 'partial_diverged';

    const exportReplaySpy = vi.fn(async (req): Promise<ReplayExportResult> => ({
      format: req.format,
      compression: req.compression,
      mimeType: req.format === 'csv' ? 'text/csv;charset=utf-8' : 'application/octet-stream',
      suggestedFileName: req.format === 'csv' ? 'fs01-replay.csv' : 'fs01-replay.fs01replay',
      byteLength: 16,
      sampleCount: 1,
      inputHash: 'd'.repeat(64),
      data: new Uint8Array(16).buffer,
    }));

    const ctrl = createReplayIoController({
      getSolverHost: () => ({
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: vi.fn(),
        decodeReplay: vi.fn(),
        exportReplay: exportReplaySpy,
      }),
      getPhysicsInput: () => baseInput,
      getSolvedSnapshot: () => activeSnapshot,
      getFocusTrackId: () => 'primary',
      getSourceKind: () => 'live-experiment',
      getEpisodeStatus: () => episodeStatus,
      computeInputHash: (u) => bindings.compute_input_hash(JSON.stringify(u), 500, 0),
      onImportedBundle: vi.fn(),
      onExitImported: vi.fn(),
      onCloneImportedToEditable: vi.fn(),
      showToast: vi.fn(),
    });
    cleanups.push(() => ctrl.dispose());

    const partialCsv = await ctrl.exportReplayFile('csv', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    expect(partialCsv.inputHash).toBe(wasmCsv.inputHash);
    expect(new Uint8Array(partialCsv.data)).toEqual(new Uint8Array(wasmCsv.data));

    activeSnapshot = makeSnapshotForBundle(solvedBundle);
    episodeStatus = 'ready';
    const readyCsv = await ctrl.exportReplayFile('csv', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    expect(readyCsv.inputHash).toBe(wasmCsv.inputHash);
    expect(new Uint8Array(readyCsv.data)).toEqual(new Uint8Array(wasmCsv.data));

    const readyReplay = await ctrl.exportReplayFile('fs01replay', 'gzip', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    const decodedReady = decodeReplayContainer(await decodeReplayContainerBytes(readyReplay.data));
    expect(decodedReady.header.sampleCount).toBe(solvedTrack.sampleCount);
    expect(decodedReady.header.inputHash).toBe(wasmCsv.inputHash);

    episodeStatus = 'solving';
    await expect(ctrl.exportReplayFile('csv', 'none', false)).rejects.toMatchObject({
      code: 'E_NOT_READY',
    });
    await expect(ctrl.exportReplayFile('fs01replay', 'none', false)).rejects.toMatchObject({
      code: 'E_NOT_READY',
    });
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    episodeStatus = 'error';
    await expect(ctrl.exportReplayFile('csv', 'none', false)).rejects.toMatchObject({
      code: 'E_NOT_READY',
    });
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    episodeStatus = 'infeasible';
    await expect(ctrl.exportReplayFile('fs01replay', 'none', false)).rejects.toMatchObject({
      code: 'E_INFEASIBLE',
    });
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    episodeStatus = 'ready';
    activeSnapshot = null;
    await expect(ctrl.exportReplayFile('csv', 'none', false)).rejects.toMatchObject({
      code: 'E_NOT_READY',
    });
    await expect(ctrl.exportReplayFile('fs01replay', 'none', false)).rejects.toMatchObject({
      code: 'E_NOT_READY',
    });
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);

    activeSnapshot = makeSnapshotForBundle(solvedBundle);
    const recoveredCsv = await ctrl.exportReplayFile('csv', 'none', false);
    expect(exportReplaySpy).toHaveBeenCalledTimes(0);
    expect(new Uint8Array(recoveredCsv.data)).toEqual(new Uint8Array(wasmCsv.data));
  }, 30_000);
});
