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
import { attribute, mrt, vec3, vec4 } from 'three/tsl';
import type { CarFxAnchors, LifecycleTrackerLike } from '../types';

export const MAX_SPARKS = 256;
export const SPARK_MIN_SPEED_MPS = 1.0;
export const SPARK_GRAVITY_MPS2 = 9.81;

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

function seedFromSeqAndCorner(frameSeq: number, corner: number): number {
  const s = (Math.imul(frameSeq | 0, 73856093) ^ Math.imul((corner + 1) | 0, 19349663)) >>> 0;
  return s === 0 ? 0x9e3779b9 : s;
}

export interface SkidSparksUpdateInput {
  frameSeq: number;
  dtS: number;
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
 * Pre-allocates all TypedArrays and GPU buffers lazily when enabled, and disposes immediately
 * when toggled off.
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

  private readonly rngState = new Uint32Array(1);
  private readonly bodyQuat = new Quaternion();
  private readonly bodyPosVec = new Vector3();
  private readonly spawnOrigin = new Vector3();
  private readonly sparkDir = new Vector3();
  private readonly sparkQuat = new Quaternion();
  private readonly sparkScale = new Vector3();
  private readonly sparkPos = new Vector3();
  private readonly sparkMatrix = new Matrix4();
  private readonly zeroMatrix = new Matrix4().makeScale(0, 0, 0);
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

    if (this.lastFrameSeq >= 0 && input.frameSeq < this.lastFrameSeq) {
      this.reset();
    }
    this.lastFrameSeq = input.frameSeq;

    const dt = Number.isFinite(input.dtS) && input.dtS > 0 ? Math.min(input.dtS, 0.05) : 0;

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
          vy = -vy * 0.35;
          vx *= 0.86;
          vz *= 0.86;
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

      const xF = input.wheelbase * 0.5;
      const xR = -xF;
      const skidBlocks = input.anchors?.skidBlocks;

