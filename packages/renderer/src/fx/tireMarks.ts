import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  DynamicDrawUsage,
  IcosahedronGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicNodeMaterial,
  NormalBlending,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import type { Group } from 'three/webgpu';
import { abs, attribute, clamp, dot, normalView, sin, vec3, vec4 } from 'three/tsl';
import type { Venue } from '@fs01/protocol';
import type { LifecycleTrackerLike } from '../types';

export const MAX_TIRE_MARK_SEGMENTS = 512;
export const MAX_SMOKE_PUFFS = 128;
export const TIRE_MARK_LIFETIME_S = 10.0;
export const TIRE_SMOKE_MIN_SPEED_MPS = 0.8;
export const TIRE_SMOKE_MIN_OMEGA_RADS = 2.0;

/** Contract §4.3 tire status integer codes. */
export const TIRE_STATUS_GRIP = 0;
export const TIRE_STATUS_LIFT = 1;
export const TIRE_STATUS_LOCK = 2;
export const TIRE_STATUS_SPIN = 3;
export const TIRE_STATUS_SLIDE = 4;

export function isSlipTireStatus(code: number): boolean {
  return code === TIRE_STATUS_LOCK || code === TIRE_STATUS_SPIN || code === TIRE_STATUS_SLIDE;
}

export interface TireMarksUpdateInput {
  frameSeq: number;
  dtS: number;
  venue: Venue;
  tireWidthF: number;
  tireWidthR: number;
  velRoad: readonly [number, number, number];
  wheelOmega: readonly [number, number, number, number];
  contactRoad: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ];
  tireUsage: readonly [number, number, number, number];
  tireStatusCode: readonly [number, number, number, number];
}

/**
 * R3-4 Tire Marks Ribbon Buffer + Lockup Blue-White Tire Smoke.
 *
 * - Proving-ground dynamic tire mark ribbon buffer (1 draw call when active, 0 when silent/disabled),
 *   fades smoothly over `TIRE_MARK_LIFETIME_S`, and clears on reset or venue change.
 * - Lockup/spin/slide blue-white tire smoke (`InstancedMesh`, 1 draw call when active, 0 when silent).
 * - Strictly silent at rest or under `GRIP (0)` / `LIFT (1)`.
 */
export class TireMarksFx {
  private readonly parentGroup: Group;
  private readonly tracker: LifecycleTrackerLike | null;

  private enabled = false;
  private lastVenue: Venue | null = null;
  private lastFrameSeq = -1;

  // Tire mark ribbon GPU resources
  private markMesh: Mesh | null = null;
  private markGeo: BufferGeometry | null = null;
  private markMat: MeshBasicNodeMaterial | null = null;
  private markPosAttr: BufferAttribute | null = null;
  private markAlphaAttr: BufferAttribute | null = null;
  private markPositions: Float32Array | null = null;
  private markAlphas: Float32Array | null = null;
  private markAges: Float32Array | null = null;
  private markBaseAlphas: Float32Array | null = null;
  private activeMarkCount = 0;

  private readonly hasPrevContact = new Uint8Array(4);
  private readonly prevContact = new Float64Array(12);

  // Tire smoke InstancedMesh GPU resources
  private smokeMesh: InstancedMesh | null = null;
  private smokeGeo: IcosahedronGeometry | null = null;
  private smokeMat: MeshBasicNodeMaterial | null = null;
  private smokeColorAttr: InstancedBufferAttribute | null = null;
  private smokeAlphaAttr: InstancedBufferAttribute | null = null;
  private smokePosPool: Float32Array | null = null;
  private smokeVelPool: Float32Array | null = null;
  private smokeAgePool: Float32Array | null = null;
  private smokeLifePool: Float32Array | null = null;
  private smokeScalePool: Float32Array | null = null;
  private smokeColorPool: Float32Array | null = null;
  private smokeAlphaPool: Float32Array | null = null;
  private activeSmokeCount = 0;
  private smokeOverwriteCursor = 0;
  private smokeEmitAccum = new Float32Array(4);

  // Pre-allocated scratch math objects (0 per-frame heap allocations)
  private readonly puffPos = new Vector3();
  private readonly puffQuat = new Quaternion();
  private readonly puffScale = new Vector3();
  private readonly puffMatrix = new Matrix4();
  private readonly zeroMatrix = new Matrix4().makeScale(0, 0, 0);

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

