import { describe, expect, it } from 'vitest';
import { Group, InstancedMesh, Matrix4, Mesh, Quaternion, Vector3 } from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  LeaseGate,
  type RigConfigV3,
  type ViewV3,
} from '@fs01/protocol';
import { LifecycleTracker } from '../src/lifecycle';
import { QUALITY_PRESETS, TRANSPARENT_MRT_NORMAL_NODE } from '../src/postprocessing';
import {
  AeroStreamlinesFx,
  BRAKE_GLOW_MAX_KELVIN,
  BRAKE_GLOW_MIN_KELVIN,
  FxController,
  SPARK_BASE_THICKNESS_M,
  SPARK_MAX_ASPECT_RATIO,
  SPARK_MIN_ASPECT_RATIO,
  TIRE_MARK_LIFETIME_S,
  TIRE_STATUS_GRIP,
  TIRE_STATUS_LIFT,
  TIRE_STATUS_LOCK,
  TIRE_STATUS_SLIDE,
  TIRE_STATUS_SPIN,
  blackbodyColorFromKelvin,
  computeBrakeGlowIntensity,
  computeBrakeGlowKelvin,
  computeBrakeGlowSample,
  createFxController,
} from '../src/fx';
import type { CarFxAnchors, FrameTelemetryInput } from '../src/types';

function makeDefaultConfig(overrides: Partial<{
  venue: 'rig' | 'provingGround';
  view: Partial<ViewV3>;
}> = {}): RigConfigV3 {
  return {
    spec: {
      chassisPreset: 'modern',
      wheelbase: 3.40,
      trackFront: 1.60,
      trackRear: 1.51,
      wheelRadius: 0.355,
      tireWidthF: 0.280,
      tireWidthR: 0.375,
      dryMass: 798,
      inertiaScale: 1.0,
      maxDriveTorque: 4200,
      maxBrakeTorque: 14000,
      aeroRefClA: 3.60,
      aeroRefCdA: 1.10,
    },
    setup: {
      fuelMass: 0,
      frontWeightPct: 45.5,
      cgHeight: 0.30,
      cgLateral: 0,
      wheelRateF: 140,
      wheelRateR: 160,
      dampingF: 0.35,
      dampingR: 0.38,
      arbFront: 60,
      arbRear: 60,
      rideHeightF: 30,
      rideHeightR: 45,
      bumpStopGapF: 50,
      bumpStopGapR: 55,
      tireCompound: 'C3',
      brakeBias: 56,
      aeroLevel: 65,
      aeroBalance: 44.0,
    },
    condition: {
      venue: overrides.venue ?? 'provingGround',
      regime: 'cruise',
      slope: 0,
      bank: 0,
      surfaceGrip: 1.40,
      speedKph: 0,
      targetLatG: 0,
      turnRadiusM: 0,
      speedHold: false,
    },
    input: {
      steerDeg: 0,
      steerHold: true,
      throttle: 0,
      brake: 0,
      excitationLoop: false,
      excitation: null,
    },
    view: {
      units: 'N',
      xray: false,
      showLoads: true,
      showTireForces: true,
      showAeroCoP: true,
      showCG: true,
      showLabels: false,
      showParts: true,
      showTires: true,
      cameraMode: 'preset',
      playbackRate: 1,
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      showAeroFlow: true,
      ...overrides.view,
    },
  };
}

function makeFrameBuffers(opts: {
  frameSeq?: number;
  simTime?: number;
  bodyPos?: [number, number, number];
  bodyQuat?: [number, number, number, number];
  wheelQuat?: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ];
  velRoad?: [number, number, number];
  rideHeightMm?: [number, number];
  wheelOmega?: [number, number, number, number];
  contactRoad?: [[number, number, number], [number, number, number], [number, number, number], [number, number, number]];
  bumpF?: [number, number, number, number];
  tireUsage?: [number, number, number, number];
  tireStatusCode?: [number, number, number, number];
  brakeDiscTempC?: [number, number, number, number];
  aeroDownforceN?: number;
  aeroDragN?: number;
  aeroCopRoad?: [number, number, number];
  aeroFlapRad?: [number, number];
} = {}): FrameTelemetryInput {
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const extension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

  const frameSeq = opts.frameSeq ?? 1;
  const simTime = opts.simTime ?? 0;
  core[CORE_FRAME_OFFSETS.frame_seq] = frameSeq;
  core[CORE_FRAME_OFFSETS.sim_time] = simTime;

  const bp = opts.bodyPos ?? [0, 0, 0];
  core.set(bp, CORE_FRAME_OFFSETS.body_pos);
  core.set(opts.bodyQuat ?? [1, 0, 0, 0], CORE_FRAME_OFFSETS.body_quat);
  if (opts.wheelQuat) {
    for (let i = 0; i < 4; i += 1) {
      core.set(opts.wheelQuat[i]!, CORE_FRAME_OFFSETS.wheel_quat + i * 4);
    }
  }
  core.set(opts.velRoad ?? [0, 0, 0], CORE_FRAME_OFFSETS.vel_road);
  core.set(opts.rideHeightMm ?? [30, 45], CORE_FRAME_OFFSETS.ride_height_mm);
  core.set(opts.wheelOmega ?? [0, 0, 0, 0], CORE_FRAME_OFFSETS.wheel_omega);

  const contacts = opts.contactRoad ?? [
    [bp[0] + 1.7, 0, bp[2] - 0.8],
    [bp[0] + 1.7, 0, bp[2] + 0.8],
    [bp[0] - 1.7, 0, bp[2] - 0.755],
    [bp[0] - 1.7, 0, bp[2] + 0.755],
  ];
  for (let i = 0; i < 4; i += 1) {
    core.set(contacts[i]!, CORE_FRAME_OFFSETS.contact_road + i * 3);
  }

  core.set(opts.bumpF ?? [0, 0, 0, 0], CORE_FRAME_OFFSETS.bump_f);
  core.set(opts.tireUsage ?? [0, 0, 0, 0], CORE_FRAME_OFFSETS.tire_usage);
  core.set(opts.tireStatusCode ?? [TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP], CORE_FRAME_OFFSETS.tire_status_code);
  core.set(opts.brakeDiscTempC ?? [20, 20, 20, 20], CORE_FRAME_OFFSETS.brake_disc_temp_c);
  core[CORE_FRAME_OFFSETS.aero_downforce_n] = opts.aeroDownforceN ?? 0;
  core[CORE_FRAME_OFFSETS.aero_drag_n] = opts.aeroDragN ?? 0;

  extension.set(opts.aeroCopRoad ?? [bp[0] - 0.2, 0.3, bp[2]], FRAME_EXTENSION_OFFSETS.aero_cop_road);
  extension.set(opts.aeroFlapRad ?? [-0.26, -0.22], FRAME_EXTENSION_OFFSETS.aero_flap_rad);

  return { frameSeq, simTime, core, extension };
}

