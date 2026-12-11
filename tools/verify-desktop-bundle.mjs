import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LIMIT_BYTES = 80_000_000;
const DEFAULT_TAURI_TARGET_DIR = resolve(REPO_ROOT, 'apps/desktop/src-tauri/target');
const DEFAULT_BUNDLE_ROOT = resolve(DEFAULT_TAURI_TARGET_DIR, 'release/bundle');
const TAURI_CONF_PATH = resolve(REPO_ROOT, 'apps/desktop/src-tauri/tauri.conf.json');
const IGNORED_TARGET_SUBDIRS = new Set(['release', 'debug', 'doc', 'package', 'tmp']);
export const FORBIDDEN_NATIVE_BINARY_MARKERS = Object.freeze([
  'fs01_finish_smoke',
  'FS01_TEST_ALLOW_DIRECT_IO',
]);

function readRootPackageVersion() {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  return String(pkg.version || '').trim();
}

function readMainBinaryName() {
  if (!existsSync(TAURI_CONF_PATH)) return 'fs01-desktop';
  const conf = JSON.parse(readFileSync(TAURI_CONF_PATH, 'utf8'));
  return String(conf.mainBinaryName || 'fs01-desktop').trim() || 'fs01-desktop';
}

function resolveDefaultCargoTargetDir() {
  return process.env.CARGO_TARGET_DIR
    ? resolve(process.env.CARGO_TARGET_DIR)
    : DEFAULT_TAURI_TARGET_DIR;
}

function isWindowsBundle({ platform, bundleDir, ext, target, bundleRoot }) {
  const p = String(platform || '').toLowerCase();
  const d = String(bundleDir || '').toLowerCase();
  const e = String(ext || '').toLowerCase();
  const t = String(target || '').toLowerCase();
  let tripleSegment = '';
  if (bundleRoot) {
    const absRoot = resolve(bundleRoot);
    const parent = dirname(absRoot);
    if (basename(absRoot) === 'bundle' && basename(parent) === 'release') {
      tripleSegment = basename(dirname(parent)).toLowerCase();
    }
  }
  return (
    p === 'windows'
    || p === 'win32'
    || d === 'nsis'
    || d === 'msi'
    || e.endsWith('.exe')
    || e.endsWith('.msi')
    || t.includes('windows')
    || tripleSegment.includes('windows')
  );
}

function walkFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(abs));
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