  getActiveTireMarks(): number {
    return this.activeMarkCount;
  }

  getActiveSmokePuffs(): number {
    return this.activeSmokeCount;
  }

  getActivePassCount(): number {
    return this.enabled && this.markMesh !== null && this.smokeMesh !== null ? 2 : 0;
  }

  getActiveDrawCalls(): number {
    if (!this.enabled) return 0;
    let calls = 0;
    if (this.markMesh && this.markMesh.visible && this.activeMarkCount > 0) calls += 1;
    if (this.smokeMesh && this.smokeMesh.visible && this.activeSmokeCount > 0) calls += 1;
    return calls;
  }

  setEnabled(next: boolean): void {
    if (next === this.enabled) return;
    if (next) {
      this.allocateGpuResources();
    } else {
      this.dispose();
    }
  }

  update(input: TireMarksUpdateInput): void {
    if (!this.enabled || !this.markMesh || !this.markGeo || !this.smokeMesh) {
      this.activeMarkCount = 0;
      this.activeSmokeCount = 0;
      return;
    }

    if (this.lastFrameSeq >= 0 && input.frameSeq < this.lastFrameSeq) {
      this.reset();
    }
    this.lastFrameSeq = input.frameSeq;

    if (this.lastVenue !== null && this.lastVenue !== input.venue) {
      this.clearMarks();
    }
    this.lastVenue = input.venue;

    const dt = Number.isFinite(input.dtS) && input.dtS > 0 ? Math.min(input.dtS, 0.05) : 0;
    const speed = Math.hypot(input.velRoad[0], input.velRoad[2]);

    this.updateMarks(input, dt, speed);
    this.updateSmoke(input, dt, speed);
  }

  clearMarks(): void {
    this.activeMarkCount = 0;
    this.hasPrevContact.fill(0);
    if (this.markGeo && this.markMesh) {
      this.markGeo.setDrawRange(0, 0);
      this.markMesh.visible = false;
    }
  }

  reset(): void {
    this.clearMarks();
    this.activeSmokeCount = 0;
    this.smokeOverwriteCursor = 0;
    this.smokeEmitAccum.fill(0);
    this.lastFrameSeq = -1;
    if (this.smokeMesh) {
      for (let idx = 0; idx < MAX_SMOKE_PUFFS; idx += 1) {
        this.smokeMesh.setMatrixAt(idx, this.zeroMatrix);
      }
      this.smokeMesh.instanceMatrix.needsUpdate = true;
      this.smokeMesh.visible = false;
    }
  }

  dispose(): void {
    this.enabled = false;
    this.activeMarkCount = 0;
    this.activeSmokeCount = 0;
    this.smokeOverwriteCursor = 0;
    this.lastVenue = null;
    this.lastFrameSeq = -1;
    this.hasPrevContact.fill(0);
    this.smokeEmitAccum.fill(0);

    if (this.markMesh) {
      this.parentGroup.remove(this.markMesh);
      this.markMesh = null;
    }
    if (this.markGeo) {
      if (this.tracker) {
        this.tracker.disposeResource(this.markGeo);
      } else {
        this.markGeo.dispose();
      }
      this.markGeo = null;
    }
    if (this.markMat) {
      if (this.tracker) {
        this.tracker.disposeResource(this.markMat);
      } else {
        this.markMat.dispose();
      }
      this.markMat = null;
    }

    if (this.smokeMesh) {
      this.parentGroup.remove(this.smokeMesh);
      this.smokeMesh.dispose();
      this.smokeMesh = null;
    }
    if (this.smokeGeo) {
      if (this.tracker) {
        this.tracker.disposeResource(this.smokeGeo);
      } else {
        this.smokeGeo.dispose();
      }
      this.smokeGeo = null;
    }
    if (this.smokeMat) {
      if (this.tracker) {
        this.tracker.disposeResource(this.smokeMat);
      } else {
        this.smokeMat.dispose();
      }
      this.smokeMat = null;
    }

    this.markPosAttr = null;
    this.markAlphaAttr = null;
    this.markPositions = null;
    this.markAlphas = null;
    this.markAges = null;
    this.markBaseAlphas = null;
    this.smokeColorAttr = null;
    this.smokeAlphaAttr = null;
    this.smokePosPool = null;
    this.smokeVelPool = null;
    this.smokeAgePool = null;
    this.smokeLifePool = null;
    this.smokeScalePool = null;
    this.smokeColorPool = null;
    this.smokeAlphaPool = null;
  }

