/**
 * carGeometry.ts — R3-2 one-time (build-time) geometry kit for the car assembly.
 *
 * Everything here runs ONCE at `createCar` time (never on dimension / frame updates):
 *  - `mergeParts` merges many small primitives into a single BufferGeometry with per-vertex attributes
 *    (`aZone`, `aWeight`, colors, side/corner/rotation tags) so whole sub-assemblies draw in ONE draw call.
 *  - procedural (non-GLB) body parts expressed in REFERENCE (L = 3.40 m) metric coordinates + the deformation
 *    zone they follow (the shader deforms them with the same zone math as the GLB shells).
 *  - wheel-local geometry (tyre/rim/rotor/upright kit) built at reference radius/width; per-wheel R / width are
 *    applied through InstancedMesh matrices (no geometry rebuild on dimension change).
 *
 * No Raycaster is used anywhere in this file.
 */
import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CatmullRomCurve3,
  CylinderGeometry,
  Euler,
  ExtrudeGeometry,
  LatheGeometry,
  Matrix4,
  PlaneGeometry,
  Quaternion,
  RingGeometry,
  Shape,
  SphereGeometry,
  TorusGeometry,
  TubeGeometry,
  Vector2,
  Vector3,
} from 'three/webgpu';
import type { GeometryTier } from '@fs01/protocol';
import { REF_DIMS, ZONE } from './shaders/bodyDeform';

/**
 * Builds a CNC-chamfered rectangular block centered at origin matching `BoxGeometry(w, h, d)`
 * outer dimensions, using rounded-corner extrusion with smooth edge bevels.
 */
export function buildChamferedBoxGeometry(
  width: number,
  height: number,
  depth: number,
  bevel = 0.002,
  bevelSegments = 2,
): BufferGeometry {
  const b = Math.min(bevel, width * 0.22, height * 0.22, depth * 0.22);
  const hw = Math.max(1e-4, width * 0.5 - b);
  const hh = Math.max(1e-4, height * 0.5 - b);
  const r = Math.min(b, hw * 0.6, hh * 0.6);
  const s = new Shape();
  s.moveTo(-hw + r, -hh);
  s.lineTo(hw - r, -hh);
  s.quadraticCurveTo(hw, -hh, hw, -hh + r);
  s.lineTo(hw, hh - r);
  s.quadraticCurveTo(hw, hh, hw - r, hh);
  s.lineTo(-hw + r, hh);
  s.quadraticCurveTo(-hw, hh, -hw, hh - r);
  s.lineTo(-hw, -hh + r);
  s.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  const innerDepth = Math.max(1e-4, depth - 2 * b);
  const g = new ExtrudeGeometry(s, {
    depth: innerDepth,
    bevelEnabled: true,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments,
    curveSegments: 4,
    steps: 1,
  });
  g.translate(0, 0, -innerDepth * 0.5);
  return g;
}

/**
 * Builds a CNC-chamfered hexagonal nut aligned along +Z (for center-lock wheel nuts & clamp fasteners).
 */
export function buildCncHexNutGeometry(
  outerRadius: number,
  height: number,
  bevel = 0.0018,
  bevelSegments = 2,
): BufferGeometry {
  const b = Math.min(bevel, outerRadius * 0.2, height * 0.25);
  const r = Math.max(1e-4, outerRadius - b);
  const hex = new Shape();
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2;
    const px = Math.cos(a) * r;
    const py = Math.sin(a) * r;
    if (i === 0) hex.moveTo(px, py);
    else hex.lineTo(px, py);
  }
  hex.closePath();
  const innerH = Math.max(1e-4, height - 2 * b);
  const g = new ExtrudeGeometry(hex, {
    depth: innerH,
    bevelEnabled: true,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments,
    steps: 1,
  });
  g.translate(0, 0, -innerH * 0.5);
  return g;
}

export const REF_WHEEL = Object.freeze({
  R: 0.355,
  halfWFront: 0.14,
  halfWRear: 0.1875,
  rimRatio: 0.652,
});

/** Per-vertex attribute sizes understood by `mergeParts`. */
export const ATTR_SIZE: Readonly<Record<string, number>> = Object.freeze({
  aZone: 1,
  aWeight: 1,
  aSide: 1,
  aCorner: 1,
  aRot: 1,
  aTint: 1,
  aBand: 1,
  aPivot: 3,
  aUvClamp: 4,
  color: 3,
});

export type AttrValue = number | readonly number[];

export interface PartSpec {
  readonly geometry: BufferGeometry;
  readonly matrix?: Matrix4;
  /** sRGB hex or linear rgb triple (written to the `color` attribute when schema has it). */
  readonly color?: number | readonly [number, number, number];
  readonly attrs?: Readonly<Record<string, AttrValue>>;
  /** Per-vertex callbacks (rare): set attribute from position (after matrix) */
  readonly perVertex?: (name: string, x: number, y: number, z: number, i: number) => AttrValue | undefined;
}

const tmpV = new Vector3();
const tmpN = new Vector3();
const tmpT = new Vector3();

const hexToLinear = (hex: number): [number, number, number] => {
  const f = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return [f((hex >> 16) & 255), f((hex >> 8) & 255), f(hex & 255)];
};

export function linearColor(color: number | readonly [number, number, number]): [number, number, number] {
  return typeof color === 'number' ? hexToLinear(color) : [color[0], color[1], color[2]];
}

/** Pick any vector orthogonal to `n` (tangent surrogate for parts that never use a normal map). */
export function orthoTangent(nx: number, ny: number, nz: number): [number, number, number] {
  const ax = Math.abs(ny) < 0.9 ? 0 : 1;
  const ay = Math.abs(ny) < 0.9 ? 1 : 0;
  // t = normalize(a x n)
  const tx = ay * nz;
  const ty = -ax * nz;
  const tz = ax * ny - ay * nx;
  const len = Math.hypot(tx, ty, tz) || 1;
  return [tx / len, ty / len, tz / len];
}

/**
 * Merge parts into ONE indexed geometry with attributes: position(f32 metric), normal, tangent(vec4), uv, and the
 * schema attributes (default 0 when a part omits them). Returns a freshly allocated geometry.
 */
