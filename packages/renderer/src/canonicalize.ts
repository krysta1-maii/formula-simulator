import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
} from '@fs01/protocol';

const O_BODY_POS = CORE_FRAME_OFFSETS.body_pos;
const O_BODY_QUAT = CORE_FRAME_OFFSETS.body_quat;
const O_VEL_ROAD = CORE_FRAME_OFFSETS.vel_road;
const O_WHEEL_POS = CORE_FRAME_OFFSETS.wheel_pos;
const O_WHEEL_QUAT = CORE_FRAME_OFFSETS.wheel_quat;
const O_CONTACT_ROAD = CORE_FRAME_OFFSETS.contact_road;

const E_CG_WORLD = FRAME_EXTENSION_OFFSETS.cg_world;
const E_PROJ_WORLD = FRAME_EXTENSION_OFFSETS.proj_world;
const E_EULER_DEG = FRAME_EXTENSION_OFFSETS.euler_deg;
const E_AERO_COP_ROAD = FRAME_EXTENSION_OFFSETS.aero_cop_road;

export interface CanonicalFrameSlot {
  readonly core: Float64Array;
  readonly extension: Float64Array;
}

export interface CanonicalizedFrameMeta {
  originX: number;
  originZ: number;
  yawRad: number;
}

export function extractHeadingYawRad(qw: number, qx: number, qy: number, qz: number): number {
  const sinyCosp = 2 * (qw * qy - qz * qx);
  const cosyCosp = 1 - 2 * (qy * qy + qz * qz);
  const yaw = Math.atan2(sinyCosp, cosyCosp);
  return Number.isFinite(yaw) ? yaw : 0;
}

export function extractWheelSteerRadFromFrame(
  core: Float64Array,
  wheelIndex: 0 | 1 | 2 | 3,
): number | null {
  const wqOff = O_WHEEL_QUAT + wheelIndex * 4;
  if (core.length < wqOff + 4) return null;

  let ww = core[wqOff] ?? 0;
  let wx = core[wqOff + 1] ?? 0;
  let wy = core[wqOff + 2] ?? 0;
  let wz = core[wqOff + 3] ?? 0;
  const wNormSq = ww * ww + wx * wx + wy * wy + wz * wz;
  if (!Number.isFinite(wNormSq) || wNormSq <= 1e-12) return null;
  if (Math.abs(wNormSq - 1) > 1e-6) {
    const invW = 1 / Math.sqrt(wNormSq);
    ww *= invW;
    wx *= invW;
    wy *= invW;
    wz *= invW;
  }

  let bw = core[O_BODY_QUAT] ?? 1;
  let bx = core[O_BODY_QUAT + 1] ?? 0;
  let by = core[O_BODY_QUAT + 2] ?? 0;
  let bz = core[O_BODY_QUAT + 3] ?? 0;
  const bNormSq = bw * bw + bx * bx + by * by + bz * bz;
  if (!Number.isFinite(bNormSq) || bNormSq <= 1e-12) {
    bw = 1;
    bx = 0;
    by = 0;
    bz = 0;
  } else if (Math.abs(bNormSq - 1) > 1e-6) {
    const invB = 1 / Math.sqrt(bNormSq);
    bw *= invB;
    bx *= invB;
    by *= invB;
    bz *= invB;
  }

  const rw = bw * ww + bx * wx + by * wy + bz * wz;
  const rx = bw * wx - bx * ww - by * wz + bz * wy;
  const ry = bw * wy + bx * wz - by * ww - bz * wx;
  const rz = bw * wz - bx * wy + by * wx - bz * ww;

  const dirX = 1 - 2 * (ry * ry + rz * rz);
  const negDirZ = 2 * (rw * ry - rx * rz);
  const yaw = Math.atan2(negDirZ, dirX);
  return Number.isFinite(yaw) ? yaw : null;
}

export function extractFrontSteerRadFromFrame(core: Float64Array): number {
  const fl = extractWheelSteerRadFromFrame(core, 0);
  const fr = extractWheelSteerRadFromFrame(core, 1);
  if (fl !== null && fr !== null) return 0.5 * (fl + fr);
  if (fl !== null) return fl;
  if (fr !== null) return fr;
  return 0;
}