  private updateMarks(input: TireMarksUpdateInput, dt: number, speed: number): void {
    if (!this.markMesh || !this.markGeo || !this.markPosAttr || !this.markAlphaAttr
        || !this.markPositions || !this.markAlphas || !this.markAges || !this.markBaseAlphas) {
      return;
    }

    // 1. Age and fade active segments; compact expired ones with O(1) swap-with-last.
    let seg = 0;
    while (seg < this.activeMarkCount) {
      const nextAge = this.markAges[seg]! + dt;
      if (nextAge >= TIRE_MARK_LIFETIME_S) {
        const last = this.activeMarkCount - 1;
        if (seg !== last) {
          this.copyMarkSegment(last, seg);
        }
        this.activeMarkCount = last;
        continue;
      }
      this.markAges[seg] = nextAge;
      const fade = 1 - nextAge / TIRE_MARK_LIFETIME_S;
      const alpha = this.markBaseAlphas[seg]! * fade * fade;
      const aOff = seg * 4;
      this.markAlphas[aOff] = alpha;
      this.markAlphas[aOff + 1] = alpha;
      this.markAlphas[aOff + 2] = alpha;
      this.markAlphas[aOff + 3] = alpha;
      seg += 1;
    }

    // 2. Emit new proving-ground ribbon segments on LOCK / SPIN / SLIDE while moving.
    const isProvingGround = input.venue === 'provingGround';
    for (let corner = 0; corner < 4; corner += 1) {
      const status = input.tireStatusCode[corner] ?? 0;
      const contact = input.contactRoad[corner];
      if (!isProvingGround || !contact || !isSlipTireStatus(status) || speed <= 0.5) {
        this.hasPrevContact[corner] = 0;
        continue;
      }

      const cx = contact[0];
      const cy = contact[1];
      const cz = contact[2];
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
        this.hasPrevContact[corner] = 0;
        continue;
      }

      const pBase = corner * 3;
      if (this.hasPrevContact[corner] === 0) {
        this.prevContact[pBase] = cx;
        this.prevContact[pBase + 1] = cy;
        this.prevContact[pBase + 2] = cz;
        this.hasPrevContact[corner] = 1;
        continue;
      }

      const px = this.prevContact[pBase]!;
      const py = this.prevContact[pBase + 1]!;
      const pz = this.prevContact[pBase + 2]!;
      const dx = cx - px;
      const dz = cz - pz;
      const dist = Math.hypot(dx, dz);

      if (dist > 3.0) {
        // Teleport/reset discontinuity: re-anchor without drawing a streak across the ground.
        this.prevContact[pBase] = cx;
        this.prevContact[pBase + 1] = cy;
        this.prevContact[pBase + 2] = cz;
        continue;
      }

      if (dist >= 0.04) {
        const halfW = (corner < 2 ? input.tireWidthF : input.tireWidthR) * 0.44;
        const nx = -dz / dist;
        const nz = dx / dist;

        let targetIdx: number;
        if (this.activeMarkCount < MAX_TIRE_MARK_SEGMENTS) {
          targetIdx = this.activeMarkCount;
          this.activeMarkCount += 1;
        } else {
          // Overwrite oldest segment when ring buffer is at capacity.
          targetIdx = 0;
          let maxAge = -1;
          for (let k = 0; k < MAX_TIRE_MARK_SEGMENTS; k += 1) {
            const ageK = this.markAges[k]!;
            if (ageK > maxAge) {
              maxAge = ageK;
              targetIdx = k;
            }
          }
        }

        const vOff = targetIdx * 12;
        const y0 = py + 0.005;
        const y1 = cy + 0.005;
        // v0: prev left, v1: prev right, v2: curr left, v3: curr right
        this.markPositions[vOff] = px + nx * halfW;
        this.markPositions[vOff + 1] = y0;
        this.markPositions[vOff + 2] = pz + nz * halfW;

        this.markPositions[vOff + 3] = px - nx * halfW;
        this.markPositions[vOff + 4] = y0;
        this.markPositions[vOff + 5] = pz - nz * halfW;

        this.markPositions[vOff + 6] = cx + nx * halfW;
        this.markPositions[vOff + 7] = y1;
        this.markPositions[vOff + 8] = cz + nz * halfW;

        this.markPositions[vOff + 9] = cx - nx * halfW;
        this.markPositions[vOff + 10] = y1;
        this.markPositions[vOff + 11] = cz - nz * halfW;

        const usage = Number.isFinite(input.tireUsage[corner]) ? input.tireUsage[corner]! : 1;
        const lockBoost = status === TIRE_STATUS_LOCK ? 0.85 : 0.65;
        const baseAlpha = Math.min(0.88, Math.max(0.32, lockBoost * (0.65 + 0.35 * Math.min(1.2, usage))));

        this.markAges[targetIdx] = 0;
        this.markBaseAlphas[targetIdx] = baseAlpha;
        const aOff = targetIdx * 4;
        this.markAlphas[aOff] = baseAlpha;
        this.markAlphas[aOff + 1] = baseAlpha;
        this.markAlphas[aOff + 2] = baseAlpha;
        this.markAlphas[aOff + 3] = baseAlpha;

        this.prevContact[pBase] = cx;
        this.prevContact[pBase + 1] = cy;
        this.prevContact[pBase + 2] = cz;
      }
    }

