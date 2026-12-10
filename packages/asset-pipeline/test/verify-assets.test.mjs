import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { assertDecodePerformance, compareAssetDirectories, verifyAssets } from '../src/verify-assets.mjs';
import { normalizeManifestDiagnostics } from '../src/build.mjs';
import { verifyCommittedBaseline } from '../src/reproduce.mjs';
import { MAX_GLB_BYTES, MAX_GLB_GZIP_BYTES, MAX_TEXTURE_ENV_MANIFEST_BYTES, PACKAGE_ROOT, sha256 } from '../src/common.mjs';
import { minimalGlb, syncArtifactMeta, writeValidFixture } from './helpers.mjs';

const testRoot = mkdtempSync(join(tmpdir(), 'fs01-verify-assets-'));
function fresh(name) {
  const path = join(testRoot, name);
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  return path;
}

test('valid synthetic fixture passes full verifyAssets gate', async () => {
  const dir = fresh('valid');
  await writeValidFixture(dir);
  const result = await verifyAssets({ outputDir: dir, performanceGate: false });
  assert.equal(result.ok, true);
  assert.equal(result.geometry.primitives, 31);
  assert.equal(result.geometry.readbackBuriedVertices, 0);
  assert.equal(result.environment.hasHdr, true);
});

test('remote URLs fail before an asset can be accepted', async () => {
  const dir = fresh('remote');
  await writeValidFixture(dir, (state) => {
    state.manifest.artifacts[0].url = 'https://example.invalid/car.glb';
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /remote|non-local|https/i);
});

test('rogue uncontrolled file in assets directory fails verification', async () => {
  const dir = fresh('rogue');
  await writeValidFixture(dir);
  writeFileSync(join(dir, 'rogue.txt'), 'not allowed');
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /uncontrolled asset output/);
});

