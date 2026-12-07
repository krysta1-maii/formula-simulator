/**
 * picking.ts — Zero-Raycaster analytic 17-OBB subsystem picking (v0.9.0 M2).
 *
 * Builds 17 chassis-frame analytic Oriented Bounding Boxes (OBBs) mapping many-to-one
 * cleanly onto all 11 logical `SubsystemId`s from `@fs01/protocol`:
 *   1. chassis-monocoque-drivetrain -> chassisAndDrivetrain
 *   2. front-torsion-assembly       -> frontTorsion
 *   3. rear-torsion-assembly        -> rearTorsion
 *   4. front-arb-assembly           -> frontArb
 *   5. rear-arb-assembly            -> rearArb
 *   6. front-damper-fl              -> frontDamper
 *   7. front-damper-fr              -> frontDamper
 *   8. rear-damper-rl               -> rearDamper
 *   9. rear-damper-rr               -> rearDamper
 *  10. ride-floor-plank             -> rideAndBumpStop
 *  11. aero-front-wing              -> aeroWings
 *  12. aero-rear-wing               -> aeroWings
 *  13. mass-cg-fuel-cell            -> massAndCg
 *  14. brakes-tires-fl              -> brakesAndTires
 *  15. brakes-tires-fr              -> brakesAndTires
 *  16. brakes-tires-rl              -> brakesAndTires
 *  17. brakes-tires-rr              -> brakesAndTires
 *
 * Strictly zero `THREE.Raycaster` usage (`raycasterCalls === 0`).
 * Uses Kay-Kajiya analytic ray-slab intersection directly in chassis-local space.
 */
import { Matrix4, Vector3 } from 'three/webgpu';
import type {
  SpecV3,
  SubsystemId,
  TrackGeometrySnapshot,
  TrackSetupRenderSnapshot,
} from '@fs01/protocol';
import { REF_DIMS } from './shaders/bodyDeform';

export const SUBSYSTEM_OBB_COUNT = 17;

