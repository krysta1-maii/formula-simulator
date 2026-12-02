/**
 * bodyDeform.ts — R3-2 GPU parametric body/decal/detail deformation (TSL).
 *
 * The deformation mathematics is written ONCE, generically, over a tiny "number algebra"
 * (`N`) that is either
 *   - a TSL node (`float`/uniform nodes) -> vertex/normal/tangent shader graph, or
 *   - `Num` (plain JS doubles)          -> CPU mirror used by tests and on-demand probes.
 * Because both instantiations execute the very same source, the CPU-vs-shader parity test
 * (against packages/asset-pipeline/src/deformation.mjs) validates the shader graph itself.
 *
 * Dimension changes (wheelbase / tracks / wheel radius / tire widths / aero flaps) only write
 * 12 float uniforms (< 16). No geometry is rebuilt and no Raycaster is ever used here.
 */
import {
  Fn,
  If,
  Var,
  float,
  uniform,
  vec2,
  vec3,
  vec4,
  uv as tslUv,
  attribute,
  positionGeometry,
  normalGeometry,
  tangentGeometry,
  normalLocal,
  tangentLocal,
} from 'three/tsl';
import type { SpecV3 } from '@fs01/protocol';
import type {
  DeformShaderHooks,
  DeformUniforms,
  DeformUniformValues,
  ManifestAtlasRegion,
  ManifestDualZone,
  ManifestNode,
} from '../types';

/* ------------------------------------------------------------------------------------------ */
/* Reference dimensions & constants (mirror packages/asset-pipeline/src/deformation.mjs)       */
/* ------------------------------------------------------------------------------------------ */

export const REF_DIMS = Object.freeze({
  L: 3.4,
  xF: 1.7,
  xR: -1.7,
  tf: 1.6,
  tr: 1.51,
  zF: 0.8,
  zR: 0.755,
  R: 0.355,
  wF: 0.28,
  wR: 0.375,
});

export const ZONE = Object.freeze({
  front: 0,
  rear: 1,
  bodyRearBridge: 2,
  gearbox: 3,
  frontSpan: 4,
  rearSpan: 5,
  bridge: 6,
  /** Procedural active front flap 1 (flap-local space). */
  frontFlap1: 250,
  /** Procedural active front flap 2 (flap-local space). */
  frontFlap2: 251,
  /** Procedural active rear flap 1 (flap-local space). */
  rearFlap1: 252,
  /** `rear-floor-stays` dual-anchor-sweep (bridge + bodyRearBridge). */
  dualAnchorStay: 254,
  /** `rear-wing-decal` and rear flap 2 in rear-wing-flap2-local space. */
  rearWingFlap2Local: 255,
});

export const BODY_X_SPLIT = -0.58;

export const REAR_WING_FLAP2 = Object.freeze({
  basePosition: Object.freeze([-2.248, 0.872, 0] as const),
  baseAngle: -0.34,
  aeroScale: 0.88,
});

export interface FlapConfig {
  readonly pivot: readonly [number, number];
  readonly baseAngle: number;
  readonly aeroScale: number;
  readonly axle: 'front' | 'rear';
}

export const FLAP_CONFIGS: Readonly<Record<number, FlapConfig>> = Object.freeze({
  250: { pivot: [REF_DIMS.xF + 0.725, 0.14], baseAngle: -0.22, aeroScale: 0.65, axle: 'front' },
  251: { pivot: [REF_DIMS.xF + 0.61, 0.184], baseAngle: -0.32, aeroScale: 1.0, axle: 'front' },
  252: { pivot: [REF_DIMS.xR - 0.425, 0.818], baseAngle: -0.25, aeroScale: 0.7, axle: 'rear' },
  255: {
    pivot: [REAR_WING_FLAP2.basePosition[0], REAR_WING_FLAP2.basePosition[1]],
    baseAngle: REAR_WING_FLAP2.baseAngle,
    aeroScale: REAR_WING_FLAP2.aeroScale,
    axle: 'rear',
  },
});

const DEFAULT_STAY_B_REF_ABS_Z = 0.3674762547016144;

/* ------------------------------------------------------------------------------------------ */
/* Algebra                                                                                     */
/* ------------------------------------------------------------------------------------------ */

// Numbers are either TSL nodes or `Num` instances. Typed loosely on purpose (three's TSL types
// are `any` in this workspace: tsconfig noImplicitAny=false).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type N = any;
export type V3 = [N, N, N];
export type Const = (v: number) => N;

type NumArg = number | Num;
const unwrap = (a: NumArg): number => (typeof a === 'number' ? a : a.v);

export class Bool {
  constructor(readonly v: boolean) {}
  select(a: NumArg, b: NumArg): Num {
    return new Num(this.v ? unwrap(a) : unwrap(b));
  }
  and(o: Bool): Bool {
    return new Bool(this.v && o.v);
  }
  or(o: Bool): Bool {
    return new Bool(this.v || o.v);
  }
}

/** Plain-double mirror of the TSL node chaining API used by the deformation math. */
export class Num {
  constructor(readonly v: number) {}
  add(o: NumArg): Num {
    return new Num(this.v + unwrap(o));
  }
  sub(o: NumArg): Num {
    return new Num(this.v - unwrap(o));
  }
  mul(o: NumArg): Num {
    return new Num(this.v * unwrap(o));
  }
  div(o: NumArg): Num {
    return new Num(this.v / unwrap(o));
  }
  min(o: NumArg): Num {
    return new Num(Math.min(this.v, unwrap(o)));
  }
  max(o: NumArg): Num {
    return new Num(Math.max(this.v, unwrap(o)));
  }
  clamp(lo: NumArg, hi: NumArg): Num {
    return new Num(Math.min(Math.max(this.v, unwrap(lo)), unwrap(hi)));
  }
  sqrt(): Num {
    return new Num(Math.sqrt(this.v));
  }
  abs(): Num {
    return new Num(Math.abs(this.v));
  }
  sin(): Num {
    return new Num(Math.sin(this.v));
  }
  cos(): Num {
    return new Num(Math.cos(this.v));
  }
  negate(): Num {
    return new Num(-this.v);
  }
  oneMinus(): Num {
    return new Num(1 - this.v);
  }
  lessThan(o: NumArg): Bool {
    return new Bool(this.v < unwrap(o));
  }
  lessThanEqual(o: NumArg): Bool {
    return new Bool(this.v <= unwrap(o));
  }
  greaterThan(o: NumArg): Bool {
    return new Bool(this.v > unwrap(o));
  }
  greaterThanEqual(o: NumArg): Bool {
    return new Bool(this.v >= unwrap(o));
  }
  equal(o: NumArg): Bool {
    return new Bool(this.v === unwrap(o));
  }
}

