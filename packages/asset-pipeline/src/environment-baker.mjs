import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipWasm, gzip9Wasm } from './wasm-zlib.mjs';

export const ENVIRONMENT_FORMAT = 'fs01-studio-env.v1';
export const CUBE_UV_WIDTH = 1536;
export const CUBE_UV_HEIGHT = 2048;
export const CUBE_UV_SIZE_LODS = Object.freeze([512, 256, 128, 64, 32, 16, 16, 16, 16, 16, 16, 16]);
export const CUBE_UV_SIGMAS = Object.freeze([0, 0.00390625, 0.0078125, 0.015625, 0.03125, 0.0625, 0.125, 0.215, 0.35, 0.446, 0.526, 0.582]);

const WIDTH = CUBE_UV_WIDTH;
const HEIGHT = CUBE_UV_HEIGHT;
const CUBE_SIZE = 512;
const LOD_MAX = 9;
const LOD_MIN = 4;
const MAX_SAMPLES = 20;
const INITIAL_SIGMA = 0.032;
const NEAR = 0.1;
const FAR = 100;
const MAGIC_TEXT = 'FS01ENV1';
const MAGIC = Buffer.from(MAGIC_TEXT, 'ascii');
const EXPLICIT_MANTISSA_BITS = 7;
const QUANTIZATION_MAX_RELATIVE_ERROR = 2 ** -(EXPLICIT_MANTISSA_BITS + 1);
const HALF_FLOAT_MAX_FINITE = 0x7bff;
export const SH9_FIXED_POINT_SCALE = 4096;
const BACKGROUND = Object.freeze([12 / 255, 19 / 255, 29 / 255]);

const RECTANGLES = Object.freeze([
  { width: 15.0, height: 1.35, color: [4.8, 4.9, 5.0], position: [0, 7.6, 0.15], rotation: [Math.PI / 2, 0, 0] },
  { width: 13.0, height: 1.25, color: [3.4, 4.0, 4.9], position: [0, 5.8, -5.0], rotation: [Math.PI / 2 + 0.42, 0, 0] },
  { width: 13.0, height: 1.25, color: [3.8, 3.6, 3.4], position: [0, 5.8, 5.0], rotation: [Math.PI / 2 - 0.42, 0, 0] },
  { width: 6.2, height: 2.8, color: [4.6, 4.4, 4.1], position: [7.6, 3.4, 6.0], rotation: [0, -Math.PI * 0.72, 0] },
  { width: 6.5, height: 2.8, color: [2.2, 3.1, 4.4], position: [7.5, 2.6, -6.2], rotation: [0, Math.PI * 0.72, 0] },
  { width: 9.6, height: 4.0, color: [2.8, 4.2, 6.2], position: [-8.4, 2.8, -4.8], rotation: [0, Math.PI * 0.32, 0] },
  { width: 15.0, height: 0.95, color: [2.2, 1.65, 1.25], position: [-0.5, 0.95, 8.8], rotation: [0, Math.PI, 0] },
  { width: 15.0, height: 0.95, color: [2.0, 2.8, 4.0], position: [0.5, 0.95, -8.8], rotation: [0, 0, 0] }
]);

const GROUND = Object.freeze({
  radius: 14,
  segments: 32,
  color: [0.09, 0.12, 0.17],
  position: [0, -2.5, 0],
  rotation: [-Math.PI / 2, 0, 0]
});

const PHI = (1 + Math.sqrt(5)) / 2;
const INV_PHI = 1 / PHI;
const POLE_AXES = Object.freeze([
  [-PHI, INV_PHI, 0],
  [PHI, INV_PHI, 0],
  [-INV_PHI, 0, PHI],
  [INV_PHI, 0, PHI],
  [0, PHI, -INV_PHI],
  [0, PHI, INV_PHI],
  [-1, 1, -1],
  [1, 1, -1],
  [-1, 1, 1],
  [1, 1, 1]
].map(normalize));

function normalize(v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / length, v[1] / length, v[2] / length];
}

function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }

function rotate(direction, axis, theta) {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  const ax = cross(axis, direction);
  const ad = dot(axis, direction) * (1 - c);
  return [
    direction[0] * c + ax[0] * s + axis[0] * ad,
    direction[1] * c + ax[1] * s + axis[1] * ad,
    direction[2] * c + ax[2] * s + axis[2] * ad
  ];
}

