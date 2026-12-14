import { render } from 'solid-js/web';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createFeasibleReport,
  hasActiveExcitation,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type EpisodeTrackDataV2,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type GraphicsSettingsV1,
  type SceneOverlaysV1,
  type SelfTestReport,
  type StaticFeatures,
  type SubsystemId,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import type {
  RendererEngine,
  RendererInitOptions,
} from '@fs01/renderer';
import '../../src/ui/styles/index.css';
import App from '../../src/App';
import {
  computeFpsCapIntervalMs,
  createWorkstationStore,
} from '../../src/app/composition/workstation';
import type { EpisodeSolverHost } from '../../src/domain/ports/episode-solver';

const MOCK_HASH = '0'.repeat(64);
type SelfTestItem = SelfTestReport['tests'][number];
type CameraPoseChangeListener = Parameters<RendererEngine['onCameraPoseChange']>[0];
type GraphicsTelemetryStats = ReturnType<RendererEngine['getGraphicsTelemetry']>;
type PickingStats = ReturnType<RendererEngine['getPickingStats']>;

function createSyntheticStaticFeatures(): StaticFeatures {
  const buildSweep = (mrBase: number, mrSlope: number, camberSlope: number, bumpSlope: number) => {
    const pts = [];
    for (let bumpMm = -35; bumpMm <= 35; bumpMm += 5) {
      pts.push({
        bumpMm,
        motionRatio: mrBase + mrSlope * bumpMm,
        camberDeltaDeg: camberSlope * bumpMm,
        bumpSteerDeg: bumpSlope * bumpMm,
        ok: true,
      });
    }
    return pts;
  };
  return {
    frontWeightPct: 46.2,
    frontRollStiffnessPct: 54.8,
    aeroBalancePct: 45.0,
    aeroLevel: 70,
    aeroClA: 3.15,
    aeroCdA: 0.96,
    downforceAt300N: 13120,
    dragAt300N: 3980,
    frequencies: { heave: 4.18, roll: 5.42, pitch: 4.65 },
    heaveDampingRatio: 0.68,
    dampingRatio: { front: 0.64, rear: 0.71 },
    wheelRateNPerMm: { front: 175.0, rear: 210.0 },
    motionRatio: { front: 0.84, rear: 0.88 },
    rideHeightStaticMm: { front: 28.0, rear: 42.0 },
    bumpStopGapMm: { front: 20.0, rear: 24.0 },
    staticCamberDeg: { front: -3.2, rear: -1.8 },
    staticToeDeg: { front: -0.1, rear: 0.15 },
    levelLoads: [3920, 3920, 4580, 4580],
    suspKinematicsSweep: {
      front: buildSweep(0.84, 0.0012, -0.022, 0.004),
      rear: buildSweep(0.88, 0.001, -0.018, -0.003),
    },
  };
}

function createSyntheticSelfTestReport(): SelfTestReport {
  const tests: SelfTestItem[] = [];
  for (let i = 1; i <= 14; i += 1) {
    tests.push({ id: `static-${i}`, group: 'static', name: `静态校验 #${i}`, ok: true });
  }
  for (let i = 1; i <= 16; i += 1) {
    tests.push({ id: `dynamic-${i}`, group: 'dynamic', name: `动态校验 #${i}`, ok: true });
  }
  return {
    inputHash: MOCK_HASH,
    total: 30,
    passed: 30,
    allPass: true,
    staticCount: 14,
    dynamicCount: 16,
    durationMs: 12.4,
    tests,
  };
}

