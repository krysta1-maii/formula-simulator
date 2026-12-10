import { CORE_FRAME_OFFSETS, FRAME_EXTENSION_OFFSETS } from '@fs01/protocol';
import type { CompiledChassisDimsV1, SceneOverlaysV1 } from '@fs01/protocol';
import * as THREE from 'three/webgpu';
import {
  abs,
  atan,
  attribute,
  cameraPosition,
  clamp as tslClamp,
  dot,
  float,
  fract,
  fwidth,
  length,
  max,
  min,
  mix,
  normalWorld,
  normalize,
  positionLocal,
  positionWorld,
  select,
  sin,
  smoothstep,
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
  SceneOverlaysV1,
  'showLoads' | 'showTireForces' | 'showAeroCoP' | 'showCG'
>;

export type VenueChassisDims = Pick<
  CompiledChassisDimsV1,
  'trackFront' | 'trackRear'
> & {
  readonly wheelbase?: number;
  readonly frontAxleX?: number;
  readonly rearAxleX?: number;
};

export interface VenueHandle {
  readonly root: any;
  applyView(view: VenueOverlayView): void;
  applyFrame(
    core: Float64Array,
    extension: Float64Array,
    dims?: VenueChassisDims | null,
  ): void;
  getDrawCallEstimate(): {
    rig: number;
    overlaysMax: number;
    breakdown: Record<string, number>;
  };
  getVisibleDrawCalls(): number;
  dispose(): void;
}

export interface CreateVenueOptions {
  textures?: Partial<Record<TextureName, any>>;
  lifecycle?: LifecycleTrackerLike;
}

const PAD_MIN_ROAD_U_MM = 0.01;
export const RIG_SHAKER_PAD_NOMINAL_Y = 0.002;
export const RIG_SHAKER_MIN_ROAD_Y = -0.045;
export const RIG_SHAKER_MAX_ROAD_Y = 0.080;
export const RIG_SHAKER_DISC_RADIUS_M = 0.34;
export const RIG_GRID_EXTENT_M = 24.0;
export const RIG_GRID_MINOR_STEP_M = 0.25;
export const RIG_GRID_MAJOR_STEP_M = 1.0;
export const RIG_GRID_FADE_INNER_M = 5.2;
export const RIG_GRID_FADE_OUTER_M = 11.2;
export const VENUE_RIG_ENV_MAP_INTENSITY = 0.035;

const LOAD_ARROW_REF_HEIGHT = 0.3;
const LOAD_ARROW_MAX_HEIGHT = 1.35;
const HALF_PI = Math.PI / 2;
const SQRT_HALF = Math.SQRT1_2;

function need(table: Readonly<Record<string, number>>, key: string): number {
  const v = table[key];
  if (v === undefined) throw new Error(`venue: missing frame offset ${key}`);
  return v;
}
const OFF = (k: string) => need(CORE_FRAME_OFFSETS as Readonly<Record<string, number>>, k);
const EXT = (k: string) => need(FRAME_EXTENSION_OFFSETS as Readonly<Record<string, number>>, k);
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

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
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

interface AttrSpec {
  name: string;
  size: number;
}

interface MergePart {
  geo: THREE.BufferGeometry;
  matrix?: THREE.Matrix4 | undefined;
  values: Record<string, number[]>;
}

const _m4 = new THREE.Matrix4();
const _nm = new THREE.Matrix3();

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
        uvs[(v0 + i) * 2] = uvA.getX(i);
        uvs[(v0 + i) * 2 + 1] = 1 - uvA.getY(i);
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

export function createVenue(opts: CreateVenueOptions = {}): VenueHandle {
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

  const gridGeometry = trackG(
    (() => {
      const g = new THREE.PlaneGeometry(RIG_GRID_EXTENT_M, RIG_GRID_EXTENT_M, 1, 1);
      g.rotateX(-HALF_PI);
      return g;
    })(),
    'grid-datum',
  );

  const gridMaterial = trackM(new THREE.MeshStandardNodeMaterial(), 'grid-datum');
  gridMaterial.transparent = true;
  gridMaterial.depthWrite = false;
  gridMaterial.side = THREE.FrontSide;
  gridMaterial.metalness = 0.08;
  gridMaterial.roughness = 0.86;
  gridMaterial.envMapIntensity = VENUE_RIG_ENV_MAP_INTENSITY;
  isolateTransparentMrtNormal(gridMaterial);
  {
    const uvN = uv();
    const coordXZ = vec2(uvN.x.sub(0.5), float(0.5).sub(uvN.y)).mul(float(RIG_GRID_EXTENT_M));
    const minorCoord = coordXZ.div(float(RIG_GRID_MINOR_STEP_M));
    const majorCoord = coordXZ.div(float(RIG_GRID_MAJOR_STEP_M));
    const minorDeriv = max(fwidth(minorCoord), vec2(1e-4, 1e-4));
    const majorDeriv = max(fwidth(majorCoord), vec2(1e-4, 1e-4));
    const axisDeriv = max(fwidth(coordXZ), vec2(1e-4, 1e-4));

    const minorCell = abs(fract(minorCoord.sub(0.5)).sub(0.5)).div(minorDeriv);
    const minorLine = float(1.0).sub(min(min(minorCell.x, minorCell.y), float(1.0)));

    const majorCell = abs(fract(majorCoord.sub(0.5)).sub(0.5)).div(majorDeriv.mul(1.35));
    const majorLine = float(1.0).sub(min(min(majorCell.x, majorCell.y), float(1.0)));

    const xAxisLine = float(1.0).sub(min(abs(coordXZ.y).div(axisDeriv.y.mul(1.75)), float(1.0)));
    const zAxisLine = float(1.0).sub(min(abs(coordXZ.x).div(axisDeriv.x.mul(1.75)), float(1.0)));

    const radialDist = length(coordXZ);
    const radialFade = float(1.0).sub(
      smoothstep(float(RIG_GRID_FADE_INNER_M), float(RIG_GRID_FADE_OUTER_M), radialDist),
    );
    const shadowFillFade = float(1.0).sub(smoothstep(float(2.4), float(7.2), radialDist));
    const roadHeight = dot(cameraPosition.sub(positionWorld), normalize(normalWorld));
    const upperHemi = smoothstep(float(0.0), float(0.025), roadHeight);

    const baseTint = vec3(0.048, 0.068, 0.096);
    const minorCol = vec3(0.24, 0.36, 0.49);
    const majorCol = vec3(0.46, 0.62, 0.78);
    const xAxisCol = vec3(0.88, 0.44, 0.22);
    const zAxisCol = vec3(0.62, 0.74, 0.86);

    const minorA = minorLine.mul(0.24).mul(radialFade);
    const majorA = majorLine.mul(0.56).mul(radialFade);
    const xAxisA = xAxisLine.mul(0.72).mul(radialFade);
    const zAxisA = zAxisLine.mul(0.58).mul(radialFade);
    const fillA = shadowFillFade.mul(0.28);

    const lineCol = mix(
      mix(mix(baseTint, minorCol, minorLine.mul(0.7)), majorCol, majorLine),
      zAxisCol,
      zAxisLine,
    );
    const finalCol = mix(lineCol, xAxisCol, xAxisLine);
    const gridAlpha = max(max(minorA, majorA), max(xAxisA, zAxisA));
    const totalAlpha = tslClamp(max(fillA, gridAlpha), float(0.0), float(0.88)).mul(upperHemi);
    const emissiveGlow = finalCol.mul(gridAlpha.mul(0.45)).mul(upperHemi);

    gridMaterial.colorNode = finalCol;
    gridMaterial.emissiveNode = emissiveGlow;
    gridMaterial.opacityNode = totalAlpha;
  }

  const gridDatumMesh = new THREE.Mesh(gridGeometry, gridMaterial);
  gridDatumMesh.name = 'venue-grid-datum';
  gridDatumMesh.frustumCulled = false;
  gridDatumMesh.castShadow = false;
  gridDatumMesh.receiveShadow = true;
  gridDatumMesh.renderOrder = -1;
  gridDatumMesh.userData.gridConfig = {
    extentM: RIG_GRID_EXTENT_M,
    minorStepM: RIG_GRID_MINOR_STEP_M,
    majorStepM: RIG_GRID_MAJOR_STEP_M,
    fadeInnerM: RIG_GRID_FADE_INNER_M,
    fadeOuterM: RIG_GRID_FADE_OUTER_M,
    upperHemisphereOnly: true,
  };
  rigGroup.add(gridDatumMesh);

  const shakerDiscGeo = trackG(
    (() => {
      const d = RIG_SHAKER_DISC_RADIUS_M * 2;
      const g = new THREE.PlaneGeometry(d, d, 1, 1);
      g.rotateX(-HALF_PI);
      return g;
    })(),
    'shaker-discs',
  );
  const shakerDataArr = new Float32Array(4 * 4);
  const shakerDataAttr = new THREE.InstancedBufferAttribute(shakerDataArr, 4);
  shakerDataAttr.setUsage(THREE.DynamicDrawUsage);
  shakerDiscGeo.setAttribute('iShaker', shakerDataAttr);

  const premultBlend = {
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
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

  const shakerDiscMat = trackM(new THREE.MeshBasicNodeMaterial(), 'shaker-discs');
  Object.assign(shakerDiscMat, premultBlend);
  isolateTransparentMrtNormal(shakerDiscMat);
  {
    const uvN = uv();
    const p = uvN.sub(vec2(0.5, 0.5)).mul(2.0);
    const r = length(p);
    const rDeriv = max(fwidth(r), float(0.004));
    const pDeriv = max(fwidth(p), vec2(0.004, 0.004));
    const sData = attribute('iShaker', 'vec4');
    const roadYM = sData.x;
    const isActive = sData.y;

    const ringAt = (radius: number, halfWidth: number) =>
      float(1.0).sub(smoothstep(float(halfWidth), float(halfWidth).add(rDeriv.mul(1.5)), abs(r.sub(float(radius)))));

    const outerRing = ringAt(0.94, 0.022);
    const midRing = ringAt(0.60, 0.012);
    const innerRing = ringAt(0.24, 0.016);

    const inCrossRange = smoothstep(float(0.26), float(0.30), r).mul(float(1.0).sub(smoothstep(float(0.88), float(0.92), r)));
    const crossX = float(1.0).sub(smoothstep(float(0.010), float(0.010).add(pDeriv.y.mul(1.4)), abs(p.y)));
    const crossZ = float(1.0).sub(smoothstep(float(0.010), float(0.010).add(pDeriv.x.mul(1.4)), abs(p.x)));
    const crossLine = max(crossX, crossZ).mul(inCrossRange).mul(0.75);

    const safePX = select(r.lessThan(float(1e-4)), float(1.0), p.x);
    const safePY = select(r.lessThan(float(1e-4)), float(0.0), p.y);
    const ang = atan(safePY, safePX);
    const tickWave = float(1.0).sub(smoothstep(float(0.05), float(0.11), abs(sin(ang.mul(6.0)))));
    const inTickBand = smoothstep(float(0.78), float(0.81), r).mul(float(1.0).sub(smoothstep(float(0.90), float(0.92), r)));
    const ticks = tickWave.mul(inTickBand).mul(0.65);

    const discMask = float(1.0).sub(smoothstep(float(0.95), float(0.99), r));
    const fillAlpha = discMask.mul(mix(float(0.045), float(0.11), isActive));
    const wireLine = max(max(outerRing, max(midRing.mul(0.68), innerRing)), max(crossLine, ticks));
    const wireAlpha = wireLine.mul(mix(float(0.56), float(0.92), isActive));

    const neutralCol = vec3(0.30, 0.85, 0.80);
    const heaveUpCol = vec3(0.25, 0.94, 0.86);
    const dipDownCol = vec3(0.98, 0.58, 0.22);
    const activeCol = select(roadYM.lessThan(float(-0.0005)), dipDownCol, heaveUpCol);
    const discCol = mix(neutralCol, activeCol, isActive);

    const alpha = tslClamp(max(fillAlpha, wireAlpha), float(0.0), float(0.94)).mul(discMask);
    shakerDiscMat.colorNode = vec4(discCol.mul(alpha), alpha);
  }

  const shakerDiscMesh = new THREE.InstancedMesh(shakerDiscGeo, shakerDiscMat, 4);
  shakerDiscMesh.name = 'venue-shaker-discs';
  shakerDiscMesh.frustumCulled = false;
  shakerDiscMesh.castShadow = false;
  shakerDiscMesh.receiveShadow = false;
  shakerDiscMesh.renderOrder = 2;
  shakerDiscMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  const shakerMatrices = shakerDiscMesh.instanceMatrix.array as Float32Array;
  const shakerPadUniforms = [0, 1, 2, 3].map(() => ({ value: new THREE.Vector4(0, RIG_SHAKER_PAD_NOMINAL_Y, 0, 0) }));
  const defaultDiscCoords: readonly [number, number][] = [
    [1.7, -0.8],
    [1.7, 0.8],
    [-1.7, -0.755],
    [-1.7, 0.755],
  ];
  for (let i = 0; i < 4; i += 1) {
    const pt = defaultDiscCoords[i]!;
    writeTRS(shakerMatrices, i, pt[0], RIG_SHAKER_PAD_NOMINAL_Y, pt[1], 0, 0, 0, 1, 1, 1, 1);
    shakerPadUniforms[i]!.value.set(pt[0], RIG_SHAKER_PAD_NOMINAL_Y, pt[1], 0);
  }
  shakerDiscMesh.instanceMatrix.needsUpdate = true;
  shakerDiscMesh.userData.shakerPadUniforms = shakerPadUniforms;
  shakerDiscMesh.userData.shakerDiscConfig = {
    nominalY: RIG_SHAKER_PAD_NOMINAL_Y,
    minRoadY: RIG_SHAKER_MIN_ROAD_Y,
    maxRoadY: RIG_SHAKER_MAX_ROAD_Y,
    radiusM: RIG_SHAKER_DISC_RADIUS_M,
    translucentWireframe: true,
  };
  rigGroup.add(shakerDiscMesh);

  interface Overlay {
    mesh: THREE.InstancedMesh;
    matrices: Float32Array;
    data: Float32Array;
    colors: Float32Array;
    dataAttr: THREE.InstancedBufferAttribute;
    colorAttr: THREE.InstancedBufferAttribute;
  }

  const temp: THREE.BufferGeometry[] = [];
  const mk = <T extends THREE.BufferGeometry>(g: T): T => {
    temp.push(g);
    return g;
  };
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

  const LOAD_HEAD = 0.115;
  const loadInstances: Array<{ kind: number; color: number; opacity: number; additive?: boolean }> = [];
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 0, color: 0x4be5d5, opacity: 0.84 });
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 1, color: 0x4be5d5, opacity: 0.84 });
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 2, color: 0x45d9c8, opacity: 0.24, additive: true });
  for (let i = 0; i < 4; i += 1) loadInstances.push({ kind: 3, color: 0x45d9c8, opacity: 0.34 });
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

  const TIRE_HEAD = 0.105;
  const tireInstances: Array<{ kind: number; color: number; opacity: number }> = [];
  for (let i = 0; i < 8; i += 1) tireInstances.push({ kind: i < 4 ? 0 : 1, color: 0xffc873, opacity: 0.9 });
  const tires = makeOverlay(
    'venue-tireForces',
    [kindPart(arrowShaft(0.014, 0.014 * 0.82), 0), kindPart(arrowHead(0.014, TIRE_HEAD), 1)],
    tireInstances,
    true,
    11,
  );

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

  for (const g of temp) g.dispose();
  temp.length = 0;

  let showLoads = true;
  let showTireForces = false;
  let showAeroCoP = false;
  let showCG = false;
  let disposed = false;
  const resolvedCx = new Float64Array(4);
  const resolvedCz = new Float64Array(4);
  const resolvedRoadY = new Float64Array(4);

  const applyVisibility = () => {
    rigGroup.visible = true;
    loads.mesh.visible = showLoads;
    tires.mesh.visible = showTireForces;
    cg.mesh.visible = showCG;
    aero.mesh.visible = showAeroCoP;
  };
  applyVisibility();

  const handle: VenueHandle = {
    root,

    applyView(view) {
      showLoads = Boolean(view.showLoads);
      showTireForces = Boolean(view.showTireForces);
      showAeroCoP = Boolean(view.showAeroCoP);
      showCG = Boolean(view.showCG);
      applyVisibility();
    },

    applyFrame(core, extension, dims) {
      if (disposed) return;
      const rawQw = core[O_BODY_QUAT];
      const rawQx = core[O_BODY_QUAT + 1];
      const rawQy = core[O_BODY_QUAT + 2];
      const rawQz = core[O_BODY_QUAT + 3];
      let yaw = 0;
      if (
        typeof rawQw === 'number' &&
        Number.isFinite(rawQw) &&
        typeof rawQx === 'number' &&
        Number.isFinite(rawQx) &&
        typeof rawQy === 'number' &&
        Number.isFinite(rawQy) &&
        typeof rawQz === 'number' &&
        Number.isFinite(rawQz)
      ) {
        const bqLenSq = rawQw * rawQw + rawQx * rawQx + rawQy * rawQy + rawQz * rawQz;
        if (Number.isFinite(bqLenSq) && bqLenSq > 1e-12) {
          const invBq = 1 / Math.sqrt(bqLenSq);
          const qw = rawQw * invBq;
          const qx = rawQx * invBq;
          const qy = rawQy * invBq;
          const qz = rawQz * invBq;
          const rawYaw = Math.atan2(2 * (qw * qy - qx * qz), 1 - 2 * (qy * qy + qz * qz));
          if (Number.isFinite(rawYaw)) {
            yaw = rawYaw;
          }
        }
      }
      const sy = Math.sin(yaw);
      const cy = Math.cos(yaw);

      const tf = dims && Number.isFinite(dims.trackFront) ? dims.trackFront : 1.6;
      const tr = dims && Number.isFinite(dims.trackRear) ? dims.trackRear : 1.51;
      const wb = dims && typeof dims.wheelbase === 'number' && Number.isFinite(dims.wheelbase) ? dims.wheelbase : 3.4;
      const xF = dims && typeof dims.frontAxleX === 'number' && Number.isFinite(dims.frontAxleX) ? dims.frontAxleX : wb * 0.5;
      const xR = dims && typeof dims.rearAxleX === 'number' && Number.isFinite(dims.rearAxleX) ? dims.rearAxleX : -wb * 0.5;

      let sumLoad = 0;
      let maxLoad = 1;
      for (let i = 0; i < 4; i += 1) {
        const rawL = core[O_LOAD + i];
        const l = typeof rawL === 'number' && Number.isFinite(rawL) && rawL > 0 ? rawL : 0;
        sumLoad += l;
        if (l > maxLoad) maxLoad = l;
      }
      const avgCorner = Math.max(sumLoad / 4, 1);

      for (let i = 0; i < 4; i += 1) {
        const rawCx = core[O_CONTACT + 3 * i]!;
        const rawCy = core[O_CONTACT + 3 * i + 1]!;
        const rawCz = core[O_CONTACT + 3 * i + 2]!;
        const hasContactXZ =
          Number.isFinite(rawCx) &&
          Number.isFinite(rawCz) &&
          (Math.abs(rawCx) + Math.abs(rawCz) > 1e-6);
        const front = i < 2;
        const zSign = i % 2 === 0 ? -1 : 1;
        const cx = hasContactXZ ? rawCx : (front ? xF : xR);
        const cz = hasContactXZ ? rawCz : zSign * 0.5 * (front ? tf : tr);
        const rawRoadUMm = extension[E_ROAD_U + i];
        const hasRoadU = typeof rawRoadUMm === 'number' && Number.isFinite(rawRoadUMm);
        const roadU = hasRoadU ? rawRoadUMm : 0;
        const roadY = hasRoadU ? roadU * 0.001 : Number.isFinite(rawCy) ? rawCy : 0;
        const clampedRoadY = clampNum(roadY, RIG_SHAKER_MIN_ROAD_Y, RIG_SHAKER_MAX_ROAD_Y);
        const activeFlag = Math.abs(roadU) > PAD_MIN_ROAD_U_MM ? 1 : 0;
        const discY = RIG_SHAKER_PAD_NOMINAL_Y + clampedRoadY;

        resolvedCx[i] = cx;
        resolvedCz[i] = cz;
        resolvedRoadY[i] = clampedRoadY;

        writeTRS(shakerMatrices, i, cx, discY, cz, 0, 0, 0, 1, 1, 1, 1);
        shakerPadUniforms[i]!.value.set(cx, discY, cz, activeFlag);
        shakerDataArr[i * 4] = clampedRoadY;
        shakerDataArr[i * 4 + 1] = activeFlag;
        const rawLoad = core[O_LOAD + i];
        shakerDataArr[i * 4 + 2] = clampNum(
          typeof rawLoad === 'number' && Number.isFinite(rawLoad) ? rawLoad / maxLoad : 0,
          0,
          1,
        );
        shakerDataArr[i * 4 + 3] = 0;
      }
      shakerDiscMesh.instanceMatrix.needsUpdate = true;
      shakerDataAttr.needsUpdate = true;

      if (showLoads) {
        const m = loads.matrices;
        const d = loads.data;
        for (let i = 0; i < 4; i += 1) {
          const cx = resolvedCx[i]!;
          const roadY = resolvedRoadY[i]!;
          const cz = resolvedCz[i]!;
          const rawLoad = core[O_LOAD + i];
          const load = typeof rawLoad === 'number' && Number.isFinite(rawLoad) ? rawLoad : 0;
          const front = i < 2;
          const zSign = i % 2 === 0 ? -1 : 1;
          const outward = zSign * ((front ? tf : tr) / 2 + 0.26);
          const fore = front ? 0.24 : -0.24;
          const ax = cx + cy * fore + sy * outward;
          const az = cz - sy * fore + cy * outward;
          const hueScale = clampNum(load / maxLoad, 0, 1);
          if (load > 0.5) {
            const h = clampNum((load / avgCorner) * LOAD_ARROW_REF_HEIGHT, 0, LOAD_ARROW_MAX_HEIGHT);
            const shaftLen = Math.max(0.02, h - LOAD_HEAD);
            writeTRS(m, i, ax, 0.014 + roadY, az, 0, 0, 0, 1, 1, shaftLen, 1);
            writeTRS(m, 4 + i, ax, 0.014 + roadY + shaftLen, az, 0, 0, 0, 1, 1, 1, 1);
          } else {
            writeHidden(m, i);
            writeHidden(m, 4 + i);
          }
          writeTRS(m, 8 + i, cx, 0.005 + roadY, cz, 0, 0, 0, 1, 1, 1, 1);
          d[(8 + i) * 4 + 1] = 0.14 + 0.24 * hueScale;
          const dx = ax - cx;
          const dz = az - cz;
          const len = Math.hypot(dx, dz);
          if (Number.isFinite(len) && len > 1e-5) {
            const th = Math.atan2(-dz, dx) * 0.5;
            writeTRS(m, 12 + i, cx, 0.005 + roadY, cz, 0, Math.sin(th), 0, Math.cos(th), len, 1, 1);
          } else {
            writeHidden(m, 12 + i);
          }
          d[(12 + i) * 4 + 1] = 0.2 + 0.18 * hueScale;
        }
        loads.mesh.instanceMatrix.needsUpdate = true;
        loads.dataAttr.needsUpdate = true;
      }

      if (showTireForces) {
        const m = tires.matrices;
        const d = tires.data;
        const c = tires.colors;
        for (let i = 0; i < 4; i += 1) {
          const rawFx = core[O_FX + i];
          const rawFy = core[O_FY + i];
          const fx = typeof rawFx === 'number' && Number.isFinite(rawFx) ? rawFx : 0;
          const fy = typeof rawFy === 'number' && Number.isFinite(rawFy) ? rawFy : 0;
          let wFwdX = cy;
          let wFwdZ = -sy;
          let wRightX = sy;
          let wRightZ = cy;
          const wqOff = O_WHEEL_QUAT + i * 4;
          const wqw = core[wqOff];
          const wqx = core[wqOff + 1];
          const wqy = core[wqOff + 2];
          const wqz = core[wqOff + 3];
          if (
            typeof wqw === 'number' &&
            Number.isFinite(wqw) &&
            typeof wqx === 'number' &&
            Number.isFinite(wqx) &&
            typeof wqy === 'number' &&
            Number.isFinite(wqy) &&
            typeof wqz === 'number' &&
            Number.isFinite(wqz)
          ) {
            const wqLenSq = wqw * wqw + wqx * wqx + wqy * wqy + wqz * wqz;
            if (Number.isFinite(wqLenSq) && wqLenSq > 1e-12) {
              const invLen = 1 / Math.sqrt(wqLenSq);
              const nw = wqw * invLen;
              const nx = wqx * invLen;
              const ny = wqy * invLen;
              const nz = wqz * invLen;
              let rx = 2 * (nx * nz + nw * ny);
              let rz = 1 - 2 * (nx * nx + ny * ny);
              const rLenSq = rx * rx + rz * rz;
              if (Number.isFinite(rLenSq) && rLenSq > 1e-8) {
                const invRLen = 1 / Math.sqrt(rLenSq);
                rx *= invRLen;
                rz *= invRLen;
                if (rx * sy + rz * cy < 0) {
                  rx = -rx;
                  rz = -rz;
                }
                wRightX = rx;
                wRightZ = rz;
                wFwdX = rz;
                wFwdZ = -rx;
              }
            }
          }
          const vx = fx * wFwdX + fy * wRightX;
          const vz = fx * wFwdZ + fy * wRightZ;
          const mag = Math.hypot(fx, fy);
          const rawLoad = core[O_LOAD + i];
          const load = typeof rawLoad === 'number' && Number.isFinite(rawLoad) ? rawLoad : 0;
          if (Number.isFinite(mag) && Number.isFinite(vx) && Number.isFinite(vz) && mag > 25 && load > 0.5) {
            const len = clampNum((mag / avgCorner) * 0.52, 0.14, 1.45);
            const shaftLen = Math.max(0.03, len - TIRE_HEAD);
            const dx = vx / mag;
            const dz = vz / mag;
            const cx = resolvedCx[i]!;
            const roadY = resolvedRoadY[i]!;
            const cz = resolvedCz[i]!;
            const qxx = dz * SQRT_HALF;
            const qzz = -dx * SQRT_HALF;
            writeTRS(m, i, cx, 0.016 + roadY, cz, qxx, 0, qzz, SQRT_HALF, 1, shaftLen, 1);
            writeTRS(m, 4 + i, cx + dx * shaftLen, 0.016 + roadY, cz + dz * shaftLen, qxx, 0, qzz, SQRT_HALF, 1, 1, 1);
            const rawStatus = core[O_STATUS + i];
            const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : 0;
            const rawUsage = core[O_USAGE + i];
            const usage = typeof rawUsage === 'number' && Number.isFinite(rawUsage) ? rawUsage : 0;
            const sat = usage >= 0.85 || status === 2 || status === 3 || status === 4;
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

      if (showCG) {
        const m = cg.matrices;
        const gx = extension[E_CG];
        const gy = extension[E_CG + 1];
        const gz = extension[E_CG + 2];
        const px = extension[E_PROJ];
        const py = extension[E_PROJ + 1];
        const pz = extension[E_PROJ + 2];
        const cgFinite =
          typeof gx === 'number' &&
          Number.isFinite(gx) &&
          typeof gy === 'number' &&
          Number.isFinite(gy) &&
          typeof gz === 'number' &&
          Number.isFinite(gz);
        const projFinite =
          typeof px === 'number' &&
          Number.isFinite(px) &&
          typeof py === 'number' &&
          Number.isFinite(py) &&
          typeof pz === 'number' &&
          Number.isFinite(pz);
        if (cgFinite) {
          writeTRS(m, 0, gx, gy, gz, 0, 0, 0, 1, 1, 1, 1);
          writeTRS(m, 1, gx, gy, gz, 0, 0, 0, 1, 1, 1, 1);
        } else {
          writeHidden(m, 0);
          writeHidden(m, 1);
        }
        if (cgFinite && projFinite) {
          const lx = px - gx;
          const ly = py - gy;
          const lz = pz - gz;
          const ll = Math.hypot(lx, ly, lz);
          if (Number.isFinite(ll) && ll > 1e-5) {
            const ux = lx / ll;
            const uy = ly / ll;
            const uz = lz / ll;
            let qx2 = uz;
            let qz2 = -ux;
            let qw2 = 1 + uy;
            if (qw2 < 1e-6) {
              qx2 = 1;
              qz2 = 0;
              qw2 = 0;
            } else {
              const n = Math.hypot(qx2, qz2, qw2);
              if (Number.isFinite(n) && n > 1e-12) {
                qx2 /= n;
                qz2 /= n;
                qw2 /= n;
              } else {
                qx2 = 0;
                qz2 = 0;
                qw2 = 1;
              }
            }
            writeTRS(m, 2, gx, gy, gz, qx2, 0, qz2, qw2, 1, ll, 1);
          } else {
            writeHidden(m, 2);
          }
        } else {
          writeHidden(m, 2);
        }
        if (projFinite) {
          writeTRS(m, 3, px, py + 0.004, pz, 0, 0, 0, 1, 1, 1, 1);
          writeTRS(m, 4, px, py + 0.004, pz, 0, 0, 0, 1, 1, 1, 1);
        } else {
          writeHidden(m, 3);
          writeHidden(m, 4);
        }
        cg.mesh.instanceMatrix.needsUpdate = true;
      }

      if (showAeroCoP) {
        const m = aero.matrices;
        const ax = extension[E_COP];
        const ay = extension[E_COP + 1];
        const az = extension[E_COP + 2];
        const copFinite =
          typeof ax === 'number' &&
          Number.isFinite(ax) &&
          typeof ay === 'number' &&
          Number.isFinite(ay) &&
          typeof az === 'number' &&
          Number.isFinite(az);
        if (copFinite) {
          writeTRS(m, 0, ax, ay, az, 0, 0, 0, 1, 1, 1, 1);
          writeTRS(m, 1, ax, ay, az, 0, 0, 0, 1, 1, 1, 1);
          const rawDownforce = core[O_DOWNFORCE];
          const downforce =
            typeof rawDownforce === 'number' && Number.isFinite(rawDownforce) ? rawDownforce : 0;
          if (downforce > 15) {
            const len = clampNum((downforce / Math.max(sumLoad, 1)) * 0.72, 0.22, 1.55);
            const shaftLen = Math.max(0.04, len - AERO_HEAD);
            const topY = ay + len + 0.62;
            writeTRS(m, 2, ax, topY, az, 1, 0, 0, 0, 1, shaftLen, 1);
            writeTRS(m, 3, ax, topY - shaftLen, az, 1, 0, 0, 0, 1, 1, 1);
          } else {
            writeHidden(m, 2);
            writeHidden(m, 3);
          }
        } else {
          writeHidden(m, 0);
          writeHidden(m, 1);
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
        'venue-grid-datum': meshDraws(gridDatumMesh),
        'venue-shaker-discs': meshDraws(shakerDiscMesh),
        'venue-loads': meshDraws(loads.mesh),
        'venue-tireForces': meshDraws(tires.mesh),
        'venue-cg': meshDraws(cg.mesh),
        'venue-aeroCoP': meshDraws(aero.mesh),
      };
      const rigTotal = countGroup(rigGroup) + overlaysMax;
      return {
        rig: rigTotal,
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
      shakerDiscMesh.dispose();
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
