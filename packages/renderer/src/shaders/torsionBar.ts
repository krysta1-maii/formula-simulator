/**
 * torsionBar.ts — R3-2 coaxial torsion bar + anti-roll bar GPU shader.
 *
 * ZERO per-frame CPU vertex updates: the six bars (4 corner torsion bars + 2 ARBs) are drawn as ONE
 * InstancedMesh of a static unit cylinder. A continuous helical inspection stripe (`torsionStripe.ktx2`)
 * and bipolar/unipolar thermal emissive glow are evaluated entirely in the vertex/fragment stages from
 * `torsion_twist_deg[4]`, `torsion_torque_nm[4]`, `arb_twist_deg[2]`, `arb_torque_nm[2]` uniform arrays.
 *
 * Equivalent to the legacy CPU `updateTwistedBarGeometry` (positions rotate by theta(s) while the vertex
 * texture coordinate stays fixed): on a circular cylinder this is identical to shifting the stripe
 * texture coordinate by -theta(s)/2pi, which is what the shader does (radius is invariant by construction).
 */
import { Color, MeshStandardNodeMaterial, BufferGeometry, BufferAttribute } from 'three/webgpu';
import {
  float,
  instanceIndex,
  texture,
  uniformArray,
  vec2,
  vec3,
  uv as tslUv,
} from 'three/tsl';
import { CORE_FRAME_OFFSETS } from '@fs01/protocol';
import type { LifecycleTrackerLike } from '../types';
import { Num, jsConst, tslConst, type Const, type N, type V3 } from './bodyDeform';

export const TORSION_BAR_COUNT = 4;
export const ARB_COUNT = 2;
export const BAR_INSTANCE_COUNT = TORSION_BAR_COUNT + ARB_COUNT;
/** Number of float uniforms updated per frame (twist[6] + torque[6]); refTorque/sense are build-time. */
export const BAR_PER_FRAME_UNIFORM_FLOATS = BAR_INSTANCE_COUNT * 2;

export const TORSION_VIS_GAIN = 3.0;
export const ARB_VIS_GAIN = 3.0;
export const ARB_TORQUE_FULL_NM = 450;

const lin = (hex: number): [number, number, number] => {
  const c = new Color(hex);
  return [c.r, c.g, c.b];
};

export const TORSION_PALETTE = Object.freeze({
  ice: lin(0x7c90a8),
  steel: lin(0x8896a8),
  cyan: lin(0x22d8ec),
  amber: lin(0xffa828),
  crimson: lin(0xff3420),
});
export const ARB_PALETTE = Object.freeze({
  neutral: lin(0x8896a8),
  cool1: lin(0x24e0f0),
  cool2: lin(0x2a8cff),
  warm1: lin(0xffb430),
  warm2: lin(0xff4224),
});

const mix3 = (a: V3, b: V3, t: N): V3 => [a[0].add(b[0].sub(a[0]).mul(t)), a[1].add(b[1].sub(a[1]).mul(t)), a[2].add(b[2].sub(a[2]).mul(t))];
const c3 = (k: Const, c: readonly [number, number, number]): V3 => [k(c[0]), k(c[1]), k(c[2])];
const sel3 = (cond: N, a: V3, b: V3): V3 => [cond.select(a[0], b[0]), cond.select(a[1], b[1]), cond.select(a[2], b[2])];

export interface Thermal {
  color: V3;
  emissive: N;
}

