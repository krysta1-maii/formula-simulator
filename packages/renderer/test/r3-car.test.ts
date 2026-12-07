import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Euler, Matrix4, Quaternion, Raycaster, Texture, Vector3 } from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import type { RigConfigV3, SpecV3 } from '@fs01/protocol';
import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
// eslint-disable-next-line import/no-unresolved
import * as ref from '../../asset-pipeline/src/deformation.mjs';
import {
  AERO_FRONT_BASE_RAD,
  AERO_REAR_BASE_RAD,
  AERO_REAR_SCALE,
  STEERING_WHEEL_RATIO,
  createCar,
  decodeAeroFlapDeltaRad,
  deformSourcePartCPU,
  extractSourceParts,
  type CarAssetInput,
} from '../src/car';
import {
  STEERING_WHEEL_PIVOT,
  buildProceduralShadowBodyParts,
  buildRearWingFlap2Geometry,
  makeFlapGeometry,
} from '../src/carGeometry';
import {
  FLAP_CONFIGS,
  REF_DIMS,
  ZONE,
  computeDeformUniformValues,
  createDeformHooks,
  createDeformUniforms,
  deformVertexCPU,
  deformVertexDynamicCPU,
  stayConstsFromManifest,
} from '../src/shaders/bodyDeform';
import { arbThermalCPU, computeBarReferenceParams, helixEndpointsRad, torsionThermalCPU } from '../src/shaders/torsionBar';
import { DEFAULT_PACKAGING_ROCKER_POSES, sceneProbe, suspensionPackagingProbe } from '../src/probes';

const ASSETS_DIR = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../asset-pipeline/assets');

const ZONE_NAMES = ['front', 'rear', 'bodyRearBridge', 'gearbox', 'frontSpan', 'rearSpan', 'bridge'] as const;
const at = <T,>(arr: ArrayLike<T>, i: number): T => arr[i] as T;

const DIMS_CASES = [
  { wheelbase: 3.4, trackFront: 1.6, trackRear: 1.51, wheelRadius: 0.355, tireWidthF: 0.28, tireWidthR: 0.375 },
  { wheelbase: 3.2, trackFront: 1.45, trackRear: 1.4, wheelRadius: 0.31, tireWidthF: 0.24, tireWidthR: 0.24 },
  { wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 },
  { wheelbase: 3.65, trackFront: 1.5, trackRear: 1.65, wheelRadius: 0.37, tireWidthF: 0.3, tireWidthR: 0.45 },
];

const refDims = (d: (typeof DIMS_CASES)[number]) => ({
  wheelbase: d.wheelbase,
  trackFront: d.trackFront,
  trackRear: d.trackRear,
  wheelRadius: d.wheelRadius,
  tireWidthF: d.tireWidthF,
  tireWidthR: d.tireWidthR,
});

/** Deterministic sample points spanning each zone's interesting breakpoints. */
function samplePoints(): [number, number, number][] {
  const xs = [-2.4, -1.9, -1.7, -1.6, -1.4, -1.3, -1.2, -0.9, -0.58, -0.3, 0.0, 0.18, 0.3, 0.7, 1.2, 2.1, 2.6];
  const zs = [-0.9, -0.6, -0.3, -0.1, 0, 0.1, 0.22, 0.4, 0.668, 0.9];
  const pts: [number, number, number][] = [];
  for (const x of xs) for (const z of zs) pts.push([x, 0.1 + ((x + z) % 0.5), z]);
  return pts;
}

const close = (a: ArrayLike<number>, b: ArrayLike<number>, tol: number) => {
  for (let i = 0; i < 3; i += 1) expect(Math.abs(at(a, i) - at(b, i))).toBeLessThanOrEqual(tol);
};

