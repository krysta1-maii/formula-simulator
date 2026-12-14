import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  read as readKTX2,
  KHR_DF_MODEL_ETC1S,
  KHR_DF_MODEL_UASTC,
  KHR_DF_TRANSFER_LINEAR,
  KHR_DF_TRANSFER_SRGB
} from 'ktx-parse';
import {
  SCENE_SOURCES,
  CAR_SOURCES,
  CARBON_TEXTURE_SIZE,
  CANVAS_TEXT_LANG,
  ATLAS_WIDTH,
  ATLAS_HEIGHT,
  ATLAS_GUTTER_PX,
  ATLAS_MAX_SAFE_MIP_LEVEL,
  ATLAS_LAYOUT,
  ATLAS_REGIONS,
  assertDeterministicTextEnvironment,
  downsampleRgbaDeterministic,
  getAtlasBinding,
  extractFunction,
  rasterizeCarTexture,
  rasterizeOriginalSources,
  makeDecalAtlas,
  createCarbonPBRMaps
} from '../src/raster.mjs';
import {
  bakeTextures,
  createAssetBakePool,
  resolveAssetWorkerBudget,
  encodeRawKTX2,
  calculateGpuBytes,
  TEXTURE_ENVIRONMENT_BUDGET_BYTES,
  RESERVED_MANIFEST_BYTES
} from '../src/texture-baker.mjs';
import {
  createEnvironment,
  createEnvironmentAsync,
  writeCaptureRows,
  blurHalfRows,
  readEnvironment,
  float16,
  packFloat16,
  quantizeSh9Coefficient,
  SH9_FIXED_POINT_SCALE,
  CUBE_UV_WIDTH,
  CUBE_UV_HEIGHT,
  CUBE_UV_SIZE_LODS,
  CUBE_UV_SIGMAS
} from '../src/environment-baker.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha = (data) => createHash('sha256').update(data).digest('hex');
const pot = (value) => value > 0 && (value & (value - 1)) === 0;
const expectedMips = (width, height) => Math.floor(Math.log2(Math.max(width, height))) + 1;

const TILING_TEXTURES = new Set([
  'carbon',
  'carbonBump',
  'rubber',
  'rubberBump',
  'radiatorCore',
  'carbonNormal',
  'carbonPbr'
]);

const EXPLICIT_WRAP_REPEAT = new Set(['torsionStripe']);
const LINEAR_TEXTURES = new Set(['carbonBump', 'rubberBump', 'carbonNormal', 'carbonPbr']);

let basisModulePromise = null;
async function loadBasisTranscoder() {
  if (!basisModulePromise) {
    const basisDir = path.join(PACKAGE_ROOT, 'node_modules/three/examples/jsm/libs/basis');
    const jsCode = readFileSync(path.join(basisDir, 'basis_transcoder.js'), 'utf8');
    const wasmBinary = readFileSync(path.join(basisDir, 'basis_transcoder.wasm'));
    const nodeRequire = createRequire(import.meta.url);
    const BASIS = new Function('require', '__dirname', '__filename', jsCode + '\nreturn BASIS;')(
      nodeRequire,
      basisDir,
      path.join(basisDir, 'basis_transcoder.js')
    );
    basisModulePromise = BASIS({ wasmBinary }).then((mod) => {
      mod.initializeBasis();
      return mod;
    });
  }
  return basisModulePromise;
}