test('stale sourceHash fails verification', async () => {
  const dir = fresh('stale-hash');
  await writeValidFixture(dir, (state) => {
    state.manifest.sourceHash = 'a'.repeat(64);
    for (const art of state.manifest.artifacts) art.sourceHash = 'a'.repeat(64);
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /stale/);
});

test('empty or drifted toolVersions fails verification (R2-F01)', async () => {
  const dir = fresh('bad-tools');
  await writeValidFixture(dir, (state) => {
    state.manifest.artifacts[0].toolVersions = {};
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /toolVersions/);
});

test('GLB hash mismatch fails before geometry acceptance', async () => {
  const dir = fresh('glb-hash');
  await writeValidFixture(dir, (state) => {
    state.manifest.artifacts[0].sha256 = '0'.repeat(64);
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /SHA-256/);
});

test('GLB exceeding 600 KiB raw budget fails verification', async () => {
  const dir = fresh('glb-raw-budget');
  await writeValidFixture(dir, (state) => {
    const oversized = new Uint8Array(MAX_GLB_BYTES + 4);
    oversized.set(state.glb);
    state.glb = oversized;
    syncArtifactMeta(state, 'fs01-2026-car.glb', oversized, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /GLB raw byte budget exceeded/);
});

test('GLB exceeding 280 KiB gzip budget fails verification', async () => {
  const dir = fresh('glb-gzip-budget');
  await writeValidFixture(dir, (state) => {
    const incompressible = new Uint8Array(MAX_GLB_GZIP_BYTES + 32768);
    incompressible.set(randomBytes(incompressible.byteLength));
    state.glb = incompressible;
    syncArtifactMeta(state, 'fs01-2026-car.glb', incompressible, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /GLB gzip byte budget exceeded/);
});

test('non-GLB total exceeding 32 MiB budget fails verification', async () => {
  const dir = fresh('non-glb-budget');
  await writeValidFixture(dir, (state) => {
    state.manifest.paddingForBudgetTest = 'x'.repeat(MAX_TEXTURE_ENV_MANIFEST_BYTES);
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /texture\/environment\/manifest byte budget exceeded/);
});

test('LDR VRAM reduction below 65% fails verification', async () => {
  const dir = fresh('low-vram');
  await writeValidFixture(dir, (state, { makeSyntheticKtx2 }) => {
    for (const rec of state.manifest.artifacts.filter((a) => a.kind === 'texture' && a.name !== 'decalAtlas')) {
      const width = 65536;
      const height = 1;
      const levels = 17;
      const strip = makeSyntheticKtx2({ width, height, codec: 'UASTC', sRGB: rec.sRGB, alpha: rec.alpha });
      state.textures.set(rec.name, strip);
      rec.codec = 'UASTC';
      rec.supercompressionScheme = 2;
      rec.textureDimensions = { width, height };
      rec.mipLevels = levels;
      rec.gpuFormat = { desktop: 'BC7', mobile: 'ASTC_4x4' };
      let rgba8Bytes = 0;
      let gpuBytes = 0;
      for (let i = 0; i < levels; i += 1) {
        const mw = Math.max(1, width >> i);
        rgba8Bytes += mw * 4;
        gpuBytes += Math.ceil(mw / 4) * 16;
      }
      rec.rgba8Bytes = rgba8Bytes;
      rec.desktopGpuBytes = gpuBytes;
      rec.mobileGpuBytes = gpuBytes;
      syncArtifactMeta(state, rec.url, strip);
    }
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /memory reduction below 65%/);
});

test('missing EXT_meshopt_compression or KHR_mesh_quantization fails verification', async () => {
  const dirMeshopt = fresh('no-meshopt');
  await writeValidFixture(dirMeshopt, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ skipMeshopt: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirMeshopt, performanceGate: false }));

  const dirQuant = fresh('no-quant');
  await writeValidFixture(dirQuant, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ skipQuantize: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirQuant, performanceGate: false }));
});

test('unaligned EXT_meshopt_compression byteStride and byteOffset fail verification (R2-F14)', async () => {
  const dirStride = fresh('bad-stride');
  await writeValidFixture(dirStride, (state, { patchGlbJson }) => {
    state.glb = patchGlbJson(state.glb, (json) => {
      const accIdx = json.meshes[0].primitives[0].attributes.POSITION;
      const view = json.bufferViews[json.accessors[accIdx].bufferView];
      view.extensions.EXT_meshopt_compression.byteStride = 6;
    });
    syncArtifactMeta(state, 'fs01-2026-car.glb', state.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirStride, performanceGate: false }), /EXT_meshopt_compression\.byteStride/);

  const dirOffset = fresh('bad-offset');
  await writeValidFixture(dirOffset, (state, { patchGlbJson }) => {
    state.glb = patchGlbJson(state.glb, (json) => {
      const accIdx = json.meshes[0].primitives[0].attributes.POSITION;
      const view = json.bufferViews[json.accessors[accIdx].bufferView];
      view.extensions.EXT_meshopt_compression.byteOffset = 2;
    });
    syncArtifactMeta(state, 'fs01-2026-car.glb', state.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirOffset, performanceGate: false }), /EXT_meshopt_compression\.byteOffset/);
});

test('invalid _ZONE_ID (normalized, out-of-range, or mismatched with record.zoneId) fails verification', async () => {
  const dirNorm = fresh('zone-norm');
  await writeValidFixture(dirNorm, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ normalizeZoneId: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirNorm, performanceGate: false }), /_ZONE_ID must not be normalized/);

  const dirRange = fresh('zone-range');
  await writeValidFixture(dirRange, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ invalidZoneId: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirRange, performanceGate: false }), /invalid _ZONE_ID/);

  const dirMismatch = fresh('zone-mismatch');
  await writeValidFixture(dirMismatch, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ mismatchZoneId: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirMismatch, performanceGate: false }), /does not match record\.zoneId/);
});