      for (let corner = 0; corner < 4; corner += 1) {
        const bumpN = input.bumpF[corner] ?? 0;
        if (!(Number.isFinite(bumpN) && bumpN > 0)) continue;

        const isFront = corner < 2;
        const rhMm = isFront ? input.rideHeightMm[0] : input.rideHeightMm[1];
        const rhBoost = Number.isFinite(rhMm) && rhMm < 35 ? 1.35 : 1.0;
        const loadRatio = Math.min(1.0, Math.max(0.15, bumpN / 9000));
        const speedRatio = Math.min(1.5, Math.max(0.25, speed / 60));
        const spawnCount = Math.min(
          14,
          Math.max(3, Math.round(loadRatio * speedRatio * rhBoost * 10)),
        );

        // Choose corresponding skid plate anchor in body frame.
        if (skidBlocks && skidBlocks.length > 0) {
          const anchorIdx = isFront
            ? Math.min(corner, skidBlocks.length - 1)
            : Math.min(2 + (corner - 2), skidBlocks.length - 1);
          const block = skidBlocks[anchorIdx]!;
          this.spawnOrigin.set(block[0], block[1], block[2] + (corner % 2 === 0 ? -0.025 : 0.025));
        } else {
          const defaultX = isFront
            ? (corner === 0 ? xF - 0.56 : xF - 1.38)
            : (corner === 2 ? xR + 1.12 : xR + 0.50);
          this.spawnOrigin.set(defaultX, 0.025, corner % 2 === 0 ? -0.03 : 0.03);
        }

        this.spawnOrigin.applyQuaternion(this.bodyQuat).add(this.bodyPosVec);
        this.rngState[0] = seedFromSeqAndCorner(input.frameSeq, corner);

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

          const base = idx * 3;
          this.posPool[base] = this.spawnOrigin.x + (r0 - 0.5) * 0.16;
          this.posPool[base + 1] = Math.max(0.025, this.spawnOrigin.y + 0.02);
          this.posPool[base + 2] = this.spawnOrigin.z + (r1 - 0.5) * 0.42;

          // Ballistic velocity opposite car motion + upward & wide lateral scatter clear of diffuser.
          const trailScale = 0.03 + 0.10 * r2;
          this.velPool[base] = -input.velRoad[0] * trailScale + (r0 - 0.5) * 5.5;
          this.velPool[base + 1] = 1.15 + r3 * 3.4;
          this.velPool[base + 2] = -input.velRoad[2] * trailScale + (r1 - 0.5) * 10.5;

          this.agePool[idx] = 0;
          this.lifePool[idx] = 0.14 + 0.18 * r2;
        }
      }
    }

    // 3. Upload active instances and hide mesh completely when 0 active sparks.
    if (this.activeCount === 0) {
      this.mesh.visible = false;
      return;
    }

    for (let idx = 0; idx < this.activeCount; idx += 1) {
      const base = idx * 3;
      const vx = this.velPool[base]!;
      const vy = this.velPool[base + 1]!;
      const vz = this.velPool[base + 2]!;
      const vMag = Math.hypot(vx, vy, vz);
      const streakLen = Math.min(0.48, Math.max(0.055, vMag * 0.014));

      this.sparkPos.set(this.posPool[base]!, this.posPool[base + 1]!, this.posPool[base + 2]!);
      if (vMag > 1e-4) {
        this.sparkDir.set(vx / vMag, vy / vMag, vz / vMag);
      } else {
        this.sparkDir.set(-1, 0, 0);
      }
      this.sparkQuat.setFromUnitVectors(this.xAxis, this.sparkDir);
      this.sparkScale.set(streakLen, 1, 1);
      this.sparkMatrix.compose(this.sparkPos, this.sparkQuat, this.sparkScale);
      this.mesh.setMatrixAt(idx, this.sparkMatrix);

      const u = Math.min(1, Math.max(0, this.agePool[idx]! / Math.max(1e-4, this.lifePool[idx]!)));
      const invU = 1 - u;
      // Titanium white-hot -> amber -> ember orange-red fade.
      this.colorPool[base] = 4.2 * invU + 0.8;
      this.colorPool[base + 1] = (2.8 * invU * invU + 0.32) * invU;
      this.colorPool[base + 2] = 1.6 * Math.pow(invU, 2.8);
      this.alphaPool[idx] = Math.min(1, invU * invU * 0.96 + 0.04);
    }

    for (let idx = this.activeCount; idx < MAX_SPARKS; idx += 1) {
      this.mesh.setMatrixAt(idx, this.zeroMatrix);
      this.alphaPool[idx] = 0;
    }

    this.mesh.visible = true;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
  }

  reset(): void {
    this.activeCount = 0;
    this.overwriteCursor = 0;
    this.lastFrameSeq = -1;
    if (this.mesh) {
      for (let idx = 0; idx < MAX_SPARKS; idx += 1) {
        this.mesh.setMatrixAt(idx, this.zeroMatrix);
      }
      this.mesh.instanceMatrix.needsUpdate = true;
      this.mesh.visible = false;
    }
  }

  dispose(): void {
    this.enabled = false;
    this.activeCount = 0;
    this.overwriteCursor = 0;
    this.lastFrameSeq = -1;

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

    const geometry = new BoxGeometry(1, 0.022, 0.022);
    const colorAttr = new InstancedBufferAttribute(colorPool, 3);
    colorAttr.setUsage(DynamicDrawUsage);
    const alphaAttr = new InstancedBufferAttribute(alphaPool, 1);
    alphaAttr.setUsage(DynamicDrawUsage);
    geometry.setAttribute('aSparkColor', colorAttr);
    geometry.setAttribute('aSparkAlpha', alphaAttr);

    const material = new MeshBasicNodeMaterial({
      transparent: true,
      depthWrite: false,
      blending: AdditiveBlending,
      premultipliedAlpha: false,
      toneMapped: false,
    });
    const baseSetup = material.setup.bind(material);
    material.setup = (builder: any): any => {
      const hasNormalMrt = Boolean(builder?.renderer?.getMRT?.()?.has?.('normal'));
      material.mrtNode = hasNormalMrt ? mrt({ normal: vec3(0, 0, 0) }) : null;
      return baseSetup(builder);
    };
    const sparkAlpha = attribute('aSparkAlpha', 'float');
    const sparkColor = attribute('aSparkColor', 'vec3');
    material.colorNode = vec4(sparkColor, sparkAlpha);

    const mesh = new InstancedMesh(geometry, material, MAX_SPARKS);
    mesh.name = 'fx-skid-sparks';
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    for (let idx = 0; idx < MAX_SPARKS; idx += 1) {
      mesh.setMatrixAt(idx, this.zeroMatrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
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