function rotatePointSE2Into(
  dst: Float64Array,
  offset: number,
  bx: number,
  bz: number,
  cosYaw: number,
  sinYaw: number,
): void {
  const dx = (dst[offset] ?? 0) - bx;
  const dy = dst[offset + 1] ?? 0;
  const dz = (dst[offset + 2] ?? 0) - bz;
  dst[offset] = dx * cosYaw - dz * sinYaw;
  dst[offset + 1] = dy;
  dst[offset + 2] = dx * sinYaw + dz * cosYaw;
}

function rotateVectorYInto(
  dst: Float64Array,
  offset: number,
  cosYaw: number,
  sinYaw: number,
): void {
  const vx = dst[offset] ?? 0;
  const vy = dst[offset + 1] ?? 0;
  const vz = dst[offset + 2] ?? 0;
  dst[offset] = vx * cosYaw - vz * sinYaw;
  dst[offset + 1] = vy;
  dst[offset + 2] = vx * sinYaw + vz * cosYaw;
}

function leftMultiplyInvYawQuatInto(
  dst: Float64Array,
  offset: number,
  cw: number,
  syHalf: number,
  preserveZero = false,
): void {
  let bw = dst[offset] ?? (preserveZero ? 0 : 1);
  let bx = dst[offset + 1] ?? 0;
  let by = dst[offset + 2] ?? 0;
  let bz = dst[offset + 3] ?? 0;
  const normSq = bw * bw + bx * bx + by * by + bz * bz;
  if (!Number.isFinite(normSq) || normSq <= 1e-12) {
    if (preserveZero) {
      return;
    }
    bw = 1;
    bx = 0;
    by = 0;
    bz = 0;
  } else if (Math.abs(normSq - 1) > 1e-6) {
    const inv = 1 / Math.sqrt(normSq);
    bw *= inv;
    bx *= inv;
    by *= inv;
    bz *= inv;
  }
  dst[offset] = cw * bw - syHalf * by;
  dst[offset + 1] = cw * bx + syHalf * bz;
  dst[offset + 2] = cw * by + syHalf * bw;
  dst[offset + 3] = cw * bz - syHalf * bx;
}

