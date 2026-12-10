import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression, KHRMeshQuantization } from '@gltf-transform/extensions';
import { quantize } from '@gltf-transform/functions';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';
import {
  createDefaultContainer,
  KHR_DF_MODEL_ETC1S,
  KHR_DF_MODEL_UASTC,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB,
  write as writeKtx2,
} from 'ktx-parse';
import {
  CORE_MESH_NAMES,
  MANIFEST_TOOL_VERSIONS,
  computeSourceHash,
  gzip9,
  sha256,
  stableJson,
} from '../src/common.mjs';
import { SH9_FIXED_POINT_SCALE } from '../src/environment-baker.mjs';
import { CAR_SOURCES, SCENE_SOURCES } from '../src/raster.mjs';

export function minimalGlb() {
  const jsonBytes = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, bufferViews: [] }) + '   ');
  const jsonLength = Math.ceil(jsonBytes.length / 4) * 4;
  const json = new Uint8Array(jsonLength).fill(0x20);
  json.set(jsonBytes);
  const binary = new Uint32Array([1]);
  const length = 12 + 8 + json.length + 8 + binary.byteLength;
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, length, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  const binOffset = 20 + json.length;
  view.setUint32(binOffset, binary.byteLength, true);
  view.setUint32(binOffset + 4, 0x004e4942, true);
  out.set(new Uint8Array(binary.buffer), binOffset + 8);
  return out;
}

export function patchGlbJson(glbBytes, mutator) {
  const view = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  const jsonLen = view.getUint32(12, true);
  const jsonStr = new TextDecoder().decode(glbBytes.subarray(20, 20 + jsonLen));
  const json = JSON.parse(jsonStr);
  mutator(json);
  const rawJson = new TextEncoder().encode(JSON.stringify(json));
  const paddedLen = Math.ceil(rawJson.byteLength / 4) * 4;
  const paddedJson = new Uint8Array(paddedLen).fill(0x20);
  paddedJson.set(rawJson);
  const binChunk = glbBytes.subarray(20 + jsonLen);
  const totalLen = 20 + paddedLen + binChunk.byteLength;
  const out = new Uint8Array(totalLen);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, 0x46546c67, true);
  outView.setUint32(4, 2, true);
  outView.setUint32(8, totalLen, true);
  outView.setUint32(12, paddedLen, true);
  outView.setUint32(16, 0x4e4f534a, true);
  out.set(paddedJson, 20);
  out.set(binChunk, 20 + paddedLen);
  return out;
}

const TEXTURE_SPECS = [
  { name: 'carbon', codec: 'UASTC', sRGB: true, alpha: false, repeat: [18, 18] },
  { name: 'carbonBump', codec: 'UASTC', sRGB: false, alpha: false, repeat: [18, 18] },
  { name: 'rubber', codec: 'UASTC', sRGB: true, alpha: false, repeat: [8, 2] },
  { name: 'rubberBump', codec: 'UASTC', sRGB: false, alpha: false, repeat: [8, 2] },
  { name: 'brakeRotor', codec: 'UASTC', sRGB: true, alpha: false, repeat: null },
  { name: 'tyreSidewall', codec: 'UASTC', sRGB: true, alpha: true, repeat: null },
  { name: 'tyreSidewallSub', codec: 'UASTC', sRGB: true, alpha: true, repeat: null },
  { name: 'torsionStripe', codec: 'UASTC', sRGB: true, alpha: false, repeat: null },
  { name: 'vernierDial', codec: 'UASTC', sRGB: true, alpha: true, repeat: null },
  { name: 'steeringOled', codec: 'UASTC', sRGB: true, alpha: false, repeat: null },
  { name: 'radiatorCore', codec: 'UASTC', sRGB: true, alpha: false, repeat: [3, 2] },
  { name: 'decalAtlas', codec: 'UASTC', sRGB: true, alpha: true, repeat: null },
  { name: 'carbonNormal', codec: 'UASTC', sRGB: false, alpha: false, repeat: [18, 18], isNormalMap: true },
  { name: 'carbonPbr', codec: 'UASTC', sRGB: false, alpha: false, repeat: [18, 18] },
];

const ATLAS_LAYOUT = [
  ['number-nose-26', 16, 16, 480, 480],
  ['rw-ep-26', 528, 16, 480, 480],
  ['sidepod-26', 32, 528, 960, 240],
  ['rear-wing-flap-26', 32, 800, 960, 240],
  ['fw-ep-26', 16, 1072, 480, 240],
  ['fin-number-26', 528, 1072, 480, 360],
  ['marshal-badges-26', 32, 1472, 512, 192],
];

