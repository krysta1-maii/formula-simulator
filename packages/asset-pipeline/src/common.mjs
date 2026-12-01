import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

export const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO_ROOT = dirname(dirname(PACKAGE_ROOT));
export const DEFAULT_OUTPUT_DIR = join(PACKAGE_ROOT, 'assets');
export const KIB = 1024;
export const MAX_GLB_BYTES = 600 * KIB;
export const MAX_GLB_GZIP_BYTES = 280 * KIB;
export const MAX_TEXTURE_ENV_MANIFEST_BYTES = 1400 * KIB;
export const CORE_MESH_NAMES = Object.freeze([
  'envelope-monocoque',
  'envelope-engine-cover',
  'envelope-gearbox',
  'envelope-rear-carrier',
  'sidepod-right',
  'sidepod-left',
  'front-wing-static',
  'rear-wing-static',
  'floor-venturi',
]);

function readLockedVersions() {
  const pipelinePkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const deps = Object.fromEntries(
    Object.entries(pipelinePkg.dependencies ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const lockedNode = String(rootPkg.engines?.node ?? '').trim();
  if (!lockedNode) throw new Error('Root package.json must declare engines.node');
  const nodeVersion = lockedNode.startsWith('v') ? lockedNode : 'v' + lockedNode;
  return {
    lockedNode: lockedNode.replace(/^v/, ''),
    toolVersions: Object.freeze(deps),
    manifestToolVersions: Object.freeze({ ...deps, node: nodeVersion }),
  };
}

const LOCKED = readLockedVersions();
export const LOCKED_NODE_VERSION = LOCKED.lockedNode;
export const TOOL_VERSIONS = LOCKED.toolVersions;
export const MANIFEST_TOOL_VERSIONS = LOCKED.manifestToolVersions;

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function gzip9(data) {
  const out = gzipSync(data, { level: 9, mtime: 0 });
  out.writeUInt32LE(0, 4);
  out[9] = 3; // Fixed Unix OS byte for cross-OS determinism.
  return out;
}

export function toPosix(path) {
  return path.split(sep).join('/');
}

export function parseOption(name, fallback = null) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(name + ' requires a path');
  return resolve(value);
}

export function listFilesRecursive(root) {
  const out = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  if (statSync(root).isDirectory()) visit(root);
  return out.sort();
}

function sourceFiles() {
  const fixed = [
    'packages/asset-pipeline/package.json',
    'packages/asset-pipeline/src',
    'packages/asset-pipeline/fonts',
    'src/js/00-core.js',
    'src/js/10-scene.js',
    'src/js/20-car.js',
    'tools/build-car-asset.mjs',
    'pnpm-lock.yaml',
  ];
  const files = [];
  for (const rel of fixed) {
    const path = join(REPO_ROOT, rel);
    if (statSync(path).isDirectory()) files.push(...listFilesRecursive(path));
    else files.push(path);
  }
  return [...new Set(files)].sort();
}

export function computeSourceHash() {
  const hash = createHash('sha256');
  const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  hash.update('package.json#engines.node\0');
  hash.update(String(rootPkg.engines?.node ?? '').trim());
  hash.update('\0');
  for (const path of sourceFiles()) {
    hash.update(toPosix(relative(REPO_ROOT, path)));
    hash.update('\0');
    hash.update(readFileSync(path));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortJson(value[key])]));
  }
  return value;
}

export function stableJson(value) {
  return JSON.stringify(sortJson(value), null, 2) + '\n';
}

export function artifactRecord(input, sourceHash) {
  return {
    kind: input.kind,
    name: input.name ?? input.url,
    url: input.url,
    sha256: input.sha256,
    bytes: input.bytes,
    ...(input.kind === 'mesh' ? { gzipBytes: input.gzipBytes } : {}),
    sourceHash,
    toolVersions: { ...MANIFEST_TOOL_VERSIONS },
    primitiveRole: input.primitiveRole ?? null,
    vertexCount: input.vertexCount ?? 0,
    triangleCount: input.triangleCount ?? 0,
    textureDimensions: input.textureDimensions ?? null,
    mipLevels: input.mipLevels ?? 0,
    gpuFormat: input.gpuFormat ?? null,
    sRGB: input.sRGB ?? null,
    ...(input.codec ? { codec: input.codec } : {}),
    ...(input.supercompressionScheme !== undefined
      ? { supercompressionScheme: input.supercompressionScheme }
      : {}),
    ...(input.rgba8Bytes !== undefined ? { rgba8Bytes: input.rgba8Bytes } : {}),
    ...(input.desktopGpuBytes !== undefined ? { desktopGpuBytes: input.desktopGpuBytes } : {}),
    ...(input.mobileGpuBytes !== undefined ? { mobileGpuBytes: input.mobileGpuBytes } : {}),
    ...(input.source ? { source: input.source } : {}),
    ...(input.targets ? { targets: input.targets } : {}),
    ...(input.alpha !== undefined ? { alpha: input.alpha } : {}),
    ...(input.isNormalMap !== undefined ? { isNormalMap: input.isNormalMap } : {}),
    ...(input.texelOrigin !== undefined ? { texelOrigin: input.texelOrigin } : {}),
    ...(input.flipY !== undefined ? { flipY: input.flipY } : {}),
    ...(input.normalYConvention !== undefined ? { normalYConvention: input.normalYConvention } : {}),
    ...(input.pbrEncoding !== undefined ? { pbrEncoding: input.pbrEncoding } : {}),
    ...(input.valueSpace !== undefined ? { valueSpace: input.valueSpace } : {}),
    ...(input.format ? { format: input.format } : {}),
    ...(input.compression ? { compression: input.compression } : {}),
    ...(input.uncompressedBytes !== undefined ? { uncompressedBytes: input.uncompressedBytes } : {}),
    ...(input.channels ? { channels: input.channels } : {}),
    ...(input.sampler ? { sampler: input.sampler } : {}),
    ...(input.encoder ? { encoder: input.encoder } : {}),
    ...(input.atlas ? { atlas: input.atlas } : {}),
    ...(input.layout ? { layout: input.layout } : {}),
    ...(input.sizeLods ? { sizeLods: input.sizeLods } : {}),
    ...(input.sigmas ? { sigmas: input.sigmas } : {}),
    ...(input.generateMipmaps !== undefined ? { generateMipmaps: input.generateMipmaps } : {}),
    ...(input.cubeUvBytes !== undefined ? { cubeUvBytes: input.cubeUvBytes } : {}),
    ...(input.sphericalHarmonicsBytes !== undefined ? { sphericalHarmonicsBytes: input.sphericalHarmonicsBytes } : {}),
    ...(input.wireProtocol !== undefined ? { wireProtocol: input.wireProtocol } : {}),
    ...(input.sphericalHarmonics !== undefined ? { sphericalHarmonics: input.sphericalHarmonics } : {}),
    ...(input.webgpuConsumer !== undefined ? { webgpuConsumer: input.webgpuConsumer } : {}),
  };
}