export function mergeParts(
  parts: readonly PartSpec[],
  schema: readonly string[] = [],
  disposeInputs = false,
): BufferGeometry {
  let vertexCount = 0;
  let indexCount = 0;
  for (const p of parts) {
    vertexCount += p.geometry.getAttribute('position').count;
    indexCount += p.geometry.index ? p.geometry.index.count : p.geometry.getAttribute('position').count;
  }
  const position = new Float32Array(vertexCount * 3);
  const normal = new Float32Array(vertexCount * 3);
  const tangent = new Float32Array(vertexCount * 4);
  const uv = new Float32Array(vertexCount * 2);
  const extra: Record<string, Float32Array> = {};
  for (const name of schema) extra[name] = new Float32Array(vertexCount * (ATTR_SIZE[name] ?? 1));
  const index = new Uint32Array(indexCount);
  const m = new Matrix4();
  const nm = new Matrix4();
  let vOff = 0;
  let iOff = 0;
  for (const p of parts) {
    const g = p.geometry;
    const pos = g.getAttribute('position');
    const nor = g.getAttribute('normal');
    const tex = g.getAttribute('uv');
    const tan = g.getAttribute('tangent');
    m.copy(p.matrix ?? new Matrix4());
    nm.copy(m).invert().transpose();
    const rgb = p.color !== undefined ? linearColor(p.color) : null;
    for (let i = 0; i < pos.count; i += 1) {
      tmpV.fromBufferAttribute(pos, i).applyMatrix4(m);
      position[(vOff + i) * 3] = tmpV.x;
      position[(vOff + i) * 3 + 1] = tmpV.y;
      position[(vOff + i) * 3 + 2] = tmpV.z;
      if (nor) {
        tmpN.fromBufferAttribute(nor, i).applyMatrix4(nm).normalize();
      } else {
        tmpN.set(0, 1, 0);
      }
      normal[(vOff + i) * 3] = tmpN.x;
      normal[(vOff + i) * 3 + 1] = tmpN.y;
      normal[(vOff + i) * 3 + 2] = tmpN.z;
      if (tan) {
        tmpT.set(tan.getX(i), tan.getY(i), tan.getZ(i)).transformDirection(m);
        tangent[(vOff + i) * 4] = tmpT.x;
        tangent[(vOff + i) * 4 + 1] = tmpT.y;
        tangent[(vOff + i) * 4 + 2] = tmpT.z;
        tangent[(vOff + i) * 4 + 3] = tan.itemSize > 3 ? tan.getW(i) : 1;
      } else {
        const t = orthoTangent(tmpN.x, tmpN.y, tmpN.z);
        tangent[(vOff + i) * 4] = t[0];
        tangent[(vOff + i) * 4 + 1] = t[1];
        tangent[(vOff + i) * 4 + 2] = t[2];
        tangent[(vOff + i) * 4 + 3] = 1;
      }
      if (tex) {
        uv[(vOff + i) * 2] = tex.getX(i);
        uv[(vOff + i) * 2 + 1] = tex.getY(i);
      }
      for (const name of schema) {
        const size = ATTR_SIZE[name] ?? 1;
        const dst = extra[name] as Float32Array;
        let value: AttrValue | undefined = p.perVertex?.(name, tmpV.x, tmpV.y, tmpV.z, i);
        if (value === undefined) value = p.attrs?.[name];
        if (name === 'color' && value === undefined && rgb) value = rgb;
        if (value === undefined) continue;
        if (typeof value === 'number') {
          for (let k = 0; k < size; k += 1) dst[(vOff + i) * size + k] = value;
        } else {
          for (let k = 0; k < size; k += 1) dst[(vOff + i) * size + k] = value[k] ?? 0;
        }
      }
    }
    if (g.index) {
      for (let i = 0; i < g.index.count; i += 1) index[iOff + i] = g.index.getX(i) + vOff;
      iOff += g.index.count;
    } else {
      for (let i = 0; i < pos.count; i += 1) index[iOff + i] = vOff + i;
      iOff += pos.count;
    }
    vOff += pos.count;
  }
  const out = new BufferGeometry();
  out.setAttribute('position', new BufferAttribute(position, 3));
  out.setAttribute('normal', new BufferAttribute(normal, 3));
  out.setAttribute('tangent', new BufferAttribute(tangent, 4));
  out.setAttribute('uv', new BufferAttribute(uv, 2));
  for (const name of schema) out.setAttribute(name, new BufferAttribute(extra[name] as Float32Array, ATTR_SIZE[name] ?? 1));
  out.setIndex(new BufferAttribute(index, 1));
  out.computeBoundingSphere();
  out.computeBoundingBox();
  if (disposeInputs) {
    const disposed = new Set<BufferGeometry>();
    for (const p of parts) {
      if (!disposed.has(p.geometry)) {
        disposed.add(p.geometry);
        p.geometry.dispose();
      }
    }
  }
  return out;
}

export const M = (x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx): Matrix4 => {
  const q = new Quaternion().setFromEuler(new Euler(rx, ry, rz, 'XYZ'));
  return new Matrix4().compose(new Vector3(x, y, z), q, new Vector3(sx, sy, sz));
};

/* ---------------------------------------------------------------------------------------- */
/* Airfoil / flap geometry                                                                  */
/* ---------------------------------------------------------------------------------------- */

const airfoilYt = (u: number, thickness: number): number =>
  Math.max(
    0.0007,
    0.5 * thickness * (2.969 * Math.sqrt(Math.max(0, u)) - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u ** 4),
  );
const airfoilYc = (u: number, chord: number, camber: number): number => -camber * chord * 4 * u * (1 - u) * (1 - 0.15 * u);

export interface FlapSpec {
  readonly zFrom: number;
  readonly zTo: number;
  readonly spanSegs?: number;
  readonly profileSegs?: number;
  readonly chordFrom: number;
  readonly chordTo: number;
  readonly thickness: number;
  readonly camber: number;
  readonly pitch?: number;
  readonly capStart?: boolean;
  readonly capEnd?: boolean;
  /** x offset (LE) as a function of span fraction t in [0,1] (flap-local). */
  readonly xOffset: (t: number) => number;
  readonly yOffset: (t: number) => number;
}

/**
 * Watertight cambered swept airfoil in flap-local space (LE at x = 0, chord toward -x),
 * outward normals and closed end-caps (matches legacy `makeSweptAirfoilGeometry`).
 */