function createSyntheticTelemetrySamples(count = 240, offsetScale = 1.0): Float64Array {
  const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  const O = TELEMETRY_SAMPLE_V6_OFFSETS;
  for (let i = 0; i < count; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const t = i * 0.01;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = t;
    words[base + O.step_count] = i * 5;
    words[base + O.segment] = 0;

    let flags = 0;
    if (count > 1 && i >= 40 && i <= 180) flags |= TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE;
    if (count > 1 && i === 112) flags |= TELEMETRY_SAMPLE_FLAGS.BOTTOMED;
    if (count > 1 && i === 155) {
      flags |= 2 << TELEMETRY_SAMPLE_FLAGS.DEPARTURE_SHIFT;
    }
    words[base + O.flags] = flags;

    const speed = count <= 1 ? 0 : Math.max(85, 220 - Math.max(0, t - 0.4) * 58 * offsetScale);
    words[base + O.speed_kph] = speed;
    words[base + O.pos_x_m] = t * 48;
    words[base + O.heave_mm] = count <= 1 ? 0 : -4.2 * Math.sin(t * 4.5) * offsetScale;
    words[base + O.pitch_deg] = count <= 1 ? 0 : -0.8 * Math.sin(t * 3.0);
    words[base + O.roll_deg] = count <= 1 ? 0 : 1.2 * Math.sin(t * 2.6) * offsetScale;
    words[base + O.rh_f_mm] = count <= 1
      ? 28.0
      : Math.max(2.5, 24 - 16 * Math.exp(-((t - 1.12) ** 2) / 0.06) * offsetScale);
    words[base + O.rh_r_mm] = count <= 1 ? 42.0 : 44 + 8 * Math.sin(t * 2.2);
    words[base + O.accel_long_g] = count <= 1 ? 0 : (t > 0.4 && t < 2.0 ? -2.4 * offsetScale : 0.15);
    words[base + O.accel_lat_g] = count <= 1 ? 0 : 1.55 * Math.sin(t * 1.8) * offsetScale;
    words[base + O.yaw_rate_deg] = count <= 1 ? 0 : 18 * Math.sin(t * 1.9);
    words[base + O.sideslip_deg] = count <= 1 ? 0 : (i >= 150 ? -18.5 : -2.1 * Math.sin(t * 2));
    words[base + O.downforce_n] = count <= 1 ? 0 : 8800 * (speed / 220) ** 2;
    words[base + O.drag_n] = count <= 1 ? 0 : 2400 * (speed / 220) ** 2;
    words[base + O.aero_balance_dyn_pct] = 45.2 + (count <= 1 ? 0 : 1.8 * Math.sin(t * 2));

    for (let c = 0; c < 4; c += 1) {
      const fz = count <= 1
        ? (c < 2 ? 3920 : 4580) * offsetScale
        : (3400 + (c < 2 ? 900 : -400) * Math.sin(t * 3.1 + c * 0.5)) * offsetScale;
      words[base + O.loads + c] = fz;
      words[base + O.rem_gap_mm + c] = count <= 1
        ? 20.0
        : Math.max(1.2, 18 - 14 * Math.exp(-((t - 1.12) ** 2) / 0.08));
      words[base + O.wheel_kph + c] = count <= 1
        ? 0
        : speed - (c === 0 && i > 100 && i < 120 ? 18 : 0);
      words[base + O.tire_fx + c] = count <= 1 ? 0 : -1400 * offsetScale;
      words[base + O.tire_fy + c] = count <= 1 ? 0 : 1850 * Math.sin(t * 1.8);
      words[base + O.tire_fmax + c] = 4200;
      words[base + O.tire_usage + c] = count <= 1
        ? 0.05
        : Math.min(1.05, 0.55 + 0.48 * Math.exp(-((t - 1.55) ** 2) / 0.12));
      words[base + O.torsion_torque_nm + c] = count <= 1 ? 260 : 420 + 260 * Math.sin(t * 3.5 + c);
      words[base + O.grip_scale + c] = count > 1 && c % 2 === 1 && t > 0.8 && t < 1.6 ? 0.45 : 1.0;
    }
    words[base + O.arb_torque_nm + 0] = count <= 1 ? 0 : 210 * Math.sin(t * 2.6);
    words[base + O.arb_torque_nm + 1] = count <= 1 ? 0 : 175 * Math.sin(t * 2.6);
  }
  return words;
}

