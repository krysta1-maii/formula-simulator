import { ProtocolException } from './errors';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  isDegradedNaNAllowedFramePairSlot,
} from './frame-layout';

const OFF_FRAME_SEQ = CORE_FRAME_OFFSETS.frame_seq;
const OFF_GEOMETRY_REVISION = CORE_FRAME_OFFSETS.geometry_revision;
const OFF_SETUP_REVISION = CORE_FRAME_OFFSETS.setup_revision;
const OFF_SOLVER_FLAGS = CORE_FRAME_OFFSETS.solver_flags;
const OFF_TIRE_STATUS = CORE_FRAME_OFFSETS.tire_status_code;

const OFF_BODY_QUAT = CORE_FRAME_OFFSETS.body_quat;
const OFF_WHEEL_QUAT_0 = CORE_FRAME_OFFSETS.wheel_quat;
const OFF_WHEEL_QUAT_1 = CORE_FRAME_OFFSETS.wheel_quat + 4;
const OFF_WHEEL_QUAT_2 = CORE_FRAME_OFFSETS.wheel_quat + 8;
const OFF_WHEEL_QUAT_3 = CORE_FRAME_OFFSETS.wheel_quat + 12;

const OFF_EULER_DEG = FRAME_EXTENSION_OFFSETS.euler_deg;

export const CORE_FRAME_DISCRETE_OFFSETS: readonly number[] = Object.freeze([
  OFF_FRAME_SEQ,
  OFF_GEOMETRY_REVISION,
  OFF_SETUP_REVISION,
  OFF_SOLVER_FLAGS,
  OFF_TIRE_STATUS,
  OFF_TIRE_STATUS + 1,
  OFF_TIRE_STATUS + 2,
  OFF_TIRE_STATUS + 3,
] as const);

export const CORE_FRAME_QUAT_OFFSETS: readonly number[] = Object.freeze([
  OFF_BODY_QUAT,
  OFF_WHEEL_QUAT_0,
  OFF_WHEEL_QUAT_1,
  OFF_WHEEL_QUAT_2,
  OFF_WHEEL_QUAT_3,
] as const);

export const FRAME_EXTENSION_ANGLE_DEG_OFFSETS: readonly number[] = Object.freeze([
  OFF_EULER_DEG,
  OFF_EULER_DEG + 1,
  OFF_EULER_DEG + 2,
] as const);

export const FRAME_PAIR_DEGRADED_NAN_OFFSETS: readonly number[] = DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS;

function interpolateContinuousWord(slot: number, va: number, vb: number, alpha: number): number {
  if (Number.isFinite(va) && Number.isFinite(vb)) {
    return va + (vb - va) * alpha;
  }
  if (isDegradedNaNAllowedFramePairSlot(slot)) {
    return va;
  }
  return Number.isFinite(va) ? va : vb;
}

const EXACT_SAMPLE_EPS = 1e-11;

function copySampleInto(
  framesF64: Float64Array,
  sampleIndex: number,
  outCore: Float64Array,
  outExt: Float64Array,
): number {
  const coreBase = sampleIndex * FRAME_PAIR_WORD_COUNT;
  for (let i = 0; i < CORE_FRAME_WORD_COUNT; i += 1) {
    outCore[i] = framesF64[coreBase + i]!;
  }
  const extBase = coreBase + CORE_FRAME_WORD_COUNT;
  for (let i = 0; i < FRAME_EXTENSION_WORD_COUNT; i += 1) {
    outExt[i] = framesF64[extBase + i]!;
  }
  return sampleIndex;
}

