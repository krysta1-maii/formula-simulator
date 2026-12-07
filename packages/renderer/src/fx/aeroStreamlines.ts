import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  DynamicDrawUsage,
  Mesh,
  MeshBasicNodeMaterial,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import type { Group } from 'three/webgpu';
import { attribute, float, fract, sin, smoothstep, uniform, vec4 } from 'three/tsl';
import { isolateTransparentMrtNormal } from '../postprocessing';
import type { CarFxAnchors, LifecycleTrackerLike } from '../types';

export const STREAMLINE_COUNT = 12;
export const POINTS_PER_STREAMLINE = 16;
export const AERO_MIN_DOWNFORCE_N = 1e-3;
export const AERO_MIN_SPEED_MPS = 0.5;
/** Deterministic analytic phase frequency (cycles per simulated second). */
export const AERO_STREAMLINE_PHASE_FREQ_HZ = 4.5;

/**
 * Evaluates streamline ribbon phase in `[0, 1)` analytically and deterministically from `simTime`
 * (plus an optional `previewOffset` for steady-trim high-speed wind-tunnel preview).
 *
 * Guarantees:
 * - Identical phase for any given `simTime` regardless of forward/backward/random seek history;
 * - Strictly monotonic forward motion during forward playback (never reverses under heavy braking);
 * - Smooth, flicker-free evaluation across `±10ms` single steps, reverse scrubbing, and pause freeze.
 */
export function computeAnalyticStreamlinePhase(simTime: number, previewOffset = 0): number {
  const safeTime = Number.isFinite(simTime) ? simTime : 0;
  const safeOffset = Number.isFinite(previewOffset) ? previewOffset : 0;
  const raw = safeTime * AERO_STREAMLINE_PHASE_FREQ_HZ + safeOffset;
  const wrapped = ((raw % 1) + 1) % 1;
  return wrapped === 1 ? 0 : wrapped;
}

const REF_HALF_TRACK_F = 0.80;
const REF_HALF_TRACK_R = 0.755;

const FRONT_Z_STATIONS: readonly [number, number, number, number] = [-0.66, -0.32, 0.32, 0.66];
const REAR_Z_STATIONS: readonly [number, number, number, number] = [-0.42, -0.18, 0.18, 0.42];
const DIFF_Z_STATIONS: readonly [number, number, number, number] = [-0.34, -0.14, 0.14, 0.34];

export interface AeroStreamlinesUpdateInput {
  simTime: number;
  dtS: number;
  wallDtS?: number | undefined;
  steadyTrimFlowPreview?: boolean | undefined;
  wheelbase: number;
  trackFront: number;
  trackRear: number;
  bodyPos: readonly [number, number, number];
  bodyQuatWxyz: readonly [number, number, number, number];
  velRoad: readonly [number, number, number];
  aeroDownforceN: number;
  aeroDragN: number;
  aeroCopRoad: readonly [number, number, number];
  aeroFlapRad: readonly [number, number];
  anchors?: CarFxAnchors | undefined;
}

/**
 * R3-4 3D Aero Flow Streamlines (1 draw call when active, 0 when silent/disabled).
 *
 * Merges front wing (4), rear wing (4), and diffuser/CoP (4) airflow ribbons into a single
 * pre-allocated `BufferGeometry`. Strictly hidden (`visible = false`, `activeStreamlines = 0`)
 * when speed <= 0.5 m/s or `aero_downforce_n <= 1e-3`.
 */
export class AeroStreamlinesFx {
  private readonly parentGroup: Group;
  private readonly tracker: LifecycleTrackerLike | null;

  private enabled = false;
  private mesh: Mesh | null = null;
  private geometry: BufferGeometry | null = null;
  private material: MeshBasicNodeMaterial | null = null;
  private posAttr: BufferAttribute | null = null;
  private colorAttr: BufferAttribute | null = null;
  private positions: Float32Array | null = null;
  private colors: Float32Array | null = null;
  private phaseUniform: any = null;
  private opacityUniform: any = null;
  private phase = 0;
  private previewPhaseOffset = 0;
  private lastSimTime: number | null = null;
  private activeStreamlines = 0;

  // Scratch vectors/quaternions (0 per-frame allocations)
  private readonly bodyPosVec = new Vector3();
  private readonly bodyQuat = new Quaternion();
  private readonly invBodyQuat = new Quaternion();
  private readonly copLocal = new Vector3();
  private readonly ptScratch = new Vector3();

