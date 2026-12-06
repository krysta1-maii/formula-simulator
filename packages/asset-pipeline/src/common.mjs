import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WASM_ZLIB_SHA256, WASM_ZLIB_VERSION, gzip9Wasm } from './wasm-zlib.mjs';

export const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO_ROOT = dirname(dirname(PACKAGE_ROOT));
export const LEGACY_GEOMETRY_DIR = join(PACKAGE_ROOT, 'src', 'legacy-geometry');
export const DEFAULT_OUTPUT_DIR = join(PACKAGE_ROOT, 'assets');
export const MIN_SUPPORTED_NODE_VERSION = '22.15.0';
export const KIB = 1024;
export const MIB = 1024 * KIB;
export const MAX_GLB_BYTES = 600 * KIB;
export const MAX_GLB_GZIP_BYTES = 280 * KIB;
// v0.9.0 M0.1: relaxed texture + env + manifest total size budget from 1,400 KiB to 32 MiB (33,554,432 B).
export const MAX_TEXTURE_ENV_MANIFEST_BYTES = 32 * MIB;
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

function compareVersionTuples(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function parseVersionTuple(raw) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(raw).trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

/**
 * Validate a Node engine specification (either a single pinned version like
 * "22.22.1" or a semver range like ">=24.0.0 <27") and verify its lower bound
 * meets MIN_SUPPORTED_NODE_VERSION (22.15.0, required for zstdDecompressSync).
 */
export function validateNodeEngineSpec(spec, minRequired = MIN_SUPPORTED_NODE_VERSION) {
  const trimmed = String(spec ?? '').trim();
  if (!trimmed) {
    throw new Error('engines.node must be a non-empty version or semver range');
  }
  const minTuple = parseVersionTuple(minRequired);
  if (!minTuple) throw new Error(`Invalid minRequired version: ${minRequired}`);

  const exact = parseVersionTuple(trimmed);
  if (exact) {
    if (compareVersionTuples(exact, minTuple) < 0) {
      throw new Error(`engines.node (${trimmed}) is below minimum supported Node ${minRequired}`);
    }
    return { spec: trimmed, isRange: false, minimum: exact };
  }

  const tokens = trimmed.split(/\s+/);
  let lower = null;
  let upper = null;
  for (const token of tokens) {
    const m = /^(>=|<=|>|<|\^|~|=)?(v?\d+(?:\.\d+)?(?:\.\d+)?)$/.exec(token);
    if (!m) {
      throw new Error(`Unsupported engines.node comparator: "${token}" in "${trimmed}"`);
    }
    const op = m[1] ?? '=';
    const tuple = parseVersionTuple(m[2]);
    if (!tuple) throw new Error(`Invalid version in engines.node: "${token}"`);
    if (op === '>=' || op === '^' || op === '~' || op === '=') {
      if (!lower || compareVersionTuples(tuple, lower) > 0) lower = tuple;
    } else if (op === '>') {
      const bumped = [tuple[0], tuple[1], tuple[2] + 1];
      if (!lower || compareVersionTuples(bumped, lower) > 0) lower = bumped;
    } else if (op === '<' || op === '<=') {
      if (!upper || compareVersionTuples(tuple, upper) < 0) upper = tuple;
    }
  }
  if (!lower) {
    throw new Error(`engines.node (${trimmed}) must declare an explicit lower bound >= ${minRequired}`);
  }
  if (compareVersionTuples(lower, minTuple) < 0) {
    throw new Error(`engines.node (${trimmed}) lower bound is below minimum supported Node ${minRequired}`);
  }
  if (upper && compareVersionTuples(upper, lower) <= 0) {
    throw new Error(`engines.node (${trimmed}) upper bound must exceed lower bound`);
  }
  return { spec: trimmed, isRange: true, minimum: lower };
}

function readLockedVersions() {
  const pipelinePkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  const deps = Object.fromEntries(
    Object.entries(pipelinePkg.dependencies ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const manifestEntries = Object.entries({ ...deps, zlibWasm: WASM_ZLIB_VERSION }).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return {
    toolVersions: Object.freeze(deps),
    manifestToolVersions: Object.freeze(Object.fromEntries(manifestEntries)),
  };
}

const LOCKED = readLockedVersions();
export const TOOL_VERSIONS = LOCKED.toolVersions;
export const MANIFEST_TOOL_VERSIONS = LOCKED.manifestToolVersions;
export { WASM_ZLIB_SHA256, WASM_ZLIB_VERSION };

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function gzip9(data) {
  return gzip9Wasm(data);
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

const compareCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function listFilesRecursive(root) {
  const out = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodePoint(a.name, b.name))) {
      if (entry.isDirectory() && entry.name === 'target') continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  if (statSync(root).isDirectory()) visit(root);
  return out.sort((a, b) => compareCodePoint(toPosix(relative(root, a)), toPosix(relative(root, b))));
}

/**
 * Walk @fs01/asset-pipeline's own non-optional dependency closure from local
 * node_modules, returning a sorted, OS-independent list of "name@version" keys.
 * Optional dependencies are excluded so platform-specific native prebuilds do
 * not introduce cross-OS hash drift.
 */
export function resolveDependencyClosure() {
  const visited = new Set();
  const findPackageDir = (fromDir, depName) => {
    let cur = fromDir;
    while (true) {
      const cand = join(cur, 'node_modules', depName, 'package.json');
      if (existsSync(cand)) return realpathSync(dirname(cand));
      const parent = dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  };
  const walk = (pkgDir, isRoot) => {
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    if (!isRoot) {
      const id = `${pkg.name}@${pkg.version}`;
      if (visited.has(id)) return;
      visited.add(id);
    }
    const deps = Object.keys(pkg.dependencies ?? {}).sort(compareCodePoint);
    for (const dep of deps) {
      const depDir = findPackageDir(pkgDir, dep);
      if (!depDir) {
        throw new Error(`Unable to resolve @fs01/asset-pipeline dependency "${dep}" from ${pkgDir}`);
      }
      walk(depDir, false);
    }
  };
  walk(PACKAGE_ROOT, true);
  return [...visited].sort(compareCodePoint);
}

function sourceFiles() {
  const fixed = [
    'package.json',
    'src',
    'fonts',
  ];
  const byRel = new Map();
  for (const rel of fixed) {
    const path = join(PACKAGE_ROOT, rel);
    const list = statSync(path).isDirectory() ? listFilesRecursive(path) : [path];
    for (const filePath of list) {
      const posixRel = toPosix(relative(PACKAGE_ROOT, filePath));
      if (!byRel.has(posixRel)) byRel.set(posixRel, filePath);
    }
  }
  return [...byRel.entries()]
    .sort(([a], [b]) => compareCodePoint(a, b))
    .map(([rel, abs]) => ({ rel, abs }));
}

export function computeSourceHash() {
  const hash = createHash('sha256');
  hash.update('asset-pipeline-dependency-closure\0');
  for (const depId of resolveDependencyClosure()) {
    hash.update(depId);
    hash.update('\0');
  }
  hash.update('wasm-zlib\0');
  hash.update(WASM_ZLIB_VERSION);
  hash.update('\0');
  hash.update(WASM_ZLIB_SHA256);
  hash.update('\0');
  for (const { rel, abs } of sourceFiles()) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(abs));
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
