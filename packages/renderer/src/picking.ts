import { Matrix4, Vector3 } from 'three/webgpu';
import type {
  SubsystemId,
  TrackGeometrySnapshot,
} from '@fs01/protocol';

export const SUBSYSTEM_OBB_COUNT = 17;

export interface SubsystemObb {
  readonly id: string;
  readonly subsystemId: SubsystemId;
  readonly center: [number, number, number];
  readonly halfExtents: [number, number, number];
  readonly priority: number;
  readonly internal: boolean;
}

export interface SubsystemPickHit {
  readonly obbId: string;
  readonly subsystemId: SubsystemId;
  readonly distance: number;
}

export interface PickingStats {
  readonly obbCount: number;
  readonly subsystemCount: number;
  readonly raycasterCalls: number;
}

export function buildSubsystemObbs(
  snapshot: TrackGeometrySnapshot,
  target?: SubsystemObb[],
): SubsystemObb[] {
  const dims = snapshot.dims;
  const setup = snapshot.setup;
  const corners = snapshot.corners;
  const frontCart = snapshot.cartridges[0];
  const rearCart = snapshot.cartridges[1];

  const wb = dims.wheelbase;
  const tf = dims.trackFront;
  const tr = dims.trackRear;
  const xF = dims.frontAxleX;
  const xR = dims.rearAxleX;
  const xMid = 0.5 * (xF + xR);
  const R = dims.wheelRadius;
  const twF = dims.tireWidthF;
  const twR = dims.tireWidthR;
  const zF = tf * 0.5;

  const frontWeightFrac = Math.max(0.3, Math.min(0.7, setup.frontWeightPct / 100));
  const cgX = xR + wb * frontWeightFrac;
  const cgY = Math.max(0.18, Math.min(0.65, setup.cgHeight));
  const cgZ = Math.max(-0.25, Math.min(0.25, setup.cgLateral));

  const flHub = corners[0].restHubCenter;
  const frHub = corners[1].restHubCenter;
  const rlHub = corners[2].restHubCenter;
  const rrHub = corners[3].restHubCenter;

  const defs: readonly [
    string,
    SubsystemId,
    [number, number, number],
    [number, number, number],
    number,
    boolean,
  ][] = [
    ['chassis-monocoque-drivetrain', 'chassisAndDrivetrain', [xMid, 0.46, 0.0], [wb * 0.46, 0.34, 0.38], 1, false],

    [
      'front-torsion-assembly',
      'frontTorsion',
      [frontCart.boxCenter[0], frontCart.boxCenter[1], frontCart.boxCenter[2]],
      [0.044, 0.085, Math.max(0.12, frontCart.boxHalfWidthZ + 0.058)],
      4,
      true,
    ],

    [
      'rear-torsion-assembly',
      'rearTorsion',
      [rearCart.boxCenter[0], rearCart.boxCenter[1], rearCart.boxCenter[2]],
      [0.075, 0.085, Math.max(0.10, rearCart.boxHalfWidthZ + 0.058)],
      4,
      true,
    ],

    [
      'front-arb-assembly',
      'frontArb',
      [frontCart.arbBarCenter[0], frontCart.arbBarCenter[1], frontCart.arbBarCenter[2]],
      [0.042, 0.075, Math.max(0.10, frontCart.arbArmZ + 0.064)],
      4,
      true,
    ],

    [
      'rear-arb-assembly',
      'rearArb',
      [rearCart.arbBarCenter[0], rearCart.arbBarCenter[1], rearCart.arbBarCenter[2]],
      [0.075, 0.075, Math.max(0.09, rearCart.arbArmZ + 0.06)],
      4,
      true,
    ],

    [
      'front-damper-fl',
      'frontDamper',
      [frontCart.damperMidpointLeft[0], frontCart.damperMidpointLeft[1], frontCart.damperMidpointLeft[2]],
      [0.20, 0.06, 0.05],
      4,
      true,
    ],
    [
      'front-damper-fr',
      'frontDamper',
      [frontCart.damperMidpointRight[0], frontCart.damperMidpointRight[1], frontCart.damperMidpointRight[2]],
      [0.20, 0.06, 0.05],
      4,
      true,
    ],

    [
      'rear-damper-rl',
      'rearDamper',
      [rearCart.damperMidpointLeft[0], rearCart.damperMidpointLeft[1], rearCart.damperMidpointLeft[2]],
      [0.16, 0.06, 0.045],
      4,
      true,
    ],
    [
      'rear-damper-rr',
      'rearDamper',
      [rearCart.damperMidpointRight[0], rearCart.damperMidpointRight[1], rearCart.damperMidpointRight[2]],
      [0.16, 0.06, 0.045],
      4,
      true,
    ],

    ['ride-floor-plank', 'rideAndBumpStop', [xMid - 0.05, 0.08, 0.0], [wb * 0.44, 0.075, Math.max(tf, tr) * 0.44], 2, false],

    ['aero-front-wing', 'aeroWings', [xF + 0.68, 0.19, 0.0], [0.34, 0.16, Math.max(0.86, zF + 0.12)], 3, false],
    ['aero-rear-wing', 'aeroWings', [xR - 0.56, 0.78, 0.0], [0.30, 0.24, 0.56], 3, false],

    ['mass-cg-fuel-cell', 'massAndCg', [cgX, cgY + 0.08, cgZ], [0.26, 0.16, 0.22], 3, true],

    ['brakes-tires-fl', 'brakesAndTires', [flHub[0], flHub[1], flHub[2]], [R * 1.04, R * 1.04, twF * 0.55], 3, false],
    ['brakes-tires-fr', 'brakesAndTires', [frHub[0], frHub[1], frHub[2]], [R * 1.04, R * 1.04, twF * 0.55], 3, false],
    ['brakes-tires-rl', 'brakesAndTires', [rlHub[0], rlHub[1], rlHub[2]], [R * 1.04, R * 1.04, twR * 0.55], 3, false],
    ['brakes-tires-rr', 'brakesAndTires', [rrHub[0], rrHub[1], rrHub[2]], [R * 1.04, R * 1.04, twR * 0.55], 3, false],
  ];

  if (target && target.length === SUBSYSTEM_OBB_COUNT) {
    for (let i = 0; i < SUBSYSTEM_OBB_COUNT; i += 1) {
      const d = defs[i]!;
      const obb = target[i]!;
      obb.center[0] = d[2][0];
      obb.center[1] = d[2][1];
      obb.center[2] = d[2][2];
      obb.halfExtents[0] = d[3][0];
      obb.halfExtents[1] = d[3][1];
      obb.halfExtents[2] = d[3][2];
    }
    return target;
  }

  return defs.map(([id, subsystemId, center, halfExtents, priority, internal]) => ({
    id,
    subsystemId,
    center: [center[0], center[1], center[2]],
    halfExtents: [halfExtents[0], halfExtents[1], halfExtents[2]],
    priority,
    internal,
  }));
}

