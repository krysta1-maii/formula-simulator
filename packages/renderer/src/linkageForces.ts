/**
 * linkageForces.ts — 6-rod statically determinate suspension linkage load-path solver (v0.9.0 M2).
 *
 * Each corner's double-wishbone + push/pullrod + tie-rod forms a 6-member spatial truss
 * connecting the upright (wheel carrier) to the chassis / steering rack.
 *
 * Per-frame formulation (zero heap allocation):
 * 1. Transform all 6 rod endpoints, wheel hub center `r_hub`, and tire contact patch `r_cp`
 *    into the chassis (body) coordinate frame.
 * 2. Transform external tire forces (road normal load `Fz` along road +Y, wheel-local `tire_fx`
 *    along wheel-local forward, `tire_fy` along wheel-local right) into the chassis frame.
 * 3. Compute the external moment about `r_hub` using contact-patch lever arm `r_cp - r_hub`:
 *    - Outboard brake caliper (`tire_fx < 0`): caliper is mounted on the upright, so braking
 *      torque is internal to the wheel+upright assembly and the FULL contact-patch pitching
 *      moment `(r_cp - r_hub) x F_long` is reacted by the suspension linkages (anti-dive/anti-lift).
 *    - Inboard differential halfshaft (`!front && tire_fx > 0`): halfshaft supplies pure drive
 *      torque along the wheel spin axis `u_spin` directly from the chassis-mounted differential,
 *      cancelling the spin-axis component `((r_cp - r_hub) x F_long) . u_spin` on the upright.
 * 4. Assemble the 6x6 spatial screw (Plücker wrench) equilibrium matrix `A` with normalized
 *    moment rows (`1 / L_ref`) and solve `(A^T A + lambda I) f = A^T b` using preallocated
 *    Gaussian elimination with partial pivoting (tiny Tikhonov regularization prevents any
 *    singularity / NaN on degenerate kinematics).
 *
 * Sign convention:
 *   f > 0 : TENSION  (rod pulls upright toward chassis)  -> Blue
 *   f < 0 : COMPRESSION (rod pushes upright away)        -> Red
 */
import { Matrix4, Quaternion, Vector3 } from 'three/webgpu';
import { CORE_FRAME_OFFSETS } from '@fs01/protocol';

export const LINKAGE_ROD_NAMES = Object.freeze([
  'lowerFront',
  'lowerRear',
  'upperFront',
  'upperRear',
  'pushRod',
  'tieRod',
] as const);

export type LinkageRodName = (typeof LINKAGE_ROD_NAMES)[number];

export interface CornerLinkageEndpoints {
  readonly front: boolean;
  /** Chassis-frame endpoints [x, y, z] for each of the 6 rods (body side). */
  readonly bodyPoints: readonly [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3];
  /** Chassis-frame endpoints [x, y, z] for each of the 6 rods (upright side). */
  readonly uprightPoints: readonly [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3];
  /** Wheel hub center in chassis frame. */
  readonly hubChassis: Vector3;
  /** Contact patch center in chassis frame. */
  readonly contactChassis: Vector3;
  /** Wheel spin axis unit vector (+Z wheel-local) in chassis frame. */
  readonly spinAxisChassis: Vector3;
  /** External tire force [Fx, Fy, Fz] in chassis frame (N). */
  readonly forceChassis: Vector3;
  /** Longitudinal tire force vector in chassis frame (N) for brake vs halfshaft torque split. */
  readonly longForceChassis: Vector3;
  /** Raw wheel-local longitudinal tire force (N): < 0 braking, > 0 driving. */
  readonly rawTireFxN: number;
}

export interface CornerLinkageForces {
  readonly cornerIndex: 0 | 1 | 2 | 3;
  /** Axial rod forces in Newtons [lowerFront, lowerRear, upperFront, upperRear, pushRod, tieRod]. >0 tension, <0 compression. */
  readonly axialForcesN: Float64Array;
  /** Euclidean norm of the 6D static equilibrium wrench residual (N for force, N*m/L_ref for scaled moment). */
  residualNorm: number;
  /** Condition-proxy flag indicating Tikhonov regularization stabilized a near-singular configuration. */
  regularized: boolean;
}