function createSyntheticFrames(count: number, offsetScale = 1.0): Float64Array {
  const frames = new Float64Array(count * FRAME_PAIR_WORD_COUNT);
  for (let i = 0; i < count; i += 1) {
    const base = i * FRAME_PAIR_WORD_COUNT;
    const t = i * 0.01;
    frames[base + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
    frames[base + CORE_FRAME_OFFSETS.sim_time] = t;
    frames[base + CORE_FRAME_OFFSETS.body_quat] = 1;
    frames[base + CORE_FRAME_OFFSETS.body_pos + 1] =
      count <= 1 ? 0.028 : 0.028 - 0.006 * Math.sin(t * 4.5) * offsetScale;
    frames[base + CORE_FRAME_OFFSETS.vel_road + 0] = count <= 1 ? 0 : (220 / 3.6) * offsetScale;
    for (let w = 0; w < 4; w += 1) {
      frames[base + CORE_FRAME_OFFSETS.wheel_quat + w * 4] = 1;
    }
  }
  return frames;
}

function evaluateHarnessFeasibility(request: FeasibilityEvalRequest): FeasibilityReportV1 {
  const latG = Math.abs(request.input.boundary.targetLatG);
  const maxLatG = request.input.setup.aeroLevel < 50 ? 2.8 : 4.2;
  const isOverLatLimit = request.input.boundary.speedKph > 0 && latG > maxLatG;
  const slices = request.parameterRanges.map((spec) => {
    if (isOverLatLimit && spec.path === 'setup.torsionRateF') {
      return {
        path: spec.path,
        intervals: [] as [number, number][],
        bestApproachValue: 1737.4,
        minViolationMargin: maxLatG - latG,
      };
    }
    return {
      path: spec.path,
      intervals: [[spec.min, spec.max]] as [number, number][],
      bestApproachValue: (spec.min + spec.max) * 0.5,
      minViolationMargin: 0,
    };
  });
  if (isOverLatLimit) {
    return {
      feasible: false,
      violations: [
        {
          id: 'trim-lat-grip',
          margin: maxLatG - latG,
          unit: 'G',
          message: '稳态侧向加速度需求超出当前气动与轮胎附着极限',
          involvedPaths: [
            'vehicle.frontSuspension.lowerFrontInner',
            'vehicle.frontSuspension.lowerRearInner',
            'vehicle.frontSuspension.upperFrontInner',
            'vehicle.frontSuspension.upperRearInner',
            'boundary.targetLatG',
            'setup.aeroLevel',
            'setup.torsionRateF',
            'setup.tireCompound',
          ],
        },
      ],
      slices,
    };
  }
  return createFeasibleReport(slices);
}

function createHarnessEpisodeSolver(): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    evaluateFeasibilitySync: evaluateHarnessFeasibility,
    async evaluateFeasibility(request) {
      return evaluateHarnessFeasibility(request);
    },
    async solve(request: EpisodeSolveRequest, options) {
      const dynamic = hasActiveExcitation(request.excitation);
      const sampleCount = dynamic ? 240 : 1;
      const sampleHz = 100 as const;
      const totalDurationS = dynamic ? (sampleCount - 1) / sampleHz : 0;
      const activeExcitationDurationS = dynamic ? 1.8 : 0;

      const tracks: EpisodeTrackDataV2[] = request.tracks.map((tr, idx) => {
        const scale = 1.0 + idx * 0.08;
        const telemetryF64 = createSyntheticTelemetrySamples(sampleCount, scale);
        const framesF64 = createSyntheticFrames(sampleCount, scale);
        const geometrySnapshot: TrackGeometrySnapshot = compileTrackGeometrySnapshot(
          {
            vehicle: tr.vehicle,
            setup: tr.setup,
            boundary: request.boundary,
            excitation: request.excitation,
            ...(request.driver ? { driver: request.driver } : {}),
          },
          { includeInputSnapshot: true },
        );
        return {
          id: tr.id,
          label: tr.label,
          sampleCount,
          terminationKind: dynamic ? 'settled' : 'steady_point',
          settlingTimeS: dynamic ? Math.max(0, totalDurationS - activeExcitationDurationS) : null,
          activeExcitationDurationS,
          totalDurationS,
          truncatedDistanceM: null,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot,
          staticFeatures: createSyntheticStaticFeatures(),
          summary: null,
          framesF64,
          telemetryF64,
        };
      });

      if (dynamic && options?.onProgress && tracks[0]) {
        const first = tracks[0];
        const half = Math.floor(sampleCount / 2);
        options.onProgress({
          episodeEpoch: request.episodeEpoch,
          trackIndex: 0,
          trackId: first.id,
          startSampleIndex: 0,
          chunkSampleCount: half,
          solvedSampleCount: half,
          totalSampleCount: sampleCount,
          progress: 0.5,
          framesBuffer: first.framesF64.slice(0, half * FRAME_PAIR_WORD_COUNT).buffer,
          telemetryBuffer: first.telemetryF64.slice(0, half * TELEMETRY_SAMPLE_V6_WORD_COUNT).buffer,
        });
      }

      const bundle: EpisodeBundleV2 = {
        version: 3,
        episodeEpoch: request.episodeEpoch,
        sourceKind: 'live-experiment',
        mode: dynamic ? 'dynamic' : 'steady_trim',
        stepHz: request.stepHz,
        sampleHz,
        frameStride: 174,
        telemetryStride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks,
      };
      return {
        episodeEpoch: request.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle,
        solveDurationMs: 4.2,
      };
    },

    async cancel(episodeEpoch) {
      return { episodeEpoch, cancelled: true };
    },

    async decodeReplay(request) {
      const sampleCount = 180;
      const sampleHz = 100 as const;
      const def = createDefaultPhysicsInputV1();
      const importedInput = {
        ...def,
        setup: { ...def.setup, torsionRateF: def.setup.torsionRateF + 240 },
        boundary: { ...def.boundary, speedKph: 205 },
      };
      const track: EpisodeTrackDataV2 = {
        id: 'imported-file',
        label: request.fileName ?? 'Imported Replay',
        sampleCount,
        terminationKind: 'settled',
        settlingTimeS: Math.max(0, (sampleCount - 1) / sampleHz - 1.4),
        activeExcitationDurationS: 1.4,
        totalDurationS: (sampleCount - 1) / sampleHz,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot: compileTrackGeometrySnapshot(importedInput, { includeInputSnapshot: true }),
        staticFeatures: createSyntheticStaticFeatures(),
        summary: null,
        framesF64: createSyntheticFrames(sampleCount, 1.0),
        telemetryF64: createSyntheticTelemetrySamples(sampleCount, 1.0),
      };
      const bundle: EpisodeBundleV2 = {
        version: 3,
        episodeEpoch: request.episodeEpoch,
        sourceKind: 'imported-file',
        mode: 'dynamic',
        stepHz: 500,
        sampleHz,
        frameStride: 174,
        telemetryStride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks: [track],
      };
      return {
        episodeEpoch: request.episodeEpoch,
        status: 'ready',
        bundle,
        solveDurationMs: 2.0,
      };
    },

    async runSelfTests() {
      return createSyntheticSelfTestReport();
    },

    evaluateExcitationPreviewSync(input) {
      const exc = input.excitation;
      const startSpeedKph = Math.max(0, input.boundary.speedKph);
      if (!exc) {
        return {
          domain: 'time_t',
          span: 0,
          targetDistanceM: 0,
          activeDurationS: 0,
          maxDecayTailS: 5.0,
          maxEstimatedDurationS: 5.0,
          reachedDistanceM: 0,
          coveredSpanM: 0,
          uncoveredSpanStartM: null,
          termination: 'reached_target',
          truncatedByStop: false,
          truncatedByTimeLimit: false,
          stopDistanceM: null,
          stopTimeS: null,
          startSpeedKph,
          endSpeedKph: startSpeedKph,
          rearDelayAtStartS: null,
          samples: [{ t: 0, x: 0, speedKph: startSpeedKph }],
        };
      }
      const speedMps = Math.max(startSpeedKph / 3.6, 10);
      const activeDurationS = exc.domain === 'distance_x'
        ? Math.min(60, exc.span / speedMps)
        : Math.min(60, exc.span);
      const reachedDistanceM = exc.domain === 'distance_x'
        ? exc.span
        : (startSpeedKph / 3.6) * activeDurationS;
      return {
        domain: exc.domain,
        span: exc.span,
        targetDistanceM: exc.domain === 'distance_x' ? exc.span : reachedDistanceM,
        activeDurationS,
        maxDecayTailS: 5.0,
        maxEstimatedDurationS: activeDurationS + 5.0,
        reachedDistanceM,
        coveredSpanM: exc.domain === 'distance_x' ? exc.span : reachedDistanceM,
        uncoveredSpanStartM: null,
        termination: 'reached_target',
        truncatedByStop: false,
        truncatedByTimeLimit: false,
        stopDistanceM: null,
        stopTimeS: null,
        startSpeedKph,
        endSpeedKph: startSpeedKph,
        rearDelayAtStartS: startSpeedKph > 0.1 ? 3.4 / (startSpeedKph / 3.6) : null,
        samples: [
          { t: 0, x: 0, speedKph: startSpeedKph },
          { t: activeDurationS, x: reachedDistanceM, speedKph: startSpeedKph },
        ],
      };
    },

    async dispose() {},
  };
}