export function makeFlapGeometry(spec: FlapSpec): BufferGeometry {
  const spanSegs = spec.spanSegs ?? 10;
  const halfSegs = Math.max(4, Math.floor((spec.profileSegs ?? 22) / 2));
  const ringVerts = halfSegs * 2 + 1;
  const pitch = spec.pitch ?? 0;
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];

  const sections: { x: number; y: number; z: number; chord: number }[] = [];
  for (let s = 0; s <= spanSegs; s += 1) {
    const t = s / spanSegs;
    sections.push({
      x: spec.xOffset(t),
      y: spec.yOffset(t),
      z: spec.zFrom + (spec.zTo - spec.zFrom) * t,
      chord: spec.chordFrom + (spec.chordTo - spec.chordFrom) * t,
    });
  }
  const flip = spec.zTo < spec.zFrom;

  const evalPt = (sec: { x: number; y: number; z: number; chord: number }, j: number): [number, number, number] => {
    const isUpper = j <= halfSegs;
    const phase = isUpper ? 1 - j / halfSegs : (j - halfSegs) / halfSegs;
    const u = 0.5 * (1 - Math.cos(phase * Math.PI));
    const yt = airfoilYt(u, spec.thickness);
    const yc = airfoilYc(u, sec.chord, spec.camber);
    const lx = -u * sec.chord;
    const ly = yc + (isUpper ? yt : -yt);
    const rx = lx * cp - ly * sp;
    const ry = lx * sp + ly * cp;
    return [sec.x + rx, sec.y + ry, sec.z];
  };

  for (let s = 0; s <= spanSegs; s += 1) {
    const sec = sections[s]!;
    for (let j = 0; j < ringVerts; j += 1) {
      const [px, py, pz] = evalPt(sec, j);
      positions.push(px, py, pz);
      uvs.push((j / (ringVerts - 1)) * sec.chord * 4.0, pz * 2.2);
    }
  }

  for (let s = 0; s < spanSegs; s += 1) {
    for (let j = 0; j < ringVerts - 1; j += 1) {
      const a = s * ringVerts + j;
      const an = a + 1;
      const b = (s + 1) * ringVerts + j;
      const bn = b + 1;
      if (flip) indices.push(a, bn, b, a, an, bn);
      else indices.push(a, b, bn, a, bn, an);
    }
    const aTE = s * ringVerts + (ringVerts - 1);
    const anTE = s * ringVerts;
    const bTE = (s + 1) * ringVerts + (ringVerts - 1);
    const bnTE = (s + 1) * ringVerts;
    if (flip) indices.push(aTE, bnTE, bTE, aTE, anTE, bnTE);
    else indices.push(aTE, bTE, bnTE, aTE, bnTE, anTE);
  }

  const addCap = (sIdx: number, outwardPlusZ: boolean): void => {
    const sec = sections[sIdx]!;
    const base = positions.length / 3;
    for (let j = 0; j < ringVerts; j += 1) {
      const [px, py, pz] = evalPt(sec, j);
      positions.push(px, py, pz);
      uvs.push(px * 2.2, py * 2.2);
    }
    for (let k = 0; k < halfSegs; k += 1) {
      const topA = base + k;
      const topB = base + k + 1;
      const botA = base + (ringVerts - 1 - k);
      const botB = base + (ringVerts - 2 - k);
      if (outwardPlusZ) {
        indices.push(topA, botA, topB);
        if (k < halfSegs - 1) indices.push(topB, botA, botB);
      } else {
        indices.push(topA, topB, botA);
        if (k < halfSegs - 1) indices.push(topB, botB, botA);
      }
    }
  };
  if (spec.capStart !== false) addCap(0, flip);
  if (spec.capEnd !== false) addCap(spanSegs, !flip);

  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

/** Exact watertight active rear-wing upper flap geometry (`rear-wing-flap2` local space). */
export function buildRearWingFlap2Geometry(): BufferGeometry {
  return makeFlapGeometry({
    zFrom: -0.511,
    zTo: 0.511,
    spanSegs: 18,
    profileSegs: 18,
    chordFrom: 0.124,
    chordTo: 0.124,
    thickness: 0.011,
    camber: 0.052,
    xOffset: (t) => {
      const u = 2 * t - 1;
      return 0.008 * u * u;
    },
    yOffset: (t) => {
      const u = 2 * t - 1;
      return 0.008 * u * u;
    },
  });
}

/* ---------------------------------------------------------------------------------------- */
/* Procedural body parts (reference coordinates; zone = deformation zone that moves them)    */
/* ---------------------------------------------------------------------------------------- */

export interface ProceduralBodyPart {
  readonly geometry: BufferGeometry;
  readonly zone: number;
  readonly color: number;
}

const box = (w: number, h: number, d: number, x: number, y: number, z: number, segsX = 1): BufferGeometry => {
  const g = new BoxGeometry(w, h, d, segsX, 1, 1);
  g.translate(x, y, z);
  return g;
};

/** Front-axle relative cockpit coordinate (xCockpit = xF - 1.700). */
const X_COCKPIT = 0;
const X_AIRBOX = REF_DIMS.xF - 2.06;

/** Reference-space pivot for the rotating butterfly steering wheel assembly (shifts with dFront). */
export const STEERING_WHEEL_PIVOT: readonly [number, number, number] = Object.freeze([X_COCKPIT + 0.3, 0.562, 0]);

/**
 * Shadow-casting structural procedural body parts: Halo, helmet & visor, mirrors, T-cam,
 * exhaust, active aero pod, and all 4 active aero flaps (with rear span camber, Gurney & teal accent).
 */
