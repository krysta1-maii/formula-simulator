import { batch, createSignal, type Accessor } from 'solid-js';
import {
  CORE_FRAME_BYTE_LENGTH,
  CORE_FRAME_OFFSETS,
  FRAME_EXTENSION_BYTE_LENGTH,
  FRAME_EXTENSION_OFFSETS,
  type PhysicsWorkerClient,
} from '@fs01/protocol';
import type { ProjectedScreenPoint, RendererEngine } from '@fs01/renderer';

export type CornerIndex = 0 | 1 | 2 | 3;
export type CornerTuple<T> = readonly [T, T, T, T];

export interface Label3DSignal {
  readonly id: 'cg' | 'cop' | 'FL' | 'FR' | 'RL' | 'RR';
  readonly title: string;
  readonly x: Accessor<number>;
  readonly y: Accessor<number>;
  readonly visible: Accessor<boolean>;
}

export interface WorkbenchTelemetrySignals {
  readonly simTime: Accessor<number>;
  readonly frameSeq: Accessor<number>;
  readonly fps: Accessor<number>;
  readonly solverFlags: Accessor<number>;
  readonly speedKph: Accessor<number>;
  readonly accelLongG: Accessor<number>;
  readonly accelLatG: Accessor<number>;
  readonly yawRateDeg: Accessor<number>;
  readonly heaveMm: Accessor<number>;
  readonly pitchDeg: Accessor<number>;
  readonly rollDeg: Accessor<number>;
  readonly rideHeightFrontMm: Accessor<number>;
  readonly rideHeightRearMm: Accessor<number>;
  readonly downforceN: Accessor<number>;
  readonly dragN: Accessor<number>;
  readonly arbTwistFrontDeg: Accessor<number>;
  readonly arbTwistRearDeg: Accessor<number>;
  readonly arbTorqueFrontNm: Accessor<number>;
  readonly arbTorqueRearNm: Accessor<number>;
  readonly normalLoad: CornerTuple<Accessor<number>>;
  readonly springForce: CornerTuple<Accessor<number>>;
  readonly damperForce: CornerTuple<Accessor<number>>;
  readonly arbForce: CornerTuple<Accessor<number>>;
  readonly bumpForce: CornerTuple<Accessor<number>>;
  readonly remGapMm: CornerTuple<Accessor<number>>;
  readonly torsionTwistDeg: CornerTuple<Accessor<number>>;
  readonly torsionTorqueNm: CornerTuple<Accessor<number>>;
  readonly damperLenM: CornerTuple<Accessor<number>>;
  readonly motionRatio: CornerTuple<Accessor<number>>;
  readonly wheelSpeedKph: CornerTuple<Accessor<number>>;
  readonly tireFx: CornerTuple<Accessor<number>>;
  readonly tireFy: CornerTuple<Accessor<number>>;
  readonly tireFmax: CornerTuple<Accessor<number>>;
  readonly tireUsage: CornerTuple<Accessor<number>>;
  readonly tireStatusCode: CornerTuple<Accessor<number>>;
  readonly brakeDiscTempC: CornerTuple<Accessor<number>>;
  readonly roadUMm: CornerTuple<Accessor<number>>;
  readonly solverState: Accessor<'ok' | 'degraded' | 'failed'>;
  readonly isBottomed: Accessor<boolean>;
  readonly isLifted: Accessor<boolean>;
  readonly isLocked: Accessor<boolean>;
  readonly contactBranch: Accessor<'HOLD' | 'SLIP' | 'TIRE'>;
  readonly isFinite: Accessor<boolean>;
  readonly isReplayFrame: Accessor<boolean>;
}

export interface LatestFrameBuffersSnapshot {
  readonly frameSeq: number;
  readonly simTime: number;
  readonly core: number[];
  readonly extension: number[];
}