export function intersectRayAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
): number | null {
  let tMin = -Infinity;
  let tMax = Infinity;

  const minX = cx - hx;
  const maxX = cx + hx;
  if (Math.abs(dx) < 1e-10) {
    if (ox < minX || ox > maxX) return null;
  } else {
    const inv = 1 / dx;
    let t0 = (minX - ox) * inv;
    let t1 = (maxX - ox) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return null;
  }

  const minY = cy - hy;
  const maxY = cy + hy;
  if (Math.abs(dy) < 1e-10) {
    if (oy < minY || oy > maxY) return null;
  } else {
    const inv = 1 / dy;
    let t0 = (minY - oy) * inv;
    let t1 = (maxY - oy) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return null;
  }

  const minZ = cz - hz;
  const maxZ = cz + hz;
  if (Math.abs(dz) < 1e-10) {
    if (oz < minZ || oz > maxZ) return null;
  } else {
    const inv = 1 / dz;
    let t0 = (minZ - oz) * inv;
    let t1 = (maxZ - oz) * inv;
    if (t0 > t1) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }
    if (t0 > tMin) tMin = t0;
    if (t1 < tMax) tMax = t1;
    if (tMin > tMax) return null;
  }

  if (tMax < 0) return null;
  return tMin >= 0 ? tMin : tMax;
}