function nlerpQuatInto(
  framesF64: Float64Array,
  base0: number,
  base1: number,
  quatOffset: number,
  alpha: number,
  outCore: Float64Array,
): void {
  const i0 = base0 + quatOffset;
  const i1 = base1 + quatOffset;
  const aw = framesF64[i0]!;
  const ax = framesF64[i0 + 1]!;
  const ay = framesF64[i0 + 2]!;
  const az = framesF64[i0 + 3]!;
  let bw = framesF64[i1]!;
  let bx = framesF64[i1 + 1]!;
  let by = framesF64[i1 + 2]!;
  let bz = framesF64[i1 + 3]!;

  if (
    !Number.isFinite(aw) || !Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(az)
    || !Number.isFinite(bw) || !Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bz)
  ) {
    outCore[quatOffset] = aw;
    outCore[quatOffset + 1] = ax;
    outCore[quatOffset + 2] = ay;
    outCore[quatOffset + 3] = az;
    return;
  }

  const dot = aw * bw + ax * bx + ay * by + az * bz;
  if (dot < 0) {
    bw = -bw;
    bx = -bx;
    by = -by;
    bz = -bz;
  }

  const invAlpha = 1 - alpha;
  const rw = aw * invAlpha + bw * alpha;
  const rx = ax * invAlpha + bx * alpha;
  const ry = ay * invAlpha + by * alpha;
  const rz = az * invAlpha + bz * alpha;
  const norm = Math.hypot(rw, rx, ry, rz);

  if (norm > 1e-12) {
    const invNorm = 1 / norm;
    outCore[quatOffset] = rw * invNorm;
    outCore[quatOffset + 1] = rx * invNorm;
    outCore[quatOffset + 2] = ry * invNorm;
    outCore[quatOffset + 3] = rz * invNorm;
    return;
  }

  const aNorm = Math.hypot(aw, ax, ay, az);
  if (aNorm > 1e-12) {
    const invA = 1 / aNorm;
    outCore[quatOffset] = aw * invA;
    outCore[quatOffset + 1] = ax * invA;
    outCore[quatOffset + 2] = ay * invA;
    outCore[quatOffset + 3] = az * invA;
    return;
  }

  outCore[quatOffset] = 1;
  outCore[quatOffset + 1] = 0;
  outCore[quatOffset + 2] = 0;
  outCore[quatOffset + 3] = 0;
}

function lerpAngleDeg(a: number, b: number, alpha: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return a;
  let delta = (b - a) % 360;
  if (delta > 180) delta -= 360;
  else if (delta < -180) delta += 360;
  let out = a + delta * alpha;
  if (out > 180) out -= 360;
  else if (out <= -180) out += 360;
  return out;
}