async function decodeKtx2Rgba(bytes, level = 0) {
  const mod = await loadBasisTranscoder();
  const ktx2 = new mod.KTX2File(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  try {
    assert.ok(ktx2.isValid(), 'KTX2File must be valid');
    assert.ok(ktx2.startTranscoding(), 'KTX2File.startTranscoding must succeed');
    const cTFRGBA32 = 13;
    const width = Math.max(1, ktx2.getWidth() >> level);
    const height = Math.max(1, ktx2.getHeight() >> level);
    const dstSize = ktx2.getImageTranscodedSizeInBytes(level, 0, 0, cTFRGBA32);
    const rgba = new Uint8Array(dstSize);
    assert.ok(ktx2.transcodeImage(rgba, level, 0, 0, cTFRGBA32, 0, -1, -1), 'KTX2File.transcodeImage must succeed');
    return { rgba, width, height, hasAlpha: ktx2.getHasAlpha(), isUASTC: ktx2.isUASTC() };
  } finally {
    ktx2.close();
    ktx2.delete();
  }
}

function halfToNumber(half) {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function alphaBounds(data, width, height, threshold = 0) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (data[(y * width + x) * 4 + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    padL: minX,
    padR: width - 1 - maxX,
    padT: minY,
    padB: height - 1 - maxY
  };
}

function pearson(xs, ys) {
  let sx = 0, sy = 0;
  for (let i = 0; i < xs.length; i += 1) { sx += xs[i]; sy += ys[i]; }
  const mx = sx / xs.length;
  const my = sy / ys.length;
  let num = 0, dx2 = 0, dy2 = 0;
  for (let i = 0; i < xs.length; i += 1) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  return num / Math.sqrt(dx2 * dy2);
}

test('extractFunction handles regex literals, character classes, division, and nested template literals', () => {
  const sample = [
    'function complexHelper(a, b) {',
    '  const ratio = a / b / 2;',
    '  const re1 = /[}"\'/]+/gi;',
    '  const re2 = returnRegex ? /\\{foo\\}/ : /bar\\}/;',
    '  const msg = `outer ${ { nested: `inner ${a + 1} } text` }.nested } end`;',
    '  return { ratio, re1, re2, msg };',
    '}',
    'function trailing() { return 1; }'
  ].join('\n');
  const extracted = extractFunction(sample, 'complexHelper');
  assert.ok(extracted.startsWith('function complexHelper(a, b) {'));
  assert.ok(extracted.endsWith('  return { ratio, re1, re2, msg };\n}'));
  assert.ok(!extracted.includes('function trailing'));
});

test('DejaVu font LICENSE.txt includes complete Bitstream Vera and Arev Fonts copyright notices', async () => {
  const license = await readFile(path.join(PACKAGE_ROOT, 'fonts/LICENSE.txt'), 'utf8');
  assert.match(license, /Copyright \(c\) 2003 by Bitstream, Inc\./);
  assert.match(license, /Arev Fonts Copyright/);
  assert.match(license, /Copyright \(c\) 2006 by Tavmjong Bah\./);
});

test('18 active source items (unused legacy venue textures and padPlate removed), repeat/wrapS/wrapT, merged 7-region POT atlas with transparent gutters, and unified 512px carbon PBR', async () => {
  const sceneJs = await readFile(new URL('../src/legacy-geometry/10-scene.js', import.meta.url), 'utf8');
  const createFunctions = sceneJs.match(/^function create[A-Za-z0-9_]*Texture\(/gm) ?? [];
  assert.equal(createFunctions.length, 13, 'legacy 10-scene.js retains 13 create*Texture functions (unused legacy venue textures excluded from active pipeline)');
  assert.equal(SCENE_SOURCES.length, 7);
  for (const removed of [
    'createProvingGroundTexture',
    'createAsphaltTexture',
    'createFloorTexture',
    'createFloorGlowTexture',
    'createShadowTexture',
    'createBaseGaugeTexture',
    'createMaterials#padPlate',
  ]) {
    assert.equal(SCENE_SOURCES.includes(removed), false);
  }
  assert.equal(CAR_SOURCES.length, 11);
  assert.equal(SCENE_SOURCES.length + CAR_SOURCES.length, 18);

  const first = rasterizeOriginalSources();
  const second = rasterizeOriginalSources();
  for (const group of ['scene', 'car', 'decals']) {
    assert.deepEqual(Object.keys(first[group]), Object.keys(second[group]));
    for (const [name, raster] of Object.entries(first[group])) {
      assert.equal(raster.data.length, raster.width * raster.height * 4, name);
      assert.equal(sha(raster.data), sha(second[group][name].data), name + ' pixel SHA');
    }
  }
  assert.equal(Object.keys(first.scene).length, 7);
  for (const removed of ['provingGround', 'asphalt', 'floor', 'floorGlow', 'shadow', 'baseGauge', 'padPlate']) {
    assert.equal(first.scene[removed], undefined);
  }
  assert.equal(first.scene.carbon.width, 512);
  assert.equal(first.scene.carbonBump.width, 512);
  assert.equal(first.scene.brakeRotor.width, 1024);
  assert.equal(first.car.vernierDial.width, 1024);
  assert.equal(first.car.torsionStripe.width, 1024);
  assert.equal(Object.keys(first.car).length, 4);
  assert.equal(Object.keys(first.decals).length, 7, '7 unique car decal functions (merged sidepod-26, padPlate removed)');
  assert.equal(first.decals['padPlate'], undefined);
  assert.ok(first.decals['sidepod-26']);
  assert.equal(first.decals['sidepod-26-left'], undefined);
  assert.equal(first.decals['sidepod-26-right'], undefined);

  const sidepodLeft = rasterizeCarTexture('textMaterialSidepod', 'left');
  const sidepodRight = rasterizeCarTexture('textMaterialSidepod', 'right');
  assert.equal(sha(sidepodLeft.data), sha(sidepodRight.data), 'sidepod left/right must be byte-identical');

  for (const [name, raster] of [...Object.entries(first.scene), ...Object.entries(first.car)]) {
    if (TILING_TEXTURES.has(name)) {
      assert.ok(Array.isArray(raster.repeat), name + ' must have repeat');
      assert.equal(raster.wrapS, 'repeat', name + ' wrapS');
      assert.equal(raster.wrapT, 'repeat', name + ' wrapT');
    } else if (EXPLICIT_WRAP_REPEAT.has(name)) {
      assert.equal(raster.repeat, null, name + ' repeat must be null');
      assert.equal(raster.wrapS, 'repeat', name + ' wrapS (circumferential)');
      assert.equal(raster.wrapT, 'clamp-to-edge', name + ' wrapT (axial)');
    } else {
      assert.equal(raster.repeat, null, name + ' repeat must be null');
      assert.equal(raster.wrapS, 'clamp-to-edge', name + ' wrapS');
      assert.equal(raster.wrapT, 'clamp-to-edge', name + ' wrapT');
    }
  }

  for (const [name, raster] of Object.entries(first.decals)) {
    const bounds = alphaBounds(raster.data, raster.width, raster.height);
    assert.ok(bounds.maxX > bounds.minX && bounds.maxY > bounds.minY, name + ' must contain visible ink');
    assert.ok(bounds.minX > 0 && bounds.minY > 0, name + ' must not clip top/left edge');
    assert.ok(bounds.maxX < raster.width - 1 && bounds.maxY < raster.height - 1, name + ' must not clip bottom/right edge');
    if (name === 'sidepod-26') {
      assert.ok(bounds.padT >= 16, 'sidepod-26 top margin >= 16 px (got ' + bounds.padT + ')');
      assert.ok(bounds.padB >= 16, 'sidepod-26 bottom margin >= 16 px (got ' + bounds.padB + ')');
    }
  }

  assert.equal(ATLAS_WIDTH, 1024);
  assert.equal(ATLAS_HEIGHT, 2048);
  assert.equal(ATLAS_GUTTER_PX, 16);
  assert.equal(ATLAS_MAX_SAFE_MIP_LEVEL, 4);
  assert.equal(ATLAS_LAYOUT.length, 7);
  const atlasA = makeDecalAtlas(first.decals);
  const atlasB = makeDecalAtlas(second.decals);
  assert.deepEqual([atlasA.width, atlasA.height], [ATLAS_WIDTH, ATLAS_HEIGHT]);
  assert.equal(atlasA.regions.length, 7);
  assert.equal(sha(atlasA.data), sha(atlasB.data));

  for (let i = 0; i < atlasA.regions.length; i += 1) {
    const region = atlasA.regions[i];
    assert.equal(region.x % 4, 0, region.name + ' x 4x4 aligned');
    assert.equal(region.y % 4, 0, region.name + ' y 4x4 aligned');
    assert.equal(region.width % 4, 0, region.name + ' width 4x4 aligned');
    assert.equal(region.height % 4, 0, region.name + ' height 4x4 aligned');
    assert.ok(region.x >= ATLAS_GUTTER_PX && region.y >= ATLAS_GUTTER_PX, region.name + ' outer top/left gutter >= 16 px');
    assert.ok(region.x + region.width <= atlasA.width - ATLAS_GUTTER_PX, region.name + ' outer right gutter >= 16 px');
    assert.ok(region.y + region.height <= atlasA.height - ATLAS_GUTTER_PX, region.name + ' outer bottom gutter >= 16 px');
    assert.deepEqual(region.uvClamp, [
      (region.x + 0.5) / ATLAS_WIDTH,
      (region.y + 0.5) / ATLAS_HEIGHT,
      (region.x + region.width - 0.5) / ATLAS_WIDTH,
      (region.y + region.height - 0.5) / ATLAS_HEIGHT
    ]);
    assert.equal(region.maxSafeMipLevel, ATLAS_MAX_SAFE_MIP_LEVEL);
    assert.deepEqual(getAtlasBinding(region.name).uvClamp, region.uvClamp);
    assert.equal(ATLAS_REGIONS[region.name].name, region.name);

    for (let j = i + 1; j < atlasA.regions.length; j += 1) {
      const other = atlasA.regions[j];
      const gapX = Math.max(other.x - (region.x + region.width), region.x - (other.x + other.width));
      const gapY = Math.max(other.y - (region.y + region.height), region.y - (other.y + other.height));
      assert.ok(Math.max(gapX, gapY) >= 32, region.name + ' vs ' + other.name + ' gap >= 32 px');
    }

    for (let y = region.y - ATLAS_GUTTER_PX; y < region.y + region.height + ATLAS_GUTTER_PX; y += 1) {
      for (let x = region.x - ATLAS_GUTTER_PX; x < region.x + region.width + ATLAS_GUTTER_PX; x += 1) {
        if (x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height) continue;
        assert.equal(atlasA.data[(y * atlasA.width + x) * 4 + 3], 0, region.name + ' gutter leaked at (' + x + ',' + y + ')');
      }
    }
    for (let x = region.x; x < region.x + region.width; x += 1) {
      assert.equal(atlasA.data[(region.y * atlasA.width + x) * 4 + 3], 0, region.name + ' top border clipped');
      assert.equal(atlasA.data[((region.y + region.height - 1) * atlasA.width + x) * 4 + 3], 0, region.name + ' bottom border clipped');
    }
    for (let y = region.y; y < region.y + region.height; y += 1) {
      assert.equal(atlasA.data[(y * atlasA.width + region.x) * 4 + 3], 0, region.name + ' left border clipped');
      assert.equal(atlasA.data[(y * atlasA.width + region.x + region.width - 1) * 4 + 3], 0, region.name + ' right border clipped');
    }
  }

  const pbrA = createCarbonPBRMaps();
  const pbrB = createCarbonPBRMaps();
  assert.equal(sha(pbrA.carbonNormal.data), sha(pbrB.carbonNormal.data));
  assert.equal(sha(pbrA.carbonPbr.data), sha(pbrB.carbonPbr.data));
  assert.equal(pbrA.carbonNormal.srgb, false);
  assert.equal(pbrA.carbonPbr.srgb, false);
  assert.equal(pbrA.carbonNormal.normalYConvention, 'opengl');
  assert.equal(pbrA.carbonPbr.pbrEncoding, 'gltf-roughness-g-metallic-b-anisotropy-r');
  assert.equal(pbrA.carbonPbr.valueSpace, 'absolute');
  assert.deepEqual(pbrA.carbonPbr.channels, { r: 'anisotropy', g: 'roughness', b: 'metallic', a: 'unused' });

  const size = CARBON_TEXTURE_SIZE;
  const period = size / 4;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const i0 = (y * size + x) * 4;
      const ix = (y * size + ((x + period) % size)) * 4;
      const iy = (((y + period) % size) * size + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        assert.equal(pbrA.carbonNormal.data[i0 + c], pbrA.carbonNormal.data[ix + c], 'carbonNormal X periodic');
        assert.equal(pbrA.carbonNormal.data[i0 + c], pbrA.carbonNormal.data[iy + c], 'carbonNormal Y periodic');
        assert.equal(pbrA.carbonPbr.data[i0 + c], pbrA.carbonPbr.data[ix + c], 'carbonPbr X periodic');
        assert.equal(pbrA.carbonPbr.data[i0 + c], pbrA.carbonPbr.data[iy + c], 'carbonPbr Y periodic');
      }
    }
  }

  const bump = first.scene.carbonBump.data;
  const normal = pbrA.carbonNormal.data;
  const dxSamples = [];
  const dySamples = [];
  const nxSamples = [];
  const nySamples = [];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const hL = bump[(y * size + ((x - 1 + size) % size)) * 4] / 255;
      const hR = bump[(y * size + ((x + 1) % size)) * 4] / 255;
      const hU = bump[(((y - 1 + size) % size) * size + x) * 4] / 255;
      const hD = bump[(((y + 1) % size) * size + x) * 4] / 255;
      const i = (y * size + x) * 4;
      const nx = (normal[i] / 255) * 2 - 1;
      const ny = (normal[i + 1] / 255) * 2 - 1;
      const nz = (normal[i + 2] / 255) * 2 - 1;
      assert.ok(nz > 0.2, 'normal Z must face outward');
      assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 0.03, 'normal must be unit length');
      dxSamples.push(hR - hL);
      dySamples.push(hD - hU);
      nxSamples.push(nx);
      nySamples.push(ny);
    }
  }
  assert.ok(pearson(dxSamples, nxSamples) < -0.95, 'OpenGL normalX must be negatively correlated with +dx');
  assert.ok(pearson(dySamples, nySamples) > 0.95, 'OpenGL normalY must be positively correlated with +dy (top-down canvas)');

  let minAniso = 1, maxAniso = 0, minRough = 1, maxRough = 0, minMetal = 1, maxMetal = 0, sumMetal = 0;
  const count = size * size;
  for (let i = 0; i < count; i += 1) {
    const r = pbrA.carbonPbr.data[i * 4] / 255;
    const g = pbrA.carbonPbr.data[i * 4 + 1] / 255;
    const b = pbrA.carbonPbr.data[i * 4 + 2] / 255;
    minAniso = Math.min(minAniso, r); maxAniso = Math.max(maxAniso, r);
    minRough = Math.min(minRough, g); maxRough = Math.max(maxRough, g);
    minMetal = Math.min(minMetal, b); maxMetal = Math.max(maxMetal, b);
    sumMetal += b;
  }
  const meanMetal = sumMetal / count;
  assert.ok(minAniso >= 0.55 && maxAniso <= 0.96, 'anisotropy R range');
  assert.ok(minRough >= 0.20 && maxRough <= 0.58, 'roughness G range');
  assert.ok(minMetal >= 0.055 && maxMetal <= 0.105, 'metallic B range [0.06..0.10]');
  assert.ok(meanMetal >= 0.07 && meanMetal <= 0.09, 'metallic B mean ~0.08 (got ' + meanMetal + ')');
});