test('missing or misplaced _ZONE_WEIGHT fails verification', async () => {
  const dirMissing = fresh('missing-weight');
  await writeValidFixture(dirMissing, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ missingStayWeight: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirMissing, performanceGate: false }), /_ZONE_WEIGHT/);

  const dirExtra = fresh('extra-weight');
  await writeValidFixture(dirExtra, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ extraZoneWeight: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirExtra, performanceGate: false }), /_ZONE_WEIGHT/);
});

test('detailMesh bypass via manifest.attachments is rejected (R2-F14 / R2-F31)', async () => {
  const dir = fresh('detail-bypass');
  await writeValidFixture(dir, (state) => {
    state.manifest.attachments = [1, 2, 3, 4];
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /manifest\.attachments must be removed/);
});

test('degenerate triangle, inverted triangle, cross-axis UV, and non-orthogonal tangent fail verification', async () => {
  const dirDegen = fresh('degenerate');
  await writeValidFixture(dirDegen, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ degenerate: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirDegen, performanceGate: false }));

  const dirInv = fresh('inverted');
  await writeValidFixture(dirInv, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ inverted: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirInv, performanceGate: false }));

  const dirUv = fresh('cross-uv');
  await writeValidFixture(dirUv, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ crossAxisUv: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirUv, performanceGate: false }));

  const dirTan = fresh('bad-tangent');
  await writeValidFixture(dirTan, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ badTangent: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirTan, performanceGate: false }), /tangent not orthogonal/);
});

test('buried decal inside quantized host shell is caught even if manifest claims 0 buriedVertices (R2-F11 / R2-F14)', async () => {
  const dir = fresh('buried-decal');
  await writeValidFixture(dir, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ buriedDecal: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /shark-fin-trim:.*buried inside quantized host shell/);

  const dirMeta = fresh('decal-missing-clearance');
  await writeValidFixture(dirMeta, (state) => {
    const decal = state.manifest.nodes.find((n) => n.name === 'shark-fin-trim');
    decal.clearanceLowerBoundM = 0;
  });
  await assert.rejects(verifyAssets({ outputDir: dirMeta, performanceGate: false }), /clearanceLowerBoundM/);
});

test('bad rear-wing-decal parent or analytic offset fails verification', async () => {
  const dirParent = fresh('rw-parent');
  await writeValidFixture(dirParent, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ badRearWingParent: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirParent, performanceGate: false }), /rear-wing-flap2/);

  const dirOffset = fresh('rw-offset');
  await writeValidFixture(dirOffset, async (state, { buildSyntheticGlb }) => {
    const built = await buildSyntheticGlb({ badRearWingDecal: true });
    state.glb = built.glb;
    syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
  });
  await assert.rejects(verifyAssets({ outputDir: dirOffset, performanceGate: false }), /rear-wing-decal/);

  for (const [tag, opts, pattern] of [
    ['rw-trs-pos', { badFlapTranslation: true }, /rear-wing-flap2 translation/],
    ['rw-trs-rot', { badFlapRotation: true }, /rear-wing-flap2 rotation/],
    ['rw-trs-scale', { badFlapScale: true }, /rear-wing-flap2 scale/],
  ]) {
    const dirTrs = fresh(tag);
    await writeValidFixture(dirTrs, async (state, { buildSyntheticGlb }) => {
      const built = await buildSyntheticGlb(opts);
      state.glb = built.glb;
      syncArtifactMeta(state, 'fs01-2026-car.glb', built.glb, { updateGzip: true });
    });
    await assert.rejects(verifyAssets({ outputDir: dirTrs, performanceGate: false }), pattern);
  }
});