function basisFromEuler(rotation) {
  const [x, y, z] = rotation;
  const a = Math.cos(x), b = Math.sin(x);
  const c = Math.cos(y), d = Math.sin(y);
  const e = Math.cos(z), f = Math.sin(z);
  const ae = a * e, af = a * f, be = b * e, bf = b * f;
  return {
    x: [c * e, af + be * d, bf - ae * d],
    y: [-c * f, ae - bf * d, be + af * d],
    z: [d, -b * c, a * c]
  };
}

const LIGHTS = Object.freeze([
  ...RECTANGLES.map((entry) => ({ ...entry, type: 'rectangle', basis: basisFromEuler(entry.rotation) })),
  { ...GROUND, type: 'circle32', basis: basisFromEuler(GROUND.rotation) }
]);

function insideRegularPolygon(x, y, radius, segments) {
  for (let i = 0; i < segments; i += 1) {
    const a0 = (i / segments) * Math.PI * 2;
    const a1 = ((i + 1) / segments) * Math.PI * 2;
    const x0 = Math.cos(a0) * radius, y0 = Math.sin(a0) * radius;
    const ex = Math.cos(a1) * radius - x0, ey = Math.sin(a1) * radius - y0;
    if (ex * (y - y0) - ey * (x - x0) < -1e-10) return false;
  }
  return true;
}

function radiance(direction) {
  let nearest = FAR;
  let color = BACKGROUND;
  for (const light of LIGHTS) {
    const denominator = dot(direction, light.basis.z);
    if (Math.abs(denominator) < 1e-10) continue;
    const t = dot(light.position, light.basis.z) / denominator;
    if (t <= NEAR || t >= nearest) continue;
    const delta = [
      direction[0] * t - light.position[0],
      direction[1] * t - light.position[1],
      direction[2] * t - light.position[2]
    ];
    const x = dot(delta, light.basis.x);
    const y = dot(delta, light.basis.y);
    const inside = light.type === 'rectangle'
      ? Math.abs(x) <= light.width * 0.5 && Math.abs(y) <= light.height * 0.5
      : insideRegularPolygon(x, y, light.radius, light.segments);
    if (inside) { nearest = t; color = light.color; }
  }
  return color;
}

function faceDirection(face, u, v) {
  switch (face) {
    case 0: return [1, v, u];
    case 1: return [-u, 1, -v];
    case 2: return [-u, v, 1];
    case 3: return [-1, v, -u];
    case 4: return [-u, -1, v];
    default: return [u, v, -1];
  }
}

const directionCache = new Map();
function lodDirections(size) {
  if (directionCache.has(size)) return directionCache.get(size);
  const width = size * 3;
  const height = size * 2;
  const directions = new Float64Array(width * height * 3);
  for (let face = 0; face < 6; face += 1) {
    const column = face % 3;
    const row = Math.floor(face / 3);
    for (let y = 0; y < size; y += 1) {
      const v = (2 * y - size + 1) / (size - 2);
      for (let x = 0; x < size; x += 1) {
        const u = (2 * x - size + 1) / (size - 2);
        const direction = faceDirection(face, u, v);
        const offset = ((row * size + y) * width + column * size + x) * 3;
        directions[offset] = direction[0];
        directions[offset + 1] = direction[1];
        directions[offset + 2] = direction[2];
      }
    }
  }
  directionCache.set(size, directions);
  return directions;
}

function lodRect(lod) {
  const size = CUBE_UV_SIZE_LODS[lod];
  return {
    size,
    x: 3 * size * (lod > LOD_MAX - LOD_MIN ? lod - LOD_MAX + LOD_MIN : 0),
    y: 4 * (CUBE_SIZE - size),
    width: 3 * size,
    height: 2 * size
  };
}

function faceAndUv(direction) {
  const [x, y, z] = direction;
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  let face;
  if (ax > az) face = ax > ay ? (x > 0 ? 0 : 3) : (y > 0 ? 1 : 4);
  else face = az > ay ? (z > 0 ? 2 : 5) : (y > 0 ? 1 : 4);
  let u, v;
  if (face === 0) { u = z / ax; v = y / ax; }
  else if (face === 1) { u = -x / ay; v = -z / ay; }
  else if (face === 2) { u = -x / az; v = y / az; }
  else if (face === 3) { u = -z / ax; v = y / ax; }
  else if (face === 4) { u = -x / ay; v = z / ay; }
  else { u = x / az; v = y / az; }
  return [face, (u + 1) * 0.5, (v + 1) * 0.5];
}