describe('R3-2 bodyDeform: CPU-vs-reference parity (all deformation zones)', () => {
  for (const [dimsIndex, dims] of DIMS_CASES.entries()) {
    it(`zones 0..6 position/normal/tangent match deformation.mjs @dims#${dimsIndex}`, () => {
      const rd = refDims(dims);
      const n0: [number, number, number] = [0.3, 0.8, -0.5];
      const nl = Math.hypot(...n0);
      const n = n0.map((v) => v / nl) as [number, number, number];
      const t0: [number, number, number] = [0.9, -0.1, 0.4];
      const tl = Math.hypot(...t0);
      const t = t0.map((v) => v / tl) as [number, number, number];
      for (let zi = 0; zi <= 6; zi += 1) {
        const name = at(ZONE_NAMES, zi);
        for (const p of samplePoints()) {
          const dp = ref.deformPoint(name, p, rd);
          const dn = ref.deformNormal(name, n, p, rd);
          const dt = ref.deformTangent(name, [t[0], t[1], t[2], -1], n, p, rd);
          const mine = deformVertexCPU(zi, p, dims, { normal: n, tangent: t });
          close(mine.position, [dp.x, dp.y, dp.z], 1e-9);
          close(mine.normal, [dn.x, dn.y, dn.z], 1e-9);
          close(mine.tangent, [dt.x, dt.y, dt.z], 1e-9);
          const dyn = deformVertexDynamicCPU(zi, p, dims, { normal: n, tangent: t });
          close(dyn.position, mine.position, 1e-12);
          close(dyn.normal, mine.normal, 1e-12);
          close(dyn.tangent, mine.tangent, 1e-12);
        }
      }
    });

    it(`zone 255 rear-wing-flap2-local world formula matches deformation.mjs @dims#${dimsIndex}`, () => {
      const rd = refDims(dims);
      for (const aero of [-0.3, 0, 0.21, 0.5]) {
        for (const p of [
          [-0.06, -0.01, 0.2],
          [0.02, 0.03, -0.45],
          [0, 0, 0],
        ] as [number, number, number][]) {
          const w = ref.deformRearWingFlapLocalToWorld(p, rd, aero);
          const mine = deformVertexCPU(ZONE.rearWingFlap2Local, p, dims, { aeroFlapRad: [0, aero] });
          close(mine.position, [w.x, w.y, w.z], 1e-9);
        }
      }
    });

    it(`zone 254 dual-anchor-sweep position matches deformation.mjs @dims#${dimsIndex}`, () => {
      const rd = refDims(dims);
      const meta = ref.buildRearFloorStaysDualZoneMeta(0.3674762547016144);
      const stay = stayConstsFromManifest(meta);
      for (const sign of [-1, 1]) {
        for (const w of [0, 0.25, 0.6, 1]) {
          // a point along the reference stay axis, offset sideways
          const x = -1.15 + 0.04 * w;
          const y = 0.115 + (0.34 - 0.115) * w + 0.004;
          const z = sign * (0.664 + (0.3674762547016144 - 0.664) * w) + 0.003;
          const expected = ref.deformRearFloorStayPoint([x, y, z], w, rd, meta);
          const mine = deformVertexCPU(ZONE.dualAnchorStay, [x, y, z], dims, { weight: w, stay });
          close(mine.position, [expected.x, expected.y, expected.z], 1e-9);
        }
      }
    });
  }

  it('flap config table covers manifest rear flap2 activePivot values', () => {
    const cfg = FLAP_CONFIGS[255]!;
    expect(cfg.pivot[0]).toBeCloseTo(-2.248, 12);
    expect(cfg.pivot[1]).toBeCloseTo(0.872, 12);
    expect(cfg.baseAngle).toBeCloseTo(-0.34, 12);
    expect(cfg.aeroScale).toBeCloseTo(0.88, 12);
  });
});

describe('R3-2 bodyDeform: uniform-only dimension updates', () => {
  it('uses fewer than 16 float uniforms and dimension changes only write uniforms', () => {
    const uniforms = createDeformUniforms();
    expect(uniforms.getUniformCount()).toBeLessThan(16);
    const hooks = createDeformHooks(uniforms);
    expect(hooks.getUniformCount()).toBeLessThan(16);
    const before = uniforms.writeCount;
    for (const d of DIMS_CASES) uniforms.update(refDims(d) as never, [0.1, -0.2]);
    expect(uniforms.writeCount).toBeGreaterThan(before);
    const lastCase = at(DIMS_CASES, DIMS_CASES.length - 1);
    const v = uniforms.values;
    expect(v.wheelbase).toBe(lastCase.wheelbase);
    expect(v.aeroFlapRearRad).toBe(-0.2);
    // idempotent: re-applying identical dims performs zero uniform writes
    const w = uniforms.writeCount;
    uniforms.update(refDims(lastCase) as never, [0.1, -0.2]);
    expect(uniforms.writeCount).toBe(w);
  });

  it('derived uniforms equal the reference scale formulas', () => {
    for (const d of DIMS_CASES) {
      const v = computeDeformUniformValues(refDims(d));
      expect(v.rearSpanScale).toBeCloseTo(ref.rearSpanScaleForDims(refDims(d)), 12);
      expect(v.frontSpanScale).toBeCloseTo((d.trackFront + 0.2) / 1.8, 12);
      expect(v.dFront).toBeCloseTo(d.wheelbase / 2 - 1.7, 12);
      expect(v.dRear).toBeCloseTo(-d.wheelbase / 2 + 1.7, 12);
    }
  });
});


/* ------------------------------------------------------------------------------------------ */
/* Real GLB fixture                                                                            */
/* ------------------------------------------------------------------------------------------ */

let fixture: CarAssetInput | null = null;
async function loadFixture(): Promise<CarAssetInput> {
  if (fixture) return fixture;
  const glb = await readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb'));
  const manifest = JSON.parse(await readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'));
  await MeshoptDecoder.ready;
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const ab = glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength);
  const gltf = await loader.parseAsync(ab, ASSETS_DIR);
  fixture = { manifest, carGltf: { scene: gltf.scene }, textures: {} };
  return fixture;
}

const SPEC0: SpecV3 = {
  chassisPreset: 'modern',
  wheelbase: 3.4,
  trackFront: 1.6,
  trackRear: 1.51,
  wheelRadius: 0.355,
  tireWidthF: 0.28,
  tireWidthR: 0.375,
  dryMass: 800,
  inertiaScale: 1,
  maxDriveTorque: 1000,
  maxBrakeTorque: 4000,
  aeroRefClA: 4,
  aeroRefCdA: 1,
} as SpecV3;

const specOf = (d: (typeof DIMS_CASES)[number]): SpecV3 => ({ ...SPEC0, ...refDims(d) }) as SpecV3;

