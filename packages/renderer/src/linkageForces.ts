import { Matrix4, Quaternion, Vector3 } from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  type CompiledCornerHardpointsV1,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';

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
  readonly bodyPoints: readonly [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3];
  readonly uprightPoints: readonly [Vector3, Vector3, Vector3, Vector3, Vector3, Vector3];
  readonly hubChassis: Vector3;
  readonly contactChassis: Vector3;
  readonly spinAxisChassis: Vector3;
  readonly forceChassis: Vector3;
  readonly longForceChassis: Vector3;
  readonly rawTireFxN: number;
  readonly tauUprightNm?: number | undefined;
  readonly wheelOmegaRadS?: number | undefined;
  readonly tireStatusCode?: number | undefined;
}

export interface CornerLinkageForces {
  readonly cornerIndex: 0 | 1 | 2 | 3;
  readonly axialForcesN: Float64Array;
  residualNorm: number;
  regularized: boolean;
}

export const PLUCKER_MOMENT_REF_LEN_M = 0.25;

export const LINKAGE_TIKHONOV_LAMBDA = 1e-6;

export const LINKAGE_COLOR_FULL_SCALE_N = 6500;

const COMPRESSION_RED_RGB: readonly [number, number, number] = [0.95, 0.045, 0.03];
const NEUTRAL_SLATE_RGB: readonly [number, number, number] = [0.16, 0.19, 0.24];
const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);
const TENSION_BLUE_RGB: readonly [number, number, number] = [0.03, 0.26, 0.96];

const O_BODY_QUAT = CORE_FRAME_OFFSETS.body_quat;
const O_WHEEL_POS = CORE_FRAME_OFFSETS.wheel_pos;
const O_WHEEL_QUAT = CORE_FRAME_OFFSETS.wheel_quat;
const O_WHEEL_OMEGA = CORE_FRAME_OFFSETS.wheel_omega;
const O_CONTACT = CORE_FRAME_OFFSETS.contact_road;
const O_LOAD = CORE_FRAME_OFFSETS.normal_load;
const O_FX = CORE_FRAME_OFFSETS.tire_fx;
const O_FY = CORE_FRAME_OFFSETS.tire_fy;
const O_STATUS = CORE_FRAME_OFFSETS.tire_status_code;

export function encodeLinkageForceColor(
  forceN: number,
  out: Float32Array,
  offset: number,
  fullScaleN = LINKAGE_COLOR_FULL_SCALE_N,
): void {
  const safeF = Number.isFinite(forceN) ? forceN : 0;
  const scale = Math.max(100, fullScaleN);
  const mag = Math.min(1, Math.abs(safeF) / scale);
  const t = Math.pow(mag, 0.62);
  const target = safeF < 0 ? COMPRESSION_RED_RGB : TENSION_BLUE_RGB;
  out[offset] = NEUTRAL_SLATE_RGB[0] + (target[0] - NEUTRAL_SLATE_RGB[0]) * t;
  out[offset + 1] = NEUTRAL_SLATE_RGB[1] + (target[1] - NEUTRAL_SLATE_RGB[1]) * t;
  out[offset + 2] = NEUTRAL_SLATE_RGB[2] + (target[2] - NEUTRAL_SLATE_RGB[2]) * t;
  out[offset + 3] = t;
}

export class LinkageForceSolver {
  private readonly A = new Float64Array(36);
  private readonly ATA = new Float64Array(36);
  private readonly b = new Float64Array(6);
  private readonly ATb = new Float64Array(6);
  private readonly aug = new Float64Array(42);
  private readonly res = new Float64Array(6);

  private readonly bodyQuat = new Quaternion();
  private readonly invBodyQuat = new Quaternion();
  private readonly wheelQuat = new Quaternion();
  private readonly uprightQuat = new Quaternion();
  private readonly shimQuat = new Quaternion();
  private readonly toeQuat = new Quaternion();
  private readonly forceRoad = new Vector3();
  private readonly longForceRoad = new Vector3();
  private readonly spinRoad = new Vector3();
  private readonly contactRoad = new Vector3();
  private readonly hubRoad = new Vector3();
  private readonly rArm = new Vector3();
  private readonly mExt = new Vector3();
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

