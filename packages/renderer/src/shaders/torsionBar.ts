import { Color, MeshStandardNodeMaterial, BufferGeometry, BufferAttribute } from 'three/webgpu';
import {
  float,
  instanceIndex,
  mix,
  texture,
  uniform,
  uniformArray,
  vec2,
  vec3,
  uv as tslUv,
} from 'three/tsl';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_SETUP_V1,
  DEFAULT_VEHICLE_SPEC_V1,
  type CompiledChassisDimsV1,
  type GeometryTier,
  type TrackGeometrySnapshot,
  type TrackSetupRenderSnapshot,
} from '@fs01/protocol';
import type { LifecycleTrackerLike } from '../types';
import { Num, REF_DIMS, jsConst, tslConst, type Const, type N, type V3 } from './bodyDeform';

export const TORSION_BAR_COUNT = 4;
export const ARB_COUNT = 2;
export const BAR_INSTANCE_COUNT = TORSION_BAR_COUNT + ARB_COUNT;
export const BAR_PER_FRAME_UNIFORM_FLOATS = BAR_INSTANCE_COUNT * 2 + ARB_COUNT * 2;

export const TORSION_VIS_GAIN = 3.0;
export const ARB_VIS_GAIN = 3.0;
export const ARB_TORQUE_FULL_NM = 450;
export const ARB_FORCE_FULL_N = 1400;
export const TORSION_REF_RATIO_FRONT = 12.0337;
export const TORSION_REF_RATIO_REAR = 9.1791;

const GRAVITY = 9.80665;
const DEFAULT_DRY_MASS_KG = DEFAULT_VEHICLE_SPEC_V1.dryMass;
const DEFAULT_ARB_RATE_F = DEFAULT_SETUP_V1.arbRateF;
const DEFAULT_ARB_RATE_R = DEFAULT_SETUP_V1.arbRateR;

export type BarReferenceDimsInput =
  | TrackGeometrySnapshot
  | (Partial<CompiledChassisDimsV1> & { readonly dryMass?: number })
  | null
  | undefined;

export interface BarReferenceParams {
  readonly cornerRefTorqueNm: [number, number, number, number];
  readonly arbTorqueFullNm: [number, number];
  readonly arbForceFullN: [number, number];
}

const clampScalar = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

function isTrackGeometrySnapshot(input: BarReferenceDimsInput): input is TrackGeometrySnapshot {
  return Boolean(input && typeof input === 'object' && 'dims' in input && input.dims);
}

