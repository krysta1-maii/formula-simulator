import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
} from '@fs01/protocol';
import type { CompiledChassisDimsV1 } from '@fs01/protocol';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { TRANSPARENT_MRT_NORMAL_NODE } from '../src/postprocessing';
import { createRendererEngine } from '../src/engine';
import { createDefaultTrackGeometrySnapshot } from '../src/suspension';
import {
  RIG_GRID_EXTENT_M,
  RIG_GRID_MAJOR_STEP_M,
  RIG_GRID_MINOR_STEP_M,
  RIG_SHAKER_DISC_RADIUS_M,
  RIG_SHAKER_MAX_ROAD_Y,
  RIG_SHAKER_MIN_ROAD_Y,
  RIG_SHAKER_PAD_NOMINAL_Y,
  VENUE_RIG_ENV_MAP_INTENSITY,
  createVenue,
  type VenueOverlayView,
} from '../src/venue';
import type { LifecycleTrackerLike, LoadedR2Assets } from '../src/types';

const OFF = CORE_FRAME_OFFSETS as unknown as Record<string, number> & Record<string, any>;
const EXT = FRAME_EXTENSION_OFFSETS as unknown as Record<string, number> & Record<string, any>;

const DIMS: CompiledChassisDimsV1 = {
  wheelbase: 2.7,
  trackFront: 1.6,
  trackRear: 1.55,
  frontAxleX: 1.35,
  rearAxleX: -1.35,
  wheelRadius: 0.33,
  tireWidthF: 0.28,
  tireWidthR: 0.375,
};

