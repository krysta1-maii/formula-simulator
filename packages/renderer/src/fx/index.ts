import { Group } from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  FRAME_EXTENSION_OFFSETS,
  type FrameView,
  type RigConfigV3,
  type ViewV3,
} from '@fs01/protocol';
import type {
  BrakeGlowHook,
  CarFxAnchors,
  FrameTelemetryInput,
  FxControllerHandle,
  FxStats,
  LifecycleTrackerLike,
} from '../types';
import { BrakeGlowFx } from './brakeGlow';
import { SkidSparksFx } from './skidSparks';
import { TireMarksFx } from './tireMarks';
import { AeroStreamlinesFx } from './aeroStreamlines';

export * from './brakeGlow';
export * from './skidSparks';
export * from './tireMarks';
export * from './aeroStreamlines';

export interface FxControllerOptions {
  tracker?: LifecycleTrackerLike | null | undefined;
  onBrakeGlowHookChange?: ((hook: BrakeGlowHook | null) => void) | undefined;
}

interface TelemetryScratch {
  frameSeq: number;
  simTime: number;
  bodyPos: [number, number, number];
  bodyQuatWxyz: [number, number, number, number];
  velRoad: [number, number, number];
  rideHeightMm: [number, number];
  wheelOmega: [number, number, number, number];
  contactRoad: [
    [number, number, number],
    [number, number, number],
    [number, number, number],
    [number, number, number],
  ];
  bumpF: [number, number, number, number];
  tireUsage: [number, number, number, number];
  tireStatusCode: [number, number, number, number];
  brakeDiscTempC: [number, number, number, number];
  aeroDownforceN: number;
  aeroDragN: number;
  aeroCopRoad: [number, number, number];
  aeroFlapRad: [number, number];
}

function isFrameView(frame: FrameView | FrameTelemetryInput): frame is FrameView {
  return typeof (frame as FrameView).read === 'function';
}

function createTelemetryScratch(): TelemetryScratch {
  return {
    frameSeq: 0,
    simTime: 0,
    bodyPos: [0, 0, 0],
    bodyQuatWxyz: [1, 0, 0, 0],
    velRoad: [0, 0, 0],
    rideHeightMm: [30, 45],
    wheelOmega: [0, 0, 0, 0],
    contactRoad: [
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
      [0, 0, 0],
    ],
    bumpF: [0, 0, 0, 0],
    tireUsage: [0, 0, 0, 0],
    tireStatusCode: [0, 0, 0, 0],
    brakeDiscTempC: [20, 20, 20, 20],
    aeroDownforceN: 0,
    aeroDragN: 0,
    aeroCopRoad: [0, 0, 0],
    aeroFlapRad: [0, 0],
  };
}

function copyTelemetryFromBuffers(
  core: Float64Array,
  extension: Float64Array,
  out: TelemetryScratch,
): void {
  out.frameSeq = core[CORE_FRAME_OFFSETS.frame_seq] ?? 0;
  out.simTime = core[CORE_FRAME_OFFSETS.sim_time] ?? 0;

  const bp = CORE_FRAME_OFFSETS.body_pos;
  out.bodyPos[0] = core[bp] ?? 0;
  out.bodyPos[1] = core[bp + 1] ?? 0;
  out.bodyPos[2] = core[bp + 2] ?? 0;

  const bq = CORE_FRAME_OFFSETS.body_quat;
  out.bodyQuatWxyz[0] = core[bq] ?? 1;
  out.bodyQuatWxyz[1] = core[bq + 1] ?? 0;
  out.bodyQuatWxyz[2] = core[bq + 2] ?? 0;
  out.bodyQuatWxyz[3] = core[bq + 3] ?? 0;

  const vr = CORE_FRAME_OFFSETS.vel_road;
  out.velRoad[0] = core[vr] ?? 0;
  out.velRoad[1] = core[vr + 1] ?? 0;
  out.velRoad[2] = core[vr + 2] ?? 0;

  const rh = CORE_FRAME_OFFSETS.ride_height_mm;
  out.rideHeightMm[0] = core[rh] ?? 30;
  out.rideHeightMm[1] = core[rh + 1] ?? 45;

  const wo = CORE_FRAME_OFFSETS.wheel_omega;
  const cr = CORE_FRAME_OFFSETS.contact_road;
  const bf = CORE_FRAME_OFFSETS.bump_f;
  const tu = CORE_FRAME_OFFSETS.tire_usage;
  const ts = CORE_FRAME_OFFSETS.tire_status_code;
  const bt = CORE_FRAME_OFFSETS.brake_disc_temp_c;

  for (let i = 0; i < 4; i += 1) {
    out.wheelOmega[i] = core[wo + i] ?? 0;
    const cOff = cr + i * 3;
    const dst = out.contactRoad[i]!;
    dst[0] = core[cOff] ?? 0;
    dst[1] = core[cOff + 1] ?? 0;
    dst[2] = core[cOff + 2] ?? 0;
    out.bumpF[i] = core[bf + i] ?? 0;
    out.tireUsage[i] = core[tu + i] ?? 0;
    out.tireStatusCode[i] = core[ts + i] ?? 0;
    out.brakeDiscTempC[i] = core[bt + i] ?? 20;
  }

  out.aeroDownforceN = core[CORE_FRAME_OFFSETS.aero_downforce_n] ?? 0;
  out.aeroDragN = core[CORE_FRAME_OFFSETS.aero_drag_n] ?? 0;

  const cop = FRAME_EXTENSION_OFFSETS.aero_cop_road;
  out.aeroCopRoad[0] = extension[cop] ?? 0;
  out.aeroCopRoad[1] = extension[cop + 1] ?? 0;
  out.aeroCopRoad[2] = extension[cop + 2] ?? 0;

  const flap = FRAME_EXTENSION_OFFSETS.aero_flap_rad;
  out.aeroFlapRad[0] = extension[flap] ?? 0;
  out.aeroFlapRad[1] = extension[flap + 1] ?? 0;
}