export function computeBarReferenceParams(
  dimsOrSnapshot?: BarReferenceDimsInput,
  setupOverride?: Partial<TrackSetupRenderSnapshot> | null,
): BarReferenceParams {
  const snapshot = isTrackGeometrySnapshot(dimsOrSnapshot) ? dimsOrSnapshot : null;
  const dims = snapshot ? snapshot.dims : (dimsOrSnapshot as (Partial<CompiledChassisDimsV1> & { readonly dryMass?: number }) | null | undefined);
  const setup = setupOverride ?? snapshot?.setup ?? null;

  const rawDryMass = snapshot
    ? snapshot.inputSnapshot?.vehicle.dryMass
    : dims && 'dryMass' in dims
      ? dims.dryMass
      : undefined;
  const dryMass = Number.isFinite(rawDryMass) ? (rawDryMass as number) : DEFAULT_DRY_MASS_KG;
  const fuelMass = Number.isFinite(setup?.fuelMass) ? (setup!.fuelMass as number) : 0;
  const totalMass = Math.max(100, dryMass + Math.max(0, fuelMass));
  const frontFrac = clampScalar((Number.isFinite(setup?.frontWeightPct) ? (setup!.frontWeightPct as number) : 45.5) / 100, 0.25, 0.75);
  const cgLat = Number.isFinite(setup?.cgLateral) ? (setup!.cgLateral as number) : 0;
  const tf = Math.max(0.5, Number.isFinite(dims?.trackFront) ? (dims!.trackFront as number) : REF_DIMS.tf);
  const tr = Math.max(0.5, Number.isFinite(dims?.trackRear) ? (dims!.trackRear as number) : REF_DIMS.tr);

  const frontAxleLoad = totalMass * GRAVITY * frontFrac;
  const rearAxleLoad = totalMass * GRAVITY * (1 - frontFrac);
  const latFactorF = clampScalar((2 * cgLat) / tf, -0.4, 0.4);
  const latFactorR = clampScalar((2 * cgLat) / tr, -0.4, 0.4);
  const flLoad = 0.5 * frontAxleLoad * (1 - latFactorF);
  const frLoad = 0.5 * frontAxleLoad * (1 + latFactorF);
  const rlLoad = 0.5 * rearAxleLoad * (1 - latFactorR);
  const rrLoad = 0.5 * rearAxleLoad * (1 + latFactorR);

  const fallbackDThetaDyF = TORSION_REF_RATIO_FRONT * (REF_DIMS.tf / tf);
  const fallbackDThetaDyR = TORSION_REF_RATIO_REAR * (REF_DIMS.tr / tr);
  const resolveCornerGain = (cornerIndex: 0 | 1 | 2 | 3, fallback: number): number => {
    const raw = snapshot?.corners?.[cornerIndex]?.rockerGainRadPerM;
    if (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) > 1e-4) {
      return Math.abs(raw);
    }
    return fallback;
  };
  const dThetaDy0 = resolveCornerGain(0, fallbackDThetaDyF);
  const dThetaDy1 = resolveCornerGain(1, fallbackDThetaDyF);
  const dThetaDy2 = resolveCornerGain(2, fallbackDThetaDyR);
  const dThetaDy3 = resolveCornerGain(3, fallbackDThetaDyR);

  const massScale = totalMass / DEFAULT_DRY_MASS_KG;
  const arbF = Number.isFinite(setup?.arbRateF) ? (setup!.arbRateF as number) : DEFAULT_ARB_RATE_F;
  const arbR = Number.isFinite(setup?.arbRateR) ? (setup!.arbRateR as number) : DEFAULT_ARB_RATE_R;
  const arbScaleF = Math.sqrt(clampScalar(arbF / DEFAULT_ARB_RATE_F, 0.25, 2.5));
  const arbScaleR = Math.sqrt(clampScalar(arbR / DEFAULT_ARB_RATE_R, 0.25, 2.5));

  return {
    cornerRefTorqueNm: [
      Math.max(1, flLoad / dThetaDy0),
      Math.max(1, frLoad / dThetaDy1),
      Math.max(1, rlLoad / dThetaDy2),
      Math.max(1, rrLoad / dThetaDy3),
    ],
    arbTorqueFullNm: [
      Math.max(10, ARB_TORQUE_FULL_NM * massScale * arbScaleF),
      Math.max(10, ARB_TORQUE_FULL_NM * massScale * arbScaleR),
    ],
    arbForceFullN: [
      Math.max(50, ARB_FORCE_FULL_N * massScale * arbScaleF),
      Math.max(50, ARB_FORCE_FULL_N * massScale * arbScaleR),
    ],
  };
}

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

export function arbThermalG(
  k: Const,
  signedTorqueNm: N,
  arbForceN: N = k(0),
  arbTorqueFullNm: N = k(ARB_TORQUE_FULL_NM),
  arbForceFullN: N = k(ARB_FORCE_FULL_N),
): Thermal {
  const P = ARB_PALETTE;
  const absT = signedTorqueNm.abs();
  const absF = arbForceN.abs();
  const uT = absT.div(arbTorqueFullNm.max(1e-3));
  const uF = absF.div(arbForceFullN.max(1e-3));
  const u = uT.max(uF).clamp(0, 1);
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
  const hasTorque = absT.greaterThanEqual(1e-6);
  const positive = hasTorque.select(signedTorqueNm.greaterThan(0).select(1, 0), arbForceN.greaterThan(0).select(1, 0)).greaterThan(0.5);
  const active = absT.greaterThanEqual(1e-3).or(absF.greaterThanEqual(1e-3));
  const colored = sel3(positive, warm, cool);
  return {
    color: sel3(active, colored, neutral),
    emissive: active.select(u.mul(0.47).add(0.08), 0),
  };
}

export function torsionThermalCPU(ratio: number): { color: [number, number, number]; emissive: number } {
  const o = torsionThermalG(jsConst, new Num(ratio));
  return { color: [o.color[0].v, o.color[1].v, o.color[2].v], emissive: o.emissive.v };
}
export function arbThermalCPU(
  signedTorqueNm: number,
  arbForceN = 0,
  arbTorqueFullNm = ARB_TORQUE_FULL_NM,
  arbForceFullN = ARB_FORCE_FULL_N,
): { color: [number, number, number]; emissive: number } {
  const o = arbThermalG(jsConst, new Num(signedTorqueNm), new Num(arbForceN), new Num(arbTorqueFullNm), new Num(arbForceFullN));
  return { color: [o.color[0].v, o.color[1].v, o.color[2].v], emissive: o.emissive.v };
}

export function helixEndpointsRad(isArb: boolean, twistDeg: number, commonModeRad = 0): [number, number] {
  const rad = (twistDeg * Math.PI) / 180;
  return isArb
    ? [commonModeRad - 0.5 * rad * ARB_VIS_GAIN, commonModeRad + 0.5 * rad * ARB_VIS_GAIN]
    : [0, rad * TORSION_VIS_GAIN];
}

