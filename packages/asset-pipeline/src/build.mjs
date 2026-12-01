import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { bakeMesh } from './mesh-baker.mjs';
import { bakeTextures } from './texture-baker.mjs';
import { verifyAssets } from './verify-assets.mjs';
import {
  DEFAULT_OUTPUT_DIR,
  MANIFEST_TOOL_VERSIONS,
  artifactRecord,
  computeSourceHash,
  parseOption,
  stableJson,
} from './common.mjs';

function swapDirectoryAtomic(stageDir, targetDir) {
  if (!existsSync(targetDir)) {
    renameSync(stageDir, targetDir);
    return;
  }
  const parent = dirname(targetDir);
  const backupDir = join(parent, `.asset-backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  renameSync(targetDir, backupDir);
  try {
    renameSync(stageDir, targetDir);
  } catch (error) {
    try {
      renameSync(backupDir, targetDir);
    } catch {
      // Best-effort restore of previous outputDir.
    }
    throw error;
  }
  rmSync(backupDir, { recursive: true, force: true });
}

export async function buildAssets({ outputDir = DEFAULT_OUTPUT_DIR, verify = true } = {}) {
  const started = performance.now();
  const targetDir = resolve(outputDir);
  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, '.asset-stage-'));
  let swapped = false;
  try {
    mkdirSync(join(stageDir, 'textures'), { recursive: true });
    const sourceHash = computeSourceHash();
    const mesh = await bakeMesh({ outputDir: stageDir });
    const bakedTextures = await bakeTextures({ outputDir: stageDir });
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
      toolVersions: { ...MANIFEST_TOOL_VERSIONS },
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
      activeNodes: mesh.activeNodes ?? [],
      sourceStats: mesh.sourceStats ?? null,
      sourceCoverage: bakedTextures.sourceCoverage,
      environment: bakedTextures.environment.algorithm ?? null,
      parameterMatrix: mesh.parameterMatrix,
    };
    const manifestPath = join(stageDir, 'manifest.v1.json');
    writeFileSync(manifestPath, stableJson(manifest));
    const verification = verify ? await verifyAssets({ outputDir: stageDir }) : null;
    swapDirectoryAtomic(stageDir, targetDir);
    swapped = true;
    return {
      outputDir: targetDir,
      manifest,
      verification,
      mesh,
      textures: bakedTextures,
      elapsedMs: performance.now() - started,
    };
  } finally {
    if (!swapped) rmSync(stageDir, { recursive: true, force: true });
  }
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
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
