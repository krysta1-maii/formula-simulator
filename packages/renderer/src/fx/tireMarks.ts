import {
  DynamicDrawUsage,
  IcosahedronGeometry,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
  NormalBlending,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import type { Group } from 'three/webgpu';
import * as TSL from 'three/tsl';
import {
  abs,
  attribute,
  clamp,
  cos,
  dot,
  float,
  normalView,
  normalize,
  positionLocal,
  positionView,
  screenUV,
  sin,
  smoothstep,
  vec3,
  vec4,
  viewportDepthTexture,
} from 'three/tsl';
import { isolateTransparentMrtNormal } from '../postprocessing';
import type { LifecycleTrackerLike } from '../types';

export const TIRE_SMOKE_SOFT_DEPTH_RANGE_M = 0.32;

export function reconstructViewSpaceZFromDepth(
  screenU: number,
  screenV: number,
  rawDepth: number,
  projectionMatrixInverse: Matrix4,
  isWebGpuCoordinateSystem: boolean,
): number {
  const ndcX = screenU * 2 - 1;
  const ndcY = (1 - screenV) * 2 - 1;
  const ndcZ = isWebGpuCoordinateSystem ? rawDepth : rawDepth * 2 - 1;
  const e = projectionMatrixInverse.elements;
  const viewZ = e[2]! * ndcX + e[6]! * ndcY + e[10]! * ndcZ + e[14]!;
  const viewW = e[3]! * ndcX + e[7]! * ndcY + e[11]! * ndcZ + e[15]!;
  if (!Number.isFinite(viewZ) || !Number.isFinite(viewW) || Math.abs(viewW) < 1e-12) {
    return Number.NaN;
  }
  return viewZ / viewW;
}

export function computeSmokeSoftDepthFade(
  fragViewZ: number,
  sceneViewZ: number,
  fadeRangeM = TIRE_SMOKE_SOFT_DEPTH_RANGE_M,
): number {
  if (!Number.isFinite(fragViewZ) || !Number.isFinite(sceneViewZ) || !Number.isFinite(fadeRangeM) || fadeRangeM <= 0) {
    return 1;
  }
  const deltaM = Math.max(0, Math.min(fadeRangeM, fragViewZ - sceneViewZ));
  const t = deltaM / fadeRangeM;
  return t * t * (3 - 2 * t);
}

export const MAX_TIRE_MARK_SEGMENTS = 512;
export const MAX_SMOKE_PUFFS = 256;
export const TIRE_MARK_LIFETIME_S = 10.0;
export const TIRE_SMOKE_MIN_SPEED_MPS = 0.8;
export const TIRE_SMOKE_MIN_OMEGA_RADS = 2.0;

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
  seekDiscontinuity?: boolean | undefined;
  tireWidthF: number;
  tireWidthR: number;
  bodyQuatWxyz?: readonly [number, number, number, number] | undefined;
  wheelQuatWxyz?:
    | readonly [
        readonly [number, number, number, number],
        readonly [number, number, number, number],
        readonly [number, number, number, number],
        readonly [number, number, number, number],
      ]
    | undefined;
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

export class TireMarksFx {
  private readonly parentGroup: Group;
  private readonly tracker: LifecycleTrackerLike | null;

  private enabled = false;
  private lastFrameSeq = -1;

  private smokeMesh: InstancedMesh | null = null;
  private smokeGeo: IcosahedronGeometry | null = null;
  private smokeMat: MeshBasicNodeMaterial | null = null;
  private smokeColorAttr: InstancedBufferAttribute | null = null;
  private smokeAlphaAttr: InstancedBufferAttribute | null = null;
  private smokeSeedAttr: InstancedBufferAttribute | null = null;
  private smokePosPool: Float32Array | null = null;
  private smokeVelPool: Float32Array | null = null;
  private smokeAgePool: Float32Array | null = null;
  private smokeLifePool: Float32Array | null = null;
  private smokeScalePool: Float32Array | null = null;
  private smokeSeedBasePool: Float32Array | null = null;
  private smokeColorPool: Float32Array | null = null;
  private smokeAlphaPool: Float32Array | null = null;
  private smokeSeedPool: Float32Array | null = null;
  private activeSmokeCount = 0;
  private smokeOverwriteCursor = 0;
  private readonly smokeEmitAccum = new Float32Array(4);

  private readonly bodyQuat = new Quaternion();
  private readonly wheelQuat = new Quaternion();
  private readonly bodyFwd = new Vector3(1, 0, 0);
  private readonly bodyRight = new Vector3(0, 0, 1);
  private readonly wheelFwd = new Vector3(1, 0, 0);
  private readonly wheelRight = new Vector3(0, 0, 1);
  private readonly puffPos = new Vector3();
  private readonly puffDir = new Vector3();
  private readonly xAxis = new Vector3(1, 0, 0);
  private readonly puffQuat = new Quaternion();
  private readonly puffScale = new Vector3();
  private readonly puffMatrix = new Matrix4();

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
    return 0;
  }

  getActiveSmokePuffs(): number {
    return this.activeSmokeCount;
  }

  getActivePassCount(): number {
    return this.enabled && this.smokeMesh !== null ? 1 : 0;
  }

  getActiveDrawCalls(): number {
    if (!this.enabled) return 0;
    return this.smokeMesh && this.smokeMesh.visible && this.activeSmokeCount > 0 ? 1 : 0;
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
    if (!this.enabled || !this.smokeMesh) {
      this.activeSmokeCount = 0;
      return;
    }

    const isSeekReset =
      Boolean(input.seekDiscontinuity)
      || (Number.isFinite(input.dtS) && input.dtS < -1e-6);
    if (isSeekReset) {
      this.reset();
      this.lastFrameSeq = input.frameSeq;
      return;
    }
    if (this.lastFrameSeq >= 0 && input.frameSeq < this.lastFrameSeq) {
      this.reset();
    }
    this.lastFrameSeq = input.frameSeq;

    const dt = Number.isFinite(input.dtS) && input.dtS > 0 ? Math.min(input.dtS, 0.25) : 0;

    if (dt <= 0) {
      this.smokeMesh.count = this.activeSmokeCount;
      this.smokeMesh.visible = this.activeSmokeCount > 0;
      return;
    }

    const rawSpeed = Math.hypot(input.velRoad[0], input.velRoad[2]);
    const speed = Number.isFinite(rawSpeed) ? rawSpeed : 0;

    this.extractBodyBasis(input.bodyQuatWxyz);
    this.updateSmoke(input, dt, speed);
  }

  clearMarks(): void {
  }

  reset(): void {
    this.activeSmokeCount = 0;
    this.smokeOverwriteCursor = 0;
    this.smokeEmitAccum.fill(0);
    this.lastFrameSeq = -1;
    if (this.smokeMesh) {
      this.smokeMesh.count = 0;
      this.smokeMesh.visible = false;
    }
  }

  dispose(): void {
    this.enabled = false;
    this.activeSmokeCount = 0;
    this.smokeOverwriteCursor = 0;
    this.lastFrameSeq = -1;
    this.smokeEmitAccum.fill(0);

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

    this.smokeColorAttr = null;
    this.smokeAlphaAttr = null;
    this.smokeSeedAttr = null;
    this.smokePosPool = null;
    this.smokeVelPool = null;
    this.smokeAgePool = null;
    this.smokeLifePool = null;
    this.smokeScalePool = null;
    this.smokeSeedBasePool = null;
    this.smokeColorPool = null;
    this.smokeAlphaPool = null;
    this.smokeSeedPool = null;
  }

  private extractBodyBasis(bodyQuatWxyz?: readonly [number, number, number, number]): void {
    if (bodyQuatWxyz) {
      this.bodyQuat.set(bodyQuatWxyz[1], bodyQuatWxyz[2], bodyQuatWxyz[3], bodyQuatWxyz[0]);
      const bqLenSq = this.bodyQuat.lengthSq();
      if (Number.isFinite(bqLenSq) && bqLenSq > 1e-12) {
        this.bodyQuat.normalize();
        this.bodyFwd.set(1, 0, 0).applyQuaternion(this.bodyQuat);
        this.bodyFwd.y = 0;
        const fwdLenSq = this.bodyFwd.lengthSq();
        if (Number.isFinite(fwdLenSq) && fwdLenSq > 1e-8) {
          this.bodyFwd.normalize();
          this.bodyRight.set(-this.bodyFwd.z, 0, this.bodyFwd.x);
          return;
        }
      }
    }
    this.bodyFwd.set(1, 0, 0);
    this.bodyRight.set(0, 0, 1);
  }

  private extractWheelBasis(
    corner: number,
    wheelQuatWxyz?: TireMarksUpdateInput['wheelQuatWxyz'],
  ): void {
    const q = wheelQuatWxyz?.[corner];
    if (q) {
      this.wheelQuat.set(q[1], q[2], q[3], q[0]);
      const wqLenSq = this.wheelQuat.lengthSq();
      if (Number.isFinite(wqLenSq) && wqLenSq > 1e-12) {
        this.wheelQuat.normalize();
        this.wheelRight.set(0, 0, 1).applyQuaternion(this.wheelQuat);
        this.wheelRight.y = 0;
        const rightLenSq = this.wheelRight.lengthSq();
        if (Number.isFinite(rightLenSq) && rightLenSq > 1e-8) {
          this.wheelRight.normalize();
          if (this.wheelRight.dot(this.bodyRight) < 0) {
            this.wheelRight.negate();
          }
          this.wheelFwd.set(this.wheelRight.z, 0, -this.wheelRight.x);
          return;
        }
      }
    }
    this.wheelFwd.copy(this.bodyFwd);
    this.wheelRight.copy(this.bodyRight);
  }

  private updateSmoke(input: TireMarksUpdateInput, dt: number, speed: number): void {
    if (!this.smokeMesh || !this.smokePosPool || !this.smokeVelPool || !this.smokeAgePool
        || !this.smokeLifePool || !this.smokeScalePool || !this.smokeSeedBasePool
        || !this.smokeColorPool || !this.smokeAlphaPool || !this.smokeSeedPool
        || !this.smokeColorAttr || !this.smokeAlphaAttr || !this.smokeSeedAttr) {
      return;
    }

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

      const drag = Math.exp(-dt * 1.9);
      this.smokeVelPool[base]! *= drag;
      this.smokeVelPool[base + 1]! = this.smokeVelPool[base + 1]! * drag + dt * 0.42;
      this.smokeVelPool[base + 2]! *= drag;
      i += 1;
    }

    for (let corner = 0; corner < 4; corner += 1) {
      const status = input.tireStatusCode[corner] ?? 0;
      const rawOmega = input.wheelOmega[corner];
      const omega = typeof rawOmega === 'number' && Number.isFinite(rawOmega) ? Math.abs(rawOmega) : 0;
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

      const rateHz = status === TIRE_STATUS_LOCK ? 210 : 135;
      this.smokeEmitAccum[corner]! += dt * rateHz;
      const emitCount = Math.min(12, Math.floor(this.smokeEmitAccum[corner]!));
      if (emitCount <= 0) continue;
      this.smokeEmitAccum[corner]! -= emitCount;

      this.extractWheelBasis(corner, input.wheelQuatWxyz);
      const isFront = corner < 2;
      const outboardSign = corner % 2 === 0 ? -1 : 1;
      const halfTireW = (isFront ? input.tireWidthF : input.tireWidthR) * 0.5;
      const stepDist = Math.min(1.8, speed * dt);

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
        const subFrac = (e + 0.15 + 0.7 * hash) / emitCount;

        const rearOffset = (isFront ? 0.50 : 0.44) + 0.12 * hash + subFrac * stepDist;
        const outboardOffset =
          outboardSign *
          (halfTireW * (isFront ? 1.04 : 0.68) + (isFront ? 0.16 : 0.08) + 0.08 * hash2 + subFrac * (isFront ? 0.09 : 0.04));
        const base = idx * 3;
        this.smokePosPool[base] =
          cx - this.wheelFwd.x * rearOffset + this.wheelRight.x * outboardOffset;
        this.smokePosPool[base + 1] = cy + 0.10 + hash2 * 0.09 + subFrac * 0.04;
        this.smokePosPool[base + 2] =
          cz - this.wheelFwd.z * rearOffset + this.wheelRight.z * outboardOffset;

        const backDrift = Math.max(2.6, speed * (0.16 + 0.09 * hash));
        const outDrift =
          outboardSign * (isFront ? 0.72 + 0.58 * hash2 : 0.36 + 0.48 * hash2) + (hash - 0.5) * 0.55;
        this.smokeVelPool[base] = -this.wheelFwd.x * backDrift + this.wheelRight.x * outDrift;
        this.smokeVelPool[base + 1] = 0.48 + hash2 * 0.48;
        this.smokeVelPool[base + 2] = -this.wheelFwd.z * backDrift + this.wheelRight.z * outDrift;

        this.smokeAgePool[idx] = subFrac * dt;
        this.smokeLifePool[idx] = 0.52 + 0.32 * hash;
        this.smokeScalePool[idx] = 1.02 + 0.44 * hash2;
        this.smokeSeedBasePool[idx] = (hash * 6.2831853 + hash2 * 3.1415926);
      }
    }

    if (this.activeSmokeCount === 0) {
      this.smokeMesh.count = 0;
      this.smokeMesh.visible = false;
      return;
    }

    for (let idx = 0; idx < this.activeSmokeCount; idx += 1) {
      const base = idx * 3;
      const age = this.smokeAgePool[idx]!;
      const u = Math.min(1, Math.max(0, age / Math.max(1e-4, this.smokeLifePool[idx]!)));
      const s = this.smokeScalePool[idx]! * (0.95 + u * 2.15);

      const vx = this.smokeVelPool[base]!;
      const vy = this.smokeVelPool[base + 1]! * 0.18;
      const vz = this.smokeVelPool[base + 2]!;
      const vLen = Math.hypot(vx, vy, vz);
      if (Number.isFinite(vLen) && vLen > 1e-4) {
        this.puffDir.set(vx / vLen, vy / vLen, vz / vLen);
      } else {
        this.puffDir.set(-this.bodyFwd.x, 0, -this.bodyFwd.z);
      }
      this.puffQuat.setFromUnitVectors(this.xAxis, this.puffDir);

      this.puffPos.set(this.smokePosPool[base]!, this.smokePosPool[base + 1]!, this.smokePosPool[base + 2]!);
      this.puffScale.set(s * 2.05, s * 0.58, s * 1.12);
      this.puffMatrix.compose(this.puffPos, this.puffQuat, this.puffScale);
      this.smokeMesh.setMatrixAt(idx, this.puffMatrix);

      this.smokeColorPool[base] = 0.78 + 0.12 * (1 - u);
      this.smokeColorPool[base + 1] = 0.85 + 0.09 * (1 - u);
      this.smokeColorPool[base + 2] = 0.95 + 0.05 * (1 - u);
      const attack = 0.42 + 0.58 * Math.min(1, u * 8);
      const decay = Math.pow(1 - u, 1.45);
      this.smokeAlphaPool[idx] = 0.22 * attack * decay;
      this.smokeSeedPool[idx] = this.smokeSeedBasePool[idx]! + age * 1.35;
    }

    this.smokeMesh.count = this.activeSmokeCount;
    this.smokeMesh.visible = true;
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    this.smokeColorAttr.needsUpdate = true;
    this.smokeAlphaAttr.needsUpdate = true;
    this.smokeSeedAttr.needsUpdate = true;
  }

  private copySmokePuff(src: number, dst: number): void {
    if (!this.smokePosPool || !this.smokeVelPool || !this.smokeAgePool
        || !this.smokeLifePool || !this.smokeScalePool || !this.smokeSeedBasePool) {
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
    this.smokeSeedBasePool[dst] = this.smokeSeedBasePool[src]!;
  }

  private allocateGpuResources(): void {
    if (this.enabled) return;

    const smokePosPool = new Float32Array(MAX_SMOKE_PUFFS * 3);
    const smokeVelPool = new Float32Array(MAX_SMOKE_PUFFS * 3);
    const smokeAgePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeLifePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeScalePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeSeedBasePool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeColorPool = new Float32Array(MAX_SMOKE_PUFFS * 3);
    const smokeAlphaPool = new Float32Array(MAX_SMOKE_PUFFS);
    const smokeSeedPool = new Float32Array(MAX_SMOKE_PUFFS);

    const smokeGeo = new IcosahedronGeometry(0.24, 2);
    const smokeColorAttr = new InstancedBufferAttribute(smokeColorPool, 3);
    smokeColorAttr.setUsage(DynamicDrawUsage);
    const smokeAlphaAttr = new InstancedBufferAttribute(smokeAlphaPool, 1);
    smokeAlphaAttr.setUsage(DynamicDrawUsage);
    const smokeSeedAttr = new InstancedBufferAttribute(smokeSeedPool, 1);
    smokeSeedAttr.setUsage(DynamicDrawUsage);
    smokeGeo.setAttribute('aSmokeColor', smokeColorAttr);
    smokeGeo.setAttribute('aSmokeAlpha', smokeAlphaAttr);
    smokeGeo.setAttribute('aSmokeSeed', smokeSeedAttr);

    const smokeMat = isolateTransparentMrtNormal(
      new MeshBasicNodeMaterial({
        transparent: true,
        depthWrite: false,
        blending: NormalBlending,
        premultipliedAlpha: false,
        toneMapped: false,
      }),
    );

    const pNorm = normalize(positionLocal);
    const seedNode = attribute('aSmokeSeed', 'float');
    const n1 = sin(pNorm.x.mul(2.8).add(seedNode.mul(3.1)))
      .mul(cos(pNorm.y.mul(5.2).sub(seedNode.mul(2.3))))
      .mul(sin(pNorm.z.mul(5.4).add(seedNode.mul(1.9))));
    const pwX = pNorm.x.add(n1.mul(0.45));
    const pwY = pNorm.y.sub(n1.mul(0.35));
    const pwZ = pNorm.z.add(n1.mul(0.45));
    const n2 = sin(pwX.mul(6.8).sub(seedNode.mul(4.7)))
      .mul(cos(pwZ.mul(9.6).add(seedNode.mul(3.6))))
      .add(cos(pwY.mul(10.2).add(seedNode.mul(2.1))).mul(0.5));
    const n3 = sin(pwX.mul(14.5).add(pwY.mul(15.2)).add(seedNode.mul(6.3)))
      .mul(cos(pwZ.mul(18.4).sub(seedNode.mul(5.1))));
    const swirlDensity = clamp(
      float(0.44).add(n1.mul(0.36)).add(n2.mul(0.24)).add(n3.mul(0.14)),
      0.0,
      1.0,
    );

    const ndotv = clamp(abs(dot(normalView, vec3(0, 0, 1))), 0.0, 1.0);
    const radialSoft = ndotv.mul(ndotv);
    const wispyMask = smoothstep(0.14, 0.88, radialSoft.mul(swirlDensity.mul(0.95).add(0.22)));

    const tslAny = TSL as Record<string, any>;
    const sceneViewPos = tslAny.getViewPosition(
      screenUV,
      viewportDepthTexture(),
      tslAny.cameraProjectionMatrixInverse,
    );
    const depthDeltaMeters = positionView.z.sub(sceneViewPos.z);
    const softDepthFade = smoothstep(
      0.0,
      TIRE_SMOKE_SOFT_DEPTH_RANGE_M,
      clamp(depthDeltaMeters, 0.0, TIRE_SMOKE_SOFT_DEPTH_RANGE_M),
    );

    const volShade = clamp(normalView.y.mul(0.18).add(0.88), 0.72, 1.05);
    const smokeRgb = attribute('aSmokeColor', 'vec3').mul(volShade);
    const smokeAlpha = attribute('aSmokeAlpha', 'float').mul(wispyMask).mul(softDepthFade);
    smokeMat.colorNode = vec4(smokeRgb, smokeAlpha);

    const smokeMesh = new InstancedMesh(smokeGeo, smokeMat, MAX_SMOKE_PUFFS);
    smokeMesh.name = 'fx-tire-smoke';
    smokeMesh.instanceMatrix.setUsage(DynamicDrawUsage);
    smokeMesh.count = 0;
    smokeMesh.visible = false;
    smokeMesh.frustumCulled = false;
    smokeMesh.castShadow = false;
    smokeMesh.receiveShadow = false;
    smokeMesh.renderOrder = 6;

    if (this.tracker) {
      this.tracker.trackGeometry(smokeGeo, 'fx:tireSmoke:geo');
      this.tracker.trackMaterial(smokeMat, 'fx:tireSmoke:mat');
    }

    this.parentGroup.add(smokeMesh);

    this.smokePosPool = smokePosPool;
    this.smokeVelPool = smokeVelPool;
    this.smokeAgePool = smokeAgePool;
    this.smokeLifePool = smokeLifePool;
    this.smokeScalePool = smokeScalePool;
    this.smokeSeedBasePool = smokeSeedBasePool;
    this.smokeColorPool = smokeColorPool;
    this.smokeAlphaPool = smokeAlphaPool;
    this.smokeSeedPool = smokeSeedPool;
    this.smokeColorAttr = smokeColorAttr;
    this.smokeAlphaAttr = smokeAlphaAttr;
    this.smokeSeedAttr = smokeSeedAttr;
    this.smokeGeo = smokeGeo;
    this.smokeMat = smokeMat;
    this.smokeMesh = smokeMesh;

    this.activeSmokeCount = 0;
    this.enabled = true;
  }
}