export function evaluateEpisodeFrameAtTime(
  framesF64: Float64Array,
  sampleCount: number,
  sampleHz: number,
  tSec: number,
  snapToSample: boolean,
  outCore: Float64Array,
  outExt: Float64Array,
): number {
  if (outCore.length !== CORE_FRAME_WORD_COUNT) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `outCore must have length ${CORE_FRAME_WORD_COUNT}, received ${outCore.length}`,
    );
  }
  if (outExt.length !== FRAME_EXTENSION_WORD_COUNT) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `outExt must have length ${FRAME_EXTENSION_WORD_COUNT}, received ${outExt.length}`,
    );
  }
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 1) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `sampleCount must be a positive safe integer, received ${sampleCount}`,
    );
  }
  if (!Number.isFinite(sampleHz) || sampleHz <= 0) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `sampleHz must be a finite positive number, received ${sampleHz}`,
    );
  }
  const requiredWords = sampleCount * FRAME_PAIR_WORD_COUNT;
  if (framesF64.length < requiredWords) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `framesF64 length (${framesF64.length}) is smaller than sampleCount * ${FRAME_PAIR_WORD_COUNT} (${requiredWords})`,
    );
  }

  if (sampleCount === 1) {
    return copySampleInto(framesF64, 0, outCore, outExt);
  }

  const lastIndex = sampleCount - 1;
  if (Number.isNaN(tSec) || tSec <= 0) {
    return copySampleInto(framesF64, 0, outCore, outExt);
  }

  const maxTimeS = lastIndex / sampleHz;
  if (tSec >= maxTimeS) {
    return copySampleInto(framesF64, lastIndex, outCore, outExt);
  }

  const pos = tSec * sampleHz;
  if (snapToSample) {
    let nearest = Math.round(pos);
    if (nearest < 0) nearest = 0;
    else if (nearest > lastIndex) nearest = lastIndex;
    return copySampleInto(framesF64, nearest, outCore, outExt);
  }

  const nearest = Math.round(pos);
  if (Math.abs(pos - nearest) <= EXACT_SAMPLE_EPS) {
    const clamped = nearest < 0 ? 0 : nearest > lastIndex ? lastIndex : nearest;
    return copySampleInto(framesF64, clamped, outCore, outExt);
  }

  const idx0 = Math.floor(pos);
  if (idx0 >= lastIndex) {
    return copySampleInto(framesF64, lastIndex, outCore, outExt);
  }
  const idx1 = idx0 + 1;
  const alpha = pos - idx0;

  const base0 = idx0 * FRAME_PAIR_WORD_COUNT;
  const base1 = idx1 * FRAME_PAIR_WORD_COUNT;

  for (let i = 0; i < CORE_FRAME_WORD_COUNT; i += 1) {
    const va = framesF64[base0 + i]!;
    const vb = framesF64[base1 + i]!;
    outCore[i] = interpolateContinuousWord(i, va, vb, alpha);
  }

  outCore[OFF_FRAME_SEQ] = framesF64[base0 + OFF_FRAME_SEQ]!;
  outCore[OFF_GEOMETRY_REVISION] = framesF64[base0 + OFF_GEOMETRY_REVISION]!;
  outCore[OFF_SETUP_REVISION] = framesF64[base0 + OFF_SETUP_REVISION]!;
  outCore[OFF_SOLVER_FLAGS] = framesF64[base0 + OFF_SOLVER_FLAGS]!;
  outCore[OFF_TIRE_STATUS] = framesF64[base0 + OFF_TIRE_STATUS]!;
  outCore[OFF_TIRE_STATUS + 1] = framesF64[base0 + OFF_TIRE_STATUS + 1]!;
  outCore[OFF_TIRE_STATUS + 2] = framesF64[base0 + OFF_TIRE_STATUS + 2]!;
  outCore[OFF_TIRE_STATUS + 3] = framesF64[base0 + OFF_TIRE_STATUS + 3]!;

  nlerpQuatInto(framesF64, base0, base1, OFF_BODY_QUAT, alpha, outCore);
  nlerpQuatInto(framesF64, base0, base1, OFF_WHEEL_QUAT_0, alpha, outCore);
  nlerpQuatInto(framesF64, base0, base1, OFF_WHEEL_QUAT_1, alpha, outCore);
  nlerpQuatInto(framesF64, base0, base1, OFF_WHEEL_QUAT_2, alpha, outCore);
  nlerpQuatInto(framesF64, base0, base1, OFF_WHEEL_QUAT_3, alpha, outCore);

  const extBase0 = base0 + CORE_FRAME_WORD_COUNT;
  const extBase1 = base1 + CORE_FRAME_WORD_COUNT;
  for (let i = 0; i < FRAME_EXTENSION_WORD_COUNT; i += 1) {
    const va = framesF64[extBase0 + i]!;
    const vb = framesF64[extBase1 + i]!;
    outExt[i] = interpolateContinuousWord(CORE_FRAME_WORD_COUNT + i, va, vb, alpha);
  }

  outExt[OFF_EULER_DEG] = lerpAngleDeg(
    framesF64[extBase0 + OFF_EULER_DEG]!,
    framesF64[extBase1 + OFF_EULER_DEG]!,
    alpha,
  );
  outExt[OFF_EULER_DEG + 1] = lerpAngleDeg(
    framesF64[extBase0 + OFF_EULER_DEG + 1]!,
    framesF64[extBase1 + OFF_EULER_DEG + 1]!,
    alpha,
  );
  outExt[OFF_EULER_DEG + 2] = lerpAngleDeg(
    framesF64[extBase0 + OFF_EULER_DEG + 2]!,
    framesF64[extBase1 + OFF_EULER_DEG + 2]!,
    alpha,
  );

  return idx0;
}