function sampleLod(buffer, lod, direction) {
  const rect = lodRect(lod);
  const [face, u, v] = faceAndUv(direction);
  const size = rect.size;
  const column = face % 3;
  const row = Math.floor(face / 3);
  const px = u * (size - 2) + 1 - 0.5;
  const py = v * (size - 2) + 1 - 0.5;
  const x0 = Math.max(0, Math.min(size - 1, Math.floor(px)));
  const y0 = Math.max(0, Math.min(size - 1, Math.floor(py)));
  const x1 = Math.max(0, Math.min(size - 1, x0 + 1));
  const y1 = Math.max(0, Math.min(size - 1, y0 + 1));
  const fx = Math.max(0, Math.min(1, px - Math.floor(px)));
  const fy = Math.max(0, Math.min(1, py - Math.floor(py)));
  const read = (x, y, channel) => buffer[((rect.y + row * size + y) * WIDTH + rect.x + column * size + x) * 4 + channel];
  const result = [0, 0, 0];
  for (let c = 0; c < 3; c += 1) {
    const a = read(x0, y0, c) * (1 - fx) + read(x1, y0, c) * fx;
    const b = read(x0, y1, c) * (1 - fx) + read(x1, y1, c) * fx;
    result[c] = a * (1 - fy) + b * fy;
  }
  return result;
}

const INITIAL_POLE_AXIS = Object.freeze([0, 1, 0]);
const CAPTURE_OFFSETS = Object.freeze([[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]);

export function writeCaptureRows(buffer, face, yStart, yEnd) {
  const rect = lodRect(0);
  const column = face % 3;
  const row = Math.floor(face / 3);
  const fromY = Math.max(0, yStart);
  const toY = Math.min(rect.size, yEnd);
  for (let y = fromY; y < toY; y += 1) {
    for (let x = 0; x < rect.size; x += 1) {
      const accumulated = [0, 0, 0];
      for (const [ox, oy] of CAPTURE_OFFSETS) {
        const u = (2 * (x - 0.5 + ox) - rect.size + 1) / (rect.size - 2);
        const v = (2 * (y - 0.5 + oy) - rect.size + 1) / (rect.size - 2);
        const color = radiance(faceDirection(face, u, v));
        accumulated[0] += color[0] * 0.25;
        accumulated[1] += color[1] * 0.25;
        accumulated[2] += color[2] * 0.25;
      }
      const output = ((rect.y + row * rect.size + y) * WIDTH + rect.x + column * rect.size + x) * 4;
      buffer[output] = accumulated[0];
      buffer[output + 1] = accumulated[1];
      buffer[output + 2] = accumulated[2];
      buffer[output + 3] = 1;
    }
  }
}

function writeCapture(buffer) {
  const rect = lodRect(0);
  for (let face = 0; face < 6; face += 1) {
    writeCaptureRows(buffer, face, 0, rect.size);
  }
}

export function blurHalfRows(input, output, lodIn, lodOut, sigma, latitudinal, poleAxis, yStart, yEnd) {
  const inputRect = lodRect(lodIn);
  const outputRect = lodRect(lodOut);
  const radiansPerPixel = Math.PI / (2 * (inputRect.size - 1));
  const sigmaPixels = sigma / radiansPerPixel;
  const samples = 1 + Math.floor(3 * sigmaPixels);
  const weights = new Float64Array(MAX_SAMPLES);
  let sum = 0;
  for (let i = 0; i < MAX_SAMPLES; i += 1) {
    const x = i / sigmaPixels;
    const weight = Math.exp(-x * x / 2);
    weights[i] = weight;
    if (i === 0) sum += weight;
    else if (i < samples) sum += 2 * weight;
  }
  for (let i = 0; i < MAX_SAMPLES; i += 1) weights[i] /= sum;
  const directions = lodDirections(outputRect.size);
  const fromY = Math.max(0, yStart);
  const toY = Math.min(outputRect.height, yEnd);
  for (let y = fromY; y < toY; y += 1) {
    for (let x = 0; x < outputRect.width; x += 1) {
      const directionOffset = (y * outputRect.width + x) * 3;
      const direction = [directions[directionOffset], directions[directionOffset + 1], directions[directionOffset + 2]];
      let axis = latitudinal ? poleAxis : cross(poleAxis, direction);
      if (Math.hypot(...axis) < 1e-15) axis = [direction[2], 0, -direction[0]];
      axis = normalize(axis);
      const center = sampleLod(input, lodIn, rotate(direction, axis, 0));
      const accumulated = [center[0] * weights[0], center[1] * weights[0], center[2] * weights[0]];
      for (let i = 1; i < MAX_SAMPLES && i < samples; i += 1) {
        const theta = radiansPerPixel * i;
        const negative = sampleLod(input, lodIn, rotate(direction, axis, -theta));
        const positive = sampleLod(input, lodIn, rotate(direction, axis, theta));
        for (let c = 0; c < 3; c += 1) accumulated[c] += (negative[c] + positive[c]) * weights[i];
      }
      const outputOffset = ((outputRect.y + y) * WIDTH + outputRect.x + x) * 4;
      output[outputOffset] = accumulated[0];
      output[outputOffset + 1] = accumulated[1];
      output[outputOffset + 2] = accumulated[2];
      output[outputOffset + 3] = 1;
    }
  }
}

function blurHalf(input, output, lodIn, lodOut, sigma, latitudinal, poleAxis) {
  const outputRect = lodRect(lodOut);
  blurHalfRows(input, output, lodIn, lodOut, sigma, latitudinal, poleAxis, 0, outputRect.height);
}

function blur(input, output, lodIn, lodOut, sigma, poleAxis = INITIAL_POLE_AXIS) {
  blurHalf(input, output, lodIn, lodOut, sigma, true, poleAxis);
  blurHalf(output, input, lodOut, lodOut, sigma, false, poleAxis);
}

const floatConversion = new Float32Array(1);
const integerConversion = new Uint32Array(floatConversion.buffer);

export function float16(value) {
  if (Number.isNaN(value)) return 0x7e00;
  floatConversion[0] = value;
  const bits = integerConversion[0];
  const sign = (bits >>> 16) & 0x8000;
  if (value === 0) return sign;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  const mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    const significand = mantissa | 0x800000;
    const shift = 14 - exponent;
    const shifted = significand >>> shift;
    const roundBit = 1 << (shift - 1);
    const remainder = significand & ((1 << shift) - 1);
    const rounded = (remainder > roundBit || (remainder === roundBit && (shifted & 1))) ? shifted + 1 : shifted;
    return sign | rounded;
  }
  if (exponent >= 31) return sign | 0x7c00;
  let half = sign | (exponent << 10) | (mantissa >>> 13);
  const remainder = mantissa & 0x1fff;
  if (remainder > 0x1000 || (remainder === 0x1000 && (half & 1))) half += 1;
  return half;
}