export function buildProceduralShadowBodyParts(): ProceduralBodyPart[] {
  const parts: ProceduralBodyPart[] = [];
  const add = (geometry: BufferGeometry, zone: number, color: number): void => {
    parts.push({ geometry, zone, color });
  };

  // Halo hoop + pillar.
  const hoop: Vector3[] = [];
  const nCtrl = 24;
  for (let i = 0; i <= nCtrl; i += 1) {
    const s = (i / nCtrl) * 2 - 1;
    const u = Math.abs(s);
    const sgn = s < 0 ? -1 : 1;
    const ang = u * Math.PI * 0.805;
    hoop.push(
      new Vector3(
        X_COCKPIT - 0.015 + 0.418 * Math.cos(ang),
        0.848 + 0.014 * Math.sin(Math.min(u / 0.65, 1) * Math.PI) - 0.196 * Math.pow(Math.max(0, (u - 0.5) / 0.5), 2.15),
        sgn * (0.308 * Math.sin(ang) + 0.036 * u * u),
      ),
    );
  }
  add(new TubeGeometry(new CatmullRomCurve3(hoop), 64, 0.019, 10, false), ZONE.front, 0x12161e);
  add(
    new TubeGeometry(
      new CatmullRomCurve3([
        new Vector3(X_COCKPIT + 0.468, 0.612, 0),
        new Vector3(X_COCKPIT + 0.436, 0.742, 0),
        new Vector3(X_COCKPIT + 0.403, 0.848, 0),
      ]),
      10,
      0.017,
      8,
      false,
    ),
    ZONE.front,
    0x12161e,
  );

  // Bell-style helmet + visor, mirrors, T-cam.
  const helmet = new SphereGeometry(1, 24, 16);
  helmet.applyMatrix4(M(X_COCKPIT - 0.055, 0.728, 0, 0, 0, 0, 0.123, 0.117, 0.103));
  add(helmet, ZONE.front, 0xe8edf0);
  const visor = new SphereGeometry(1, 16, 10, 0, Math.PI * 2, Math.PI * 0.3, Math.PI * 0.25);
  visor.applyMatrix4(M(X_COCKPIT - 0.055 + 0.015, 0.735, 0, 0, 0, 0, 0.128, 0.122, 0.108));
  add(visor, ZONE.front, 0x30485c);
  for (const sign of [-1, 1]) {
    add(box(0.07, 0.025, 0.12, X_COCKPIT + 0.38, 0.688, sign * 0.48), ZONE.front, 0x101a2c);
    add(box(0.03, 0.012, 0.24, X_COCKPIT + 0.33, 0.64, sign * 0.36), ZONE.front, 0x171c24);
    add(box(0.088, 0.025, 0.025, X_AIRBOX - 0.06 + 0.005, 1.024, sign * 0.112), ZONE.front, sign > 0 ? 0xf5d547 : 0x171c24);
  }
  add(box(0.07, 0.074, 0.236, X_AIRBOX - 0.06, 1.0, 0), ZONE.front, 0x171c24);

  // Rear: exhaust, active aero pod.
  const pipe = new CylinderGeometry(0.051, 0.051, 0.16, 28, 1, true);
  pipe.rotateZ(Math.PI / 2);
  pipe.translate(REF_DIMS.xR - 0.4, 0.485, 0);
  add(pipe, ZONE.rear, 0x6a5d52);
  const pod = new SphereGeometry(1, 16, 10);
  pod.applyMatrix4(M(REF_DIMS.xR - 0.42, 0.838, 0, 0, 0, -0.1, 0.105, 0.029, 0.022));
  add(pod, ZONE.rear, 0x171c24);

  // Active flaps (flap-local geometry; the deformer applies pivot, aero rotation and span scale).
  const frontFlapZ: [number, number] = [0.13, 0.654];
  for (const sign of [1, -1]) {
    add(
      makeFlapGeometry({
        zFrom: sign * frontFlapZ[0],
        zTo: sign * frontFlapZ[1],
        chordFrom: 0.135,
        chordTo: 0.106,
        thickness: 0.0115,
        camber: 0.055,
        xOffset: (t) => -0.14 * Math.pow(t, 1.08),
        yOffset: (t) => 0.032 * Math.pow(t, 1.15) + 0.004 * Math.sin(t * Math.PI),
      }),
      ZONE.frontFlap1,
      0x161c26,
    );
    add(
      makeFlapGeometry({
        zFrom: sign * (frontFlapZ[0] + 0.005),
        zTo: sign * (frontFlapZ[1] - 0.004),
        chordFrom: 0.118,
        chordTo: 0.088,
        thickness: 0.01,
        camber: 0.055,
        xOffset: (t) => -0.105 * Math.pow(t, 1.08),
        yOffset: (t) => 0.038 * Math.pow(t, 1.15) + 0.004 * Math.sin(t * Math.PI),
      }),
      ZONE.frontFlap2,
      0x161c26,
    );
  }
  // 2026 Active Rear Wing Flap 1 (middle element, matches src/js/20-car.js:3509-3524).
  add(
    makeFlapGeometry({
      zFrom: -0.514,
      zTo: 0.514,
      spanSegs: 18,
      profileSegs: 18,
      chordFrom: 0.145,
      chordTo: 0.145,
      thickness: 0.013,
      camber: 0.055,
      xOffset: (t) => {
        const u = 2 * t - 1;
        return 0.012 * u * u;
      },
      yOffset: (t) => {
        const u = 2 * t - 1;
        return 0.016 * u * u;
      },
    }),
    ZONE.rearFlap1,
    0x161c26,
  );
  // 2026 Active Rear Wing Flap 2 (upper element, matches src/js/20-car.js:3533-3548).
  add(buildRearWingFlap2Geometry(), ZONE.rearWingFlap2Local, 0x161c26);
  // Signal Vermilion trailing-edge Gurney strip on flap2 (matches src/js/20-car.js:3552-3567).
  add(
    makeFlapGeometry({
      zFrom: -(0.511 - 0.008),
      zTo: 0.511 - 0.008,
      spanSegs: 14,
      profileSegs: 8,
      chordFrom: 0.014,
      chordTo: 0.014,
      thickness: 0.005,
      camber: 0,
      pitch: -0.38,
      xOffset: (t) => {
        const u = 2 * t - 1;
        return -0.112 + 0.008 * u * u;
      },
      yOffset: (t) => {
        const u = 2 * t - 1;
        return 0.008 * u * u + 0.006;
      },
    }),
    ZONE.rearWingFlap2Local,
    0xe53325,
  );
  // Electric Ice Teal active-aero pinstripe ahead of the Gurney lip (matches src/js/20-car.js:3571-3586).
  add(
    makeFlapGeometry({
      zFrom: -(0.511 - 0.014),
      zTo: 0.511 - 0.014,
      spanSegs: 14,
      profileSegs: 8,
      chordFrom: 0.011,
      chordTo: 0.011,
      thickness: 0.003,
      camber: 0,
      pitch: -0.18,
      xOffset: (t) => {
        const u = 2 * t - 1;
        return -0.095 + 0.008 * u * u;
      },
      yOffset: (t) => {
        const u = 2 * t - 1;
        return 0.008 * u * u + 0.005;
      },
    }),
    ZONE.rearWingFlap2Local,
    0x0ec4b2,
  );
  return parts;
}

/** Non-shadow accent procedural parts (plank, titanium skid blocks, rain light, endplate LEDs). */
export function buildProceduralAccentBodyParts(): ProceduralBodyPart[] {
  const parts: ProceduralBodyPart[] = [];
  const add = (geometry: BufferGeometry, zone: number, color: number): void => {
    parts.push({ geometry, zone, color });
  };

  add(box(0.06, 0.05, 0.1, X_AIRBOX - 0.02, 0.9, 0), ZONE.front, 0x06080c);

  // Floor plank + 4 titanium skid plates (all in ZONE.bridge).
  add(box(2.55, 0.008, 0.29, (REF_DIMS.xF - 0.45 + (REF_DIMS.xR + 0.4)) * 0.5, 0.036, 0, 40), ZONE.bridge, 0x5c4a35);
  for (const sx of [REF_DIMS.xF - 0.56, REF_DIMS.xF - 1.38, REF_DIMS.xR + 1.12, REF_DIMS.xR + 0.5]) {
    add(box(0.11, 0.004, 0.14, sx, 0.031, 0, 2), ZONE.bridge, 0x9ca7b3);
  }

  // Rear rain light + endplate LEDs (rearSpan zone).
  add(box(0.014, 0.088, 0.062, REF_DIMS.xR - 0.57, 0.38, 0), ZONE.rear, 0x0d0f14);
  add(box(0.007, 0.074, 0.048, REF_DIMS.xR - 0.575, 0.38, 0), ZONE.rear, 0xff2a1a);
  for (const sign of [-1, 1]) {
    add(box(0.01, 0.175, 0.01, REF_DIMS.xR - 0.721, 0.69, sign * 0.522), ZONE.rearSpan, 0xff2a1a);
  }
  return parts;
}