function syntheticFrame(
  spec: SpecV3,
  opts: { frameSeq?: number; aeroLevel?: number; aeroBalance?: number; rockerAngles?: readonly number[] } = {},
): { core: Float64Array; ext: Float64Array } {
  const core = new Float64Array(144);
  const ext = new Float64Array(30);
  const o = CORE_FRAME_OFFSETS;
  core[o['frame_seq']!] = opts.frameSeq ?? 1;
  core[o['body_pos']! + 1] = 0.02;
  core[o['body_quat']!] = 1;
  const xs = [spec.wheelbase / 2, spec.wheelbase / 2, -spec.wheelbase / 2, -spec.wheelbase / 2];
  const zs = [-spec.trackFront / 2, spec.trackFront / 2, -spec.trackRear / 2, spec.trackRear / 2];
  for (let i = 0; i < 4; i += 1) {
    core[o['wheel_pos']! + i * 3] = xs[i]!;
    core[o['wheel_pos']! + i * 3 + 1] = spec.wheelRadius;
    core[o['wheel_pos']! + i * 3 + 2] = zs[i]!;
    core[o['wheel_quat']! + i * 4] = 1;
    core[o['rocker_angle']! + i] = opts.rockerAngles?.[i] ?? 0;
    core[o['torsion_twist_deg']! + i] = 2 * (i + 1);
    core[o['torsion_torque_nm']! + i] = 120 + 20 * i;
    core[o['wheel_angle']! + i] = 0.3 * i;
  }
  core[o['arb_twist_deg']!] = 1.5;
  core[o['arb_twist_deg']! + 1] = -2;
  core[o['arb_torque_nm']!] = 120;
  core[o['arb_torque_nm']! + 1] = -80;
  // Exact WASM frame.rs:448-451 absolute aero flap angles
  const level = (Math.max(0, Math.min(100, opts.aeroLevel ?? 65)) - 65) / 100;
  const balance = (Math.max(38, Math.min(52, opts.aeroBalance ?? 44)) - 44) / 100;
  ext[FRAME_EXTENSION_OFFSETS['aero_flap_rad']!] = AERO_FRONT_BASE_RAD - (level * 0.24 + balance * 0.35);
  ext[FRAME_EXTENSION_OFFSETS['aero_flap_rad']! + 1] = AERO_REAR_BASE_RAD + AERO_REAR_SCALE * (-level * 0.3 + balance * 0.35);
  return { core, ext };
}

describe('R3-2 real GLB: dequantized source parts vs deformation.mjs (all 9 zones)', () => {
  it('extracts the 31 manifest primitives (9 shells, 18 decal groups, 4 details)', async () => {
    const parts = extractSourceParts(await loadFixture());
    expect(parts.length).toBe(31);
    expect(parts.filter((p) => p.role === 'closedShell').length).toBe(9);
    expect(parts.filter((p) => p.role === 'decalPatch').length).toBe(18);
    expect(parts.filter((p) => p.role === 'detailMesh').length).toBe(4);
    expect(parts.filter((p) => p.isTextDecal).length).toBe(7);
    const zones = new Set(parts.map((p) => p.zoneId));
    for (const z of [0, 1, 2, 3, 4, 5, 6, 254, 255]) {
      if (z === 0 || z === 1) continue; // front/rear not used by GLB nodes themselves (used by procedural parts)
      expect(zones.has(z)).toBe(true);
    }
  });

  it('GLB vertices deformed by the shared graph equal deformation.mjs for every zone and dims', async () => {
    const parts = extractSourceParts(await loadFixture());
    const meta = ref.buildRearFloorStaysDualZoneMeta(0.3674762547016144);
    for (const d of DIMS_CASES) {
      const spec = specOf(d);
      const rd = refDims(d);
      for (const part of parts) {
        const stride = Math.max(1, Math.floor(part.position.length / 3 / 60));
        const mine = deformSourcePartCPU(part, spec, [0, 0.2], { stride });
        let k = 0;
        for (let i = 0; i < part.position.length / 3; i += stride, k += 1) {
          const p: [number, number, number] = [part.position[i * 3]!, part.position[i * 3 + 1]!, part.position[i * 3 + 2]!];
          let e: { x: number; y: number; z: number };
          if (part.zoneId === 254) e = ref.deformRearFloorStayPoint(p, part.weight![i]!, rd, meta);
          else if (part.zoneId === 255) e = ref.deformRearWingFlapLocalToWorld(p, rd, 0.2);
          else e = ref.deformPoint(Object.keys(ref.ZONE_IDS).find((n) => ref.ZONE_IDS[n] === part.zoneId)!, p, rd);
          // deformSourcePartCPU stores float32 output (GPU precision): tolerance ~ 1 ulp at metre scale.
          expect(Math.abs(mine[k * 3]! - e.x)).toBeLessThan(5e-7);
          expect(Math.abs(mine[k * 3 + 1]! - e.y)).toBeLessThan(5e-7);
          expect(Math.abs(mine[k * 3 + 2]! - e.z)).toBeLessThan(5e-7);
        }
      }
    }
  });
});