/**
 * Unified R3-4 FX controller.
 *
 * Strictly read-only consumer of `FrameView` and `ViewV3` toggles (`showBrakeGlow`, `showSparks`,
 * `showTireMarks`, `showAeroFlow`). Lazily allocates GPU resources only when enabled and disposes
 * them immediately on toggle-off or `dispose()` with zero physics or replay side effects.
 */
export class FxController implements FxControllerHandle {
  readonly root: Group;

  private readonly brakeGlow: BrakeGlowFx;
  private readonly skidSparks: SkidSparksFx;
  private readonly tireMarks: TireMarksFx;
  private readonly aeroStreamlines: AeroStreamlinesFx;
  private readonly onBrakeGlowHookChange: ((hook: BrakeGlowHook | null) => void) | undefined;
  private readonly telemetry = createTelemetryScratch();
  private readonly glowIntensitiesScratch: [number, number, number, number] = [0, 0, 0, 0];
  private lastSimTime: number | null = null;
  private disposed = false;

  constructor(
    initialView: Pick<ViewV3, 'showBrakeGlow' | 'showSparks' | 'showTireMarks' | 'showAeroFlow'>,
    options: FxControllerOptions = {},
  ) {
    this.root = new Group();
    this.root.name = 'fx-root';
    this.onBrakeGlowHookChange = options.onBrakeGlowHookChange;

    const tracker = options.tracker ?? null;
    this.brakeGlow = new BrakeGlowFx(Boolean(initialView.showBrakeGlow), tracker);
    this.skidSparks = new SkidSparksFx(this.root, Boolean(initialView.showSparks), tracker);
    this.tireMarks = new TireMarksFx(this.root, Boolean(initialView.showTireMarks), tracker);
    this.aeroStreamlines = new AeroStreamlinesFx(this.root, Boolean(initialView.showAeroFlow), tracker);
  }

  getBrakeGlowHook(): BrakeGlowHook | null {
    return this.brakeGlow.getHook();
  }

  applyView(view: ViewV3): void {
    if (this.disposed) return;

    const prevBrakeGlow = this.brakeGlow.isEnabled;
    const nextBrakeGlow = Boolean(view.showBrakeGlow);
    if (prevBrakeGlow !== nextBrakeGlow) {
      this.brakeGlow.setEnabled(nextBrakeGlow);
      this.onBrakeGlowHookChange?.(this.brakeGlow.getHook());
    }

    this.skidSparks.setEnabled(Boolean(view.showSparks));
    this.tireMarks.setEnabled(Boolean(view.showTireMarks));
    this.aeroStreamlines.setEnabled(Boolean(view.showAeroFlow));
  }