test('raw RGBA KTX2 encoding preserves top-left V-axis on decoded pixels, DFD readback, and determinism', async () => {
  const width = 64, height = 32;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const isTop = y < height / 2;
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      data[i] = isTop ? 235 : 20;
      data[i + 1] = 40;
      data[i + 2] = isTop ? 20 : 235;
      data[i + 3] = 255;
    }
  }
  for (const [codec, srgb, normal, scheme, model, transfer] of [
    ['UASTC', false, true, 2, KHR_DF_MODEL_UASTC, KHR_DF_TRANSFER_LINEAR],
    ['ETC1S', true, false, 1, KHR_DF_MODEL_ETC1S, KHR_DF_TRANSFER_SRGB]
  ]) {
    const a = await encodeRawKTX2({ data, width, height, srgb }, { codec, normal });
    const b = await encodeRawKTX2({ data, width, height, srgb }, { codec, normal });
    assert.equal(sha(a), sha(b), codec + ' deterministic encoding');
    const parsed = readKTX2(a);
    assert.equal(parsed.pixelWidth, width);
    assert.equal(parsed.pixelHeight, height);
    assert.equal(parsed.levels.length, expectedMips(width, height));
    assert.equal(parsed.supercompressionScheme, scheme);
    assert.equal(parsed.dataFormatDescriptor[0].colorModel, model);
    assert.equal(parsed.dataFormatDescriptor[0].transferFunction, transfer);

    const decoded = await decodeKtx2Rgba(a, 0);
    assert.equal(decoded.width, width);
    assert.equal(decoded.height, height);
    const topIdx = (2 * width + 32) * 4;
    const botIdx = ((height - 3) * width + 32) * 4;
    assert.ok(decoded.rgba[topIdx] > 180 && decoded.rgba[topIdx + 2] < 80, codec + ' top row must decode red (top-left origin)');
    assert.ok(decoded.rgba[botIdx + 2] > 180 && decoded.rgba[botIdx] < 80, codec + ' bottom row must decode blue (top-left origin)');
  }
});