export function canonicalizeFramePair(
  srcCore: Float64Array,
  srcExtension: Float64Array,
  dstCore: Float64Array,
  dstExtension: Float64Array,
  outMeta?: CanonicalizedFrameMeta,
): void {
  const coreLen = Math.min(srcCore.length, dstCore.length);
  if (coreLen > 0) {
    dstCore.set(coreLen === srcCore.length ? srcCore : srcCore.subarray(0, coreLen));
  }
  if (coreLen < dstCore.length) {
    dstCore.fill(0, coreLen);
  }
  const extLen = Math.min(srcExtension.length, dstExtension.length);
  if (extLen > 0) {
    dstExtension.set(extLen === srcExtension.length ? srcExtension : srcExtension.subarray(0, extLen));
  }
  if (extLen < dstExtension.length) {
    dstExtension.fill(0, extLen);
  }

  const rawBx = dstCore[O_BODY_POS] ?? 0;
  const rawBz = dstCore[O_BODY_POS + 2] ?? 0;
  const bx = Number.isFinite(rawBx) ? rawBx : 0;
  const bz = Number.isFinite(rawBz) ? rawBz : 0;

  let qw = dstCore[O_BODY_QUAT] ?? 1;
  let qx = dstCore[O_BODY_QUAT + 1] ?? 0;
  let qy = dstCore[O_BODY_QUAT + 2] ?? 0;
  let qz = dstCore[O_BODY_QUAT + 3] ?? 0;
  const qNormSq = qw * qw + qx * qx + qy * qy + qz * qz;
  if (!Number.isFinite(qNormSq) || qNormSq <= 1e-12) {
    qw = 1;
    qx = 0;
    qy = 0;
    qz = 0;
  } else if (Math.abs(qNormSq - 1) > 1e-6) {
    const inv = 1 / Math.sqrt(qNormSq);
    qw *= inv;
    qx *= inv;
    qy *= inv;
    qz *= inv;
  }

  const yaw = extractHeadingYawRad(qw, qx, qy, qz);
  const cosYaw = Math.cos(yaw);
  const sinYaw = Math.sin(yaw);
  const cw = Math.cos(-yaw * 0.5);
  const syHalf = Math.sin(-yaw * 0.5);

  if (coreLen >= O_BODY_POS + 3) {
    rotatePointSE2Into(dstCore, O_BODY_POS, bx, bz, cosYaw, sinYaw);
  }
  for (let i = 0; i < 4; i += 1) {
    const wpOff = O_WHEEL_POS + i * 3;
    if (coreLen >= wpOff + 3) {
      rotatePointSE2Into(dstCore, wpOff, bx, bz, cosYaw, sinYaw);
    }
    const crOff = O_CONTACT_ROAD + i * 3;
    if (coreLen >= crOff + 3) {
      rotatePointSE2Into(dstCore, crOff, bx, bz, cosYaw, sinYaw);
    }
  }

  if (coreLen >= O_VEL_ROAD + 3) {
    rotateVectorYInto(dstCore, O_VEL_ROAD, cosYaw, sinYaw);
  }

  if (coreLen >= O_BODY_QUAT + 4) {
    leftMultiplyInvYawQuatInto(dstCore, O_BODY_QUAT, cw, syHalf, false);
  }
  for (let i = 0; i < 4; i += 1) {
    const wqOff = O_WHEEL_QUAT + i * 4;
    if (coreLen >= wqOff + 4) {
      leftMultiplyInvYawQuatInto(dstCore, wqOff, cw, syHalf, true);
    }
  }

  if (extLen >= E_CG_WORLD + 3) {
    rotatePointSE2Into(dstExtension, E_CG_WORLD, bx, bz, cosYaw, sinYaw);
  }
  if (extLen >= E_PROJ_WORLD + 3) {
    rotatePointSE2Into(dstExtension, E_PROJ_WORLD, bx, bz, cosYaw, sinYaw);
  }
  if (extLen >= E_EULER_DEG + 3) {
    dstExtension[E_EULER_DEG + 2] = 0;
  }
  if (extLen >= E_AERO_COP_ROAD + 3) {
    rotatePointSE2Into(dstExtension, E_AERO_COP_ROAD, bx, bz, cosYaw, sinYaw);
  }

  if (outMeta) {
    outMeta.originX = bx;
    outMeta.originZ = bz;
    outMeta.yawRad = yaw;
  }
}

export class FrameCanonicalizer {
  private readonly slots: readonly [CanonicalFrameSlot, CanonicalFrameSlot];
  private activeSlot: 0 | 1 = 0;
  private readonly lastMeta: CanonicalizedFrameMeta = {
    originX: 0,
    originZ: 0,
    yawRad: 0,
  };

  constructor(
    coreWords = CORE_FRAME_WORD_COUNT,
    extensionWords = FRAME_EXTENSION_WORD_COUNT,
  ) {
    this.slots = [
      {
        core: new Float64Array(coreWords),
        extension: new Float64Array(extensionWords),
      },
      {
        core: new Float64Array(coreWords),
        extension: new Float64Array(extensionWords),
      },
    ];
  }

  canonicalize(srcCore: Float64Array, srcExtension: Float64Array): CanonicalFrameSlot {
    this.activeSlot = this.activeSlot === 0 ? 1 : 0;
    const dst = this.slots[this.activeSlot];
    canonicalizeFramePair(srcCore, srcExtension, dst.core, dst.extension, this.lastMeta);
    return dst;
  }

  getActiveSlot(): CanonicalFrameSlot {
    return this.slots[this.activeSlot];
  }

  getLastMeta(): Readonly<CanonicalizedFrameMeta> {
    return this.lastMeta;
  }
}