test('parameterMatrix rejects cases != 81, failures, missing maxima, or exceeded deformation errors', async () => {
  const dirCases = fresh('matrix-cases');
  await writeValidFixture(dirCases, (state) => { state.manifest.parameterMatrix.cases = 1; });
  await assert.rejects(verifyAssets({ outputDir: dirCases, performanceGate: false }), /81/);

  const dirFail = fresh('matrix-fail');
  await writeValidFixture(dirFail, (state) => { state.manifest.parameterMatrix.failures.push({ rearBodyGapMm: 1 }); });
  await assert.rejects(verifyAssets({ outputDir: dirFail, performanceGate: false }), /failures/);

  const dirEmptyMaxima = fresh('matrix-empty-maxima');
  await writeValidFixture(dirEmptyMaxima, (state) => { state.manifest.parameterMatrix.maxima = {}; });
  await assert.rejects(verifyAssets({ outputDir: dirEmptyMaxima, performanceGate: false }), /maxima missing/);

  const dirStayErr = fresh('matrix-stay-err');
  await writeValidFixture(dirStayErr, (state) => { state.manifest.parameterMatrix.maxima.rearFloorStaysMaxErrMm = 0.6; });
  await assert.rejects(verifyAssets({ outputDir: dirStayErr, performanceGate: false }), /rearFloorStaysMaxErrMm/);
});

test('KTX2 gate rejects codec, bidirectional sRGB, DFD alpha, NPOT, incomplete mip, corrupt Zstd, wrap, and carbonNormal BC5', async () => {
  const dirCodec = fresh('ktx-codec');
  await writeValidFixture(dirCodec, (state) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'decalAtlas');
    rec.codec = 'ETC1S';
  });
  await assert.rejects(verifyAssets({ outputDir: dirCodec, performanceGate: false }), /requires UASTC/);

  const dirSrgbColor = fresh('ktx-srgb-color');
  await writeValidFixture(dirSrgbColor, (state, { makeSyntheticKtx2 }) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbon');
    rec.sRGB = false;
    const bad = makeSyntheticKtx2({ width: 64, height: 64, codec: 'UASTC', sRGB: false, alpha: false });
    state.textures.set('carbon', bad);
    syncArtifactMeta(state, rec.url, bad);
  });
  await assert.rejects(verifyAssets({ outputDir: dirSrgbColor, performanceGate: false }), /sRGB flag/);

  const dirDfd = fresh('ktx-dfd');
  await writeValidFixture(dirDfd, (state, { makeSyntheticKtx2 }) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbonBump');
    const bad = makeSyntheticKtx2({ width: 64, height: 64, codec: 'UASTC', sRGB: false, alpha: false, dfdSampleOverride: [3] });
    state.textures.set('carbonBump', bad);
    syncArtifactMeta(state, rec.url, bad);
  });
  await assert.rejects(verifyAssets({ outputDir: dirDfd, performanceGate: false }), /DFD samples mismatch/);

  const dirNpot = fresh('ktx-npot');
  await writeValidFixture(dirNpot, (state, { makeSyntheticKtx2 }) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbonBump');
    const bad = makeSyntheticKtx2({ width: 12, height: 12, codec: 'UASTC', sRGB: false, alpha: false });
    state.textures.set('carbonBump', bad);
    rec.textureDimensions = { width: 12, height: 12 };
    syncArtifactMeta(state, rec.url, bad);
  });
  await assert.rejects(verifyAssets({ outputDir: dirNpot, performanceGate: false }), /NPOT/);

  const dirMip = fresh('ktx-mip');
  await writeValidFixture(dirMip, (state, { makeSyntheticKtx2 }) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbonBump');
    const bad = makeSyntheticKtx2({ width: 64, height: 64, codec: 'UASTC', sRGB: false, alpha: false, dropMip: true });
    state.textures.set('carbonBump', bad);
    rec.mipLevels = 6;
    syncArtifactMeta(state, rec.url, bad);
  });
  await assert.rejects(verifyAssets({ outputDir: dirMip, performanceGate: false }), /incomplete KTX2 mip chain/);

  const dirZstd = fresh('ktx-zstd');
  await writeValidFixture(dirZstd, (state, { makeSyntheticKtx2 }) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbonBump');
    const bad = makeSyntheticKtx2({ width: 64, height: 64, codec: 'UASTC', sRGB: false, alpha: false, corruptZstd: true });
    state.textures.set('carbonBump', bad);
    syncArtifactMeta(state, rec.url, bad);
  });
  await assert.rejects(verifyAssets({ outputDir: dirZstd, performanceGate: false }));

  const dirWrap = fresh('ktx-wrap');
  await writeValidFixture(dirWrap, (state) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbon');
    rec.sampler.wrapS = 'clamp-to-edge';
  });
  await assert.rejects(verifyAssets({ outputDir: dirWrap, performanceGate: false }), /wrapS=repeat/);

  const dirNormal = fresh('ktx-normal-bc5');
  await writeValidFixture(dirNormal, (state) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbonNormal');
    rec.gpuFormat.desktop = 'BC5';
  });
  await assert.rejects(verifyAssets({ outputDir: dirNormal, performanceGate: false }), /BC7/);

  const dirSrgbLinear = fresh('ktx-srgb-linear');
  await writeValidFixture(dirSrgbLinear, (state, { makeSyntheticKtx2 }) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbonBump');
    rec.sRGB = true;
    const bad = makeSyntheticKtx2({ width: 64, height: 64, codec: 'UASTC', sRGB: true, alpha: false });
    state.textures.set('carbonBump', bad);
    syncArtifactMeta(state, rec.url, bad);
  });
  await assert.rejects(verifyAssets({ outputDir: dirSrgbLinear, performanceGate: false }), /sRGB flag/);

  const dirOrigin = fresh('ktx-origin');
  await writeValidFixture(dirOrigin, (state) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbon');
    rec.texelOrigin = 'bottom-left';
  });
  await assert.rejects(verifyAssets({ outputDir: dirOrigin, performanceGate: false }), /texelOrigin/);

  const dirFlipY = fresh('ktx-flipy');
  await writeValidFixture(dirFlipY, (state) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbon');
    rec.flipY = true;
  });
  await assert.rejects(verifyAssets({ outputDir: dirFlipY, performanceGate: false }), /flipY/);
});