test('per-mip GPU accounting uses real 4x4 block footprints', () => {
  const value = calculateGpuBytes(64, 32, { desktop: 'BC1', mobile: 'ETC2_RGB' });
  assert.equal(value.rgba8Bytes, 10924);
  assert.equal(value.desktopGpuBytes, 1384);
  assert.equal(value.mobileGpuBytes, 1384);
  const bc7 = calculateGpuBytes(64, 32, { desktop: 'BC7', mobile: 'ASTC_4x4' });
  assert.equal(bc7.desktopGpuBytes, 2768);
  assert.equal(bc7.mobileGpuBytes, 2768);
});

test('float16 handles subnormal exact powers of two, NaN, and packFloat16 clamps at 65504 without Infinity overflow', () => {
  assert.equal(float16(0), 0x0000);
  assert.equal(float16(-0), 0x8000);
  assert.equal(float16(1), 0x3c00);
  assert.equal(float16(NaN), 0x7e00);
  assert.equal(float16(2 ** -15), 0x0200, '2^-15 subnormal');
  assert.equal(float16(2 ** -16), 0x0100, '2^-16 subnormal');
  assert.equal(float16(2 ** -24), 0x0001, '2^-24 smallest subnormal');
  assert.equal(float16(65504), 0x7bff, 'max finite half-float');

  const packed = packFloat16(new Float32Array([65504, 65500, 65400, 1e6, 1.0, 0.0]));
  const view = new DataView(packed.buffer);
  for (let i = 0; i < 6; i += 1) {
    const h = view.getUint16(i * 2, true);
    assert.notEqual(h & 0x7c00, 0x7c00, 'packFloat16 must never overflow to Inf/NaN at index ' + i);
  }
  assert.equal(view.getUint16(0, true), 0x7bff, '65504 clamps cleanly to 0x7bff');
  assert.equal(view.getUint16(8, true), 0x3c00, '1.0 stays exact 0x3c00');
});

