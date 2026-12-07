import {
  AdditiveBlending,
  BoxGeometry,
  DynamicDrawUsage,
  InstancedBufferAttribute,
  InstancedMesh,
  Matrix4,
  MeshBasicNodeMaterial,
  Quaternion,
  Vector3,
} from 'three/webgpu';
import type { Group } from 'three/webgpu';
import {
  attribute,
  clamp,
  float,
  mix,
  positionLocal,
  smoothstep,
  vec3,
  vec4,
} from 'three/tsl';
import { isolateTransparentMrtNormal } from '../postprocessing';
import type { CarFxAnchors, LifecycleTrackerLike } from '../types';

export const MAX_SPARKS = 256;
export const SPARK_MIN_SPEED_MPS = 1.0;
export const SPARK_GRAVITY_MPS2 = 9.81;
export const SPARK_BASE_THICKNESS_M = 0.010;
export const SPARK_MIN_ASPECT_RATIO = 8.0;
export const SPARK_MAX_ASPECT_RATIO = 18.0;
export const FRONT_FLOOR_SKID_HALF_Z = 0.42;
export const REAR_DIFFUSER_SKID_HALF_Z = 0.36;
export const FRONT_KEEL_AXLE_THRESHOLD_N = 3000;

/**
 * Deterministic SplitMix32/Mulberry32 step returning a float in `[0, 1)`.
 * Mutates `state[0]` in place to avoid allocations.
 */
function nextDeterministic01(state: Uint32Array): number {
  let z = (state[0]! + 0x6d2b79f5) >>> 0;
  state[0] = z;
  z = Math.imul(z ^ (z >>> 15), z | 1);
  z ^= z + Math.imul(z ^ (z >>> 7), z | 61);
  return ((z ^ (z >>> 14)) >>> 0) / 4294967296;
}

function seedFromSeqAndEmitter(frameSeq: number, emitter: number): number {
  const s = (Math.imul(frameSeq | 0, 73856093) ^ Math.imul((emitter + 1) | 0, 19349663)) >>> 0;
  return s === 0 ? 0x9e3779b9 : s;
}

export interface SkidSparksUpdateInput {
  frameSeq: number;
  dtS: number;
  seekDiscontinuity?: boolean | undefined;
  wheelbase: number;
  bodyPos: readonly [number, number, number];
  bodyQuatWxyz: readonly [number, number, number, number];
  velRoad: readonly [number, number, number];
  rideHeightMm: readonly [number, number];
  bumpF: readonly [number, number, number, number];
  anchors?: CarFxAnchors | undefined;
}

/**
 * R3-4 Bottoming Titanium Skid Sparks (`InstancedMesh`, 1 draw call when active, 0 when silent).
 *
 * Driven strictly read-only by `bump_f[4] > 0`, `ride_height_mm[2]`, and `vel_road[3]`.
 * Uses vehicle-local horizontal basis vectors from `body_quat`, asymmetric 4-corner floor/diffuser
 * skid block mapping (plus front-axle keel block), high-speed velocity-aligned streaked geometry
 * (`8:1 ~ 18:1`), tightened `instancedMesh.count`, and MRT normal isolation.
 */
export class SkidSparksFx {
  private readonly parentGroup: Group;
  private readonly tracker: LifecycleTrackerLike | null;

  private enabled = false;
  private mesh: InstancedMesh | null = null;
  private geometry: BoxGeometry | null = null;
  private material: MeshBasicNodeMaterial | null = null;
  private colorAttr: InstancedBufferAttribute | null = null;
  private alphaAttr: InstancedBufferAttribute | null = null;

  private posPool: Float32Array | null = null;
  private velPool: Float32Array | null = null;
  private agePool: Float32Array | null = null;
  private lifePool: Float32Array | null = null;
  private colorPool: Float32Array | null = null;
  private alphaPool: Float32Array | null = null;

  private activeCount = 0;
  private overwriteCursor = 0;
  private lastFrameSeq = -1;
  // Per-emitter rate accumulators: 0=FL floor, 1=FR floor, 2=RL diffuser, 3=RR diffuser, 4=front keel
  private readonly emitAccum = new Float32Array(5);