describe('R3-2 torsion bar thermal ramps (unipolar + bipolar)', () => {
  it('unipolar ramp matches legacy piecewise thresholds', () => {
    expect(torsionThermalCPU(0).emissive).toBe(0);
    expect(torsionThermalCPU(0.35).emissive).toBeCloseTo(0, 12);
    expect(torsionThermalCPU(1).emissive).toBeCloseTo(0.05, 12);
    expect(torsionThermalCPU(1.48).emissive).toBeCloseTo(0.23, 12);
    expect(torsionThermalCPU(2.08).emissive).toBeCloseTo(0.4, 12);
    expect(torsionThermalCPU(2.88).emissive).toBeCloseTo(0.55, 12);
    expect(torsionThermalCPU(10).emissive).toBeCloseTo(0.55, 12);
  });
  it('bipolar ARB ramp is neutral at zero, warm for +, cool for -', () => {
    expect(arbThermalCPU(0).emissive).toBe(0);
    const pos = arbThermalCPU(400);
    const neg = arbThermalCPU(-400);
    expect(pos.emissive).toBeGreaterThan(0.4);
    expect(neg.emissive).toBeCloseTo(pos.emissive, 12);
    expect(pos.color[0]).toBeGreaterThan(pos.color[2]);
    expect(neg.color[2]).toBeGreaterThan(neg.color[0]);
  });
});

describe('R3-2 createCar: draw calls, zero rebuilds, zero Raycaster on dim updates', () => {
  it('builds, stays <= 28 draw calls (normal & xray), and dimension sweeps only write uniforms', async () => {
    const counts = { calls: 0 };
    const proto = Raycaster.prototype as any;
    const orig = [proto.intersectObject, proto.intersectObjects];
    proto.intersectObject = function (...a: unknown[]) {
      counts.calls += 1;
      return orig[0].apply(this, a);
    };
    proto.intersectObjects = function (...a: unknown[]) {
      counts.calls += 1;
      return orig[1].apply(this, a);
    };
    try {
      const car = createCar({ assets: await loadFixture(), spec: SPEC0 });
      const est = car.getDrawCallEstimate();
      console.log('DRAWCALLS', JSON.stringify(est));
      expect(est.normal).toBeLessThanOrEqual(28);
      expect(est.xray).toBeLessThanOrEqual(28);
      expect(est.normal).toBeLessThanOrEqual(22);
      expect(est.xray).toBeLessThanOrEqual(24);

      const before = car.getBuildStats();
      const writes0 = before.uniformWrites;
      let t0 = performance.now();
      for (const d of DIMS_CASES) car.updateDims(specOf(d));
      for (let w = 3.2; w <= 3.9001; w += 0.05) car.updateDims({ ...SPEC0, wheelbase: w } as SpecV3);
      const dt = performance.now() - t0;
      const after = car.getBuildStats();
      expect(after.geometryBuilds).toBe(before.geometryBuilds);
      expect(after.raycasterCalls).toBe(0);
      expect(after.updateDimsCalls).toBeGreaterThan(10);
      expect(after.uniformWrites).toBeGreaterThan(writes0);
      expect(car.uniforms.getUniformCount()).toBeLessThan(16);
      expect(dt).toBeLessThan(500);
      expect(counts.calls).toBe(0);

      const { core, ext } = syntheticFrame(specOf(DIMS_CASES[2]!), { frameSeq: 5, aeroLevel: 100, aeroBalance: 38 });
      car.updateDims(specOf(DIMS_CASES[2]!));
      car.applyFrame(core, ext, { setup: { tireCompound: 'C5' }, input: { steerDeg: 0 } } as unknown as RigConfigV3);
      // Max downforce delta: rear = -(0.35*0.30) + (-0.06*0.35) = -0.126 rad
      expect(car.uniforms.values.aeroFlapRearRad).toBeCloseTo(-0.126, 12);
      expect(counts.calls).toBe(0);
      car.dispose();
    } finally {
      proto.intersectObject = orig[0];
      proto.intersectObjects = orig[1];
    }
  });
});


const PROBE_SPECS: SpecV3[] = [
  SPEC0,
  ...DIMS_CASES.map(specOf),
  { ...SPEC0, wheelbase: 3.2, trackFront: 1.45, trackRear: 1.4, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 } as SpecV3,
  { ...SPEC0, wheelbase: 3.9, trackFront: 1.45, trackRear: 1.4, wheelRadius: 0.31, tireWidthF: 0.24, tireWidthR: 0.24 } as SpecV3,
  { ...SPEC0, wheelbase: 3.9, trackFront: 1.75, trackRear: 1.72, wheelRadius: 0.39, tireWidthF: 0.5, tireWidthR: 0.5 } as SpecV3,
];