test('environment is deterministic gzip CubeUV with 7-bit Float16, +Y > -Y, wire protocol, WebGPU spec, and SH9 radiance', async () => {
  assert.equal(typeof createEnvironment, 'function');
  const pool = await createAssetBakePool();
  let a;
  let b;
  try {
    [a, b] = await Promise.all([
      createEnvironmentAsync({ pool }),
      createEnvironmentAsync({ pool })
    ]);
  } finally {
    await pool.close();
  }
  const manifest = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'assets/manifest.v1.json'), 'utf8'));
  const baselineEnv = manifest.artifacts.find((entry) => entry.url === 'studio-env.bin');
  assert.ok(baselineEnv && typeof baselineEnv.sha256 === 'string', 'manifest.v1.json must contain studio-env.bin sha256');
  assert.equal(a.sha256, b.sha256);
  assert.equal(a.sha256, baselineEnv.sha256, 'parallel studio-env.bin must match committed single-thread baseline');
  assert.equal(sha(a.data), sha(b.data));
  assert.equal(sha(a.data), baselineEnv.sha256);
  assert.equal(a.format, 'fs01-studio-env.v1');
  assert.equal(a.compression, 'gzip');
  assert.equal(a.gpuFormat, 'RGBA16F');
  assert.equal(a.mipLevels, 12);
  assert.equal(a.generateMipmaps, false);
  assert.deepEqual(a.textureDimensions, { width: 1536, height: 2048 });
  assert.deepEqual(a.sizeLods, [...CUBE_UV_SIZE_LODS]);
  assert.deepEqual(a.sigmas, [...CUBE_UV_SIGMAS]);
  assert.equal(a.algorithm.cubeSize, 512);
  assert.equal(a.algorithm.sigma, 0.032);
  assert.equal(a.algorithm.near, 0.1);
  assert.equal(a.algorithm.far, 100);
  assert.equal(a.algorithm.rectangleLightformers, 8);
  assert.equal(a.algorithm.circleLightformers, 1);
  assert.equal(a.algorithm.explicitMantissaBits, 7);
  assert.equal(a.algorithm.quantizationMaxRelativeError, 0.00390625);
  assert.equal(a.data.readUInt32LE(4), 0, 'gzip mtime is fixed to zero');
  assert.equal(a.data[9], 3, 'gzip OS byte is fixed to Unix (3)');

  const parsed = readEnvironment(a.data);
  for (const target of [a, parsed.header]) {
    assert.equal(target.wireProtocol.magic, 'FS01ENV1');
    assert.equal(target.wireProtocol.headerLengthType, 'uint32LE');
    assert.equal(target.wireProtocol.dataAlignment, 4);
    assert.equal(target.wireProtocol.cubeUvFormat, 'RGBA16F');
    assert.equal(target.sphericalHarmonics.format, 'Float32LE');
    assert.equal(target.sphericalHarmonics.order, 2);
    assert.equal(target.sphericalHarmonics.coefficients, 9);
    assert.equal(target.sphericalHarmonics.quantity, 'radiance');
    assert.equal(target.webgpuConsumer.isPMREMTexture, true);
    assert.equal(target.webgpuConsumer.forbidPMREMNode, true);
    assert.equal(target.webgpuConsumer.flipY, false);
    assert.equal(target.webgpuConsumer.orientation, 'world-y-up');
    assert.equal(target.webgpuConsumer.samplingMode, 'tsl-textureCubeUV-world-dir');
  }

  assert.equal(parsed.raw.length, a.uncompressedBytes);
  assert.equal(parsed.header.cubeUV.levels.length, 12);
  assert.equal(parsed.header.cubeUV.byteLength, 1536 * 2048 * 8);
  assert.equal(parsed.data.length, a.cubeUvBytes + a.sphericalHarmonicsBytes);
  const view = new DataView(parsed.data.buffer, parsed.data.byteOffset, parsed.data.byteLength);
  const unique = new Set();
  let maximum = 0;
  for (let i = 0; i < a.cubeUvBytes; i += 8) {
    for (let channel = 0; channel < 3; channel += 1) {
      const value = halfToNumber(view.getUint16(i + channel * 2, true));
      assert.ok(Number.isFinite(value));
      unique.add(value);
      maximum = Math.max(maximum, value);
    }
    assert.equal(view.getUint16(i + 6, true), 0x3c00, 'every CubeUV texel keeps Float16 alpha one');
  }
  assert.ok(unique.size > 100, 'environment is not constant or a placeholder');
  assert.ok(maximum > 1, 'environment retains HDR values above one');

  const cubeSize = 512;
  const envW = 1536;
  function faceMeanLuminance(face) {
    const col = face % 3;
    const row = Math.floor(face / 3);
    let sum = 0;
    const n = cubeSize * cubeSize;
    for (let y = 0; y < cubeSize; y += 1) {
      for (let x = 0; x < cubeSize; x += 1) {
        const off = ((row * cubeSize + y) * envW + col * cubeSize + x) * 8;
        const r = halfToNumber(view.getUint16(off, true));
        const g = halfToNumber(view.getUint16(off + 2, true));
        const b = halfToNumber(view.getUint16(off + 4, true));
        sum += (r + g + b) / 3;
      }
    }
    return sum / n;
  }
  const posYMean = faceMeanLuminance(1);
  const negYMean = faceMeanLuminance(4);
  assert.ok(posYMean > 0.7, '+Y ceiling face must hit bright studio softboxes (got ' + posYMean + ')');
  assert.ok(negYMean < 0.15, '-Y floor face must be dark studio ground bounce (got ' + negYMean + ')');
  assert.ok(posYMean > negYMean * 5, '+Y radiance must exceed -Y radiance by >5x');

  const halfCube = cubeSize / 2;
  const zenithOff = (halfCube * envW + (cubeSize + halfCube)) * 8;
  const nadirOff = ((cubeSize + halfCube) * envW + (cubeSize + halfCube)) * 8;
  const zenithR = halfToNumber(view.getUint16(zenithOff, true));
  const nadirR = halfToNumber(view.getUint16(nadirOff, true));
  assert.ok(zenithR > 3.0, 'world +Y zenith must sample overhead ceiling lightbox HDR (got ' + zenithR + ')');
  assert.ok(nadirR < 0.2, 'world -Y nadir must sample dark studio floor (got ' + nadirR + ')');

  for (const level of parsed.header.cubeUV.levels) {
    let nonzero = 0;
    for (let y = 0; y < level.height; y += Math.max(1, Math.floor(level.height / 8))) {
      for (let x = 0; x < level.width; x += Math.max(1, Math.floor(level.width / 8))) {
        const offset = ((level.y + y) * envW + level.x + x) * 8;
        const value = halfToNumber(view.getUint16(offset, true));
        if (value > 0) nonzero += 1;
      }
    }
    assert.ok(nonzero > 0, 'LOD ' + level.lod + ' contains filtered radiance');
  }

  const sh = [];
  for (let i = 0; i < 27; i += 1) {
    const val = view.getFloat32(a.cubeUvBytes + i * 4, true);
    sh.push(val);
    assert.equal(val, quantizeSh9Coefficient(val), 'SH9 coefficient ' + i + ' must be fixed-point quantized');
    assert.equal(Math.abs(val * SH9_FIXED_POINT_SCALE - Math.round(val * SH9_FIXED_POINT_SCALE)), 0);
  }
  assert.equal(parsed.header.sphericalHarmonics.fixedPointScale, SH9_FIXED_POINT_SCALE);
  assert.ok(sh.every(Number.isFinite));
  assert.ok(sh[0] > 0.5 && sh[1] > 0.5 && sh[2] > 0.5, 'SH9 L00 DC radiance must be positive');
  assert.ok(sh[3] > 0 && sh[4] > 0 && sh[5] > 0, 'SH9 Y10 (+Y) radiance must be positive (ceiling brighter than floor)');
});