export interface UnitBarGeometryOptions {
  readonly axialSegs?: number;
  readonly radialSegs?: number;
}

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
  readonly stripeTexture?: unknown;
  readonly senseSigns?: readonly number[];
  readonly refTorqueNm?: readonly number[];
  readonly snapshot?: TrackGeometrySnapshot | null;
  readonly dims?: Partial<CompiledChassisDimsV1> & { readonly dryMass?: number } | null;
  readonly setup?: Partial<TrackSetupRenderSnapshot> | null;
  readonly geometryTier?: GeometryTier;
  readonly lifecycle?: LifecycleTrackerLike | null;
}

export interface TorsionBarShader {
  readonly material: InstanceType<typeof MeshStandardNodeMaterial>;
  readonly geometry: BufferGeometry;
  readonly uniforms: {
    readonly twistDeg: { array: number[] };
    readonly torqueNm: { array: number[] };
    readonly refTorqueNm: { array: number[] };
    readonly arbForceN: { array: number[] };
    readonly refForceN: { array: number[] };
    readonly commonModeRad: { array: number[] };
    readonly senseSign: { array: number[] };
    readonly thermalMix: { value: number };
  };
  setGeometryTier(tier: GeometryTier): BufferGeometry;
  setThermalEnabled(enabled: boolean): void;
  setReferenceTorque(corner: number, nm: number): void;
  updateReferenceParams(
    dimsOrSnapshot?: BarReferenceDimsInput,
    setup?: Partial<TrackSetupRenderSnapshot> | null,
  ): void;
  setArbCommonModeRad(axle: number, rad: number): void;
  applyFrame(core: Float64Array): void;
  getPerFrameUniformFloatCount(): number;
  dispose(): void;
}