export class AnalyticSubsystemPicker {
  private readonly obbs: SubsystemObb[];
  private readonly invChassisMatrix = new Matrix4();
  private readonly worldOrigin = new Vector3();
  private readonly worldFar = new Vector3();
  private readonly worldDir = new Vector3();
  private readonly localOrigin = new Vector3();
  private readonly localEnd = new Vector3();
  private readonly localDir = new Vector3();
  private hoveredSubsystem: SubsystemId | null = null;
  private selectedSubsystem: SubsystemId | null = null;
  private readonly raycasterCalls = 0;

  constructor(snapshot: TrackGeometrySnapshot) {
    this.obbs = buildSubsystemObbs(snapshot);
  }

  updateFromSnapshot(snapshot: TrackGeometrySnapshot): void {
    buildSubsystemObbs(snapshot, this.obbs);
  }

  getObbs(): readonly SubsystemObb[] {
    return this.obbs;
  }

  getHoveredSubsystem(): SubsystemId | null {
    return this.hoveredSubsystem;
  }

  getSelectedSubsystem(): SubsystemId | null {
    return this.selectedSubsystem;
  }

  getStats(): PickingStats {
    const unique = new Set<SubsystemId>();
    for (const obb of this.obbs) unique.add(obb.subsystemId);
    return {
      obbCount: this.obbs.length,
      subsystemCount: unique.size,
      raycasterCalls: this.raycasterCalls,
    };
  }

  private buildWorldRay(
    viewportX: number,
    viewportY: number,
    viewportWidth: number,
    viewportHeight: number,
    camera: any,
  ): boolean {
    if (
      !camera ||
      !Number.isFinite(viewportX) ||
      !Number.isFinite(viewportY) ||
      !Number.isFinite(viewportWidth) ||
      !Number.isFinite(viewportHeight) ||
      viewportWidth <= 0 ||
      viewportHeight <= 0 ||
      viewportX < 0 ||
      viewportX > viewportWidth ||
      viewportY < 0 ||
      viewportY > viewportHeight
    ) {
      return false;
    }

    camera.updateMatrixWorld?.();
    const ndcX = (viewportX / viewportWidth) * 2 - 1;
    const ndcY = 1 - (viewportY / viewportHeight) * 2;

    if (camera.isOrthographicCamera) {
      const isWebGpu = camera.coordinateSystem === 2001;
      const isReversed = Boolean(camera.reversedDepth || camera._reversedDepth);
      const nearNdcZ = isReversed ? 1 : isWebGpu ? 0 : -1;
      const farNdcZ = isReversed ? (isWebGpu ? 0 : -1) : 1;
      this.worldOrigin.set(ndcX, ndcY, nearNdcZ).unproject(camera);
      this.worldFar.set(ndcX, ndcY, farNdcZ).unproject(camera);
      this.worldDir.subVectors(this.worldFar, this.worldOrigin);
    } else {
      this.worldOrigin.setFromMatrixPosition(camera.matrixWorld);
      this.worldFar.set(ndcX, ndcY, 0.5).unproject(camera);
      this.worldDir.subVectors(this.worldFar, this.worldOrigin);
    }

    const lenSq = this.worldDir.lengthSq();
    if (!Number.isFinite(lenSq) || lenSq < 1e-12) return false;
    this.worldDir.multiplyScalar(1 / Math.sqrt(lenSq));
    return true;
  }

  raycastDetailed(
    viewportX: number,
    viewportY: number,
    viewportWidth: number,
    viewportHeight: number,
    camera: any,
    chassisMatrixWorld: Matrix4,
    xrayActive = false,
  ): SubsystemPickHit | null {
    if (!this.buildWorldRay(viewportX, viewportY, viewportWidth, viewportHeight, camera)) {
      return null;
    }

    const det = chassisMatrixWorld.determinant();
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
      return null;
    }
    this.invChassisMatrix.copy(chassisMatrixWorld).invert();