  private readonly rngState = new Uint32Array(1);
  private readonly bodyQuat = new Quaternion();
  private readonly bodyPosVec = new Vector3();
  private readonly bodyFwd = new Vector3(1, 0, 0);
  private readonly bodyRight = new Vector3(0, 0, 1);
  private readonly spawnOrigin = new Vector3();
  private readonly sparkDir = new Vector3();
  private readonly sparkQuat = new Quaternion();
  private readonly sparkScale = new Vector3();
  private readonly sparkPos = new Vector3();
  private readonly sparkMatrix = new Matrix4();
  private readonly xAxis = new Vector3(1, 0, 0);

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

  getActiveSparks(): number {
    return this.activeCount;
  }

  getActivePassCount(): number {
    return this.enabled && this.mesh !== null ? 1 : 0;
  }

  getActiveDrawCalls(): number {
    return this.enabled && this.mesh !== null && this.mesh.visible && this.activeCount > 0 ? 1 : 0;
  }

  getMesh(): InstancedMesh | null {
    return this.mesh;
  }

  setEnabled(next: boolean): void {
    if (next === this.enabled) return;
    if (next) {
      this.allocateGpuResources();
    } else {
      this.dispose();
    }
  }

  update(input: SkidSparksUpdateInput): void {
    if (!this.enabled || !this.mesh || !this.posPool || !this.velPool
        || !this.agePool || !this.lifePool || !this.colorPool || !this.alphaPool
        || !this.colorAttr || !this.alphaAttr) {
      this.activeCount = 0;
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

    // Strict simDt === 0 freeze gating (R3-F13): zero aging, zero emission, zero decay.
    if (dt <= 0) {
      this.mesh.count = this.activeCount;
      this.mesh.visible = this.activeCount > 0;
      return;
    }

    // 1. Advance existing ballistic particles and compact dead ones via O(1) swap-with-last.
    let i = 0;
    while (i < this.activeCount) {
      const nextAge = this.agePool[i]! + dt;
      const life = this.lifePool[i]!;
      if (nextAge >= life) {
        const last = this.activeCount - 1;
        if (i !== last) {
          this.copyParticle(last, i);
        }
        this.activeCount = last;
        continue;
      }

      this.agePool[i] = nextAge;
      const base = i * 3;
      let px = this.posPool[base]! + this.velPool[base]! * dt;
      let py = this.posPool[base + 1]! + this.velPool[base + 1]! * dt;
      let pz = this.posPool[base + 2]! + this.velPool[base + 2]! * dt;

      let vx = this.velPool[base]!;
      let vy = this.velPool[base + 1]! - SPARK_GRAVITY_MPS2 * dt;
      let vz = this.velPool[base + 2]!;

      if (py < 0.004) {
        py = 0.004;
        if (vy < 0) {
          // Micro-gravity elastic asphalt bounce with slight tangential grazing drag.
          vy = -vy * 0.42;
          vx *= 0.90;
          vz *= 0.90;
        }
      }

      this.posPool[base] = px;
      this.posPool[base + 1] = py;
      this.posPool[base + 2] = pz;
      this.velPool[base] = vx;
      this.velPool[base + 1] = vy;
      this.velPool[base + 2] = vz;
      i += 1;
    }

    // 2. Spawn new titanium sparks only when moving and bottoming out (bump_f > 0).
    const speed = Math.hypot(input.velRoad[0], input.velRoad[2]);
    if (speed > SPARK_MIN_SPEED_MPS) {
      this.bodyPosVec.set(input.bodyPos[0], input.bodyPos[1], input.bodyPos[2]);
      // Contract §4.1: bodyQuat is [w, x, y, z]; Three.js Quaternion is (x, y, z, w).
      this.bodyQuat.set(
        input.bodyQuatWxyz[1],
        input.bodyQuatWxyz[2],
        input.bodyQuatWxyz[3],
        input.bodyQuatWxyz[0],
      );
      if (this.bodyQuat.lengthSq() > 1e-12) {
        this.bodyQuat.normalize();
      } else {
        this.bodyQuat.identity();
      }

      // Extract horizontal vehicle-local unit basis (fwd = +X, right = +Z in local frame).
      this.bodyFwd.set(1, 0, 0).applyQuaternion(this.bodyQuat);
      this.bodyFwd.y = 0;
      if (this.bodyFwd.lengthSq() > 1e-8) {
        this.bodyFwd.normalize();
      } else {
        this.bodyFwd.set(1, 0, 0);
      }
      this.bodyRight.set(-this.bodyFwd.z, 0, this.bodyFwd.x);

      const latSpeed = input.velRoad[0] * this.bodyRight.x + input.velRoad[2] * this.bodyRight.z;

      const xF = input.wheelbase * 0.5;
      const xR = -xF;
      const skidBlocks = input.anchors?.skidBlocks;
      const keelX = skidBlocks && skidBlocks.length > 0 ? skidBlocks[0]![0] : xF - 0.56;
      const keelY = skidBlocks && skidBlocks.length > 0 ? skidBlocks[0]![1] : 0.025;
      const frontFloorX = skidBlocks && skidBlocks.length > 1 ? skidBlocks[1]![0] : xF - 1.38;
      const frontFloorY = skidBlocks && skidBlocks.length > 1 ? skidBlocks[1]![1] : 0.028;
      const rearDiffX = skidBlocks && skidBlocks.length > 3 ? skidBlocks[3]![0] : xR + 0.50;
      const rearDiffY = skidBlocks && skidBlocks.length > 3 ? skidBlocks[3]![1] : 0.032;

      const speedRatio = Math.min(1.5, Math.max(0.25, speed / 60));

      // 4 corners: FL/FR map to front-left/front-right floor leading-edge skid blocks;
      // RL/RR map to rear-left/rear-right diffuser skid blocks for asymmetric single-side kerbs.
      for (let corner = 0; corner < 4; corner += 1) {
        const bumpN = input.bumpF[corner] ?? 0;
        if (!(Number.isFinite(bumpN) && bumpN > 0)) {
          this.emitAccum[corner] = 0;
          continue;
        }

        const isFront = corner < 2;
        const sideSign = corner % 2 === 0 ? -1 : 1;
        const localX = isFront ? frontFloorX : rearDiffX;
        const localY = isFront ? frontFloorY : rearDiffY;
        const localZ = sideSign * (isFront ? FRONT_FLOOR_SKID_HALF_Z : REAR_DIFFUSER_SKID_HALF_Z);
        const rhMm = isFront ? input.rideHeightMm[0] : input.rideHeightMm[1];

        this.spawnEmitterBurst(
          corner,
          input.frameSeq,
          dt,
          bumpN,
          rhMm,
          speed,
          speedRatio,
          latSpeed,
          localX,
          localY,
          localZ,
          sideSign,
        );
      }

      // 5th emitter: center-front keel block uses front-axle symmetric threshold so single-side
      // kerb impacts remain strictly asymmetric while full-front compression sparks the keel.
      const bumpFL = input.bumpF[0] ?? 0;
      const bumpFR = input.bumpF[1] ?? 0;
      const frontAxleSum = (Number.isFinite(bumpFL) ? bumpFL : 0) + (Number.isFinite(bumpFR) ? bumpFR : 0);
      if (bumpFL > 0 && bumpFR > 0 && frontAxleSum >= FRONT_KEEL_AXLE_THRESHOLD_N) {
        this.spawnEmitterBurst(
          4,
          input.frameSeq,
          dt,
          frontAxleSum * 0.5,
          input.rideHeightMm[0],
          speed,
          speedRatio,
          latSpeed,
          keelX,
          keelY,
          0,
          0,
        );
      } else {
        this.emitAccum[4] = 0;
      }
    } else {
      this.emitAccum.fill(0);
    }

    // 3. Tighten InstancedMesh.count to activeCount and hide mesh when empty.
    if (this.activeCount === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }

    for (let idx = 0; idx < this.activeCount; idx += 1) {
      const base = idx * 3;
      const vx = this.velPool[base]!;
      const vy = this.velPool[base + 1]!;
      const vz = this.velPool[base + 2]!;
      const vMag = Math.hypot(vx, vy, vz);

      const u = Math.min(1, Math.max(0, this.agePool[idx]! / Math.max(1e-4, this.lifePool[idx]!)));
      const invU = 1 - u;

      const widthScale = 0.78 + 0.36 * invU;
      const worldWidth = SPARK_BASE_THICKNESS_M * widthScale;
      const minLen = worldWidth * SPARK_MIN_ASPECT_RATIO;
      const maxLen = worldWidth * SPARK_MAX_ASPECT_RATIO;
      const streakLen = Math.min(maxLen, Math.max(minLen, vMag * 0.0095));

      this.sparkPos.set(this.posPool[base]!, this.posPool[base + 1]!, this.posPool[base + 2]!);
      if (vMag > 1e-4) {
        this.sparkDir.set(vx / vMag, vy / vMag, vz / vMag);
      } else {
        this.sparkDir.set(-this.bodyFwd.x, 0, -this.bodyFwd.z);
      }
      this.sparkQuat.setFromUnitVectors(this.xAxis, this.sparkDir);
      this.sparkScale.set(streakLen, widthScale, widthScale);
      this.sparkMatrix.compose(this.sparkPos, this.sparkQuat, this.sparkScale);
      this.mesh.setMatrixAt(idx, this.sparkMatrix);

      // Titanium white-hot golden core (>2.5 HDR) -> amber -> ember orange-red cooling tail.
      this.colorPool[base] = 5.4 * invU + 1.2;
      this.colorPool[base + 1] = (3.8 * invU * invU + 0.36) * invU;
      this.colorPool[base + 2] = 2.1 * Math.pow(invU, 2.4);
      this.alphaPool[idx] = Math.min(1, invU * invU * 0.96 + 0.04);
    }

    this.mesh.count = this.activeCount;
    this.mesh.visible = true;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
  }

  reset(): void {
    this.activeCount = 0;
    this.overwriteCursor = 0;
    this.lastFrameSeq = -1;
    this.emitAccum.fill(0);
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  dispose(): void {
    this.enabled = false;
    this.activeCount = 0;
    this.overwriteCursor = 0;
    this.lastFrameSeq = -1;
    this.emitAccum.fill(0);

    if (this.mesh) {
      this.parentGroup.remove(this.mesh);
      this.mesh.dispose();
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

    this.colorAttr = null;
    this.alphaAttr = null;
    this.posPool = null;
    this.velPool = null;
    this.agePool = null;
    this.lifePool = null;
    this.colorPool = null;
    this.alphaPool = null;
  }

  private spawnEmitterBurst(
    emitterIndex: number,
    frameSeq: number,
    dt: number,
    bumpN: number,
    rideHeightMm: number,
    speed: number,
    speedRatio: number,
    latSpeed: number,
    localX: number,
    localY: number,
    localZ: number,
    sideSign: number,
  ): void {
    if (!this.posPool || !this.velPool || !this.agePool || !this.lifePool) return;

    const rhBoost = Number.isFinite(rideHeightMm) && rideHeightMm < 35 ? 1.35 : 1.0;
    const loadRatio = Math.min(1.0, Math.max(0.15, bumpN / 9000));
    const emitterScale = emitterIndex === 4 ? 0.55 : 1.0;
    const rateHz = Math.max(160, loadRatio * speedRatio * rhBoost * 580) * emitterScale;

    this.emitAccum[emitterIndex]! += dt * rateHz;
    const spawnCount = Math.min(24, Math.floor(this.emitAccum[emitterIndex]!));
    if (spawnCount <= 0) return;
    this.emitAccum[emitterIndex]! -= spawnCount;

    this.spawnOrigin.set(localX, localY, localZ).applyQuaternion(this.bodyQuat).add(this.bodyPosVec);
    this.rngState[0] = seedFromSeqAndEmitter(frameSeq, emitterIndex);

    for (let s = 0; s < spawnCount; s += 1) {
      let idx: number;
      if (this.activeCount < MAX_SPARKS) {
        idx = this.activeCount;
        this.activeCount += 1;
      } else {
        idx = this.overwriteCursor % MAX_SPARKS;
        this.overwriteCursor += 1;
      }

      const r0 = nextDeterministic01(this.rngState);
      const r1 = nextDeterministic01(this.rngState);
      const r2 = nextDeterministic01(this.rngState);
      const r3 = nextDeterministic01(this.rngState);

      const jitterFwd = (r0 - 0.5) * 0.14;
      const jitterLat = (r1 - 0.5) * 0.12;
      const base = idx * 3;
      this.posPool[base] =
        this.spawnOrigin.x + this.bodyFwd.x * jitterFwd + this.bodyRight.x * jitterLat;
      this.posPool[base + 1] = Math.max(0.016, this.spawnOrigin.y + 0.012);
      this.posPool[base + 2] =
        this.spawnOrigin.z + this.bodyFwd.z * jitterFwd + this.bodyRight.z * jitterLat;

      // High-speed rearward velocity strictly aligned along vehicle-local -bodyFwd with subtle lateral fan.
      const backSpeed = Math.max(8.5, speed * (0.24 + 0.22 * r2));
      const sideBias = sideSign * (0.35 + 1.05 * r1);
      const latVel = sideBias + (r0 - 0.5) * 3.0 - latSpeed * 0.10;
      this.velPool[base] = -this.bodyFwd.x * backSpeed + this.bodyRight.x * latVel;
      this.velPool[base + 1] = 0.65 + r3 * 2.15;
      this.velPool[base + 2] = -this.bodyFwd.z * backSpeed + this.bodyRight.z * latVel;

      this.agePool[idx] = 0;
      this.lifePool[idx] = 0.14 + 0.18 * r2;
    }
  }

  private copyParticle(src: number, dst: number): void {
    if (!this.posPool || !this.velPool || !this.agePool || !this.lifePool) return;
    const s3 = src * 3;
    const d3 = dst * 3;
    this.posPool[d3] = this.posPool[s3]!;
    this.posPool[d3 + 1] = this.posPool[s3 + 1]!;
    this.posPool[d3 + 2] = this.posPool[s3 + 2]!;
    this.velPool[d3] = this.velPool[s3]!;
    this.velPool[d3 + 1] = this.velPool[s3 + 1]!;
    this.velPool[d3 + 2] = this.velPool[s3 + 2]!;
    this.agePool[dst] = this.agePool[src]!;
    this.lifePool[dst] = this.lifePool[src]!;
  }

  private allocateGpuResources(): void {
    if (this.enabled) return;

    const posPool = new Float32Array(MAX_SPARKS * 3);
    const velPool = new Float32Array(MAX_SPARKS * 3);
    const agePool = new Float32Array(MAX_SPARKS);
    const lifePool = new Float32Array(MAX_SPARKS);
    const colorPool = new Float32Array(MAX_SPARKS * 3);
    const alphaPool = new Float32Array(MAX_SPARKS);

    const geometry = new BoxGeometry(1, SPARK_BASE_THICKNESS_M, SPARK_BASE_THICKNESS_M);
    const colorAttr = new InstancedBufferAttribute(colorPool, 3);
    colorAttr.setUsage(DynamicDrawUsage);
    const alphaAttr = new InstancedBufferAttribute(alphaPool, 1);
    alphaAttr.setUsage(DynamicDrawUsage);
    geometry.setAttribute('aSparkColor', colorAttr);
    geometry.setAttribute('aSparkAlpha', alphaAttr);

    const material = isolateTransparentMrtNormal(
      new MeshBasicNodeMaterial({
        transparent: true,
        depthWrite: false,
        blending: AdditiveBlending,
        premultipliedAlpha: false,
        toneMapped: false,
      }),
    );

    // Along-streak thermal gradient: bright golden-white core at leading velocity tip (x=+0.5)
    // tapering to ember orange-red at the trailing tail (x=-0.5).
    const along = clamp(positionLocal.x.add(0.5), 0.0, 1.0);
    const headCore = smoothstep(0.45, 0.95, along);
    const tailTint = mix(vec3(1.0, 0.24, 0.03), vec3(1.0, 0.96, 0.85), smoothstep(0.05, 0.78, along));
    const sparkColor = attribute('aSparkColor', 'vec3')
      .mul(tailTint)
      .mul(float(0.55).add(headCore.mul(0.85)));
    const tailFade = smoothstep(0.0, 0.55, along).mul(
      float(1.0).sub(smoothstep(0.92, 1.0, along).mul(0.25)),
    );
    const sparkAlpha = attribute('aSparkAlpha', 'float').mul(tailFade);
    material.colorNode = vec4(sparkColor, sparkAlpha);

    const mesh = new InstancedMesh(geometry, material, MAX_SPARKS);
    mesh.name = 'fx-skid-sparks';
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 8;

    if (this.tracker) {
      this.tracker.trackGeometry(geometry, 'fx:skidSparks:geo');
      this.tracker.trackMaterial(material, 'fx:skidSparks:mat');
    }

    this.parentGroup.add(mesh);

    this.posPool = posPool;
    this.velPool = velPool;
    this.agePool = agePool;
    this.lifePool = lifePool;
    this.colorPool = colorPool;
    this.alphaPool = alphaPool;
    this.colorAttr = colorAttr;
    this.alphaAttr = alphaAttr;
    this.geometry = geometry;
    this.material = material;
    this.mesh = mesh;
    this.activeCount = 0;
    this.enabled = true;
  }
}