test('G-P1-14: FREETYPE_PROPERTIES guard, CANVAS_TEXT_LANG lock, and pure-JS deterministic downsampling', () => {
  assert.equal(CANVAS_TEXT_LANG, 'en');
  const prev = process.env.FREETYPE_PROPERTIES;
  try {
    delete process.env.FREETYPE_PROPERTIES;
    assert.doesNotThrow(() => assertDeterministicTextEnvironment());
    process.env.FREETYPE_PROPERTIES = 'truetype:interpreter-version=40';
    assert.throws(() => assertDeterministicTextEnvironment(), /FREETYPE_PROPERTIES must be unset/);
  } finally {
    if (prev === undefined) delete process.env.FREETYPE_PROPERTIES;
    else process.env.FREETYPE_PROPERTIES = prev;
  }

  const srcW = 4;
  const srcH = 4;
  const src = new Uint8Array(srcW * srcH * 4);
  for (let y = 0; y < srcH; y += 1) {
    for (let x = 0; x < srcW; x += 1) {
      const i = (y * srcW + x) * 4;
      if (x < 2 && y < 2) {
        src[i] = 200;
        src[i + 1] = 100;
        src[i + 2] = 50;
        src[i + 3] = 255;
      } else {
        src[i] = 0;
        src[i + 1] = 0;
        src[i + 2] = 0;
        src[i + 3] = 0;
      }
    }
  }
  const dstA = downsampleRgbaDeterministic(src, srcW, srcH, 2, 2);
  const dstB = downsampleRgbaDeterministic(src, srcW, srcH, 2, 2);
  assert.deepEqual(dstA, dstB);
  assert.deepEqual([...dstA.subarray(0, 4)], [200, 100, 50, 255]);
  assert.deepEqual([...dstA.subarray(4, 8)], [0, 0, 0, 0]);
  assert.deepEqual([...dstA.subarray(8, 12)], [0, 0, 0, 0]);
  assert.deepEqual([...dstA.subarray(12, 16)], [0, 0, 0, 0]);

  const half = downsampleRgbaDeterministic(src, srcW, srcH, 1, 1);
  assert.deepEqual([...half], [200, 100, 50, 64]);
});

test('compact synthetic 64x32 RGBA KTX2 and environment row-slice operators are byte-identical for workerCount 1 vs 3', async () => {
  assert.equal(resolveAssetWorkerBudget({ env: {}, cpuCount: 20, concurrentBuilds: 1 }), 6);
  assert.equal(resolveAssetWorkerBudget({ env: {}, cpuCount: 20, concurrentBuilds: 2 }), 3);
  assert.equal(resolveAssetWorkerBudget({ env: {}, cpuCount: 4, concurrentBuilds: 1 }), 4);
  assert.equal(resolveAssetWorkerBudget({ env: {}, cpuCount: 4, concurrentBuilds: 2 }), 2);
  assert.equal(resolveAssetWorkerBudget({ env: {}, cpuCount: 1, concurrentBuilds: 2 }), 1);
  assert.equal(resolveAssetWorkerBudget({ env: { FS01_ASSET_JOBS: '1' }, cpuCount: 20, concurrentBuilds: 1 }), 1);
  assert.equal(resolveAssetWorkerBudget({ env: { FS01_ASSET_JOBS: '5' }, cpuCount: 20, concurrentBuilds: 1 }), 5);
  assert.equal(resolveAssetWorkerBudget({ env: { FS01_ASSET_JOBS: '6' }, cpuCount: 20, concurrentBuilds: 2 }), 3);
  assert.equal(resolveAssetWorkerBudget({ env: { FS01_ASSET_JOBS: '0' }, cpuCount: 20, concurrentBuilds: 1 }), 6);
  assert.equal(resolveAssetWorkerBudget({ env: { FS01_ASSET_JOBS: 'invalid' }, cpuCount: 20, concurrentBuilds: 1 }), 6);

  const width = 64;
  const height = 32;
  const makePattern = (seed, alphaMode) => {
    const data = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const i = (y * width + x) * 4;
        data[i] = (x * 4 + seed * 37) & 0xff;
        data[i + 1] = (y * 8 + seed * 53) & 0xff;
        data[i + 2] = ((x ^ y) * 6 + seed * 19) & 0xff;
        data[i + 3] = alphaMode ? (((x + y) & 7) === 0 ? 128 : 255) : 255;
      }
    }
    return data;
  };

  const cases = [
    { raster: { data: makePattern(1, true), width, height, srgb: true }, opts: { codec: 'UASTC', normal: false } },
    { raster: { data: makePattern(2, false), width, height, srgb: false }, opts: { codec: 'UASTC', normal: true } },
    { raster: { data: makePattern(3, false), width, height, srgb: true }, opts: { codec: 'ETC1S', normal: false } }
  ];

  const [pool1, pool3] = await Promise.all([
    createAssetBakePool({ workerCount: 1 }),
    createAssetBakePool({ workerCount: 3 })
  ]);
  try {
    const syncKtx2 = await Promise.all(cases.map((entry) => encodeRawKTX2(entry.raster, entry.opts)));
    const [w1Ktx2, w3Ktx2] = await Promise.all([
      Promise.all(cases.map((entry) => pool1.encodeKtx2(entry.raster, entry.opts))),
      Promise.all(cases.map((entry) => pool3.encodeKtx2(entry.raster, entry.opts)))
    ]);
    for (let i = 0; i < cases.length; i += 1) {
      assert.equal(Buffer.compare(w1Ktx2[i], w3Ktx2[i]), 0, 'KTX2 workerCount 1 vs 3 byte-identical #' + i);
      assert.equal(Buffer.compare(syncKtx2[i], w3Ktx2[i]), 0, 'KTX2 sync vs workerCount 3 byte-identical #' + i);
      assert.equal(sha(w1Ktx2[i]), sha(w3Ktx2[i]));
    }

    const totalFloats = CUBE_UV_WIDTH * CUBE_UV_HEIGHT * 4;
    const totalBytes = totalFloats * Float32Array.BYTES_PER_ELEMENT;
    const initBuffer = (buffer) => {
      for (let i = 3; i < buffer.length; i += 4) buffer[i] = 1;
      const lod4Y = 4 * (512 - 32);
      for (let y = 0; y < 64; y += 1) {
        for (let x = 0; x < 96; x += 1) {
          const offset = ((lod4Y + y) * CUBE_UV_WIDTH + x) * 4;
          buffer[offset] = ((x + 1) / 96) * 2.5;
          buffer[offset + 1] = ((y + 1) / 64) * 1.8;
          buffer[offset + 2] = (((x + y) % 32) / 32) * 3.1;
          buffer[offset + 3] = 1;
        }
      }
      return buffer;
    };

    const syncTarget = initBuffer(new Float32Array(totalFloats));
    const syncPingPong = initBuffer(new Float32Array(totalFloats));
    const targetSab1 = new SharedArrayBuffer(totalBytes);
    const pingPongSab1 = new SharedArrayBuffer(totalBytes);
    const target1 = initBuffer(new Float32Array(targetSab1));
    const pingPong1 = initBuffer(new Float32Array(pingPongSab1));
    const targetSab3 = new SharedArrayBuffer(totalBytes);
    const pingPongSab3 = new SharedArrayBuffer(totalBytes);
    const target3 = initBuffer(new Float32Array(targetSab3));
    const pingPong3 = initBuffer(new Float32Array(pingPongSab3));

    const captureFace = 1;
    const captureRows = 24;
    const sigma = Math.sqrt(CUBE_UV_SIGMAS[5] ** 2 - CUBE_UV_SIGMAS[4] ** 2);
    const poleAxis = [0, 1, 0];

    writeCaptureRows(syncTarget, captureFace, 0, captureRows);
    blurHalfRows(syncTarget, syncPingPong, 4, 5, sigma, true, poleAxis, 0, 32);
    blurHalfRows(syncPingPong, syncTarget, 5, 5, sigma, false, poleAxis, 0, 32);

    const envId1 = pool1.attachEnvBuffers(targetSab1, pingPongSab1);
    const envId3 = pool3.attachEnvBuffers(targetSab3, pingPongSab3);
    try {
      await Promise.all([
        pool1.runCaptureRows({ envId: envId1, face: captureFace, yStart: 0, yEnd: captureRows }),
        pool3.runCaptureRows({ envId: envId3, face: captureFace, yStart: 0, yEnd: 8 }),
        pool3.runCaptureRows({ envId: envId3, face: captureFace, yStart: 8, yEnd: 16 }),
        pool3.runCaptureRows({ envId: envId3, face: captureFace, yStart: 16, yEnd: captureRows })
      ]);
      await Promise.all([
        pool1.runBlurHalfRows({
          envId: envId1,
          direction: 'targetToPingPong',
          lodIn: 4,
          lodOut: 5,
          sigma,
          latitudinal: true,
          poleAxis,
          yStart: 0,
          yEnd: 32
        }),
        ...[
          [0, 11],
          [11, 22],
          [22, 32]
        ].map(([yStart, yEnd]) =>
          pool3.runBlurHalfRows({
            envId: envId3,
            direction: 'targetToPingPong',
            lodIn: 4,
            lodOut: 5,
            sigma,
            latitudinal: true,
            poleAxis,
            yStart,
            yEnd
          })
        )
      ]);
      await Promise.all([
        pool1.runBlurHalfRows({
          envId: envId1,
          direction: 'pingPongToTarget',
          lodIn: 5,
          lodOut: 5,
          sigma,
          latitudinal: false,
          poleAxis,
          yStart: 0,
          yEnd: 32
        }),
        ...[
          [0, 11],
          [11, 22],
          [22, 32]
        ].map(([yStart, yEnd]) =>
          pool3.runBlurHalfRows({
            envId: envId3,
            direction: 'pingPongToTarget',
            lodIn: 5,
            lodOut: 5,
            sigma,
            latitudinal: false,
            poleAxis,
            yStart,
            yEnd
          })
        )
      ]);
    } finally {
      pool1.releaseEnvBuffers(envId1);
      pool3.releaseEnvBuffers(envId3);
    }

    const syncBytes = new Uint8Array(syncTarget.buffer);
    const bytes1 = new Uint8Array(target1.buffer);
    const bytes3 = new Uint8Array(target3.buffer);
    assert.equal(Buffer.compare(bytes1, bytes3), 0, 'env row-slice workerCount 1 vs 3 target byte-identical');
    assert.equal(Buffer.compare(syncBytes, bytes3), 0, 'env row-slice sync vs workerCount 3 target byte-identical');
    assert.equal(
      Buffer.compare(new Uint8Array(pingPong1.buffer), new Uint8Array(pingPong3.buffer)),
      0,
      'env row-slice workerCount 1 vs 3 pingPong byte-identical'
    );
    const captureSampleOff = (12 * CUBE_UV_WIDTH + 512 + 256) * 4;
    const blurSampleOff = ((4 * (512 - 16) + 16) * CUBE_UV_WIDTH + 24) * 4;
    assert.ok(target3[captureSampleOff] > 0, 'writeCaptureRows must write non-zero radiance');
    assert.ok(target3[blurSampleOff] > 0, 'blurHalfRows must write non-zero filtered radiance');
  } finally {
    await Promise.all([pool1.close(), pool3.close()]);
  }
});