    this.localOrigin.copy(this.worldOrigin).applyMatrix4(this.invChassisMatrix);
    this.localEnd
      .copy(this.worldOrigin)
      .add(this.worldDir)
      .applyMatrix4(this.invChassisMatrix);
    this.localDir.subVectors(this.localEnd, this.localOrigin);
    const localDirLen = this.localDir.length();
    if (!Number.isFinite(localDirLen) || localDirLen < 1e-10) {
      return null;
    }
    this.localDir.multiplyScalar(1 / localDirLen);

    let bestPrimary: SubsystemObb | null = null;
    let bestPrimaryDist = Infinity;
    let bestPrimaryScore = Infinity;
    let bestFallback: SubsystemObb | null = null;
    let bestFallbackDist = Infinity;

    for (let i = 0; i < this.obbs.length; i += 1) {
      const obb = this.obbs[i]!;
      const t = intersectRayAabb(
        this.localOrigin.x,
        this.localOrigin.y,
        this.localOrigin.z,
        this.localDir.x,
        this.localDir.y,
        this.localDir.z,
        obb.center[0],
        obb.center[1],
        obb.center[2],
        obb.halfExtents[0],
        obb.halfExtents[1],
        obb.halfExtents[2],
      );
      if (t === null) continue;

      if (obb.priority === 1) {
        if (!bestFallback || t < bestFallbackDist) {
          bestFallback = obb;
          bestFallbackDist = t;
        }
        continue;
      }

      const score = xrayActive && obb.internal ? t - 0.8 : t;
      if (
        !bestPrimary ||
        score < bestPrimaryScore - 1e-3 ||
        (Math.abs(score - bestPrimaryScore) <= 1e-3 &&
          (obb.priority > bestPrimary.priority ||
            (obb.priority === bestPrimary.priority && score < bestPrimaryScore)))
      ) {
        bestPrimary = obb;
        bestPrimaryDist = t;
        bestPrimaryScore = score;
      }
    }

    let bestObb: SubsystemObb | null = null;
    let bestDist = Infinity;

    if (bestPrimary && bestFallback) {
      if (bestPrimary.internal) {
        if (xrayActive || bestPrimaryDist < bestFallbackDist + 1.5) {
          bestObb = bestPrimary;
          bestDist = bestPrimaryDist;
        } else {
          bestObb = bestFallback;
          bestDist = bestFallbackDist;
        }
      } else if (
        bestPrimaryDist < bestFallbackDist - 1e-3 ||
        (Math.abs(bestPrimaryDist - bestFallbackDist) <= 1e-3 &&
          bestPrimary.priority > bestFallback.priority)
      ) {
        bestObb = bestPrimary;
        bestDist = bestPrimaryDist;
      } else {
        bestObb = bestFallback;
        bestDist = bestFallbackDist;
      }
    } else if (bestPrimary) {
      bestObb = bestPrimary;
      bestDist = bestPrimaryDist;
    } else if (bestFallback) {
      bestObb = bestFallback;
      bestDist = bestFallbackDist;
    }

    if (!bestObb) return null;
    return {
      obbId: bestObb.id,
      subsystemId: bestObb.subsystemId,
      distance: bestDist,
    };
  }

  hoverSubsystem(
    viewportX: number,
    viewportY: number,
    viewportWidth: number,
    viewportHeight: number,
    camera: any,
    chassisMatrixWorld: Matrix4,
    xrayActive = false,
  ): SubsystemId | null {
    const hit = this.raycastDetailed(
      viewportX,
      viewportY,
      viewportWidth,
      viewportHeight,
      camera,
      chassisMatrixWorld,
      xrayActive,
    );
    this.hoveredSubsystem = hit?.subsystemId ?? null;
    return this.hoveredSubsystem;
  }

  pickSubsystem(
    viewportX: number,
    viewportY: number,
    viewportWidth: number,
    viewportHeight: number,
    camera: any,
    chassisMatrixWorld: Matrix4,
    xrayActive = false,
  ): SubsystemId | null {
    const hit = this.raycastDetailed(
      viewportX,
      viewportY,
      viewportWidth,
      viewportHeight,
      camera,
      chassisMatrixWorld,
      xrayActive,
    );
    this.selectedSubsystem = hit?.subsystemId ?? null;
    return this.selectedSubsystem;
  }
}