export function createTorsionBarShader(opts: TorsionBarShaderOptions = {}): TorsionBarShader {
  let currentTier: GeometryTier = opts.geometryTier ?? 'standard';
  const buildBarGeo = (tier: GeometryTier): BufferGeometry =>
    createUnitBarGeometry(
      tier === 'highPoly' ? { axialSegs: 40, radialSegs: 64 } : { axialSegs: 28, radialSegs: 20 },
    );
  let activeGeometry = buildBarGeo(currentTier);
  const senseInit = Array.from({ length: BAR_INSTANCE_COUNT }, (_, i) => opts.senseSigns?.[i] ?? 1);
  const dynParams = computeBarReferenceParams(opts.snapshot ?? opts.dims, opts.setup);
  const refInit = dynParams.cornerRefTorqueNm.map((v, i) => opts.refTorqueNm?.[i] ?? v);
  const twist = uniformArray(new Array(BAR_INSTANCE_COUNT).fill(0), 'float');
  const torque = uniformArray(new Array(BAR_INSTANCE_COUNT).fill(0), 'float');
  const refTorque = uniformArray([...refInit, dynParams.arbTorqueFullNm[0], dynParams.arbTorqueFullNm[1]], 'float');
  const arbForce = uniformArray(new Array(BAR_INSTANCE_COUNT).fill(0), 'float');
  const refForce = uniformArray([1, 1, 1, 1, dynParams.arbForceFullN[0], dynParams.arbForceFullN[1]], 'float');
  const commonMode = uniformArray(new Array(BAR_INSTANCE_COUNT).fill(0), 'float');
  const sense = uniformArray(senseInit, 'float');
  const thermalMix = uniform(1.0);

  const material = new MeshStandardNodeMaterial();
  material.metalness = 0.56;
  material.roughness = 0.28;

  const id = instanceIndex;
  const isArb = id.greaterThanEqual(TORSION_BAR_COUNT);
  const twistRad = twist.element(id).mul(Math.PI / 180);
  const midRad = commonMode.element(id);
  const theta0 = isArb.select(midRad.sub(twistRad.mul(0.5 * ARB_VIS_GAIN)), float(0));
  const theta1 = isArb.select(midRad.add(twistRad.mul(0.5 * ARB_VIS_GAIN)), twistRad.mul(TORSION_VIS_GAIN));
  const senseId = sense.element(id);

  const tors = torsionThermalG(tslConst, torque.element(id).max(0).div(refTorque.element(id).max(1e-3)));
  const arb = arbThermalG(tslConst, torque.element(id), arbForce.element(id), refTorque.element(id), refForce.element(id));
  const neutralColor = vec3(TORSION_PALETTE.steel[0], TORSION_PALETTE.steel[1], TORSION_PALETTE.steel[2]);
  const thermalColor = vec3(
    isArb.select(arb.color[0], tors.color[0]),
    isArb.select(arb.color[1], tors.color[1]),
    isArb.select(arb.color[2], tors.color[2]),
  );
  const color = mix(neutralColor, thermalColor, thermalMix).toVarying('vBarThermalColor');
  const emissive = isArb.select(arb.emissive, tors.emissive).mul(thermalMix).toVarying('vBarThermalEmissive');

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
    arbForceN: arbForce as unknown as { array: number[] },
    refForceN: refForce as unknown as { array: number[] },
    commonModeRad: commonMode as unknown as { array: number[] },
    senseSign: sense as unknown as { array: number[] },
    thermalMix: thermalMix as unknown as { value: number },
  };

  let trackedGeometry = opts.lifecycle
    ? opts.lifecycle.trackGeometry(activeGeometry, 'torsion-bar-unit')
    : activeGeometry;
  const trackedMaterial = opts.lifecycle ? opts.lifecycle.trackMaterial(material, 'torsion-bar-material') : material;
  let disposed = false;

  const twistBase = CORE_FRAME_OFFSETS['torsion_twist_deg'] ?? 74;
  const torqueBase = CORE_FRAME_OFFSETS['torsion_torque_nm'] ?? 78;
  const arbForceBase = CORE_FRAME_OFFSETS['arb_f'] ?? 102;
  const arbTwistBase = CORE_FRAME_OFFSETS['arb_twist_deg'] ?? 114;
  const arbTorqueBase = CORE_FRAME_OFFSETS['arb_torque_nm'] ?? 116;

  return {
    material: trackedMaterial,
    get geometry(): BufferGeometry {
      return trackedGeometry;
    },
    uniforms: arrays,
    setGeometryTier(tier: GeometryTier): BufferGeometry {
      if (disposed || tier === currentTier) return trackedGeometry;
      const oldGeo = trackedGeometry;
      currentTier = tier;
      activeGeometry = buildBarGeo(tier);
      trackedGeometry = opts.lifecycle
        ? opts.lifecycle.trackGeometry(activeGeometry, `torsion-bar-unit:${tier}`)
        : activeGeometry;
      if (opts.lifecycle) {
        opts.lifecycle.disposeResource(oldGeo);
      } else {
        oldGeo.dispose();
      }
      return trackedGeometry;
    },
    setThermalEnabled(enabled: boolean): void {
      thermalMix.value = enabled ? 1.0 : 0.0;
    },
    setReferenceTorque(corner: number, nm: number): void {
      if (corner >= 0 && corner < TORSION_BAR_COUNT && Number.isFinite(nm) && nm > 0) arrays.refTorqueNm.array[corner] = nm;
    },
    updateReferenceParams(
      dimsOrSnapshot?: BarReferenceDimsInput,
      setup?: Partial<TrackSetupRenderSnapshot> | null,
    ): void {
      const p = computeBarReferenceParams(dimsOrSnapshot, setup);
      const rt = arrays.refTorqueNm.array;
      const rf = arrays.refForceN.array;
      for (let i = 0; i < TORSION_BAR_COUNT; i += 1) rt[i] = p.cornerRefTorqueNm[i]!;
      rt[TORSION_BAR_COUNT] = p.arbTorqueFullNm[0];
      rt[TORSION_BAR_COUNT + 1] = p.arbTorqueFullNm[1];
      rf[TORSION_BAR_COUNT] = p.arbForceFullN[0];
      rf[TORSION_BAR_COUNT + 1] = p.arbForceFullN[1];
    },
    setArbCommonModeRad(axle: number, rad: number): void {
      if (axle >= 0 && axle < ARB_COUNT && Number.isFinite(rad)) {
        arrays.commonModeRad.array[TORSION_BAR_COUNT + axle] = rad;
      }
    },
    applyFrame(core: Float64Array): void {
      const tw = arrays.twistDeg.array;
      const tq = arrays.torqueNm.array;
      const af = arrays.arbForceN.array;
      for (let i = 0; i < TORSION_BAR_COUNT; i += 1) {
        tw[i] = core[twistBase + i] ?? 0;
        tq[i] = core[torqueBase + i] ?? 0;
      }
      for (let i = 0; i < ARB_COUNT; i += 1) {
        tw[TORSION_BAR_COUNT + i] = core[arbTwistBase + i] ?? 0;
        tq[TORSION_BAR_COUNT + i] = core[arbTorqueBase + i] ?? 0;
        af[TORSION_BAR_COUNT + i] = core[arbForceBase + i * 2 + 1] ?? 0;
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
        activeGeometry.dispose();
        material.dispose();
      }
    },
  };
}