export function packFloat16(buffer) {
  const bytes = new Uint8Array(buffer.length * 2);
  const view = new DataView(bytes.buffer);
  const dropBits = 10 - EXPLICIT_MANTISSA_BITS;
  const roundBias = 1 << (dropBits - 1);
  const keepMask = (~((1 << dropBits) - 1)) & 0x7fff;
  for (let i = 0; i < buffer.length; i += 1) {
    const half = float16(buffer[i]);
    const sign = half & 0x8000;
    const magnitude = half & 0x7fff;
    const quantized = Math.min(HALF_FLOAT_MAX_FINITE, (magnitude + roundBias) & keepMask);
    view.setUint16(i * 2, sign | quantized, true);
  }
  return bytes;
}

export function quantizeSh9Coefficient(value) {
  if (!Number.isFinite(value)) throw new RangeError('Non-finite SH9 coefficient: ' + value);
  const quantized = Math.round(value * SH9_FIXED_POINT_SCALE) / SH9_FIXED_POINT_SCALE;
  return quantized === 0 ? 0 : quantized;
}

function sphericalHarmonics(buffer) {
  const accum = new Float64Array(27);
  const sampleCount = 4096;
  const weight = 4 * Math.PI / sampleCount;
  for (let i = 0; i < sampleCount; i += 1) {
    const z = 1 - 2 * (i + 0.5) / sampleCount;
    const radius = Math.sqrt(Math.max(0, 1 - z * z));
    const phi = i * Math.PI * (3 - Math.sqrt(5));
    const direction = [Math.cos(phi) * radius, z, Math.sin(phi) * radius];
    const color = sampleLod(buffer, 0, direction);
    const [x, y, zz] = direction;
    const sh = [
      0.28209479177387814,
      0.4886025119029199 * y,
      0.4886025119029199 * zz,
      0.4886025119029199 * x,
      1.0925484305920792 * x * y,
      1.0925484305920792 * y * zz,
      0.31539156525252005 * (3 * zz * zz - 1),
      1.0925484305920792 * x * zz,
      0.5462742152960396 * (x * x - y * y)
    ];
    for (let band = 0; band < 9; band += 1) {
      for (let c = 0; c < 3; c += 1) accum[band * 3 + c] += color[c] * sh[band] * weight;
    }
  }
  const coefficients = new Float32Array(27);
  for (let i = 0; i < 27; i += 1) {
    coefficients[i] = quantizeSh9Coefficient(accum[i]);
  }
  return coefficients;
}

