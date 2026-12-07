import { Group } from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  FRAME_EXTENSION_OFFSETS,
  type FrameView,
  type RigConfigV3,
  type TrackGeometrySnapshot,
  type Venue,
} from '@fs01/protocol';
import type {
  BrakeGlowHook,
  CarFxAnchors,
  FrameTelemetryInput,
  FxControllerHandle,
  FxStats,
  FxToggleView,
  FxUpdateOptions,
  LifecycleTrackerLike,
} from '../types';
import { BrakeGlowFx } from './brakeGlow';
import { SkidSparksFx, type SkidSparksUpdateInput } from './skidSparks';
import { TireMarksFx, type TireMarksUpdateInput } from './tireMarks';
import { AeroStreamlinesFx, type AeroStreamlinesUpdateInput } from './aeroStreamlines';

export * from './brakeGlow';
export * from './skidSparks';
export * from './tireMarks';
export * from './aeroStreamlines';

/** Maximum contiguous simulation time step before treating the jump as a seek/discontinuity. */
export const FX_MAX_CONTIGUOUS_STEP_S = 0.25;

export interface FxControllerOptions {
  tracker?: LifecycleTrackerLike | null | undefined;
  onBrakeGlowHookChange?: ((hook: BrakeGlowHook | null) => void) | undefined;
}

interface TelemetryScratch {
  frameSeq: number;
  simTime: number;
  bodyPos: [number, number, number];
  bodyQuatWxyz: [number, number, number, number];
  wheelQuatWxyz: [
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
    [number, number, number, number],
  ];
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
    wheelQuatWxyz: [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ],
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