  update(
    frame: FrameView | FrameTelemetryInput,
    dtS: number,
    config: RigConfigV3,
    anchors?: CarFxAnchors,
  ): void {
    if (this.disposed) return;

    this.applyView(config.view);

    // If all 4 FX passes are disabled, do not touch GPU resources or allocate.
    if (this.getActivePassCount() === 0) {
      return;
    }

    const t = this.telemetry;
    if (isFrameView(frame)) {
      if (frame.released) return;
      frame.read((core, extension) => {
        copyTelemetryFromBuffers(core, extension, t);
      });
    } else {
      copyTelemetryFromBuffers(frame.core, frame.extension, t);
    }

    let effectiveDtS = dtS;
    if (Number.isFinite(t.simTime) && t.simTime > 0) {
      if (this.lastSimTime !== null && t.simTime > this.lastSimTime) {
        effectiveDtS = Math.min(0.05, t.simTime - this.lastSimTime);
      }
      this.lastSimTime = t.simTime;
    } else if (t.simTime === 0) {
      this.lastSimTime = 0;
    }

    if (this.brakeGlow.isEnabled) {
      this.brakeGlow.updateFromTemps(t.brakeDiscTempC);
    }

    if (this.skidSparks.isEnabled) {
      this.skidSparks.update({
        frameSeq: t.frameSeq,
        dtS: effectiveDtS,
        wheelbase: config.spec.wheelbase,
        bodyPos: t.bodyPos,
        bodyQuatWxyz: t.bodyQuatWxyz,
        velRoad: t.velRoad,
        rideHeightMm: t.rideHeightMm,
        bumpF: t.bumpF,
        anchors,
      });
    }

    if (this.tireMarks.isEnabled) {
      this.tireMarks.update({
        frameSeq: t.frameSeq,
        dtS: effectiveDtS,
        venue: config.condition.venue,
        tireWidthF: config.spec.tireWidthF,
        tireWidthR: config.spec.tireWidthR,
        velRoad: t.velRoad,
        wheelOmega: t.wheelOmega,
        contactRoad: t.contactRoad,
        tireUsage: t.tireUsage,
        tireStatusCode: t.tireStatusCode,
      });
    }

    if (this.aeroStreamlines.isEnabled) {
      this.aeroStreamlines.update({
        simTime: t.simTime,
        wheelbase: config.spec.wheelbase,
        trackFront: config.spec.trackFront,
        trackRear: config.spec.trackRear,
        bodyPos: t.bodyPos,
        bodyQuatWxyz: t.bodyQuatWxyz,
        velRoad: t.velRoad,
        aeroDownforceN: t.aeroDownforceN,
        aeroDragN: t.aeroDragN,
        aeroCopRoad: t.aeroCopRoad,
        aeroFlapRad: t.aeroFlapRad,
        anchors,
      });
    }
  }

  reset(): void {
    this.lastSimTime = null;
    this.brakeGlow.reset();
    this.skidSparks.reset();
    this.tireMarks.reset();
    this.aeroStreamlines.reset();
  }

  getActivePassCount(): number {
    return (
      this.brakeGlow.getActivePassCount()
      + this.skidSparks.getActivePassCount()
      + this.tireMarks.getActivePassCount()
      + this.aeroStreamlines.getActivePassCount()
    );
  }

  getActiveDrawCalls(): number {
    return (
      this.brakeGlow.getActiveDrawCalls()
      + this.skidSparks.getActiveDrawCalls()
      + this.tireMarks.getActiveDrawCalls()
      + this.aeroStreamlines.getActiveDrawCalls()
    );
  }

  getStats(): FxStats {
    this.brakeGlow.readIntensities(this.glowIntensitiesScratch);
    return {
      activePassCount: this.getActivePassCount(),
      activeDrawCalls: this.getActiveDrawCalls(),
      brakeGlowIntensities: [
        this.glowIntensitiesScratch[0],
        this.glowIntensitiesScratch[1],
        this.glowIntensitiesScratch[2],
        this.glowIntensitiesScratch[3],
      ],
      activeSparks: this.skidSparks.getActiveSparks(),
      activeTireMarks: this.tireMarks.getActiveTireMarks(),
      activeSmokePuffs: this.tireMarks.getActiveSmokePuffs(),
      activeStreamlines: this.aeroStreamlines.getActiveStreamlines(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.brakeGlow.dispose();
    this.skidSparks.dispose();
    this.tireMarks.dispose();
    this.aeroStreamlines.dispose();
    this.onBrakeGlowHookChange?.(null);
  }
}

export function createFxController(
  initialView: Pick<ViewV3, 'showBrakeGlow' | 'showSparks' | 'showTireMarks' | 'showAeroFlow'>,
  options: FxControllerOptions = {},
): FxController {
  return new FxController(initialView, options);
}
