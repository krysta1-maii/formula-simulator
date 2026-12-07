/**
 * R3 venue scenery + overlays (port of src/js/10-scene.js buildFloor / buildTiltRig /
 * buildProvingGround / buildRoadPad / buildOverlay / syncVenueScene / updateOverlays).
 *
 * HARD draw-call discipline (<= 6 visible draws per venue, every overlay toggle on):
 *
 *   rig            : venue-lit (merged opaque pedestal + pad + 4 shaker pads) + venue-decals-rig
 *                    + loads + tireForces + cg + aeroCoP                                  = 6
 *   provingGround  : venue-pg-tile + venue-decals-pg + loads + tireForces + cg + aeroCoP = 6
 *
 * Tricks used to get there:
 *  - static geometry is merged per material class with per-vertex attributes
 *    (`color`, `aPbr`, `aMisc`, `aDecal`) instead of per-part materials;
 *  - every unlit transparent decal (floor, glows, gauge, rings, lines, brackets, lamps, contact
 *    blob) lives in ONE premultiplied-alpha material (additive == alpha 0) that selects between the
 *    floor / floorGlow / baseGauge / shadow textures per vertex;
 *  - the contact blob and the 4 shaker pads are moved by TSL uniforms (no per-frame geometry work);
 *  - overlays are InstancedMeshes whose union geometry is masked per instance by a `kind` attribute,
 *    positions/lengths come only from the instance matrix (written in place, zero allocation).
 *
 * Texture contract (§12.1): KTX2 textures are top-left origin (flipY=false), so every procedural UV
 * is baked as v' = repeat * (1 - v). Shared texture objects are never mutated.
 */
import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
import type { SpecV3, ViewV3 } from '@fs01/protocol';
import * as THREE from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  attribute,
  float,
  fract,
  length,
  mix,
  positionLocal,
  select,
  smoothstep,
  step,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { isolateTransparentMrtNormal } from './postprocessing';
import type { LifecycleTrackerLike, TextureName } from './types';

export interface VenueFrameInput {
  core: Float64Array;
  extension: Float64Array;
}

export type VenueOverlayView = Pick<
  ViewV3,
  'showLoads' | 'showTireForces' | 'showAeroCoP' | 'showCG'
>;

export interface VenueHandle {
  readonly root: any;
  applyView(view: VenueOverlayView): void;
  applyFrame(core: Float64Array, extension: Float64Array, spec: SpecV3): void;
  getDrawCallEstimate(): {
    rig: number;
    provingGround: number;
    overlaysMax: number;
    breakdown: Record<string, number>;
  };
  getVisibleDrawCalls(): number;
  dispose(): void;
}

export interface CreateVenueOptions {
  textures: Partial<Record<TextureName, any>>;
  lifecycle?: LifecycleTrackerLike;
  initialVenue?: 'rig' | 'provingGround';
}

/* ------------------------------------------------------------------ constants */

const PAD_MIN_ROAD_U_MM = 0.01;
/** Nominal top-surface Y (m) of a 7-post shaker pad at road_u = 0 mm. */
export const RIG_SHAKER_PAD_NOMINAL_Y = 0.008;
/** Minimum signed road elevation (m) supported monotonically inside the 4 recessed actuator wells. */
export const RIG_SHAKER_MIN_ROAD_Y = -0.045;
/** Maximum signed road elevation (m) supported monotonically by the 4 actuator pads. */
export const RIG_SHAKER_MAX_ROAD_Y = 0.080;
/** Floor elevation (m) of each recessed 7-post actuator well below the y = 0.004 m fixed deck. */
export const RIG_SHAKER_WELL_FLOOR_Y = -0.060;
/** Longitudinal half-opening (m) of each recessed actuator well (clears 0.56 m pad assembly). */
export const RIG_SHAKER_WELL_HALF_X = 0.31;
/** Lateral half-opening (m) of each recessed actuator well (clears 0.52 m pad assembly). */
export const RIG_SHAKER_WELL_HALF_Z = 0.29;
const LOAD_ARROW_REF_HEIGHT = 0.3;
const LOAD_ARROW_MAX_HEIGHT = 1.35;
const HALF_PI = Math.PI / 2;
const SQRT_HALF = Math.SQRT1_2;

// Texture selector ids stored in aDecal.z (rig decals).
const TEX_NONE = 0;
const TEX_FLOOR = 1;
const TEX_GLOW = 2;
const TEX_GAUGE = 3;

/** Ground IBL exposure calibrated to prevent asphalt washout on the rolling-drum / 7-post rig. */
export const VENUE_RIG_ENV_MAP_INTENSITY = 0.035;

function need(table: Readonly<Record<string, number>>, key: string): number {
  const v = table[key];
  if (v === undefined) throw new Error(`venue: missing frame offset ${key}`);
  return v;
}
const OFF = (k: string) => need(CORE_FRAME_OFFSETS as Readonly<Record<string, number>>, k);
const EXT = (k: string) => need(FRAME_EXTENSION_OFFSETS as Readonly<Record<string, number>>, k);
const O_BODY_POS = OFF('body_pos');
const O_BODY_QUAT = OFF('body_quat');
const O_WHEEL_QUAT = OFF('wheel_quat');
const O_CONTACT = OFF('contact_road');
const O_LOAD = OFF('normal_load');
const O_FX = OFF('tire_fx');
const O_FY = OFF('tire_fy');
const O_USAGE = OFF('tire_usage');
const O_STATUS = OFF('tire_status_code');
const O_DOWNFORCE = OFF('aero_downforce_n');
const E_CG = EXT('cg_world');
const E_PROJ = EXT('proj_world');
const E_ROAD_U = EXT('road_u_mm');
const E_COP = EXT('aero_cop_road');

/* ------------------------------------------------------------------ small math helpers (no allocation) */

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function writeTRS(
  a: ArrayLike<number> & { [i: number]: number },
  index: number,
  px: number,
  py: number,
  pz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  sx: number,
  sy: number,
  sz: number,
): void {
  const o = index * 16;
  const x2 = qx + qx;
  const y2 = qy + qy;
  const z2 = qz + qz;
  const xx = qx * x2;
  const xy = qx * y2;
  const xz = qx * z2;
  const yy = qy * y2;
  const yz = qy * z2;
  const zz = qz * z2;
  const wx = qw * x2;
  const wy = qw * y2;
  const wz = qw * z2;
  a[o] = (1 - (yy + zz)) * sx;
  a[o + 1] = (xy + wz) * sx;
  a[o + 2] = (xz - wy) * sx;
  a[o + 3] = 0;
  a[o + 4] = (xy - wz) * sy;
  a[o + 5] = (1 - (xx + zz)) * sy;
  a[o + 6] = (yz + wx) * sy;
  a[o + 7] = 0;
  a[o + 8] = (xz + wy) * sz;
  a[o + 9] = (yz - wx) * sz;
  a[o + 10] = (1 - (xx + yy)) * sz;
  a[o + 11] = 0;
  a[o + 12] = px;
  a[o + 13] = py;
  a[o + 14] = pz;
  a[o + 15] = 1;
}

function writeHidden(a: { [i: number]: number }, index: number): void {
  const o = index * 16;
  for (let k = 0; k < 16; k += 1) a[o + k] = 0;
  a[o + 15] = 1;
}

/* ------------------------------------------------------------------ geometry merge kit */

interface AttrSpec {
  name: string;
  size: number;
}