export interface SubsystemObb {
  readonly id: string;
  readonly subsystemId: SubsystemId;
  /** Center [x, y, z] in chassis-local coordinates (m). */
  readonly center: [number, number, number];
  /** Half-extents [hx, hy, hz] along chassis local axes (m). */
  readonly halfExtents: [number, number, number];
  /** Higher priority breaks ties when a specific internal/component OBB nests inside the chassis envelope. */
  readonly priority: number;
  /** True for internal mechanical components that sit inside the monocoque/engine-cover shell. */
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

/**
 * Computes the exact 17 chassis-frame analytic OBBs parametrically from `spec` and optional `setup`.
 * If `target` (length 17) is passed, mutates in-place with zero allocations.
 */
export function buildSubsystemObbs(
  spec: SpecV3,
  setup?: Partial<TrackSetupRenderSnapshot> | null,
  target?: SubsystemObb[],
): SubsystemObb[] {
  const wb = Number.isFinite(spec.wheelbase) ? spec.wheelbase : REF_DIMS.L;
  const tf = Number.isFinite(spec.trackFront) ? spec.trackFront : REF_DIMS.tf;
  const tr = Number.isFinite(spec.trackRear) ? spec.trackRear : REF_DIMS.tr;
  const R = Number.isFinite(spec.wheelRadius) ? spec.wheelRadius : 0.355;
  const twF = Number.isFinite(spec.tireWidthF) ? spec.tireWidthF : 0.28;
  const twR = Number.isFinite(spec.tireWidthR) ? spec.tireWidthR : 0.375;

  const xF = wb * 0.5;
  const xR = -wb * 0.5;
  const dF = xF - REF_DIMS.xF;
  const dR = xR - REF_DIMS.xR;
  const zF = tf * 0.5;
  const zR = tr * 0.5;

  const frontWeightFrac = Math.max(0.3, Math.min(0.7, (setup?.frontWeightPct ?? 45.5) / 100));
  const cgX = xR + wb * frontWeightFrac;
  const cgY = Math.max(0.18, Math.min(0.65, setup?.cgHeight ?? 0.30));
  const cgZ = Math.max(-0.25, Math.min(0.25, setup?.cgLateral ?? 0));

  // Front/rear rocker & damper coordinates matching suspension.ts buildRefCorners()
  const fRockerX = REF_DIMS.xF - 0.275 + dF;
  const fRockerY = 0.425;
  const rRockerX = REF_DIMS.xR + 0.24 + dR;
  const rRockerY = 0.22;

  const fDamperMidX = 0.5 * (REF_DIMS.xF - 0.66 + (REF_DIMS.xF - 0.275)) + dF;
  const fDamperMidY = 0.5 * (0.305 + (0.425 - 0.125));
  const rDamperMidX = 0.5 * (REF_DIMS.xR + 0.52 + (REF_DIMS.xR + 0.24 - 0.09)) + dR;
  const rDamperMidY = 0.5 * (0.36 + (0.22 + 0.026));

  const fArbX = fRockerX + 0.09;
  const fArbY = fRockerY - 0.016;
  const rArbX = rRockerX + 0.185;
  const rArbY = rRockerY + 0.006;

  const defs: readonly [
    string,
    SubsystemId,
    [number, number, number],
    [number, number, number],
    number,
    boolean,
  ][] = [
    // 1. Central monocoque + gearbox + drivetrain spine (fallback shell priority = 1)
    ['chassis-monocoque-drivetrain', 'chassisAndDrivetrain', [0.0, 0.46, 0.0], [wb * 0.46, 0.34, 0.38], 1, false],

    // 2. Front coaxial torsion bar + central clamp + rockers (disjoint in X from front ARB)
    ['front-torsion-assembly', 'frontTorsion', [fRockerX, fRockerY, 0.0], [0.044, 0.085, 0.17], 4, true],

    // 3. Rear coaxial torsion bar + central clamp + rockers
    ['rear-torsion-assembly', 'rearTorsion', [rRockerX, rRockerY, 0.0], [0.075, 0.085, 0.13], 4, true],

    // 4. Front U-shaped anti-roll bar (disjoint in X from front torsion bar)
    ['front-arb-assembly', 'frontArb', [fArbX, fArbY, 0.0], [0.042, 0.075, 0.14], 4, true],

    // 5. Rear U-shaped anti-roll bar
    ['rear-arb-assembly', 'rearArb', [rArbX, rArbY, 0.0], [0.075, 0.075, 0.11], 4, true],

    // 6-7. Front hydraulic dampers (FL, FR)
    ['front-damper-fl', 'frontDamper', [fDamperMidX, fDamperMidY, -0.10], [0.20, 0.06, 0.05], 4, true],
    ['front-damper-fr', 'frontDamper', [fDamperMidX, fDamperMidY, 0.10], [0.20, 0.06, 0.05], 4, true],

    // 8-9. Rear hydraulic dampers (RL, RR)
    ['rear-damper-rl', 'rearDamper', [rDamperMidX, rDamperMidY, -0.065], [0.16, 0.06, 0.045], 4, true],
    ['rear-damper-rr', 'rearDamper', [rDamperMidX, rDamperMidY, 0.065], [0.16, 0.06, 0.045], 4, true],

    // 10. Underbody floor / plank / bump-stop reference envelope
    ['ride-floor-plank', 'rideAndBumpStop', [-0.05, 0.08, 0.0], [wb * 0.44, 0.075, Math.max(tf, tr) * 0.44], 2, false],

    // 11-12. Front & Rear aerodynamic wings
    ['aero-front-wing', 'aeroWings', [xF + 0.68, 0.19, 0.0], [0.34, 0.16, Math.max(0.86, zF + 0.12)], 3, false],
    ['aero-rear-wing', 'aeroWings', [xR - 0.56, 0.78, 0.0], [0.30, 0.24, 0.56], 3, false],

    // 13. Fuel cell & CG core region
    ['mass-cg-fuel-cell', 'massAndCg', [cgX, cgY + 0.08, cgZ], [0.26, 0.16, 0.22], 3, true],

    // 14-17. Four wheels + brake discs + calipers (FL, FR, RL, RR)
    ['brakes-tires-fl', 'brakesAndTires', [xF, R, -zF], [R * 1.04, R * 1.04, twF * 0.55], 3, false],
    ['brakes-tires-fr', 'brakesAndTires', [xF, R, zF], [R * 1.04, R * 1.04, twF * 0.55], 3, false],
    ['brakes-tires-rl', 'brakesAndTires', [xR, R, -zR], [R * 1.04, R * 1.04, twR * 0.55], 3, false],
    ['brakes-tires-rr', 'brakesAndTires', [xR, R, zR], [R * 1.04, R * 1.04, twR * 0.55], 3, false],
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

/**
 * Analytic Kay-Kajiya ray-AABB intersection in local OBB frame.
 * Returns the nearest non-negative hit distance `t >= 0`, or `null` if no intersection.
 */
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

  // X slab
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

  // Y slab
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

  // Z slab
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

/**
 * Analytic 17-OBB subsystem picker (zero THREE.Raycaster instances, zero per-query allocations).
 */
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

  constructor(spec: SpecV3, setup?: Partial<TrackSetupRenderSnapshot> | null) {
    this.obbs = buildSubsystemObbs(spec, setup);
  }

  updateDims(spec: SpecV3, setup?: Partial<TrackSetupRenderSnapshot> | null): void {
    buildSubsystemObbs(spec, setup, this.obbs);
  }

  updateFromSnapshot(snapshot: TrackGeometrySnapshot): void {
    buildSubsystemObbs(snapshot.spec, snapshot.setup, this.obbs);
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

  /**
   * Computes a world-space ray from canvas-local CSS pixel coordinates `(x, y)` in
   * `[0, viewportWidth] x [0, viewportHeight]` using the active camera.
   * Supports both perspective and orthographic cameras without allocating or touching Raycaster.
   */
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
      this.worldOrigin.set(ndcX, ndcY, -1).unproject(camera);
      this.worldFar.set(ndcX, ndcY, 1).unproject(camera);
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

  /**
   * Tests a viewport ray against all 17 chassis-frame OBBs and returns the winning hit.
   * When `xrayActive` is true, internal mechanical OBBs take priority over the outer chassis shell.
   */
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

    // Partition fallback chassis shell (priority === 1) from component OBBs (internal & exterior)
    // and rank all component hits by a single transitive, order-independent effective-distance score:
    // in X-ray mode, internal mechanical OBBs receive a 0.8 m preference over nearby exterior shells,
    // while a significantly closer exterior OBB (e.g. front wing/wheel) symmetrically beats distant internals.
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
      // Internal mechanical OBBs nested inside the outer chassis shell win over the
      // fallback chassis envelope (unconditionally in X-ray mode, or within 1.5 m otherwise),
      // while exterior component OBBs (floor plank, wings, wheels) compete by hit distance.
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
      distance: bestDist / localDirLen,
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
    this.hoveredSubsystem = hit ? hit.subsystemId : null;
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
    this.selectedSubsystem = hit ? hit.subsystemId : null;
    return this.selectedSubsystem;
  }
}