test('two complete independent builds satisfy all texture gates, KTX2 pixel decode, and file hashes', { timeout: 1_200_000 }, async (t) => {
  assert.ok(RESERVED_MANIFEST_BYTES >= 120 * 1024, 'RESERVED_MANIFEST_BYTES must be >= 120 KiB');
  const temporary = await mkdtemp(path.join(tmpdir(), 'fs01-texture-baker-'));
  t.after(async () => { await rm(temporary, { recursive: true, force: true }); });
  const aDir = path.join(temporary, 'a');
  const bDir = path.join(temporary, 'b');
  const [a, b] = await Promise.all([
    bakeTextures({ outputDir: aDir, concurrentBuilds: 2 }),
    bakeTextures({ outputDir: bDir, concurrentBuilds: 2 })
  ]);
  assert.deepEqual(a, b, 'all metadata and hashes are reproducible');
  assert.equal(a.textures.length, 14);
  for (const removed of ['provingGround', 'asphalt', 'floor', 'floorGlow', 'shadow', 'baseGauge']) {
    assert.equal(a.textures.some((t) => t.name === removed), false);
  }
  assert.equal(a.sourceCoverage.sceneSourceCount, 7);
  assert.equal(a.sourceCoverage.carSourceCount, 11);
  assert.equal(a.sourceCoverage.originalCount, 18);
  assert.equal(a.sourceCoverage.sceneSources.length, 7);
  assert.equal(a.sourceCoverage.carSources.length, 11);
  assert.equal(a.sourceCoverage.atlas.regions.length, 7);
  assert.deepEqual(a.sourceCoverage.addedSources, ['carbonNormal', 'carbonPbr']);

  const requiredUastc = ['carbon', 'brakeRotor', 'carbonNormal', 'carbonPbr', 'vernierDial', 'torsionStripe', 'decalAtlas'];
  for (const texture of a.textures) {
    const { width, height } = texture.textureDimensions;
    assert.ok(pot(width) && pot(height), texture.name + ' POT');
    assert.equal(texture.mipLevels, expectedMips(width, height), texture.name + ' mips');
    assert.equal(texture.supercompressionScheme, texture.codec === 'UASTC' ? 2 : 1);
    assert.equal(typeof texture.alpha, 'boolean');
    assert.equal(texture.texelOrigin, 'top-left', texture.name + ' texelOrigin');
    assert.equal(texture.flipY, false, texture.name + ' flipY');
    assert.equal(texture.isNormalMap, texture.name === 'carbonNormal', texture.name + ' isNormalMap');
    assert.equal(texture.sRGB, !LINEAR_TEXTURES.has(texture.name), texture.name + ' sRGB');

    if (TILING_TEXTURES.has(texture.name)) {
      assert.ok(Array.isArray(texture.sampler.repeat), texture.name + ' repeat');
      assert.equal(texture.sampler.wrapS, 'repeat', texture.name + ' wrapS');
      assert.equal(texture.sampler.wrapT, 'repeat', texture.name + ' wrapT');
    } else if (EXPLICIT_WRAP_REPEAT.has(texture.name)) {
      assert.equal(texture.sampler.repeat, null, texture.name + ' repeat');
      assert.equal(texture.sampler.wrapS, 'repeat', texture.name + ' wrapS (circumferential)');
      assert.equal(texture.sampler.wrapT, 'clamp-to-edge', texture.name + ' wrapT (axial)');
    } else {
      assert.equal(texture.sampler.repeat, null, texture.name + ' repeat');
      assert.equal(texture.sampler.wrapS, 'clamp-to-edge', texture.name + ' wrapS');
      assert.equal(texture.sampler.wrapT, 'clamp-to-edge', texture.name + ' wrapT');
    }

    assert.ok(texture.rgba8Bytes > 0 && texture.desktopGpuBytes > 0 && texture.mobileGpuBytes > 0);
    assert.ok(['BC1', 'BC3', 'BC7'].includes(texture.gpuFormat.desktop), texture.name + ' desktop format');
    assert.ok(['ASTC_4x4', 'ETC2_RGB', 'ETC2_RGBA'].includes(texture.gpuFormat.mobile));
    if (requiredUastc.includes(texture.name)) assert.equal(texture.codec, 'UASTC', texture.name);
    if (texture.name === 'carbonNormal') {
      assert.equal(texture.gpuFormat.desktop, 'BC7');
      assert.equal(texture.normalYConvention, 'opengl');
    }
    if (texture.name === 'carbonPbr') {
      assert.equal(texture.pbrEncoding, 'gltf-roughness-g-metallic-b-anisotropy-r');
      assert.equal(texture.valueSpace, 'absolute');
      assert.deepEqual(texture.channels, { r: 'anisotropy', g: 'roughness', b: 'metallic', a: 'unused' });
    }

    const bytes = await readFile(path.join(temporary, 'a', texture.url));
    assert.equal(bytes.length, texture.bytes);
    assert.equal(sha(bytes), texture.sha256);
    const parsed = readKTX2(bytes);
    assert.equal(parsed.levels.length, texture.mipLevels);
    assert.equal(parsed.supercompressionScheme, texture.supercompressionScheme);
    assert.equal(parsed.dataFormatDescriptor[0].transferFunction, texture.sRGB ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR);
    if (texture.name === 'carbonNormal') {
      assert.equal(parsed.dataFormatDescriptor[0].samples[0].channelType, 0, 'carbonNormal DFD is UASTC RGB matching BC7');
    }
    const other = await readFile(path.join(temporary, 'b', texture.url));
    assert.equal(sha(other), texture.sha256, texture.name + ' second build SHA');
  }

  const atlas = a.textures.find((texture) => texture.name === 'decalAtlas');
  assert.deepEqual(atlas.textureDimensions, { width: 1024, height: 2048 });
  assert.equal(atlas.atlas.regions.length, 7);
  assert.equal(atlas.atlas.gutterPx, 16);
  assert.equal(atlas.atlas.maxSafeMipLevel, 4);
  const atlasDecoded = await decodeKtx2Rgba(await readFile(path.join(temporary, 'a', atlas.url)), 0);
  for (const region of atlas.atlas.regions) {
    let maxInkAlpha = 0;
    for (let y = region.y; y < region.y + region.height; y += 2) {
      for (let x = region.x; x < region.x + region.width; x += 2) {
        maxInkAlpha = Math.max(maxInkAlpha, atlasDecoded.rgba[(y * 1024 + x) * 4 + 3]);
      }
    }
    assert.ok(maxInkAlpha > 100, 'decoded decalAtlas ' + region.name + ' must retain visible alpha');
    for (let y = region.y - 12; y < region.y + region.height + 12; y += 1) {
      for (let x = region.x - 12; x < region.x + region.width + 12; x += 1) {
        if (x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height) continue;
        assert.equal(atlasDecoded.rgba[(y * 1024 + x) * 4 + 3], 0, 'decoded decalAtlas gutter alpha leak near ' + region.name);
      }
    }
  }

  const pbrTex = a.textures.find((texture) => texture.name === 'carbonPbr');
  const pbrDecoded = await decodeKtx2Rgba(await readFile(path.join(temporary, 'a', pbrTex.url)), 0);
  const pbrPixels = CARBON_TEXTURE_SIZE * CARBON_TEXTURE_SIZE;
  let pbrMetalSum = 0;
  for (let i = 0; i < pbrPixels; i += 1) pbrMetalSum += pbrDecoded.rgba[i * 4 + 2] / 255;
  const pbrMeanMetal = pbrMetalSum / pbrPixels;
  assert.ok(pbrMeanMetal >= 0.06 && pbrMeanMetal <= 0.10, 'decoded carbonPbr.ktx2 metallic mean ~0.08 (got ' + pbrMeanMetal + ')');

  assert.ok(!a.textures.some((texture) => ['padPlate', 'fin-number-26', 'marshal-badges-26'].includes(texture.name)));
  assert.equal(a.environment.sha256, b.environment.sha256);
  assert.equal(sha(await readFile(path.join(temporary, 'a', 'studio-env.bin'))), a.environment.sha256);
  assert.equal(sha(await readFile(path.join(temporary, 'b', 'studio-env.bin'))), b.environment.sha256);

  assert.ok(a.budget.totalWithReservedManifestBytes <= TEXTURE_ENVIRONMENT_BUDGET_BYTES);
  assert.equal(a.budget.reservedManifestBytes, RESERVED_MANIFEST_BYTES);
  assert.ok(a.budget.desktopReduction >= 0.65);
  assert.ok(a.budget.mobileReduction >= 0.65);
  const filesA = (await readdir(path.join(temporary, 'a', 'textures'))).sort();
  assert.deepEqual(filesA, a.textures.map((texture) => texture.name + '.ktx2').sort());
  assert.deepEqual((await readdir(path.join(temporary, 'a'))).sort(), ['studio-env.bin', 'textures']);
});