test('environment gate rejects NaN, bad alpha, missing HDR, non-zero mtime, bad OS byte, bad SH9, inverted orientation, bad faceOrder, and unquantized SH9', async () => {
  const cases = [
    ['env-nan', { nanPixel: true }, /NaN or Infinity/],
    ['env-alpha', { badAlpha: true }, /alpha must be 1\.0/],
    ['env-nohdr', { noHdr: true }, /HDR values > 1\.0/],
    ['env-mtime', { mtime: 12345 }, /timestamp must be zero/],
    ['env-os', { osByte: 0 }, /OS byte must be Unix/],
    ['env-sh-nan', { nanSh: true }, /SH9 coefficient.*non-finite/],
    ['env-sh-zero', { zeroSh: true }, /SH9 coefficients must be non-zero/],
    ['env-sh-qty', { badQuantity: true }, /quantity=radiance/],
    ['env-orient', { invertOrientation: true }, /\+Y ceiling mean luminance|orientation inverted/],
    ['env-face-order', { badFaceOrder: true }, /faceOrder/],
    ['env-sh-unquant', { unquantizedSh: true }, /not quantized/],
  ];
  for (const [name, opts, pattern] of cases) {
    const dir = fresh(name);
    await writeValidFixture(dir, (state, { makeSyntheticEnv }) => {
      const bad = makeSyntheticEnv(opts);
      state.env = bad.bytes;
      const rec = state.manifest.artifacts.find((a) => a.kind === 'environment');
      rec.uncompressedBytes = bad.uncompressedBytes;
      syncArtifactMeta(state, 'studio-env.bin', bad.bytes);
    });
    await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), pattern);
  }
});