export interface TelemetryTimingSummary {
  readonly count: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface TelemetryStoreOptions {
  readonly initialRideHeightFrontMm: number;
  readonly initialRideHeightRearMm: number;
  readonly getWheelRadius: () => number;
}

const RAD_TO_DEG = 180 / Math.PI;
const MPS_TO_KPH = 3.6;
const MAX_TELEMETRY_TIMING_SAMPLES = 600;
const MAX_USER_TIMING_MEASURES = 400;

export function createCornerSignals(
  initial = 0,
): [CornerTuple<Accessor<number>>, CornerTuple<(v: number) => void>] {
  const s0 = createSignal(initial);
  const s1 = createSignal(initial);
  const s2 = createSignal(initial);
  const s3 = createSignal(initial);
  return [
    [s0[0], s1[0], s2[0], s3[0]],
    [s0[1], s1[1], s2[1], s3[1]],
  ];
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(sorted.length * p) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

export function createTelemetryStore(options: TelemetryStoreOptions) {
  // Hot 60 Hz zero-allocation flat telemetry signals (v5.4 §13: never wrap in Proxy).
  const [simTime, setSimTime] = createSignal(0);
  const [frameSeq, setFrameSeq] = createSignal(0);
  const [fps, setFps] = createSignal(60);
  const [solverFlags, setSolverFlags] = createSignal(64); // bit 6 finite=1
  const [speedKph, setSpeedKph] = createSignal(0);
  const [accelLongG, setAccelLongG] = createSignal(0);
  const [accelLatG, setAccelLatG] = createSignal(0);
  const [yawRateDeg, setYawRateDeg] = createSignal(0);
  const [heaveMm, setHeaveMm] = createSignal(0);
  const [pitchDeg, setPitchDeg] = createSignal(0);
  const [rollDeg, setRollDeg] = createSignal(0);
  const [rideHeightFrontMm, setRideHeightFrontMm] = createSignal(options.initialRideHeightFrontMm);
  const [rideHeightRearMm, setRideHeightRearMm] = createSignal(options.initialRideHeightRearMm);
  const [downforceN, setDownforceN] = createSignal(0);
  const [dragN, setDragN] = createSignal(0);
  const [arbTwistFrontDeg, setArbTwistFrontDeg] = createSignal(0);
  const [arbTwistRearDeg, setArbTwistRearDeg] = createSignal(0);
  const [arbTorqueFrontNm, setArbTorqueFrontNm] = createSignal(0);
  const [arbTorqueRearNm, setArbTorqueRearNm] = createSignal(0);

  const [normalLoad, setNormalLoad] = createCornerSignals(0);
  const [springForce, setSpringForce] = createCornerSignals(0);
  const [damperForce, setDamperForce] = createCornerSignals(0);
  const [arbForce, setArbForce] = createCornerSignals(0);
  const [bumpForce, setBumpForce] = createCornerSignals(0);
  const [remGapMm, setRemGapMm] = createCornerSignals(0);
  const [torsionTwistDeg, setTorsionTwistDeg] = createCornerSignals(0);
  const [torsionTorqueNm, setTorsionTorqueNm] = createCornerSignals(0);
  const [damperLenM, setDamperLenM] = createCornerSignals(0);
  const [motionRatio, setMotionRatio] = createCornerSignals(0);
  const [wheelSpeedKph, setWheelSpeedKph] = createCornerSignals(0);
  const [tireFx, setTireFx] = createCornerSignals(0);
  const [tireFy, setTireFy] = createCornerSignals(0);
  const [tireFmax, setTireFmax] = createCornerSignals(0);
  const [tireUsage, setTireUsage] = createCornerSignals(0);
  const [tireStatusCode, setTireStatusCode] = createCornerSignals(0);
  const [brakeDiscTempC, setBrakeDiscTempC] = createCornerSignals(20);
  const [roadUMm, setRoadUMm] = createCornerSignals(0);

  const [solverState, setSolverState] = createSignal<'ok' | 'degraded' | 'failed'>('ok');
  const [isBottomed, setIsBottomed] = createSignal(false);
  const [isLifted, setIsLifted] = createSignal(false);
  const [isLocked, setIsLocked] = createSignal(false);
  const [contactBranch, setContactBranch] = createSignal<'HOLD' | 'SLIP' | 'TIRE'>('HOLD');
  const [isFiniteFlag, setIsFiniteFlag] = createSignal(true);
  const [isReplayFrame, setIsReplayFrame] = createSignal(false);

  // Floating 3D label screen coordinate signals (zero backdrop-filter).
  const labelDefs: ReadonlyArray<{ id: Label3DSignal['id']; title: string }> = [
    { id: 'cg', title: 'CG' },
    { id: 'cop', title: 'Aero CoP' },
    { id: 'FL', title: 'FL' },
    { id: 'FR', title: 'FR' },
    { id: 'RL', title: 'RL' },
    { id: 'RR', title: 'RR' },
  ];
  const labelSetters: Array<{
    setX: (v: number) => void;
    setY: (v: number) => void;
    setVisible: (v: boolean) => void;
  }> = [];
  const labels3D: readonly Label3DSignal[] = labelDefs.map((def) => {
    const [x, setX] = createSignal(0);
    const [y, setY] = createSignal(0);
    const [visible, setVisible] = createSignal(false);
    labelSetters.push({ setX, setY, setVisible });
    return { id: def.id, title: def.title, x, y, visible };
  });

  // Preallocated scratch buffers for zero-alloc rAF pump.
  const latestCore = new Float64Array(CORE_FRAME_BYTE_LENGTH / 8);
  const latestExtension = new Float64Array(FRAME_EXTENSION_BYTE_LENGTH / 8);
  let hasFrame = false;
  let latestFrameSeq = 0;
  let latestSimTime = 0;
  let lastSyncedFrameSeq = -1;
  const projScratch: ProjectedScreenPoint = { x: 0, y: 0, z: 0, visible: false };
  const vec3Scratch: [number, number, number] = [0, 0, 0];
  let labelsWereVisible = false;

  // Telemetry timing ring for R4-G06 diagnostics (no DOM allocations).
  const telemetrySamplesMs: number[] = [];
  let telemetryMeasureCount = 0;

  function resetTelemetryTiming(): void {
    telemetrySamplesMs.length = 0;
    telemetryMeasureCount = 0;
    if (typeof performance !== 'undefined') {
      try {
        performance.clearMarks?.('fs01-ui-telemetry-start');
        performance.clearMarks?.('fs01-ui-telemetry-end');
        performance.clearMeasures?.('fs01-ui-telemetry');
      } catch {
        // Ignore clear errors in non-standard runtimes.
      }
    }
  }

  function getLatestFrameBuffers(): LatestFrameBuffersSnapshot | null {
    if (!hasFrame) return null;
    return {
      frameSeq: latestFrameSeq,
      simTime: latestSimTime,
      core: Array.from(latestCore),
      extension: Array.from(latestExtension),
    };
  }

  function getRenderFramePayload(): {
    frameSeq: number;
    simTime: number;
    core: Float64Array;
    extension: Float64Array;
  } | null {
    if (!hasFrame) return null;
    return {
      frameSeq: latestFrameSeq,
      simTime: latestSimTime,
      core: latestCore,
      extension: latestExtension,
    };
  }

  // Zero-allocation pure main-thread telemetry signal sync (R4-G06).
  function syncTelemetryFromBuffers(
    core: Float64Array,
    extension: Float64Array,
    seq: number,
    t: number,
  ): void {
    const hasPerf = typeof performance !== 'undefined' && typeof performance.now === 'function';
    const recordUserTiming =
      hasPerf
      && typeof performance.mark === 'function'
      && typeof performance.measure === 'function'
      && telemetryMeasureCount < MAX_USER_TIMING_MEASURES;
    const t0 = hasPerf ? performance.now() : 0;
    if (recordUserTiming) performance.mark('fs01-ui-telemetry-start');

    const flags = (core[CORE_FRAME_OFFSETS.solver_flags]! | 0) >>> 0;
    const solverCode = flags & 3;
    const branchCode = (flags >>> 7) & 3;
    const vx = core[CORE_FRAME_OFFSETS.vel_road]!;
    const vz = core[CORE_FRAME_OFFSETS.vel_road + 2]!;
    const spdKph = Math.hypot(vx, vz) * MPS_TO_KPH;
    const wheelR = options.getWheelRadius();

    let anyLocked = false;
    let anyLifted = (flags & 8) !== 0;

    batch(() => {
      setFrameSeq(seq);
      setSimTime(t);
      setSolverFlags(flags);
      setSpeedKph(spdKph);
      setAccelLongG(core[CORE_FRAME_OFFSETS.accel_g]!);
      setAccelLatG(core[CORE_FRAME_OFFSETS.accel_g + 1]!);
      setYawRateDeg(core[CORE_FRAME_OFFSETS.omega_body + 1]! * RAD_TO_DEG);
      setHeaveMm(core[CORE_FRAME_OFFSETS.body_pos + 1]! * 1000);
      setPitchDeg(extension[FRAME_EXTENSION_OFFSETS.euler_deg + 1]!);
      setRollDeg(extension[FRAME_EXTENSION_OFFSETS.euler_deg]!);
      setRideHeightFrontMm(core[CORE_FRAME_OFFSETS.ride_height_mm]!);
      setRideHeightRearMm(core[CORE_FRAME_OFFSETS.ride_height_mm + 1]!);
      setDownforceN(core[CORE_FRAME_OFFSETS.aero_downforce_n]!);
      setDragN(core[CORE_FRAME_OFFSETS.aero_drag_n]!);
      setArbTwistFrontDeg(core[CORE_FRAME_OFFSETS.arb_twist_deg]!);
      setArbTwistRearDeg(core[CORE_FRAME_OFFSETS.arb_twist_deg + 1]!);
      setArbTorqueFrontNm(core[CORE_FRAME_OFFSETS.arb_torque_nm]!);
      setArbTorqueRearNm(core[CORE_FRAME_OFFSETS.arb_torque_nm + 1]!);

      for (let c = 0; c < 4; c += 1) {
        const status = core[CORE_FRAME_OFFSETS.tire_status_code + c]!;
        if (status === 2) anyLocked = true;
        if (status === 1) anyLifted = true;
        setNormalLoad[c]!(core[CORE_FRAME_OFFSETS.normal_load + c]!);
        setSpringForce[c]!(core[CORE_FRAME_OFFSETS.spring_f + c]!);
        setDamperForce[c]!(core[CORE_FRAME_OFFSETS.damp_f + c]!);
        setArbForce[c]!(core[CORE_FRAME_OFFSETS.arb_f + c]!);
        setBumpForce[c]!(core[CORE_FRAME_OFFSETS.bump_f + c]!);
        setRemGapMm[c]!(core[CORE_FRAME_OFFSETS.rem_gap_mm + c]!);
        setTorsionTwistDeg[c]!(core[CORE_FRAME_OFFSETS.torsion_twist_deg + c]!);
        setTorsionTorqueNm[c]!(core[CORE_FRAME_OFFSETS.torsion_torque_nm + c]!);
        setDamperLenM[c]!(core[CORE_FRAME_OFFSETS.damper_len_m + c]!);
        setMotionRatio[c]!(core[CORE_FRAME_OFFSETS.motion_ratio + c]!);
        setWheelSpeedKph[c]!(Math.abs(core[CORE_FRAME_OFFSETS.wheel_omega + c]!) * wheelR * MPS_TO_KPH);
        setTireFx[c]!(core[CORE_FRAME_OFFSETS.tire_fx + c]!);
        setTireFy[c]!(core[CORE_FRAME_OFFSETS.tire_fy + c]!);
        setTireFmax[c]!(core[CORE_FRAME_OFFSETS.tire_fmax + c]!);
        setTireUsage[c]!(core[CORE_FRAME_OFFSETS.tire_usage + c]!);
        setTireStatusCode[c]!(status);
        setBrakeDiscTempC[c]!(core[CORE_FRAME_OFFSETS.brake_disc_temp_c + c]!);
        setRoadUMm[c]!(extension[FRAME_EXTENSION_OFFSETS.road_u_mm + c]!);
      }

      setSolverState(solverCode === 2 ? 'failed' : solverCode === 1 ? 'degraded' : 'ok');
      setIsBottomed((flags & 4) !== 0);
      setIsLifted(anyLifted);
      setIsLocked(anyLocked);
      setContactBranch(branchCode === 2 ? 'TIRE' : branchCode === 1 ? 'SLIP' : 'HOLD');
      setIsFiniteFlag((flags & 64) !== 0);
      setIsReplayFrame((flags & 512) !== 0);
    });

    if (hasPerf) {
      const dtMs = performance.now() - t0;
      if (recordUserTiming) {
        performance.mark('fs01-ui-telemetry-end');
        try {
          performance.measure('fs01-ui-telemetry', 'fs01-ui-telemetry-start', 'fs01-ui-telemetry-end');
          telemetryMeasureCount += 1;
        } catch {
          // Ignore if marks were cleared externally.
        } finally {
          performance.clearMarks?.('fs01-ui-telemetry-start');
          performance.clearMarks?.('fs01-ui-telemetry-end');
        }
      }
      if (telemetrySamplesMs.length >= MAX_TELEMETRY_TIMING_SAMPLES) {
        telemetrySamplesMs.shift();
      }
      telemetrySamplesMs.push(dtMs);
    }
  }

  function hideLabels3D(): void {
    if (!labelsWereVisible) return;
    labelsWereVisible = false;
    batch(() => {
      for (const setter of labelSetters) setter.setVisible(false);
    });
  }

  function updateLabels3D(
    renderer: RendererEngine | null,
    showLabels: boolean,
    hasViewport: boolean,
  ): void {
    if (!showLabels || !renderer || !hasViewport || !hasFrame) {
      hideLabels3D();
      return;
    }
    labelsWereVisible = true;
    const cgOff = FRAME_EXTENSION_OFFSETS.cg_world;
    const copOff = FRAME_EXTENSION_OFFSETS.aero_cop_road;
    const contactOff = CORE_FRAME_OFFSETS.contact_road;

    batch(() => {
      // Contract §5: cg_world[0..2] is road-frame CG position, matching aero_cop_road & contact_road.
      vec3Scratch[0] = latestExtension[cgOff]!;
      vec3Scratch[1] = latestExtension[cgOff + 1]!;
      vec3Scratch[2] = latestExtension[cgOff + 2]!;
      renderer.projectRoadToScreen(vec3Scratch, projScratch);
      labelSetters[0]!.setX(projScratch.x);
      labelSetters[0]!.setY(projScratch.y);
      labelSetters[0]!.setVisible(projScratch.visible);

      vec3Scratch[0] = latestExtension[copOff]!;
      vec3Scratch[1] = latestExtension[copOff + 1]! + 0.35;
      vec3Scratch[2] = latestExtension[copOff + 2]!;
      renderer.projectRoadToScreen(vec3Scratch, projScratch);
      labelSetters[1]!.setX(projScratch.x);
      labelSetters[1]!.setY(projScratch.y);
      labelSetters[1]!.setVisible(projScratch.visible);

      for (let c = 0; c < 4; c += 1) {
        const base = contactOff + c * 3;
        vec3Scratch[0] = latestCore[base]!;
        vec3Scratch[1] = latestCore[base + 1]! + 0.22;
        vec3Scratch[2] = latestCore[base + 2]!;
        renderer.projectRoadToScreen(vec3Scratch, projScratch);
        labelSetters[2 + c]!.setX(projScratch.x);
        labelSetters[2 + c]!.setY(projScratch.y);
        labelSetters[2 + c]!.setVisible(projScratch.visible);
      }
    });
  }

  function pullLatestFrame(client: PhysicsWorkerClient | null, forceSync = false): boolean {
    if (!client || !client.isReady) return false;
    const frame = client.readLatestFrame();
    if (frame) {
      try {
        frame.read((core, extension) => {
          latestCore.set(core);
          latestExtension.set(extension);
        });
        latestFrameSeq = frame.frameSeq;
        latestSimTime = frame.simTime;
        hasFrame = true;
      } finally {
        frame.release();
      }
    }
    if (hasFrame && (forceSync || latestFrameSeq !== lastSyncedFrameSeq)) {
      lastSyncedFrameSeq = latestFrameSeq;
      syncTelemetryFromBuffers(latestCore, latestExtension, latestFrameSeq, latestSimTime);
      return true;
    }
    return false;
  }

  function getTelemetryTimingSummary(): TelemetryTimingSummary {
    return {
      count: telemetrySamplesMs.length,
      medianMs: percentile(telemetrySamplesMs, 0.5),
      p95Ms: percentile(telemetrySamplesMs, 0.95),
      p99Ms: percentile(telemetrySamplesMs, 0.99),
      maxMs: telemetrySamplesMs.length > 0 ? Math.max(...telemetrySamplesMs) : 0,
    };
  }

  const telemetry: WorkbenchTelemetrySignals = {
    simTime, frameSeq, fps, solverFlags, speedKph, accelLongG, accelLatG, yawRateDeg,
    heaveMm, pitchDeg, rollDeg, rideHeightFrontMm, rideHeightRearMm, downforceN, dragN,
    arbTwistFrontDeg, arbTwistRearDeg, arbTorqueFrontNm, arbTorqueRearNm,
    normalLoad, springForce, damperForce, arbForce, bumpForce, remGapMm,
    torsionTwistDeg, torsionTorqueNm, damperLenM, motionRatio, wheelSpeedKph,
    tireFx, tireFy, tireFmax, tireUsage, tireStatusCode, brakeDiscTempC, roadUMm,
    solverState, isBottomed, isLifted, isLocked, contactBranch, isFinite: isFiniteFlag,
    isReplayFrame,
  };

  return {
    telemetry,
    labels3D,
    setFps,
    syncTelemetryFromBuffers,
    pullLatestFrame,
    resetTelemetryTiming,
    getLatestFrameBuffers,
    getRenderFramePayload,
    getTelemetryTimingSummary,
    updateLabels3D,
    hideLabels3D,
  };
}

export type TelemetryStore = ReturnType<typeof createTelemetryStore>;
