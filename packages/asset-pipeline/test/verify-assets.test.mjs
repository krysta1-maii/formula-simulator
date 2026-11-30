import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { assertDecodePerformance, compareAssetDirectories, verifyAssets } from '../src/verify-assets.mjs';
import { REPO_ROOT, sha256, computeSourceHash } from '../src/common.mjs';
import { minimalGlb } from './helpers.mjs';

mkdirSync(join(REPO_ROOT, 'target'), { recursive: true });
const testRoot = mkdtempSync(join(REPO_ROOT, 'target', 'asset-pipeline-negative-'));
function fresh(name) {
  const path = join(testRoot, name);
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  return path;
}
function manifest() {
  const regions = Array.from({ length: 9 }, (_, index) => {
    const x = (index % 4) * 256;
    const y = Math.floor(index / 4) * 256;
    return { name: 'r' + index, x, y, width: 256, height: 256, uvTopLeft: [x / 1024, y / 2048], uvSize: [0.25, 0.125] };
  });
  return {
    schema: 'fs01.assets.v1', version: 1, stage: 'R2', contract: 'v5.2', sourceHash: computeSourceHash(),
    sourceCoverage: {
      sceneSourceCount: 14, carSourceCount: 11, originalCount: 25,
      sceneSources: Array(14).fill('s'), carSources: Array(11).fill('c'),
      outputTextureCount: 20, addedSources: ['carbonNormal', 'carbonPbr'],
      atlas: { width: 1024, height: 2048, regions },
    },
    environment: {
      cubeSize: 256, sigma: 0.032,
      sizeLods: [256, 128, 64, 32, 16, 16, 16, 16, 16, 16, 16],
      sigmas: [0, 0.0078125, 0.015625, 0.03125, 0.0625, 0.125, 0.215, 0.35, 0.446, 0.526, 0.582],
    },
    parameterMatrix: { cases: 1, steeringAnglesDeg: [0, 18, -18], failures: [], maxima: {} },
    artifacts: [], nodes: [],
  };
}

test('remote URLs fail before an asset can be accepted', async () => {
  const dir = fresh('remote');
  const doc = manifest();
  doc.artifacts.push({ url: 'https://example.invalid/car.glb' });
  writeFileSync(join(dir, 'manifest.v1.json'), JSON.stringify(doc));
  await assert.rejects(verifyAssets({ outputDir: dir }), /remote|url|https/i);
});

test('a matrix failure cannot be hidden by absent artifact records', async () => {
  const dir = fresh('matrix');
  const doc = manifest();
  doc.parameterMatrix.failures.push({ rearBodyGapMm: 1 });
  writeFileSync(join(dir, 'manifest.v1.json'), JSON.stringify(doc));
  await assert.rejects(verifyAssets({ outputDir: dir }), /parameterMatrix|failures/);
});

test('a GLB hash mismatch fails before geometry acceptance', async () => {
  const dir = fresh('hash');
  const bytes = minimalGlb();
  writeFileSync(join(dir, 'fs01-2026-car.glb'), bytes);
  const doc = manifest();
  doc.artifacts.push({
    kind: 'mesh', url: 'fs01-2026-car.glb', sha256: '0'.repeat(64), bytes: bytes.length,
    sourceHash: doc.sourceHash, toolVersions: {}, primitiveRole: null, vertexCount: 0,
    triangleCount: 0, textureDimensions: null, mipLevels: 0, gpuFormat: null, sRGB: null,
  });
  writeFileSync(join(dir, 'manifest.v1.json'), JSON.stringify(doc));
  await assert.rejects(verifyAssets({ outputDir: dir }), /SHA-256/);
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

test('p95 equal to 5ms is not a passing strict boundary', () => {
  assert.throws(() => assertDecodePerformance({ p95: 5.0 }), /5\.0/);
  assert.doesNotThrow(() => assertDecodePerformance({ p95: 4.999 }));
});

after(() => rmSync(testRoot, { recursive: true, force: true }));