test('determinism comparison rejects empty, missing and changed outputs', () => {
  const left = fresh('left');
  const right = fresh('right');
  assert.throws(() => compareAssetDirectories(left, right));
  for (const dir of [left, right]) {
    writeFileSync(join(dir, 'fs01-2026-car.glb'), minimalGlb());
    writeFileSync(join(dir, 'manifest.v1.json'), '{}');
  }
  assert.equal(compareAssetDirectories(left, right).fileCount, 2);
  writeFileSync(join(right, 'manifest.v1.json'), '{"changed":true}');
  assert.throws(() => compareAssetDirectories(left, right), /hashes differ/);
  assert.equal(sha256(readFileSync(join(left, 'manifest.v1.json'))).length, 64);
});

test('assertDecodePerformance reports p95 telemetry without blocking in v0.9.0', () => {
  const slow = assertDecodePerformance({ p95: 5.0 });
  assert.equal(slow.targetMet, false);
  assert.equal(slow.reportOnly, true);
  const fast = assertDecodePerformance({ p95: 4.999 });
  assert.equal(fast.targetMet, true);
  assert.equal(fast.reportOnly, true);
});

test('decal atlas inter-region gutter between 16px and 28px fails 32px contract gate (P2-7)', async () => {
  for (const gapPx of [16, 20, 24, 28]) {
    const dir = fresh(`atlas-gutter-${gapPx}`);
    await writeValidFixture(dir, (state) => {
      const atlas = state.manifest.sourceCoverage.atlas;
      const a = atlas.regions.find((r) => r.name === 'number-nose-26');
      const b = atlas.regions.find((r) => r.name === 'rw-ep-26');
      b.x = a.x + a.width + gapPx;
      b.uvTopLeft = [b.x / atlas.width, b.y / atlas.height];
      b.uvClamp = [
        (b.x + 0.5) / atlas.width,
        (b.y + 0.5) / atlas.height,
        (b.x + b.width - 0.5) / atlas.width,
        (b.y + b.height - 0.5) / atlas.height,
      ];
    });
    await assert.rejects(verifyAssets({ outputDir: dir, performanceGate: false }), /violate 32px gutter/);
  }
});

test('reproduce baseline check hard-fails on SHA-256 drift with no reportOnly downgrade (V-P1-25) and verifyAssets rejects removed legacy textures (RO-P2-1)', async () => {
  const baseline = fresh('reproduce-baseline');
  const built = fresh('reproduce-built');
  for (const dir of [baseline, built]) {
    writeFileSync(join(dir, 'fs01-2026-car.glb'), minimalGlb());
    writeFileSync(join(dir, 'manifest.v1.json'), '{"v":1}');
  }
  const matched = verifyCommittedBaseline(baseline, built);
  assert.equal(matched.matched, true);
  assert.equal(matched.ok, true);

  writeFileSync(join(baseline, 'manifest.v1.json'), '{"v":2}');
  assert.throws(() => verifyCommittedBaseline(baseline, built), /hashes differ/);

  const reproduceSource = readFileSync(join(PACKAGE_ROOT, 'src', 'reproduce.mjs'), 'utf8');
  assert.equal(reproduceSource.includes('reportOnly'), false);
  assert.equal(reproduceSource.includes('non-blocking'), false);

  const dirLegacy = fresh('legacy-asphalt');
  await writeValidFixture(dirLegacy, (state) => {
    state.manifest.sourceCoverage.sceneSources[0] = 'createAsphaltTexture';
  });
  await assert.rejects(verifyAssets({ outputDir: dirLegacy, performanceGate: false }), /sceneSources|createAsphaltTexture/);

  const dirPadPlate = fresh('legacy-padplate');
  await writeValidFixture(dirPadPlate, (state) => {
    state.manifest.sourceCoverage.atlas.regions.push({
      name: 'padPlate',
      x: 32,
      y: 1696,
      width: 512,
      height: 96,
      uvTopLeft: [32 / 1024, 1696 / 2048],
      uvSize: [512 / 1024, 96 / 2048],
      uvClamp: [32.5 / 1024, 1696.5 / 2048, 543.5 / 1024, 1791.5 / 2048],
    });
  });
  await assert.rejects(verifyAssets({ outputDir: dirPadPlate, performanceGate: false }), /7 active merged regions|padPlate/);

  const dirMissingTex = fresh('missing-required-tex');
  await writeValidFixture(dirMissingTex, (state) => {
    state.textures.delete('radiatorCore');
    state.manifest.artifacts = state.manifest.artifacts.filter((a) => a.name !== 'radiatorCore');
    state.manifest.sourceCoverage.outputTextureCount -= 1;
  });
  await assert.rejects(verifyAssets({ outputDir: dirMissingTex, performanceGate: false }), /14 required KTX2 textures/);

  const dirMissingRepeat = fresh('missing-tiling-repeat');
  await writeValidFixture(dirMissingRepeat, (state) => {
    const rec = state.manifest.artifacts.find((a) => a.name === 'carbon');
    rec.sampler.repeat = null;
  });
  await assert.rejects(verifyAssets({ outputDir: dirMissingRepeat, performanceGate: false }), /tiling texture must declare positive 2D sampler\.repeat/);
});