describe('R3.1-3 active aero decoding, rear wing camber & endplate clearance (R3-F02, R3-F08)', () => {
  it('decodes WASM absolute flap angles to delta: [0,0] before frame_seq>0, 0 deg at neutral, <=0.954 m at max downforce', async () => {
    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });

    // 1) Before first valid frame (frame_seq === 0): zero delta even if ext is zeroed.
    const preFrame = syntheticFrame(SPEC0, { frameSeq: 0 });
    preFrame.ext[FRAME_EXTENSION_OFFSETS['aero_flap_rad']!] = 0;
    preFrame.ext[FRAME_EXTENSION_OFFSETS['aero_flap_rad']! + 1] = 0;
    expect(decodeAeroFlapDeltaRad(preFrame.core, preFrame.ext)).toEqual([0, 0]);
    car.applyFrame(preFrame.core, preFrame.ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: 0 } } as unknown as RigConfigV3);
    expect(car.uniforms.values.aeroFlapFrontRad).toBe(0);
    expect(car.uniforms.values.aeroFlapRearRad).toBe(0);

    // 2) Neutral config (aeroLevel=65, aeroBalance=44 -> ext=[-0.32, -0.25]): 0 deg extra deflection.
    const neutral = syntheticFrame(SPEC0, { frameSeq: 1, aeroLevel: 65, aeroBalance: 44 });
    car.applyFrame(neutral.core, neutral.ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: 0 } } as unknown as RigConfigV3);
    expect(car.uniforms.values.aeroFlapFrontRad).toBeCloseTo(0, 12);
    expect(car.uniforms.values.aeroFlapRearRad).toBeCloseTo(0, 12);

    // 3) Max downforce (aeroLevel=100, aeroBalance=38): exact delta and rearFlap2 max Y <= 0.954 m (no endplate penetration).
    const maxDf = syntheticFrame(SPEC0, { frameSeq: 2, aeroLevel: 100, aeroBalance: 38 });
    car.applyFrame(maxDf.core, maxDf.ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: 0 } } as unknown as RigConfigV3);
    expect(car.uniforms.values.aeroFlapFrontRad).toBeCloseTo(-0.063, 12);
    expect(car.uniforms.values.aeroFlapRearRad).toBeCloseTo(-0.126, 12);

    const shadowParts = buildProceduralShadowBodyParts();
    const rearFlap2Parts = shadowParts.filter((p) => p.zone === ZONE.rearWingFlap2Local);
    expect(rearFlap2Parts.length).toBe(3); // flap2 + Gurney + electric-cyan accent stripe
    let maxFlap2Y = -Infinity;
    for (const part of rearFlap2Parts) {
      const pos = part.geometry.getAttribute('position');
      for (let i = 0; i < pos.count; i += 1) {
        const d = deformVertexCPU(
          ZONE.rearWingFlap2Local,
          [pos.getX(i), pos.getY(i), pos.getZ(i)],
          SPEC0,
          { aeroFlapRad: [car.uniforms.values.aeroFlapFrontRad, car.uniforms.values.aeroFlapRearRad] },
        );
        if (d.position[1] > maxFlap2Y) maxFlap2Y = d.position[1];
      }
      part.geometry.dispose();
    }
    for (const part of shadowParts) {
      if (part.zone !== ZONE.rearWingFlap2Local) part.geometry.dispose();
    }
    expect(maxFlap2Y).toBeLessThanOrEqual(0.954);
    expect(maxFlap2Y).toBeGreaterThan(0.91);
    car.dispose();
  });
});