  constructor(parentGroup: Group, enabled: boolean, tracker: LifecycleTrackerLike | null = null) {
    this.parentGroup = parentGroup;
    this.tracker = tracker;
    if (enabled) {
      this.allocateGpuResources();
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  getActiveStreamlines(): number {
    return this.activeStreamlines;
  }

  getPhase(): number {
    return this.phase;
  }

  getActivePassCount(): number {
    return this.enabled && this.mesh !== null ? 1 : 0;
  }

  getActiveDrawCalls(): number {
    return this.enabled && this.mesh !== null && this.mesh.visible && this.activeStreamlines > 0 ? 1 : 0;
  }

  setEnabled(next: boolean): void {
    if (next === this.enabled) return;
    if (next) {
      this.allocateGpuResources();
    } else {
      this.dispose();
    }
  }

  update(input: AeroStreamlinesUpdateInput): void {
    if (!this.enabled || !this.mesh || !this.geometry || !this.posAttr || !this.colorAttr
        || !this.positions || !this.colors || !this.phaseUniform || !this.opacityUniform) {
      this.activeStreamlines = 0;
      return;
    }

    const speed = Math.hypot(input.velRoad[0], input.velRoad[2]);
    const downforceN = input.aeroDownforceN;
    if (!Number.isFinite(downforceN) || downforceN <= AERO_MIN_DOWNFORCE_N
        || !Number.isFinite(speed) || speed <= AERO_MIN_SPEED_MPS) {
      this.activeStreamlines = 0;
      this.mesh.visible = false;
      return;
    }

    this.bodyPosVec.set(input.bodyPos[0], input.bodyPos[1], input.bodyPos[2]);
    this.bodyQuat.set(
      input.bodyQuatWxyz[1],
      input.bodyQuatWxyz[2],
      input.bodyQuatWxyz[3],
      input.bodyQuatWxyz[0],
    );
    this.invBodyQuat.copy(this.bodyQuat).invert();

    // Transform road-frame aero CoP back to car body coordinates to modulate diffuser/wing balance.
    this.copLocal.set(
      input.aeroCopRoad[0] - this.bodyPosVec.x,
      input.aeroCopRoad[1] - this.bodyPosVec.y,
      input.aeroCopRoad[2] - this.bodyPosVec.z,
    ).applyQuaternion(this.invBodyQuat);

    const L = input.wheelbase;
    const xF = L * 0.5;
    const xR = -xF;
    const frontSpanScale = Math.min(1.06, Math.max(0.84, (input.trackFront * 0.5) / REF_HALF_TRACK_F));
    const rearSpanScale = Math.min(1.08, Math.max(0.82, (input.trackRear * 0.5 - 0.22) / (REF_HALF_TRACK_R - 0.22)));

    const frontWingY = input.anchors?.frontWingY ?? 0.14;
    const rearWingY = input.anchors?.rearWingY ?? 0.82;
    const diffuserX = input.anchors?.diffuserPos?.[0] ?? (xR - 0.10);
    const diffuserY = input.anchors?.diffuserPos?.[1] ?? 0.10;

    const dfRatio = Math.min(1.5, Math.max(0.05, downforceN / 10000));
    const dragRatio = Math.min(1.4, Math.max(0.05, (Number.isFinite(input.aeroDragN) ? input.aeroDragN : 0) / 3000));
    const speedRatio = Math.min(1.3, Math.max(0.1, speed / 80));
    const frontFlap = Number.isFinite(input.aeroFlapRad[0]) ? input.aeroFlapRad[0] : -0.26;
    const rearFlap = Number.isFinite(input.aeroFlapRad[1]) ? input.aeroFlapRad[1] : -0.22;
    const copFrontBalance = Math.min(0.65, Math.max(0.35, this.copLocal.x / Math.max(1, L) + 0.5));

    // Analytic, deterministic phase strictly driven by simTime so heavy braking never reverses
    // airflow, pause freezes bit-identically, and ±10ms / bidirectional seeks never flicker or vanish.
    // Optional wind-tunnel visual flow preview advances only when explicitly requested while paused
    // in SteadyTrim (simDt === 0 && steadyTrimFlowPreview === true).
    const simTime = Number.isFinite(input.simTime) ? input.simTime : 0;
    const simDt = Number.isFinite(input.dtS) && input.dtS > 0 ? input.dtS : 0;
    const wallDt =
      Number.isFinite(input.wallDtS) && (input.wallDtS as number) > 0
        ? Math.min(input.wallDtS as number, 0.25)
        : 0;
    if (Boolean(input.steadyTrimFlowPreview) && simDt === 0) {
      if (wallDt > 0) {
        const previewSpeedFactor = 1.8 + speed * 0.065;
        this.previewPhaseOffset = (this.previewPhaseOffset + wallDt * previewSpeedFactor) % 1;
      }
      this.phase = computeAnalyticStreamlinePhase(simTime, this.previewPhaseOffset);
      this.lastSimTime = simTime;
    } else {
      this.previewPhaseOffset = 0;
      const isSamePausedInstant =
        simDt === 0 && this.lastSimTime !== null && Math.abs(simTime - this.lastSimTime) <= 1e-12;
      if (!isSamePausedInstant) {
        this.phase = computeAnalyticStreamlinePhase(simTime, 0);
        this.lastSimTime = simTime;
      }
    }
    this.phaseUniform.value = this.phase;
    this.opacityUniform.value = Math.min(0.88, 0.34 + dfRatio * 0.45 + dragRatio * 0.12);

    // 1. Front wing streamlines (0..3)
    const fwUpwash = (0.14 + Math.max(0, -frontFlap) * 0.32) * (0.55 + 0.45 * dfRatio);
    const fwLen = 1.35 + 0.35 * speedRatio;
    const fwIntensity = 0.72 + 0.48 * copFrontBalance;
    for (let s = 0; s < 4; s += 1) {
      this.writeFrontWingRibbon(
        s,
        0.016,
        0.22 * fwIntensity,
        0.80 * fwIntensity,
        1.0 * fwIntensity,
        xF + 1.05,
        fwLen,
        frontWingY + 0.05,
        fwUpwash,
        FRONT_Z_STATIONS[s]! * frontSpanScale,
      );
    }

    // 2. Rear wing streamlines (4..7)
    const rwUpwash = (0.20 + Math.max(0, -rearFlap) * 0.42) * (0.5 + 0.5 * dfRatio);
    const rwLen = 1.45 + 0.4 * speedRatio;
    const rwIntensity = 0.72 + 0.48 * (1 - copFrontBalance);
    for (let s = 0; s < 4; s += 1) {
      this.writeRearWingRibbon(
        4 + s,
        0.018,
        0.26 * rwIntensity,
        0.74 * rwIntensity,
        1.0 * rwIntensity,
        xR + 0.18,
        rwLen,
        rearWingY + 0.06,
        rwUpwash,
        REAR_Z_STATIONS[s]! * rearSpanScale,
      );
    }

    // 3. Diffuser / CoP streamlines (8..11)
    const diffKick = (0.24 + 0.20 * dfRatio) * (0.65 + 0.35 * speedRatio);
    const diffLen = 1.65 + 0.35 * speedRatio;
    const diffIntensity = 0.78 + 0.35 * dfRatio;
    for (let s = 0; s < 4; s += 1) {
      this.writeDiffuserRibbon(
        8 + s,
        0.017,
        0.34 * diffIntensity,
        0.92 * diffIntensity,
        0.86 * diffIntensity,
        diffuserX + 0.72,
        diffLen,
        diffuserY - 0.04,
        diffKick,
        DIFF_Z_STATIONS[s]!,
      );
    }

    this.activeStreamlines = STREAMLINE_COUNT;
    this.mesh.visible = true;
    this.posAttr.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
  }

  reset(): void {
    this.phase = 0;
    this.previewPhaseOffset = 0;
    this.lastSimTime = null;
    this.activeStreamlines = 0;
    if (this.phaseUniform) {
      this.phaseUniform.value = 0;
    }
    if (this.mesh) {
      this.mesh.visible = false;
    }
  }

  dispose(): void {
    this.enabled = false;
    this.phase = 0;
    this.previewPhaseOffset = 0;
    this.lastSimTime = null;
    this.activeStreamlines = 0;

    if (this.mesh) {
      this.parentGroup.remove(this.mesh);
      this.mesh = null;
    }
    if (this.geometry) {
      if (this.tracker) {
        this.tracker.disposeResource(this.geometry);
      } else {
        this.geometry.dispose();
      }
      this.geometry = null;
    }
    if (this.material) {
      if (this.tracker) {
        this.tracker.disposeResource(this.material);
      } else {
        this.material.dispose();
      }
      this.material = null;
    }

    this.posAttr = null;
    this.colorAttr = null;
    this.positions = null;
    this.colors = null;
    this.phaseUniform = null;
    this.opacityUniform = null;
  }

  private writeRibbonPoint(
    baseVertex: number,
    pointIndex: number,
    halfWidth: number,
    r: number,
    g: number,
    b: number,
  ): void {
    if (!this.positions || !this.colors) return;

    this.ptScratch.applyQuaternion(this.bodyQuat).add(this.bodyPosVec);

    const vLeft = (baseVertex + pointIndex * 2) * 3;
    const vRight = (baseVertex + pointIndex * 2 + 1) * 3;

    this.positions[vLeft] = this.ptScratch.x;
    this.positions[vLeft + 1] = this.ptScratch.y + halfWidth;
    this.positions[vLeft + 2] = this.ptScratch.z;

    this.positions[vRight] = this.ptScratch.x;
    this.positions[vRight + 1] = this.ptScratch.y - halfWidth;
    this.positions[vRight + 2] = this.ptScratch.z;

    this.colors[vLeft] = r;
    this.colors[vLeft + 1] = g;
    this.colors[vLeft + 2] = b;

    this.colors[vRight] = r;
    this.colors[vRight + 1] = g;
    this.colors[vRight + 2] = b;
  }

  private writeFrontWingRibbon(
    streamIndex: number,
    halfWidth: number,
    r: number,
    g: number,
    b: number,
    startX: number,
    lengthX: number,
    baseY: number,
    upwash: number,
    zBase: number,
  ): void {
    const baseVertex = streamIndex * POINTS_PER_STREAMLINE * 2;
    const invMax = 1 / (POINTS_PER_STREAMLINE - 1);
    for (let p = 0; p < POINTS_PER_STREAMLINE; p += 1) {
      const t = p * invMax;
      const x = startX - t * lengthX;
      const dip = Math.sin(t * Math.PI) * 0.04;
      const wakeLift = Math.pow(Math.max(0, (t - 0.38) / 0.62), 1.55) * upwash;
      const y = baseY - dip + wakeLift;
      this.ptScratch.set(x, y, zBase * (1 + 0.06 * t));
      this.writeRibbonPoint(baseVertex, p, halfWidth, r, g, b);
    }
  }

  private writeRearWingRibbon(
    streamIndex: number,
    halfWidth: number,
    r: number,
    g: number,
    b: number,
    startX: number,
    lengthX: number,
    baseY: number,
    upwash: number,
    zBase: number,
  ): void {
    const baseVertex = streamIndex * POINTS_PER_STREAMLINE * 2;
    const invMax = 1 / (POINTS_PER_STREAMLINE - 1);
    for (let p = 0; p < POINTS_PER_STREAMLINE; p += 1) {
      const t = p * invMax;
      const x = startX - t * lengthX;
      const dip = Math.sin(t * Math.PI * 0.7) * 0.04;
      const wakeLift = Math.pow(Math.max(0, (t - 0.32) / 0.68), 1.45) * upwash;
      const y = baseY - dip + wakeLift;
      this.ptScratch.set(x, y, zBase * (1 + 0.08 * t));
      this.writeRibbonPoint(baseVertex, p, halfWidth, r, g, b);
    }
  }

  private writeDiffuserRibbon(
    streamIndex: number,
    halfWidth: number,
    r: number,
    g: number,
    b: number,
    startX: number,
    lengthX: number,
    baseY: number,
    diffKick: number,
    zBase: number,
  ): void {
    const baseVertex = streamIndex * POINTS_PER_STREAMLINE * 2;
    const invMax = 1 / (POINTS_PER_STREAMLINE - 1);
    for (let p = 0; p < POINTS_PER_STREAMLINE; p += 1) {
      const t = p * invMax;
      const x = startX - t * lengthX;
      const ramp = Math.pow(Math.max(0, (t - 0.25) / 0.75), 1.65);
      const y = baseY + ramp * diffKick;
      this.ptScratch.set(x, y, zBase * (1 + 0.24 * ramp));
      this.writeRibbonPoint(baseVertex, p, halfWidth, r, g, b);
    }
  }

  private allocateGpuResources(): void {
    if (this.enabled) return;

    const totalVertices = STREAMLINE_COUNT * POINTS_PER_STREAMLINE * 2;
    const totalIndices = STREAMLINE_COUNT * (POINTS_PER_STREAMLINE - 1) * 6;

    const positions = new Float32Array(totalVertices * 3);
    const normals = new Float32Array(totalVertices * 3);
    const colors = new Float32Array(totalVertices * 3);
    const uvs = new Float32Array(totalVertices * 2);
    const indices = new Uint16Array(totalIndices);

    for (let v = 0; v < totalVertices; v += 1) {
      normals[v * 3 + 1] = 1;
    }

    let uvCursor = 0;
    let idxCursor = 0;
    for (let s = 0; s < STREAMLINE_COUNT; s += 1) {
      const baseVertex = s * POINTS_PER_STREAMLINE * 2;
      for (let p = 0; p < POINTS_PER_STREAMLINE; p += 1) {
        const u = p / (POINTS_PER_STREAMLINE - 1);
        uvs[uvCursor++] = u;
        uvs[uvCursor++] = 0;
        uvs[uvCursor++] = u;
        uvs[uvCursor++] = 1;

        if (p < POINTS_PER_STREAMLINE - 1) {
          const v0 = baseVertex + p * 2;
          const v1 = v0 + 1;
          const v2 = v0 + 2;
          const v3 = v0 + 3;
          indices[idxCursor++] = v0;
          indices[idxCursor++] = v1;
          indices[idxCursor++] = v2;
          indices[idxCursor++] = v2;
          indices[idxCursor++] = v1;
          indices[idxCursor++] = v3;
        }
      }
    }

    const geometry = new BufferGeometry();
    const posAttr = new BufferAttribute(positions, 3);
    posAttr.setUsage(DynamicDrawUsage);
    const normalAttr = new BufferAttribute(normals, 3);
    const colorAttr = new BufferAttribute(colors, 3);
    colorAttr.setUsage(DynamicDrawUsage);
    const uvAttr = new BufferAttribute(uvs, 2);
    geometry.setAttribute('position', posAttr);
    geometry.setAttribute('normal', normalAttr);
    geometry.setAttribute('aStreamColor', colorAttr);
    geometry.setAttribute('uv', uvAttr);
    geometry.setIndex(new BufferAttribute(indices, 1));

    const phaseUniform = uniform(0);
    const opacityUniform = uniform(0.5);

    const material = isolateTransparentMrtNormal(
      new MeshBasicNodeMaterial({
        transparent: true,
        depthWrite: false,
        side: DoubleSide,
        blending: AdditiveBlending,
        premultipliedAlpha: false,
        toneMapped: false,
      }),
    );
    const uvNode = attribute('uv', 'vec2');
    const flowPhase = fract(uvNode.x.mul(2.2).sub(phaseUniform));
    // WGSL requires low < high in smoothstep; compute falling edge via (1 - smoothstep(0.55, 1.0, x)).
    const pulse = smoothstep(0.12, 0.45, flowPhase).mul(float(1.0).sub(smoothstep(0.55, 1.0, flowPhase)));
    const endFade = sin(uvNode.x.mul(Math.PI));
    const edgeFade = sin(uvNode.y.mul(Math.PI));
    const streamAlpha = opacityUniform.mul(endFade).mul(edgeFade).mul(pulse.mul(0.65).add(0.35));
    const streamRgb = attribute('aStreamColor', 'vec3').mul(1.65);

    material.colorNode = vec4(streamRgb, streamAlpha);

    const mesh = new Mesh(geometry, material);
    mesh.name = 'fx-aero-streamlines';
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 7;

    if (this.tracker) {
      this.tracker.trackGeometry(geometry, 'fx:aeroStreamlines:geo');
      this.tracker.trackMaterial(material, 'fx:aeroStreamlines:mat');
    }

    this.parentGroup.add(mesh);

    this.positions = positions;
    this.colors = colors;
    this.posAttr = posAttr;
    this.colorAttr = colorAttr;
    this.geometry = geometry;
    this.material = material;
    this.phaseUniform = phaseUniform;
    this.opacityUniform = opacityUniform;
    this.mesh = mesh;
    this.activeStreamlines = 0;
    this.enabled = true;
  }
}