function createCubeUvBuffer() {
  const buffer = new Float32Array(WIDTH * HEIGHT * 4);
  for (let i = 3; i < buffer.length; i += 4) buffer[i] = 1;
  return buffer;
}

function createSharedCubeUvBuffer() {
  const sab = new SharedArrayBuffer(WIDTH * HEIGHT * 4 * Float32Array.BYTES_PER_ELEMENT);
  const buffer = new Float32Array(sab);
  for (let i = 3; i < buffer.length; i += 4) buffer[i] = 1;
  return { sab, buffer };
}

function splitRowRanges(totalRows, maxSlices) {
  const count = Math.max(1, Math.min(totalRows, maxSlices));
  const ranges = [];
  for (let i = 0; i < count; i += 1) {
    const yStart = Math.floor((i * totalRows) / count);
    const yEnd = Math.floor(((i + 1) * totalRows) / count);
    if (yEnd > yStart) ranges.push([yStart, yEnd]);
  }
  return ranges;
}

function finalizeEnvironment(target) {
  const sh = sphericalHarmonics(target);
  const cubeUvBytes = packFloat16(target);
  const shBytes = new Uint8Array(sh.length * 4);
  const shView = new DataView(shBytes.buffer);
  for (let i = 0; i < sh.length; i += 1) {
    shView.setFloat32(i * 4, sh[i], true);
  }
  const levels = CUBE_UV_SIZE_LODS.map((size, lod) => ({ lod, size, sigma: CUBE_UV_SIGMAS[lod], ...lodRect(lod) }));
  const algorithm = {
    name: 'cpu-ray-lightformer-three-r149-cubeuv-spherical-gaussian',
    reference: 'THREE.PMREMGenerator.fromScene(studio, 0.032, 0.1, 100, {size:512})',
    near: NEAR,
    far: FAR,
    cubeSize: CUBE_SIZE,
    sigma: INITIAL_SIGMA,
    sizeLods: [...CUBE_UV_SIZE_LODS],
    sigmas: [...CUBE_UV_SIGMAS],
    lodMin: LOD_MIN,
    maxSamples: MAX_SAMPLES,
    standardDeviations: 3,
    passes: 'latitudinal-then-longitudinal',
    incrementalSigma: 'sqrt(sigma[i]^2-sigma[i-1]^2)',
    sourceSamplesPerTexel: 4,
    rectangleLightformers: 8,
    circleLightformers: 1,
    circleSegments: 32,
    background: [...BACKGROUND],
    colorManagement: 'three-r149-legacy-hex-components-as-linear',
    sphericalHarmonicsSamples: 4096,
    shQuantization: 'fixed-point-round-to-nearest-1-over-4096-float32le',
    shFixedPointScale: SH9_FIXED_POINT_SCALE,
    shQuantizationStep: 1 / SH9_FIXED_POINT_SCALE,
    storageQuantization: 'rgba16f-round-to-nearest-7-explicit-mantissa-bits-clamped-65504',
    explicitMantissaBits: EXPLICIT_MANTISSA_BITS,
    quantizationMaxRelativeError: QUANTIZATION_MAX_RELATIVE_ERROR
  };
  const wireProtocol = {
    container: 'gzip',
    magic: MAGIC_TEXT,
    magicBytes: MAGIC.length,
    headerLengthOffset: MAGIC.length,
    headerLengthType: 'uint32LE',
    headerEncoding: 'utf-8-json',
    dataAlignment: 4,
    cubeUvFormat: 'RGBA16F',
    cubeUvByteLength: cubeUvBytes.byteLength,
    sphericalHarmonicsOffset: cubeUvBytes.byteLength,
    sphericalHarmonicsByteLength: shBytes.byteLength
  };
  const sphericalHarmonicsSpec = {
    offset: cubeUvBytes.byteLength,
    byteLength: shBytes.byteLength,
    format: 'Float32LE',
    type: 'Float32',
    order: 2,
    bands: 3,
    coefficients: 9,
    layout: 'coefficient-major-RGB',
    quantity: 'radiance',
    fixedPointScale: SH9_FIXED_POINT_SCALE,
    quantizationStep: 1 / SH9_FIXED_POINT_SCALE
  };
  const webgpuConsumer = {
    textureType: 'DataTexture',
    format: 'RGBAFormat',
    type: 'HalfFloatType',
    colorSpace: 'linear-srgb',
    mapping: 'CubeUVReflectionMapping',
    flipY: false,
    generateMipmaps: false,
    minFilter: 'LinearFilter',
    magFilter: 'LinearFilter',
    isPMREMTexture: true,
    forbidPMREMNode: true,
    orientation: 'world-y-up',
    cubeUvTexelWidth: 1 / WIDTH,
    cubeUvTexelHeight: 1 / HEIGHT,
    cubeUvMaxMip: LOD_MAX,
    samplingMode: 'tsl-textureCubeUV-world-dir',
    note: 'MUST NOT assign directly to scene.environment or material.envMap in Three.js r180 WebGPURenderer because PMREMNode.setup unconditionally negates uvNode.y; set isPMREMTexture=true (guards against runtime PMREMGenerator) and sample via custom scene.environmentNode calling textureCubeUV(texture(tex), materialEnvRotation.mul(uvNode), levelNode, 1/1536, 1/2048, 9) with unflipped worldDir (or pre-negate uvNode.y before pmremTexture).'
  };
  const header = {
    format: ENVIRONMENT_FORMAT,
    endianness: 'little',
    compression: 'gzip',
    wireProtocol,
    textureDimensions: { width: WIDTH, height: HEIGHT },
    gpuFormat: 'RGBA16F',
    colorSpace: 'linear',
    generateMipmaps: false,
    mipLevels: CUBE_UV_SIZE_LODS.length,
    layout: 'three-r149-cubeuv-full-texture-bottom-up',
    faceOrder: ['+X', '+Y', '+Z', '-X', '-Y', '-Z'],
    source: { type: 'cubeUV', lod: 0, width: WIDTH, height: CUBE_SIZE * 2, offset: 0 },
    cubeUV: { offset: 0, byteLength: cubeUvBytes.byteLength, bytesPerTexel: 8, levels },
    sphericalHarmonics: sphericalHarmonicsSpec,
    webgpuConsumer,
    algorithm
  };
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(MAGIC.length + 4);
  MAGIC.copy(prefix, 0);
  prefix.writeUInt32LE(headerBytes.byteLength, MAGIC.length);
  const dataPadding = Buffer.alloc((4 - ((prefix.length + headerBytes.length) % 4)) % 4);
  const raw = Buffer.concat([prefix, headerBytes, dataPadding, Buffer.from(cubeUvBytes), Buffer.from(shBytes)]);
  const compressed = gzip9Wasm(raw);
  const bytes = compressed.byteLength;
  return {
    name: 'studio-env',
    url: 'studio-env.bin',
    bytes,
    sha256: createHash('sha256').update(compressed).digest('hex'),
    format: ENVIRONMENT_FORMAT,
    compression: 'gzip',
    wireProtocol,
    textureDimensions: { width: WIDTH, height: HEIGHT },
    mipLevels: CUBE_UV_SIZE_LODS.length,
    generateMipmaps: false,
    gpuFormat: 'RGBA16F',
    uncompressedBytes: raw.byteLength,
    cubeUvBytes: cubeUvBytes.byteLength,
    sphericalHarmonicsBytes: shBytes.byteLength,
    sphericalHarmonics: sphericalHarmonicsSpec,
    webgpuConsumer,
    layout: header.layout,
    faceOrder: [...header.faceOrder],
    sizeLods: [...CUBE_UV_SIZE_LODS],
    sigmas: [...CUBE_UV_SIGMAS],
    algorithm,
    data: compressed
  };
}

