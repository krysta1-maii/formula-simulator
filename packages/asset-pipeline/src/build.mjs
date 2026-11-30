import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { bakeMesh } from './mesh-baker.mjs';
import { bakeTextures } from './texture-baker.mjs';
import { verifyAssets } from './verify-assets.mjs';
import {
  DEFAULT_OUTPUT_DIR,
  artifactRecord,
  computeSourceHash,
  parseOption,
  stableJson,
} from './common.mjs';

export async function buildAssets({ outputDir = DEFAULT_OUTPUT_DIR, verify = true } = {}) {
  const started = performance.now();
  mkdirSync(join(outputDir, 'textures'), { recursive: true });
  const sourceHash = computeSourceHash();
  const mesh = await bakeMesh({ outputDir });
  const bakedTextures = await bakeTextures({ outputDir });
  const artifacts = [
    artifactRecord({
      ...mesh,
      kind: 'mesh',
      primitiveRole: ['closedShell', 'decalPatch', 'detailMesh'],
    }, sourceHash),
    ...bakedTextures.textures.map((texture) => artifactRecord({ ...texture, kind: 'texture' }, sourceHash)),
    artifactRecord({ ...bakedTextures.environment, kind: 'environment', sRGB: false }, sourceHash),
  ];
  const manifest = {
    schema: 'fs01.assets.v1',
    version: 1,
    stage: 'R2',
    contract: 'v5.2',
    sourceHash,
    toolVersions: { ...artifactRecord({ kind: 'other', url: 'manifest.v1.json' }, sourceHash).toolVersions },
    coordinates: {
      units: 'm',
      angles: 'rad',
      handedness: 'right',
      forward: '+X',
      up: '+Y',
      right: '+Z',
    },
    artifacts,
    nodes: mesh.primitives,
    sourceStats: mesh.sourceStats ?? null,
    attachments: mesh.attachments ?? [],
    sourceCoverage: bakedTextures.sourceCoverage,
    environment: bakedTextures.environment.algorithm ?? null,
    parameterMatrix: mesh.parameterMatrix,
  };
  const manifestPath = join(outputDir, 'manifest.v1.json');
  writeFileSync(manifestPath, stableJson(manifest));
  const verification = verify ? await verifyAssets({ outputDir }) : null;
  return {
    outputDir,
    manifest,
    verification,
    mesh,
    textures: bakedTextures,
    elapsedMs: performance.now() - started,
  };
}

const isMain = process.argv[1] && import.meta.url === new URL('file://' + process.argv[1]).href;
if (isMain) {
  const outputDir = parseOption('--output', DEFAULT_OUTPUT_DIR);
  const result = await buildAssets({ outputDir, verify: !process.argv.includes('--no-verify') });
  const summary = {
    outputDir,
    glbBytes: result.mesh.bytes,
    glbGzipBytes: result.mesh.gzipBytes,
    glbDecodeP95Ms: result.verification?.decodeMs.p95 ?? result.mesh.decodeMetrics?.p95,
    textureEnvironmentManifestBytes: result.verification?.textureEnvironmentManifestBytes,
    desktopLdrMemoryReduction: result.verification?.memory.desktop.reduction,
    mobileLdrMemoryReduction: result.verification?.memory.mobile.reduction,
    deterministic: 'run --output on a second empty directory and compare SHA-256',
    elapsedMs: result.elapsedMs,
  };
  console.log(JSON.stringify(summary, null, 2));
}