    if (this.activeMarkCount === 0) {
      this.markGeo.setDrawRange(0, 0);
      this.markMesh.visible = false;
      return;
    }

    this.markGeo.setDrawRange(0, this.activeMarkCount * 6);
    this.markMesh.visible = true;
    this.markPosAttr.needsUpdate = true;
    this.markAlphaAttr.needsUpdate = true;
  }

  private updateSmoke(input: TireMarksUpdateInput, dt: number, speed: number): void {
    if (!this.smokeMesh || !this.smokePosPool || !this.smokeVelPool || !this.smokeAgePool
        || !this.smokeLifePool || !this.smokeScalePool || !this.smokeColorPool
        || !this.smokeAlphaPool || !this.smokeColorAttr || !this.smokeAlphaAttr) {
      return;
    }

    // 1. Advance existing smoke puffs.
    let i = 0;
    while (i < this.activeSmokeCount) {
      const nextAge = this.smokeAgePool[i]! + dt;
      const life = this.smokeLifePool[i]!;
      if (nextAge >= life) {
        const last = this.activeSmokeCount - 1;
        if (i !== last) {
          this.copySmokePuff(last, i);
        }
        this.activeSmokeCount = last;
        continue;
      }

      this.smokeAgePool[i] = nextAge;
      const base = i * 3;
      this.smokePosPool[base]! += this.smokeVelPool[base]! * dt;
      this.smokePosPool[base + 1]! += this.smokeVelPool[base + 1]! * dt;
      this.smokePosPool[base + 2]! += this.smokeVelPool[base + 2]! * dt;

      // Air drag and gentle buoyancy
      const drag = Math.max(0, 1 - dt * 1.8);
      this.smokeVelPool[base]! *= drag;
      this.smokeVelPool[base + 1]! = this.smokeVelPool[base + 1]! * drag + dt * 0.45;
      this.smokeVelPool[base + 2]! *= drag;
      i += 1;
    }

    // 2. Emit blue-white smoke puffs on LOCK / SPIN / SLIDE when slipping.
    for (let corner = 0; corner < 4; corner += 1) {
      const status = input.tireStatusCode[corner] ?? 0;
      const omega = Math.abs(input.wheelOmega[corner] ?? 0);
      if (!isSlipTireStatus(status) || (speed <= TIRE_SMOKE_MIN_SPEED_MPS && omega <= TIRE_SMOKE_MIN_OMEGA_RADS)) {
        this.smokeEmitAccum[corner] = 0;
        continue;
      }

      const contact = input.contactRoad[corner];
      if (!contact) continue;
      const cx = contact[0];
      const cy = contact[1];
      const cz = contact[2];
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) continue;

      const rateHz = status === TIRE_STATUS_LOCK ? 75 : 50;
      const stepDt = dt > 0 ? dt : 1 / 60;
      if (this.smokeEmitAccum[corner]! === 0) {
        this.smokeEmitAccum[corner] = 0.8;
      }
      this.smokeEmitAccum[corner]! += stepDt * rateHz;
      const emitCount = Math.min(3, Math.floor(this.smokeEmitAccum[corner]!));
      if (emitCount <= 0) continue;
      this.smokeEmitAccum[corner]! -= emitCount;

      for (let e = 0; e < emitCount; e += 1) {
        let idx: number;
        if (this.activeSmokeCount < MAX_SMOKE_PUFFS) {
          idx = this.activeSmokeCount;
          this.activeSmokeCount += 1;
        } else {
          idx = this.smokeOverwriteCursor % MAX_SMOKE_PUFFS;
          this.smokeOverwriteCursor += 1;
        }

        const hash = (((input.frameSeq * 1103515245 + corner * 12345 + e * 69069) >>> 0) % 1024) / 1024;
        const hash2 = (((input.frameSeq * 214013 + corner * 2531011 + e * 17) >>> 0) % 1024) / 1024;

        const base = idx * 3;
        this.smokePosPool[base] = cx - Math.sign(input.velRoad[0] || 1) * (0.30 + 0.18 * hash) + (hash - 0.5) * 0.22;
        this.smokePosPool[base + 1] = cy + 0.18 + hash2 * 0.18;
        this.smokePosPool[base + 2] = cz + (corner % 2 === 0 ? -0.22 : 0.22) + (hash2 - 0.5) * 0.22;

        this.smokeVelPool[base] = -input.velRoad[0] * 0.08 + (hash - 0.5) * 1.4;
        this.smokeVelPool[base + 1] = 0.85 + hash2 * 0.85;
        this.smokeVelPool[base + 2] = -input.velRoad[2] * 0.08 + (hash2 - 0.5) * 1.5;

        this.smokeAgePool[idx] = 0;
        this.smokeLifePool[idx] = 0.40 + 0.28 * hash;
        this.smokeScalePool[idx] = 0.80 + 0.42 * hash2;
      }
    }

    if (this.activeSmokeCount === 0) {
      this.smokeMesh.visible = false;
      return;
    }

    for (let idx = 0; idx < this.activeSmokeCount; idx += 1) {
      const base = idx * 3;
      const u = Math.min(1, Math.max(0, this.smokeAgePool[idx]! / Math.max(1e-4, this.smokeLifePool[idx]!)));
      const s = this.smokeScalePool[idx]! * (0.85 + u * 2.1);

      this.puffPos.set(this.smokePosPool[base]!, this.smokePosPool[base + 1]!, this.smokePosPool[base + 2]!);
      this.puffScale.set(s, s * 0.78, s);
      this.puffMatrix.compose(this.puffPos, this.puffQuat, this.puffScale);
      this.smokeMesh.setMatrixAt(idx, this.puffMatrix);

      // Lockup blue-white smoke tint with fast attack envelope so short brake bursts show visible smoke.
      this.smokeColorPool[base] = 0.84 + 0.10 * (1 - u);
      this.smokeColorPool[base + 1] = 0.90 + 0.08 * (1 - u);
      this.smokeColorPool[base + 2] = 0.98 + 0.02 * (1 - u);
      const attack = 0.62 + 0.38 * Math.min(1, u * 12);
      const decay = Math.pow(1 - u, 1.4);
      this.smokeAlphaPool[idx] = 0.52 * attack * decay;
    }

    for (let idx = this.activeSmokeCount; idx < MAX_SMOKE_PUFFS; idx += 1) {
      this.smokeMesh.setMatrixAt(idx, this.zeroMatrix);
      this.smokeAlphaPool[idx] = 0;
    }

    this.smokeMesh.visible = true;
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    this.smokeColorAttr.needsUpdate = true;
    this.smokeAlphaAttr.needsUpdate = true;
  }

  private copyMarkSegment(src: number, dst: number): void {
    if (!this.markPositions || !this.markAlphas || !this.markAges || !this.markBaseAlphas) return;
    const sPos = src * 12;
    const dPos = dst * 12;
    for (let k = 0; k < 12; k += 1) {
      this.markPositions[dPos + k] = this.markPositions[sPos + k]!;
    }
    const sA = src * 4;
    const dA = dst * 4;
    for (let k = 0; k < 4; k += 1) {
      this.markAlphas[dA + k] = this.markAlphas[sA + k]!;
    }
    this.markAges[dst] = this.markAges[src]!;
    this.markBaseAlphas[dst] = this.markBaseAlphas[src]!;
  }

  private copySmokePuff(src: number, dst: number): void {
    if (!this.smokePosPool || !this.smokeVelPool || !this.smokeAgePool
        || !this.smokeLifePool || !this.smokeScalePool) {
      return;
    }
    const s3 = src * 3;
    const d3 = dst * 3;
    this.smokePosPool[d3] = this.smokePosPool[s3]!;
    this.smokePosPool[d3 + 1] = this.smokePosPool[s3 + 1]!;
    this.smokePosPool[d3 + 2] = this.smokePosPool[s3 + 2]!;
    this.smokeVelPool[d3] = this.smokeVelPool[s3]!;
    this.smokeVelPool[d3 + 1] = this.smokeVelPool[s3 + 1]!;
    this.smokeVelPool[d3 + 2] = this.smokeVelPool[s3 + 2]!;
    this.smokeAgePool[dst] = this.smokeAgePool[src]!;
    this.smokeLifePool[dst] = this.smokeLifePool[src]!;
    this.smokeScalePool[dst] = this.smokeScalePool[src]!;
  }

  private allocateGpuResources(): void {
    if (this.enabled) return;

    // 1. Allocate proving-ground tire mark ribbon buffer (1 draw call when active).
    const markPositions = new Float32Array(MAX_TIRE_MARK_SEGMENTS * 4 * 3);
    const markNormals = new Float32Array(MAX_TIRE_MARK_SEGMENTS * 4 * 3);
    const markUvs = new Float32Array(MAX_TIRE_MARK_SEGMENTS * 4 * 2);
    const markAlphas = new Float32Array(MAX_TIRE_MARK_SEGMENTS * 4);
    const markIndices = new Uint16Array(MAX_TIRE_MARK_SEGMENTS * 6);
    const markAges = new Float32Array(MAX_TIRE_MARK_SEGMENTS);
    const markBaseAlphas = new Float32Array(MAX_TIRE_MARK_SEGMENTS);

    for (let v = 0; v < MAX_TIRE_MARK_SEGMENTS * 4; v += 1) {
      markNormals[v * 3 + 1] = 1;
    }

    for (let s = 0; s < MAX_TIRE_MARK_SEGMENTS; s += 1) {
      const uOff = s * 8;
      markUvs[uOff] = 0; markUvs[uOff + 1] = 0;
      markUvs[uOff + 2] = 1; markUvs[uOff + 3] = 0;
      markUvs[uOff + 4] = 0; markUvs[uOff + 5] = 1;
      markUvs[uOff + 6] = 1; markUvs[uOff + 7] = 1;

      const vBase = s * 4;
      const iOff = s * 6;
      markIndices[iOff] = vBase;
      markIndices[iOff + 1] = vBase + 1;
      markIndices[iOff + 2] = vBase + 2;
      markIndices[iOff + 3] = vBase + 2;
      markIndices[iOff + 4] = vBase + 1;
      markIndices[iOff + 5] = vBase + 3;
    }

    const markGeo = new BufferGeometry();
    const markPosAttr = new BufferAttribute(markPositions, 3);
    markPosAttr.setUsage(DynamicDrawUsage);
    const markNormalAttr = new BufferAttribute(markNormals, 3);
    const markUvAttr = new BufferAttribute(markUvs, 2);
    const markAlphaAttr = new BufferAttribute(markAlphas, 1);
    markAlphaAttr.setUsage(DynamicDrawUsage);
    markGeo.setAttribute('position', markPosAttr);
    markGeo.setAttribute('normal', markNormalAttr);
    markGeo.setAttribute('uv', markUvAttr);
    markGeo.setAttribute('aMarkAlpha', markAlphaAttr);
    markGeo.setIndex(new BufferAttribute(markIndices, 1));
    markGeo.setDrawRange(0, 0);

    const markMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      blending: NormalBlending,
      premultipliedAlpha: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const edgeFade = sin(attribute('uv', 'vec2').x.mul(Math.PI));
    const markAlpha = attribute('aMarkAlpha', 'float').mul(edgeFade);
    markMat.colorNode = vec4(vec3(0.035, 0.035, 0.04), markAlpha);

    const markMesh = new Mesh(markGeo, markMat);
    markMesh.name = 'fx-tire-marks';
    markMesh.visible = false;
    markMesh.frustumCulled = false;
    markMesh.castShadow = false;
    markMesh.receiveShadow = false;
    markMesh.renderOrder = 4;

    // 2. Allocate lockup tire smoke InstancedMesh (1 draw call when active).
    const smokePosPool = new Float32Array(MAX_SMOKE_PUFFS * 3);
    const smokeVelPool = new Float32Array(MAX_SMOKE_PUFFS * 3);
    const smokeAgePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeLifePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeScalePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeColorPool = new Float32Array(MAX_SMOKE_PUFFS * 3);
    const smokeAlphaPool = new Float32Array(MAX_SMOKE_PUFFS);

    const smokeGeo = new IcosahedronGeometry(0.21, 2);
    const smokeColorAttr = new InstancedBufferAttribute(smokeColorPool, 3);
    smokeColorAttr.setUsage(DynamicDrawUsage);
    const smokeAlphaAttr = new InstancedBufferAttribute(smokeAlphaPool, 1);
    smokeAlphaAttr.setUsage(DynamicDrawUsage);
    smokeGeo.setAttribute('aSmokeColor', smokeColorAttr);
    smokeGeo.setAttribute('aSmokeAlpha', smokeAlphaAttr);

    const smokeMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: NormalBlending,
      premultipliedAlpha: false,
      toneMapped: false,
    });
    const ndotv = clamp(abs(dot(normalView, vec3(0, 0, 1))), 0.0, 1.0);
    const viewFacing = ndotv.mul(ndotv);
    const smokeAlpha = attribute('aSmokeAlpha', 'float').mul(viewFacing);
    smokeMat.colorNode = vec4(attribute('aSmokeColor', 'vec3'), smokeAlpha);

    const smokeMesh = new InstancedMesh(smokeGeo, smokeMat, MAX_SMOKE_PUFFS);
    smokeMesh.name = 'fx-tire-smoke';
    smokeMesh.instanceMatrix.setUsage(DynamicDrawUsage);
    for (let idx = 0; idx < MAX_SMOKE_PUFFS; idx += 1) {
      smokeMesh.setMatrixAt(idx, this.zeroMatrix);
    }
    smokeMesh.instanceMatrix.needsUpdate = true;
    smokeMesh.visible = false;
    smokeMesh.frustumCulled = false;
    smokeMesh.castShadow = false;
    smokeMesh.receiveShadow = false;
    smokeMesh.renderOrder = 6;

    if (this.tracker) {
      this.tracker.trackGeometry(markGeo, 'fx:tireMarks:geo');
      this.tracker.trackMaterial(markMat, 'fx:tireMarks:mat');
      this.tracker.trackGeometry(smokeGeo, 'fx:tireSmoke:geo');
      this.tracker.trackMaterial(smokeMat, 'fx:tireSmoke:mat');
    }

    this.parentGroup.add(markMesh);
    this.parentGroup.add(smokeMesh);

    this.markPositions = markPositions;
    this.markAlphas = markAlphas;
    this.markAges = markAges;
    this.markBaseAlphas = markBaseAlphas;
    this.markPosAttr = markPosAttr;
    this.markAlphaAttr = markAlphaAttr;
    this.markGeo = markGeo;
    this.markMat = markMat;
    this.markMesh = markMesh;

    this.smokePosPool = smokePosPool;
    this.smokeVelPool = smokeVelPool;
    this.smokeAgePool = smokeAgePool;
    this.smokeLifePool = smokeLifePool;
    this.smokeScalePool = smokeScalePool;
    this.smokeColorPool = smokeColorPool;
    this.smokeAlphaPool = smokeAlphaPool;
    this.smokeColorAttr = smokeColorAttr;
    this.smokeAlphaAttr = smokeAlphaAttr;
    this.smokeGeo = smokeGeo;
    this.smokeMat = smokeMat;
    this.smokeMesh = smokeMesh;

    this.activeMarkCount = 0;
    this.activeSmokeCount = 0;
    this.enabled = true;
  }
}
