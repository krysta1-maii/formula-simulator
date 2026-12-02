import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
} from '@fs01/protocol';
import type { SpecV3, ViewV3 } from '@fs01/protocol';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import {
  PROVING_GROUND_FOG_COLOR_HEX,
  PROVING_GROUND_FOG_DENSITY,
  TRANSPARENT_MRT_NORMAL_NODE,
} from '../src/postprocessing';
import { DEFAULT_RIG_CONFIG, createRendererEngine } from '../src/engine';
import {
  VENUE_PG_ENV_MAP_INTENSITY,
  VENUE_RIG_ENV_MAP_INTENSITY,
  createVenue,
} from '../src/venue';
import type { LifecycleTrackerLike, LoadedR2Assets } from '../src/types';

const OFF = CORE_FRAME_OFFSETS as unknown as Record<string, number> as Record<string, number> & Record<string, any>;
const EXT = FRAME_EXTENSION_OFFSETS as unknown as Record<string, number> as Record<string, number> & Record<string, any>;

const SPEC = { trackFront: 1.6, trackRear: 1.55, wheelbase: 2.7, wheelRadius: 0.33, dryMass: 700 } as unknown as SpecV3;

function view(over: Partial<ViewV3> = {}): ViewV3 {
  return {
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    ...over,
  } as ViewV3;
}

function makeFrames(
  opts: {
    roadU?: number | [number, number, number, number];
    liftM?: number | [number, number, number, number];
    bodyX?: number;
    bodyZ?: number;
    bodyQuat?: [number, number, number, number];
    wheelQuats?: [
      [number, number, number, number],
      [number, number, number, number],
      [number, number, number, number],
      [number, number, number, number],
    ];
    tireFx?: number | [number, number, number, number];
    tireFy?: number | [number, number, number, number];
  } = {},
) {
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  const bodyQuat = opts.bodyQuat ?? [1, 0, 0, 0];
  core.set([opts.bodyX ?? 0, 0.3, opts.bodyZ ?? 0], OFF.body_pos);
  core.set(bodyQuat, OFF.body_quat);
  core.set([36, 40], OFF.ride_height_mm);
  const cx = [1.3, 1.3, -1.4, -1.4];
  const cz = [-0.8, 0.8, -0.78, 0.78];
  const roadUs = Array.isArray(opts.roadU)
    ? opts.roadU
    : [opts.roadU ?? 0, opts.roadU ?? 0, opts.roadU ?? 0, opts.roadU ?? 0];
  const lifts = Array.isArray(opts.liftM)
    ? opts.liftM
    : [opts.liftM ?? 0, opts.liftM ?? 0, opts.liftM ?? 0, opts.liftM ?? 0];
  const fxs = Array.isArray(opts.tireFx)
    ? opts.tireFx
    : [opts.tireFx ?? 900, opts.tireFx ?? 900, opts.tireFx ?? 900, opts.tireFx ?? 900];
  const fys = Array.isArray(opts.tireFy)
    ? opts.tireFy
    : [opts.tireFy ?? -400, opts.tireFy ?? -400, opts.tireFy ?? -400, opts.tireFy ?? -400];
  for (let i = 0; i < 4; i += 1) {
    const roadUMm = roadUs[i] ?? 0;
    const roadYM = roadUMm * 0.001;
    const contactY = roadYM + (lifts[i] ?? 0);
    // Match real Rust physics contract: contact_road.y == road_y when grounded, and road_y + lift when lifted.
    core.set([cx[i]!, contactY, cz[i]!], OFF.contact_road + 3 * i);
    core.set(opts.wheelQuats ? opts.wheelQuats[i]! : bodyQuat, OFF.wheel_quat + 4 * i);
    core[OFF.normal_load + i] = 1800 + 100 * i;
    core[OFF.tire_fx + i] = fxs[i]!;
    core[OFF.tire_fy + i] = fys[i]!;
    core[OFF.tire_usage + i] = i === 0 ? 0.95 : 0.4;
    core[OFF.tire_status_code + i] = i === 1 ? 2 : 0;
    ext[EXT.road_u_mm + i] = roadUMm;
  }
  core[OFF.aero_downforce_n] = 1200;
  ext.set([0.1, 0.35, 0], EXT.cg_world);
  ext.set([0.1, 0.01, 0], EXT.proj_world);
  ext.set([-0.2, 0.4, 0], EXT.aero_cop_road);
  return { core, ext };
}