interface MergePart {
  geo: THREE.BufferGeometry;
  matrix?: THREE.Matrix4 | undefined;
  /** Constant per-vertex values keyed by attribute name (length === spec.size). */
  values: Record<string, number[]>;
  /** UV scale applied after the §12.1 flip: u' = u*su, v' = sv*(1-v). */
  uvScale?: [number, number] | undefined;
}

const _m4 = new THREE.Matrix4();
const _nm = new THREE.Matrix3();

/** Merge parts into one indexed geometry with position (+normal) (+uv) and per-vertex constants. */
function mergeParts(parts: MergePart[], specs: AttrSpec[], withNormal: boolean): THREE.BufferGeometry {
  let vertexTotal = 0;
  let indexTotal = 0;
  for (const p of parts) {
    const pos = p.geo.getAttribute('position');
    vertexTotal += pos.count;
    indexTotal += p.geo.index ? p.geo.index.count : pos.count;
  }
  const position = new Float32Array(vertexTotal * 3);
  const normal = withNormal ? new Float32Array(vertexTotal * 3) : null;
  const uvs = new Float32Array(vertexTotal * 2);
  const extra = specs.map((s) => new Float32Array(vertexTotal * s.size));
  const index = vertexTotal > 65535 ? new Uint32Array(indexTotal) : new Uint16Array(indexTotal);

  let v0 = 0;
  let i0 = 0;
  for (const p of parts) {
    const g = p.geo;
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    const uvA = g.getAttribute('uv');
    const m = p.matrix ?? _m4.identity();
    _nm.getNormalMatrix(m);
    const su = p.uvScale ? p.uvScale[0] : 1;
    const sv = p.uvScale ? p.uvScale[1] : 1;
    const e = m.elements;
    for (let i = 0; i < pos.count; i += 1) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const w = 1 / (e[3] * x + e[7] * y + e[11] * z + e[15]);
      const o = (v0 + i) * 3;
      position[o] = (e[0] * x + e[4] * y + e[8] * z + e[12]) * w;
      position[o + 1] = (e[1] * x + e[5] * y + e[9] * z + e[13]) * w;
      position[o + 2] = (e[2] * x + e[6] * y + e[10] * z + e[14]) * w;
      if (normal && nor) {
        const nx = nor.getX(i);
        const ny = nor.getY(i);
        const nz = nor.getZ(i);
        const ne = _nm.elements;
        let tx = ne[0] * nx + ne[3] * ny + ne[6] * nz;
        let ty = ne[1] * nx + ne[4] * ny + ne[7] * nz;
        let tz = ne[2] * nx + ne[5] * ny + ne[8] * nz;
        const l = Math.hypot(tx, ty, tz) || 1;
        tx /= l;
        ty /= l;
        tz /= l;
        normal[o] = tx;
        normal[o + 1] = ty;
        normal[o + 2] = tz;
      } else if (normal) {
        normal[o] = 0;
        normal[o + 1] = 1;
        normal[o + 2] = 0;
      }
      if (uvA) {
        // §12.1: KTX2 textures are top-left origin => v' = 1 - v (baked into the geometry).
        uvs[(v0 + i) * 2] = uvA.getX(i) * su;
        uvs[(v0 + i) * 2 + 1] = (1 - uvA.getY(i)) * sv;
      }
      for (let s = 0; s < specs.length; s += 1) {
        const sp = specs[s]!;
        const vals = p.values[sp.name];
        const size = sp.size;
        const dst = extra[s]!;
        for (let c = 0; c < size; c += 1) dst[(v0 + i) * size + c] = vals ? (vals[c] ?? 0) : 0;
      }
    }
    if (g.index) {
      for (let i = 0; i < g.index.count; i += 1) index[i0 + i] = g.index.getX(i) + v0;
      i0 += g.index.count;
    } else {
      for (let i = 0; i < pos.count; i += 1) index[i0 + i] = v0 + i;
      i0 += pos.count;
    }
    v0 += pos.count;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(position, 3));
  if (normal) out.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  specs.forEach((s, k) => out.setAttribute(s.name, new THREE.BufferAttribute(extra[k]!, s.size)));
  out.setIndex(new THREE.BufferAttribute(index, 1));
  out.computeBoundingSphere();
  out.computeBoundingBox();
  const disposedInputs = new Set<THREE.BufferGeometry>();
  for (const p of parts) {
    if (!disposedInputs.has(p.geo)) {
      disposedInputs.add(p.geo);
      p.geo.dispose();
    }
  }
  return out;
}

function rgb(hex: number): [number, number, number] {
  const c = new THREE.Color(hex);
  return [c.r, c.g, c.b];
}

function mat(px = 0, py = 0, pz = 0, rotX = 0, rotY = 0): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(rotX, rotY, 0, 'XYZ'));
  return m.compose(new THREE.Vector3(px, py, pz), q, new THREE.Vector3(1, 1, 1));
}

/* ------------------------------------------------------------------ materials */

interface LitMetal {
  color: number;
  metal: number;
  rough: number;
}

const M_RIG_METAL: LitMetal = { color: 0x191e25, metal: 0.55, rough: 0.48 };
const M_RIG_TOP: LitMetal = { color: 0x2f3742, metal: 0.7, rough: 0.36 };
const M_DARK_METAL: LitMetal = { color: 0x262c36, metal: 0.86, rough: 0.28 };
const M_STEEL: LitMetal = { color: 0x606b7a, metal: 0.8, rough: 0.3 };
const M_PAD_EDGE: LitMetal = { color: 0x22272e, metal: 0.84, rough: 0.35 };
const M_PAD_SIDE: LitMetal = { color: 0x171c23, metal: 0.7, rough: 0.44 };
const M_WELL_INTERIOR: LitMetal = { color: 0x0f141b, metal: 0.65, rough: 0.52 };
const M_ASPHALT: LitMetal = { color: 0x5c626a, metal: 0.02, rough: 0.98 };

function litValues(m: LitMetal, tex = 0, pad = 0): Record<string, number[]> {
  return { color: rgb(m.color), aPbr: [m.metal, m.rough], aMisc: [tex, pad] };
}

function decalValues(hex: number, opacity: number, additive: boolean, tex: number, dyn = 0): Record<string, number[]> {
  return { color: rgb(hex), aDecal: [opacity, additive ? 1 : 0, tex, dyn] };
}

/** Flat (XZ-plane) helpers for decal parts. */
function flat(geo: THREE.BufferGeometry, x: number, y: number, z: number): MergePart['matrix'] {
  geo.rotateX(-HALF_PI);
  return mat(x, y, z);
}

/* ------------------------------------------------------------------ main factory */