/** Reference length (m) scaling moment rows to match dimensionless force rows. */
export const PLUCKER_MOMENT_REF_LEN_M = 0.25;

/** Tiny Tikhonov regularization lambda preventing singular matrix blowup. */
export const LINKAGE_TIKHONOV_LAMBDA = 1e-6;

/** Reference axial force (N) mapping full red/blue saturation on linkage bars. */
export const LINKAGE_COLOR_FULL_SCALE_N = 6500;

// Linear RGB anchors for compression (red), neutral (slate), and tension (blue).
const COMPRESSION_RED_RGB: readonly [number, number, number] = [0.95, 0.045, 0.03];
const NEUTRAL_SLATE_RGB: readonly [number, number, number] = [0.16, 0.19, 0.24];
const TENSION_BLUE_RGB: readonly [number, number, number] = [0.03, 0.26, 0.96];

const O_BODY_QUAT = CORE_FRAME_OFFSETS.body_quat;
const O_WHEEL_POS = CORE_FRAME_OFFSETS.wheel_pos;
const O_WHEEL_QUAT = CORE_FRAME_OFFSETS.wheel_quat;
const O_CONTACT = CORE_FRAME_OFFSETS.contact_road;
const O_LOAD = CORE_FRAME_OFFSETS.normal_load;
const O_FX = CORE_FRAME_OFFSETS.tire_fx;
const O_FY = CORE_FRAME_OFFSETS.tire_fy;

/**
 * Encodes an axial linkage force (N) into linear RGB:
 * - Compression (`forceN < 0`) -> Red
 * - Tension (`forceN > 0`) -> Blue
 * - Near-zero -> Neutral slate
 * Writes `[r, g, b, intensity]` into `out` at `offset` (zero allocation).
 */
export function encodeLinkageForceColor(
  forceN: number,
  out: Float32Array,
  offset: number,
  fullScaleN = LINKAGE_COLOR_FULL_SCALE_N,
): void {
  const safeF = Number.isFinite(forceN) ? forceN : 0;
  const scale = Math.max(100, fullScaleN);
  const mag = Math.min(1, Math.abs(safeF) / scale);
  // Perceptual curve so moderate 1G loads (500-2000 N) are clearly legible while peak loads saturate cleanly.
  const t = Math.pow(mag, 0.62);
  const target = safeF < 0 ? COMPRESSION_RED_RGB : TENSION_BLUE_RGB;
  out[offset] = NEUTRAL_SLATE_RGB[0] + (target[0] - NEUTRAL_SLATE_RGB[0]) * t;
  out[offset + 1] = NEUTRAL_SLATE_RGB[1] + (target[1] - NEUTRAL_SLATE_RGB[1]) * t;
  out[offset + 2] = NEUTRAL_SLATE_RGB[2] + (target[2] - NEUTRAL_SLATE_RGB[2]) * t;
  out[offset + 3] = t;
}

/**
 * Preallocated 6x6 Plücker-wrench solver for all 4 corners (zero per-frame allocations).
 */
export class LinkageForceSolver {
  private readonly A = new Float64Array(36);
  private readonly ATA = new Float64Array(36);
  private readonly b = new Float64Array(6);
  private readonly ATb = new Float64Array(6);
  private readonly aug = new Float64Array(42); // 6x7 augmented matrix
  private readonly res = new Float64Array(6);

  // Scratch vectors for road->chassis transformation
  private readonly bodyQuat = new Quaternion();
  private readonly invBodyQuat = new Quaternion();
  private readonly wheelQuat = new Quaternion();
  private readonly forceRoad = new Vector3();
  private readonly longForceRoad = new Vector3();
  private readonly spinRoad = new Vector3();
  private readonly contactRoad = new Vector3();
  private readonly hubRoad = new Vector3();
  private readonly rArm = new Vector3();
  private readonly mExt = new Vector3();
  private readonly mLong = new Vector3();
  private readonly rodDir = new Vector3();
  private readonly rUpright = new Vector3();

  private readonly scratchEndpoints: CornerLinkageEndpoints;
  readonly results: readonly [
    CornerLinkageForces,
    CornerLinkageForces,
    CornerLinkageForces,
    CornerLinkageForces,
  ];