export function buildProceduralBodyParts(): ProceduralBodyPart[] {
  return [...buildProceduralShadowBodyParts(), ...buildProceduralAccentBodyParts()];
}

/**
 * Standalone butterfly steering wheel assembly in local coordinates centered on the steering column axis.
 * `aBand = 1` selects the `-X`-facing OLED screen (top-left KTX2 V-flipped UVs); `aBand = 0` uses vertex color.
 */
export function buildSteeringWheelGeometry(tier: GeometryTier = 'standard'): BufferGeometry {
  const hi = tier === 'highPoly';
  const parts: PartSpec[] = [];
  const shape = new Shape();
  shape.moveTo(-0.132, 0.048);
  shape.quadraticCurveTo(-0.105, 0.074, -0.055, 0.072);
  shape.quadraticCurveTo(0, 0.062, 0.055, 0.072);
  shape.quadraticCurveTo(0.105, 0.074, 0.132, 0.048);
  shape.quadraticCurveTo(0.142, 0.0, 0.128, -0.056);
  shape.quadraticCurveTo(0.092, -0.074, 0.052, -0.062);
  shape.quadraticCurveTo(0, -0.048, -0.052, -0.062);
  shape.quadraticCurveTo(-0.092, -0.074, -0.128, -0.056);
  shape.quadraticCurveTo(-0.142, 0.0, -0.132, 0.048);
  shape.closePath();

  const plate = new ExtrudeGeometry(shape, {
    depth: 0.018,
    bevelEnabled: true,
    bevelSize: 0.003,
    bevelThickness: 0.003,
    bevelSegments: hi ? 4 : 2,
    curveSegments: hi ? 24 : 10,
  });
  plate.translate(0, 0, -0.009);
  plate.rotateY(Math.PI / 2);
  parts.push({ geometry: plate, color: 0x171c24, attrs: { aBand: 0 } });

  for (const sign of [-1, 1]) {
    const grip = new CylinderGeometry(0.013, 0.013, 0.108, hi ? 32 : 10);
    grip.translate(-0.004, 0, sign * 0.128);
    parts.push({ geometry: grip, color: 0x12161d, attrs: { aBand: 0 } });

    const paddle = hi
      ? buildChamferedBoxGeometry(0.01, 0.026, 0.064, 0.0018, 2)
      : new BoxGeometry(0.01, 0.026, 0.064);
    paddle.translate(0.018, 0.014, sign * 0.072);
    parts.push({ geometry: paddle, color: 0x222832, attrs: { aBand: 0 } });
  }

  const addDial = (y: number, z: number, r: number, color: number): void => {
    const dial = new CylinderGeometry(r, r * 1.08, 0.009, hi ? 28 : 10);
    dial.rotateZ(Math.PI / 2);
    dial.translate(-0.015, y, z);
    parts.push({ geometry: dial, color, attrs: { aBand: 0 } });
  };
  addDial(-0.026, -0.036, 0.0095, 0xe53325);
  addDial(0.036, -0.074, 0.0065, 0xe53325);
  addDial(0.012, 0.074, 0.0065, 0xe53325);
  addDial(-0.026, 0.0, 0.01, 0x0ec4b2);
  addDial(-0.026, 0.036, 0.0095, 0x0ec4b2);
  addDial(0.036, 0.074, 0.0065, 0x0ec4b2);
  addDial(0.012, -0.074, 0.0065, 0x0ec4b2);

  // Telemetry OLED screen facing -X toward the driver (top-left KTX2: v' = 1 - v).
  const oled = new PlaneGeometry(0.092, 0.046);
  const ouv = oled.getAttribute('uv');
  for (let i = 0; i < ouv.count; i += 1) ouv.setXY(i, ouv.getX(i), 1 - ouv.getY(i));
  oled.rotateY(-Math.PI / 2);
  oled.translate(-0.0135, 0.022, 0);
  parts.push({ geometry: oled, color: 0xffffff, attrs: { aBand: 1 } });

  const merged = mergeParts(parts, ['color', 'aBand']);
  for (const p of parts) p.geometry.dispose();
  return merged;
}

/** Left & right slanted sidepod radiator cores (`ZONE.front`, top-left KTX2 V-flipped UVs). */
export function buildRadiatorCoreGeometry(): BufferGeometry {
  const parts: PartSpec[] = [];
  for (const sign of [-1, 1]) {
    const plane = new PlaneGeometry(0.295, 0.168);
    const puv = plane.getAttribute('uv');
    for (let i = 0; i < puv.count; i += 1) puv.setXY(i, puv.getX(i), 1 - puv.getY(i));
    plane.rotateY(Math.PI / 2);
    const q = new Quaternion().setFromEuler(new Euler(0, -sign * 0.31, -0.26, 'YXZ'));
    const mat = new Matrix4().compose(new Vector3(REF_DIMS.xF - 1.34, 0.445, sign * 0.426), q, new Vector3(1, 1, 1));
    parts.push({
      geometry: plane,
      matrix: mat,
      color: 0x8a95a3,
      attrs: { aZone: ZONE.front, aWeight: 0 },
    });
  }
  const merged = mergeParts(parts, ['aZone', 'aWeight', 'color']);
  for (const p of parts) p.geometry.dispose();
  return merged;
}

/** Ribbed rubber CV boot with steel end collars (length 0.11 m, radius 0.034 m along local Y). */
export function buildCvBootGeometry(
  length = 0.11,
  radius = 0.034,
  tier: GeometryTier = 'standard',
): BufferGeometry {
  const hi = tier === 'highPoly';
  const parts: PartSpec[] = [];
  const tube = new CylinderGeometry(radius * 0.78, radius * 0.78, length, hi ? 48 : 14, 1, false);
  parts.push({ geometry: tube, color: 0x16191f });
  for (let i = -1; i <= 1; i += 1) {
    const rib = new TorusGeometry(radius * 0.82, radius * 0.22, hi ? 16 : 8, hi ? 48 : 16);
    rib.rotateX(Math.PI / 2);
    rib.translate(0, i * length * 0.28, 0);
    parts.push({ geometry: rib, color: 0x191d24 });
  }
  for (const sign of [-1, 1]) {
    const collar = new TorusGeometry(radius * 0.78, radius * 0.1, hi ? 12 : 6, hi ? 48 : 16);
    collar.rotateX(Math.PI / 2);
    collar.translate(0, sign * length * 0.5, 0);
    parts.push({ geometry: collar, color: 0x8896a8 });
  }
  const merged = mergeParts(parts, ['color']);
  for (const p of parts) p.geometry.dispose();
  return merged;
}