async function createMockRenderer(opts: RendererInitOptions): Promise<RendererEngine> {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  opts.container.appendChild(canvas);

  let poseSnapshot: CameraPoseSnapshotV1 = createDefaultCameraPoseSnapshot();
  const poseListeners = new Set<CameraPoseChangeListener>();
  let overlays: SceneOverlaysV1 = {
    opaqueBody: true,
    opaqueWheels: true,
    elasticLayer: false,
    linkageLayer: false,
    showLabels: false,
    showLoads: true,
    showTireForces: true,
    showCG: true,
    showAeroCoP: true,
    showAeroFlow: true,
    ...(opts.initialSceneOverlays ?? {}),
  };
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let gfxSettings: GraphicsSettingsV1 = {
    ...DEFAULT_GRAPHICS_SETTINGS,
    ...(opts.graphicsSettings ?? {}),
  };

  const emitPose = (reason: 'anchor' | 'projection' | 'manual' | 'drag') => {
    for (const listener of poseListeners) {
      listener(poseSnapshot, reason);
    }
  };

  const resolveAnchorPose = (id: CameraAnchorId): CameraPoseV1 => {
    const spec = CAMERA_ANCHOR_SPECS[id];
    return {
      theta: spec.theta,
      phi: spec.phi,
      zoom: spec.zoom,
      target: [spec.target[0], spec.target[1], spec.target[2]],
      projection: spec.projection,
    };
  };

  const cameraController = {
    setDragging(dragging: boolean) {
      poseSnapshot = {
        ...poseSnapshot,
        dragging,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('drag');
    },
    orbitBy(dTheta: number, dPhi: number) {
      const nextPose: CameraPoseV1 = {
        ...poseSnapshot.current,
        theta: poseSnapshot.current.theta + dTheta,
        phi: Math.max(0.002, Math.min(Math.PI - 0.002, poseSnapshot.current.phi + dPhi)),
      };
      poseSnapshot = {
        ...poseSnapshot,
        current: nextPose,
        goal: nextPose,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('manual');
    },
    panBy(dx: number, dy: number) {
      const nextTarget: [number, number, number] = [
        poseSnapshot.current.target[0] + dx * 0.002,
        poseSnapshot.current.target[1] - dy * 0.002,
        poseSnapshot.current.target[2],
      ];
      const nextPose: CameraPoseV1 = { ...poseSnapshot.current, target: nextTarget };
      poseSnapshot = {
        ...poseSnapshot,
        current: nextPose,
        goal: nextPose,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('manual');
    },
    zoomAt(_x: number, _y: number, scale: number) {
      const nextZoom = Math.max(0.35, Math.min(9.0, poseSnapshot.current.zoom * scale));
      const nextPose: CameraPoseV1 = { ...poseSnapshot.current, zoom: nextZoom };
      poseSnapshot = {
        ...poseSnapshot,
        current: nextPose,
        goal: nextPose,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('manual');
    },
  };

  const getGraphicsTelemetry = (): GraphicsTelemetryStats => ({
    backend: 'webgpu',
    adapterName: 'Harness Virtual RTX WebGPU',
    adapterVendor: 'FS01',
    adapterArchitecture: 'virtual',
    maxTextureDimension2D: 8192,
    effectiveRenderWidth: 1920,
    effectiveRenderHeight: 1080,
    effectiveRenderScalePct: gfxSettings.renderScalePct,
    clampedByHardwareLimit: false,
    shadowResolution: gfxSettings.shadowResolution,
    geometryTier: gfxSettings.geometryTier,
    antiAliasing: gfxSettings.antiAliasing,
    gtaoTier: gfxSettings.gtaoTier,
    bloomIntensity: gfxSettings.bloomIntensity,
    fpsCap: gfxSettings.fpsCap,
    targetFrameIntervalMs: computeFpsCapIntervalMs(gfxSettings.fpsCap),
    fps: 120,
    cpuFrameMs: 2.4,
    gpuFrameMs: 1.9,
  });

  const mock = {
    activeBackend: 'webgpu' as const,
    getActiveBackend: () => 'webgpu' as const,
    setRenderBackend: async () => 'webgpu' as const,
    cameraController,
    driveToAnchor(id: CameraAnchorId) {
      const pose = resolveAnchorPose(id);
      poseSnapshot = {
        current: pose,
        goal: pose,
        position: [0, 1.5, 4.5],
        dragging: false,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('anchor');
    },
    setCameraProjection(projection: CameraProjectionMode) {
      poseSnapshot = {
        ...poseSnapshot,
        current: { ...poseSnapshot.current, projection },
        goal: { ...poseSnapshot.goal, projection },
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('projection');
    },
    resolveCameraAnchorPose: resolveAnchorPose,
    getCameraPoseSnapshot: () => poseSnapshot,
    onCameraPoseChange(listener: CameraPoseChangeListener) {
      poseListeners.add(listener);
      return () => {
        poseListeners.delete(listener);
      };
    },
    resetCamera() {
      const pose = resolveAnchorPose('threeQuarter');
      poseSnapshot = {
        current: pose,
        goal: pose,
        position: [0, 1.5, 4.5],
        dragging: false,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      emitPose('anchor');
    },
    setSceneOverlays(patch: Partial<SceneOverlaysV1>) {
      overlays = { ...overlays, ...patch };
    },
    getSceneOverlays: () => overlays,
    setDisplayPreferences(prefs: { graphics?: GraphicsSettingsV1 }) {
      if (prefs.graphics) {
        gfxSettings = { ...gfxSettings, ...prefs.graphics };
      }
    },
    setTrackGeometry(snapshot: TrackGeometrySnapshot) {
      trackGeometry = snapshot;
      return snapshot;
    },
    getTrackGeometry: () => trackGeometry,
    hoverSubsystem(): SubsystemId | null {
      return 'frontTorsion';
    },
    pickSubsystem(): SubsystemId | null {
      return 'frontTorsion';
    },
    clearSubsystemHover() {},
    getPickingStats(): PickingStats {
      return {
        obbCount: 17,
        subsystemCount: 11,
        raycasterCalls: 0,
      };
    },
    getGraphicsTelemetry,
    renderFrame() {},
    resize() {},
    getCanvas: () => canvas,
    async captureFrameCanvas() {
      return canvas;
    },
    dispose() {
      canvas.remove();
    },
  };

  return mock as unknown as RendererEngine;
}

const root = document.getElementById('app');

if (root) {
  const store = createWorkstationStore({
    storage: null,
    episodeSolver: createHarnessEpisodeSolver(),
    evaluateFeasibility: evaluateHarnessFeasibility,
    rendererFactory: createMockRenderer,
    autoStart: false,
    capabilities: { nativeFileDialog: false, nativeSweep: false, nativeParquetExport: false },
  });

  store.setupTabs.openTab('frontTorsion');
  store.setupTabs.openTab('aeroWings');

  render(() => <App store={store} />, root);
  store.markShellMounted();

  void store.boot().then(() => {
    store.oscilloscopeStack.renderFrame();
    (window as unknown as { __FS01_UI_HARNESS__?: unknown }).__FS01_UI_HARNESS__ = {
      ready: true,
      mode: 'workstation',
      store,
      async importSampleReplay(fileName = 'sample-lap.fs01replay') {
        const bytes = new TextEncoder().encode('FS01RPL6-HARNESS-MOCK');
        return store.oscilloscopeStack.importReplayFile(bytes, fileName);
      },
    };
  });
}