describe('R3.1-3 ARB 4-bar kinematics, rear suspension/CV boots & dynamic torsion bars (R3-F09, R3-F26, R3-F30)', () => {
  it('ARB linkage stays smooth across L = 3.20..3.90 m with link length error < 0.5 mm', async () => {
    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });
    const prevAngles: Record<string, number> = {};
    for (let L = 3.2; L <= 3.9001; L += 0.05) {
      const spec = { ...SPEC0, wheelbase: Number(L.toFixed(2)) } as SpecV3;
      for (const pose of DEFAULT_PACKAGING_ROCKER_POSES) {
        const kin = car.suspension.evaluateArbKinematics(spec, pose);
        expect(kin.length).toBe(4);
        for (const row of kin) {
          expect(row.linkLengthErrorMm).toBeLessThan(0.5);
          // Verify no branch flip (stays smoothly near ARB_REST_ANGLE ~ pi + 0.15)
          const diffFromRest = Math.abs(Math.atan2(Math.sin(row.armAngleRad - (Math.PI + 0.15)), Math.cos(row.armAngleRad - (Math.PI + 0.15))));
          expect(diffFromRest).toBeLessThan(0.9);
          if (pose === DEFAULT_PACKAGING_ROCKER_POSES[0]) {
            const key = `${row.axle}:${row.side}`;
            if (prevAngles[key] !== undefined) {
              // Arm angle in body space is invariant to wheelbase L (zero jump across L=3.20..3.90)
              expect(Math.abs(row.armAngleRad - prevAngles[key]!)).toBeLessThan(1e-6);
            }
            prevAngles[key] = row.armAngleRad;
          }
        }
      }
    }
    car.dispose();
  });

  it('initializes non-zero static wheel/suspension/CV-boot matrices at creation time and independent rear upright bosses', async () => {
    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });
    const m = new Matrix4();
    // Before ANY applyFrame() call, wheels, wishbones, rods, and all 4 rear CV boots must have non-zero scale.
    for (let i = 0; i < 4; i += 1) {
      car.suspension.meshes.tyres.getMatrixAt(i, m);
      expect(Math.abs(m.determinant())).toBeGreaterThan(1e-4);
      car.suspension.meshes.rims.getMatrixAt(i, m);
      expect(Math.abs(m.determinant())).toBeGreaterThan(1e-4);
      car.suspension.meshes.kit.getMatrixAt(i, m);
      expect(Math.abs(m.determinant())).toBeGreaterThan(1e-4);
      car.suspension.meshes.cvBoots.getMatrixAt(i, m);
      expect(Math.abs(m.determinant())).toBeGreaterThan(0.5);
    }
    // Independent rear upright hardpoints: aCorner attribute covers all 4 corners with distinct rear pushrod boss Y.
    const kitGeo = car.suspension.meshes.kit.geometry;
    const cornerAttr = kitGeo.getAttribute('aCorner');
    const posAttr = kitGeo.getAttribute('position');
    expect(cornerAttr).toBeDefined();
    const seen = new Set<number>();
    let frontMaxXAtTop = -Infinity;
    let rearMinY = Infinity;
    let rearMaxY = -Infinity;
    for (let i = 0; i < cornerAttr.count; i += 1) {
      const c = Math.round(cornerAttr.getX(i));
      seen.add(c);
      if (c === 0 && posAttr.getY(i) > 0.19) frontMaxXAtTop = Math.max(frontMaxXAtTop, posAttr.getX(i));
      if (c === 2) {
        rearMinY = Math.min(rearMinY, posAttr.getY(i));
        rearMaxY = Math.max(rearMaxY, posAttr.getY(i));
      }
    }
    expect(seen.size).toBe(4);
    expect(rearMaxY).toBeGreaterThan(0.22);
    expect(rearMinY).toBeLessThan(-0.22);
    // Skid blocks follow ZONE.bridge across wheelbase changes.
    const longSpec = { ...SPEC0, wheelbase: 3.9 } as SpecV3;
    car.updateDims(longSpec);
    const skidRef = [REF_DIMS.xF - 0.56, REF_DIMS.xF - 1.38, REF_DIMS.xR + 1.12, REF_DIMS.xR + 0.5];
    for (let i = 0; i < skidRef.length; i += 1) {
      const expected = deformVertexCPU(ZONE.bridge, [skidRef[i]!, 0.031, 0], longSpec).position;
      expect(car.fxAnchors.skidBlocks[i]![0]).toBeCloseTo(expected[0], 9);
      expect(car.fxAnchors.skidBlocks[i]![1]).toBeCloseTo(expected[1], 9);
      expect(car.fxAnchors.skidBlocks[i]![2]).toBeCloseTo(expected[2], 9);
    }
    car.dispose();
  });

  it('dynamically updates torsion bar reference torques, ARB force normalization & common-mode heave rotation', async () => {
    const baseParams = computeBarReferenceParams(SPEC0, { fuelMass: 0, frontWeightPct: 45.5, arbFront: 60, arbRear: 60 });
    const heavyParams = computeBarReferenceParams(
      { ...SPEC0, dryMass: 900 } as SpecV3,
      { fuelMass: 100, frontWeightPct: 50, arbFront: 120, arbRear: 30 },
    );
    expect(heavyParams.cornerRefTorqueNm[0]).toBeGreaterThan(baseParams.cornerRefTorqueNm[0] * 1.25);
    expect(heavyParams.arbForceFullN[0]).toBeGreaterThan(baseParams.arbForceFullN[0] * 1.5);
    expect(heavyParams.arbTorqueFullNm[1]).toBeLessThan(heavyParams.arbTorqueFullNm[0]);

    // ARB force normalization drives thermal response even when torque is 0.
    const byForce = arbThermalCPU(0, 1400);
    expect(byForce.emissive).toBeGreaterThan(0.5);
    expect(byForce.color[0]).toBeGreaterThan(byForce.color[2]);

    // Pure symmetric heave rotates both ARB helix endpoints rigidly (theta0 === theta1 !== 0).
    const [th0, th1] = helixEndpointsRad(true, 0, 0.25);
    expect(th0).toBeCloseTo(0.25, 12);
    expect(th1).toBeCloseTo(0.25, 12);

    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });
    const { core, ext } = syntheticFrame(SPEC0, { frameSeq: 1, rockerAngles: [0.2, 0.2, 0.2, 0.2] });
    car.applyFrame(core, ext, {
      setup: { tireCompound: 'C3', fuelMass: 80, frontWeightPct: 48, arbFront: 100, arbRear: 80 },
      input: { steerDeg: 0 },
    } as unknown as RigConfigV3);
    expect(car.suspension.bars.uniforms.refTorqueNm.array[0]).toBeGreaterThan(baseParams.cornerRefTorqueNm[0]);
    expect(Math.abs(car.suspension.bars.uniforms.commonModeRad.array[4]!)).toBeGreaterThan(0.01);
    car.dispose();
  });
});