/* ---------------------------------------------------------------------------------------- */
/* Wheel-local geometry (reference radius / width)                                          */
/* ---------------------------------------------------------------------------------------- */

const TYRE_PROFILE: readonly (readonly [number, number])[] = [
  [REF_WHEEL.rimRatio * 0.992, 0.78],
  [REF_WHEEL.rimRatio * 1.008, 0.855],
  [REF_WHEEL.rimRatio * 1.032, 0.922],
  [0.735, 0.976],
  [0.82, 1.0],
  [0.895, 0.992],
  [0.942, 0.96],
  [0.974, 0.902],
  [0.993, 0.812],
  [1.0, 0.68],
];

export const TYRE_BAND = Object.freeze({ tread: 0, sidewall: 1, label: 2, labelSub: 3 });

/**
 * UNIT tyre: radius R = 1, half-width = 1 (instance scale = (R, R, halfW) reproduces the exact reference profile).
 * Attributes: aBand (tread/sidewall/label/labelSub). Sidewall label rings are merged in; their uvs are
 * V-FLIPPED (v' = 1 - v) because tyreSidewall(.Sub).ktx2 are top-left texel-origin textures (contract §12.1).
 */
export function buildUnitTyreGeometry(): BufferGeometry {
  const pts: Vector2[] = [];
  for (let i = 0; i < TYRE_PROFILE.length; i += 1) {
    const p = TYRE_PROFILE[i] as readonly [number, number];
    pts.push(new Vector2(p[0], -p[1]));
  }
  for (let i = TYRE_PROFILE.length - 1; i >= 0; i -= 1) {
    const p = TYRE_PROFILE[i] as readonly [number, number];
    pts.push(new Vector2(p[0], p[1]));
  }
  const segs = 72;
  const lathe = new LatheGeometry(pts, segs);
  lathe.rotateX(Math.PI / 2);
  lathe.computeVertexNormals();
  const count = lathe.getAttribute('position').count;
  const band = new Float32Array(count);
  for (let s = 0; s <= segs; s += 1) {
    for (let k = 0; k < pts.length; k += 1) {
      band[s * pts.length + k] = k >= 7 && k <= 12 ? TYRE_BAND.tread : TYRE_BAND.sidewall;
    }
  }
  lathe.setAttribute('aBand', new BufferAttribute(band, 1));
  // rubber tiling uvs: u around (x8), v across (x2), v flipped for top-left KTX2.
  const uv = lathe.getAttribute('uv');
  for (let i = 0; i < uv.count; i += 1) uv.setXY(i, uv.getX(i) * 8, (1 - uv.getY(i)) * 2);

  const sidewallZ = (r: number): number => {
    for (let i = 0; i < TYRE_PROFILE.length - 1; i += 1) {
      const a = TYRE_PROFILE[i] as readonly [number, number];
      const b = TYRE_PROFILE[i + 1] as readonly [number, number];
      if (r >= a[0] && r <= b[0]) return a[1] + (b[1] - a[1]) * ((r - a[0]) / Math.max(1e-6, b[0] - a[0]));
    }
    return 0.985;
  };
  const parts: PartSpec[] = [{ geometry: lathe, attrs: {} }];
  const labelMin = 0.678;
  const labelMax = 0.905;
  for (const side of [1, -1]) {
    for (const [layer, bandId] of [
      [0, TYRE_BAND.label],
      [1, TYRE_BAND.labelSub],
    ] as const) {
      const ring = new RingGeometry(labelMin, labelMax, 72, 4);
      const pos = ring.getAttribute('position');
      const ruv = ring.getAttribute('uv');
      for (let i = 0; i < pos.count; i += 1) {
        const r = Math.hypot(pos.getX(i), pos.getY(i));
        pos.setZ(i, sidewallZ(r) + 0.013 + layer * 0.003);
        ruv.setXY(i, ruv.getX(i), 1 - ruv.getY(i));
      }
      ring.computeVertexNormals();
      if (side < 0) {
        ring.rotateY(Math.PI);
      }
      parts.push({ geometry: ring, attrs: { aBand: bandId } });
    }
  }
  // lathe carries its own aBand; give the rings their own through attrs.
  const merged = mergeBand(parts);
  lathe.dispose();
  return merged;
}

function mergeBand(parts: readonly PartSpec[]): BufferGeometry {
  // mergeParts supports attrs/perVertex; the lathe supplies aBand per vertex through perVertex.
  const first = parts[0] as PartSpec;
  const bandAttr = first.geometry.getAttribute('aBand');
  const withVertex: PartSpec[] = parts.map((p, idx) =>
    idx === 0
      ? { ...p, perVertex: (name: string, _x: number, _y: number, _z: number, i: number) => (name === 'aBand' ? bandAttr.getX(i) : undefined) }
      : p,
  );
  const g = mergeParts(withVertex, ['aBand'], true);
  // keep the lathe's tiling uv scale, rings keep planar uv.
  return g;
}