export const jsConst: Const = (v) => new Num(v);
export const tslConst: Const = (v) => float(v);

/** Memoize a TSL intermediate as a shader local variable (prevents exponential DAG expansion). */
const memo = (x: N, k: Const): N => (k === tslConst && typeof x?.toVar === 'function' ? x.toVar() : x);
const memo3 = (v: V3, k: Const): V3 =>
  k === tslConst && typeof v[0]?.toVar === 'function'
    ? (() => {
        const vv = Var(vec3(v[0], v[1], v[2]));
        return [vv.x, vv.y, vv.z];
      })()
    : v;

const dot3 = (a: V3, b: V3): N => a[0].mul(b[0]).add(a[1].mul(b[1])).add(a[2].mul(b[2]));
const cross3 = (a: V3, b: V3): V3 => [
  a[1].mul(b[2]).sub(a[2].mul(b[1])),
  a[2].mul(b[0]).sub(a[0].mul(b[2])),
  a[0].mul(b[1]).sub(a[1].mul(b[0])),
];
const scale3 = (a: V3, s: N): V3 => [a[0].mul(s), a[1].mul(s), a[2].mul(s)];
const add3 = (a: V3, b: V3): V3 => [a[0].add(b[0]), a[1].add(b[1]), a[2].add(b[2])];
const sub3 = (a: V3, b: V3): V3 => [a[0].sub(b[0]), a[1].sub(b[1]), a[2].sub(b[2])];
const guardLen = (len: N): N => len.greaterThan(0).select(len, 1);
/** normalize with the reference `hypot(...) || 1` guard. */
const normalize3 = (a: V3, k?: Const): V3 => {
  const len = memo(guardLen(dot3(a, a).sqrt()), k ?? jsConst);
  return [a[0].div(len), a[1].div(len), a[2].div(len)];
};

/* ------------------------------------------------------------------------------------------ */
/* Dimensions                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface DeformDimsN {
  L: N;
  tf: N;
  tr: N;
  R: N;
  wR: N;
  dFront: N;
  dRear: N;
  frontSpanScale: N;
  rearSpanScale: N;
  aeroFront: N;
  aeroRear: N;
}

export interface DeformDimsLike {
  readonly wheelbase: number;
  readonly trackFront: number;
  readonly trackRear: number;
  readonly wheelRadius: number;
  readonly tireWidthF?: number;
  readonly tireWidthR: number;
}

const clampNum = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** Write the 12 float uniform values into `out` without heap allocation. */
export function computeDeformUniformValuesInto(
  dims: DeformDimsLike,
  aeroFront: number,
  aeroRear: number,
  out: DeformUniformValues,
): DeformUniformValues {
  const L = dims.wheelbase;
  out.wheelbase = L;
  out.trackFront = dims.trackFront;
  out.trackRear = dims.trackRear;
  out.wheelRadius = dims.wheelRadius;
  out.tireWidthF = dims.tireWidthF ?? REF_DIMS.wF;
  out.tireWidthR = dims.tireWidthR;
  out.dFront = L / 2 - REF_DIMS.xF;
  out.dRear = -L / 2 - REF_DIMS.xR;
  out.frontSpanScale = (dims.trackFront + 0.2) / 1.8;
  out.rearSpanScale = clampNum(dims.trackRear / 2 - 0.22, 0.44, 0.58) / 0.535;
  out.aeroFlapFrontRad = aeroFront;
  out.aeroFlapRearRad = aeroRear;
  return out;
}

/** The 12 float uniform values derived from spec dimensions (exactly what is uploaded to the GPU). */
export function computeDeformUniformValues(
  dims: DeformDimsLike,
  aeroFlapRad: readonly [number, number] = [0, 0],
): DeformUniformValues {
  return computeDeformUniformValuesInto(dims, aeroFlapRad[0], aeroFlapRad[1], {
    wheelbase: 0,
    trackFront: 0,
    trackRear: 0,
    wheelRadius: 0,
    tireWidthF: 0,
    tireWidthR: 0,
    dFront: 0,
    dRear: 0,
    frontSpanScale: 0,
    rearSpanScale: 0,
    aeroFlapFrontRad: 0,
    aeroFlapRearRad: 0,
  });
}

