import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_LIMIT_BYTES = 80_000_000;
const DEFAULT_BUNDLE_ROOT = resolve(REPO_ROOT, 'apps/desktop/src-tauri/target/release/bundle');

function readRootPackageVersion() {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  return String(pkg.version || '').trim();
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
    bundleRoot: process.env.BUNDLE_ROOT ? resolve(process.env.BUNDLE_ROOT) : DEFAULT_BUNDLE_ROOT,
    limitBytes: DEFAULT_LIMIT_BYTES,
    expectedVersion: process.env.BUNDLE_VERSION || readRootPackageVersion(),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) opts.platform = argv[++i];
    else if (arg === '--bundle-dir' && argv[i + 1]) opts.bundleDir = argv[++i];
    else if (arg === '--ext' && argv[i + 1]) opts.ext = argv[++i];
    else if (arg === '--bundle-root' && argv[i + 1]) opts.bundleRoot = resolve(argv[++i]);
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

export function verifyDesktopBundle({
  platform,
  bundleDir,
  ext,
  bundleRoot = DEFAULT_BUNDLE_ROOT,
  limitBytes = DEFAULT_LIMIT_BYTES,
  expectedVersion = readRootPackageVersion(),
}) {
  if (!bundleDir || !ext) {
    throw new Error('verifyDesktopBundle requires --bundle-dir and --ext (or BUNDLE_DIR and BUNDLE_EXT)');
  }
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    throw new Error(`Invalid byte limit: ${limitBytes}`);
  }
  const allFiles = walkFiles(bundleRoot);
  const forbidden = allFiles.filter(
    (file) => /\.AppImage$/i.test(file) || /universal/i.test(basename(file)),
  );
  if (forbidden.length > 0) {
    throw new Error(`Forbidden AppImage/Universal artifact detected: ${forbidden.join(', ')}`);
  }
  const targetDir = join(bundleRoot, bundleDir);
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
  return { file, bytes, limitBytes, expectedVersion };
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