/** Rim kit (reference R, rear half width). `aTint` = 1 on the center-lock nut (colored per wheel). */
export function buildRimKitGeometry(tier: GeometryTier = 'standard'): BufferGeometry {
  const hi = tier === 'highPoly';
  const R = REF_WHEEL.R;
  const halfW = REF_WHEEL.halfWRear;
  const rimR = R * REF_WHEEL.rimRatio;
  const parts: PartSpec[] = [];
  const barrel = [
    [rimR * 0.9, -halfW * 0.8],
    [rimR * 1.004, -halfW * 0.8],
    [rimR * 1.004, -halfW * 0.72],
    [rimR * 0.952, -halfW * 0.64],
    [rimR * 0.952, halfW * 0.44],
    [rimR * 0.978, halfW * 0.64],
    [rimR * 1.004, halfW * 0.8],
    [rimR * 1.004, halfW * 0.842],
    [rimR * 0.962, halfW * 0.846],
    [rimR * 0.938, halfW * 0.785],
    [rimR * 0.922, halfW * 0.66],
    [rimR * 0.916, -halfW * 0.64],
    [rimR * 0.9, -halfW * 0.76],
    [rimR * 0.9, -halfW * 0.8],
  ].map(([r, z]) => new Vector2(r, z));
  const barrelLathe = new LatheGeometry(barrel, hi ? 64 : 56);
  barrelLathe.rotateX(Math.PI / 2);
  parts.push({ geometry: barrelLathe, color: 0x8c9199 });

  const zHub = halfW * 0.34;
  const zSpokeOuter = halfW * 0.73;
  const hub = [
    [rimR * 0.16, -halfW * 0.36],
    [rimR * 0.28, -halfW * 0.36],
    [rimR * 0.3, zHub - 0.028],
    [rimR * 0.345, zHub + 0.012],
    [rimR * 0.32, zHub + 0.024],
    [rimR * 0.245, zHub + 0.016],
    [rimR * 0.215, zHub - 0.01],
    [rimR * 0.16, zHub - 0.01],
  ].map(([r, z]) => new Vector2(r, z));
  const hubLathe = new LatheGeometry(hub, hi ? 64 : 32);
  hubLathe.rotateX(Math.PI / 2);
  parts.push({ geometry: hubLathe, color: 0x80858d });

  // 5 stems each splitting into 2 tapered Y-spokes.
  for (let k = 0; k < 5; k += 1) {
    const a0 = (k / 5) * Math.PI * 2 + 0.14;
    for (const side of [-1, 1]) {
      const a = a0 + side * 0.17;
      const len = rimR * 0.62;
      const spoke = hi
        ? buildChamferedBoxGeometry(len, 0.02, 0.022, 0.0022, 2)
        : new BoxGeometry(len, 0.02, 0.022);
      const rMid = rimR * 0.64;
      const zMid = zHub + (zSpokeOuter - zHub) * 0.62;
      spoke.applyMatrix4(
        new Matrix4().compose(
          new Vector3(Math.cos(a) * rMid, Math.sin(a) * rMid, zMid),
          new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), a),
          new Vector3(1, 1, 1),
        ),
      );
      parts.push({ geometry: spoke, color: 0x80858d });
    }
    const stem = hi
      ? buildChamferedBoxGeometry(rimR * 0.42, 0.034, 0.022, 0.0024, 2)
      : new BoxGeometry(rimR * 0.42, 0.034, 0.022);
    const rs = rimR * 0.34;
    stem.applyMatrix4(
      new Matrix4().compose(
        new Vector3(Math.cos(a0) * rs, Math.sin(a0) * rs, zHub + 0.012),
        new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), a0),
        new Vector3(1, 1, 1),
      ),
    );
    parts.push({ geometry: stem, color: 0x80858d });
  }
  // rim lip, aero inner lip.
  const lip = new LatheGeometry(
    [
      [rimR * 0.96, halfW * 0.844],
      [rimR * 0.986, halfW * 0.856],
      [rimR * 1.006, halfW * 0.848],
      [rimR * 1.006, halfW * 0.834],
      [rimR * 0.96, halfW * 0.838],
    ].map(([r, z]) => new Vector2(r, z)),
    hi ? 64 : 56,
  );
  lip.rotateX(Math.PI / 2);
  parts.push({ geometry: lip, color: 0xc7ccd3 });
  const aeroLip = new LatheGeometry(
    [
      [rimR * 0.84, zSpokeOuter - 0.014],
      [rimR * 0.935, zSpokeOuter - 0.006],
      [rimR * 0.938, zSpokeOuter + 0.008],
      [rimR * 0.855, zSpokeOuter + 0.004],
      [rimR * 0.84, zSpokeOuter - 0.014],
    ].map(([r, z]) => new Vector2(r, z)),
    hi ? 64 : 48,
  );
  aeroLip.rotateX(Math.PI / 2);
  parts.push({ geometry: aeroLip, color: 0x171c24 });
  // Center-lock nut (CNC chamfered hex in highPoly, tinted per wheel through aTint) + retention pin.
  const nut = hi
    ? buildCncHexNutGeometry(0.052, 0.04, 0.0045, 3)
    : (() => {
        const g = new CylinderGeometry(0.046, 0.054, 0.04, 6);
        g.rotateX(Math.PI / 2);
        return g;
      })();
  nut.translate(0, 0, zHub + 0.03);
  parts.push({ geometry: nut, color: 0xffffff, attrs: { aTint: 1 } });
  const pin = new CylinderGeometry(0.014, 0.016, 0.016, hi ? 48 : 14);
  pin.rotateX(Math.PI / 2);
  pin.translate(0, 0, zHub + 0.06);
  parts.push({ geometry: pin, color: 0x9ca7b3 });
  return mergeParts(parts, ['color', 'aTint'], true);
}

/** Brake rotor + bell hat + 10 drive bobbins (reference radius; z centered at 0; instance sets z). */
export function buildRotorGeometry(tier: GeometryTier = 'standard'): BufferGeometry {
  const hi = tier === 'highPoly';
  const rotorR = REF_WHEEL.R * 0.465;
  const parts: PartSpec[] = [];
  const disc = new CylinderGeometry(rotorR, rotorR, 0.03, hi ? 64 : 48);
  disc.rotateX(Math.PI / 2);
  // brakeRotor.ktx2 (top-left): flip v on the disc caps (procedural uvs).
  const duv = disc.getAttribute('uv');
  for (let i = 0; i < duv.count; i += 1) duv.setXY(i, duv.getX(i), 1 - duv.getY(i));
  parts.push({ geometry: disc });
  const hat = new CylinderGeometry(rotorR * 0.44, rotorR * 0.51, 0.068, hi ? 48 : 28);
  hat.rotateX(Math.PI / 2);
  parts.push({ geometry: hat });
  for (let i = 0; i < 10; i += 1) {
    const a = (i / 10) * Math.PI * 2;
    const bob = new CylinderGeometry(0.006, 0.006, 0.036, hi ? 24 : 8);
    bob.rotateX(Math.PI / 2);
    bob.translate(Math.cos(a) * rotorR * 0.5, Math.sin(a) * rotorR * 0.5, 0);
    parts.push({ geometry: bob });
  }
  return mergeParts(parts, [], true);
}