export function createEnvironment() {
  const target = createCubeUvBuffer();
  const pingPong = createCubeUvBuffer();
  writeCapture(target);
  blur(target, pingPong, 0, 0, INITIAL_SIGMA);
  for (let lod = 1; lod < CUBE_UV_SIZE_LODS.length; lod += 1) {
    const sigma = Math.sqrt(CUBE_UV_SIGMAS[lod] ** 2 - CUBE_UV_SIGMAS[lod - 1] ** 2);
    blur(target, pingPong, lod - 1, lod, sigma, POLE_AXES[(CUBE_UV_SIZE_LODS.length - lod - 1) % POLE_AXES.length]);
  }
  return finalizeEnvironment(target);
}

async function blurHalfAsync(pool, envId, direction, lodIn, lodOut, sigma, latitudinal, poleAxis) {
  const outputRect = lodRect(lodOut);
  const sliceCount = outputRect.height >= 256 ? pool.workerCount * 2 : pool.workerCount;
  const ranges = splitRowRanges(outputRect.height, sliceCount);
  await Promise.all(
    ranges.map(([yStart, yEnd]) =>
      pool.runBlurHalfRows({
        envId,
        direction,
        lodIn,
        lodOut,
        sigma,
        latitudinal,
        poleAxis,
        yStart,
        yEnd
      })
    )
  );
}