function makeDefaultAnchors(): CarFxAnchors {
  return {
    rotors: [
      { wheelIndex: 0, position: [1.7, 0.355, -0.744], radius: 0.165 },
      { wheelIndex: 1, position: [1.7, 0.355, 0.744], radius: 0.165 },
      { wheelIndex: 2, position: [-1.7, 0.355, -0.680], radius: 0.165 },
      { wheelIndex: 3, position: [-1.7, 0.355, 0.680], radius: 0.165 },
    ],
    skidBlocks: [
      [1.14, 0.025, 0],
      [0.32, 0.028, 0],
      [-0.58, 0.032, 0],
      [-1.20, 0.036, 0],
    ],
    frontWingY: 0.14,
    rearWingY: 0.82,
    diffuserPos: [-1.80, 0.10, 0],
  };
}

describe('R3-4 FX modules', () => {
  it('enforces §11.7 brake glow intensity and blackbody temperature formula', () => {
    // T <= 350°C strictly produces 0 intensity and zero emission
    for (const coldT of [-10, 20, 250, 349.99, 350, Number.NaN]) {
      const sample = computeBrakeGlowSample(coldT);
      expect(sample.intensity).toBe(0);
      expect(sample.emissive).toEqual([0, 0, 0]);
    }

    // Kelvin clamping bounds
    expect(computeBrakeGlowKelvin(20)).toBe(BRAKE_GLOW_MIN_KELVIN);
    expect(computeBrakeGlowKelvin(400)).toBeCloseTo(673.15, 6);
    expect(computeBrakeGlowKelvin(800)).toBeCloseTo(1073.15, 6);
    expect(computeBrakeGlowKelvin(1200)).toBeCloseTo(1473.15, 6);
    expect(computeBrakeGlowKelvin(1400)).toBeCloseTo(BRAKE_GLOW_MAX_KELVIN, 6);
    expect(computeBrakeGlowKelvin(2000)).toBe(BRAKE_GLOW_MAX_KELVIN);

    // 400°C: dark red
    const s400 = computeBrakeGlowSample(400);
    expect(s400.intensity).toBeCloseTo((400 - 350) / 850, 8);
    expect(s400.rgb[0]).toBeCloseTo(1.0, 6);
    expect(s400.rgb[1]).toBeLessThan(0.05);
    expect(s400.rgb[2]).toBe(0);

    // 800°C: warm red-orange
    const s800 = computeBrakeGlowSample(800);
    expect(s800.intensity).toBeCloseTo((800 - 350) / 850, 8);
    expect(s800.rgb[0]).toBeGreaterThan(0.95);
    expect(s800.rgb[1]).toBeGreaterThan(s400.rgb[1]);
    expect(s800.rgb[1]).toBeLessThan(0.30);

    // 1200°C: bright orange, u === 1
    const s1200 = computeBrakeGlowSample(1200);
    expect(s1200.intensity).toBe(1);
    expect(s1200.rgb[0]).toBeCloseTo(1.0, 6);
    expect(s1200.rgb[1]).toBeGreaterThan(s800.rgb[1]);
    expect(s1200.rgb[1]).toBeGreaterThan(0.20);
    expect(s1200.rgb[2]).toBeGreaterThan(s800.rgb[2]);
    expect(s1200.emissive[0]).toBeGreaterThan(s800.emissive[0]);

    // Smooth monotonic green/red progression across 673.15..1673.15 K
    let prevG = -1;
    for (let k = BRAKE_GLOW_MIN_KELVIN; k <= BRAKE_GLOW_MAX_KELVIN; k += 50) {
      const rgb = blackbodyColorFromKelvin(k);
      expect(rgb[0]).toBeGreaterThanOrEqual(rgb[1]);
      expect(rgb[1]).toBeGreaterThanOrEqual(rgb[2]);
      expect(rgb[1]).toBeGreaterThan(prevG);
      prevG = rgb[1];
    }
    expect(computeBrakeGlowIntensity(1400)).toBe(1);
  });

  it('remains strictly silent at rest and below physical trigger thresholds', () => {
    const tracker = new LifecycleTracker();
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view, { tracker });
    const anchors = makeDefaultAnchors();

    // At rest: 0 glow, 0 sparks, 0 tire marks, 0 smoke, 0 streamlines, 0 draw calls
    for (let step = 1; step <= 10; step += 1) {
      const frame = makeFrameBuffers({
        frameSeq: step,
        simTime: step * 0.016,
        velRoad: [0, 0, 0],
        brakeDiscTempC: [20, 20, 350, 349.5],
        bumpF: [0, 0, 0, 0],
        tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_LIFT, TIRE_STATUS_GRIP],
        aeroDownforceN: 0,
      });
      fx.update(frame, 0.016, config, anchors);
    }

    const restStats = fx.getStats();
    expect(restStats.brakeGlowIntensities).toEqual([0, 0, 0, 0]);
    expect(restStats.activeSparks).toBe(0);
    expect(restStats.activeTireMarks).toBe(0);
    expect(restStats.activeSmokePuffs).toBe(0);
    expect(restStats.activeStreamlines).toBe(0);
    expect(restStats.activeDrawCalls).toBe(0);

    // Stationary bump_f > 0 on a static rig must emit 0 sparks; GRIP/LIFT at speed emits 0 marks/smoke;
    // aero_downforce_n <= 1e-3 emits 0 streamlines.
    fx.update(
      makeFrameBuffers({
        frameSeq: 11,
        simTime: 0.2,
        velRoad: [0, 0, 0],
        bumpF: [5000, 5000, 0, 0],
        tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_LIFT, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        aeroDownforceN: 1e-3,
      }),
      0.016,
      config,
      anchors,
    );
    expect(fx.getStats().activeSparks).toBe(0);
    expect(fx.getStats().activeStreamlines).toBe(0);

    fx.update(
      makeFrameBuffers({
        frameSeq: 12,
        simTime: 0.22,
        bodyPos: [5, 0, 0],
        velRoad: [40, 0, 0],
        bumpF: [0, 0, 0, 0],
        tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_LIFT, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        aeroDownforceN: 1e-4,
      }),
      0.016,
      config,
      anchors,
    );
    expect(fx.getStats().activeTireMarks).toBe(0);
    expect(fx.getStats().activeSmokePuffs).toBe(0);
    expect(fx.getStats().activeStreamlines).toBe(0);
    expect(fx.getStats().activeDrawCalls).toBe(0);

    fx.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('activates brake glow, lockup marks/smoke, and aero streamlines on 300->80 heavy braking', () => {
    const tracker = new LifecycleTracker();
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view, { tracker });
    const anchors = makeDefaultAnchors();

    // Simulate 300->80 heavy braking maneuver with front brake disc heating + front lockup
    for (let step = 1; step <= 25; step += 1) {
      const x = step * 1.1; // ~66 m/s * 0.016s
      const frame = makeFrameBuffers({
        frameSeq: step,
        simTime: step * 0.016,
        bodyPos: [x, 0, 0],
        velRoad: [65 - step * 1.2, 0, 0],
        wheelOmega: [0, 0, 120, 120],
        contactRoad: [
          [x + 1.7, 0, -0.8],
          [x + 1.7, 0, 0.8],
          [x - 1.7, 0, -0.755],
          [x - 1.7, 0, 0.755],
        ],
        tireUsage: [1.0, 1.0, 0.72, 0.72],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        brakeDiscTempC: [840, 820, 310, 305],
        aeroDownforceN: 6800,
        aeroDragN: 2100,
        aeroCopRoad: [x - 0.18, 0.3, 0],
        aeroFlapRad: [-0.30, -0.25],
      });
      fx.update(frame, 0.016, config, anchors);
    }

    const brakeStats = fx.getStats();
    expect(brakeStats.brakeGlowIntensities[0]).toBeCloseTo((840 - 350) / 850, 5);
    expect(brakeStats.brakeGlowIntensities[1]).toBeCloseTo((820 - 350) / 850, 5);
    expect(brakeStats.brakeGlowIntensities[2]).toBe(0);
    expect(brakeStats.brakeGlowIntensities[3]).toBe(0);
    expect(brakeStats.activeTireMarks).toBeGreaterThan(0);
    expect(brakeStats.activeSmokePuffs).toBeGreaterThan(0);
    expect(brakeStats.activeStreamlines).toBe(12);
    expect(brakeStats.activeDrawCalls).toBeLessThanOrEqual(4);

    // SPIN and SLIDE also trigger marks/smoke when moving
    fx.update(
      makeFrameBuffers({
        frameSeq: 26,
        simTime: 0.42,
        bodyPos: [28.6, 0, 0],
        velRoad: [30, 0, 0],
        tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_SPIN, TIRE_STATUS_SLIDE],
        brakeDiscTempC: [800, 800, 420, 410],
        aeroDownforceN: 2400,
      }),
      0.016,
      config,
      anchors,
    );
    expect(fx.getStats().activeTireMarks).toBeGreaterThan(0);
    expect(fx.getStats().brakeGlowIntensities[2]).toBeCloseTo((420 - 350) / 850, 5);

    // Venue change clears proving-ground tire marks
    const rigConfig = makeDefaultConfig({ venue: 'rig' });
    fx.update(
      makeFrameBuffers({
        frameSeq: 27,
        simTime: 0.44,
        velRoad: [0, 0, 0],
        tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        aeroDownforceN: 0,
      }),
      0.016,
      rigConfig,
      anchors,
    );
    expect(fx.getStats().activeTireMarks).toBe(0);

    // Tire marks fade cleanly to 0 after TIRE_MARK_LIFETIME_S without new slip
    fx.update(
      makeFrameBuffers({
        frameSeq: 28,
        simTime: 0.46,
        bodyPos: [30, 0, 0],
        velRoad: [30, 0, 0],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
      }),
      0.016,
      config,
      anchors,
    );
    fx.update(
      makeFrameBuffers({
        frameSeq: 29,
        simTime: 0.48,
        bodyPos: [31, 0, 0],
        velRoad: [30, 0, 0],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
      }),
      0.016,
      config,
      anchors,
    );
    expect(fx.getStats().activeTireMarks).toBeGreaterThan(0);

    for (let t = 0; t < Math.ceil(TIRE_MARK_LIFETIME_S / 0.05) + 5; t += 1) {
      fx.update(
        makeFrameBuffers({
          frameSeq: 30 + t,
          simTime: 0.50 + t * 0.05,
          bodyPos: [32 + t * 0.5, 0, 0],
          velRoad: [10, 0, 0],
          tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        }),
        0.05,
        config,
        anchors,
      );
    }
    expect(fx.getStats().activeTireMarks).toBe(0);

    fx.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('activates deterministic ballistic titanium sparks on 290 km/h kerb bottoming (bump_f > 0)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fxA = createFxController(config.view);
    const fxB = createFxController(config.view);
    const anchors = makeDefaultAnchors();

    // 290 km/h ≈ 80.56 m/s kerb impact with bump_f > 0 on left corners
    for (let step = 1; step <= 8; step += 1) {
      const x = step * 1.28;
      const frame = makeFrameBuffers({
        frameSeq: step,
        simTime: step * 0.016,
        bodyPos: [x, -0.012, 0],
        velRoad: [80.56, 0, 0],
        rideHeightMm: [8, 18],
        bumpF: [6400, 0, 4800, 0],
        aeroDownforceN: 11200,
        aeroDragN: 3100,
      });
      fxA.update(frame, 0.016, config, anchors);
      fxB.update(frame, 0.016, config, anchors);
    }

    const statsA = fxA.getStats();
    const statsB = fxB.getStats();
    expect(statsA.activeSparks).toBeGreaterThan(0);
    expect(statsA.activeSparks).toBe(statsB.activeSparks);
    expect(statsA.activeDrawCalls).toBeLessThanOrEqual(4);

    // Deterministic PRNG: instance matrices must be bit-exact identical across runs
    const meshA = fxA.root.getObjectByName('fx-skid-sparks') as { instanceMatrix?: { array: Float32Array } } | undefined;
    const meshB = fxB.root.getObjectByName('fx-skid-sparks') as { instanceMatrix?: { array: Float32Array } } | undefined;
    expect(meshA?.instanceMatrix).toBeDefined();
    expect(meshB?.instanceMatrix).toBeDefined();
    const sliceLen = statsA.activeSparks * 16;
    expect(Array.from(meshA!.instanceMatrix!.array.subarray(0, sliceLen)))
      .toEqual(Array.from(meshB!.instanceMatrix!.array.subarray(0, sliceLen)));

    // After bump_f returns to 0, sparks decay naturally to 0
    for (let step = 9; step <= 45; step += 1) {
      const frame = makeFrameBuffers({
        frameSeq: step,
        simTime: step * 0.016,
        bodyPos: [step * 1.28, 0, 0],
        velRoad: [80.56, 0, 0],
        rideHeightMm: [28, 42],
        bumpF: [0, 0, 0, 0],
        aeroDownforceN: 0,
      });
      fxA.update(frame, 0.016, config, anchors);
    }
    expect(fxA.getStats().activeSparks).toBe(0);
    expect(fxA.getStats().activeDrawCalls).toBe(0);

    fxA.dispose();
    fxB.dispose();
  });

  it('is strictly read-only on FrameViewLease (zero physics or replay buffer mutation)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view);
    const gate = new LeaseGate();

    const raw = makeFrameBuffers({
      frameSeq: 42,
      simTime: 1.25,
      bodyPos: [12.3, 0.01, -0.4],
      velRoad: [72.0, -0.2, 1.5],
      bumpF: [3200, 1200, 0, 0],
      tireUsage: [1.0, 0.95, 0.4, 0.4],
      tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_SLIDE, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
      brakeDiscTempC: [910, 895, 420, 415],
      aeroDownforceN: 8400,
      aeroDragN: 2400,
    });

    const coreSnapshot = new Float64Array(raw.core);
    const extSnapshot = new Float64Array(raw.extension);

    const lease = gate.acquire(
      {
        transport: 'shared',
        frameSeq: 42,
        simTime: 1.25,
        revisions: { geometryRevision: 1, setupRevision: 1 },
      },
      raw.core,
      raw.extension,
      () => {},
    );

    fx.update(lease, 0.016, config, makeDefaultAnchors());
    lease.release();
    gate.dispose();

    // Bit-exact verification of core & extension buffers
    expect(Array.from(raw.core)).toEqual(Array.from(coreSnapshot));
    expect(Array.from(raw.extension)).toEqual(Array.from(extSnapshot));
    expect(fx.getStats().activeDrawCalls).toBeLessThanOrEqual(4);

    fx.dispose();
  });

  it('allocates zero GPU passes when disabled at init and has 0 leaks across 20 toggle/rebuild cycles', () => {
    const tracker = new LifecycleTracker();
    const disabledConfig = makeDefaultConfig({
      view: {
        showBrakeGlow: false,
        showSparks: false,
        showTireMarks: false,
        showAeroFlow: false,
      },
    });

    // Disabled at init: 0 GPU passes, 0 geometries, 0 materials, 0 hook
    const fx = new FxController(disabledConfig.view, { tracker });
    expect(fx.getActivePassCount()).toBe(0);
    expect(fx.getActiveDrawCalls()).toBe(0);
    expect(fx.getBrakeGlowHook()).toBeNull();
    expect(fx.root.children.length).toBe(0);
    expect(tracker.getStats().totalCreated).toBe(0);
    expect(tracker.getStats().totalActive).toBe(0);

    // Updating while disabled must allocate nothing
    fx.update(
      makeFrameBuffers({
        frameSeq: 1,
        velRoad: [80, 0, 0],
        bumpF: [5000, 5000, 5000, 5000],
        brakeDiscTempC: [1100, 1100, 900, 900],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_SPIN, TIRE_STATUS_SLIDE],
        aeroDownforceN: 9500,
      }),
      0.016,
      disabledConfig,
    );
    expect(tracker.getStats().totalCreated).toBe(0);
    expect(fx.getActivePassCount()).toBe(0);
    fx.dispose();

    // 20x toggle/rebuild lifecycle leak test
    const enabledView: ViewV3 = makeDefaultConfig().view;
    const disabledView: ViewV3 = disabledConfig.view;

    let hookChanges = 0;
    const cycleFx = createFxController(disabledView, {
      tracker,
      onBrakeGlowHookChange: () => {
        hookChanges += 1;
      },
    });

    for (let cycle = 0; cycle < 20; cycle += 1) {
      cycleFx.applyView(enabledView);
      expect(cycleFx.getActivePassCount()).toBe(5);
      expect(cycleFx.getBrakeGlowHook()).not.toBeNull();
      expect(cycleFx.root.children.length).toBe(4); // sparks + marks + smoke + streamlines
      expect(tracker.getStats().totalActive).toBeGreaterThan(0);

      // Run an active frame inside each cycle
      cycleFx.update(
        makeFrameBuffers({
          frameSeq: cycle + 1,
          simTime: (cycle + 1) * 0.02,
          bodyPos: [cycle * 1.5, 0, 0],
          velRoad: [60, 0, 0],
          bumpF: [3000, 0, 0, 0],
          brakeDiscTempC: [900, 900, 500, 500],
          tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
          aeroDownforceN: 7000,
        }),
        0.02,
        makeDefaultConfig(),
      );

      // Toggle all off -> immediate GPU disposal
      cycleFx.applyView(disabledView);
      expect(cycleFx.getActivePassCount()).toBe(0);
      expect(cycleFx.getActiveDrawCalls()).toBe(0);
      expect(cycleFx.getBrakeGlowHook()).toBeNull();
      expect(cycleFx.root.children.length).toBe(0);
      expect(tracker.getStats().totalActive).toBe(0);
      expect(tracker.getStats().leakCount).toBe(0);
    }

    expect(hookChanges).toBe(40);
    cycleFx.dispose();

    const finalStats = tracker.getStats();
    expect(finalStats.leakCount).toBe(0);
    expect(finalStats.totalActive).toBe(0);
    expect(finalStats.totalCreated).toBe(finalStats.totalDisposed);
  });

  it('caps tire mark ring buffer at MAX_TIRE_MARK_SEGMENTS and dynamically reshapes aero streamlines', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view);
    const anchors = makeDefaultAnchors();

    // Generate > 512 segments (4 wheels * 150 steps = 600 segments) to exercise ring overwrite
    for (let step = 1; step <= 155; step += 1) {
      const x = step * 0.25;
      fx.update(
        makeFrameBuffers({
          frameSeq: step,
          simTime: step * 0.01,
          bodyPos: [x, 0, 0],
          velRoad: [25, 0, 0],
          contactRoad: [
            [x + 1.7, 0, -0.8],
            [x + 1.7, 0, 0.8],
            [x - 1.7, 0, -0.755],
            [x - 1.7, 0, 0.755],
          ],
          tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_SPIN, TIRE_STATUS_SLIDE],
          aeroDownforceN: 6000,
          aeroDragN: 1800,
          aeroFlapRad: [-0.20, -0.18],
        }),
        0.01,
        config,
        anchors,
      );
    }

    const stats1 = fx.getStats();
    expect(stats1.activeTireMarks).toBe(512);
    expect(stats1.activeStreamlines).toBe(12);
    expect(stats1.activeDrawCalls).toBeLessThanOrEqual(4);

    // Record streamline vertex positions, then change flap angle & CoP and verify geometry reshapes
    const streamMesh = fx.root.getObjectByName('fx-aero-streamlines') as {
      geometry?: { getAttribute: (name: string) => { array: Float32Array } | undefined };
    } | undefined;
    const markMesh = fx.root.getObjectByName('fx-tire-marks') as {
      geometry?: { getAttribute: (name: string) => { array: Float32Array } | undefined };
    } | undefined;
    expect(streamMesh?.geometry).toBeDefined();
    expect(streamMesh!.geometry!.getAttribute('normal')).toBeDefined();
    expect(markMesh?.geometry?.getAttribute('normal')).toBeDefined();
    const posBefore = new Float32Array(streamMesh!.geometry!.getAttribute('position')!.array);

    fx.update(
      makeFrameBuffers({
        frameSeq: 156,
        simTime: 1.56,
        bodyPos: [155 * 0.25, 0, 0],
        velRoad: [70, 0, 0],
        aeroDownforceN: 11500,
        aeroDragN: 3100,
        aeroCopRoad: [155 * 0.25 + 0.25, 0.3, 0],
        aeroFlapRad: [-0.45, -0.40],
      }),
      0.01,
      config,
      anchors,
    );

    const posAfter = streamMesh!.geometry!.getAttribute('position')!.array;
    let maxDelta = 0;
    for (let i = 0; i < posAfter.length; i += 1) {
      const d = Math.abs(posAfter[i]! - posBefore[i]!);
      if (d > maxDelta) maxDelta = d;
    }
    expect(maxDelta).toBeGreaterThan(0.05);

    fx.dispose();
  });

  it('auto-clears residual FX on simTime backward seek, reset to zero, and >0.25s forward jump even with monotonic frameSeq (R3-F13)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view);
    const anchors = makeDefaultAnchors();

    let seq = 1;
    const seedActiveFx = (startTime: number, steps: number): number => {
      let t = startTime;
      for (let i = 0; i < steps; i += 1) {
        const x = i * 1.1;
        fx.update(
          makeFrameBuffers({
            frameSeq: seq++,
            simTime: t,
            bodyPos: [x, -0.01, 0],
            velRoad: [70, 0, 0],
            rideHeightMm: [10, 20],
            bumpF: [6000, 5000, 4000, 0],
            tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
            tireUsage: [1.0, 1.0, 0.5, 0.5],
            brakeDiscTempC: [760, 760, 300, 300],
            aeroDownforceN: 8000,
          }),
          0.016,
          config,
          anchors,
        );
        t += 0.016;
      }
      return t - 0.016;
    };

    // Build up active sparks, tire marks, and smoke puffs
    const tEnd1 = seedActiveFx(0.10, 14);
    const activeBefore = fx.getStats();
    expect(activeBefore.activeSparks).toBeGreaterThan(0);
    expect(activeBefore.activeTireMarks).toBeGreaterThan(0);
    expect(activeBefore.activeSmokePuffs).toBeGreaterThan(0);
    expect(activeBefore.activeStreamlines).toBe(12);

    // 1. Backward replay seek (simTime < lastSimTime - 1e-6) with monotonically increasing frameSeq
    fx.update(
      makeFrameBuffers({
        frameSeq: seq++,
        simTime: tEnd1 - 0.05,
        bodyPos: [0, 0, 0],
        velRoad: [70, 0, 0],
        bumpF: [6000, 5000, 4000, 0],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        aeroDownforceN: 8000,
      }),
      0.016,
      config,
      anchors,
    );
    const afterBackward = fx.getStats();
    expect(afterBackward.activeSparks).toBe(0);
    expect(afterBackward.activeTireMarks).toBe(0);
    expect(afterBackward.activeSmokePuffs).toBe(0);

    // 2. Rebuild FX, then reset to simTime === 0 with monotonic frameSeq
    seedActiveFx(0.50, 14);
    expect(fx.getStats().activeSparks).toBeGreaterThan(0);
    expect(fx.getStats().activeTireMarks).toBeGreaterThan(0);
    expect(fx.getStats().activeSmokePuffs).toBeGreaterThan(0);

    fx.update(
      makeFrameBuffers({
        frameSeq: seq++,
        simTime: 0,
        bodyPos: [0, 0, 0],
        velRoad: [0, 0, 0],
        bumpF: [0, 0, 0, 0],
        tireStatusCode: [TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        brakeDiscTempC: [20, 20, 20, 20],
        aeroDownforceN: 0,
      }),
      0.016,
      config,
      anchors,
    );
    const afterZeroReset = fx.getStats();
    expect(afterZeroReset.activeSparks).toBe(0);
    expect(afterZeroReset.activeTireMarks).toBe(0);
    expect(afterZeroReset.activeSmokePuffs).toBe(0);
    expect(afterZeroReset.activeStreamlines).toBe(0);

    // 3. Rebuild FX, then non-contiguous forward seek jump (> 0.25 s)
    const tEnd3 = seedActiveFx(1.00, 14);
    expect(fx.getStats().activeSparks).toBeGreaterThan(0);
    expect(fx.getStats().activeTireMarks).toBeGreaterThan(0);
    expect(fx.getStats().activeSmokePuffs).toBeGreaterThan(0);

    fx.update(
      makeFrameBuffers({
        frameSeq: seq++,
        simTime: tEnd3 + 0.50,
        bodyPos: [50, 0, 0],
        velRoad: [70, 0, 0],
        bumpF: [6000, 0, 0, 0],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        aeroDownforceN: 7000,
      }),
      0.016,
      config,
      anchors,
    );
    const afterJump = fx.getStats();
    expect(afterJump.activeSparks).toBe(0);
    expect(afterJump.activeTireMarks).toBe(0);
    expect(afterJump.activeSmokePuffs).toBe(0);

    fx.dispose();
  });

  it('freezes emission, aging, and fading 100% when paused or re-rendering same frame (simDt === 0) (R3-F13)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view);
    const anchors = makeDefaultAnchors();

    // Advance 12 active frames to populate sparks, tire marks, smoke, and streamlines
    let lastFrame!: FrameTelemetryInput;
    for (let step = 1; step <= 12; step += 1) {
      const x = step * 1.0;
      lastFrame = makeFrameBuffers({
        frameSeq: step,
        simTime: step * 0.016,
        bodyPos: [x, -0.01, 0],
        velRoad: [65, 0, 0],
        rideHeightMm: [10, 20],
        bumpF: [6500, 0, 4500, 0],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        tireUsage: [1.0, 1.0, 0.5, 0.5],
        aeroDownforceN: 7500,
      });
      fx.update(lastFrame, 0.016, config, anchors);
    }

    const beforeStats = fx.getStats();
    expect(beforeStats.activeSparks).toBeGreaterThan(0);
    expect(beforeStats.activeTireMarks).toBeGreaterThan(0);
    expect(beforeStats.activeSmokePuffs).toBeGreaterThan(0);

    const sparkMesh = fx.root.getObjectByName('fx-skid-sparks') as InstancedMesh;
    const smokeMesh = fx.root.getObjectByName('fx-tire-smoke') as InstancedMesh;
    const markMesh = fx.root.getObjectByName('fx-tire-marks') as Mesh;

    const sparkMatSnapshot = new Float32Array(sparkMesh.instanceMatrix.array);
    const smokeMatSnapshot = new Float32Array(smokeMesh.instanceMatrix.array);
    const markAlphaSnapshot = new Float32Array(
      (markMesh.geometry.getAttribute('aMarkAlpha') as { array: Float32Array }).array,
    );

    // Simulate 120 frames of camera orbiting while paused (wall-clock dtS = 0.016, same frameSeq & simTime)
    for (let k = 0; k < 120; k += 1) {
      fx.update(lastFrame, 0.016, config, anchors);
    }

    // Also simulate 60 frames with advancing frameSeq but constant simTime (paused replay stream)
    for (let k = 1; k <= 60; k += 1) {
      const pausedFrame = makeFrameBuffers({
        frameSeq: 12 + k,
        simTime: 12 * 0.016,
        bodyPos: [12, -0.01, 0],
        velRoad: [65, 0, 0],
        rideHeightMm: [10, 20],
        bumpF: [6500, 0, 4500, 0],
        tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
        tireUsage: [1.0, 1.0, 0.5, 0.5],
        aeroDownforceN: 7500,
      });
      fx.update(pausedFrame, 0.016, config, anchors);
    }

    const afterStats = fx.getStats();
    expect(afterStats.activeSparks).toBe(beforeStats.activeSparks);
    expect(afterStats.activeTireMarks).toBe(beforeStats.activeTireMarks);
    expect(afterStats.activeSmokePuffs).toBe(beforeStats.activeSmokePuffs);
    expect(Array.from(sparkMesh.instanceMatrix.array)).toEqual(Array.from(sparkMatSnapshot));
    expect(Array.from(smokeMesh.instanceMatrix.array)).toEqual(Array.from(smokeMatSnapshot));
    expect(Array.from((markMesh.geometry.getAttribute('aMarkAlpha') as { array: Float32Array }).array)).toEqual(
      Array.from(markAlphaSnapshot),
    );

    fx.dispose();
  });

  it('scales evolution rate strictly by simTime under 0.05x slow-motion and 2x fast-forward (R3-F13)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const anchors = makeDefaultAnchors();

    const runAtRate = (rate: number, frameCount: number) => {
      const fx = createFxController(config.view);
      const stepSimDt = (1 / 60) * rate;
      for (let step = 0; step < frameCount; step += 1) {
        const simTime = step * stepSimDt;
        const x = simTime * 60;
        fx.update(
          makeFrameBuffers({
            frameSeq: step + 1,
            simTime,
            bodyPos: [x, -0.01, 0],
            velRoad: [60, 0, 0],
            rideHeightMm: [10, 20],
            bumpF: [5500, 0, 0, 0],
            tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
            tireUsage: [1.0, 0, 0, 0],
            aeroDownforceN: 7000,
          }),
          // Intentionally pass misleading constant wall-clock dtS = 1/60 to verify wall-clock is ignored
          1 / 60,
          config,
          anchors,
        );
      }
      const stats = fx.getStats();
      fx.dispose();
      return stats;
    };

    // Over 10 wall-clock frames:
    // 0.05x advances 0.0075 s simTime -> emits far fewer smoke/sparks than 2x (0.30 s simTime).
    const slowStats = runAtRate(0.05, 10);
    const fastStats = runAtRate(2.0, 10);
    expect(slowStats.activeSmokePuffs).toBeLessThan(2);
    expect(fastStats.activeSmokePuffs).toBeGreaterThan(10);
    expect(slowStats.activeSparks).toBeLessThan(fastStats.activeSparks);

    // Matching total simulated time (0.20 s) at 0.05x (241 frames) vs 2x (7 frames) yields comparable smoke evolution
    const rootSlow = new Group();
    const rootFast = new Group();
    const streamSlow = new AeroStreamlinesFx(rootSlow, true);
    const streamFast = new AeroStreamlinesFx(rootFast, true);
    const totalSimS = 0.10;
    const dtSlow = (1 / 60) * 0.05;
    const dtFast = (1 / 60) * 2.0;
    const nSlow = Math.round(totalSimS / dtSlow);
    const nFast = Math.round(totalSimS / dtFast);
    const common = {
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      bodyPos: [0, 0, 0] as const,
      bodyQuatWxyz: [1, 0, 0, 0] as const,
      velRoad: [50, 0, 0] as const,
      aeroDownforceN: 6000,
      aeroDragN: 1500,
      aeroCopRoad: [0, 0.3, 0] as const,
      aeroFlapRad: [-0.25, -0.22] as const,
    };
    for (let i = 0; i < nSlow; i += 1) {
      streamSlow.update({ ...common, simTime: (i + 1) * dtSlow, dtS: dtSlow });
    }
    for (let i = 0; i < nFast; i += 1) {
      streamFast.update({ ...common, simTime: (i + 1) * dtFast, dtS: dtFast });
    }
    expect(streamSlow.getPhase()).toBeCloseTo(streamFast.getPhase(), 2);
    streamSlow.dispose();
    streamFast.dispose();
  });

  it('integrates aeroStreamlines phase monotonically without reversal under heavy braking deceleration (R3-F27)', () => {
    const root = new Group();
    const streamlines = new AeroStreamlinesFx(root, true);

    let prevPhase = 0;
    let unwrapped = 0;
    const dtS = 0.02;
    // Heavy deceleration from 85 m/s down to 15 m/s
    for (let step = 1; step <= 35; step += 1) {
      const speed = 85 - step * 2.0;
      streamlines.update({
        simTime: step * dtS,
        dtS,
        wheelbase: 3.4,
        trackFront: 1.6,
        trackRear: 1.51,
        bodyPos: [step * 1.0, 0, 0],
        bodyQuatWxyz: [1, 0, 0, 0],
        velRoad: [speed, 0, 0],
        aeroDownforceN: Math.max(500, speed * speed * 1.5),
        aeroDragN: Math.max(150, speed * speed * 0.4),
        aeroCopRoad: [step * 1.0 - 0.1, 0.3, 0],
        aeroFlapRad: [-0.30, -0.25],
      });

      const phase = streamlines.getPhase();
      expect(phase).toBeGreaterThanOrEqual(0);
      expect(phase).toBeLessThan(1);

      let delta = phase - prevPhase;
      if (delta < 0) delta += 1; // forward wrap across 1.0 -> 0.0
      const expectedDelta = dtS * (1.8 + speed * 0.065);
      expect(delta).toBeCloseTo(expectedDelta, 6);
      expect(delta).toBeGreaterThan(0);
      unwrapped += delta;
      prevPhase = phase;
    }

    expect(unwrapped).toBeGreaterThan(3.0);

    // Paused (dtS === 0) freezes streamline phase exactly
    const frozenPhase = streamlines.getPhase();
    streamlines.update({
      simTime: 0.70,
      dtS: 0,
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      bodyPos: [35, 0, 0],
      bodyQuatWxyz: [1, 0, 0, 0],
      velRoad: [15, 0, 0],
      aeroDownforceN: 600,
      aeroDragN: 180,
      aeroCopRoad: [34.9, 0.3, 0],
      aeroFlapRad: [-0.30, -0.25],
    });
    expect(streamlines.getPhase()).toBe(frozenPhase);

    streamlines.dispose();
  });

  it('aligns smoke & spark trajectories along vehicle-local reverse motion at 90° and 180° yaw (R3-F27)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const anchors = makeDefaultAnchors();
    const yAxis = new Vector3(0, 1, 0);
    const q = new Quaternion();
    const fwd = new Vector3();
    const right = new Vector3();
    const mat = new Matrix4();
    const pos = new Vector3();
    const rot = new Quaternion();
    const scl = new Vector3();
    const dir = new Vector3();

    for (const yawDeg of [90, 180]) {
      const yawRad = (yawDeg * Math.PI) / 180;
      q.setFromAxisAngle(yAxis, yawRad);
      const bodyQuat: [number, number, number, number] = [q.w, q.x, q.y, q.z];
      fwd.set(1, 0, 0).applyQuaternion(q);
      right.set(0, 0, 1).applyQuaternion(q);

      const fx = createFxController(config.view);
      const speed = 55;
      const velRoad: [number, number, number] = [fwd.x * speed, 0, fwd.z * speed];

      // Step 0 anchors simTime; step 1 emits sparks & smoke; step 2 advances them along their velocity
      for (let step = 0; step < 4; step += 1) {
        const bx = fwd.x * step * 0.9;
        const bz = fwd.z * step * 0.9;
        const flContact: [number, number, number] = [
          bx + fwd.x * 1.7 - right.x * 0.8,
          0,
          bz + fwd.z * 1.7 - right.z * 0.8,
        ];
        const frContact: [number, number, number] = [
          bx + fwd.x * 1.7 + right.x * 0.8,
          0,
          bz + fwd.z * 1.7 + right.z * 0.8,
        ];
        const rlContact: [number, number, number] = [
          bx - fwd.x * 1.7 - right.x * 0.755,
          0,
          bz - fwd.z * 1.7 - right.z * 0.755,
        ];
        const rrContact: [number, number, number] = [
          bx - fwd.x * 1.7 + right.x * 0.755,
          0,
          bz - fwd.z * 1.7 + right.z * 0.755,
        ];

        fx.update(
          makeFrameBuffers({
            frameSeq: step + 1,
            simTime: step * 0.016,
            bodyPos: [bx, 0, bz],
            bodyQuat,
            velRoad,
            rideHeightMm: [10, 20],
            contactRoad: [flContact, frContact, rlContact, rrContact],
            bumpF: [6500, 0, 0, 0],
            tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP, TIRE_STATUS_GRIP],
            tireUsage: [1.0, 0, 0, 0],
          }),
          0.016,
          config,
          anchors,
        );
      }

      const sparkMesh = fx.root.getObjectByName('fx-skid-sparks') as InstancedMesh;
      const smokeMesh = fx.root.getObjectByName('fx-tire-smoke') as InstancedMesh;
      expect(sparkMesh.count).toBeGreaterThan(0);
      expect(smokeMesh.count).toBeGreaterThan(0);

      // Every spark streak +X axis (its velocity direction) must point strongly along -fwd
      for (let i = 0; i < sparkMesh.count; i += 1) {
        sparkMesh.getMatrixAt(i, mat);
        mat.decompose(pos, rot, scl);
        dir.set(1, 0, 0).applyQuaternion(rot);
        const backAlignment = -(dir.x * fwd.x + dir.z * fwd.z);
        expect(backAlignment).toBeGreaterThan(0.7);
      }

      // FL smoke puffs must lie behind (dot with -fwd > 0) and outboard (dot with -right > 0) of FL contact patch
      const bxLast = fwd.x * 3 * 0.9;
      const bzLast = fwd.z * 3 * 0.9;
      const flLastX = bxLast + fwd.x * 1.7 - right.x * 0.8;
      const flLastZ = bzLast + fwd.z * 1.7 - right.z * 0.8;
      let meanBack = 0;
      let meanOutboard = 0;
      for (let i = 0; i < smokeMesh.count; i += 1) {
        smokeMesh.getMatrixAt(i, mat);
        mat.decompose(pos, rot, scl);
        const relX = pos.x - flLastX;
        const relZ = pos.z - flLastZ;
        meanBack += -(relX * fwd.x + relZ * fwd.z);
        meanOutboard += -(relX * right.x + relZ * right.z);
      }
      meanBack /= smokeMesh.count;
      meanOutboard /= smokeMesh.count;
      expect(meanBack).toBeGreaterThan(0.35);
      expect(meanOutboard).toBeGreaterThan(0.10);

      fx.dispose();
    }
  });

  it('maps 4-corner bumpStopForce asymmetrically to FL/FR floor & RL/RR diffuser skid blocks, stretches streaks 8:1~18:1, and tightens instancedMesh.count (R3-F18, R3-F27)', () => {
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const anchors = makeDefaultAnchors();
    const mat = new Matrix4();
    const pos = new Vector3();
    const rot = new Quaternion();
    const scl = new Vector3();

    const sampleSideSparks = (bumpF: [number, number, number, number]) => {
      const fx = createFxController(config.view);
      for (let step = 0; step < 3; step += 1) {
        fx.update(
          makeFrameBuffers({
            frameSeq: step + 1,
            simTime: step * 0.016,
            bodyPos: [0, 0, 0],
            velRoad: [75, 0, 0],
            rideHeightMm: [10, 18],
            bumpF,
          }),
          0.016,
          config,
          anchors,
        );
      }
      const sparkMesh = fx.root.getObjectByName('fx-skid-sparks') as InstancedMesh;
      const active = fx.getStats().activeSparks;
      expect(active).toBeGreaterThan(0);
      expect(sparkMesh.count).toBe(active);
      expect(sparkMesh.visible).toBe(true);

      const zs: number[] = [];
      const xs: number[] = [];
      for (let i = 0; i < active; i += 1) {
        sparkMesh.getMatrixAt(i, mat);
        mat.decompose(pos, rot, scl);
        xs.push(pos.x);
        zs.push(pos.z);

        // Verify high-speed needle streak aspect ratio strictly within [8:1, 18:1]
        const worldWidth = SPARK_BASE_THICKNESS_M * scl.y;
        const aspect = scl.x / worldWidth;
        expect(aspect).toBeGreaterThanOrEqual(SPARK_MIN_ASPECT_RATIO - 1e-4);
        expect(aspect).toBeLessThanOrEqual(SPARK_MAX_ASPECT_RATIO + 1e-4);
      }

      // Verify bright golden-white HDR core > 2.5 on fresh sparks
      const colorAttr = sparkMesh.geometry.getAttribute('aSparkColor') as { array: Float32Array };
      let maxRed = 0;
      for (let i = 0; i < active; i += 1) {
        const r = colorAttr.array[i * 3]!;
        if (r > maxRed) maxRed = r;
      }
      expect(maxRed).toBeGreaterThan(2.5);

      fx.dispose();
      return {
        meanX: xs.reduce((a, b) => a + b, 0) / xs.length,
        meanZ: zs.reduce((a, b) => a + b, 0) / zs.length,
        maxX: Math.max(...xs),
      };
    };

    // Single-side left kerb strike (FL + RL): strictly left-side (-Z)
    const leftSide = sampleSideSparks([6400, 0, 4800, 0]);
    expect(leftSide.meanZ).toBeLessThan(-0.20);

    // Single-side right kerb strike (FR + RR): strictly right-side (+Z)
    const rightSide = sampleSideSparks([0, 6400, 0, 4800]);
    expect(rightSide.meanZ).toBeGreaterThan(0.20);

    // Front-only vs rear-only longitudinal separation (front floor leading edge vs rear diffuser)
    const frontLeft = sampleSideSparks([6400, 0, 0, 0]);
    const rearLeft = sampleSideSparks([0, 0, 6400, 0]);
    expect(frontLeft.meanX).toBeGreaterThan(rearLeft.meanX + 1.0);

    // Symmetric front-axle bottoming activates center-front keel block (near skidBlocks[0].x = 1.14)
    const symmetricFront = sampleSideSparks([5000, 5000, 0, 0]);
    expect(Math.abs(symmetricFront.meanZ)).toBeLessThan(0.25);
    expect(symmetricFront.maxX).toBeGreaterThan(frontLeft.maxX + 0.35);

    // Tightened count === 0 & visible === false when empty for both sparks and smoke meshes
    const emptyFx = createFxController(config.view);
    const emptySparks = emptyFx.root.getObjectByName('fx-skid-sparks') as InstancedMesh;
    const emptySmoke = emptyFx.root.getObjectByName('fx-tire-smoke') as InstancedMesh;
    expect(emptySparks.count).toBe(0);
    expect(emptySparks.visible).toBe(false);
    expect(emptySmoke.count).toBe(0);
    expect(emptySmoke.visible).toBe(false);
    emptyFx.dispose();
  });

  it('produces >1.0 HDR luminance at 559°C brake glow and isolates MRT normals on all transparent FX materials (R3-F16)', () => {
    // 559 °C heavy braking rotor must exceed raised bloomThreshold (1.35 / 1.40 / 1.48)
    const s559 = computeBrakeGlowSample(559);
    const luma559 = 0.2126 * s559.emissive[0] + 0.7152 * s559.emissive[1] + 0.0722 * s559.emissive[2];
    expect(s559.intensity).toBeCloseTo((559 - 350) / 850, 6);
    expect(s559.emissive[0]).toBeGreaterThanOrEqual(8.0);
    expect(s559.emissive[0]).toBeLessThanOrEqual(10.5);
    expect(luma559).toBeGreaterThan(1.8);
    expect(luma559).toBeGreaterThan(QUALITY_PRESETS.ultra.bloomThreshold);
    expect(luma559).toBeGreaterThan(QUALITY_PRESETS.balanced.bloomThreshold);
    expect(luma559).toBeGreaterThan(QUALITY_PRESETS.performance.bloomThreshold);

    // All 4 transparent FX materials must have MRT normal isolation configured at creation time
    const config = makeDefaultConfig({ venue: 'provingGround' });
    const fx = createFxController(config.view);
    for (const meshName of ['fx-tire-marks', 'fx-tire-smoke', 'fx-skid-sparks', 'fx-aero-streamlines']) {
      const obj = fx.root.getObjectByName(meshName) as {
        material?: {
          userData?: Record<string, unknown>;
          mrtNode?: unknown;
        };
      } | undefined;
      expect(obj, `${meshName} should exist on fx.root`).toBeDefined();
      expect(obj!.material?.userData?.fs01IsolateMrtNormal).toBe(true);
      expect(obj!.material?.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
    }
    fx.dispose();
  });
});