/** Left (-1) / right (+1) upright kit: plate, ball-joint bosses, 6-piston caliper, drum shroud, brake scoop. */
export function buildUprightKitGeometry(
  sideZ: -1 | 1,
  wheelLocalHardpoints: { lower: Vector3; upper: Vector3; push: Vector3; track: Vector3 },
  tier: GeometryTier = 'standard',
): BufferGeometry {
  const hi = tier === 'highPoly';
  // sideZ = zSign of the wheel the kit is built for (+1 right: outboard +Z).
  const zSign = sideZ;
  const R = REF_WHEEL.R;
  const rotorR = R * 0.465;
  const width = 0.3;
  const parts: PartSpec[] = [];
  const plate = hi
    ? buildChamferedBoxGeometry(0.095, 0.43, 0.052, 0.005, 2)
    : new BoxGeometry(0.095, 0.43, 0.052);
  plate.translate(-0.005, 0, -zSign * width * 0.1);
  parts.push({ geometry: plate, color: 0x343b44 });
  for (const p of [wheelLocalHardpoints.lower, wheelLocalHardpoints.upper, wheelLocalHardpoints.push, wheelLocalHardpoints.track]) {
    const zTo = p.z;
    const zFrom = -zSign * width * 0.1 - zSign * 0.026;
    const len = Math.abs(zTo - zFrom);
    const boss = new CylinderGeometry(0.02, 0.026, Math.max(len, 0.01), hi ? 48 : 14);
    boss.rotateX(Math.PI / 2);
    boss.translate(p.x, p.y, (zTo + zFrom) / 2);
    parts.push({ geometry: boss, color: 0x9ca7b3 });
  }
  // Caliper: lower-forward quadrant.
  const calAng = -0.26 * Math.PI;
  const calSpan = 0.145 * Math.PI;
  const discZ = -zSign * width * 0.2;
  for (const off of [-0.66, 0, 0.66]) {
    const a = calAng + off * calSpan;
    const jaw = hi
      ? buildChamferedBoxGeometry(0.044, 0.042, 0.075, 0.004, 2)
      : new BoxGeometry(0.044, 0.042, 0.075);
    jaw.applyMatrix4(
      new Matrix4().compose(
        new Vector3(Math.cos(a) * rotorR * 0.95, Math.sin(a) * rotorR * 0.95, discZ),
        new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), a),
        new Vector3(1, 1, 1),
      ),
    );
    parts.push({ geometry: jaw, color: 0xe5361f });
  }
  const bridge = hi
    ? buildChamferedBoxGeometry(0.1, 0.03, 0.082, 0.004, 2)
    : new BoxGeometry(0.1, 0.03, 0.082);
  bridge.applyMatrix4(
    new Matrix4().compose(
      new Vector3(Math.cos(calAng) * rotorR * 1.04, Math.sin(calAng) * rotorR * 1.04, discZ),
      new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), calAng),
      new Vector3(1, 1, 1),
    ),
  );
  parts.push({ geometry: bridge, color: 0xe5361f });
  // Brake drum shroud (open lower-forward window): 3/4 ring + back plate.
  const drumIn = width * 0.43;
  const drumOut = Math.max(width * 0.28, 0.092);
  const arc = new Shape();
  const rOut = R * REF_WHEEL.rimRatio * 0.818;
  const rIn = R * REF_WHEEL.rimRatio * 0.785;
  const aStart = 0.02 * Math.PI;
  const aEnd = 1.48 * Math.PI;
  const steps = hi ? 56 : 28;
  for (let i = 0; i <= steps; i += 1) {
    const a = aStart + (i / steps) * (aEnd - aStart);
    if (i === 0) arc.moveTo(Math.cos(a) * rOut, Math.sin(a) * rOut);
    else arc.lineTo(Math.cos(a) * rOut, Math.sin(a) * rOut);
  }
  for (let i = steps; i >= 0; i -= 1) {
    const a = aStart + (i / steps) * (aEnd - aStart);
    arc.lineTo(Math.cos(a) * rIn, Math.sin(a) * rIn);
  }
  const drum = new ExtrudeGeometry(arc, { depth: 1, bevelEnabled: false, steps: 1 });
  drum.translate(0, 0, -0.5);
  drum.scale(1, 1, Math.max(0.04, drumIn - drumOut));
  drum.translate(0, 0, -zSign * ((drumIn + drumOut) / 2));
  parts.push({ geometry: drum, color: 0x171c24 });
  const back = new CylinderGeometry(R * REF_WHEEL.rimRatio * 0.79, R * REF_WHEEL.rimRatio * 0.79, 0.01, hi ? 56 : 28);
  back.rotateX(Math.PI / 2);
  back.translate(0, 0, -zSign * drumIn);
  parts.push({ geometry: back, color: 0x171c24 });
  // Cooling scoop cowl (forward, inboard) + lower upright winglets.
  const scoop = new BoxGeometry(0.15, 0.11, 0.046);
  scoop.translate(0.08, 0.09, -zSign * (width * 0.5 + 0.026));
  parts.push({ geometry: scoop, color: 0x171c24 });
  const fin = new BoxGeometry(0.14, 0.008, 0.044);
  fin.translate(-0.06, -0.12, -zSign * (width * 0.5 + 0.026));
  parts.push({ geometry: fin, color: 0x171c24 });
  return mergeParts(parts, ['color'], true);
}

/** Shared unit cylinder (Y axis, radius 1, length 1) for rods, dampers, bars, tubes. */
export function buildUnitCylinder(radialSegs = 10): BufferGeometry {
  return new CylinderGeometry(1, 1, 1, radialSegs, 1, false);
}

/** Unit joint sphere radius 1. */
export function buildUnitSphere(tier: GeometryTier = 'standard'): BufferGeometry {
  return tier === 'highPoly' ? new SphereGeometry(1, 32, 24) : new SphereGeometry(1, 12, 8);
}

/** Skin bushing kit (washer + sleeve + collar) built for the rear (larger) bore; axis = +Z, origin at the skin hit. */
export function buildBushingKitGeometry(tier: GeometryTier = 'standard'): BufferGeometry {
  const hi = tier === 'highPoly';
  const parts: PartSpec[] = [];
  const washer = new RingGeometry(0.022, 0.038, hi ? 64 : 24);
  washer.translate(0, 0, 0.001);
  parts.push({ geometry: washer, color: 0x9ca7b3 });
  const sleeve = new CylinderGeometry(0.0275, 0.0275, 0.024, hi ? 56 : 20, 1, true);
  sleeve.rotateX(Math.PI / 2);
  sleeve.translate(0, 0, -0.016);
  parts.push({ geometry: sleeve, color: 0x343b44 });
  const collar = new CylinderGeometry(0.0272, 0.0272, 0.005, hi ? 56 : 20);
  collar.rotateX(Math.PI / 2);
  collar.translate(0, 0, -0.028);
  parts.push({ geometry: collar, color: 0x9ca7b3 });
  if (hi) {
    // Machined chamfer ring around the outer bushing lip
    const bevelRing = new TorusGeometry(0.0372, 0.0014, 12, 56);
    bevelRing.translate(0, 0, 0.0012);
    parts.push({ geometry: bevelRing, color: 0xc2ccd8 });
  }
  return mergeParts(parts, ['color'], true);
}

export const tmpPartMatrix = new Matrix4();