/** Unipolar torsion-bar elastic-energy ramp (`applyTorsionThermalMaterial`). `ratio` = max(0,T)/T_ref. */
export function torsionThermalG(k: Const, ratio: N): Thermal {
  const P = TORSION_PALETTE;
  const r = ratio.clamp(0, 3.2);
  const ice = c3(k, P.ice);
  const steel = c3(k, P.steel);
  const cyan = c3(k, P.cyan);
  const amber = c3(k, P.amber);
  const crimson = c3(k, P.crimson);
  const t1 = r.sub(0.35).div(0.65);
  const c1 = mix3(mix3(ice, steel, t1.mul(0.72)), cyan, t1.mul(0.16));
  const t2 = r.sub(1.0).div(0.48);
  const c2 = mix3(steel, cyan, t2.mul(0.82).add(0.18));
  const t3 = r.sub(1.48).div(0.6);
  const c3_ = mix3(cyan, amber, t3);
  const t4 = r.sub(2.08).div(0.8).clamp(0, 1);
  const c4 = mix3(amber, crimson, t4);
  const b0 = r.lessThanEqual(0.35);
  const b1 = r.lessThanEqual(1.0);
  const b2 = r.lessThanEqual(1.48);
  const b3 = r.lessThanEqual(2.08);
  const color = sel3(b0, ice, sel3(b1, c1, sel3(b2, c2, sel3(b3, c3_, c4))));
  const emissive = b0.select(0, b1.select(t1.mul(0.05), b2.select(t2.mul(0.18).add(0.05), b3.select(t3.mul(0.17).add(0.23), t4.mul(0.15).add(0.4)))));
  return { color, emissive };
}

/** Bipolar ARB roll-resistance ramp (`applyArbThermalMaterial`): +warm amber->orange-red, -cool cyan->cobalt. */
export function arbThermalG(k: Const, signedTorqueNm: N): Thermal {
  const P = ARB_PALETTE;
  const absT = signedTorqueNm.abs();
  const u = absT.div(ARB_TORQUE_FULL_NM).clamp(0, 1);
  const neutral = c3(k, P.neutral);
  const t1 = u.div(0.45);
  const t2 = u.sub(0.45).div(0.55);
  const lowWarm = mix3(neutral, c3(k, P.warm1), t1.mul(0.65).add(0.35));
  const hiWarm = mix3(c3(k, P.warm1), c3(k, P.warm2), t2);
  const lowCool = mix3(neutral, c3(k, P.cool1), t1.mul(0.65).add(0.35));
  const hiCool = mix3(c3(k, P.cool1), c3(k, P.cool2), t2);
  const isLow = u.lessThanEqual(0.45);
  const warm = sel3(isLow, lowWarm, hiWarm);
  const cool = sel3(isLow, lowCool, hiCool);
  const positive = signedTorqueNm.greaterThan(0);
  const active = absT.greaterThanEqual(1e-3);
  const colored = sel3(positive, warm, cool);
  return {
    color: sel3(active, colored, neutral),
    emissive: active.select(u.mul(0.47).add(0.08), 0),
  };
}

/** CPU mirrors for tests/diagnostics (same generic source as the shader). */
export function torsionThermalCPU(ratio: number): { color: [number, number, number]; emissive: number } {
  const o = torsionThermalG(jsConst, new Num(ratio));
  return { color: [o.color[0].v, o.color[1].v, o.color[2].v], emissive: o.emissive.v };
}
export function arbThermalCPU(signedTorqueNm: number): { color: [number, number, number]; emissive: number } {
  const o = arbThermalG(jsConst, new Num(signedTorqueNm));
  return { color: [o.color[0].v, o.color[1].v, o.color[2].v], emissive: o.emissive.v };
}

/** Helix angle endpoints (rad) for a bar: torsion (0 -> gain*twist) or ARB (-/+ half of gain*twist). */
export function helixEndpointsRad(isArb: boolean, twistDeg: number): [number, number] {
  const rad = (twistDeg * Math.PI) / 180;
  return isArb ? [-0.5 * rad * ARB_VIS_GAIN, 0.5 * rad * ARB_VIS_GAIN] : [0, rad * TORSION_VIS_GAIN];
}

export interface UnitBarGeometryOptions {
  readonly axialSegs?: number;
  readonly radialSegs?: number;
}