describe('R3.1-3 steering wheel rotation, texture wiring, shadows & merged text aUvClamp (R3-F22)', () => {
  it('splits steering wheel rotating with steerDeg, binds textures, sets castShadow & per-vertex aUvClamp', async () => {
    const baseFix = await loadFixture();
    const mockOled = new Texture();
    const mockRad = new Texture();
    const mockBump = new Texture();
    const mockAtlas = new Texture();
    const car = createCar({
      assets: {
        ...baseFix,
        textures: {
          steeringOled: mockOled,
          radiatorCore: mockRad,
          rubberBump: mockBump,
          decalAtlas: mockAtlas,
        },
      },
      spec: SPEC0,
    });

    // Shadows enabled on Halo/helmet/active flaps and steering wheel; disabled on decals.
    expect(car.bodyMeshes.shadowParts.castShadow).toBe(true);
    expect(car.bodyMeshes.steeringWheel.castShadow).toBe(true);
    expect(car.bodyMeshes.textDecals.castShadow).toBe(false);

    // Rubber bump wired to tyres and CV boots.
    expect((car.suspension.meshes.tyres.material as any).bumpMap).toBe(mockBump);
    expect((car.suspension.meshes.cvBoots.material as any).bumpMap).toBe(mockBump);

    // Steering wheel rotates around column X axis strictly from solved front wheel quaternions
    // (never uncommitted draft config.input.steerDeg) and shifts with dFront.
    const { core, ext } = syntheticFrame(SPEC0, { frameSeq: 1 });
    const qOff = CORE_FRAME_OFFSETS['wheel_quat']!;
    const setFrontWheelQuats = (q: Quaternion): void => {
      for (let wi = 0; wi < 2; wi += 1) {
        core[qOff + wi * 4] = q.w;
        core[qOff + wi * 4 + 1] = q.x;
        core[qOff + wi * 4 + 2] = q.y;
        core[qOff + wi * 4 + 3] = q.z;
      }
    };
    // Straight wheels with draft input.steerDeg=15 -> steering wheel MUST remain at 0.
    car.applyFrame(core, ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: 15 } } as unknown as RigConfigV3);
    expect(car.bodyMeshes.steeringWheel.rotation.x).toBeCloseTo(0, 9);

    // +15 deg front wheels with conflicting draft steerDeg=-18 -> exact +15 deg wheel rotation.
    setFrontWheelQuats(new Quaternion().setFromEuler(new Euler(0, 15 * (Math.PI / 180), 0, 'YZX')));
    car.applyFrame(core, ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: -18 } } as unknown as RigConfigV3);
    expect(car.bodyMeshes.steeringWheel.rotation.x).toBeCloseTo(-15 * (Math.PI / 180) * STEERING_WHEEL_RATIO, 9);

    // -12 deg front wheels -> exact -12 deg wheel rotation.
    setFrontWheelQuats(new Quaternion().setFromEuler(new Euler(0, -12 * (Math.PI / 180), 0, 'YZX')));
    car.applyFrame(core, ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: 0 } } as unknown as RigConfigV3);
    expect(car.bodyMeshes.steeringWheel.rotation.x).toBeCloseTo(12 * (Math.PI / 180) * STEERING_WHEEL_RATIO, 9);

    // Front wheel quaternions carrying yaw + pitch/roll: verify right-handed atan2(-R20, R00)
    // extracts exact +10 deg steer (with non-zero x*z).
    setFrontWheelQuats(new Quaternion().setFromEuler(new Euler(0.2, 10 * (Math.PI / 180), 0.15, 'YZX')));
    car.applyFrame(core, ext, { setup: { tireCompound: 'C3' }, input: { steerDeg: 0 } } as unknown as RigConfigV3);
    expect(car.bodyMeshes.steeringWheel.rotation.x).toBeCloseTo(-10 * (Math.PI / 180) * STEERING_WHEEL_RATIO, 9);
    car.updateDims({ ...SPEC0, wheelbase: 3.8 } as SpecV3);
    expect(car.bodyMeshes.steeringWheel.position.x).toBeCloseTo(STEERING_WHEEL_PIVOT[0] + 0.2, 9);

    // Merged text decals carry valid per-vertex aUvClamp vec4 across all 7 atlas regions.
    const uvClampAttr = car.bodyMeshes.textDecals.geometry.getAttribute('aUvClamp');
    expect(uvClampAttr).toBeDefined();
    expect(uvClampAttr.itemSize).toBe(4);
    const uniqueRegions = new Set<string>();
    for (let i = 0; i < uvClampAttr.count; i += 1) {
      const u0 = uvClampAttr.getX(i);
      const v0 = uvClampAttr.getY(i);
      const u1 = uvClampAttr.getZ(i);
      const v1 = uvClampAttr.getW(i);
      expect(u1).toBeGreaterThan(u0);
      expect(v1).toBeGreaterThan(v0);
      uniqueRegions.add(`${u0.toFixed(4)},${v0.toFixed(4)},${u1.toFixed(4)},${v1.toFixed(4)}`);
    }
    expect(uniqueRegions.size).toBe(7);

    car.dispose();
    mockOled.dispose();
    mockRad.dispose();
    mockBump.dispose();
    mockAtlas.dispose();
  });
});