export async function createEnvironmentAsync({ pool } = {}) {
  if (!pool || pool.workerCount <= 1) {
    return createEnvironment();
  }
  const targetState = createSharedCubeUvBuffer();
  const pingPongState = createSharedCubeUvBuffer();
  const envId = pool.attachEnvBuffers(targetState.sab, pingPongState.sab);
  try {
    const captureRect = lodRect(0);
    const bandsPerFace = pool.workerCount > 6 ? Math.ceil(pool.workerCount / 3) : (pool.workerCount > 3 ? 2 : 1);
    const faceRanges = splitRowRanges(captureRect.size, bandsPerFace);
    const captureTasks = [];
    for (let face = 0; face < 6; face += 1) {
      for (const [yStart, yEnd] of faceRanges) {
        captureTasks.push(pool.runCaptureRows({ envId, face, yStart, yEnd }));
      }
    }
    await Promise.all(captureTasks);
    await blurHalfAsync(pool, envId, 'targetToPingPong', 0, 0, INITIAL_SIGMA, true, INITIAL_POLE_AXIS);
    await blurHalfAsync(pool, envId, 'pingPongToTarget', 0, 0, INITIAL_SIGMA, false, INITIAL_POLE_AXIS);
    for (let lod = 1; lod < CUBE_UV_SIZE_LODS.length; lod += 1) {
      const sigma = Math.sqrt(CUBE_UV_SIGMAS[lod] ** 2 - CUBE_UV_SIGMAS[lod - 1] ** 2);
      const poleAxis = POLE_AXES[(CUBE_UV_SIZE_LODS.length - lod - 1) % POLE_AXES.length];
      await blurHalfAsync(pool, envId, 'targetToPingPong', lod - 1, lod, sigma, true, poleAxis);
      await blurHalfAsync(pool, envId, 'pingPongToTarget', lod, lod, sigma, false, poleAxis);
    }
  } finally {
    pool.releaseEnvBuffers(envId);
  }
  return finalizeEnvironment(targetState.buffer);
}

export async function bakeEnvironment({ outputDir, pool } = {}) {
  const environment = pool && pool.workerCount > 1
    ? await createEnvironmentAsync({ pool })
    : createEnvironment();
  await mkdir(outputDir, { recursive: true });
  const destination = path.resolve(outputDir, 'studio-env.bin');
  if (path.dirname(destination) !== path.resolve(outputDir)) throw new Error('Environment output escapes outputDir');
  await writeFile(destination, environment.data);
  const { data, ...metadata } = environment;
  return metadata;
}

export function readEnvironment(compressed) {
  const raw = gunzipWasm(compressed);
  if (!raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Invalid environment magic');
  const headerLength = raw.readUInt32LE(MAGIC.length);
  const headerStart = MAGIC.length + 4;
  const header = JSON.parse(raw.subarray(headerStart, headerStart + headerLength).toString('utf8'));
  const dataStart = (headerStart + headerLength + 3) & ~3;
  return { header, raw, data: raw.subarray(dataStart), dataStart };
}