/** Static unit bar: radius 1, z in [0, 1] (clamp end -> rocker end), uv = (j/radialSegs, s). */
export function createUnitBarGeometry(opts: UnitBarGeometryOptions = {}): BufferGeometry {
  const axialSegs = opts.axialSegs ?? 28;
  const radialSegs = opts.radialSegs ?? 20;
  const cols = radialSegs + 1;
  const rows = axialSegs + 1;
  const positions = new Float32Array(rows * cols * 3);
  const normals = new Float32Array(rows * cols * 3);
  const uvs = new Float32Array(rows * cols * 2);
  for (let i = 0; i < rows; i += 1) {
    const s = i / axialSegs;
    for (let j = 0; j < cols; j += 1) {
      const u = j / radialSegs;
      const phi = Math.PI * 0.5 + u * Math.PI * 2;
      const vi = i * cols + j;
      positions[vi * 3] = Math.cos(phi);
      positions[vi * 3 + 1] = Math.sin(phi);
      positions[vi * 3 + 2] = s;
      normals[vi * 3] = Math.cos(phi);
      normals[vi * 3 + 1] = Math.sin(phi);
      uvs[vi * 2] = u;
      uvs[vi * 2 + 1] = s;
    }
  }
  const index = new Uint16Array(axialSegs * radialSegs * 6);
  let w = 0;
  for (let i = 0; i < axialSegs; i += 1) {
    for (let j = 0; j < radialSegs; j += 1) {
      const a = i * cols + j;
      const b = a + 1;
      const c = (i + 1) * cols + j;
      const d = c + 1;
      index[w++] = a;
      index[w++] = b;
      index[w++] = c;
      index[w++] = b;
      index[w++] = d;
      index[w++] = c;
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(positions, 3));
  g.setAttribute('normal', new BufferAttribute(normals, 3));
  g.setAttribute('uv', new BufferAttribute(uvs, 2));
  g.setIndex(new BufferAttribute(index, 1));
  return g;
}

export interface TorsionBarShaderOptions {
  /** `torsionStripe.ktx2` (top-left texel origin, wrapS = repeat, wrapT = clamp). */
  readonly stripeTexture?: unknown;
  /**
   * Helix sense per instance (+1 / -1). Instances oriented with a Y-rotation of pi (left side, local +Z -> world -Z)
   * need -1 so the helix winds the same way in world space.
   */
  readonly senseSigns?: readonly number[];
  /** Static reference torque (N·m) per corner used for the unipolar load ratio. */
  readonly refTorqueNm?: readonly number[];
  readonly lifecycle?: LifecycleTrackerLike | null;
}

export interface TorsionBarShader {
  readonly material: InstanceType<typeof MeshStandardNodeMaterial>;
  readonly geometry: BufferGeometry;
  readonly uniforms: {
    readonly twistDeg: { array: number[] };
    readonly torqueNm: { array: number[] };
    readonly refTorqueNm: { array: number[] };
    readonly senseSign: { array: number[] };
  };
  setReferenceTorque(corner: number, nm: number): void;
  /** Read-only consumer of the telemetry frame: writes only the 12 per-frame uniform floats. */
  applyFrame(core: Float64Array): void;
  getPerFrameUniformFloatCount(): number;
  dispose(): void;
}

export function createTorsionBarShader(opts: TorsionBarShaderOptions = {}): TorsionBarShader {
  const geometry = createUnitBarGeometry();
  const senseInit = Array.from({ length: BAR_INSTANCE_COUNT }, (_, i) => opts.senseSigns?.[i] ?? 1);
  const refInit = [162, 162, 212, 212].map((v, i) => opts.refTorqueNm?.[i] ?? v);
  const twist = uniformArray(new Array(BAR_INSTANCE_COUNT).fill(0), 'float');
  const torque = uniformArray(new Array(BAR_INSTANCE_COUNT).fill(0), 'float');
  const refTorque = uniformArray([...refInit, 1, 1], 'float');
  const sense = uniformArray(senseInit, 'float');

  const material = new MeshStandardNodeMaterial();
  material.metalness = 0.56;
  material.roughness = 0.28;

  const id = instanceIndex;
  const isArb = id.greaterThanEqual(TORSION_BAR_COUNT);
  const twistRad = twist.element(id).mul(Math.PI / 180);
  const theta0 = isArb.select(twistRad.mul(-0.5 * ARB_VIS_GAIN), float(0));
  const theta1 = isArb.select(twistRad.mul(0.5 * ARB_VIS_GAIN), twistRad.mul(TORSION_VIS_GAIN));
  const senseId = sense.element(id);

  const tors = torsionThermalG(tslConst, torque.element(id).max(0).div(refTorque.element(id).max(1e-3)));
  const arb = arbThermalG(tslConst, torque.element(id));
  const color = vec3(
    isArb.select(arb.color[0], tors.color[0]),
    isArb.select(arb.color[1], tors.color[1]),
    isArb.select(arb.color[2], tors.color[2]),
  ).toVarying('vBarThermalColor');
  const emissive = isArb.select(arb.emissive, tors.emissive).toVarying('vBarThermalEmissive');

  // Fixed vertex uv: x = j/radialSegs (u0), y = axial s. Helix: u = u0 - theta(s)/2pi. Texture rows: v' = 1 - v (top-left KTX2).
  const baseUv = tslUv();
  const sAxial = baseUv.y;
  const theta = theta0.add(theta1.sub(theta0).mul(sAxial)).mul(senseId);
  const helixUv = vec2(baseUv.x.sub(theta.div(Math.PI * 2)), sAxial.oneMinus()).toVarying('vBarHelixUv');

  if (opts.stripeTexture) {
    const stripe = texture(opts.stripeTexture as never, helixUv).rgb;
    material.colorNode = stripe.mul(color);
  } else {
    material.colorNode = color;
  }
  material.emissiveNode = color.mul(emissive);

  const arrays = {
    twistDeg: twist as unknown as { array: number[] },
    torqueNm: torque as unknown as { array: number[] },
    refTorqueNm: refTorque as unknown as { array: number[] },
    senseSign: sense as unknown as { array: number[] },
  };

  const trackedGeometry = opts.lifecycle ? opts.lifecycle.trackGeometry(geometry, 'torsion-bar-unit') : geometry;
  const trackedMaterial = opts.lifecycle ? opts.lifecycle.trackMaterial(material, 'torsion-bar-material') : material;
  let disposed = false;

  const twistBase = CORE_FRAME_OFFSETS['torsion_twist_deg'] ?? 74;
  const torqueBase = CORE_FRAME_OFFSETS['torsion_torque_nm'] ?? 78;
  const arbTwistBase = CORE_FRAME_OFFSETS['arb_twist_deg'] ?? 114;
  const arbTorqueBase = CORE_FRAME_OFFSETS['arb_torque_nm'] ?? 116;

  return {
    material: trackedMaterial,
    geometry: trackedGeometry,
    uniforms: arrays,
    setReferenceTorque(corner: number, nm: number): void {
      if (corner >= 0 && corner < TORSION_BAR_COUNT && Number.isFinite(nm) && nm > 0) arrays.refTorqueNm.array[corner] = nm;
    },
    applyFrame(core: Float64Array): void {
      const tw = arrays.twistDeg.array;
      const tq = arrays.torqueNm.array;
      for (let i = 0; i < TORSION_BAR_COUNT; i += 1) {
        tw[i] = core[twistBase + i] ?? 0;
        tq[i] = core[torqueBase + i] ?? 0;
      }
      for (let i = 0; i < ARB_COUNT; i += 1) {
        tw[TORSION_BAR_COUNT + i] = core[arbTwistBase + i] ?? 0;
        tq[TORSION_BAR_COUNT + i] = core[arbTorqueBase + i] ?? 0;
      }
    },
    getPerFrameUniformFloatCount: () => BAR_PER_FRAME_UNIFORM_FLOATS,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (opts.lifecycle) {
        opts.lifecycle.disposeResource(trackedGeometry);
        opts.lifecycle.disposeResource(trackedMaterial);
      } else {
        geometry.dispose();
        material.dispose();
      }
    },
  };
}