function view(over: Partial<VenueOverlayView> = {}): VenueOverlayView {
  return {
    showLoads: true,
    showTireForces: true,
    showAeroCoP: true,
    showCG: true,
    ...over,
  };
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
  const counts = { geometries: 0, materials: 0 };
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

describe('v0.11.0 M2 venue (coordinate-grid translucent datum, shaker target discs & overlays)', () => {
  it('builds with empty textures and respects the <=6 draw-call budget on the coordinate-grid test rig', () => {
    const venue = createVenue({ textures: {} });
    venue.applyView(view());
    const { core, ext } = makeFrames({ roadU: 0.5 });
    venue.applyFrame(core, ext, DIMS);
    expect(venue.getVisibleDrawCalls()).toBe(6);
    const est = venue.getDrawCallEstimate();
    expect(est.rig).toBe(6);
    expect(est.overlaysMax).toBe(4);
    expect(Object.keys(est.breakdown)).toEqual([
      'venue-grid-datum',
      'venue-shaker-discs',
      'venue-loads',
      'venue-tireForces',
      'venue-cg',
      'venue-aeroCoP',
    ]);
    venue.dispose();
  });

  it('builds a FrontSide translucent metric grid datum with upper-hemisphere gating and removes all opaque concrete slabs/plinths/wells', () => {
    const venue = createVenue({ textures: {} });

    expect(venue.root.getObjectByName('venue-lit')).toBeUndefined();
    expect(venue.root.getObjectByName('venue-decals-rig')).toBeUndefined();
    expect(venue.root.getObjectByName('venue-pg')).toBeUndefined();
    expect(venue.root.getObjectByName('venue-pg-tile')).toBeUndefined();
    expect(venue.root.getObjectByName('venue-decals-pg')).toBeUndefined();

    const gridMesh = venue.root.getObjectByName('venue-grid-datum') as THREE.Mesh;
    expect(gridMesh).toBeTruthy();
    expect(gridMesh.receiveShadow).toBe(true);
    expect(gridMesh.castShadow).toBe(false);
    expect(gridMesh.position.y).toBe(0);
    expect(gridMesh.userData.gridConfig).toMatchObject({
      extentM: RIG_GRID_EXTENT_M,
      minorStepM: RIG_GRID_MINOR_STEP_M,
      majorStepM: RIG_GRID_MAJOR_STEP_M,
    });

    const gridMat = gridMesh.material as any;
    expect(gridMat.side).toBe(THREE.FrontSide);
    expect(gridMat.transparent).toBe(true);
    expect(gridMat.depthWrite).toBe(false);
    expect(gridMat.envMapIntensity).toBeCloseTo(VENUE_RIG_ENV_MAP_INTENSITY, 5);
    expect(gridMat.envMapIntensity).toBeGreaterThanOrEqual(0.025);
    expect(gridMat.envMapIntensity).toBeLessThanOrEqual(0.04);
    expect(gridMat.colorNode).toBeTruthy();
    expect(gridMat.opacityNode).toBeTruthy();
    expect(gridMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
    expect(gridMat.userData?.fs01IsolateMrtNormal).toBe(true);

    const shakerDiscs = venue.root.getObjectByName('venue-shaker-discs') as THREE.InstancedMesh;
    expect(shakerDiscs).toBeTruthy();
    expect(shakerDiscs.isInstancedMesh).toBe(true);
    expect(shakerDiscs.count).toBe(4);
    expect(shakerDiscs.castShadow).toBe(false);
    const shakerMat = shakerDiscs.material as any;
    expect(shakerMat.side).toBe(THREE.DoubleSide);
    expect(shakerMat.transparent).toBe(true);
    expect(shakerMat.depthWrite).toBe(false);
    expect(shakerMat.mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
    expect(shakerMat.userData?.fs01IsolateMrtNormal).toBe(true);

    for (const name of ['venue-loads', 'venue-tireForces', 'venue-cg', 'venue-aeroCoP']) {
      const obj = venue.root.getObjectByName(name) as THREE.Mesh;
      expect(obj).toBeTruthy();
      expect((obj.material as any).side).toBe(THREE.DoubleSide);
      expect((obj.material as any).mrtNode).toBe(TRANSPARENT_MRT_NORMAL_NODE);
      expect((obj.material as any).userData?.fs01IsolateMrtNormal).toBe(true);
    }

    const here = dirname(fileURLToPath(import.meta.url));
    const venueSrc = readFileSync(resolve(here, '../src/venue.ts'), 'utf8');
    expect(venueSrc).not.toContain('TEX_SHADOW');
    expect(venueSrc).not.toContain('uBlobOpacity');
    expect(venueSrc).not.toContain('cameraPosition.y');
    expect(venueSrc).toContain('dot(cameraPosition.sub(positionWorld), normalize(normalWorld))');

    expect(venue.getVisibleDrawCalls()).toBeLessThanOrEqual(6);
    venue.dispose();
  });

  it('toggles overlays via mesh visibility while keeping coordinate grid datum and shaker target discs active', () => {
    const venue = createVenue({ textures: {} });
    venue.applyView(view());
    expect(venue.getVisibleDrawCalls()).toBe(6);
    venue.applyView(view({ showLoads: false }));
    expect(venue.getVisibleDrawCalls()).toBe(5);
    venue.applyView(view({ showLoads: false, showTireForces: false, showAeroCoP: false, showCG: false }));
    expect(venue.getVisibleDrawCalls()).toBe(2);
    expect(venue.root.getObjectByName('venue-rig').visible).toBe(true);
    expect(venue.root.getObjectByName('venue-grid-datum').visible).toBe(true);
    expect(venue.root.getObjectByName('venue-shaker-discs').visible).toBe(true);
    venue.dispose();
  });

  it('applyFrame is allocation-free (no new geometries/materials) and tolerant of zero frames', () => {
    const spy = makeLifecycleSpy();
    const venue = createVenue({ textures: {}, lifecycle: spy.lifecycle });
    venue.applyView(view());
    const geoBefore = spy.counts.geometries;
    const matBefore = spy.counts.materials;
    const zero = { core: new Float64Array(CORE_FRAME_WORD_COUNT), ext: new Float64Array(FRAME_EXTENSION_WORD_COUNT) };
    expect(() => venue.applyFrame(zero.core, zero.ext, DIMS)).not.toThrow();
    const real = makeFrames({ roadU: 1.2, bodyX: 43, bodyZ: -17 });
    for (let k = 0; k < 100; k += 1) {
      venue.applyFrame(k % 5 === 0 ? zero.core : real.core, k % 5 === 0 ? zero.ext : real.ext, DIMS);
    }
    expect(spy.counts.geometries).toBe(geoBefore);
    expect(spy.counts.materials).toBe(matBefore);
    venue.dispose();
  });

  it('drives load and tire force overlay instances from the frame', () => {
    const venue = createVenue({ textures: {} });
    venue.applyView(view());
    const { core, ext } = makeFrames({ bodyX: 0, bodyZ: 0 });
    venue.applyFrame(core, ext, DIMS);
    const loads = venue.root.getObjectByName('venue-loads') as THREE.InstancedMesh;
    const m = loads.instanceMatrix.array as Float32Array;
    expect(m[5]).toBeGreaterThan(0.02);
    expect(m[4 * 16 + 13]).toBeGreaterThan(m[13]!);
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;
    const ta = tires.instanceMatrix.array as Float32Array;
    expect(Math.hypot(ta[4]!, ta[5]!, ta[6]!)).toBeGreaterThan(0.03);
    venue.dispose();
  });

  it('tracks seven-post road_u elevation with 4 calibrated shaker target discs using 1x road_u (zero 2x double-counting)', () => {
    const venue = createVenue({ textures: {} });
    venue.applyView(view());
    const shakerDiscs = venue.root.getObjectByName('venue-shaker-discs') as THREE.InstancedMesh;
    const pads = shakerDiscs.userData.shakerPadUniforms as Array<{ value: THREE.Vector4 }>;
    const discCfg = shakerDiscs.userData.shakerDiscConfig as {
      nominalY: number;
      radiusM: number;
      minRoadY: number;
      maxRoadY: number;
    };
    expect(Array.isArray(pads)).toBe(true);
    expect(pads.length).toBe(4);
    expect(discCfg).toMatchObject({
      nominalY: RIG_SHAKER_PAD_NOMINAL_Y,
      radiusM: RIG_SHAKER_DISC_RADIUS_M,
      minRoadY: RIG_SHAKER_MIN_ROAD_Y,
      maxRoadY: RIG_SHAKER_MAX_ROAD_Y,
      translucentWireframe: true,
    });

    const quiet = makeFrames({ roadU: 0 });
    venue.applyFrame(quiet.core, quiet.ext, DIMS);
    for (let i = 0; i < 4; i += 1) {
      expect(pads[i]!.value.w).toBe(0);
      expect(pads[i]!.value.y).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y, 5);
    }

    const active = makeFrames({
      roadU: [25, -25, 25, 0],
      liftM: [0, 0, 0.03, 0],
    });
    venue.applyFrame(active.core, active.ext, DIMS);

    expect(pads[0]!.value.w).toBe(1);
    expect(pads[0]!.value.x).toBeCloseTo(1.3, 4);
    expect(pads[0]!.value.y).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y + 0.025, 5);
    expect(pads[0]!.value.z).toBeCloseTo(-0.8, 4);

    expect(pads[1]!.value.w).toBe(1);
    expect(pads[1]!.value.y).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y - 0.025, 5);

    expect(pads[2]!.value.w).toBe(1);
    expect(pads[2]!.value.y).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y + 0.025, 5);
    expect(pads[3]!.value.w).toBe(0);

    const dm = shakerDiscs.instanceMatrix.array as Float32Array;
    expect(dm[0 * 16 + 13]).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y + 0.025, 5);
    expect(dm[1 * 16 + 13]).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y - 0.025, 5);
    expect(dm[2 * 16 + 13]).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y + 0.025, 5);
    expect(dm[3 * 16 + 13]).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y, 5);

    const loads = venue.root.getObjectByName('venue-loads') as THREE.InstancedMesh;
    const lm = loads.instanceMatrix.array as Float32Array;
    expect(lm[0 * 16 + 13]).toBeCloseTo(0.014 + 0.025, 5);
    expect(lm[(8 + 0) * 16 + 13]).toBeCloseTo(0.005 + 0.025, 5);
    expect(lm[1 * 16 + 13]).toBeCloseTo(0.014 - 0.025, 5);
    expect(lm[(8 + 1) * 16 + 13]).toBeCloseTo(0.005 - 0.025, 5);
    expect(lm[2 * 16 + 13]).toBeCloseTo(0.014 + 0.025, 5);
    expect(lm[(8 + 2) * 16 + 13]).toBeCloseTo(0.005 + 0.025, 5);

    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;
    const tm = tires.instanceMatrix.array as Float32Array;
    expect(tm[0 * 16 + 13]).toBeCloseTo(0.016 + 0.025, 5);
    expect(tm[1 * 16 + 13]).toBeCloseTo(0.016 - 0.025, 5);
    expect(tm[2 * 16 + 13]).toBeCloseTo(0.016 + 0.025, 5);
    expect(tm[3 * 16 + 13]).toBeCloseTo(0.016, 5);

    venue.dispose();
  });

  it('maps signed shaker disc travel monotonically across [-35 mm, +50 mm] with clean separation from overlays', () => {
    const venue = createVenue({ textures: {} });
    venue.applyView(view());
    const shakerDiscs = venue.root.getObjectByName('venue-shaker-discs') as THREE.InstancedMesh;
    const pads = shakerDiscs.userData.shakerPadUniforms as Array<{ value: THREE.Vector4 }>;
    const loads = venue.root.getObjectByName('venue-loads') as THREE.InstancedMesh;
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;

    const sweepMm = [-35, -25, -15, -5, 5, 15, 25, 50];
    let prevPadY = -Infinity;
    let prevRingY = -Infinity;
    let prevLoadY = -Infinity;
    let prevTireY = -Infinity;
    for (const mm of sweepMm) {
      const roadY = mm * 0.001;
      const { core, ext } = makeFrames({ roadU: [mm, mm, mm, mm] });
      venue.applyFrame(core, ext, DIMS);

      const padY = pads[0]!.value.y;
      const lm = loads.instanceMatrix.array as Float32Array;
      const loadY = lm[0 * 16 + 13]!;
      const ringY = lm[8 * 16 + 13]!;
      const tm = tires.instanceMatrix.array as Float32Array;
      const tireY = tm[0 * 16 + 13]!;

      expect(pads[0]!.value.w).toBe(1);
      expect(padY).toBeCloseTo(RIG_SHAKER_PAD_NOMINAL_Y + roadY, 5);
      expect(ringY).toBeCloseTo(0.005 + roadY, 5);
      expect(loadY).toBeCloseTo(0.014 + roadY, 5);
      expect(tireY).toBeCloseTo(0.016 + roadY, 5);
      expect(ringY).toBeGreaterThan(padY);
      expect(loadY).toBeGreaterThan(ringY);

      expect(padY).toBeGreaterThan(prevPadY);
      expect(ringY).toBeGreaterThan(prevRingY);
      expect(loadY).toBeGreaterThan(prevLoadY);
      expect(tireY).toBeGreaterThan(prevTireY);
      prevPadY = padY;
      prevRingY = ringY;
      prevLoadY = loadY;
      prevTireY = tireY;
    }

    const { core, ext } = makeFrames({ roadU: [-25, -15, -5, 15] });
    venue.applyFrame(core, ext, DIMS);
    const lm = loads.instanceMatrix.array as Float32Array;
    expect(pads[0]!.value.y).toBeLessThan(pads[1]!.value.y);
    expect(pads[1]!.value.y).toBeLessThan(pads[2]!.value.y);
    expect(pads[2]!.value.y).toBeLessThan(pads[3]!.value.y);
    expect(lm[8 * 16 + 13]!).toBeLessThan(lm[9 * 16 + 13]!);
    expect(lm[9 * 16 + 13]!).toBeLessThan(lm[10 * 16 + 13]!);
    expect(lm[0 * 16 + 13]!).toBeLessThan(lm[1 * 16 + 13]!);
    expect(lm[1 * 16 + 13]!).toBeLessThan(lm[2 * 16 + 13]!);

    venue.dispose();
  });

  it('rotates FL/FR tire force arrows by per-wheel wheel_quat steer (+-15 deg) while rear wheels keep chassis heading', () => {
    const venue = createVenue({ textures: {} });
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
      const qFL = makeWheelQuatWxyz(bodyYaw + steerRad, -3 * deg, 1.7);
      const qFR = makeWheelQuatWxyz(bodyYaw + steerRad, 3 * deg, -2.3);
      const qRL = makeWheelQuatWxyz(bodyYaw, -2 * deg, 0.9);
      const qRR = makeWheelQuatWxyz(bodyYaw, 2 * deg, 4.1);

      const fxOnly = makeFrames({
        bodyQuat: bodyQuatWxyz,
        wheelQuats: [qFL, qFR, qRL, qRR],
        tireFx: 1000,
        tireFy: 0,
      });
      venue.applyFrame(fxOnly.core, fxOnly.ext, DIMS);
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

      const combined = makeFrames({
        bodyQuat: bodyQuatWxyz,
        wheelQuats: [qFL, qFR, qRL, qRR],
        tireFx: 800,
        tireFy: -600,
      });
      venue.applyFrame(combined.core, combined.ext, DIMS);
      const localAngle = Math.atan2(600, 800);
      for (let i = 0; i < 4; i += 1) {
        const dirX = tm[i * 16 + 4]!;
        const dirZ = tm[i * 16 + 6]!;
        const len = Math.hypot(dirX, dirZ);
        const actualYaw = Math.atan2(-dirZ / len, dirX / len);
        expect(actualYaw).toBeCloseTo(expectedYaws[i]! + localAngle, 5);
      }
    }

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
    venue.applyFrame(fallback.core, fallback.ext, DIMS);
    const tmFallback = tires.instanceMatrix.array as Float32Array;
    for (let i = 0; i < 4; i += 1) {
      const dirX = tmFallback[i * 16 + 4]!;
      const dirZ = tmFallback[i * 16 + 6]!;
      const len = Math.hypot(dirX, dirZ);
      expect(Math.atan2(-dirZ / len, dirX / len)).toBeCloseTo(bodyYaw, 5);
    }

    venue.dispose();
  });

  it('dispose is idempotent and disposes every geometry, material, and InstancedMesh it created', () => {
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
    expect(geos.length).toBe(6);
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
        DIMS,
      ),
    ).not.toThrow();
  });

  it('wires scene.backgroundNode, keeps FogExp2 permanently removed, and keeps scene.environment === null', async () => {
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

    const geom = createDefaultTrackGeometrySnapshot();
    const engine = await createRendererEngine({
      container: { clientWidth: 1280, clientHeight: 720, appendChild() {}, removeChild() {} } as any,
      assets: mockAssets,
      autoAssemble: false,
      renderBackend: 'webgl2',
      rendererFactory: { create: () => fakeRenderer },
      initialTrackGeometry: geom,
    });

    expect(engine.scene.environment).toBeNull();
    expect(engine.scene.environmentNode).toBeTruthy();
    expect(engine.scene.backgroundNode).toBeTruthy();
    expect(engine.scene.fog).toBeNull();

    engine.setTrackGeometry({ ...geom, slopeDeg: 4, bankDeg: -3 });
    expect(engine.scene.fog).toBeNull();

    engine.dispose();
    expect(engine.scene.backgroundNode).toBeNull();
    expect(engine.scene.fog).toBeNull();
    mockAssets.dispose();
  });
});