function makeLifecycleSpy() {
  const counts = { geometries: 0, materials: 0, geometryDispose: 0, materialDispose: 0 };
  const tracked = new Set<unknown>();
  const lifecycle = {
    trackGeometry(g: any) {
      counts.geometries += 1;
      tracked.add(g);
      return g;
    },
    trackMaterial(m: any) {
      counts.materials += 1;
      tracked.add(m);
      return m;
    },
    trackTexture: (t: any) => t,
    trackRenderTarget: (t: any) => t,
    trackGpuPass: (t: any) => t,
    trackOther: (t: any) => t,
    trackObjectTree() {},
    untrack: () => false,
    disposeResource(r: any) {
      if (!tracked.has(r)) return false;
      tracked.delete(r);
      r.dispose?.();
      return true;
    },
    disposeTrackedOrDirect(r: any) {
      const existed = tracked.delete(r);
      r?.dispose?.();
      return existed || Boolean(r?.dispose);
    },
    getStats: () => ({}) as any,
    dispose() {},
  } as unknown as LifecycleTrackerLike;
  return { lifecycle, counts, tracked };
}

describe('R3 / R3.1-4 venue (merged scenery, shadows, IBL exposure, kerbs & instanced overlays)', () => {
  it('builds with empty textures and respects the <=6 draw-call budget for both venues', () => {
    const venue = createVenue({ textures: {} });
    venue.applyView(view());
    const { core, ext } = makeFrames({ roadU: 0.5 });
    for (const v of ['rig', 'provingGround'] as const) {
      venue.applyVenue(v);
      venue.applyFrame(core, ext, SPEC);
      expect(venue.getVisibleDrawCalls()).toBeGreaterThan(0);
      expect(venue.getVisibleDrawCalls()).toBeLessThanOrEqual(6);
    }
    const est = venue.getDrawCallEstimate();
    expect(est.rig).toBeLessThanOrEqual(6);
    expect(est.provingGround).toBeLessThanOrEqual(6);
    expect(est.overlaysMax).toBe(4);
    expect(Object.keys(est.breakdown).length).toBeGreaterThanOrEqual(6);
    venue.dispose();
  });

  it('enables receiveShadow, calibrates low envMapIntensity (0.025..0.04), and isolates transparent MRT normals (R3-F15, R3-F16)', () => {
    const tex = new THREE.Texture();
    const venue = createVenue({
      textures: { asphalt: tex, provingGround: tex, floor: tex, floorGlow: tex, baseGauge: tex },
      initialVenue: 'provingGround',
    });

    const litMesh = venue.root.getObjectByName('venue-lit') as THREE.Mesh;
    const pgTile = venue.root.getObjectByName('venue-pg-tile') as THREE.Mesh;
    expect(litMesh.receiveShadow).toBe(true);
    expect(litMesh.castShadow).toBe(false);
    expect(pgTile.receiveShadow).toBe(true);
    expect(pgTile.castShadow).toBe(false);

    const litMat = litMesh.material as any;
    const pgMat = pgTile.material as any;
    expect(litMat.envMapIntensity).toBeCloseTo(VENUE_RIG_ENV_MAP_INTENSITY, 5);
    expect(pgMat.envMapIntensity).toBeCloseTo(VENUE_PG_ENV_MAP_INTENSITY, 5);
    expect(litMat.envMapIntensity).toBeGreaterThanOrEqual(0.025);
    expect(litMat.envMapIntensity).toBeLessThanOrEqual(0.04);
    expect(pgMat.envMapIntensity).toBeGreaterThanOrEqual(0.025);
    expect(pgMat.envMapIntensity).toBeLessThanOrEqual(0.04);

    // All transparent venue decals and overlays must isolate MRT normal writes
    const transparentNames = [
      'venue-decals-rig',
      'venue-decals-pg',
      'venue-loads',
      'venue-tireForces',
      'venue-cg',
      'venue-aeroCoP',
    ];
    for (const name of transparentNames) {
      const obj = venue.root.getObjectByName(name) as THREE.Mesh;
      expect(obj).toBeTruthy();
      expect((obj.material as any).mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
      expect((obj.material as any).userData?.fs01IsolateMrtNormal).toBe(true);
    }

    expect(venue.getVisibleDrawCalls()).toBeLessThanOrEqual(6);
    venue.dispose();
    tex.dispose();
  });

  it('removes duplicate contact shadow blob and adds crisp visual kerb strips to provingGround decals (R3-F15, R3-F18, R3-F30)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const venueSrc = readFileSync(resolve(here, '../src/venue.ts'), 'utf8');
    expect(venueSrc).not.toContain('TEX_SHADOW');
    expect(venueSrc).not.toContain('uBlobOpacity');

    const venue = createVenue({ textures: {}, initialVenue: 'provingGround' });
    const pgDecals = venue.root.getObjectByName('venue-decals-pg') as THREE.Mesh;
    expect(pgDecals.userData.hasKerbStrips).toBe(true);

    // Inspect merged geometry to confirm kerb strip vertices (aDecal.z === 1) exist along both z = +-1.35 m
    const pos = pgDecals.geometry.getAttribute('position');
    const dec = pgDecals.geometry.getAttribute('aDecal');
    let leftKerbVerts = 0;
    let rightKerbVerts = 0;
    for (let i = 0; i < pos.count; i += 1) {
      if (Math.abs(dec.getZ(i) - 1) < 1e-4) {
        const z = pos.getZ(i);
        if (z < -1.0) leftKerbVerts += 1;
        if (z > 1.0) rightKerbVerts += 1;
      }
    }
    expect(leftKerbVerts).toBeGreaterThanOrEqual(4);
    expect(rightKerbVerts).toBeGreaterThanOrEqual(4);

    // Proving-ground decals are 100% procedural (zero texture samples in colorNode)
    expect(JSON.stringify((pgDecals.material as any).colorNode)).not.toContain('TextureNode');

    venue.dispose();
  });

  it('toggles overlays via mesh visibility and swaps venues', () => {
    const venue = createVenue({ textures: {}, initialVenue: 'rig' });
    venue.applyView(view());
    const all = venue.getVisibleDrawCalls();
    expect(all).toBe(6);
    venue.applyView(view({ showLoads: false }));
    expect(venue.getVisibleDrawCalls()).toBe(all - 1);
    venue.applyView(view({ showLoads: false, showTireForces: false, showAeroCoP: false, showCG: false }));
    expect(venue.getVisibleDrawCalls()).toBe(2);
    venue.applyVenue('provingGround');
    expect(venue.getVisibleDrawCalls()).toBe(2);
    expect(venue.root.getObjectByName('venue-pg-tile').visible).toBe(true);
    expect(venue.root.getObjectByName('venue-lit').visible).toBe(true); // own flag; parent group hides it
    expect(venue.root.getObjectByName('venue-rig').visible).toBe(false);
    venue.dispose();
  });

  it('applyFrame is allocation-free (no new geometries/materials) and tolerant of zero frames', () => {
    const spy = makeLifecycleSpy();
    const venue = createVenue({ textures: {}, lifecycle: spy.lifecycle });
    venue.applyView(view());
    const geoBefore = spy.counts.geometries;
    const matBefore = spy.counts.materials;
    const zero = { core: new Float64Array(CORE_FRAME_WORD_COUNT), ext: new Float64Array(FRAME_EXTENSION_WORD_COUNT) };
    expect(() => venue.applyFrame(zero.core, zero.ext, SPEC)).not.toThrow();
    const real = makeFrames({ roadU: 1.2, bodyX: 43, bodyZ: -17 });
    for (let k = 0; k < 100; k += 1) {
      venue.applyVenue(k % 2 ? 'rig' : 'provingGround');
      venue.applyFrame(k % 5 === 0 ? zero.core : real.core, k % 5 === 0 ? zero.ext : real.ext, SPEC);
    }
    expect(spy.counts.geometries).toBe(geoBefore);
    expect(spy.counts.materials).toBe(matBefore);
    venue.dispose();
  });

  it('snaps the proving-ground tile to the 20 m cell and drives instances from the frame', () => {
    const venue = createVenue({ textures: {}, initialVenue: 'provingGround' });
    venue.applyView(view());
    const { core, ext } = makeFrames({ bodyX: 47, bodyZ: -21 });
    venue.applyFrame(core, ext, SPEC);
    const tile = venue.root.getObjectByName('venue-pg-tile');
    expect(tile.position.x).toBe(40);
    expect(tile.position.z).toBe(-40);
    const loads = venue.root.getObjectByName('venue-loads') as THREE.InstancedMesh;
    const m = loads.instanceMatrix.array as Float32Array;
    expect(m[5]).toBeGreaterThan(0.02);
    expect(m[4 * 16 + 13]).toBeGreaterThan(m[13]!);
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;
    const ta = tires.instanceMatrix.array as Float32Array;
    expect(Math.hypot(ta[4]!, ta[5]!, ta[6]!)).toBeGreaterThan(0.03);
    venue.dispose();
  });

  it('drives shaker pad uniform positions/visibility strictly on rig when |road_u| > 0.01 mm (R3-F29)', () => {
    const venue = createVenue({ textures: {}, initialVenue: 'rig' });
    const lit = venue.root.getObjectByName('venue-lit') as THREE.Mesh;
    const pads = lit.userData.shakerPadUniforms as Array<{ value: THREE.Vector4 }>;
    expect(Array.isArray(pads)).toBe(true);
    expect(pads.length).toBe(4);

    // Quiet rig frame: all 4 shaker pads hidden (w === 0)
    const quiet = makeFrames({ roadU: 0 });
    venue.applyFrame(quiet.core, quiet.ext, SPEC);
    for (let i = 0; i < 4; i += 1) {
      expect(pads[i]!.value.w).toBe(0);
    }

    // Active asymmetric 7-post shaker frame on rig
    const active = makeFrames({ roadU: [25, -18, 0, 12] });
    venue.applyFrame(active.core, active.ext, SPEC);
    expect(pads[0]!.value.w).toBe(1);
    expect(pads[0]!.value.x).toBeCloseTo(1.3, 4);
    expect(pads[0]!.value.y).toBeCloseTo(0.008 + 0.025, 5);
    expect(pads[0]!.value.z).toBeCloseTo(-0.8, 4);

    expect(pads[1]!.value.w).toBe(1);
    expect(pads[1]!.value.y).toBeCloseTo(0.006, 5); // clamped floor when road_u < -2 mm

    expect(pads[2]!.value.w).toBe(0); // RL road_u === 0 stays hidden

    expect(pads[3]!.value.w).toBe(1);
    expect(pads[3]!.value.y).toBeCloseTo(0.008 + 0.012, 5);

    // Switching to provingGround hides all 4 shaker pads even with non-zero road_u
    venue.applyVenue('provingGround');
    venue.applyFrame(active.core, active.ext, SPEC);
    for (let i = 0; i < 4; i += 1) {
      expect(pads[i]!.value.w).toBe(0);
    }

    venue.dispose();
  });

  it('uses 1x road_u (never 2x contact_road.y + road_u) for shaker pads, loads & tire force bases across +25mm, -25mm, and 30mm lift (V-P1-1)', () => {
    const venue = createVenue({ textures: {}, initialVenue: 'rig' });
    venue.applyView(view());
    const lit = venue.root.getObjectByName('venue-lit') as THREE.Mesh;
    const pads = lit.userData.shakerPadUniforms as Array<{ value: THREE.Vector4 }>;
    const loads = venue.root.getObjectByName('venue-loads') as THREE.InstancedMesh;
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;

    // Corner 0: +25 mm grounded (contact_road.y = +0.025, road_u_mm = +25)
    // Corner 1: -25 mm grounded (contact_road.y = -0.025, road_u_mm = -25)
    // Corner 2: +25 mm pad with 30 mm real wheel lift (contact_road.y = +0.055, road_u_mm = +25)
    // Corner 3: 0 mm flat grounded (contact_road.y = 0, road_u_mm = 0)
    const { core, ext } = makeFrames({
      roadU: [25, -25, 25, 0],
      liftM: [0, 0, 0.03, 0],
    });
    venue.applyFrame(core, ext, SPEC);

    // Shaker pads sit at 1x road_u (+0.008 nominal clearance, clamped at 0.006), never 2x and never lifted with tire
    expect(pads[0]!.value.y).toBeCloseTo(0.008 + 0.025, 5);
    expect(pads[1]!.value.y).toBeCloseTo(0.006, 5);
    expect(pads[2]!.value.y).toBeCloseTo(0.008 + 0.025, 5);
    expect(pads[3]!.value.w).toBe(0);

    // Loads overlay arrow base (0.035 + roadY) and contact ring (0.018 + roadY) use 1x road_u
    const lm = loads.instanceMatrix.array as Float32Array;
    expect(lm[0 * 16 + 13]).toBeCloseTo(0.035 + 0.025, 5);
    expect(lm[(8 + 0) * 16 + 13]).toBeCloseTo(0.018 + 0.025, 5);
    expect(lm[1 * 16 + 13]).toBeCloseTo(0.035 - 0.025, 5);
    expect(lm[(8 + 1) * 16 + 13]).toBeCloseTo(0.018 - 0.025, 5);
    expect(lm[2 * 16 + 13]).toBeCloseTo(0.035 + 0.025, 5);
    expect(lm[(8 + 2) * 16 + 13]).toBeCloseTo(0.018 + 0.025, 5);

    // Tire forces overlay base (0.032 + roadY) uses 1x road_u
    const tm = tires.instanceMatrix.array as Float32Array;
    expect(tm[0 * 16 + 13]).toBeCloseTo(0.032 + 0.025, 5);
    expect(tm[1 * 16 + 13]).toBeCloseTo(0.032 - 0.025, 5);
    expect(tm[2 * 16 + 13]).toBeCloseTo(0.032 + 0.025, 5);
    expect(tm[3 * 16 + 13]).toBeCloseTo(0.032, 5);

    venue.dispose();
  });

  it('rotates FL/FR tire force arrows by per-wheel wheel_quat steer (+-15 deg) while rear wheels keep chassis heading (V-P1-3)', () => {
    const venue = createVenue({ textures: {}, initialVenue: 'provingGround' });
    venue.applyView(view());
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;
    const up = new THREE.Vector3(0, 1, 0);
    const rollAxis = new THREE.Vector3(1, 0, 0);
    const spinAxis = new THREE.Vector3(0, 0, 1);

    const makeWheelQuatWxyz = (yawRad: number, camberRad: number, spinRad: number): [number, number, number, number] => {
      const q = new THREE.Quaternion().setFromAxisAngle(up, yawRad);
      q.multiply(new THREE.Quaternion().setFromAxisAngle(rollAxis, camberRad));
      q.multiply(new THREE.Quaternion().setFromAxisAngle(spinAxis, spinRad));
      return [q.w, q.x, q.y, q.z];
    };

    const deg = Math.PI / 180;
    const bodyYaw = 20 * deg;
    const bodyQuatWxyz = makeWheelQuatWxyz(bodyYaw, 0, 0);

    for (const steerDeg of [15, -15]) {
      const steerRad = steerDeg * deg;
      // Include non-zero camber (-3 deg) and arbitrary wheel spin (1.7 rad) to verify spin-invariance
      const qFL = makeWheelQuatWxyz(bodyYaw + steerRad, -3 * deg, 1.7);
      const qFR = makeWheelQuatWxyz(bodyYaw + steerRad, 3 * deg, -2.3);
      const qRL = makeWheelQuatWxyz(bodyYaw, -2 * deg, 0.9);
      const qRR = makeWheelQuatWxyz(bodyYaw, 2 * deg, 4.1);

      // Pure longitudinal force (fx = 1000, fy = 0): arrow must align with wheel forward (cos(yaw), -sin(yaw))
      const fxOnly = makeFrames({
        bodyQuat: bodyQuatWxyz,
        wheelQuats: [qFL, qFR, qRL, qRR],
        tireFx: 1000,
        tireFy: 0,
      });
      venue.applyFrame(fxOnly.core, fxOnly.ext, SPEC);
      const tm = tires.instanceMatrix.array as Float32Array;
      const expectedYaws = [bodyYaw + steerRad, bodyYaw + steerRad, bodyYaw, bodyYaw];
      for (let i = 0; i < 4; i += 1) {
        const dirX = tm[i * 16 + 4]!;
        const dirZ = tm[i * 16 + 6]!;
        const len = Math.hypot(dirX, dirZ);
        expect(len).toBeGreaterThan(0.03);
        const actualYaw = Math.atan2(-dirZ / len, dirX / len);
        expect(actualYaw).toBeCloseTo(expectedYaws[i]!, 5);
      }

      // Combined force (fx = 800, fy = -600): rotated by wheel basis vs body basis
      const combined = makeFrames({
        bodyQuat: bodyQuatWxyz,
        wheelQuats: [qFL, qFR, qRL, qRR],
        tireFx: 800,
        tireFy: -600,
      });
      venue.applyFrame(combined.core, combined.ext, SPEC);
      const localAngle = Math.atan2(600, 800); // atan2(-fy, fx) since right=+Z maps to -yaw
      for (let i = 0; i < 4; i += 1) {
        const dirX = tm[i * 16 + 4]!;
        const dirZ = tm[i * 16 + 6]!;
        const len = Math.hypot(dirX, dirZ);
        const actualYaw = Math.atan2(-dirZ / len, dirX / len);
        expect(actualYaw).toBeCloseTo(expectedYaws[i]! + localAngle, 5);
      }
    }

    // Degenerate zero wheel_quat must fall back cleanly to chassis body_quat yaw
    const fallback = makeFrames({
      bodyQuat: bodyQuatWxyz,
      wheelQuats: [
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
        [0, 0, 0, 0],
      ],
      tireFx: 1000,
      tireFy: 0,
    });
    venue.applyFrame(fallback.core, fallback.ext, SPEC);
    const tmFallback = tires.instanceMatrix.array as Float32Array;
    for (let i = 0; i < 4; i += 1) {
      const dirX = tmFallback[i * 16 + 4]!;
      const dirZ = tmFallback[i * 16 + 6]!;
      const len = Math.hypot(dirX, dirZ);
      expect(Math.atan2(-dirZ / len, dirX / len)).toBeCloseTo(bodyYaw, 5);
    }

    venue.dispose();
  });

  it('bakes the §12.1 UV flip v\' = 1 - v (with repeat) into ground geometry', () => {
    const venue = createVenue({ textures: {} });
    const tile = venue.root.getObjectByName('venue-pg-tile') as THREE.Mesh;
    const uv = tile.geometry.getAttribute('uv');
    const ref = new THREE.PlaneGeometry(240, 240).getAttribute('uv');
    expect(uv.count).toBe(ref.count);
    for (let i = 0; i < uv.count; i += 1) {
      expect(uv.getX(i)).toBeCloseTo(ref.getX(i) * 12, 6);
      expect(uv.getY(i)).toBeCloseTo((1 - ref.getY(i)) * 12, 6);
    }
    const lit = venue.root.getObjectByName('venue-lit') as THREE.Mesh;
    const luv = lit.geometry.getAttribute('uv');
    let maxU = 0;
    for (let i = 0; i < luv.count; i += 1) maxU = Math.max(maxU, luv.getX(i));
    expect(maxU).toBeCloseTo(1.35, 5);
    venue.dispose();
  });

  it('dispose is idempotent and disposes every geometry and material it created', () => {
    const spy = makeLifecycleSpy();
    const venue = createVenue({ textures: {}, lifecycle: spy.lifecycle });
    const geos: THREE.BufferGeometry[] = [];
    const mats: THREE.Material[] = [];
    venue.root.traverse((o: any) => {
      if (o.isMesh) {
        geos.push(o.geometry);
        mats.push(o.material);
      }
    });
    let gd = 0;
    let md = 0;
    for (const g of geos) {
      const orig = g.dispose.bind(g);
      g.dispose = () => {
        gd += 1;
        orig();
      };
    }
    for (const m of mats) {
      const orig = m.dispose.bind(m);
      m.dispose = () => {
        md += 1;
        orig();
      };
    }
    expect(geos.length).toBe(8);
    venue.dispose();
    expect(gd).toBe(geos.length);
    expect(md).toBe(mats.length);
    expect(spy.tracked.size).toBe(0);
    venue.dispose();
    expect(gd).toBe(geos.length);
    expect(md).toBe(mats.length);
    expect(() =>
      venue.applyFrame(
        new Float64Array(CORE_FRAME_WORD_COUNT),
        new Float64Array(FRAME_EXTENSION_WORD_COUNT),
        SPEC,
      ),
    ).not.toThrow();
  });

  it('wires scene.backgroundNode, toggles FogExp2 only in provingGround, and keeps scene.environment === null (R3-F14, R3-F15)', async () => {
    const fakeEnvTex = new THREE.DataTexture(
      new Uint16Array(4),
      1,
      1,
      THREE.RGBAFormat,
      THREE.HalfFloatType,
    );
    fakeEnvTex.userData = {
      forbidPMREMNode: true,
      orientation: 'world-y-up',
      cubeUvTexelWidth: 1 / 768,
      cubeUvTexelHeight: 1 / 1024,
      cubeUvMaxMip: 8,
    };
    const mockAssets: LoadedR2Assets = {
      manifest: {
        version: 1,
        artifacts: [],
        nodes: [],
        atlasRegions: {},
        environment: { background: [12 / 255, 19 / 255, 29 / 255] },
      } as any,
      manifestByNodeName: new Map(),
      manifestByArtifactName: new Map(),
      atlasRegions: new Map(),
      carGltf: {
        scene: new THREE.Group(),
        scenes: [],
        animations: [],
        asset: {},
      },
      textures: {} as any,
      studioEnv: {
        header: {},
        width: 768,
        height: 1024,
        cubeUvMaxMip: 8,
        cubeUvTexelWidth: 1 / 768,
        cubeUvTexelHeight: 1 / 1024,
        cubeUvHalfFloatData: new Uint16Array(4),
        sh9Coefficients: new Float32Array(27),
        sh9Vectors: Array.from({ length: 9 }, () => [0, 0, 0] as [number, number, number]),
        texture: fakeEnvTex,
      },
      dispose() {
        fakeEnvTex.dispose();
      },
    };
    const fakeRenderer = {
      domElement: { parentNode: null },
      shadowMap: { enabled: false },
      info: { autoReset: true, render: { drawCalls: 0, triangles: 0 }, reset() {} },
      async init() {},
      setPixelRatio() {},
      setSize() {},
      render() {},
      dispose() {},
    };

    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      assets: mockAssets,
      autoAssemble: false,
      renderBackend: 'webgl2',
      rendererFactory: { create: () => fakeRenderer },
      initialConfig: {
        ...DEFAULT_RIG_CONFIG,
        condition: { ...DEFAULT_RIG_CONFIG.condition, venue: 'rig' },
      },
    });

    // Rig mode: native backgroundNode attached, scene.environment strictly null, no fog
    expect(engine.scene.environment).toBeNull();
    expect(engine.scene.environmentNode).toBeTruthy();
    expect(engine.scene.backgroundNode).toBeTruthy();
    expect(engine.scene.fog).toBeNull();

    // Switch to provingGround: FogExp2 mounted with horizon-matched color & density
    engine.applyConfig({
      ...DEFAULT_RIG_CONFIG,
      condition: { ...DEFAULT_RIG_CONFIG.condition, venue: 'provingGround' },
    });
    expect(engine.scene.fog).toBeTruthy();
    expect((engine.scene.fog as THREE.FogExp2).isFogExp2).toBe(true);
    expect((engine.scene.fog as THREE.FogExp2).color.getHex()).toBe(PROVING_GROUND_FOG_COLOR_HEX);
    expect((engine.scene.fog as THREE.FogExp2).density).toBeCloseTo(PROVING_GROUND_FOG_DENSITY, 6);

    // Switch back to rig: fog cleared
    engine.applyConfig({
      ...DEFAULT_RIG_CONFIG,
      condition: { ...DEFAULT_RIG_CONFIG.condition, venue: 'rig' },
    });
    expect(engine.scene.fog).toBeNull();

    engine.dispose();
    expect(engine.scene.backgroundNode).toBeNull();
    expect(engine.scene.fog).toBeNull();
    mockAssets.dispose();
  });
});