describe('R3.1-3 real-mesh on-demand probes & negative tests (R3-F02, R3-F10)', () => {
  it('sceneProbe passes real-mesh rear-wing-decal (stride=1, dynamic aero) & 3D rear-floor-stays across extreme dims', async () => {
    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });
    for (const spec of PROBE_SPECS) {
      for (const rearWingAeroRad of [0, -0.126, 0.14]) {
        const r = sceneProbe(car, { spec, decalStride: 1, rearWingAeroRad });
        if (!r.passed) {
          console.log('SCENE-PROBE-FAIL', JSON.stringify({ wheelbase: spec.wheelbase, rearWingAeroRad, r }));
        }
        expect(r.rearBodyGapMm).toBe(0);
        expect(r.rearWingPylonOverlapMm).toBe(0);
        expect(r.floorWheelPenetrations).toBe(0);
        expect(r.floorStayMisses).toBe(0);
        expect(r.quantizedDecalBuriedVertices).toBe(0);
        expect(r.rearWingDecalMaxErrMm).toBeLessThanOrEqual(0.5);
        expect(r.rearFloorStaysMaxErrMm).toBeLessThanOrEqual(0.5);
        expect(r.bargeboardMaxAbsZ).toBeLessThanOrEqual(r.frontWingMaxAbsZ + 1e-4);
        expect(r.passed).toBe(true);
      }
    }
    car.dispose();
  }, 120_000);

  it('suspensionPackagingProbe checks ALL internal meshes across static + dynamic bump/rebound/roll & steer 0/+-18 at stride=2', async () => {
    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });
    for (const spec of PROBE_SPECS) {
      const r = suspensionPackagingProbe(car, { spec, stride: 2 });
      if (!r.passed) {
        console.log('PACKAGING-FAIL', spec.wheelbase, JSON.stringify(r.violations.slice(0, 8)), r.outside, r.checkedPoints);
      }
      expect(r.checkedPoints).toBeGreaterThan(5000);
      expect(r.outside).toBe(0);
      expect(r.passed).toBe(true);
    }
    car.dispose();
  }, 120_000);

  it('negative tests: probes catch uncambered rear-wing-flap2, buried decal vertex, shifted stay & out-of-envelope ARB', async () => {
    const car = createCar({ assets: await loadFixture(), spec: SPEC0 });

    // Negative 1: Flat (uncambered) rear-wing-flap2 MUST trigger buried decal vertices & > 0.5 mm error.
    const flatFlap2 = makeFlapGeometry({
      zFrom: -0.511,
      zTo: 0.511,
      spanSegs: 18,
      profileSegs: 18,
      chordFrom: 0.124,
      chordTo: 0.124,
      thickness: 0.011,
      camber: 0.052,
      xOffset: () => 0,
      yOffset: () => 0,
    });
    const flatRes = sceneProbe(car, { spec: SPEC0, rearWingFlap2Geometry: flatFlap2 });
    flatFlap2.dispose();
    expect(flatRes.quantizedDecalBuriedVertices).toBeGreaterThan(0);
    expect(flatRes.rearWingDecalMaxErrMm).toBeGreaterThan(0.5);
    expect(flatRes.passed).toBe(false);

    // Negative 2: Inject a buried vertex into `rear-wing-decal` -> MUST be caught.
    const rwDecalOrig = car.sourceParts.find((p) => p.name === 'rear-wing-decal')!;
    const buriedPos = new Float32Array(rwDecalOrig.position);
    buriedPos[1] = buriedPos[1]! + 0.008; // push 8 mm upward into flap2 core
    const carWithBuriedDecal = {
      ...car,
      sourceParts: car.sourceParts.map((p) => (p.name === 'rear-wing-decal' ? { ...p, position: buriedPos } : p)),
    };
    const buriedRes = sceneProbe(carWithBuriedDecal, { spec: SPEC0 });
    expect(buriedRes.quantizedDecalBuriedVertices).toBeGreaterThanOrEqual(1);
    expect(buriedRes.passed).toBe(false);

    // Negative 3: Shift `rear-floor-stays` sideways by 3 mm -> real 3D anchor probe MUST catch it.
    const staysOrig = car.sourceParts.find((p) => p.name === 'rear-floor-stays')!;
    const shiftedStayPos = new Float32Array(staysOrig.position);
    for (let i = 0; i < shiftedStayPos.length; i += 3) {
      shiftedStayPos[i + 2] = shiftedStayPos[i + 2]! + 0.003;
    }
    const carWithShiftedStay = {
      ...car,
      sourceParts: car.sourceParts.map((p) => (p.name === 'rear-floor-stays' ? { ...p, position: shiftedStayPos } : p)),
    };
    const stayRes = sceneProbe(carWithShiftedStay, { spec: SPEC0 });
    expect(stayRes.rearFloorStaysMaxErrMm).toBeGreaterThan(1.5);
    expect(stayRes.passed).toBe(false);

    // Negative 4: Out-of-envelope ARB geometry (real unmocked `arbs[0]` displaced upward) -> MUST be caught.
    const arb0 = car.suspension.arbs[0] as { barY: number };
    const origBarY = arb0.barY;
    try {
      arb0.barY = origBarY + 0.35;
      const badArbRes = suspensionPackagingProbe(car, { spec: SPEC0, stride: 2, rockerAngles: [0, 0, 0, 0] });
      expect(badArbRes.outside).toBeGreaterThanOrEqual(1);
      expect(badArbRes.passed).toBe(false);
      expect(badArbRes.violations.some((v) => v.part.includes('internal-arb-'))).toBe(true);
    } finally {
      arb0.barY = origBarY;
    }

    // Sanity: buildRearWingFlap2Geometry itself has positive spanwise camber at span tips.
    const goodFlap2 = buildRearWingFlap2Geometry();
    const gPos = goodFlap2.getAttribute('position');
    let centerMinY = Infinity;
    let tipMinY = Infinity;
    const tmp = new Vector3();
    for (let i = 0; i < gPos.count; i += 1) {
      tmp.set(gPos.getX(i), gPos.getY(i), gPos.getZ(i));
      if (Math.abs(tmp.z) < 0.02) centerMinY = Math.min(centerMinY, tmp.y);
      if (Math.abs(tmp.z) > 0.49) tipMinY = Math.min(tipMinY, tmp.y);
    }
    goodFlap2.dispose();
    expect(tipMinY - centerMinY).toBeCloseTo(0.008, 3);

    car.dispose();
  }, 60_000);
});