  solveCorner(
    input: CornerLinkageEndpoints,
    out: CornerLinkageForces,
    lambda = LINKAGE_TIKHONOV_LAMBDA,
  ): CornerLinkageForces {
    const A = this.A;
    const b = this.b;
    const invL = 1 / PLUCKER_MOMENT_REF_LEN_M;

    for (let k = 0; k < 6; k += 1) {
      const pBody = input.bodyPoints[k]!;
      const pUp = input.uprightPoints[k]!;
      this.rodDir.subVectors(pBody, pUp);
      const len = this.rodDir.length();
      if (Number.isFinite(len) && len > 1e-8) {
        this.rodDir.multiplyScalar(1 / len);
      } else {
        this.rodDir.set(0, 0, 0);
      }
      this.rUpright.subVectors(pUp, input.hubChassis);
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

    this.rArm.subVectors(input.contactChassis, input.hubChassis);
    this.mExt.crossVectors(this.rArm, input.forceChassis);

    const spinLenSq = input.spinAxisChassis.lengthSq();
    if (Number.isFinite(spinLenSq) && spinLenSq > 1e-8) {
      if (typeof input.tauUprightNm === 'number' && Number.isFinite(input.tauUprightNm)) {
        const invSpinLen = 1 / Math.sqrt(spinLenSq);
        const spinComp = this.mExt.dot(input.spinAxisChassis) * invSpinLen;
        this.mExt.addScaledVector(input.spinAxisChassis, (input.tauUprightNm - spinComp) * invSpinLen);
      } else if (input.rawTireFxN > 0) {
        const hasOmega = typeof input.wheelOmegaRadS === 'number' && Number.isFinite(input.wheelOmegaRadS);
        const isRearWheelspin = !input.front && input.tireStatusCode === 3;
        const outboardBrakeActive =
          !isRearWheelspin && ((hasOmega && input.wheelOmegaRadS! <= 1e-3) || input.tireStatusCode === 2);
        if (!outboardBrakeActive) {
          const spinComp = this.mExt.dot(input.spinAxisChassis) / spinLenSq;
          this.mExt.addScaledVector(input.spinAxisChassis, -spinComp);
        }
      }
    }

    b[0] = -input.forceChassis.x;
    b[1] = -input.forceChassis.y;
    b[2] = -input.forceChassis.z;
    b[3] = -this.mExt.x * invL;
    b[4] = -this.mExt.y * invL;
    b[5] = -this.mExt.z * invL;

    let inputsFinite = true;
    for (let i = 0; i < 36; i += 1) {
      if (!Number.isFinite(A[i])) {
        inputsFinite = false;
        break;
      }
    }
    if (inputsFinite) {
      for (let i = 0; i < 6; i += 1) {
        if (!Number.isFinite(b[i])) {
          inputsFinite = false;
          break;
        }
      }
    }
    if (!inputsFinite) {
      out.axialForcesN.fill(0);
      const bNorm = Math.hypot(
        Number.isFinite(b[0]) ? b[0]! : 0,
        Number.isFinite(b[1]) ? b[1]! : 0,
        Number.isFinite(b[2]) ? b[2]! : 0,
        Number.isFinite(b[3]) ? b[3]! : 0,
        Number.isFinite(b[4]) ? b[4]! : 0,
        Number.isFinite(b[5]) ? b[5]! : 0,
      );
      out.residualNorm = Number.isFinite(bNorm) ? bNorm : 0;
      out.regularized = true;
      return out;
    }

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
      const colDiag = aug[col * 7 + col]!;
      let maxAbs = Number.isFinite(colDiag) ? Math.abs(colDiag) : -1;
      for (let row = col + 1; row < 6; row += 1) {
        const entry = aug[row * 7 + col]!;
        if (!Number.isFinite(entry)) {
          directOk = false;
          break;
        }
        const val = Math.abs(entry);
        if (val > maxAbs) {
          maxAbs = val;
          pivotRow = row;
        }
      }
      if (!directOk || !Number.isFinite(maxAbs) || maxAbs < 1e-6) {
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
      if (!Number.isFinite(diag) || Math.abs(diag) < 1e-12) {
        directOk = false;
        break;
      }
      for (let row = col + 1; row < 6; row += 1) {
        const factor = aug[row * 7 + col]! / diag;
        if (!Number.isFinite(factor)) {
          directOk = false;
          break;
        }
        aug[row * 7 + col] = 0;
        for (let k = col + 1; k < 7; k += 1) {
          aug[row * 7 + k] = aug[row * 7 + k]! - factor * aug[col * 7 + k]!;
        }
      }
      if (!directOk) break;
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

      if (!Number.isFinite(trace)) {
        out.axialForcesN.fill(0);
        const bNorm = Math.hypot(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!);
        out.residualNorm = Number.isFinite(bNorm) ? bNorm : 0;
        out.regularized = true;
        return out;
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
        const colDiag = aug[col * 7 + col]!;
        let maxAbs = Number.isFinite(colDiag) ? Math.abs(colDiag) : -1;
        for (let row = col + 1; row < 6; row += 1) {
          const entry = aug[row * 7 + col]!;
          if (!Number.isFinite(entry)) {
            out.axialForcesN.fill(0);
            const bNorm = Math.hypot(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!);
            out.residualNorm = Number.isFinite(bNorm) ? bNorm : 0;
            out.regularized = true;
            return out;
          }
          const val = Math.abs(entry);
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
        if (!Number.isFinite(diag) || Math.abs(diag) < 1e-14) {
          out.axialForcesN.fill(0);
          const bNorm = Math.hypot(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!);
          out.residualNorm = Number.isFinite(bNorm) ? bNorm : 0;
          out.regularized = true;
          return out;
        }
        for (let row = col + 1; row < 6; row += 1) {
          const factor = aug[row * 7 + col]! / diag;
          if (!Number.isFinite(factor)) {
            out.axialForcesN.fill(0);
            const bNorm = Math.hypot(b[0]!, b[1]!, b[2]!, b[3]!, b[4]!, b[5]!);
            out.residualNorm = Number.isFinite(bNorm) ? bNorm : 0;
            out.regularized = true;
            return out;
          }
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
    const resNorm = Math.sqrt(resSq);
    out.residualNorm = Number.isFinite(resNorm) ? resNorm : 0;
    out.regularized = regularized;
    return out;
  }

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
      tauUprightNm?: number | undefined;
      wheelOmegaRadS?: number | undefined;
      tireStatusCode?: number | undefined;
    };
    ep.front = front;
    ep.tauUprightNm = undefined;
    const rawOmega = core[O_WHEEL_OMEGA + cornerIndex];
    ep.wheelOmegaRadS = Number.isFinite(rawOmega) ? rawOmega! : undefined;
    const rawStatus = core[O_STATUS + cornerIndex];
    ep.tireStatusCode = Number.isFinite(rawStatus) ? Math.round(rawStatus!) : undefined;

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

    const wOff = O_WHEEL_POS + cornerIndex * 3;
    const rawWx = core[wOff];
    const rawWy = core[wOff + 1];
    const rawWz = core[wOff + 2];
    this.hubRoad.set(
      Number.isFinite(rawWx) ? rawWx! : 0,
      Number.isFinite(rawWy) ? rawWy! : 0,
      Number.isFinite(rawWz) ? rawWz! : 0,
    );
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
      this.contactRoad.set(this.hubRoad.x, 0, this.hubRoad.z);
    }
    ep.contactChassis.copy(this.contactRoad).applyMatrix4(invBodyMatrix);

    const rawBqw = core[O_BODY_QUAT];
    const rawBqx = core[O_BODY_QUAT + 1];
    const rawBqy = core[O_BODY_QUAT + 2];
    const rawBqz = core[O_BODY_QUAT + 3];
    if (
      Number.isFinite(rawBqw) &&
      Number.isFinite(rawBqx) &&
      Number.isFinite(rawBqy) &&
      Number.isFinite(rawBqz)
    ) {
      this.bodyQuat.set(rawBqx!, rawBqy!, rawBqz!, rawBqw!);
      const bqLenSq = this.bodyQuat.lengthSq();
      if (!Number.isFinite(bqLenSq) || bqLenSq < 1e-12) this.bodyQuat.identity();
      else this.bodyQuat.normalize();
    } else {
      this.bodyQuat.identity();
    }
    this.invBodyQuat.copy(this.bodyQuat).invert();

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
    const rawWqw = core[wqOff];
    const rawWqx = core[wqOff + 1];
    const rawWqy = core[wqOff + 2];
    const rawWqz = core[wqOff + 3];
    if (
      Number.isFinite(rawWqw) &&
      Number.isFinite(rawWqx) &&
      Number.isFinite(rawWqy) &&
      Number.isFinite(rawWqz)
    ) {
      this.wheelQuat.set(rawWqx!, rawWqy!, rawWqz!, rawWqw!);
    } else {
      this.wheelQuat.set(0, 0, 0, 0);
    }
    const wqLenSq = this.wheelQuat.lengthSq();
    if (Number.isFinite(wqLenSq) && wqLenSq > 1e-12) {
      this.wheelQuat.normalize();
      this.spinRoad.set(0, 0, 1).applyQuaternion(this.wheelQuat);
      let fxDir = this.spinRoad.z;
      let fzDir = -this.spinRoad.x;
      const fLen = Math.hypot(fxDir, fzDir);
      if (Number.isFinite(fLen) && fLen > 1e-9) {
        fxDir /= fLen;
        fzDir /= fLen;
        wFwdX = fxDir;
        wFwdZ = fzDir;
        wRightX = -fzDir;
        wRightZ = fxDir;
      }
    } else {
      this.spinRoad.set(wRightX, 0, wRightZ);
    }

    ep.spinAxisChassis.copy(this.spinRoad).applyQuaternion(this.invBodyQuat);
    const spinChassisLenSq = ep.spinAxisChassis.lengthSq();
    if (Number.isFinite(spinChassisLenSq) && spinChassisLenSq > 1e-12) {
      ep.spinAxisChassis.normalize();
    } else {
      ep.spinAxisChassis.set(0, 0, 1);
    }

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

  solveStaticCornerFromSnapshot(
    snapshot: TrackGeometrySnapshot,
    cornerIndex: 0 | 1 | 2 | 3,
    forceChassis: Vector3,
    out?: CornerLinkageForces,
    contactChassis?: Vector3,
    longForceChassis?: Vector3,
    rawTireFxN = 0,
  ): CornerLinkageForces {
    const corner: CompiledCornerHardpointsV1 = snapshot.corners[cornerIndex];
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
      tauUprightNm?: number | undefined;
      wheelOmegaRadS?: number | undefined;
      tireStatusCode?: number | undefined;
    };
    ep.front = corner.front;
    ep.tauUprightNm = undefined;
    ep.wheelOmegaRadS = corner.front ? 0 : undefined;
    ep.tireStatusCode = undefined;

    ep.bodyPoints[0].set(corner.lowerFrontInner[0], corner.lowerFrontInner[1], corner.lowerFrontInner[2]);
    ep.bodyPoints[1].set(corner.lowerRearInner[0], corner.lowerRearInner[1], corner.lowerRearInner[2]);
    ep.bodyPoints[2].set(corner.upperFrontInner[0], corner.upperFrontInner[1], corner.upperFrontInner[2]);
    ep.bodyPoints[3].set(corner.upperRearInner[0], corner.upperRearInner[1], corner.upperRearInner[2]);
    ep.bodyPoints[5].set(corner.tieRodInner[0], corner.tieRodInner[1], corner.tieRodInner[2]);

    const safeCamber = Number.isFinite(corner.staticCamberRad) ? corner.staticCamberRad : 0;
    const safeToe = Number.isFinite(corner.staticToeRad) ? corner.staticToeRad : 0;
    const safeShim = Number.isFinite(corner.camberShimRad) ? corner.camberShimRad : 0;
    this.toeQuat.setFromAxisAngle(AXIS_Y, safeToe);
    this.wheelQuat.setFromAxisAngle(AXIS_X, safeCamber).premultiply(this.toeQuat).normalize();
    if (safeShim !== 0) {
      this.shimQuat.setFromAxisAngle(AXIS_X, -safeShim);
      this.uprightQuat.copy(this.wheelQuat).multiply(this.shimQuat).normalize();
    } else {
      this.uprightQuat.copy(this.wheelQuat);
    }
    ep.hubChassis.set(corner.restHubCenter[0], corner.restHubCenter[1], corner.restHubCenter[2]);

    ep.uprightPoints[0]
      .set(corner.lowerBallJoint[0], corner.lowerBallJoint[1], corner.lowerBallJoint[2])
      .applyQuaternion(this.uprightQuat)
      .add(ep.hubChassis);
    ep.uprightPoints[1].copy(ep.uprightPoints[0]);
    ep.uprightPoints[2]
      .set(corner.upperBallJoint[0], corner.upperBallJoint[1], corner.upperBallJoint[2])
      .applyQuaternion(this.uprightQuat)
      .add(ep.hubChassis);
    ep.uprightPoints[3].copy(ep.uprightPoints[2]);
    ep.uprightPoints[4]
      .set(corner.rodOuterMount[0], corner.rodOuterMount[1], corner.rodOuterMount[2])
      .applyQuaternion(this.uprightQuat)
      .add(ep.hubChassis);
    ep.uprightPoints[5]
      .set(corner.tieRodBallJoint[0], corner.tieRodBallJoint[1], corner.tieRodBallJoint[2])
      .applyQuaternion(this.uprightQuat)
      .add(ep.hubChassis);

    let rockerAngle = Number.isFinite(corner.rockerBaseAngleRad) ? corner.rockerBaseAngleRad : 0;
    const rho = Math.hypot(corner.rockerPushArm[0], corner.rockerPushArm[1]);
    const phi = Math.atan2(corner.rockerPushArm[1], corner.rockerPushArm[0]);
    const ux = ep.uprightPoints[4].x - corner.rockerPivot[0];
    const uy = ep.uprightPoints[4].y - corner.rockerPivot[1];
    const uz = ep.uprightPoints[4].z - (corner.rockerPivot[2] + corner.rockerPushArm[2]);
    const aDist = Math.hypot(ux, uy);
    const rodLen = corner.rodLength;
    const d2 = rodLen * rodLen - uz * uz;
    if (Number.isFinite(rodLen) && rodLen > 0 && Number.isFinite(aDist) && aDist > 1e-12 && rho > 1e-12 && d2 >= 0) {
      const cVal = (rho * rho + aDist * aDist - d2) / (2 * rho * aDist);
      if (Number.isFinite(cVal) && Math.abs(cVal) <= 1 + 1e-9) {
        const alpha = Math.atan2(uy, ux);
        const base = alpha - phi;
        const psi = Math.acos(Math.max(-1, Math.min(1, cVal)));
        const c0 = base + psi;
        const c1 = base - psi;
        const d0 = Math.abs(Math.atan2(Math.sin(c0 - rockerAngle), Math.cos(c0 - rockerAngle)));
        const d1 = Math.abs(Math.atan2(Math.sin(c1 - rockerAngle), Math.cos(c1 - rockerAngle)));
        const chosen = d0 <= d1 ? c0 : c1;
        if (Number.isFinite(chosen)) {
          rockerAngle = rockerAngle + Math.atan2(Math.sin(chosen - rockerAngle), Math.cos(chosen - rockerAngle));
        }
      }
    }
    const cAng = Math.cos(rockerAngle);
    const sAng = Math.sin(rockerAngle);
    ep.bodyPoints[4].set(
      corner.rockerPivot[0] + corner.rockerPushArm[0] * cAng - corner.rockerPushArm[1] * sAng,
      corner.rockerPivot[1] + corner.rockerPushArm[0] * sAng + corner.rockerPushArm[1] * cAng,
      corner.rockerPivot[2] + corner.rockerPushArm[2],
    );

    ep.spinAxisChassis.set(0, 0, 1).applyQuaternion(this.wheelQuat).normalize();
    if (contactChassis) {
      ep.contactChassis.copy(contactChassis);
    } else {
      const ax = ep.spinAxisChassis.x;
      const ay = ep.spinAxisChassis.y;
      const az = ep.spinAxisChassis.z;
      const cosGammaSq = Math.max(1e-12, 1 - ay * ay);
      ep.contactChassis.set(
        corner.restHubCenter[0] + (corner.restHubCenter[1] * ax * ay) / cosGammaSq,
        0,
        corner.restHubCenter[2] + (corner.restHubCenter[1] * ay * az) / cosGammaSq,
      );
    }
    ep.forceChassis.copy(forceChassis);
    if (longForceChassis) {
      ep.longForceChassis.copy(longForceChassis);
    } else {
      ep.longForceChassis.set(rawTireFxN, 0, 0);
    }
    ep.rawTireFxN = rawTireFxN;

    return this.solveCorner(ep, out ?? this.results[cornerIndex]);
  }
}