  constructor() {
    this.results = [
      { cornerIndex: 0, axialForcesN: new Float64Array(6), residualNorm: 0, regularized: false },
      { cornerIndex: 1, axialForcesN: new Float64Array(6), residualNorm: 0, regularized: false },
      { cornerIndex: 2, axialForcesN: new Float64Array(6), residualNorm: 0, regularized: false },
      { cornerIndex: 3, axialForcesN: new Float64Array(6), residualNorm: 0, regularized: false },
    ];
    this.scratchEndpoints = {
      front: true,
      bodyPoints: [
        new Vector3(),
        new Vector3(),
        new Vector3(),
        new Vector3(),
        new Vector3(),
        new Vector3(),
      ],
      uprightPoints: [
        new Vector3(),
        new Vector3(),
        new Vector3(),
        new Vector3(),
        new Vector3(),
        new Vector3(),
      ],
      hubChassis: new Vector3(),
      contactChassis: new Vector3(),
      spinAxisChassis: new Vector3(0, 0, 1),
      forceChassis: new Vector3(),
      longForceChassis: new Vector3(),
      rawTireFxN: 0,
    };
  }

  /**
   * Solves the 6x6 Plücker static force + moment equilibrium system for a single corner.
   * Zero allocations; writes directly into `out`.
   */
  solveCorner(
    input: CornerLinkageEndpoints,
    out: CornerLinkageForces,
    lambda = LINKAGE_TIKHONOV_LAMBDA,
  ): CornerLinkageForces {
    const A = this.A;
    const b = this.b;
    const invL = 1 / PLUCKER_MOMENT_REF_LEN_M;

    // Assemble 6x6 Plücker matrix A (row-major: row r, col k -> A[r * 6 + k])
    for (let k = 0; k < 6; k += 1) {
      const pBody = input.bodyPoints[k]!;
      const pUp = input.uprightPoints[k]!;
      this.rodDir.subVectors(pBody, pUp);
      const len = this.rodDir.length();
      if (len > 1e-8) {
        this.rodDir.multiplyScalar(1 / len);
      } else {
        this.rodDir.set(0, 0, 0);
      }
      this.rUpright.subVectors(pUp, input.hubChassis);
      // Plücker moment m_k = (p_upright - r_hub) x u_k
      const mx = (this.rUpright.y * this.rodDir.z - this.rUpright.z * this.rodDir.y) * invL;
      const my = (this.rUpright.z * this.rodDir.x - this.rUpright.x * this.rodDir.z) * invL;
      const mz = (this.rUpright.x * this.rodDir.y - this.rUpright.y * this.rodDir.x) * invL;

      A[0 * 6 + k] = this.rodDir.x;
      A[1 * 6 + k] = this.rodDir.y;
      A[2 * 6 + k] = this.rodDir.z;
      A[3 * 6 + k] = mx;
      A[4 * 6 + k] = my;
      A[5 * 6 + k] = mz;
    }

    // External moment about hub from contact-patch forces: M_ext = (r_cp - r_hub) x F_ext
    this.rArm.subVectors(input.contactChassis, input.hubChassis);
    this.mExt.crossVectors(this.rArm, input.forceChassis);

    // Physical torque reaction split:
    // - Outboard brake caliper (tire_fx < 0): caliper is fixed to upright -> full M_ext reacted by linkage.
    // - Inboard differential halfshaft (!front && tire_fx > 0): halfshaft supplies pure axial drive
    //   torque along spinAxisChassis, cancelling the spin-axis drive moment on the upright.
    if (!input.front && input.rawTireFxN > 0) {
      this.mLong.crossVectors(this.rArm, input.longForceChassis);
      const spinLenSq = input.spinAxisChassis.lengthSq();
      if (spinLenSq > 1e-8) {
        const spinComp = this.mLong.dot(input.spinAxisChassis) / spinLenSq;
        this.mExt.addScaledVector(input.spinAxisChassis, -spinComp);
      }
    }

    // Equilibrium: A * f = -W_ext
    b[0] = -input.forceChassis.x;
    b[1] = -input.forceChassis.y;
    b[2] = -input.forceChassis.z;
    b[3] = -this.mExt.x * invL;
    b[4] = -this.mExt.y * invL;
    b[5] = -this.mExt.z * invL;

    // 1. Fast direct Gaussian elimination on A * f = b with partial pivoting (exact to machine precision).
    //    Falls back to Tikhonov-regularized normal equations (A^T A + lambda * I) f = A^T b if near-singular.
    const aug = this.aug;
    const f = out.axialForcesN;
    let directOk = true;
    for (let i = 0; i < 6; i += 1) {
      for (let j = 0; j < 6; j += 1) {
        aug[i * 7 + j] = A[i * 6 + j]!;
      }
      aug[i * 7 + 6] = b[i]!;
    }
    for (let col = 0; col < 6; col += 1) {
      let pivotRow = col;
      let maxAbs = Math.abs(aug[col * 7 + col]!);
      for (let row = col + 1; row < 6; row += 1) {
        const val = Math.abs(aug[row * 7 + col]!);
        if (val > maxAbs) {
          maxAbs = val;
          pivotRow = row;
        }
      }
      if (maxAbs < 1e-6) {
        directOk = false;
        break;
      }
      if (pivotRow !== col) {
        for (let k = col; k < 7; k += 1) {
          const tmp = aug[col * 7 + k]!;
          aug[col * 7 + k] = aug[pivotRow * 7 + k]!;
          aug[pivotRow * 7 + k] = tmp;
        }
      }
      const diag = aug[col * 7 + col]!;
      for (let row = col + 1; row < 6; row += 1) {
        const factor = aug[row * 7 + col]! / diag;
        aug[row * 7 + col] = 0;
        for (let k = col + 1; k < 7; k += 1) {
          aug[row * 7 + k] = aug[row * 7 + k]! - factor * aug[col * 7 + k]!;
        }
      }
    }

    let regularized = false;
    if (directOk) {
      for (let i = 5; i >= 0; i -= 1) {
        let sum = aug[i * 7 + 6]!;
        for (let j = i + 1; j < 6; j += 1) {
          sum -= aug[i * 7 + j]! * f[j]!;
        }
        const val = sum / aug[i * 7 + i]!;
        if (!Number.isFinite(val)) {
          directOk = false;
          break;
        }
        f[i] = val;
      }
    }

    if (!directOk) {
      // 2. Singularity-safe Tikhonov-regularized normal equations: (A^T A + lambda * I) f = A^T b
      regularized = true;
      const ATA = this.ATA;
      const ATb = this.ATb;
      const safeLambda = Number.isFinite(lambda) && lambda > 0 ? lambda : LINKAGE_TIKHONOV_LAMBDA;
      let trace = 0;
      for (let i = 0; i < 6; i += 1) {
        let sB = 0;
        for (let r = 0; r < 6; r += 1) {
          sB += A[r * 6 + i]! * b[r]!;
        }
        ATb[i] = sB;
        for (let j = i; j < 6; j += 1) {
          let s = 0;
          for (let r = 0; r < 6; r += 1) {
            s += A[r * 6 + i]! * A[r * 6 + j]!;
          }
          ATA[i * 6 + j] = s;
          ATA[j * 6 + i] = s;
        }
        trace += ATA[i * 6 + i]!;
      }

      const reg = safeLambda * Math.max(1, trace / 6);
      for (let i = 0; i < 6; i += 1) {
        ATA[i * 6 + i] = ATA[i * 6 + i]! + reg;
      }

      for (let i = 0; i < 6; i += 1) {
        for (let j = 0; j < 6; j += 1) {
          aug[i * 7 + j] = ATA[i * 6 + j]!;
        }
        aug[i * 7 + 6] = ATb[i]!;
      }

      for (let col = 0; col < 6; col += 1) {
        let pivotRow = col;
        let maxAbs = Math.abs(aug[col * 7 + col]!);
        for (let row = col + 1; row < 6; row += 1) {
          const val = Math.abs(aug[row * 7 + col]!);
          if (val > maxAbs) {
            maxAbs = val;
            pivotRow = row;
          }
        }
        if (pivotRow !== col) {
          for (let k = col; k < 7; k += 1) {
            const tmp = aug[col * 7 + k]!;
            aug[col * 7 + k] = aug[pivotRow * 7 + k]!;
            aug[pivotRow * 7 + k] = tmp;
          }
        }
        const diag = aug[col * 7 + col]!;
        if (Math.abs(diag) < 1e-14) {
          out.axialForcesN.fill(0);
          out.residualNorm = Math.hypot(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!);
          out.regularized = true;
          return out;
        }
        for (let row = col + 1; row < 6; row += 1) {
          const factor = aug[row * 7 + col]! / diag;
          aug[row * 7 + col] = 0;
          for (let k = col + 1; k < 7; k += 1) {
            aug[row * 7 + k] = aug[row * 7 + k]! - factor * aug[col * 7 + k]!;
          }
        }
      }

      for (let i = 5; i >= 0; i -= 1) {
        let sum = aug[i * 7 + 6]!;
        for (let j = i + 1; j < 6; j += 1) {
          sum -= aug[i * 7 + j]! * f[j]!;
        }
        const val = sum / aug[i * 7 + i]!;
        f[i] = Number.isFinite(val) ? val : 0;
      }
    }

    // Compute residual ||A * f - b||_2
    let resSq = 0;
    for (let r = 0; r < 6; r += 1) {
      let af = 0;
      for (let k = 0; k < 6; k += 1) {
        af += A[r * 6 + k]! * f[k]!;
      }
      const diff = af - b[r]!;
      this.res[r] = diff;
      resSq += diff * diff;
    }
    out.residualNorm = Math.sqrt(resSq);
    out.regularized = regularized;
    return out;
  }