const DECAL_SPECS = [
  { name: 'fw-endplate-decal', zone: 'frontSpan', zoneId: 4, host: 'front-wing-static', region: 'fw-ep-26', patches: 2 },
  { name: 'rw-endplate-decal', zone: 'rearSpan', zoneId: 5, host: 'rear-wing-static', region: 'rw-ep-26', patches: 2 },
  { name: 'sidepod-louver-recess-decal', zone: 'bodyRearBridge', zoneId: 2, host: 'sidepod-left', region: null, patches: 2 },
  { name: 'engine-cover-louver-recess-decal', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-engine-cover', region: null, patches: 2 },
  { name: 'w17-nose-lower-flanks', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: null, patches: 2 },
  { name: 'nose-flank-vermilion', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: null, patches: 2 },
  { name: 'nose-flank-teal', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: null, patches: 2 },
  { name: 'nose-spear-vermilion', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: null, patches: 2 },
  { name: 'nose-shoulder-vermilion', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: null, patches: 2 },
  { name: 'nose-spear-teal', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: null, patches: 2 },
  { name: 'nose-decal-26', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: 'number-nose-26', patches: 1 },
  { name: 'sidepod-vermilion', zone: 'bodyRearBridge', zoneId: 2, host: 'sidepod-right', region: null, patches: 2 },
  { name: 'sidepod-teal', zone: 'bodyRearBridge', zoneId: 2, host: 'sidepod-right', region: null, patches: 2 },
  { name: 'sidepod-decal', zone: 'bodyRearBridge', zoneId: 2, host: 'sidepod-left', region: 'sidepod-26', patches: 2 },
  { name: 'shark-fin-trim', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-engine-cover', region: null, patches: 1 },
  { name: 'fin-decal-26', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-engine-cover', region: 'fin-number-26', patches: 2 },
  { name: 'fia-marshal-badges', zone: 'bodyRearBridge', zoneId: 2, host: 'envelope-monocoque', region: 'marshal-badges-26', patches: 1 },
  { name: 'rear-wing-decal', zone: 'rearWingFlap2Local', zoneId: 255, host: null, region: 'rear-wing-flap-26', patches: 1 },
];

const DETAIL_SPECS = [
  { name: 'rear-floor-stays', zone: 'dual:bridge+bodyRearBridge', zoneId: 254, detailCount: 2 },
  { name: 'nose-pitot', zone: 'front', zoneId: 0, detailCount: 1 },
  { name: 'sidepod-louvers', zone: 'bodyRearBridge', zoneId: 2, detailCount: 22 },
  { name: 'engine-cover-louvers', zone: 'bodyRearBridge', zoneId: 2, detailCount: 20 },
];

function computeMipStats(width, height, levels, gpuFormat) {
  const blockSize = (fmt) => (fmt === 'BC1' || fmt === 'ETC2_RGB' ? 8 : 16);
  let rgba8Bytes = 0;
  let desktopGpuBytes = 0;
  let mobileGpuBytes = 0;
  for (let i = 0; i < levels; i += 1) {
    const mw = Math.max(1, width >> i);
    const mh = Math.max(1, height >> i);
    rgba8Bytes += mw * mh * 4;
    const blocks = Math.ceil(mw / 4) * Math.ceil(mh / 4);
    desktopGpuBytes += blocks * blockSize(gpuFormat.desktop);
    mobileGpuBytes += blocks * blockSize(gpuFormat.mobile);
  }
  return { rgba8Bytes, desktopGpuBytes, mobileGpuBytes };
}

export function makeSyntheticKtx2({
  width = 64,
  height = 64,
  codec = 'UASTC',
  sRGB = true,
  alpha = false,
  corruptZstd = false,
  dropMip = false,
  zeroPayload = false,
  dfdSampleOverride = null,
} = {}) {
  const container = createDefaultContainer();
  container.vkFormat = 0;
  container.typeSize = 1;
  container.pixelWidth = width;
  container.pixelHeight = height;
  container.pixelDepth = 0;
  container.layerCount = 0;
  container.faceCount = 1;
  container.supercompressionScheme = codec === 'UASTC' ? 2 : 1;

  const fullMipCount = Math.floor(Math.log2(Math.max(width, height))) + 1;
  const mipCount = dropMip ? Math.max(1, fullMipCount - 1) : fullMipCount;
  container.levelCount = mipCount;

  const sampleTypes = dfdSampleOverride ?? (
    codec === 'ETC1S'
      ? (alpha ? [0, 15] : [0])
      : (alpha ? [3] : [0])
  );
  container.dataFormatDescriptor = [{
    vendorId: 0,
    descriptorType: 0,
    versionNumber: 2,
    descriptorBlockSize: 24 + sampleTypes.length * 16,
    colorModel: codec === 'UASTC' ? KHR_DF_MODEL_UASTC : KHR_DF_MODEL_ETC1S,
    colorPrimaries: 1,
    transferFunction: sRGB ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR,
    flags: 0,
    texelBlockDimension: [3, 3, 0, 0],
    bytesPlane: codec === 'UASTC' ? [16, 0, 0, 0, 0, 0, 0, 0] : [8, alpha ? 8 : 0, 0, 0, 0, 0, 0, 0],
    samples: sampleTypes.map((channelType, idx) => ({
      bitOffset: idx * 64,
      bitLength: codec === 'UASTC' ? 127 : 63,
      channelType,
      samplePosition: [0, 0, 0, 0],
      sampleLower: 0,
      sampleUpper: 0xffffffff,
    })),
  }];

  const levels = [];
  const imageDescs = [];
  for (let i = 0; i < mipCount; i += 1) {
    const mw = Math.max(1, width >> i);
    const mh = Math.max(1, height >> i);
    if (codec === 'UASTC') {
      const uncompressedByteLength = Math.ceil(mw / 4) * Math.ceil(mh / 4) * 16;
      const raw = new Uint8Array(uncompressedByteLength).fill(zeroPayload ? 0 : 0x5a);
      const levelData = corruptZstd
        ? new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03])
        : new Uint8Array(zstdCompressSync(raw));
      levels.push({ levelData, uncompressedByteLength });
    } else {
      const len = alpha ? 16 : 8;
      const levelData = new Uint8Array(len).fill(zeroPayload ? 0 : 0x33);
      levels.push({ levelData, uncompressedByteLength: 0 });
      imageDescs.push({
        imageFlags: 0,
        rgbSliceByteOffset: 0,
        rgbSliceByteLength: 8,
        alphaSliceByteOffset: alpha ? 8 : 0,
        alphaSliceByteLength: alpha ? 8 : 0,
      });
    }
  }
  container.levels = levels;
  if (codec === 'ETC1S') {
    container.globalData = {
      endpointCount: 4,
      selectorCount: 4,
      imageDescs,
      endpointsData: new Uint8Array([1, 2, 3, 4]),
      selectorsData: new Uint8Array([1, 2, 3, 4]),
      tablesData: new Uint8Array([1, 2, 3, 4]),
      extendedData: new Uint8Array(0),
    };
  }
  return writeKtx2(container);
}

export function makeSyntheticEnv({
  mtime = 0,
  osByte = 3,
  nanPixel = false,
  badAlpha = false,
  noHdr = false,
  nanSh = false,
  zeroSh = false,
  badQuantity = false,
  invertOrientation = false,
  badFaceOrder = false,
  unquantizedSh = false,
} = {}) {
  const width = 1536;
  const height = 2048;
  const cubeUvBytes = width * height * 4 * 2;
  const sphericalHarmonicsBytes = 108;
  const sizeLods = [512, 256, 128, 64, 32, 16, 16, 16, 16, 16, 16, 16];
  const sigmas = [0, 0.00390625, 0.0078125, 0.015625, 0.03125, 0.0625, 0.125, 0.215, 0.35, 0.446, 0.526, 0.582];
  const algorithm = {
    name: 'cpu-ray-lightformer-three-r149-cubeuv-spherical-gaussian',
    cubeSize: 512,
    sigma: 0.032,
    sizeLods,
    sigmas,
    shFixedPointScale: SH9_FIXED_POINT_SCALE,
  };
  const wireProtocol = {
    container: 'gzip',
    magic: 'FS01ENV1',
    magicBytes: 8,
    headerLengthOffset: 8,
    headerLengthType: 'uint32LE',
    headerEncoding: 'utf-8-json',
    dataAlignment: 4,
    cubeUvFormat: 'RGBA16F',
    cubeUvByteLength: cubeUvBytes,
    sphericalHarmonicsOffset: cubeUvBytes,
    sphericalHarmonicsByteLength: sphericalHarmonicsBytes,
  };
  const sphericalHarmonics = {
    offset: cubeUvBytes,
    byteLength: sphericalHarmonicsBytes,
    format: 'Float32LE',
    type: 'Float32',
    order: 2,
    bands: 3,
    coefficients: 9,
    layout: 'coefficient-major-RGB',
    quantity: badQuantity ? 'irradiance' : 'radiance',
    fixedPointScale: SH9_FIXED_POINT_SCALE,
    quantizationStep: 1 / SH9_FIXED_POINT_SCALE,
  };
  const webgpuConsumer = {
    textureType: 'DataTexture',
    format: 'RGBAFormat',
    type: 'HalfFloatType',
    colorSpace: 'linear-srgb',
    mapping: 'CubeUVReflectionMapping',
    flipY: false,
    generateMipmaps: false,
    isPMREMTexture: true,
    forbidPMREMNode: true,
    orientation: 'world-y-up',
    samplingMode: 'tsl-textureCubeUV-world-dir',
  };
  const header = {
    format: 'fs01-studio-env.v1',
    endianness: 'little',
    compression: 'gzip',
    textureDimensions: { width, height },
    gpuFormat: 'RGBA16F',
    colorSpace: 'linear',
    generateMipmaps: false,
    mipLevels: 12,
    layout: 'three-r149-cubeuv-full-texture-bottom-up',
    faceOrder: badFaceOrder ? ['+X', '-Y', '+Z', '-X', '+Y', '-Z'] : ['+X', '+Y', '+Z', '-X', '-Y', '-Z'],
    cubeUV: { offset: 0, byteLength: cubeUvBytes, bytesPerTexel: 8 },
    sphericalHarmonics,
    wireProtocol,
    webgpuConsumer,
    algorithm,
  };
  const magic = Buffer.from('FS01ENV1', 'ascii');
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8');
  const prefix = Buffer.alloc(12);
  magic.copy(prefix, 0);
  prefix.writeUInt32LE(headerBytes.byteLength, 8);
  const pad = Buffer.alloc((4 - ((prefix.length + headerBytes.length) % 4)) % 4);
  const cubeBuf = Buffer.alloc(cubeUvBytes);
  const neutralHalf = 0x3800;
  const brightHalf = noHdr ? 0x3b00 : 0x4400;
  const darkHalf = 0x2e00;
  for (let i = 0; i < cubeUvBytes; i += 8) {
    cubeBuf.writeUInt16LE(neutralHalf, i);
    cubeBuf.writeUInt16LE(neutralHalf, i + 2);
    cubeBuf.writeUInt16LE(neutralHalf, i + 4);
    cubeBuf.writeUInt16LE(0x3c00, i + 6);
  }
  const writeFace = (face, valueHalf) => {
    const cubeSize = 512;
    const col = face % 3;
    const row = Math.floor(face / 3);
    for (let y = 0; y < cubeSize; y += 1) {
      for (let x = 0; x < cubeSize; x += 1) {
        const off = ((row * cubeSize + y) * width + col * cubeSize + x) * 8;
        cubeBuf.writeUInt16LE(valueHalf, off);
        cubeBuf.writeUInt16LE(valueHalf, off + 2);
        cubeBuf.writeUInt16LE(valueHalf, off + 4);
      }
    }
  };
  writeFace(invertOrientation ? 4 : 1, brightHalf);
  writeFace(invertOrientation ? 1 : 4, darkHalf);
  if (nanPixel) cubeBuf.writeUInt16LE(0x7e00, 8);
  if (badAlpha) cubeBuf.writeUInt16LE(0x3800, 14);
  const shBuf = Buffer.alloc(sphericalHarmonicsBytes);
  for (let i = 0; i < 27; i += 1) {
    let val = 0;
    if (!zeroSh) {
      if (i < 3) val = 0.5;
      else if (i < 6) val = invertOrientation ? -0.25 : 0.25;
      else val = ((i % 5) - 2) / 64;
    }
    if (unquantizedSh && i === 0) val = 0.5001234;
    shBuf.writeFloatLE(val, i * 4);
  }
  if (nanSh) shBuf.writeFloatLE(Number.NaN, 12);
  const raw = Buffer.concat([prefix, headerBytes, pad, cubeBuf, shBuf]);
  const compressed = gzipSync(raw, { level: 1, mtime: 0 });
  compressed.writeUInt32LE(mtime >>> 0, 4);
  compressed[9] = osByte;
  return {
    bytes: compressed,
    uncompressedBytes: raw.byteLength,
    cubeUvBytes,
    sphericalHarmonicsBytes,
    header,
    sha256: sha256(compressed),
  };
}

function makeTriplanarBox(cx, cy, cz, hx, hy, hz, { crossAxisUv = false, degenerate = false, inverted = false } = {}) {
  const faces = [
    { n: [0, 1, 0], t: [1, 0, 0, 1], axis: 0, pts: [[cx - hx, cy + hy, cz - hz], [cx - hx, cy + hy, cz + hz], [cx + hx, cy + hy, cz + hz], [cx + hx, cy + hy, cz - hz]] },
    { n: [0, -1, 0], t: [1, 0, 0, 1], axis: 0, pts: [[cx - hx, cy - hy, cz + hz], [cx - hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz - hz], [cx + hx, cy - hy, cz + hz]] },
    { n: [0, 0, 1], t: [1, 0, 0, 1], axis: 1, pts: [[cx - hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz + hz], [cx + hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz + hz]] },
    { n: [0, 0, -1], t: [-1, 0, 0, 1], axis: 1, pts: [[cx + hx, cy - hy, cz - hz], [cx - hx, cy - hy, cz - hz], [cx - hx, cy + hy, cz - hz], [cx + hx, cy + hy, cz - hz]] },
    { n: [1, 0, 0], t: [0, 0, -1, 1], axis: 2, pts: [[cx + hx, cy - hy, cz + hz], [cx + hx, cy - hy, cz - hz], [cx + hx, cy + hy, cz - hz], [cx + hx, cy + hy, cz + hz]] },
    { n: [-1, 0, 0], t: [0, 0, 1, 1], axis: 2, pts: [[cx - hx, cy - hy, cz - hz], [cx - hx, cy - hy, cz + hz], [cx - hx, cy + hy, cz + hz], [cx - hx, cy + hy, cz - hz]] },
  ];
  const pos = [];
  const nrm = [];
  const uv = [];
  const tan = [];
  const idx = [];
  for (let f = 0; f < faces.length; f += 1) {
    const face = faces[f];
    const base = pos.length / 3;
    for (let k = 0; k < 4; k += 1) {
      const p = face.pts[k];
      pos.push(p[0], p[1], p[2]);
      nrm.push(...face.n);
      tan.push(...face.t);
      const rawUv = face.axis === 0 ? [p[0] * 1.6, p[2] * 1.6]
        : face.axis === 1 ? [p[0] * 1.6, p[1] * 1.6]
          : [p[2] * 1.6, p[1] * 1.6];
      const uVal = (crossAxisUv && f === 0 && k === 0) ? rawUv[0] + 0.5 : rawUv[0];
      uv.push(uVal / 16 + 0.5, rawUv[1] / 16 + 0.5);
    }
    if (inverted && f === 0) {
      idx.push(base, base + 2, base + 1, base, base + 3, base + 2);
    } else if (degenerate && f === 0) {
      idx.push(base, base, base + 2, base, base + 2, base + 3);
    } else {
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  return {
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    uvs: new Float32Array(uv),
    tangents: new Float32Array(tan),
    indices: new Uint16Array(idx),
  };
}

function makeQuad(cx, y, cz, hx, hz, { badTangent = false, buriedY = null } = {}) {
  const y0 = buriedY ?? y;
  const positions = new Float32Array([
    cx - hx, y0, cz - hz,
    cx - hx, y, cz + hz,
    cx + hx, y, cz + hz,
    cx + hx, y, cz - hz,
  ]);
  const normals = new Float32Array([
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([0, 0, 0, 1, 1, 1, 1, 0]);
  const t = badTangent ? [0.2, 0.9797959, 0, 1] : [1, 0, 0, 1];
  const tangents = new Float32Array([...t, ...t, ...t, ...t]);
  const indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
  return { positions, normals, uvs, tangents, indices };
}

function makeRearWingAnalyticStrip({ badOffset = false } = {}) {
  const surface = { chord: 0.124, thickness: 0.011, camber: 0.052, spanCamber: 0.008, halfSpan: 0.511, verticalOffset: 0.0028 };
  const nu = 13;
  const nz = 5;
  const pos = [];
  const nrm = [];
  const uv = [];
  const tan = [];
  const idx = [];
  for (let iz = 0; iz < nz; iz += 1) {
    const z = -0.4 + (0.8 * iz) / (nz - 1);
    const fracZ = z / surface.halfSpan;
    for (let iu = 0; iu < nu; iu += 1) {
      const u = 0.2 + (0.64 * iu) / (nu - 1);
      const x = surface.spanCamber * fracZ * fracZ - u * surface.chord;
      const sqrtU = Math.sqrt(u);
      const yc = -surface.camber * surface.chord * 4 * u * (1 - u) * (1 - 0.15 * u);
      const yt = 0.5 * surface.thickness * (2.969 * sqrtU - 1.26 * u - 3.516 * u * u + 2.843 * u * u * u - 1.015 * u ** 4);
      const surfaceY = yc - yt + surface.spanCamber * fracZ * fracZ;
      const offset = badOffset ? -0.005 : surface.verticalOffset;
      const y = surfaceY - offset;
      pos.push(x, y, z);
      nrm.push(0, -1, 0);
      tan.push(1, 0, 0, 1);
      uv.push(iu / (nu - 1), 1 - iz / (nz - 1));
    }
  }
  for (let iz = 0; iz < nz - 1; iz += 1) {
    for (let iu = 0; iu < nu - 1; iu += 1) {
      const a = iz * nu + iu;
      const b = a + 1;
      const c = a + nu;
      const d = c + 1;
      idx.push(a, d, b, a, c, d);
    }
  }
  return {
    surface,
    positions: new Float32Array(pos),
    normals: new Float32Array(nrm),
    uvs: new Float32Array(uv),
    tangents: new Float32Array(tan),
    indices: new Uint16Array(idx),
  };
}

export async function buildSyntheticGlb(options = {}) {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  const doc = new Document();
  const buffer = doc.createBuffer();
  const scene = doc.createScene('fs01-2026-car');
  doc.getRoot().setDefaultScene(scene);
  const root = doc.createNode('bodywork');
  scene.addChild(root);

  const blendMat = doc.createMaterial('decal-blend').setAlphaMode('BLEND');
  const opaqueMat = doc.createMaterial('opaque').setAlphaMode('OPAQUE');
  const nodesMeta = [];

  const addPrim = ({ name, geom, parent, material, zoneId, zoneOverride = null, weights = null, meta }) => {
    const count = geom.positions.length / 3;
    const prim = doc.createPrimitive()
      .setAttribute('POSITION', doc.createAccessor(name + ':pos').setType('VEC3').setArray(geom.positions).setBuffer(buffer))
      .setAttribute('NORMAL', doc.createAccessor(name + ':nrm').setType('VEC3').setArray(geom.normals).setBuffer(buffer))
      .setAttribute('TEXCOORD_0', doc.createAccessor(name + ':uv').setType('VEC2').setArray(geom.uvs).setBuffer(buffer))
      .setAttribute('TANGENT', doc.createAccessor(name + ':tan').setType('VEC4').setArray(geom.tangents).setBuffer(buffer))
      .setIndices(doc.createAccessor(name + ':idx').setType('SCALAR').setArray(geom.indices).setBuffer(buffer))
      .setMaterial(material);
    const zoneArr = new Uint8Array(count).fill(zoneOverride ?? zoneId);
    const zoneAcc = doc.createAccessor(name + ':zone').setType('SCALAR').setArray(zoneArr).setBuffer(buffer);
    if (options.normalizeZoneId && name === 'envelope-monocoque') zoneAcc.setNormalized(true);
    prim.setAttribute('_ZONE_ID', zoneAcc);
    if (weights) {
      prim.setAttribute('_ZONE_WEIGHT', doc.createAccessor(name + ':w').setType('SCALAR').setArray(weights).setBuffer(buffer));
    }
    const mesh = doc.createMesh(name).addPrimitive(prim);
    const node = doc.createNode(name).setMesh(mesh);
    parent.addChild(node);
    nodesMeta.push({
      ...meta,
      name,
      nodeName: name,
      vertexCount: count,
      triangleCount: geom.indices.length / 3,
      zoneId,
    });
  };

  const hostCenters = new Map();
  CORE_MESH_NAMES.forEach((name, i) => {
    const cx = (i - 4) * 0.5;
    const cy = 0.25;
    const cz = 0;
    const hx = 0.18;
    const hy = 0.12;
    const hz = 0.18;
    hostCenters.set(name, { cx, cy, cz, hx, hy, hz });
    const geom = makeTriplanarBox(cx, cy, cz, hx, hy, hz, {
      crossAxisUv: Boolean(options.crossAxisUv && i === 0),
      degenerate: Boolean(options.degenerate && i === 0),
      inverted: Boolean(options.inverted && i === 0),
    });
    const zId = i % 7;
    addPrim({
      name,
      geom,
      parent: root,
      material: opaqueMat,
      zoneId: zId,
      zoneOverride: (options.mismatchZoneId && i === 0) ? ((zId + 1) % 7)
        : (options.invalidZoneId && i === 0) ? 7
          : null,
      meta: {
        primitiveRole: 'closedShell',
        coordinateSpace: 'unmapped-ref-source',
        zone: ['front', 'rear', 'bodyRearBridge', 'gearbox', 'frontSpan', 'rearSpan', 'bridge'][zId],
        uvQuantization: { offset: [-8, -8], scale: [16, 16] },
        localPivot: [0, 0, 0],
      },
    });
  });

  const atlasByRegion = new Map(ATLAS_LAYOUT.map(([rName, x, y, w, h]) => [rName, {
    texture: 'textures/decalAtlas.ktx2',
    region: rName,
    uvTopLeft: [x / 1024, y / 2048],
    uvSize: [w / 1024, h / 2048],
    uvClamp: [(x + 0.5) / 1024, (y + 0.5) / 2048, (x + w - 0.5) / 1024, (y + h - 0.5) / 2048],
    maxSafeMipLevel: 4,
    gutterPx: 16,
    sRGB: true,
    texelOrigin: 'top-left',
    flipY: false,
    uvTransform: 'uv*uvSize+uvTopLeft',
  }]));

  const flapNode = doc.createNode('rear-wing-flap2')
    .setTranslation(options.badFlapTranslation ? [-2.1, 0.872, 0] : [-2.248, 0.872, 0])
    .setRotation(
      options.badFlapRotation
        ? [0, 0, Math.sin(-0.1), Math.cos(-0.1)]
        : [0, 0, Math.sin(-0.34 * 0.5), Math.cos(-0.34 * 0.5)],
    );
  if (options.badFlapScale) {
    flapNode.setScale([1, 1.05, 1]);
  }
  root.addChild(flapNode);

  let nextPatchId = 0;
  for (const spec of DECAL_SPECS) {
    const patchIds = Array.from({ length: spec.patches }, () => nextPatchId++);
    const isText = spec.region !== null;
    const renderHints = isText
      ? { alphaMode: 'BLEND', blendMode: 'straight-alpha', premultipliedAlpha: false, depthWrite: false, polygonOffset: { factor: -1, units: -1 } }
      : { alphaMode: 'OPAQUE', blendMode: 'opaque', depthWrite: true, polygonOffset: { factor: -1, units: -1 } };
    if (spec.name === 'rear-wing-decal') {
      const strip = makeRearWingAnalyticStrip({ badOffset: Boolean(options.badRearWingDecal) });
      addPrim({
        name: spec.name,
        geom: strip,
        parent: options.badRearWingParent ? root : flapNode,
        material: blendMat,
        zoneId: spec.zoneId,
        meta: {
          primitiveRole: 'decalPatch',
          logicalGroupId: spec.name,
          patchIds,
          coordinateSpace: 'rear-wing-flap2-local',
          parentNode: 'rear-wing-flap2',
          deformationMode: 'rear-wing-flap2-local',
          zone: spec.zone,
          uvTopDown: true,
          hostShells: [],
          rayMisses: 0,
          buriedVertices: 0,
          quantizedBuriedVertices: 0,
          minClearanceM: 0.0028,
          clearanceLowerBoundM: 0.0025,
          clearanceMethod: 'analytic-active-flap-underside',
          analyticSampleCount: 65,
          analyticSurface: strip.surface,
          atlasBinding: atlasByRegion.get(spec.region),
          renderHints,
          localPivot: [-2.248, 0.872, 0],
          activePivot: {
            name: 'rear-wing-flap2',
            role: 'activeAeroPivot',
            basePosition: [-2.248, 0.872, 0],
            baseAngle: -0.34,
            aeroScale: 0.88,
            localDeformationRule: 'z*=rearSpanScale',
          },
        },
      });
    } else {
      const box = hostCenters.get(spec.host);
      const isSharkFin = spec.name === 'shark-fin-trim';
      const geom = makeQuad(box.cx, box.cy + box.hy + 0.015, box.cz, 0.05, 0.05, {
        badTangent: Boolean(options.badTangent && isSharkFin),
        buriedY: (options.buriedDecal && isSharkFin) ? box.cy : null,
      });
      const hostList = spec.host === 'sidepod-left' || spec.host === 'sidepod-right'
        ? ['sidepod-left', 'sidepod-right']
        : [spec.host];
      addPrim({
        name: spec.name,
        geom,
        parent: root,
        material: isText ? blendMat : opaqueMat,
        zoneId: spec.zoneId,
        meta: {
          primitiveRole: 'decalPatch',
          logicalGroupId: spec.name,
          patchIds,
          coordinateSpace: 'unmapped-ref-source',
          zone: spec.zone,
          uvTopDown: true,
          hostShells: hostList,
          rayMisses: 0,
          buriedVertices: 0,
          quantizedBuriedVertices: 0,
          minClearanceM: 0.015,
          clearanceLowerBoundM: 0.012,
          atlasBinding: isText ? atlasByRegion.get(spec.region) : null,
          renderHints,
          localPivot: [0, 0, 0],
        },
      });
    }
  }

  for (const spec of DETAIL_SPECS) {
    const geom = makeQuad(0, 1.0, 0, 0.05, 0.05);
    const isStays = spec.name === 'rear-floor-stays';
    const weights = isStays && !options.missingStayWeight
      ? new Float32Array([0, 0, 1, 1])
      : (!isStays && options.extraZoneWeight ? new Float32Array([0, 0, 1, 1]) : null);
    addPrim({
      name: spec.name,
      geom,
      parent: root,
      material: opaqueMat,
      zoneId: spec.zoneId,
      weights,
      meta: {
        primitiveRole: 'detailMesh',
        coordinateSpace: 'unmapped-ref-source',
        parentNode: 'bodywork',
        zone: spec.zone,
        detailCount: spec.detailCount,
        localPivot: [0, 0, 0],
        ...(isStays ? {
          deformationMode: 'dual-anchor-sweep',
          dualZone: {
            primaryZone: 'bridge',
            primaryZoneId: 6,
            secondaryZone: 'bodyRearBridge',
            secondaryZoneId: 2,
            weightAttribute: '_ZONE_WEIGHT',
            weightComponentType: 5126,
          },
        } : {}),
      },
    });
  }

  if (!options.skipQuantize) {
    doc.createExtension(KHRMeshQuantization).setRequired(true);
    await doc.transform(quantize({
      pattern: /^(POSITION|NORMAL|TANGENT|TEXCOORD_\d+)$/,
      quantizationVolume: 'mesh',
      quantizePosition: 14,
      quantizeNormal: 8,
      quantizeTexcoord: 14,
    }));
  }
  if (!options.skipMeshopt) {
    doc.createExtension(EXTMeshoptCompression)
      .setRequired(true)
      .setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER });
  }
  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder });
  const glb = await io.writeBinary(doc);
  return {
    glb,
    nodesMeta,
    vertexCount: nodesMeta.reduce((s, n) => s + n.vertexCount, 0),
    triangleCount: nodesMeta.reduce((s, n) => s + n.triangleCount, 0),
  };
}

let cachedBase = null;

async function getBaseFixtureData() {
  if (cachedBase) return cachedBase;
  const sourceHash = computeSourceHash();
  const { glb, nodesMeta, vertexCount, triangleCount } = await buildSyntheticGlb();
  const regions = ATLAS_LAYOUT.map(([name, x, y, width, height]) => ({
    name,
    x,
    y,
    width,
    height,
    uvTopLeft: [x / 1024, y / 2048],
    uvSize: [width / 1024, height / 2048],
    uvClamp: [(x + 0.5) / 1024, (y + 0.5) / 2048, (x + width - 0.5) / 1024, (y + height - 0.5) / 2048],
  }));
  const textures = TEXTURE_SPECS.map((spec) => {
    const width = spec.name === 'decalAtlas' ? 1024 : 64;
    const height = spec.name === 'decalAtlas' ? 2048 : 64;
    const levels = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const bytes = makeSyntheticKtx2({ width, height, codec: spec.codec, sRGB: spec.sRGB, alpha: spec.alpha });
    const gpuFormat = spec.codec === 'UASTC'
      ? { desktop: 'BC7', mobile: 'ASTC_4x4' }
      : { desktop: spec.alpha ? 'BC3' : 'BC1', mobile: spec.alpha ? 'ETC2_RGBA' : 'ETC2_RGB' };
    const mem = computeMipStats(width, height, levels, gpuFormat);
    const wrapS = spec.repeat || spec.name === 'torsionStripe' ? 'repeat' : 'clamp-to-edge';
    const wrapT = spec.repeat ? 'repeat' : 'clamp-to-edge';
    return {
      bytes,
      record: {
        kind: 'texture',
        name: spec.name,
        url: `textures/${spec.name}.ktx2`,
        sha256: sha256(bytes),
        bytes: bytes.byteLength,
        sourceHash,
        toolVersions: { ...MANIFEST_TOOL_VERSIONS },
        primitiveRole: null,
        vertexCount: 0,
        triangleCount: 0,
        textureDimensions: { width, height },
        mipLevels: levels,
        gpuFormat,
        sRGB: spec.sRGB,
        codec: spec.codec,
        supercompressionScheme: spec.codec === 'UASTC' ? 2 : 1,
        alpha: spec.alpha,
        isNormalMap: Boolean(spec.isNormalMap),
        texelOrigin: 'top-left',
        flipY: false,
        ...(spec.name === 'carbonNormal' ? { normalYConvention: 'opengl' } : {}),
        ...(spec.name === 'carbonPbr' ? {
          pbrEncoding: 'gltf-roughness-g-metallic-b-anisotropy-r',
          valueSpace: 'absolute',
          channels: { r: 'anisotropy', g: 'roughness', b: 'metallic', a: 'unused' },
        } : {}),
        ...(spec.name === 'decalAtlas' ? {
          atlas: { width: 1024, height: 2048, gutterPx: 16, maxSafeMipLevel: 4, regions: structuredClone(regions) },
        } : {}),
        sampler: { repeat: spec.repeat, wrapS, wrapT },
        encoder: { normalMap: Boolean(spec.isNormalMap) },
        ...mem,
      },
    };
  });
  const env = makeSyntheticEnv();
  const manifest = {
    schema: 'fs01.assets.v1',
    version: 1,
    stage: 'R2',
    contract: 'v5.2',
    sourceHash,
    toolVersions: { ...MANIFEST_TOOL_VERSIONS },
    coordinates: { units: 'm', angles: 'rad', handedness: 'right', forward: '+X', up: '+Y', right: '+Z' },
    activeNodes: [{
      name: 'rear-wing-flap2',
      role: 'activeAeroPivot',
      basePosition: [-2.248, 0.872, 0],
      baseAngle: -0.34,
      aeroScale: 0.88,
      localDeformationRule: 'z*=rearSpanScale',
    }],
    sourceStats: {
      closedShellCount: 36,
      allWatertight: true,
      allPositiveVolume: true,
      referenceCoordinateSpace: 'unmapped-ref-source',
      floorRefMapping: { nonIdentity: true },
      positionDequantization: { preStep: 'apply-node-matrix' },
      uvQuantizationByRole: { closedShell: { scale: [16, 16], offset: [-8, -8] }, decalPatch: { scale: [1, 1], offset: [0, 0] }, detailMesh: 'per-node' },
    },
    sourceCoverage: {
      sceneSourceCount: SCENE_SOURCES.length,
      carSourceCount: CAR_SOURCES.length,
      originalCount: SCENE_SOURCES.length + CAR_SOURCES.length,
      sceneSources: [...SCENE_SOURCES],
      carSources: [...CAR_SOURCES],
      outputTextureCount: 14,
      addedSources: ['carbonNormal', 'carbonPbr'],
      atlas: { width: 1024, height: 2048, gutterPx: 16, maxSafeMipLevel: 4, regions },
    },
    environment: env.header.algorithm,
    parameterMatrix: {
      cases: 81,
      steeringAnglesDeg: [0, 18, -18],
      failures: [],
      maxima: {
        rearBodyGapMm: 0,
        rearWingPylonOverlapMm: 0,
        floorWheelPenetrations: 0,
        bargeboardMaxAbsZ: 0.85,
        frontWingMaxAbsZ: 0.90,
        decalRayMisses: 0,
        rayMisses: 0,
        buriedVertices: 0,
        bargeboardFrontExcessM: 0,
        missingAttachments: 0,
        floorStayMisses: 0,
        quantizedDecalBuriedVertices: 0,
        rearWingDecalMaxErrMm: 0.12,
        rearFloorStaysMaxErrMm: 0.16,
      },
    },
    nodes: nodesMeta,
    artifacts: [
      {
        kind: 'mesh',
        name: 'fs01-2026-car',
        url: 'fs01-2026-car.glb',
        sha256: sha256(glb),
        bytes: glb.byteLength,
        gzipBytes: gzip9(glb).byteLength,
        sourceHash,
        toolVersions: { ...MANIFEST_TOOL_VERSIONS },
        primitiveRole: ['closedShell', 'decalPatch', 'detailMesh'],
        vertexCount,
        triangleCount,
        textureDimensions: null,
        mipLevels: 0,
        gpuFormat: null,
        sRGB: null,
      },
      ...textures.map((t) => t.record),
      {
        kind: 'environment',
        name: 'studio-env',
        url: 'studio-env.bin',
        sha256: env.sha256,
        bytes: env.bytes.byteLength,
        sourceHash,
        toolVersions: { ...MANIFEST_TOOL_VERSIONS },
        primitiveRole: null,
        vertexCount: 0,
        triangleCount: 0,
        textureDimensions: { width: 1536, height: 2048 },
        mipLevels: 12,
        gpuFormat: 'RGBA16F',
        sRGB: false,
        format: 'fs01-studio-env.v1',
        compression: 'gzip',
        generateMipmaps: false,
        uncompressedBytes: env.uncompressedBytes,
        cubeUvBytes: env.cubeUvBytes,
        sphericalHarmonicsBytes: env.sphericalHarmonicsBytes,
        layout: env.header.layout,
        wireProtocol: env.header.wireProtocol,
        sphericalHarmonics: env.header.sphericalHarmonics,
        webgpuConsumer: env.header.webgpuConsumer,
      },
    ],
  };
  cachedBase = { glb, textures, env, manifest };
  return cachedBase;
}

export async function writeValidFixture(dir, mutator = null) {
  const base = await getBaseFixtureData();
  mkdirSync(join(dir, 'textures'), { recursive: true });
  const state = {
    glb: new Uint8Array(base.glb),
    textures: new Map(base.textures.map((t) => [t.record.name, new Uint8Array(t.bytes)])),
    env: Buffer.from(base.env.bytes),
    manifest: structuredClone(base.manifest),
  };
  if (mutator) await mutator(state, { buildSyntheticGlb, makeSyntheticKtx2, makeSyntheticEnv, patchGlbJson });
  writeFileSync(join(dir, 'fs01-2026-car.glb'), state.glb);
  for (const [name, bytes] of state.textures) {
    writeFileSync(join(dir, 'textures', `${name}.ktx2`), bytes);
  }
  writeFileSync(join(dir, 'studio-env.bin'), state.env);
  writeFileSync(join(dir, 'manifest.v1.json'), stableJson(state.manifest));
  return state;
}

export function syncArtifactMeta(state, url, bytes, { updateGzip = false } = {}) {
  const rec = state.manifest.artifacts.find((a) => a.url === url);
  rec.bytes = bytes.byteLength;
  rec.sha256 = sha256(bytes);
  if (updateGzip) rec.gzipBytes = gzip9(bytes).byteLength;
}
