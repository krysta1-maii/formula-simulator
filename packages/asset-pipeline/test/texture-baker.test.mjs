import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  rasterizeOriginalSources,
  makeDecalAtlas,
  createCarbonPBRMaps
} from '../src/raster.mjs';
import {
  bakeTextures,
  encodeRawKTX2,
  calculateGpuBytes,
  TEXTURE_ENVIRONMENT_BUDGET_BYTES,
  RESERVED_MANIFEST_BYTES
} from '../src/texture-baker.mjs';
import {
  createEnvironment,
  readEnvironment,
  CUBE_UV_SIZE_LODS,
  CUBE_UV_SIGMAS
} from '../src/environment-baker.mjs';

const sha = (data) => createHash('sha256').update(data).digest('hex');
const pot = (value) => value > 0 && (value & (value - 1)) === 0;
const expectedMips = (width, height) => Math.floor(Math.log2(Math.max(width, height))) + 1;

function halfToNumber(half) {
  const sign = half & 0x8000 ? -1 : 1;
  const exponent = (half >>> 10) & 0x1f;
  const fraction = half & 0x3ff;
  if (exponent === 0) return sign * 2 ** -14 * (fraction / 1024);
  if (exponent === 31) return fraction ? NaN : sign * Infinity;
  return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

test('25 source items, POT atlas, added PBR maps, and deterministic source pixels', async () => {
  const sceneJs = await readFile(new URL('../../../src/js/10-scene.js', import.meta.url), 'utf8');
  const createFunctions = sceneJs.match(/^function create[A-Za-z0-9_]*Texture\(/gm) ?? [];
  assert.equal(createFunctions.length, 13, 'padPlate is not a create*Texture function');
  assert.equal(SCENE_SOURCES.length, 14);
  assert.equal(CAR_SOURCES.length, 11);
  assert.ok(SCENE_SOURCES.includes('createMaterials#padPlate'));
  assert.equal(SCENE_SOURCES.length + CAR_SOURCES.length, 25);

  const first = rasterizeOriginalSources();
  const second = rasterizeOriginalSources();
  for (const group of ['scene', 'car', 'decals']) {
    assert.deepEqual(Object.keys(first[group]), Object.keys(second[group]));
    for (const [name, raster] of Object.entries(first[group])) {
      assert.equal(raster.data.length, raster.width * raster.height * 4, name);
      assert.equal(sha(raster.data), sha(second[group][name].data), name + ' pixel SHA');
    }
  }
  assert.equal(Object.keys(first.scene).length, 14);
  assert.equal(Object.keys(first.car).length, 4);
  assert.equal(Object.keys(first.decals).length, 9, '8 car decal instances plus padPlate');
  const atlasA = makeDecalAtlas(first.decals);
  const atlasB = makeDecalAtlas(second.decals);
  assert.deepEqual([atlasA.width, atlasA.height], [1024, 2048]);
  assert.equal(atlasA.regions.length, 9);
  assert.equal(sha(atlasA.data), sha(atlasB.data));
  for (const region of atlasA.regions) {
    assert.ok(region.x >= 0 && region.y >= 0);
    assert.ok(region.x + region.width <= atlasA.width);
    assert.ok(region.y + region.height <= atlasA.height);
  }
  const pbrA = createCarbonPBRMaps();
  const pbrB = createCarbonPBRMaps();
  assert.equal(sha(pbrA.carbonNormal.data), sha(pbrB.carbonNormal.data));
  assert.equal(sha(pbrA.carbonPbr.data), sha(pbrB.carbonPbr.data));
  assert.equal(pbrA.carbonNormal.srgb, false);
  assert.equal(pbrA.carbonPbr.srgb, false);
  assert.deepEqual(pbrA.carbonPbr.channels, { r: 'roughness', g: 'metallic', b: 'anisotropy', a: 'unused' });
});

test('raw RGBA encoding smoke, DFD readback, mip chain, and deterministic bytes', async () => {
  const width = 64, height = 32;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = (i * 17) & 255;
    data[i * 4 + 1] = (255 - i * 11) & 255;
    data[i * 4 + 2] = (i * 43) & 255;
    data[i * 4 + 3] = 255;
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
  }
});

test('per-mip GPU accounting uses real 4x4 block footprints', () => {
  const value = calculateGpuBytes(64, 32, { desktop: 'BC1', mobile: 'ETC2_RGB' });
  assert.equal(value.rgba8Bytes, 10924);
  assert.equal(value.desktopGpuBytes, 1384);
  assert.equal(value.mobileGpuBytes, 1384);
  const normal = calculateGpuBytes(64, 32, { desktop: 'BC5', mobile: 'ASTC_4x4' });
  assert.equal(normal.desktopGpuBytes, 2768);
  assert.equal(normal.mobileGpuBytes, 2768);
});

test('environment is deterministic gzip CubeUV with 11 filtered HDR LODs and SH9', () => {
  const a = createEnvironment();
  const b = createEnvironment();
  assert.equal(a.sha256, b.sha256);
  assert.equal(sha(a.data), sha(b.data));
  assert.equal(a.format, 'fs01-studio-env.v1');
  assert.equal(a.compression, 'gzip');
  assert.equal(a.gpuFormat, 'RGBA16F');
  assert.equal(a.mipLevels, 11);
  assert.equal(a.generateMipmaps, false);
  assert.deepEqual(a.textureDimensions, { width: 768, height: 1024 });
  assert.deepEqual(a.sizeLods, [...CUBE_UV_SIZE_LODS]);
  assert.deepEqual(a.sigmas, [...CUBE_UV_SIGMAS]);
  assert.equal(a.algorithm.cubeSize, 256);
  assert.equal(a.algorithm.sigma, 0.032);
  assert.equal(a.algorithm.near, 0.1);
  assert.equal(a.algorithm.far, 100);
  assert.equal(a.algorithm.rectangleLightformers, 8);
  assert.equal(a.algorithm.circleLightformers, 1);
  assert.equal(a.algorithm.explicitMantissaBits, 6);
  assert.equal(a.data.readUInt32LE(4), 0, 'gzip mtime is fixed to zero');

  const parsed = readEnvironment(a.data);
  assert.equal(parsed.raw.length, a.uncompressedBytes);
  assert.equal(parsed.header.cubeUV.levels.length, 11);
  assert.equal(parsed.header.cubeUV.byteLength, 768 * 1024 * 8);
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
  for (const level of parsed.header.cubeUV.levels) {
    let nonzero = 0;
    for (let y = 0; y < level.height; y += Math.max(1, Math.floor(level.height / 8))) {
      for (let x = 0; x < level.width; x += Math.max(1, Math.floor(level.width / 8))) {
        const offset = ((level.y + y) * 768 + level.x + x) * 8;
        const value = halfToNumber(view.getUint16(offset, true));
        if (value > 0) nonzero += 1;
      }
    }
    assert.ok(nonzero > 0, 'LOD ' + level.lod + ' contains filtered radiance');
  }
  const sh = new Float32Array(parsed.data.buffer, parsed.data.byteOffset + a.cubeUvBytes, 27);
  assert.ok([...sh].every(Number.isFinite));
  assert.ok([...sh].some((value) => Math.abs(value) > 1e-4));
});

test('two complete independent builds satisfy all texture gates and file hashes', { timeout: 1_200_000 }, async (t) => {
  const temporary = await mkdtemp(path.join(tmpdir(), 'fs01-texture-baker-'));
  t.after(async () => { await rm(temporary, { recursive: true, force: true }); });
  const a = await bakeTextures({ outputDir: path.join(temporary, 'a') });
  const b = await bakeTextures({ outputDir: path.join(temporary, 'b') });
  assert.deepEqual(a, b, 'all metadata and hashes are reproducible');
  assert.equal(a.textures.length, 20);
  assert.equal(a.sourceCoverage.sceneSourceCount, 14);
  assert.equal(a.sourceCoverage.carSourceCount, 11);
  assert.equal(a.sourceCoverage.originalCount, 25);
  assert.equal(a.sourceCoverage.sceneSources.length, 14);
  assert.equal(a.sourceCoverage.carSources.length, 11);
  assert.equal(a.sourceCoverage.atlas.regions.length, 9);
  assert.deepEqual(a.sourceCoverage.addedSources, ['carbonNormal', 'carbonPbr']);

  const requiredUastc = ['carbonNormal', 'carbonPbr', 'baseGauge', 'vernierDial', 'torsionStripe', 'decalAtlas'];
  for (const texture of a.textures) {
    const { width, height } = texture.textureDimensions;
    assert.ok(pot(width) && pot(height), texture.name + ' POT');
    assert.equal(texture.mipLevels, expectedMips(width, height), texture.name + ' mips');
    assert.equal(texture.supercompressionScheme, texture.codec === 'UASTC' ? 2 : 1);
    assert.equal(typeof texture.alpha, 'boolean');
    assert.ok(texture.rgba8Bytes > 0 && texture.desktopGpuBytes > 0 && texture.mobileGpuBytes > 0);
    assert.ok(['BC1', 'BC3', 'BC5', 'BC7'].includes(texture.gpuFormat.desktop));
    assert.ok(['ASTC_4x4', 'ETC2_RGB', 'ETC2_RGBA'].includes(texture.gpuFormat.mobile));
    if (requiredUastc.includes(texture.name)) assert.equal(texture.codec, 'UASTC', texture.name);
    if (texture.name === 'carbonNormal') assert.equal(texture.gpuFormat.desktop, 'BC5');
    const bytes = await readFile(path.join(temporary, 'a', texture.url));
    assert.equal(bytes.length, texture.bytes);
    assert.equal(sha(bytes), texture.sha256);
    const parsed = readKTX2(bytes);
    assert.equal(parsed.levels.length, texture.mipLevels);
    assert.equal(parsed.supercompressionScheme, texture.supercompressionScheme);
    assert.equal(parsed.dataFormatDescriptor[0].transferFunction, texture.sRGB ? KHR_DF_TRANSFER_SRGB : KHR_DF_TRANSFER_LINEAR);
    const other = await readFile(path.join(temporary, 'b', texture.url));
    assert.equal(sha(other), texture.sha256, texture.name + ' second build SHA');
  }
  const atlas = a.textures.find((texture) => texture.name === 'decalAtlas');
  assert.deepEqual(atlas.textureDimensions, { width: 1024, height: 2048 });
  assert.equal(atlas.atlas.regions.length, 9);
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