  /**
   * Transforms road-frame endpoints & telemetry for corner `cornerIndex` into chassis frame
   * using `invBodyMatrix` and solves the 6x6 Plücker equilibrium system in-place.
   */
  solveCornerFromRoadFrame(
    cornerIndex: 0 | 1 | 2 | 3,
    front: boolean,
    core: Float64Array,
    invBodyMatrix: Matrix4,
    roadBodyLowerF: Vector3,
    roadBodyLowerR: Vector3,
    roadBodyUpperF: Vector3,
    roadBodyUpperR: Vector3,
    roadBodyPushTip: Vector3,
    roadBodyTieInner: Vector3,
    roadUpLower: Vector3,
    roadUpUpper: Vector3,
    roadUpPush: Vector3,
    roadUpTrack: Vector3,
  ): CornerLinkageForces {
    const ep = this.scratchEndpoints as {
      front: boolean;
      bodyPoints: [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3];
      uprightPoints: [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3];
      hubChassis: Vector3;
      contactChassis: Vector3;
      spinAxisChassis: Vector3;
      forceChassis: Vector3;
      longForceChassis: Vector3;
      rawTireFxN: number;
    };
    ep.front = front;

    // Transform 6 rod endpoint pairs from road frame -> chassis frame
    ep.bodyPoints[0].copy(roadBodyLowerF).applyMatrix4(invBodyMatrix);
    ep.bodyPoints[1].copy(roadBodyLowerR).applyMatrix4(invBodyMatrix);
    ep.bodyPoints[2].copy(roadBodyUpperF).applyMatrix4(invBodyMatrix);
    ep.bodyPoints[3].copy(roadBodyUpperR).applyMatrix4(invBodyMatrix);
    ep.bodyPoints[4].copy(roadBodyPushTip).applyMatrix4(invBodyMatrix);
    ep.bodyPoints[5].copy(roadBodyTieInner).applyMatrix4(invBodyMatrix);

    ep.uprightPoints[0].copy(roadUpLower).applyMatrix4(invBodyMatrix);
    ep.uprightPoints[1].copy(roadUpLower).applyMatrix4(invBodyMatrix);
    ep.uprightPoints[2].copy(roadUpUpper).applyMatrix4(invBodyMatrix);
    ep.uprightPoints[3].copy(roadUpUpper).applyMatrix4(invBodyMatrix);
    ep.uprightPoints[4].copy(roadUpPush).applyMatrix4(invBodyMatrix);
    ep.uprightPoints[5].copy(roadUpTrack).applyMatrix4(invBodyMatrix);

    // Hub and contact patch positions in chassis frame
    const wOff = O_WHEEL_POS + cornerIndex * 3;
    this.hubRoad.set(core[wOff] ?? 0, core[wOff + 1] ?? 0, core[wOff + 2] ?? 0);
    ep.hubChassis.copy(this.hubRoad).applyMatrix4(invBodyMatrix);

    const cOff = O_CONTACT + cornerIndex * 3;
    const rawCx = core[cOff];
    const rawCy = core[cOff + 1];
    const rawCz = core[cOff + 2];
    if (
      Number.isFinite(rawCx) &&
      Number.isFinite(rawCy) &&
      Number.isFinite(rawCz) &&
      (Math.abs(rawCx!) + Math.abs(rawCy!) + Math.abs(rawCz!) > 1e-6)
    ) {
      this.contactRoad.set(rawCx!, rawCy!, rawCz!);
    } else {
      // Static fallback when contact_road hasn't been populated
      this.contactRoad.set(this.hubRoad.x, 0, this.hubRoad.z);
    }
    ep.contactChassis.copy(this.contactRoad).applyMatrix4(invBodyMatrix);

    // Body quaternion [w, x, y, z] -> Three (x, y, z, w)
    this.bodyQuat.set(
      core[O_BODY_QUAT + 1] ?? 0,
      core[O_BODY_QUAT + 2] ?? 0,
      core[O_BODY_QUAT + 3] ?? 0,
      core[O_BODY_QUAT] ?? 1,
    );
    if (this.bodyQuat.lengthSq() < 1e-12) this.bodyQuat.identity();
    else this.bodyQuat.normalize();
    this.invBodyQuat.copy(this.bodyQuat).invert();

    // Extract spin-invariant wheel horizontal basis (wFwd, wRight) in road frame (contract §4.1.9)
    const qw = this.bodyQuat.w;
    const qx = this.bodyQuat.x;
    const qy = this.bodyQuat.y;
    const qz = this.bodyQuat.z;
    const bodyYaw = Math.atan2(2 * (qw * qy - qx * qz), 1 - 2 * (qy * qy + qz * qz)) || 0;
    const cy = Math.cos(bodyYaw);
    const sy = Math.sin(bodyYaw);
    let wFwdX = cy;
    let wFwdZ = -sy;
    let wRightX = sy;
    let wRightZ = cy;

    const wqOff = O_WHEEL_QUAT + cornerIndex * 4;
    this.wheelQuat.set(
      core[wqOff + 1] ?? 0,
      core[wqOff + 2] ?? 0,
      core[wqOff + 3] ?? 0,
      core[wqOff] ?? 1,
    );
    if (this.wheelQuat.lengthSq() > 1e-12) {
      this.wheelQuat.normalize();
      this.spinRoad.set(0, 0, 1).applyQuaternion(this.wheelQuat);
      let rx = this.spinRoad.x;
      let rz = this.spinRoad.z;
      const rLenSq = rx * rx + rz * rz;
      if (rLenSq > 1e-8) {
        const invRLen = 1 / Math.sqrt(rLenSq);
        rx *= invRLen;
        rz *= invRLen;
        if (rx * sy + rz * cy < 0) {
          rx = -rx;
          rz = -rz;
        }
        wRightX = rx;
        wRightZ = rz;
        wFwdX = rz;
        wFwdZ = -rx;
      }
    } else {
      this.spinRoad.set(wRightX, 0, wRightZ);
    }

    ep.spinAxisChassis.copy(this.spinRoad).applyQuaternion(this.invBodyQuat).normalize();

    const fz = Math.max(0, Number.isFinite(core[O_LOAD + cornerIndex]) ? core[O_LOAD + cornerIndex]! : 0);
    const fx = Number.isFinite(core[O_FX + cornerIndex]) ? core[O_FX + cornerIndex]! : 0;
    const fy = Number.isFinite(core[O_FY + cornerIndex]) ? core[O_FY + cornerIndex]! : 0;
    ep.rawTireFxN = fx;

    this.longForceRoad.set(fx * wFwdX, 0, fx * wFwdZ);
    this.forceRoad.set(fx * wFwdX + fy * wRightX, fz, fx * wFwdZ + fy * wRightZ);

    ep.forceChassis.copy(this.forceRoad).applyQuaternion(this.invBodyQuat);
    ep.longForceChassis.copy(this.longForceRoad).applyQuaternion(this.invBodyQuat);

    return this.solveCorner(ep, this.results[cornerIndex]);
  }
}