  const wq = CORE_FRAME_OFFSETS.wheel_quat;
  for (let i = 0; i < 4; i += 1) {
    const qOff = wq + i * 4;
    const dstQ = out.wheelQuatWxyz[i]!;
    dstQ[0] = core[qOff] ?? 0;
    dstQ[1] = core[qOff + 1] ?? 0;
    dstQ[2] = core[qOff + 2] ?? 0;
    dstQ[3] = core[qOff + 3] ?? 0;
  }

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

function isRigConfigSource(
  source: TrackGeometrySnapshot | RigConfigV3 | null | undefined,
): source is RigConfigV3 {
  return Boolean(
    source
      && typeof source === 'object'
      && 'view' in source
      && 'condition' in source
      && source.view !== undefined
      && source.condition !== undefined,
  );
}

/**
 * Unified R3-4 / v0.10.0 M2 FX controller.
 *
 * Strictly read-only consumer of `FrameView`/`FrameTelemetryInput`, locked `TrackGeometrySnapshot`,
 * and pure visual FX toggles (`showBrakeGlow`, `showSparks`, `showTireMarks`, `showAeroFlow`).
 * Lazily allocates GPU resources only when enabled and disposes them immediately on toggle-off or
 * `dispose()` with zero physics or replay side effects.
 *
 * Seek-safe playback semantics:
 * - `brakeGlow` is strictly instantaneously driven by current frame `brake_disc_temp_c` and is
 *   NEVER disturbed or cleared by seeks/jumps.
 * - `aeroStreamlines` evaluates phase analytically/deterministically from `simTime` (plus optional
 *   steady-trim high-speed preview) and NEVER vanishes or flickers on `±10ms` steps, reverse scrub,
 *   or pause freeze.
 * - Transient history particles (`skidSparks`, `tireMarks` smoke) emit & evolve ONLY during
 *   continuous forward playback (`simAdvanceS > 0`) and cleanly reset in-place (zero GPU buffer
 *   growth/leak) on backward seek, reset-to-zero, or non-contiguous jump.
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
  private readonly skidSparksInputScratch: SkidSparksUpdateInput;
  private readonly tireMarksInputScratch: TireMarksUpdateInput;
  private readonly aeroStreamlinesInputScratch: AeroStreamlinesUpdateInput;
  private lockedGeometry: TrackGeometrySnapshot | null = null;
  private lastSimTime: number | null = null;
  private lastFrameSeq: number | null = null;
  private disposed = false;

  constructor(
    initialView: FxToggleView,
    options: FxControllerOptions = {},
  ) {
    this.root = new Group();
    this.root.name = 'fx-root';
    this.onBrakeGlowHookChange = options.onBrakeGlowHookChange;

    const t = this.telemetry;
    this.skidSparksInputScratch = {
      frameSeq: 0,
      dtS: 0,
      seekDiscontinuity: false,
      wheelbase: 3.4,
      bodyPos: t.bodyPos,
      bodyQuatWxyz: t.bodyQuatWxyz,
      velRoad: t.velRoad,
      rideHeightMm: t.rideHeightMm,
      bumpF: t.bumpF,
      anchors: undefined,
    };
    this.tireMarksInputScratch = {
      frameSeq: 0,
      dtS: 0,
      seekDiscontinuity: false,
      venue: 'rig',
      tireWidthF: 0.28,
      tireWidthR: 0.375,
      bodyQuatWxyz: t.bodyQuatWxyz,
      wheelQuatWxyz: t.wheelQuatWxyz,
      velRoad: t.velRoad,
      wheelOmega: t.wheelOmega,
      contactRoad: t.contactRoad,
      tireUsage: t.tireUsage,
      tireStatusCode: t.tireStatusCode,
    };
    this.aeroStreamlinesInputScratch = {
      simTime: 0,
      dtS: 0,
      wallDtS: 0,
      steadyTrimFlowPreview: false,
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      bodyPos: t.bodyPos,
      bodyQuatWxyz: t.bodyQuatWxyz,
      velRoad: t.velRoad,
      aeroDownforceN: 0,
      aeroDragN: 0,
      aeroCopRoad: t.aeroCopRoad,
      aeroFlapRad: t.aeroFlapRad,
      anchors: undefined,
    };

    const tracker = options.tracker ?? null;
    this.brakeGlow = new BrakeGlowFx(Boolean(initialView.showBrakeGlow), tracker);
    this.skidSparks = new SkidSparksFx(this.root, Boolean(initialView.showSparks), tracker);
    this.tireMarks = new TireMarksFx(this.root, Boolean(initialView.showTireMarks), tracker);
    this.aeroStreamlines = new AeroStreamlinesFx(this.root, Boolean(initialView.showAeroFlow), tracker);
  }

  getBrakeGlowHook(): BrakeGlowHook | null {
    return this.brakeGlow.getHook();
  }

  setTrackGeometry(snapshot: TrackGeometrySnapshot): void {
    if (this.disposed) return;
    this.lockedGeometry = {
      spec: { ...snapshot.spec },
      setup: { ...snapshot.setup },
      slope: snapshot.slope,
      bank: snapshot.bank,
      venue: snapshot.venue,
    };
  }

  applyView(view: FxToggleView): void {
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

    if (this.getActivePassCount() === 0) {
      this.lastSimTime = null;
      this.lastFrameSeq = null;
    }
  }

  update(
    frame: FrameView | FrameTelemetryInput,
    dtS: number,
    geometryOrConfig?: TrackGeometrySnapshot | RigConfigV3 | null,
    anchors?: CarFxAnchors,
    options?: FxUpdateOptions,
  ): void {
    if (this.disposed) return;

    const isLegacyConfig = isRigConfigSource(geometryOrConfig);
    if (options?.view) {
      this.applyView(options.view);
    } else if (isLegacyConfig) {
      this.applyView(geometryOrConfig.view);
    }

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

    const simTime = Number.isFinite(t.simTime) ? t.simTime : 0;
    const frameSeq = Number.isFinite(t.frameSeq) ? t.frameSeq : 0;

    const hasExplicitAdvance =
      typeof options?.simAdvanceS === 'number' && Number.isFinite(options.simAdvanceS);
    const explicitAdvance = hasExplicitAdvance ? (options!.simAdvanceS as number) : null;

    // Seek/jump discontinuity detection for history-dependent transient particles only.
    const isDiscontinuity =
      Boolean(options?.seekDiscontinuity)
      || (explicitAdvance !== null
        && (explicitAdvance < -1e-6 || explicitAdvance > FX_MAX_CONTIGUOUS_STEP_S))
      || (this.lastSimTime !== null && (
        simTime < this.lastSimTime - 1e-6
        || (this.lastSimTime > 0 && simTime === 0)
        || (simTime - this.lastSimTime) > FX_MAX_CONTIGUOUS_STEP_S
      ));

    if (isDiscontinuity) {
      // Cleanly reset ONLY transient history particle pools (zero GPU allocation/leak).
      // NEVER disturb brakeGlow (instantaneous temperature) or aeroStreamlines (analytic phase).
      this.skidSparks.reset();
      this.tireMarks.reset();
      this.lastSimTime = null;
      this.lastFrameSeq = null;
    }

    // Strict physical simulation advance: zero wall-clock fallback; paused/seek => simDt === 0.
    let simDt = 0;
    if (!isDiscontinuity) {
      if (explicitAdvance !== null) {
        simDt = explicitAdvance > 0 ? explicitAdvance : 0;
      } else if (
        this.lastSimTime !== null
        && (this.lastFrameSeq === null || frameSeq !== this.lastFrameSeq || simTime > this.lastSimTime + 1e-9)
      ) {
        simDt = Math.max(0, simTime - this.lastSimTime);
      }
    }
    this.lastSimTime = simTime;
    this.lastFrameSeq = frameSeq;

    const activeSpec =
      geometryOrConfig && !isLegacyConfig
        ? geometryOrConfig.spec
        : (this.lockedGeometry?.spec ?? (isLegacyConfig ? geometryOrConfig.spec : null));
    const activeVenue: Venue =
      geometryOrConfig && !isLegacyConfig
        ? geometryOrConfig.venue
        : (this.lockedGeometry?.venue ?? (isLegacyConfig ? geometryOrConfig.condition.venue : 'rig'));
    const wheelbase = activeSpec?.wheelbase ?? 3.4;
    const trackFront = activeSpec?.trackFront ?? 1.6;
    const trackRear = activeSpec?.trackRear ?? 1.51;
    const tireWidthF = activeSpec?.tireWidthF ?? 0.28;
    const tireWidthR = activeSpec?.tireWidthR ?? 0.375;

    if (this.brakeGlow.isEnabled) {
      this.brakeGlow.updateFromTemps(t.brakeDiscTempC);
    }

    if (this.skidSparks.isEnabled) {
      const inp = this.skidSparksInputScratch;
      inp.frameSeq = frameSeq;
      inp.dtS = simDt;
      inp.seekDiscontinuity = isDiscontinuity;
      inp.wheelbase = wheelbase;
      inp.anchors = anchors;
      this.skidSparks.update(inp);
    }

    if (this.tireMarks.isEnabled) {
      const inp = this.tireMarksInputScratch;
      inp.frameSeq = frameSeq;
      inp.dtS = simDt;
      inp.seekDiscontinuity = isDiscontinuity;
      inp.venue = activeVenue;
      inp.tireWidthF = tireWidthF;
      inp.tireWidthR = tireWidthR;
      this.tireMarks.update(inp);
    }

    if (this.aeroStreamlines.isEnabled) {
      const inp = this.aeroStreamlinesInputScratch;
      inp.simTime = simTime;
      inp.dtS = simDt;
      inp.wallDtS = typeof options?.wallDtS === 'number' ? options.wallDtS : dtS;
      inp.steadyTrimFlowPreview = Boolean(options?.steadyTrimFlowPreview);
      inp.wheelbase = wheelbase;
      inp.trackFront = trackFront;
      inp.trackRear = trackRear;
      inp.aeroDownforceN = t.aeroDownforceN;
      inp.aeroDragN = t.aeroDragN;
      inp.anchors = anchors;
      this.aeroStreamlines.update(inp);
    }
  }

  reset(): void {
    this.lastSimTime = null;
    this.lastFrameSeq = null;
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
    this.lastSimTime = null;
    this.lastFrameSeq = null;
    this.brakeGlow.dispose();
    this.skidSparks.dispose();
    this.tireMarks.dispose();
    this.aeroStreamlines.dispose();
    this.onBrakeGlowHookChange?.(null);
  }
}

export function createFxController(
  initialView: FxToggleView,
  options: FxControllerOptions = {},
): FxController {
  return new FxController(initialView, options);
}