function parseArgs(argv) {
  const opts = {
    platform: process.env.PLATFORM || process.platform,
    bundleDir: process.env.BUNDLE_DIR || '',
    ext: process.env.BUNDLE_EXT || '',
    bundleRoot: process.env.BUNDLE_ROOT ? resolve(process.env.BUNDLE_ROOT) : '',
    target: process.env.BUNDLE_TARGET || process.env.CARGO_BUILD_TARGET || '',
    cargoTargetDir: process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : '',
    binaryPath: process.env.BUNDLE_BINARY ? resolve(process.env.BUNDLE_BINARY) : '',
    limitBytes: DEFAULT_LIMIT_BYTES,
    expectedVersion: process.env.BUNDLE_VERSION || readRootPackageVersion(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (arg === '--bundle-dir' && argv[i + 1]) opts.bundleDir = argv[++i];
    else if (arg === '--ext' && argv[i + 1]) opts.ext = argv[++i];
    else if (arg === '--bundle-root' && argv[i + 1]) opts.bundleRoot = resolve(argv[++i]);
    else if (arg === '--target' && argv[i + 1]) opts.target = argv[++i];
    else if (arg === '--target-dir' && argv[i + 1]) opts.cargoTargetDir = resolve(argv[++i]);
    else if (arg === '--binary' && argv[i + 1]) opts.binaryPath = resolve(argv[++i]);
    else if (arg === '--limit' && argv[i + 1]) opts.limitBytes = Number(argv[++i]);
    else if (arg === '--version' && argv[i + 1]) opts.expectedVersion = argv[++i];
  }
  return opts;
}

export function installerFilenameMatchesVersion(fileName, expectedVersion) {
  const ver = String(expectedVersion || '').trim();
  if (!ver) return false;
  const escaped = ver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[_\\s-])${escaped}(?:[_\\s.-]|$)`);
  return re.test(fileName);
}

export function resolveBundleRoot({
  bundleRoot = '',
  bundleDir = '',
  target = '',
  cargoTargetDir = '',
}) {
  if (bundleRoot) {
    return resolve(bundleRoot);
  }
  const targetRoot = cargoTargetDir ? resolve(cargoTargetDir) : resolveDefaultCargoTargetDir();
  if (target) {
    return resolve(targetRoot, target, 'release/bundle');
  }
  const defaultRoot = resolve(targetRoot, 'release/bundle');
  if (bundleDir && existsSync(join(defaultRoot, bundleDir))) {
    return defaultRoot;
  }
  if (bundleDir && existsSync(targetRoot)) {
    const crossMatches = [];
    for (const entry of readdirSync(targetRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || IGNORED_TARGET_SUBDIRS.has(entry.name)) continue;
      const candidateRoot = resolve(targetRoot, entry.name, 'release/bundle');
      if (existsSync(join(candidateRoot, bundleDir))) {
        crossMatches.push(candidateRoot);
      }
    }
    if (crossMatches.length === 1) {
      return crossMatches[0];
    }
    if (crossMatches.length > 1) {
      throw new Error(
        `Ambiguous cross-target bundle directories for "${bundleDir}": ${crossMatches.join(', ')}; pass --target or --bundle-root`,
      );
    }
  }
  return defaultRoot;
}

export function resolveNativeBinaryPath({
  platform,
  bundleDir,
  ext,
  target = '',
  bundleRoot = DEFAULT_BUNDLE_ROOT,
  binaryPath = '',
}) {
  if (binaryPath) {
    return resolve(binaryPath);
  }
  const suffix = isWindowsBundle({ platform, bundleDir, ext, target, bundleRoot }) ? '.exe' : '';
  const binaryName = `${readMainBinaryName()}${suffix}`;
  return join(dirname(resolve(bundleRoot)), binaryName);
}

function countMarkerOccurrences(buf, needle) {
  if (needle.length === 0) return 0;
  let count = 0;
  let offset = 0;
  while (offset <= buf.length - needle.length) {
    const idx = buf.indexOf(needle, offset);
    if (idx === -1) break;
    count += 1;
    offset = idx + needle.length;
  }
  return count;
}

export function scanNativeBinaryClean(binaryPath, markers = FORBIDDEN_NATIVE_BINARY_MARKERS) {
  if (!binaryPath || !existsSync(binaryPath)) {
    throw new Error(
      `R5-G02 FAIL: expected production native binary not found at ${binaryPath || '<empty>'}`,
    );
  }
  const stat = statSync(binaryPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(
      `R5-G02 FAIL: production native binary at ${binaryPath} is missing or empty (${stat.size} B)`,
    );
  }
  const rawBinary = readFileSync(binaryPath);
  const markerCounts = {};
  const leaked = [];
  for (const marker of markers) {
    const utf8Count = countMarkerOccurrences(rawBinary, Buffer.from(marker, 'utf8'));
    const utf16Count = countMarkerOccurrences(rawBinary, Buffer.from(marker, 'utf16le'));
    const total = utf8Count + utf16Count;
    markerCounts[marker] = total;
    if (total > 0) {
      leaked.push(`${marker} (${total}x)`);
    }
  }
  if (leaked.length > 0) {
    throw new Error(
      `R5-G02 FAIL: production native binary ${binaryPath} contains forbidden smoke backdoor residue: ${leaked.join(', ')}`,
    );
  }
  return {
    binaryPath,
    binaryBytes: rawBinary.byteLength,
    markerCounts,
  };
}

export function verifyDesktopBundle({
  platform,
  bundleDir,
  ext,
  bundleRoot = '',
  target = '',
  cargoTargetDir = '',
  binaryPath = '',
  limitBytes = DEFAULT_LIMIT_BYTES,
  expectedVersion = readRootPackageVersion(),
}) {
  if (!bundleDir || !ext) {
    throw new Error('verifyDesktopBundle requires --bundle-dir and --ext (or BUNDLE_DIR and BUNDLE_EXT)');
  }
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    throw new Error(`Invalid byte limit: ${limitBytes}`);
  }
  const resolvedBundleRoot = resolveBundleRoot({
    bundleRoot,
    bundleDir,
    target,
    cargoTargetDir,
  });
  const allFiles = walkFiles(resolvedBundleRoot);
  const forbidden = allFiles.filter(
    (file) => /\.AppImage$/i.test(file) || /universal/i.test(basename(file)),
  );
  if (forbidden.length > 0) {
    throw new Error(`Forbidden AppImage/Universal artifact detected: ${forbidden.join(', ')}`);
  }
  const targetDir = join(resolvedBundleRoot, bundleDir);
  const matches = walkFiles(targetDir).filter((file) => file.endsWith(ext));
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly 1 ${ext} installer under ${targetDir}, found ${matches.length}: ${matches.join(', ')}`,
    );
  }
  const file = matches[0];
  const fileName = basename(file);
  if (!installerFilenameMatchesVersion(fileName, expectedVersion)) {
    throw new Error(
      `Installer filename version mismatch: expected version ${expectedVersion} in ${fileName}`,
    );
  }
  const bytes = statSync(file).size;
  console.log(
    `[desktop-matrix/${platform}] ${fileName} (v${expectedVersion}): ${bytes} B (${(bytes / 1e6).toFixed(3)} MB <= ${(limitBytes / 1e6).toFixed(3)} MB)`,
  );
  if (bytes > limitBytes) {
    throw new Error(`R5-G02 FAIL: installer ${file} is ${bytes} B > ${limitBytes} B`);
  }
  const resolvedBinaryPath = resolveNativeBinaryPath({
    platform,
    bundleDir,
    ext,
    target,
    bundleRoot: resolvedBundleRoot,
    binaryPath,
  });
  const binaryCheck = scanNativeBinaryClean(resolvedBinaryPath);
  const countsSummary = Object.entries(binaryCheck.markerCounts)
    .map(([marker, count]) => `${marker}=${count}`)
    .join(', ');
  console.log(
    `[desktop-matrix/${platform}] native binary clean: ${basename(binaryCheck.binaryPath)} (${binaryCheck.binaryBytes} B, ${countsSummary})`,
  );
  return {
    file,
    bytes,
    limitBytes,
    expectedVersion,
    binaryPath: binaryCheck.binaryPath,
    binaryBytes: binaryCheck.binaryBytes,
    markerCounts: binaryCheck.markerCounts,
  };
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  try {
    verifyDesktopBundle(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