export function createVenue(opts: CreateVenueOptions): VenueHandle {
  const textures = opts.textures ?? {};
  const lifecycle = opts.lifecycle;

  const ownedGeometries: THREE.BufferGeometry[] = [];
  const ownedMaterials: THREE.Material[] = [];
  const trackG = <T extends THREE.BufferGeometry>(g: T, label: string): T => {
    ownedGeometries.push(g);
    if (lifecycle) lifecycle.trackGeometry(g, `venue:${label}`);
    return g;
  };
  const trackM = <T extends THREE.Material>(m: T, label: string): T => {
    ownedMaterials.push(m);
    if (lifecycle) lifecycle.trackMaterial(m, `venue:${label}`);
    return m;
  };

  const root = new THREE.Group();
  root.name = 'venue-root';
  const rigGroup = new THREE.Group();
  rigGroup.name = 'venue-rig';
  root.add(rigGroup);

  /* ---- shared uniforms ---- */
  const uPad = [0, 1, 2, 3].map(() => uniform(new THREE.Vector4(0, 0, 0, 0)));

  /* ================= LIT static (rig pedestal + pad + shaker pads) ================= */
  const litSpecs: AttrSpec[] = [
    { name: 'color', size: 3 },
    { name: 'aPbr', size: 2 },
    { name: 'aMisc', size: 2 },
  ];
  const litParts: MergePart[] = [];
  const temp: THREE.BufferGeometry[] = [];
  const mk = <T extends THREE.BufferGeometry>(g: T): T => {
    temp.push(g);
    return g;
  };
  const addLit = (g: THREE.BufferGeometry, m: THREE.Matrix4 | undefined, v: Record<string, number[]>, uvScale?: [number, number]) =>
    litParts.push({ geo: mk(g), matrix: m, values: v, uvScale });

  const baseY = -1.42;
  // Pedestal.
  addLit(new THREE.CylinderGeometry(2.22, 2.34, 0.2, 72), mat(0, baseY - 0.1, 0), litValues(M_RIG_METAL));
  addLit(new THREE.CylinderGeometry(2.19, 2.19, 0.025, 72), mat(0, baseY + 0.006, 0), litValues(M_RIG_TOP));
  const profile = [
    [0.5, 0.0],
    [0.44, 0.06],
    [0.4, 0.12],
    [0.36, 0.62],
    [0.31, 0.72],
    [0.26, 0.94],
    [0.21, 1.0],
  ].map(([r, y]) => new THREE.Vector2(r, y));
  addLit(new THREE.LatheGeometry(profile, 48), mat(0, -1.42, 0), litValues(M_RIG_METAL));
  addLit(new THREE.TorusGeometry(0.36, 0.016, 8, 48), mat(0, -1.42 + 0.4, 0, HALF_PI), litValues(M_DARK_METAL));
  addLit(new THREE.TorusGeometry(0.245, 0.016, 8, 48), mat(0, -1.42 + 0.88, 0, HALF_PI), litValues(M_DARK_METAL));
  addLit(new THREE.TorusGeometry(0.31, 0.045, 10, 48), mat(0, -0.44, 0, HALF_PI), litValues(M_DARK_METAL));
  addLit(new THREE.SphereGeometry(0.255, 36, 24), mat(0, -0.34, 0), litValues(M_STEEL));
  addLit(new THREE.CylinderGeometry(0.13, 0.16, 0.1, 24), mat(0, -0.14, 0), litValues(M_DARK_METAL));
  for (let i = 0; i < 4; i += 1) {
    const a = (i * Math.PI) / 2 + Math.PI / 4;
    addLit(
      new THREE.CylinderGeometry(0.24, 0.3, 0.08, 24),
      mat(Math.cos(a) * 1.9, -1.58, Math.sin(a) * 1.9),
      litValues(M_RIG_METAL),
    );
  }
  // Road pad.
  addLit(new THREE.BoxGeometry(11.4, 0.18, 7.6), mat(0, -0.09, 0), litValues(M_PAD_SIDE));
  addLit(new THREE.BoxGeometry(11.52, 0.03, 7.72), mat(0, -0.018, 0), litValues(M_PAD_EDGE));
  const padTop = new THREE.PlaneGeometry(11.4, 7.6);
  padTop.rotateX(-HALF_PI);
  // asphalt repeat [1.35, 1] baked into UVs (texture.repeat is never touched).
  addLit(padTop, mat(0, 0.004, 0), litValues(M_ASPHALT, 1), [1.35, 1]);
  for (const z of [-2.1, 2.1]) {
    addLit(new THREE.BoxGeometry(9.4, 0.13, 0.16), mat(0, -0.22, z), litValues(M_DARK_METAL));
  }
  for (const x of [-3.9, 0, 3.9]) {
    addLit(new THREE.BoxGeometry(0.16, 0.12, 5.8), mat(x, -0.23, 0), litValues(M_DARK_METAL));
  }
  addLit(new THREE.CylinderGeometry(0.52, 0.58, 0.16, 32), mat(0, -0.25, 0), litValues(M_STEEL));
  // Shaker pads (plate + edge + piston) x4, moved in XYZ by uPad[i] uniforms (aMisc.y = 1..4).
  for (let i = 0; i < 4; i += 1) {
    addLit(new THREE.BoxGeometry(0.54, 0.016, 0.5), mat(0, -0.008, 0), litValues(M_RIG_TOP, 0, i + 1));
    addLit(new THREE.BoxGeometry(0.56, 0.006, 0.52), mat(0, -0.015, 0), litValues(M_PAD_EDGE, 0, i + 1));
    addLit(new THREE.CylinderGeometry(0.065, 0.075, 0.16, 18), mat(0, -0.095, 0), litValues(M_STEEL, 0, i + 1));
  }
  // Recessed 7-post actuator wells (floor + 4 pit walls + flush machined collar) x4,
  // positioned horizontally at each active wheel (uPad[i].x, 0, uPad[i].z) so negative travel
  // down to -35 mm (-45 mm travel floor) drops cleanly inside the deck without clipping (VIEW-04).
  {
    const wellW = RIG_SHAKER_WELL_HALF_X * 2;
    const wellD = RIG_SHAKER_WELL_HALF_Z * 2;
    const deckRimY = 0.0045;
    const wallH = deckRimY - RIG_SHAKER_WELL_FLOOR_Y;
    const wallY = RIG_SHAKER_WELL_FLOOR_Y + wallH * 0.5;
    const wallT = 0.016;
    const bezelW = 0.024;
    const bezelH = 0.0024;
    const bezelY = deckRimY + bezelH * 0.5 - 0.0005;
    for (let i = 0; i < 4; i += 1) {
      const wellId = 5 + i;
      addLit(
        new THREE.BoxGeometry(wellW, 0.01, wellD),
        mat(0, RIG_SHAKER_WELL_FLOOR_Y - 0.005, 0),
        litValues(M_WELL_INTERIOR, 0, wellId),
      );
      for (const sx of [-1, 1]) {
        addLit(
          new THREE.BoxGeometry(wallT, wallH, wellD + wallT * 2),
          mat(sx * (RIG_SHAKER_WELL_HALF_X + wallT * 0.5), wallY, 0),
          litValues(M_WELL_INTERIOR, 0, wellId),
        );
        addLit(
          new THREE.BoxGeometry(bezelW, bezelH, wellD + bezelW * 2),
          mat(sx * (RIG_SHAKER_WELL_HALF_X + bezelW * 0.5), bezelY, 0),
          litValues(M_PAD_EDGE, 0, wellId),
        );
      }
      for (const sz of [-1, 1]) {
        addLit(
          new THREE.BoxGeometry(wellW, wallH, wallT),
          mat(0, wallY, sz * (RIG_SHAKER_WELL_HALF_Z + wallT * 0.5)),
          litValues(M_WELL_INTERIOR, 0, wellId),
        );
        addLit(
          new THREE.BoxGeometry(wellW, bezelH, bezelW),
          mat(0, bezelY, sz * (RIG_SHAKER_WELL_HALF_Z + bezelW * 0.5)),
          litValues(M_PAD_EDGE, 0, wellId),
        );
      }
    }
  }
  const litGeometry = trackG(mergeParts(litParts, litSpecs, true), 'lit');

  const asphaltTex = textures.asphalt;
  const litMaterial = trackM(new THREE.MeshStandardNodeMaterial(), 'lit');
  litMaterial.envMapIntensity = VENUE_RIG_ENV_MAP_INTENSITY;
  {
    const vcol = attribute('color', 'vec3');
    const pbr = attribute('aPbr', 'vec2');
    const misc = attribute('aMisc', 'vec2');
    const uvN = uv();
    const asph = asphaltTex ? texture(asphaltTex, uvN).rgb : vec3(1, 1, 1);

    // Procedural machined grip crosshatch & perimeter bevel detail on 7-post shaker pad plates (no padPlate.ktx2 in R2).
    const padGrid = fract(uvN.mul(vec2(14.0, 12.0)));
    const grooveX = step(0.12, padGrid.x).mul(step(padGrid.x, 0.88));
    const grooveY = step(0.12, padGrid.y).mul(step(padGrid.y, 0.88));
    const plateBorder = step(0.06, uvN.x).mul(step(uvN.x, 0.94)).mul(step(0.06, uvN.y)).mul(step(uvN.y, 0.94));
    const plateShade = mix(float(1.18), mix(float(0.76), float(1.04), grooveX.mul(grooveY)), plateBorder);
    const idx = misc.y;
    const isPadPlate = idx.greaterThan(0.5).and(idx.lessThan(4.5));
    const isWellLiner = idx.greaterThan(4.5);

    const baseRgb = select(
      misc.x.greaterThan(0.5),
      vcol.mul(asph),
      select(isPadPlate, vcol.mul(plateShade), vcol),
    );
    litMaterial.colorNode = vec4(baseRgb, 1.0);
    litMaterial.metalnessNode = pbr.x;
    litMaterial.roughnessNode = select(
      isPadPlate,
      mix(pbr.y.add(0.16), pbr.y, grooveX.mul(grooveY)),
      pbr.y,
    );
    const padSlot = select(isWellLiner, idx.sub(4.0), idx);
    const off = select(
      padSlot.lessThan(1.5),
      uPad[0],
      select(padSlot.lessThan(2.5), uPad[1], select(padSlot.lessThan(3.5), uPad[2], uPad[3])),
    );
    const movedPad = positionLocal.mul(off.w).add(off.xyz);
    const movedWell = positionLocal.mul(off.w).add(vec3(off.x, float(0.0), off.z));
    litMaterial.positionNode = select(
      isWellLiner,
      movedWell,
      select(isPadPlate, movedPad, positionLocal),
    );

    // Cut clean recessed openings through the static deck (y > well floor) over active actuator wells
    // so negative shaker strokes drop visibly below the y = 4 mm fixed deck with zero clipping.
    const isStaticDeckAboveWell = idx
      .lessThan(0.5)
      .and(positionLocal.y.greaterThan(float(RIG_SHAKER_WELL_FLOOR_Y + 0.002)));
    const pad0 = uPad[0]!;
    const pad1 = uPad[1]!;
    const pad2 = uPad[2]!;
    const pad3 = uPad[3]!;
    const inWell0 = pad0.w
      .greaterThan(0.5)
      .and(abs(positionLocal.x.sub(pad0.x)).lessThan(float(RIG_SHAKER_WELL_HALF_X)))
      .and(abs(positionLocal.z.sub(pad0.z)).lessThan(float(RIG_SHAKER_WELL_HALF_Z)));
    const inWell1 = pad1.w
      .greaterThan(0.5)
      .and(abs(positionLocal.x.sub(pad1.x)).lessThan(float(RIG_SHAKER_WELL_HALF_X)))
      .and(abs(positionLocal.z.sub(pad1.z)).lessThan(float(RIG_SHAKER_WELL_HALF_Z)));
    const inWell2 = pad2.w
      .greaterThan(0.5)
      .and(abs(positionLocal.x.sub(pad2.x)).lessThan(float(RIG_SHAKER_WELL_HALF_X)))
      .and(abs(positionLocal.z.sub(pad2.z)).lessThan(float(RIG_SHAKER_WELL_HALF_Z)));
    const inWell3 = pad3.w
      .greaterThan(0.5)
      .and(abs(positionLocal.x.sub(pad3.x)).lessThan(float(RIG_SHAKER_WELL_HALF_X)))
      .and(abs(positionLocal.z.sub(pad3.z)).lessThan(float(RIG_SHAKER_WELL_HALF_Z)));
    const inAnyActiveWell = inWell0.or(inWell1).or(inWell2).or(inWell3);
    litMaterial.opacityNode = select(isStaticDeckAboveWell.and(inAnyActiveWell), float(0.0), float(1.0));
    litMaterial.alphaTest = 0.5;
  }
  const litMesh = new THREE.Mesh(litGeometry, litMaterial);
  litMesh.name = 'venue-lit';
  litMesh.frustumCulled = false;
  litMesh.castShadow = false;
  litMesh.receiveShadow = true;
  litMesh.userData.shakerPadUniforms = uPad;
  litMesh.userData.shakerWellConfig = {
    nominalY: RIG_SHAKER_PAD_NOMINAL_Y,
    minRoadY: RIG_SHAKER_MIN_ROAD_Y,
    maxRoadY: RIG_SHAKER_MAX_ROAD_Y,
    floorY: RIG_SHAKER_WELL_FLOOR_Y,
    halfX: RIG_SHAKER_WELL_HALF_X,
    halfZ: RIG_SHAKER_WELL_HALF_Z,
  };
  rigGroup.add(litMesh);

  /* ================= DECALS (unlit, premultiplied, one material for floor/glow/gauge/lines/blob) ================= */
  const decalSpecs: AttrSpec[] = [
    { name: 'color', size: 3 },
    { name: 'aDecal', size: 4 },
  ];
  const addDecal = (
    list: MergePart[],
    g: THREE.BufferGeometry,
    m: THREE.Matrix4 | undefined,
    v: Record<string, number[]>,
  ) => list.push({ geo: mk(g), matrix: m, values: v });
  const flatQuad = (w: number, d: number) => new THREE.PlaneGeometry(w, d);

  const rigDecals: MergePart[] = [];
  // Floor disc (R=27, y=-2.22, op .55), glow plane, horizon ring, pool.
  {
    const g1 = new THREE.CircleGeometry(27, 96);
    addDecal(rigDecals, g1, flat(g1, 0, -2.22, 0), decalValues(0x34414f, 0.55, false, TEX_FLOOR));
    const g2 = new THREE.PlaneGeometry(25, 25);
    addDecal(rigDecals, g2, flat(g2, 0, -2.215, 0), decalValues(0xffffff, 0.2, true, TEX_GLOW));
    const g3 = new THREE.RingGeometry(17.8, 17.87, 160);
    addDecal(rigDecals, g3, flat(g3, 0, -2.21, 0), decalValues(0x7894ad, 0.055, false, TEX_NONE));
    const g4 = new THREE.CircleGeometry(4.6, 64);
    addDecal(rigDecals, g4, flat(g4, 0, -2.205, 0), decalValues(0xffffff, 0.55, true, TEX_GLOW));
    const g5 = new THREE.CircleGeometry(2.1, 96);
    addDecal(rigDecals, g5, flat(g5, 0, baseY + 0.021, 0), decalValues(0xffffff, 0.55, false, TEX_GAUGE));
    const g6 = new THREE.RingGeometry(2.17, 2.19, 96);
    addDecal(rigDecals, g6, flat(g6, 0, baseY + 0.022, 0), decalValues(0xff6738, 0.36, false, TEX_NONE));
    for (let i = 0; i < 4; i += 1) {
      const a = (i * Math.PI) / 2 + Math.PI / 4;
      addDecal(
        rigDecals,
        new THREE.SphereGeometry(0.026, 8, 6),
        mat(Math.cos(a) * 2.12, baseY + 0.012, Math.sin(a) * 2.12),
        decalValues(0xff8a5c, 1, false, TEX_NONE),
      );
    }
    // Pad perimeter lines (y .012), centre dashes (y .014), corner brackets (y .015).
    const longL = 10.92;
    const shortL = 7.12;
    const lines: Array<[number, number, number, number]> = [
      [longL, 0.03, 0, -3.56],
      [longL, 0.03, 0, 3.56],
      [0.03, shortL, -5.46, 0],
      [0.03, shortL, 5.46, 0],
    ];
    for (const [w, d, x, z] of lines) {
      const g = flatQuad(w, d);
      addDecal(rigDecals, g, flat(g, x, 0.012, z), decalValues(0xa8a297, 1, false, TEX_NONE));
    }
    for (let i = -5; i <= 5; i += 1) {
      const g = flatQuad(0.38, 0.028);
      addDecal(rigDecals, g, flat(g, i * 0.95, 0.014, 0), decalValues(0xd8d0c1, 0.24, false, TEX_NONE));
    }
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const bx = sx * 5.28;
        const bz = sz * 3.45;
        const a = flatQuad(0.5, 0.035);
        addDecal(rigDecals, a, flat(a, bx - sx * 0.2325, 0.015, bz), decalValues(0xd9d3c8, 0.38, false, TEX_NONE));
        const b = flatQuad(0.035, 0.465);
        addDecal(rigDecals, b, flat(b, bx, 0.015, bz - sz * 0.25), decalValues(0xd9d3c8, 0.38, false, TEX_NONE));
      }
    }
    // Rear-deck calibration plate frame (procedural detail replacing absent padPlate.ktx2).
    const plateOuter = flatQuad(0.34, 1.85);
    addDecal(rigDecals, plateOuter, flat(plateOuter, -4.8, 0.014, 0), decalValues(0x28323e, 0.72, false, TEX_NONE));
    const plateAccent = flatQuad(0.032, 1.72);
    addDecal(rigDecals, plateAccent, flat(plateAccent, -4.66, 0.0145, 0), decalValues(0xff6738, 0.82, false, TEX_NONE));
    const plateRule = flatQuad(0.016, 1.72);
    addDecal(rigDecals, plateRule, flat(plateRule, -4.94, 0.0145, 0), decalValues(0x9fb0c4, 0.55, false, TEX_NONE));
  }

  const premultBlend = {
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendEquation: THREE.AddEquation,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendEquationAlpha: THREE.AddEquation,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    toneMapped: false,
    fog: false,
  } as const;

  const makeRigDecalMaterial = (label: string) => {
    const m = trackM(new THREE.MeshBasicNodeMaterial(), label);
    Object.assign(m, premultBlend);
    m.polygonOffset = true;
    m.polygonOffsetFactor = -2;
    m.polygonOffsetUnits = -2;
    isolateTransparentMrtNormal(m);

    const uvN = uv();
    const vcol = attribute('color', 'vec3');
    const dec = attribute('aDecal', 'vec4');

    // Conditional branch with explicit LOD 0 avoids unconditional 4x texture sampling (R3-F30)
    // while remaining 100% compliant with WGSL uniform control-flow rules.
    const sampleRigDecal = Fn(() => {
      const idx = dec.z;
      const outSample = vec4(1, 1, 1, 1).toVar();
      If(idx.greaterThan(0.5), () => {
        If(idx.lessThan(1.5), () => {
          if (textures.floor) {
            outSample.assign(texture(textures.floor, uvN, 0));
          }
        }).ElseIf(idx.lessThan(2.5), () => {
          if (textures.floorGlow) {
            outSample.assign(texture(textures.floorGlow, uvN, 0));
          } else {
            const radial = float(1).sub(smoothstep(0.1, 0.5, length(uvN.sub(vec2(0.5, 0.5)))));
            outSample.assign(vec4(1, 1, 1, radial));
          }
        }).Else(() => {
          if (textures.baseGauge) {
            outSample.assign(texture(textures.baseGauge, uvN, 0));
          } else {
            outSample.assign(vec4(1, 1, 1, 0));
          }
        });
      });
      return outSample;
    });

    const sampled = sampleRigDecal();
    const alpha = dec.x.mul(sampled.a);
    m.colorNode = vec4(vcol.mul(sampled.rgb).mul(alpha), alpha.mul(float(1).sub(dec.y)));
    return m;
  };

  const rigDecalMesh = new THREE.Mesh(
    trackG(mergeParts(rigDecals, decalSpecs, true), 'decals-rig'),
    makeRigDecalMaterial('decals-rig'),
  );
  rigDecalMesh.name = 'venue-decals-rig';
  rigDecalMesh.renderOrder = -1;
  rigDecalMesh.frustumCulled = false;
  rigGroup.add(rigDecalMesh);

  /* ================= Instanced overlays ================= */
  interface Overlay {
    mesh: THREE.InstancedMesh;
    matrices: Float32Array;
    data: Float32Array; // per-instance (kind, opacity, additive, unused)
    colors: Float32Array;
    dataAttr: THREE.InstancedBufferAttribute;
    colorAttr: THREE.InstancedBufferAttribute;
  }

  const overlaySpecs: AttrSpec[] = [{ name: 'aKind', size: 1 }];
  const kindPart = (g: THREE.BufferGeometry, kind: number, m?: THREE.Matrix4): MergePart => ({
    geo: mk(g),
    matrix: m,
    values: { aKind: [kind] },
  });

  const makeOverlay = (
    name: string,
    parts: MergePart[],
    instances: Array<{ kind: number; color: number; opacity: number; additive?: boolean }>,
    depthTest: boolean,
    renderOrder: number,
  ): Overlay => {
    const geometry = trackG(mergeParts(parts, overlaySpecs, true), name);
    const material = trackM(new THREE.MeshBasicNodeMaterial(), name);
    Object.assign(material, premultBlend);
    material.depthTest = depthTest;
    isolateTransparentMrtNormal(material);
    const kindA = attribute('aKind', 'float');
    const data = attribute('iData', 'vec4');
    const icol = attribute('iColor', 'vec3');
    const a = data.y;
    material.colorNode = vec4(icol.mul(a), a.mul(float(1).sub(data.z)));
    // Instance matrix is applied first by NodeMaterial; kind-masking afterwards collapses foreign parts.
    material.positionNode = select(abs(kindA.sub(data.x)).lessThan(0.5), positionLocal, vec3(0, 0, 0));
    const mesh = new THREE.InstancedMesh(geometry, material, instances.length);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.renderOrder = renderOrder;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    const dataArr = new Float32Array(instances.length * 4);
    const colArr = new Float32Array(instances.length * 3);
    instances.forEach((inst, i) => {
      dataArr[i * 4] = inst.kind;
      dataArr[i * 4 + 1] = inst.opacity;
      dataArr[i * 4 + 2] = inst.additive ? 1 : 0;
      const c = rgb(inst.color);
      colArr[i * 3] = c[0]!;
      colArr[i * 3 + 1] = c[1]!;
      colArr[i * 3 + 2] = c[2]!;
    });
    const dataAttr = new THREE.InstancedBufferAttribute(dataArr, 4);
    dataAttr.setUsage(THREE.DynamicDrawUsage);
    const colorAttr = new THREE.InstancedBufferAttribute(colArr, 3);
    colorAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('iData', dataAttr);
    geometry.setAttribute('iColor', colorAttr);
    const matrices = mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < instances.length; i += 1) writeHidden(matrices, i);
    mesh.instanceMatrix.needsUpdate = true;
    root.add(mesh);
    return { mesh, matrices, data: dataArr, colors: colArr, dataAttr, colorAttr };
  };

  const arrowShaft = (r0: number, r1: number) => {
    const g = new THREE.CylinderGeometry(r0, r1, 1, 10, 1);
    g.translate(0, 0.5, 0);
    return g;
  };
  const arrowHead = (radius: number, head: number) => {
    const g = new THREE.ConeGeometry(radius * 2.1, head, 12);
    g.translate(0, head / 2, 0);
    return g;
  };
  const flatRing = (a: number, b: number, seg: number) => {
    const g = new THREE.RingGeometry(a, b, seg);
    g.rotateX(-HALF_PI);
    return g;
  };
  const twinTorus = (radius: number, tube: number) => {
    // Billboards need the camera; two orthogonal rings read as a halo from every angle.
    const a = new THREE.TorusGeometry(radius, tube, 6, 32);
    const b = new THREE.TorusGeometry(radius, tube, 6, 32);
    b.rotateY(HALF_PI);
    const c = new THREE.TorusGeometry(radius, tube, 6, 32);
    c.rotateX(HALF_PI);
    const merged = mergeParts(
      [a, b, c].map((g) => ({ geo: g, values: {} })),
      [],
      true,
    );
    a.dispose();
    b.dispose();
    c.dispose();
    return merged;
  };

  // LOADS: 4 shafts, 4 heads, 4 contact rings, 4 leader quads.
  const LOAD_HEAD = 0.115;
  const loadInstances: Array<{ kind: number; color: number; opacity: number; additive?: boolean }> = [];
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 0, color: 0x4be5d5, opacity: 0.82 });
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 1, color: 0x4be5d5, opacity: 0.82 });
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 2, color: 0x45d9c8, opacity: 0.22, additive: true });
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 3, color: 0x45d9c8, opacity: 0.3 });
  const leaderGeo = new THREE.PlaneGeometry(1, 0.012);
  leaderGeo.rotateX(-HALF_PI);
  leaderGeo.translate(0.5, 0, 0);
  const loads = makeOverlay(
    'venue-loads',
    [
      kindPart(arrowShaft(0.016, 0.016 * 0.82), 0),
      kindPart(arrowHead(0.016, LOAD_HEAD), 1),
      kindPart(flatRing(0.19, 0.235, 36), 2),
      kindPart(leaderGeo, 3),
    ],
    loadInstances,
    true,
    10,
  );

  // TIRE FORCES: 4 shafts + 4 heads.
  const TIRE_HEAD = 0.105;
  const tireInstances: Array<{ kind: number; color: number; opacity: number }> = [];
  for (let i = 0; i < 8; i += 1) tireInstances.push({ kind: i < 4 ? 0 : 1, color: 0xffc873, opacity: 0.88 });
  const tires = makeOverlay(
    'venue-tireForces',
    [kindPart(arrowShaft(0.014, 0.014 * 0.82), 0), kindPart(arrowHead(0.014, TIRE_HEAD), 1)],
    tireInstances,
    true,
    11,
  );

  // CG: diamond, halo, plumb line, projection ring, projection cross.
  const crossA = new THREE.PlaneGeometry(0.44, 0.012);
  crossA.rotateX(-HALF_PI);
  const crossB = new THREE.PlaneGeometry(0.012, 0.44);
  crossB.rotateX(-HALF_PI);
  const crossGeo = mergeParts(
    [crossA, crossB].map((g) => ({ geo: g, values: {} })),
    [],
    true,
  );
  crossA.dispose();
  crossB.dispose();
  const plumbGeo = new THREE.BoxGeometry(0.006, 1, 0.006);
  plumbGeo.translate(0, 0.5, 0);
  const cg = makeOverlay(
    'venue-cg',
    [
      kindPart(new THREE.OctahedronGeometry(0.055, 0), 0),
      kindPart(twinTorus(0.085, 0.0055), 1),
      kindPart(plumbGeo, 2),
      kindPart(flatRing(0.09, 0.125, 32), 3),
      kindPart(crossGeo, 4),
    ],
    [
      { kind: 0, color: 0xffc873, opacity: 0.92 },
      { kind: 1, color: 0xffc873, opacity: 0.5 },
      { kind: 2, color: 0xffc873, opacity: 0.45 },
      { kind: 3, color: 0xffc873, opacity: 0.72 },
      { kind: 4, color: 0xffc873, opacity: 0.42 },
    ],
    false,
    20,
  );
  // twinTorus / crossGeo are temp geometries owned by the parts list (mk), dispose with the rest.

  // AERO CoP: diamond, ring, downforce shaft, downforce head.
  const AERO_HEAD = 0.145;
  const aero = makeOverlay(
    'venue-aeroCoP',
    [
      kindPart(new THREE.OctahedronGeometry(0.048, 0), 0),
      kindPart(twinTorus(0.078, 0.005), 1),
      kindPart(arrowShaft(0.02, 0.02 * 0.82), 2),
      kindPart(arrowHead(0.02, AERO_HEAD), 3),
    ],
    [
      { kind: 0, color: 0x70b5ff, opacity: 0.9 },
      { kind: 1, color: 0x70b5ff, opacity: 0.56 },
      { kind: 2, color: 0x5aa6ff, opacity: 0.88 },
      { kind: 3, color: 0x5aa6ff, opacity: 0.88 },
    ],
    false,
    21,
  );

  // Temp source geometries are no longer needed once merged.
  for (const g of temp) g.dispose();
  temp.length = 0;

  /* ---- state ---- */
  // v0.9.0 M2: single rolling-drum + 7-post wind-tunnel rig (provingGround removed).
  let showLoads = true;
  let showTireForces = false;
  let showAeroCoP = false;
  let showCG = false;
  let disposed = false;

  const applyVisibility = () => {
    rigGroup.visible = true;
    loads.mesh.visible = showLoads;
    tires.mesh.visible = showTireForces;
    cg.mesh.visible = showCG;
    aero.mesh.visible = showAeroCoP;
  };
  applyVisibility();

  /* ================= handle ================= */
  const handle: VenueHandle = {
    root,

    applyView(view) {
      showLoads = Boolean(view.showLoads);
      showTireForces = Boolean(view.showTireForces);
      showAeroCoP = Boolean(view.showAeroCoP);
      showCG = Boolean(view.showCG);
      applyVisibility();
    },

    applyFrame(core, extension, spec) {
      if (disposed) return;
      const bx = core[O_BODY_POS]!;
      const by = core[O_BODY_POS + 1]!;
      const bz = core[O_BODY_POS + 2]!;
      const qw = core[O_BODY_QUAT]!;
      const qx = core[O_BODY_QUAT + 1]!;
      const qy = core[O_BODY_QUAT + 2]!;
      const qz = core[O_BODY_QUAT + 3]!;
      // Yaw about road-Y (source convention: forward=(cos,-sin), lateral=(sin,cos)).
      const yaw = Math.atan2(2 * (qw * qy - qx * qz), 1 - 2 * (qy * qy + qz * qz)) || 0;
      const sy = Math.sin(yaw);
      const cy = Math.cos(yaw);
      void bx;
      void by;
      void bz;

      // Per-corner shared data.
      let sumLoad = 0;
      for (let i = 0; i < 4; i += 1) {
        const l = core[O_LOAD + i]!;
        sumLoad += l > 0 ? l : 0;
      }
      const avgCorner = Math.max(sumLoad / 4, 1);
      const maxLoad = Math.max(
        core[O_LOAD]! > 0 ? core[O_LOAD]! : 0,
        core[O_LOAD + 1]! > 0 ? core[O_LOAD + 1]! : 0,
        core[O_LOAD + 2]! > 0 ? core[O_LOAD + 2]! : 0,
        core[O_LOAD + 3]! > 0 ? core[O_LOAD + 3]! : 0,
        1,
      );

      // Shaker pads (inside the merged lit mesh): visible on the rig whenever |road_u| > 0.01 mm.
      for (let i = 0; i < 4; i += 1) {
        const rawRoadUMm = extension[E_ROAD_U + i];
        const hasRoadU = typeof rawRoadUMm === 'number' && Number.isFinite(rawRoadUMm);
        const roadU = hasRoadU ? rawRoadUMm : 0;
        const pad = uPad[i]!.value as THREE.Vector4;
        if (Math.abs(roadU) > PAD_MIN_ROAD_U_MM) {
          const cx = core[O_CONTACT + 3 * i]!;
          const cyy = core[O_CONTACT + 3 * i + 1]!;
          const cz = core[O_CONTACT + 3 * i + 2]!;
          // Rust physics sets contact_road.y == road_y when grounded and extension.road_u_mm == road_y * 1000.
          // Use road_u directly (fallback to contact_road.y) so pad travel is 1x signed road_y inside the
          // recessed actuator wells (monotonic across [-35 mm, +50 mm] with zero +6 mm floor clamp; VIEW-04).
          const roadY = hasRoadU ? roadU * 0.001 : Number.isFinite(cyy) ? cyy : 0;
          const clampedRoadY = clamp(roadY, RIG_SHAKER_MIN_ROAD_Y, RIG_SHAKER_MAX_ROAD_Y);
          pad.set(cx, RIG_SHAKER_PAD_NOMINAL_Y + clampedRoadY, cz, 1);
        } else {
          pad.set(0, 0, 0, 0);
        }
      }

      /* ---- loads overlay ---- */
      if (showLoads) {
        const m = loads.matrices;
        const d = loads.data;
        const tf = spec ? spec.trackFront : 1.5;
        const tr = spec ? spec.trackRear : 1.5;
        for (let i = 0; i < 4; i += 1) {
          const cx = core[O_CONTACT + 3 * i]!;
          const rawRoadUMm = extension[E_ROAD_U + i];
          const cyy = core[O_CONTACT + 3 * i + 1]!;
          const roadY =
            typeof rawRoadUMm === 'number' && Number.isFinite(rawRoadUMm)
              ? rawRoadUMm * 0.001
              : Number.isFinite(cyy)
                ? cyy
                : 0;
          const cz = core[O_CONTACT + 3 * i + 2]!;
          const load = core[O_LOAD + i]!;
          const front = i < 2;
          const zSign = i % 2 === 0 ? -1 : 1;
          const outward = zSign * ((front ? tf : tr) / 2 + 0.26);
          const fore = front ? 0.24 : -0.24;
          const ax = cx + cy * fore + sy * outward;
          const az = cz - sy * fore + cy * outward;
          const hueScale = clamp(load / maxLoad, 0, 1);
          // Arrow (shaft i, head 4+i).
          if (load > 0.5) {
            const h = clamp((load / avgCorner) * LOAD_ARROW_REF_HEIGHT, 0, LOAD_ARROW_MAX_HEIGHT);
            const shaftLen = Math.max(0.02, h - LOAD_HEAD);
            writeTRS(m, i, ax, 0.035 + roadY, az, 0, 0, 0, 1, 1, shaftLen, 1);
            writeTRS(m, 4 + i, ax, 0.035 + roadY + shaftLen, az, 0, 0, 0, 1, 1, 1, 1);
          } else {
            writeHidden(m, i);
            writeHidden(m, 4 + i);
          }
          // Contact ring + opacity.
          writeTRS(m, 8 + i, cx, 0.018 + roadY, cz, 0, 0, 0, 1, 1, 1, 1);
          d[(8 + i) * 4 + 1] = 0.12 + 0.24 * hueScale;
          // Leader quad contact -> annotation base.
          const dx = ax - cx;
          const dz = az - cz;
          const len = Math.hypot(dx, dz);
          if (len > 1e-5) {
            const th = Math.atan2(-dz, dx) * 0.5;
            writeTRS(m, 12 + i, cx, 0.017 + roadY, cz, 0, Math.sin(th), 0, Math.cos(th), len, 1, 1);
          } else {
            writeHidden(m, 12 + i);
          }
          d[(12 + i) * 4 + 1] = 0.18 + 0.18 * hueScale;
        }
        loads.mesh.instanceMatrix.needsUpdate = true;
        loads.dataAttr.needsUpdate = true;
      }

      /* ---- tire forces overlay ---- */
      if (showTireForces) {
        const m = tires.matrices;
        const d = tires.data;
        const c = tires.colors;
        for (let i = 0; i < 4; i += 1) {
          const fx = core[O_FX + i]!;
          const fy = core[O_FY + i]!;
          // Contract §4.1.9: tire_fx along wheel-local forward, tire_fy along wheel-local right.
          // Extract per-wheel horizontal basis from spin-invariant local +Z axle in wheel_quat (fallback: body yaw).
          let wFwdX = cy;
          let wFwdZ = -sy;
          let wRightX = sy;
          let wRightZ = cy;
          const wqOff = O_WHEEL_QUAT + i * 4;
          const wqw = core[wqOff]!;
          const wqx = core[wqOff + 1]!;
          const wqy = core[wqOff + 2]!;
          const wqz = core[wqOff + 3]!;
          const wqLenSq = wqw * wqw + wqx * wqx + wqy * wqy + wqz * wqz;
          if (Number.isFinite(wqLenSq) && wqLenSq > 1e-12) {
            const invLen = 1 / Math.sqrt(wqLenSq);
            const nw = wqw * invLen;
            const nx = wqx * invLen;
            const ny = wqy * invLen;
            const nz = wqz * invLen;
            // Rotate local +Z (0, 0, 1) by unit wheel_quat and project onto horizontal XZ plane.
            let rx = 2 * (nx * nz + nw * ny);
            let rz = 1 - 2 * (nx * nx + ny * ny);
            const rLenSq = rx * rx + rz * rz;
            if (rLenSq > 1e-8) {
              const invRLen = 1 / Math.sqrt(rLenSq);
              rx *= invRLen;
              rz *= invRLen;
              if (rx * sy + rz * cy < 0) {
                rx = -rx;
                rz = -rz;
              }
              // Right-handed Y-up: fwd = right x up = (rz, 0, -rx).
              wRightX = rx;
              wRightZ = rz;
              wFwdX = rz;
              wFwdZ = -rx;
            }
          }
          const vx = fx * wFwdX + fy * wRightX;
          const vz = fx * wFwdZ + fy * wRightZ;
          const mag = Math.hypot(fx, fy);
          const load = core[O_LOAD + i]!;
          if (mag > 25 && load > 0.5) {
            const len = clamp((mag / avgCorner) * 0.52, 0.14, 1.45);
            const shaftLen = Math.max(0.03, len - TIRE_HEAD);
            const dx = vx / mag;
            const dz = vz / mag;
            const cx = core[O_CONTACT + 3 * i]!;
            const rawRoadUMm = extension[E_ROAD_U + i];
            const cyy = core[O_CONTACT + 3 * i + 1]!;
            const roadY =
              typeof rawRoadUMm === 'number' && Number.isFinite(rawRoadUMm)
                ? rawRoadUMm * 0.001
                : Number.isFinite(cyy)
                  ? cyy
                  : 0;
            const cz = core[O_CONTACT + 3 * i + 2]!;
            // setFromUnitVectors(+Y, horizontal dir): 90deg about (dz, 0, -dx).
            const qxx = dz * SQRT_HALF;
            const qzz = -dx * SQRT_HALF;
            writeTRS(m, i, cx, 0.032 + roadY, cz, qxx, 0, qzz, SQRT_HALF, 1, shaftLen, 1);
            writeTRS(m, 4 + i, cx + dx * shaftLen, 0.032 + roadY, cz + dz * shaftLen, qxx, 0, qzz, SQRT_HALF, 1, 1, 1);
            const status = core[O_STATUS + i]!;
            const sat = core[O_USAGE + i]! >= 0.85 || status === 2 || status === 3 || status === 4;
            for (let k = 0; k < 2; k += 1) {
              const idx = i + 4 * k;
              if (sat) {
                c[idx * 3] = SAT_COLOR[0];
                c[idx * 3 + 1] = SAT_COLOR[1];
                c[idx * 3 + 2] = SAT_COLOR[2];
                d[idx * 4 + 1] = 0.94;
              } else {
                c[idx * 3] = NORMAL_COLOR[0];
                c[idx * 3 + 1] = NORMAL_COLOR[1];
                c[idx * 3 + 2] = NORMAL_COLOR[2];
                d[idx * 4 + 1] = 0.88;
              }
            }
          } else {
            writeHidden(m, i);
            writeHidden(m, 4 + i);
          }
        }
        tires.mesh.instanceMatrix.needsUpdate = true;
        tires.dataAttr.needsUpdate = true;
        tires.colorAttr.needsUpdate = true;
      }

      /* ---- CG overlay ---- */
      if (showCG) {
        const m = cg.matrices;
        const gx = extension[E_CG]!;
        const gy = extension[E_CG + 1]!;
        const gz = extension[E_CG + 2]!;
        const px = extension[E_PROJ]!;
        const py = extension[E_PROJ + 1]!;
        const pz = extension[E_PROJ + 2]!;
        writeTRS(m, 0, gx, gy, gz, 0, 0, 0, 1, 1, 1, 1);
        writeTRS(m, 1, gx, gy, gz, 0, 0, 0, 1, 1, 1, 1);
        const lx = px - gx;
        const ly = py - gy;
        const lz = pz - gz;
        const ll = Math.hypot(lx, ly, lz);
        if (ll > 1e-5) {
          const ux = lx / ll;
          const uy = ly / ll;
          const uz = lz / ll;
          // setFromUnitVectors(+Y, u): axis (uz, 0, -ux), w = 1 + uy (normalised).
          let qx2 = uz;
          let qz2 = -ux;
          let qw2 = 1 + uy;
          if (qw2 < 1e-6) {
            qx2 = 1;
            qz2 = 0;
            qw2 = 0;
          } else {
            const n = Math.hypot(qx2, qz2, qw2);
            qx2 /= n;
            qz2 /= n;
            qw2 /= n;
          }
          writeTRS(m, 2, gx, gy, gz, qx2, 0, qz2, qw2, 1, ll, 1);
        } else {
          writeHidden(m, 2);
        }
        writeTRS(m, 3, px, py + 0.006, pz, 0, 0, 0, 1, 1, 1, 1);
        writeTRS(m, 4, px, py + 0.006, pz, 0, 0, 0, 1, 1, 1, 1);
        cg.mesh.instanceMatrix.needsUpdate = true;
      }

      /* ---- aero CoP overlay ---- */
      if (showAeroCoP) {
        const m = aero.matrices;
        const ax = extension[E_COP]!;
        const ay = extension[E_COP + 1]!;
        const az = extension[E_COP + 2]!;
        writeTRS(m, 0, ax, ay, az, 0, 0, 0, 1, 1, 1, 1);
        writeTRS(m, 1, ax, ay, az, 0, 0, 0, 1, 1, 1, 1);
        const downforce = core[O_DOWNFORCE]!;
        if (downforce > 15) {
          const len = clamp((downforce / Math.max(sumLoad, 1)) * 0.72, 0.22, 1.55);
          const shaftLen = Math.max(0.04, len - AERO_HEAD);
          const topY = ay + len + 0.62;
          // Rotated pi about X so +Y points down into the road.
          writeTRS(m, 2, ax, topY, az, 1, 0, 0, 0, 1, shaftLen, 1);
          writeTRS(m, 3, ax, topY - shaftLen, az, 1, 0, 0, 0, 1, 1, 1);
        } else {
          writeHidden(m, 2);
          writeHidden(m, 3);
        }
        aero.mesh.instanceMatrix.needsUpdate = true;
      }
    },

    getDrawCallEstimate() {
      const countGroup = (g: THREE.Object3D) => {
        let n = 0;
        g.traverse((o: any) => {
          if (o.isMesh) n += meshDraws(o);
        });
        return n;
      };
      const overlays = [loads.mesh, tires.mesh, cg.mesh, aero.mesh];
      const overlaysMax = overlays.reduce((n, m) => n + meshDraws(m), 0);
      const breakdown: Record<string, number> = {
        'venue-lit': meshDraws(litMesh),
        'venue-decals-rig': meshDraws(rigDecalMesh),
        'venue-loads': meshDraws(loads.mesh),
        'venue-tireForces': meshDraws(tires.mesh),
        'venue-cg': meshDraws(cg.mesh),
        'venue-aeroCoP': meshDraws(aero.mesh),
      };
      const rigTotal = countGroup(rigGroup) + overlaysMax;
      return {
        rig: rigTotal,
        provingGround: rigTotal,
        overlaysMax,
        breakdown,
      };
    },

    getVisibleDrawCalls() {
      return countVisible(root);
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      for (let i = root.children.length - 1; i >= 0; i -= 1) root.remove(root.children[i]!);
      const disposeOne = (r: { dispose(): void }) => {
        if (lifecycle && lifecycle.disposeResource(r)) return;
        r.dispose();
      };
      loads.mesh.dispose();
      tires.mesh.dispose();
      cg.mesh.dispose();
      aero.mesh.dispose();
      for (const g of ownedGeometries) disposeOne(g);
      for (const m of ownedMaterials) disposeOne(m);
      ownedGeometries.length = 0;
      ownedMaterials.length = 0;
    },
  };

  return handle;
}

const NORMAL_COLOR: readonly [number, number, number] = (() => {
  const c = new THREE.Color(0xffc873);
  return [c.r, c.g, c.b] as const;
})();
const SAT_COLOR: readonly [number, number, number] = (() => {
  const c = new THREE.Color(0xff5a42);
  return [c.r, c.g, c.b] as const;
})();

function meshDraws(o: any): number {
  if (o.isInstancedMesh && o.count === 0) return 0;
  if (Array.isArray(o.material)) {
    const groups = o.geometry?.groups?.length ?? 0;
    return Math.max(1, groups || o.material.length);
  }
  return 1;
}

function countVisible(o: any): number {
  if (!o.visible) return 0;
  let n = o.isMesh ? meshDraws(o) : 0;
  const children = o.children;
  for (let i = 0; i < children.length; i += 1) n += countVisible(children[i]);
  return n;
}