export function dimsFromUniformValues(v: DeformUniformValues, k: Const): DeformDimsN {
  return {
    L: k(v.wheelbase),
    tf: k(v.trackFront),
    tr: k(v.trackRear),
    R: k(v.wheelRadius),
    wR: k(v.tireWidthR),
    dFront: k(v.dFront),
    dRear: k(v.dRear),
    frontSpanScale: k(v.frontSpanScale),
    rearSpanScale: k(v.rearSpanScale),
    aeroFront: k(v.aeroFlapFrontRad),
    aeroRear: k(v.aeroFlapRearRad),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Zone mapping (position + analytic Jacobian terms)                                           */
/* ------------------------------------------------------------------------------------------ */

interface FloorParams {
  xDiffOut: N;
  xCutOut: N;
  xFrontOut: N;
  sFront: N;
  sMid: N;
  sRear: N;
}

const X_DIFF_REF = REF_DIMS.xR + 0.12;
const X_CUT_REF = REF_DIMS.xR + 0.355;
const X_FRONT_REF = REF_DIMS.xF - 1.0;
const Z_CORE = 0.22;

function floorParamsG(d: DeformDimsN, k: Const = jsConst): FloorParams {
  const xDiffOut = memo(d.dRear.add(X_DIFF_REF), k);
  const xCutOut = memo(d.L.mul(-0.5).add(d.R.add(0.042).max(0.355)), k);
  const xFrontOut = memo(d.dFront.add(X_FRONT_REF), k);
  const fss = d.frontSpanScale;
  const sFront = memo(fss.mul(0.9).sub(Z_CORE).div(0.9 - Z_CORE).clamp(0.45, 1.35), k);
  const midRatio = d.tf.min(d.tr).div(Math.min(REF_DIMS.tf, REF_DIMS.tr));
  const sMidRaw = midRatio.mul(0.668).sub(Z_CORE).div(0.668 - Z_CORE);
  const sMidMax = fss.mul(0.9).sub(0.055).sub(Z_CORE).div(0.718 - Z_CORE);
  const sMid = memo(sMidRaw.min(sMidMax).clamp(0.5, 1.3), k);
  const rearTrackTarget = d.tr.div(REF_DIMS.tr).mul(0.485);
  const rearTyreLimit = d.tr.mul(0.5).sub(d.wR.mul(0.5)).sub(0.04);
  const zRearTarget = rearTrackTarget.min(rearTyreLimit).max(Z_CORE + 0.12);
  const sRear = memo(zRearTarget.sub(Z_CORE).div(0.485 - Z_CORE).clamp(0.45, 1.3), k);
  return { xDiffOut, xCutOut, xFrontOut, sFront, sMid, sRear };
}

interface FloorMap {
  x: N;
  z: N;
  sx: N;
  sz: N;
  szx: N;
}

function mapFloorG(d: DeformDimsN, p: FloorParams, xRef: N, zRef: N, k: Const): FloorMap {
  const spanA = X_CUT_REF - X_DIFF_REF;
  const spanB = X_FRONT_REF - X_CUT_REF;
  const c1 = xRef.lessThanEqual(X_DIFF_REF);
  const c2 = xRef.lessThanEqual(X_CUT_REF);
  const c3 = xRef.lessThan(X_FRONT_REF);
  const dOutA = memo(p.xCutOut.sub(p.xDiffOut), k);
  const dOutB = memo(p.xFrontOut.sub(p.xCutOut), k);
  const xA = xRef.add(d.dRear);
  const xB = p.xDiffOut.add(dOutA.mul(xRef.sub(X_DIFF_REF).div(spanA)));
  const xC = p.xCutOut.add(dOutB.mul(xRef.sub(X_CUT_REF).div(spanB)));
  const xD = xRef.add(d.dFront);
  const xOut = memo(c1.select(xA, c2.select(xB, c3.select(xC, xD))), k);
  const sx = memo(c1.select(1, c2.select(dOutA.div(spanA), c3.select(dOutB.div(spanB), 1))), k);

  const az = memo(zRef.abs(), k);
  const u1 = memo(xRef.sub(X_CUT_REF).div(0.16).clamp(0, 1), k);
  const w1 = memo(u1.mul(u1).mul(u1.mul(-2).add(3)), k);
  const dw1 = memo(u1.greaterThan(0).and(u1.lessThan(1)).select(u1.mul(u1.oneMinus()).mul(6).div(0.16), 0), k);
  const u2 = memo(xRef.sub(0.18).div(0.28).clamp(0, 1), k);
  const w2 = memo(u2.mul(u2).mul(u2.mul(-2).add(3)), k);
  const dw2 = memo(u2.greaterThan(0).and(u2.lessThan(1)).select(u2.mul(u2.oneMinus()).mul(6).div(0.28), 0), k);
  const sMidMinusRear = memo(p.sMid.sub(p.sRear), k);
  const sFrontMinusMid = memo(p.sFront.sub(p.sMid), k);
  const sZ = memo(p.sRear.add(sMidMinusRear.mul(w1)).add(sFrontMinusMid.mul(w2)), k);
  const dsZ = memo(sMidMinusRear.mul(dw1).add(sFrontMinusMid.mul(dw2)), k);
  const sign = memo(zRef.lessThan(0).select(-1, 1), k);
  const excess = memo(az.sub(Z_CORE), k);
  const outside = az.greaterThan(Z_CORE);
  const zOut = memo(outside.select(sign.mul(excess.mul(sZ).add(Z_CORE)), zRef), k);
  const sz = memo(outside.select(sZ, k(1)), k);
  const szx = memo(outside.select(sign.mul(excess).mul(dsZ), k(0)), k);
  return { x: xOut, z: zOut, sx, sz, szx };
}

function bodyBridgeXG(d: DeformDimsN, x: N): { x: N; sx: N } {
  const span = BODY_X_SPLIT - REF_DIMS.xR;
  const diff = d.dFront.sub(d.dRear);
  const hiSide = x.greaterThanEqual(BODY_X_SPLIT);
  const loSide = x.lessThanEqual(REF_DIMS.xR);
  const t = x.sub(REF_DIMS.xR).div(span);
  const xMid = x.add(d.dRear).add(diff.mul(t));
  const xOut = hiSide.select(x.add(d.dFront), loSide.select(x.add(d.dRear), xMid));
  const sx = hiSide.select(1, loSide.select(1, diff.div(span).add(1)));
  return { x: xOut, sx };
}

interface Mapped {
  x: N;
  y: N;
  z: N;
  sx: N;
  sz: N;
  szx: N;
}

function mapZoneG(d: DeformDimsN, zone: number, x: N, y: N, z: N, k: Const): Mapped {
  const one = k(1);
  const zero = k(0);
  switch (zone) {
    case ZONE.front:
      return { x: x.add(d.dFront), y, z, sx: one, sz: one, szx: zero };
    case ZONE.rear:
      return { x: x.add(d.dRear), y, z, sx: one, sz: one, szx: zero };
    case ZONE.bodyRearBridge: {
      const m = bodyBridgeXG(d, x);
      return { x: m.x, y, z, sx: m.sx, sz: one, szx: zero };
    }
    case ZONE.gearbox: {
      const ext = d.L.sub(REF_DIMS.L).mul(1.1).max(0);
      const gx0 = REF_DIMS.xR + 0.15;
      const tFront = x.sub(gx0).div(0.65).clamp(0, 1);
      const interior = tFront.greaterThan(0).and(tFront.lessThan(1));
      return {
        x: x.add(d.dRear).add(ext.mul(tFront)),
        y,
        z,
        sx: interior.select(ext.div(0.65).add(1), 1),
        sz: one,
        szx: zero,
      };
    }
    case ZONE.frontSpan:
      return { x: x.add(d.dFront), y, z: z.mul(d.frontSpanScale), sx: one, sz: d.frontSpanScale, szx: zero };
    case ZONE.rearSpan:
      return { x: x.add(d.dRear), y, z: z.mul(d.rearSpanScale), sx: one, sz: d.rearSpanScale, szx: zero };
    case ZONE.bridge: {
      const fp = floorParamsG(d, k);
      const m = mapFloorG(d, fp, x, z, k);
      return { x: m.x, y, z: m.z, sx: m.sx, sz: m.sz, szx: m.szx };
    }
    default:
      throw new RangeError(`mapZoneG: not a standard zone: ${zone}`);
  }
}

export interface Deformed {
  p: V3;
  n: V3;
  t: V3;
}

/**
 * Gram–Schmidt orthogonalization of deformed tangent `jt` against unit normal `nn`,
 * guarding `oLen` against 0 before division and falling back to an orthogonal cross vector.
 */
function orthogonalizeTangentG(nn: V3, jt: V3, k: Const): V3 {
  const proj = dot3(nn, jt);
  const o: V3 = memo3(sub3(jt, scale3(nn, proj)), k);
  const oLen = memo(dot3(o, o).sqrt(), k);
  const safeOLen = memo(guardLen(oLen), k);
  // Fallback when degenerate: cross(u, n') with u = (|ny|<0.9 ? (0,1,0) : (1,0,0)).
  const useY = nn[1].abs().lessThan(0.9);
  const ux = memo(useY.select(0, 1), k);
  const uy = memo(useY.select(1, 0), k);
  const fb: V3 = memo3([uy.mul(nn[2]), ux.negate().mul(nn[2]), ux.mul(nn[1]).sub(uy.mul(nn[0]))], k);
  const fbLen = memo(guardLen(dot3(fb, fb).sqrt()), k);
  const good = oLen.greaterThan(1e-8);
  return [
    good.select(o[0].div(safeOLen), fb[0].div(fbLen)),
    good.select(o[1].div(safeOLen), fb[1].div(fbLen)),
    good.select(o[2].div(safeOLen), fb[2].div(fbLen)),
  ];
}

/** Standard zones 0..6: position map + analytic J^-T normal + deformTangent (Gram–Schmidt). */
function standardZoneG(d: DeformDimsN, zone: number, p: V3, n: V3, t: V3, k: Const): Deformed {
  const m = mapZoneG(d, zone, p[0], p[1], p[2], k);
  const safeSx = memo(guardLen(m.sx), k);
  const safeSz = memo(guardLen(m.sz), k);
  // Normal: (n.x - szx/sz*n.z)/sx, n.y, n.z/sz  (J^-T), then normalize.
  const ntx = n[0].sub(m.szx.div(safeSz).mul(n[2])).div(safeSx);
  const ntz = n[2].div(safeSz);
  const nn = memo3(normalize3([ntx, n[1], ntz], k), k);
  // J * t = [sx*tx, ty, szx*tx + sz*tz]
  const jt: V3 = memo3([m.sx.mul(t[0]), t[1], m.szx.mul(t[0]).add(m.sz.mul(t[2]))], k);
  const tt = orthogonalizeTangentG(nn, jt, k);
  return { p: [m.x, m.y, m.z], n: nn, t: tt };
}

/** Active-flap local space: p_world = T(pivot + d) * Rz(base + aero*scale) * diag(1,1,spanScale) * p_local. */
function flapZoneG(d: DeformDimsN, cfg: FlapConfig, p: V3, n: V3, t: V3, k: Const): Deformed {
  const front = cfg.axle === 'front';
  const shift = front ? d.dFront : d.dRear;
  const aero = front ? d.aeroFront : d.aeroRear;
  const span = front ? d.frontSpanScale : d.rearSpanScale;
  const ang = memo(aero.mul(cfg.aeroScale).add(cfg.baseAngle), k);
  const c = memo(ang.cos(), k);
  const s = memo(ang.sin(), k);
  const rot = (v: V3): V3 => [c.mul(v[0]).sub(s.mul(v[1])), s.mul(v[0]).add(c.mul(v[1])), v[2]];
  const pl: V3 = [p[0], p[1], p[2].mul(span)];
  const pw = rot(pl);
  const world: V3 = [pw[0].add(shift.add(cfg.pivot[0])), pw[1].add(cfg.pivot[1]), pw[2]];
  const safeSpan = memo(guardLen(span), k);
  const nn = memo3(normalize3(rot([n[0], n[1], n[2].div(safeSpan)]), k), k);
  const jt = memo3(rot([t[0], t[1], t[2].mul(span)]), k);
  const tt = orthogonalizeTangentG(nn, jt, k);
  return { p: world, n: nn, t: tt };
}

export interface StayConsts {
  readonly stayA: {
    readonly refX: number;
    readonly refY: number;
    readonly refAbsZ: number;
    readonly floorRefAbsZ: number;
    readonly zInsetM: number;
  };
  readonly stayB: { readonly refX: number; readonly refY: number; readonly refAbsZ: number };
}

export function stayConstsFromManifest(dual?: ManifestDualZone | null): StayConsts {
  const a = dual?.anchors?.stayA;
  const b = dual?.anchors?.stayB;
  return {
    stayA: {
      refX: a?.refX ?? -1.15,
      refY: a?.refY ?? 0.115,
      refAbsZ: a?.refAbsZ ?? 0.664,
      floorRefAbsZ: a?.floorRefAbsZ ?? 0.668,
      zInsetM: a?.zInsetM ?? -0.004,
    },
    stayB: {
      refX: b?.refX ?? -1.11,
      refY: b?.refY ?? 0.34,
      refAbsZ: b?.refAbsZ ?? DEFAULT_STAY_B_REF_ABS_Z,
    },
  };
}

interface StayFrame {
  T: V3;
  U: V3;
  V: V3;
  len: N;
}

function stayFrameG(a: V3, b: V3, k: Const): StayFrame {
  const dv = sub3(b, a);
  const len = memo(guardLen(dot3(dv, dv).sqrt()), k);
  const T: V3 = memo3([dv[0].div(len), dv[1].div(len), dv[2].div(len)], k);
  const useX = T[1].abs().greaterThan(0.94);
  const vh: V3 = [useX.select(1, 0), useX.select(0, 1), k(0)];
  const U = memo3(normalize3(cross3(vh, T), k), k);
  const V = memo3(normalize3(cross3(T, U), k), k);
  return { T, U, V, len };
}

/** Zone 254 dual-anchor-sweep (weight 0 = stayA/bridge, 1 = stayB/bodyRearBridge). */
function stayZoneG(d: DeformDimsN, sc: StayConsts, p: V3, n: V3, t: V3, weight: N, k: Const): Deformed {
  const sign = memo(p[2].lessThan(0).select(-1, 1), k);
  const fp = floorParamsG(d, k);
  const fPt = mapFloorG(d, fp, k(sc.stayA.refX), sign.mul(sc.stayA.floorRefAbsZ), k);
  const bx = memo(bodyBridgeXG(d, k(sc.stayB.refX)).x, k);
  const refA: V3 = memo3([k(sc.stayA.refX), k(sc.stayA.refY), sign.mul(sc.stayA.refAbsZ)], k);
  const refB: V3 = memo3([k(sc.stayB.refX), k(sc.stayB.refY), sign.mul(sc.stayB.refAbsZ)], k);
  const newA: V3 = memo3([fPt.x, k(sc.stayA.refY), fPt.z.add(sign.mul(sc.stayA.zInsetM))], k);
  const newB: V3 = memo3([bx, k(sc.stayB.refY), sign.mul(sc.stayB.refAbsZ)], k);
  const f0 = stayFrameG(refA, refB, k);
  const f1 = stayFrameG(newA, newB, k);
  const rel = memo3(sub3(p, refA), k);
  const u = memo(dot3(rel, f0.U), k);
  const v = memo(dot3(rel, f0.V), k);
  const along = memo(weight.mul(f1.len), k);
  const pos: V3 = add3(add3(newA, scale3(f1.T, along)), add3(scale3(f1.U, u), scale3(f1.V, v)));
  const nLocal: V3 = [dot3(n, f0.T).mul(f0.len.div(f1.len)), dot3(n, f0.U), dot3(n, f0.V)];
  const nn = memo3(normalize3(add3(add3(scale3(f1.T, nLocal[0]), scale3(f1.U, nLocal[1])), scale3(f1.V, nLocal[2])), k), k);
  const tLocal: V3 = [dot3(t, f0.T).mul(f1.len.div(f0.len)), dot3(t, f0.U), dot3(t, f0.V)];
  const tRaw = memo3(add3(add3(scale3(f1.T, tLocal[0]), scale3(f1.U, tLocal[1])), scale3(f1.V, tLocal[2])), k);
  const tt = orthogonalizeTangentG(nn, tRaw, k);
  return { p: pos, n: nn, t: tt };
}

export interface DeformOptions {
  readonly stay?: StayConsts;
}

/** Deform one vertex for a compile-time-known zone id. */
export function deformZoneG(
  d: DeformDimsN,
  zone: number,
  p: V3,
  n: V3,
  t: V3,
  weight: N,
  k: Const,
  opts: DeformOptions = {},
): Deformed {
  if (zone >= 0 && zone <= ZONE.bridge) return standardZoneG(d, zone, p, n, t, k);
  if (zone === ZONE.dualAnchorStay) return stayZoneG(d, opts.stay ?? stayConstsFromManifest(null), p, n, t, weight, k);
  const flap = FLAP_CONFIGS[zone];
  if (flap) return flapZoneG(d, flap, p, n, t, k);
  throw new RangeError(`Unknown deformation zone id: ${zone}`);
}

const DYNAMIC_ZONE_IDS = [0, 1, 2, 3, 4, 5, 6, 250, 251, 252, 254, 255] as const;

/** Deform one vertex for a runtime zone id (per-vertex `aZone` attribute): TSL branches via If/ElseIf + Var. */
export function deformDynamicZoneG(
  d: DeformDimsN,
  zone: N,
  p: V3,
  n: V3,
  t: V3,
  weight: N,
  k: Const,
  opts: DeformOptions = {},
): Deformed {
  if (k === jsConst) {
    const id = Math.round(unwrap(zone));
    const chosen = (DYNAMIC_ZONE_IDS as readonly number[]).includes(id) ? id : ZONE.rearWingFlap2Local;
    return deformZoneG(d, chosen, p, n, t, weight, k, opts);
  }
  const outP = Var(vec3(p[0], p[1], p[2]));
  const outN = Var(vec3(n[0], n[1], n[2]));
  const outT = Var(vec3(t[0], t[1], t[2]));
  const write = (res: Deformed): void => {
    outP.assign(vec3(res.p[0], res.p[1], res.p[2]));
    outN.assign(vec3(res.n[0], res.n[1], res.n[2]));
    outT.assign(vec3(res.t[0], res.t[1], res.t[2]));
  };
  let chain = If(zone.sub(DYNAMIC_ZONE_IDS[0]).abs().lessThan(0.5), () => {
    write(deformZoneG(d, DYNAMIC_ZONE_IDS[0], p, n, t, weight, k, opts));
  });
  for (let i = 1; i < DYNAMIC_ZONE_IDS.length - 1; i += 1) {
    const id = DYNAMIC_ZONE_IDS[i]!;
    chain = chain.ElseIf(zone.sub(id).abs().lessThan(0.5), () => {
      write(deformZoneG(d, id, p, n, t, weight, k, opts));
    });
  }
  chain.Else(() => {
    write(deformZoneG(d, DYNAMIC_ZONE_IDS[DYNAMIC_ZONE_IDS.length - 1]!, p, n, t, weight, k, opts));
  });
  return {
    p: [outP.x, outP.y, outP.z],
    n: [outN.x, outN.y, outN.z],
    t: [outT.x, outT.y, outT.z],
  };
}

/* ------------------------------------------------------------------------------------------ */
/* CPU mirror (tests, probes, SceneProbe)                                                      */
/* ------------------------------------------------------------------------------------------ */

export interface CpuDeformResult {
  position: [number, number, number];
  normal: [number, number, number];
  tangent: [number, number, number];
}

const toNum3 = (v: ArrayLike<number>): V3 => [new Num(v[0] ?? 0), new Num(v[1] ?? 0), new Num(v[2] ?? 0)];
const fromNum3 = (v: V3): [number, number, number] => [v[0].v, v[1].v, v[2].v];

/**
 * CPU evaluation of the *same* generic deformation graph the shader is built from.
 * `p`/`n`/`t` are metric reference-space inputs (dequantized). `weight` is `_ZONE_WEIGHT`.
 */
export function deformVertexCPU(
  zone: number,
  p: ArrayLike<number>,
  dims: DeformDimsLike,
  extra: {
    normal?: ArrayLike<number>;
    tangent?: ArrayLike<number>;
    weight?: number;
    aeroFlapRad?: readonly [number, number];
    stay?: StayConsts;
  } = {},
): CpuDeformResult {
  const d = dimsFromUniformValues(computeDeformUniformValues(dims, extra.aeroFlapRad ?? [0, 0]), jsConst);
  const out = deformZoneG(
    d,
    zone,
    toNum3(p),
    toNum3(extra.normal ?? [0, 1, 0]),
    toNum3(extra.tangent ?? [1, 0, 0]),
    new Num(extra.weight ?? 0),
    jsConst,
    extra.stay ? { stay: extra.stay } : {},
  );
  return { position: fromNum3(out.p), normal: fromNum3(out.n), tangent: fromNum3(out.t) };
}

/** Same as `deformVertexCPU` but with the runtime zone-select path (exercises `aZone` merged meshes). */
export function deformVertexDynamicCPU(
  zone: number,
  p: ArrayLike<number>,
  dims: DeformDimsLike,
  extra: Parameters<typeof deformVertexCPU>[3] = {},
): CpuDeformResult {
  const d = dimsFromUniformValues(computeDeformUniformValues(dims, extra.aeroFlapRad ?? [0, 0]), jsConst);
  const out = deformDynamicZoneG(
    d,
    new Num(zone),
    toNum3(p),
    toNum3(extra.normal ?? [0, 1, 0]),
    toNum3(extra.tangent ?? [1, 0, 0]),
    new Num(extra.weight ?? 0),
    jsConst,
    extra.stay ? { stay: extra.stay } : {},
  );
  return { position: fromNum3(out.p), normal: fromNum3(out.n), tangent: fromNum3(out.t) };
}

/* ------------------------------------------------------------------------------------------ */
/* Uvs                                                                                         */
/* ------------------------------------------------------------------------------------------ */

export type UvRoleSpec =
  | { role: 'closedShell'; scale: readonly [number, number]; offset: readonly [number, number] }
  | { role: 'detailMesh'; scale: readonly [number, number]; offset: readonly [number, number] }
  | {
      role: 'decalPatch';
      atlas?: {
        uvTopLeft: readonly [number, number];
        uvSize: readonly [number, number];
        uvClamp: readonly [number, number, number, number];
      } | null;
    };

export function uvSpecFromManifest(node: ManifestNode, atlasRegion?: ManifestAtlasRegion | null): UvRoleSpec {
  if (node.primitiveRole === 'decalPatch') {
    const b = node.atlasBinding;
    const a = atlasRegion ?? null;
    const src = b ?? a;
    return {
      role: 'decalPatch',
      atlas: src ? { uvTopLeft: src.uvTopLeft, uvSize: src.uvSize, uvClamp: src.uvClamp } : null,
    };
  }
  return { role: node.primitiveRole, scale: node.uvQuantization.scale, offset: node.uvQuantization.offset };
}

/** CPU uv bake (used when merging GLB nodes into batched geometry — one-time at build). */
export function bakeUv(spec: UvRoleSpec, u: number, v: number): [number, number] {
  if (spec.role === 'decalPatch') {
    const a = spec.atlas;
    if (!a) return [u, v];
    const cu = Math.min(Math.max(u * a.uvSize[0] + a.uvTopLeft[0], a.uvClamp[0]), a.uvClamp[2]);
    const cv = Math.min(Math.max(v * a.uvSize[1] + a.uvTopLeft[1], a.uvClamp[1]), a.uvClamp[3]);
    return [cu, cv];
  }
  return [u * spec.scale[0] + spec.offset[0], v * spec.scale[1] + spec.offset[1]];
}

/** Procedural (non-GLB) bottom-up uvs sampling top-left `.ktx2` must use v' = 1 - v (contract §12.1). */
export const flipV = <T extends { y: unknown }>(uvNode: T): any => vec2((uvNode as any).x, (uvNode as any).y.oneMinus());

export function uvNodeFromSpec(spec: UvRoleSpec): any {
  const base = tslUv();
  if (spec.role === 'decalPatch') {
    const a = spec.atlas;
    if (!a) return base;
    const mapped = base.mul(vec2(a.uvSize[0], a.uvSize[1])).add(vec2(a.uvTopLeft[0], a.uvTopLeft[1]));
    return mapped.max(vec2(a.uvClamp[0], a.uvClamp[1])).min(vec2(a.uvClamp[2], a.uvClamp[3]));
  }
  return base.mul(vec2(spec.scale[0], spec.scale[1])).add(vec2(spec.offset[0], spec.offset[1]));
}

/** Per-vertex atlas region UV clamp node for merged multi-region text decal meshes (`aUvClamp` vec4). */
export function clampedAtlasUvNode(): any {
  const bounds = attribute('aUvClamp', 'vec4');
  return tslUv().max(vec2(bounds.x, bounds.y)).min(vec2(bounds.z, bounds.w));
}

/* ------------------------------------------------------------------------------------------ */
/* Uniforms                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export const DEFORM_UNIFORM_FLOAT_COUNT = 12;

export interface BodyDeformUniforms extends DeformUniforms {
  readonly tslFull: {
    readonly wheelbase: N;
    readonly trackFront: N;
    readonly trackRear: N;
    readonly wheelRadius: N;
    readonly tireWidthF: N;
    readonly tireWidthR: N;
    readonly dFront: N;
    readonly dRear: N;
    readonly frontSpanScale: N;
    readonly rearSpanScale: N;
    readonly aeroFlapFrontRad: N;
    readonly aeroFlapRearRad: N;
  };
  /** Number of uniform writes performed so far (tests assert no per-dim rebuild, only uniform writes). */
  readonly writeCount: number;
}

const UNIFORM_KEYS: readonly (keyof DeformUniformValues)[] = [
  'wheelbase',
  'trackFront',
  'trackRear',
  'wheelRadius',
  'tireWidthF',
  'tireWidthR',
  'dFront',
  'dRear',
  'frontSpanScale',
  'rearSpanScale',
  'aeroFlapFrontRad',
  'aeroFlapRearRad',
];

export function createDeformUniforms(initial?: SpecV3 | DeformDimsLike): BodyDeformUniforms {
  const spec0: DeformDimsLike = initial ?? {
    wheelbase: REF_DIMS.L,
    trackFront: REF_DIMS.tf,
    trackRear: REF_DIMS.tr,
    wheelRadius: REF_DIMS.R,
    tireWidthF: REF_DIMS.wF,
    tireWidthR: REF_DIMS.wR,
  };
  const values: DeformUniformValues = computeDeformUniformValues(spec0);
  const scratchNext: DeformUniformValues = { ...values };
  const nodes = {
    wheelbase: uniform(values.wheelbase),
    trackFront: uniform(values.trackFront),
    trackRear: uniform(values.trackRear),
    wheelRadius: uniform(values.wheelRadius),
    tireWidthF: uniform(values.tireWidthF),
    tireWidthR: uniform(values.tireWidthR),
    dFront: uniform(values.dFront),
    dRear: uniform(values.dRear),
    frontSpanScale: uniform(values.frontSpanScale),
    rearSpanScale: uniform(values.rearSpanScale),
    aeroFlapFrontRad: uniform(values.aeroFlapFrontRad),
    aeroFlapRearRad: uniform(values.aeroFlapRearRad),
  };
  let writes = 0;
  const self: BodyDeformUniforms = {
    values,
    tsl: {
      dFront: nodes.dFront,
      dRear: nodes.dRear,
      frontSpanScale: nodes.frontSpanScale,
      rearSpanScale: nodes.rearSpanScale,
      wheelRadius: nodes.wheelRadius,
      tireWidthF: nodes.tireWidthF,
      tireWidthR: nodes.tireWidthR,
      aeroFlapFrontRad: nodes.aeroFlapFrontRad,
      aeroFlapRearRad: nodes.aeroFlapRearRad,
    },
    tslFull: nodes,
    get writeCount() {
      return writes;
    },
    update(spec: SpecV3 | DeformDimsLike, aeroFlapRad?: readonly [number, number]): void {
      const af = aeroFlapRad ? aeroFlapRad[0] : values.aeroFlapFrontRad;
      const ar = aeroFlapRad ? aeroFlapRad[1] : values.aeroFlapRearRad;
      computeDeformUniformValuesInto(spec, af, ar, scratchNext);
      for (let i = 0; i < UNIFORM_KEYS.length; i += 1) {
        const key = UNIFORM_KEYS[i]!;
        const nv = scratchNext[key];
        if (values[key] !== nv) {
          values[key] = nv;
          nodes[key].value = nv;
          writes += 1;
        }
      }
    },
    getUniformCount(): number {
      return DEFORM_UNIFORM_FLOAT_COUNT;
    },
  };
  return self;
}

/* ------------------------------------------------------------------------------------------ */
/* TSL shader hooks                                                                            */
/* ------------------------------------------------------------------------------------------ */

interface DequantParams {
  scale: number;
  translation: [number, number, number];
}

/** Per-node `KHR_mesh_quantization` dequantization: p_metric = node.matrix * p_stored (uniform scale + translation). */
export function dequantFromMatrix(matrix: { elements: ArrayLike<number> } | null | undefined): DequantParams {
  if (!matrix) return { scale: 1, translation: [0, 0, 0] };
  const e = matrix.elements;
  const g = (i: number): number => e[i] ?? 0;
  const sx = Math.hypot(g(0), g(1), g(2));
  const sy = Math.hypot(g(4), g(5), g(6));
  const sz = Math.hypot(g(8), g(9), g(10));
  const tol = 1e-5 * Math.max(sx, sy, sz, 1);
  if (Math.abs(sx - sy) > tol || Math.abs(sx - sz) > tol) {
    throw new RangeError(`dequantFromMatrix: non-uniform node scale (${sx}, ${sy}, ${sz}) is not supported`);
  }
  return { scale: sx, translation: [g(12), g(13), g(14)] };
}

export interface NodeHookOptions {
  /** Assign deformed normal/tangent into `normalLocal`/`tangentLocal` inside the position node (default true). */
  readonly assignNormals?: boolean;
  /** Geometry carries a vec4 `tangent` attribute. */
  readonly hasTangent?: boolean;
  /** Geometry coordinates are already metric (merged, pre-dequantized float32): skip node-matrix dequant. */
  readonly preDequantized?: boolean;
}

/** Synthetic `ManifestNode.zoneId` value selecting the runtime per-vertex zone path (merged `aZone` geometry). */
export const DYNAMIC_ZONE_ID = -1;

export interface BodyDeformHooks extends DeformShaderHooks {
  readonly uniforms: BodyDeformUniforms;
  registerNodeMatrix(nodeName: string, matrix: { elements: ArrayLike<number> } | null): void;
  getNodeMatrix(nodeName: string): { elements: ArrayLike<number> } | null;
  /** Runtime per-vertex zone path for merged geometry (`aZone` / `aWeight` float attributes). */
  positionNodeDynamic(opts?: NodeHookOptions & { stay?: ManifestDualZone | null }): any;
  /** Plain deformed normal/tangent expression builders (local space) for custom materials. */
  deformGraphForZone(zone: number, opts?: NodeHookOptions & { stay?: ManifestDualZone | null; dequant?: DequantParams }): Deformed;
}

export function createDeformHooks(uniforms: BodyDeformUniforms = createDeformUniforms()): BodyDeformHooks {
  const dimsN: DeformDimsN = {
    L: uniforms.tslFull.wheelbase,
    tf: uniforms.tslFull.trackFront,
    tr: uniforms.tslFull.trackRear,
    R: uniforms.tslFull.wheelRadius,
    wR: uniforms.tslFull.tireWidthR,
    dFront: uniforms.tslFull.dFront,
    dRear: uniforms.tslFull.dRear,
    frontSpanScale: uniforms.tslFull.frontSpanScale,
    rearSpanScale: uniforms.tslFull.rearSpanScale,
    aeroFront: uniforms.tslFull.aeroFlapFrontRad,
    aeroRear: uniforms.tslFull.aeroFlapRearRad,
  };

  const inputs = (dq: DequantParams, opts: NodeHookOptions): { p: V3; n: V3; t: V3 } => {
    const g = positionGeometry;
    const s = opts.preDequantized ? 1 : dq.scale;
    const tr = opts.preDequantized ? [0, 0, 0] : dq.translation;
    const p: V3 = [g.x.mul(s).add(tr[0]), g.y.mul(s).add(tr[1]), g.z.mul(s).add(tr[2])];
    const n: V3 = [normalGeometry.x, normalGeometry.y, normalGeometry.z];
    const t: V3 =
      opts.hasTangent === false
        ? [float(1), float(0), float(0)]
        : [tangentGeometry.x, tangentGeometry.y, tangentGeometry.z];
    return { p, n, t };
  };

  const deformGraphForZone = (
    zone: number,
    opts: NodeHookOptions & { stay?: ManifestDualZone | null; dequant?: DequantParams } = {},
  ): Deformed => {
    const { p, n, t } = inputs(opts.dequant ?? { scale: 1, translation: [0, 0, 0] }, opts);
    const weight = zone === ZONE.dualAnchorStay ? attribute('_zone_weight', 'float') : float(0);
    return deformZoneG(dimsN, zone, p, n, t, weight, tslConst, {
      stay: stayConstsFromManifest(opts.stay ?? null),
    });
  };

  const finish = (out: Deformed, opts: NodeHookOptions): any => {
    if (opts.assignNormals !== false) {
      normalLocal.assign(vec3(out.n[0], out.n[1], out.n[2]));
      if (opts.hasTangent !== false) tangentLocal.assign(vec3(out.t[0], out.t[1], out.t[2]));
    }
    return vec3(out.p[0], out.p[1], out.p[2]);
  };

  const deformDynamicGraph = (opts: NodeHookOptions & { stay?: ManifestDualZone | null } = {}): Deformed => {
    const merged: NodeHookOptions = { ...opts, preDequantized: true };
    const { p, n, t } = inputs({ scale: 1, translation: [0, 0, 0] }, merged);
    const zone = attribute('aZone', 'float');
    const weight = attribute('aWeight', 'float');
    return deformDynamicZoneG(dimsN, zone, p, n, t, weight, tslConst, {
      stay: stayConstsFromManifest(opts.stay ?? null),
    });
  };

  const nodeMatrices = new Map<string, { elements: ArrayLike<number> } | null>();
  // eslint-disable-next-line prefer-const
  let hooksRef: BodyDeformHooks;

  hooksRef = {
    uniforms,
    getUniformCount: () => uniforms.getUniformCount(),
    registerNodeMatrix(nodeName: string, matrix: { elements: ArrayLike<number> } | null): void {
      nodeMatrices.set(nodeName, matrix);
    },
    getNodeMatrix(nodeName: string): { elements: ArrayLike<number> } | null {
      return nodeMatrices.get(nodeName) ?? null;
    },

    positionNodeForNode(_nodeName: string, node: ManifestNode, nodeMatrix: any, opts: NodeHookOptions = {}): any {
      if (node.zoneId === DYNAMIC_ZONE_ID) return hooksRef.positionNodeDynamic({ ...opts, stay: node.dualZone ?? null });
      const dq = dequantFromMatrix(nodeMatrix ?? nodeMatrices.get(_nodeName) ?? null);
      return Fn(() => {
        const out = deformGraphForZone(node.zoneId, {
          ...opts,
          dequant: dq,
          stay: node.dualZone ?? null,
        });
        return finish(out, opts);
      })();
    },

    normalNodeForNode(_nodeName: string, node: ManifestNode, nodeMatrix: any, opts: NodeHookOptions = {}): any {
      if (node.zoneId === DYNAMIC_ZONE_ID) {
        return Fn(() => {
          const out = deformDynamicGraph({ ...opts, stay: node.dualZone ?? null });
          return vec3(out.n[0], out.n[1], out.n[2]);
        })();
      }
      const dq = dequantFromMatrix(nodeMatrix ?? nodeMatrices.get(_nodeName) ?? null);
      return Fn(() => {
        const out = deformGraphForZone(node.zoneId, {
          ...opts,
          dequant: dq,
          stay: node.dualZone ?? null,
        });
        return vec3(out.n[0], out.n[1], out.n[2]);
      })();
    },

    tangentNodeForNode(_nodeName: string, node: ManifestNode, nodeMatrix: any, opts: NodeHookOptions = {}): any {
      if (node.zoneId === DYNAMIC_ZONE_ID) {
        return Fn(() => {
          const out = deformDynamicGraph({ ...opts, stay: node.dualZone ?? null });
          return vec4(out.t[0], out.t[1], out.t[2], tangentGeometry.w);
        })();
      }
      const dq = dequantFromMatrix(nodeMatrix ?? nodeMatrices.get(_nodeName) ?? null);
      return Fn(() => {
        const out = deformGraphForZone(node.zoneId, {
          ...opts,
          dequant: dq,
          stay: node.dualZone ?? null,
        });
        return vec4(out.t[0], out.t[1], out.t[2], tangentGeometry.w);
      })();
    },

    uvNodeForNode(_nodeName: string, node: ManifestNode, atlasRegion?: ManifestAtlasRegion | null): any {
      return uvNodeFromSpec(uvSpecFromManifest(node, atlasRegion));
    },

    positionNodeDynamic(opts: NodeHookOptions & { stay?: ManifestDualZone | null } = {}): any {
      const merged: NodeHookOptions = { ...opts, preDequantized: true };
      return Fn(() => {
        const out = deformDynamicGraph(merged);
        return finish(out, merged);
      })();
    },

    deformGraphForZone,
  };
  return hooksRef;
}
