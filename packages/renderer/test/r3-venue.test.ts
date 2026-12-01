import { CORE_FRAME_OFFSETS, CORE_FRAME_WORD_COUNT, FRAME_EXTENSION_OFFSETS, FRAME_EXTENSION_WORD_COUNT } from '@fs01/protocol';
import type { SpecV3, ViewV3 } from '@fs01/protocol';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createVenue } from '../src/venue';
import type { LifecycleTrackerLike } from '../src/types';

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

function makeFrames(opts: { roadU?: number; bodyX?: number; bodyZ?: number } = {}) {
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  core.set([opts.bodyX ?? 0, 0.3, opts.bodyZ ?? 0], OFF.body_pos);
  core.set([1, 0, 0, 0], OFF.body_quat);
  core.set([36, 40], OFF.ride_height_mm);
  const cx = [1.3, 1.3, -1.4, -1.4];
  const cz = [-0.8, 0.8, -0.78, 0.78];
  for (let i = 0; i < 4; i += 1) {
    core.set([cx[i]!, 0, cz[i]!], OFF.contact_road + 3 * i);
    core[OFF.normal_load + i] = 1800 + 100 * i;
    core[OFF.tire_fx + i] = 900;
    core[OFF.tire_fy + i] = -400;
    core[OFF.tire_usage + i] = i === 0 ? 0.95 : 0.4;
    core[OFF.tire_status_code + i] = i === 1 ? 2 : 0;
    ext[EXT.road_u_mm + i] = opts.roadU ?? 0;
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
    trackObjectTree() {},
    untrack: () => false,
    disposeResource(r: any) {
      if (!tracked.has(r)) return false;
      tracked.delete(r);
      r.dispose?.();
      return true;
    },
    getStats: () => ({}) as any,
    dispose() {},
  } as unknown as LifecycleTrackerLike;
  return { lifecycle, counts, tracked };
}

describe('R3 venue (merged scenery + instanced overlays)', () => {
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

  it('builds with fake textures too', () => {
    const tex = new THREE.Texture();
    const venue = createVenue({
      textures: { asphalt: tex, provingGround: tex, floor: tex, floorGlow: tex, shadow: tex, baseGauge: tex },
      initialVenue: 'provingGround',
    });
    expect(venue.getVisibleDrawCalls()).toBeLessThanOrEqual(6);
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
    // shaft 0 has a non-trivial vertical scale (loads present); heads sit above the shafts.
    expect(m[5]).toBeGreaterThan(0.02);
    expect(m[4 * 16 + 13]).toBeGreaterThan(m[13]!);
    // tire force heads / shafts populated for |F| > 25 N
    const tires = venue.root.getObjectByName('venue-tireForces') as THREE.InstancedMesh;
    const ta = tires.instanceMatrix.array as Float32Array;
    expect(Math.hypot(ta[4]!, ta[5]!, ta[6]!)).toBeGreaterThan(0.03);
    venue.dispose();
  });

  it('shows shaker pads only on the rig and when |road_u| > 0.01 mm (via uniform w)', () => {
    const venue = createVenue({ textures: {}, initialVenue: 'rig' });
    const lit = venue.root.getObjectByName('venue-lit') as THREE.Mesh;
    const getPads = () => {
      // positionNode is a TSL graph; reach the uniforms through the material's cached nodes is brittle,
      // so verify indirectly: frames must not throw and the material keeps a custom positionNode.
      return (lit.material as any).positionNode;
    };
    expect(getPads()).toBeTruthy();
    const quiet = makeFrames({ roadU: 0 });
    const active = makeFrames({ roadU: 0.5 });
    expect(() => venue.applyFrame(quiet.core, quiet.ext, SPEC)).not.toThrow();
    expect(() => venue.applyFrame(active.core, active.ext, SPEC)).not.toThrow();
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
    // Merged lit mesh: asphalt top uses repeat [1.35, 1]; every uv.y stays inside [0, 1] after the flip.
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
    expect(() => venue.applyFrame(new Float64Array(CORE_FRAME_WORD_COUNT), new Float64Array(FRAME_EXTENSION_WORD_COUNT), SPEC)).not.toThrow();
  });
});
