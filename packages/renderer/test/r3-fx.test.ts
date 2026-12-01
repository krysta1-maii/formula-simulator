import { describe, expect, it } from 'vitest';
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
import {
  BRAKE_GLOW_MAX_KELVIN,
  BRAKE_GLOW_MIN_KELVIN,
  FxController,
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
});
