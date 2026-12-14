import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { bakeMesh } from './mesh-baker.mjs';
import { bakeTextures } from './texture-baker.mjs';
import { verifyAssets } from './verify-assets.mjs';
import {
  DEFAULT_OUTPUT_DIR,
  MANIFEST_TOOL_VERSIONS,
  REPO_ROOT,
  artifactRecord,
  computeSourceHash,
  parseOption,
  roundDiagnosticFloat,
  stableJson,
  toPosix,
} from './common.mjs';

const FORBIDDEN_PROJECT_MARKERS = new Set(['package.json', 'Cargo.toml', '.git']);
const EXPECTED_MANIFEST_SCHEMA = 'fs01.assets.v1';

function isSameOrAncestor(candidateDir, targetPath) {
  const rel = relative(candidateDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function collectAllowedManifestPaths(manifest, targetDir) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error(
      `Refusing to overwrite "${targetDir}": manifest.v1.json must be a JSON object with schema "${EXPECTED_MANIFEST_SCHEMA}"`,
    );
  }
  if (manifest.schema !== EXPECTED_MANIFEST_SCHEMA || !Array.isArray(manifest.artifacts)) {
    throw new Error(
      `Refusing to overwrite "${targetDir}": manifest.v1.json schema must be "${EXPECTED_MANIFEST_SCHEMA}" with an artifacts array`,
    );
  }
  const allowedFiles = new Set(['manifest.v1.json']);
  const allowedDirs = new Set();
  for (const artifact of manifest.artifacts) {
    const url = artifact && typeof artifact === 'object' ? artifact.url : null;
    if (typeof url !== 'string' || url.length === 0 || url.startsWith('/') || url.includes('\\') || url.includes('\0')) {
      throw new Error(
        `Refusing to overwrite "${targetDir}": manifest.v1.json contains invalid artifact url "${String(url)}"`,
      );
    }
    const parts = url.split('/');
    if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) {
      throw new Error(
        `Refusing to overwrite "${targetDir}": manifest.v1.json contains unsafe artifact path "${url}"`,
      );
    }
    allowedFiles.add(url);
    for (let i = 1; i < parts.length; i += 1) {
      allowedDirs.add(parts.slice(0, i).join('/'));
    }
  }
  return { allowedFiles, allowedDirs };
}