test('G-P1-14: normalizeManifestDiagnostics deterministically rounds diagnostic floats including stayB.refAbsZ', () => {
  const sample = {
    nodes: [
      {
        name: 'rear-floor-stays',
        encodedBytes: 3075.525695029486,
        bytesByAttribute: { INDICES: 309.5256950294861, POSITION: 1012 },
        minClearanceM: 0.0031999999191612005,
        clearanceLowerBoundM: 0.0030763821131880647,
        quantizedMaxDisplacementM: 0.0001236178059731358,
        analyticMaxVerticalOffsetErrorM: 1.006210107856037e-9,
        dualZone: { anchors: { stayB: { refAbsZ: 0.3674762563184124 } } },
      },
    ],
    sourceStats: {
      parts: [{ signedVolume: 0.5027895663051756 }],
      shells: [{ signedVolume: 0.19739247781179212 }],
    },
    parameterMatrix: {
      maxima: {
        rearFloorStaysMaxErrMm: 0.11166672497471916,
        rearWingDecalMaxErrMm: 0.0823425093336515,
        bargeboardMaxAbsZ: 0.972779393196106,
      },
    },
  };
  normalizeManifestDiagnostics(sample);
  assert.equal(sample.nodes[0].encodedBytes, 3075.526);
  assert.equal(sample.nodes[0].bytesByAttribute.INDICES, 309.526);
  assert.equal(sample.nodes[0].bytesByAttribute.POSITION, 1012);
  assert.equal(sample.nodes[0].minClearanceM, 0.0032);
  assert.equal(sample.nodes[0].clearanceLowerBoundM, 0.003076);
  assert.equal(sample.nodes[0].quantizedMaxDisplacementM, 0.000124);
  assert.equal(sample.nodes[0].analyticMaxVerticalOffsetErrorM, 0);
  assert.equal(sample.nodes[0].dualZone.anchors.stayB.refAbsZ, 0.367476);
  assert.equal(sample.sourceStats.parts[0].signedVolume, 0.50279);
  assert.equal(sample.sourceStats.shells[0].signedVolume, 0.197392);
  assert.equal(sample.parameterMatrix.maxima.rearFloorStaysMaxErrMm, 0.111667);
  assert.equal(sample.parameterMatrix.maxima.rearWingDecalMaxErrMm, 0.082343);
  assert.equal(sample.parameterMatrix.maxima.bargeboardMaxAbsZ, 0.972779);
});

after(() => rmSync(testRoot, { recursive: true, force: true }));