function findUntrackedEntries(targetDir, allowedFiles, allowedDirs) {
  const offending = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      const absPath = join(dir, entry.name);
      const relPath = toPosix(relative(targetDir, absPath));
      if (entry.isSymbolicLink()) {
        offending.push(relPath);
        continue;
      }
      if (entry.isDirectory()) {
        const children = readdirSync(absPath);
        if (children.length === 0) {
          if (!allowedDirs.has(relPath)) offending.push(`${relPath}/`);
        } else {
          walk(absPath);
        }
        continue;
      }
      if (!allowedFiles.has(relPath)) {
        offending.push(relPath);
      }
    }
  };
  walk(targetDir);
  return offending.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function validateOutputDirectoryOwnership(outputDir, { repoRoot = REPO_ROOT } = {}) {
  const targetDir = resolve(outputDir);
  const resolvedRepoRoot = resolve(repoRoot);

  if (dirname(targetDir) === targetDir) {
    throw new Error(`Refusing to use filesystem root "${targetDir}" as asset output directory`);
  }
  if (isSameOrAncestor(targetDir, resolvedRepoRoot)) {
    throw new Error(
      `Refusing to use "${targetDir}" as asset output directory: target is repository root or an ancestor of "${resolvedRepoRoot}"`,
    );
  }

  if (!existsSync(targetDir)) {
    return { targetDir, existed: false, empty: true, managedManifest: null };
  }

  const stat = lstatSync(targetDir);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symbolic link "${targetDir}" as asset output directory`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing to overwrite non-directory path "${targetDir}" as asset output directory`);
  }

  const realTargetDir = realpathSync(targetDir);
  const realRepoRoot = existsSync(resolvedRepoRoot) ? realpathSync(resolvedRepoRoot) : resolvedRepoRoot;
  if (dirname(realTargetDir) === realTargetDir || isSameOrAncestor(realTargetDir, realRepoRoot)) {
    throw new Error(
      `Refusing to use "${targetDir}" (realpath "${realTargetDir}") as asset output directory: target resolves to repository root or ancestor`,
    );
  }

  const topEntries = readdirSync(targetDir);
  if (topEntries.length === 0) {
    return { targetDir, existed: true, empty: true, managedManifest: null };
  }

  const forbiddenFound = topEntries
    .filter((name) => FORBIDDEN_PROJECT_MARKERS.has(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (forbiddenFound.length > 0) {
    throw new Error(
      `Refusing to overwrite "${targetDir}": directory contains protected project/VCS marker(s): ${forbiddenFound.join(', ')}`,
    );
  }

  const manifestPath = join(targetDir, 'manifest.v1.json');
  if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink() || !lstatSync(manifestPath).isFile()) {
    throw new Error(
      `Refusing to overwrite non-empty directory "${targetDir}": missing managed manifest.v1.json (expected schema "${EXPECTED_MANIFEST_SCHEMA}")`,
    );
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Refusing to overwrite "${targetDir}": failed to parse manifest.v1.json (${error instanceof Error ? error.message : String(error)})`,
    );
  }

  const { allowedFiles, allowedDirs } = collectAllowedManifestPaths(manifest, targetDir);
  const offending = findUntrackedEntries(targetDir, allowedFiles, allowedDirs);
  if (offending.length > 0) {
    throw new Error(
      `Refusing to overwrite "${targetDir}": found untracked non-manifest file(s): ${offending.join(', ')}`,
    );
  }

  return { targetDir, existed: true, empty: false, managedManifest: manifest };
}

export function swapDirectoryAtomic(stageDir, targetDir, { rename = renameSync } = {}) {
  if (!existsSync(targetDir)) {
    rename(stageDir, targetDir);
    return;
  }
  const parent = dirname(targetDir);
  const backupDir = join(parent, `.asset-backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  rename(targetDir, backupDir);
  try {
    rename(stageDir, targetDir);
  } catch (error) {
    try {
      rename(backupDir, targetDir);
    } catch {
    }
    throw error;
  }
  rmSync(backupDir, { recursive: true, force: true });
}

export function normalizeManifestDiagnostics(manifest) {
  if (!manifest || typeof manifest !== 'object') return manifest;
  const nodeSixDecimalKeys = [
    'minClearanceM',
    'clearanceLowerBoundM',
    'quantizedMaxDisplacementM',
    'analyticMaxVerticalOffsetErrorM',
    'analyticReadbackMaxVerticalOffsetErrorM',
    'analyticReadbackMinNormalClearanceM',
  ];
  if (Array.isArray(manifest.nodes)) {
    for (const node of manifest.nodes) {
      if (!node || typeof node !== 'object') continue;
      for (const key of nodeSixDecimalKeys) {
        if (typeof node[key] === 'number') node[key] = roundDiagnosticFloat(node[key], 6);
      }
      if (typeof node.encodedBytes === 'number') {
        node.encodedBytes = roundDiagnosticFloat(node.encodedBytes, 3);
      }
      if (node.bytesByAttribute && typeof node.bytesByAttribute === 'object') {
        for (const [attrKey, attrVal] of Object.entries(node.bytesByAttribute)) {
          if (typeof attrVal === 'number') {
            node.bytesByAttribute[attrKey] = roundDiagnosticFloat(attrVal, 3);
          }
        }
      }
      if (typeof node.dualZone?.anchors?.stayB?.refAbsZ === 'number') {
        node.dualZone.anchors.stayB.refAbsZ = roundDiagnosticFloat(node.dualZone.anchors.stayB.refAbsZ, 6);
      }
    }
  }
  if (manifest.sourceStats && typeof manifest.sourceStats === 'object') {
    for (const listKey of ['parts', 'shells']) {
      if (Array.isArray(manifest.sourceStats[listKey])) {
        for (const entry of manifest.sourceStats[listKey]) {
          if (entry && typeof entry.signedVolume === 'number') {
            entry.signedVolume = roundDiagnosticFloat(entry.signedVolume, 6);
          }
        }
      }
    }
  }
  if (manifest.parameterMatrix?.maxima && typeof manifest.parameterMatrix.maxima === 'object') {
    for (const [key, value] of Object.entries(manifest.parameterMatrix.maxima)) {
      if (typeof value === 'number') {
        manifest.parameterMatrix.maxima[key] = roundDiagnosticFloat(value, 6);
      }
    }
  }
  return manifest;
}

export async function buildAssets({ outputDir = DEFAULT_OUTPUT_DIR, verify = true } = {}) {
  const started = performance.now();
  const targetDir = resolve(outputDir);
  validateOutputDirectoryOwnership(targetDir);
  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });
  const stageDir = mkdtempSync(join(parentDir, '.asset-stage-'));
  let swapped = false;
  try {
    mkdirSync(join(stageDir, 'textures'), { recursive: true });
    const sourceHash = computeSourceHash();
    const [bakedTextures, mesh] = await Promise.all([
      bakeTextures({ outputDir: stageDir }),
      bakeMesh({ outputDir: stageDir }),
    ]);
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
    normalizeManifestDiagnostics(manifest);
    const manifestPath = join(stageDir, 'manifest.v1.json');
    writeFileSync(manifestPath, stableJson(manifest));
    const verification = verify ? await verifyAssets({ outputDir: stageDir }) : null;
    validateOutputDirectoryOwnership(targetDir);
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
