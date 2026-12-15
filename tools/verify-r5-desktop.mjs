#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { summarizeTimings, writeJsonReport } from './lib/gate-report.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DESKTOP_DIR = join(REPO_ROOT, 'apps/desktop');
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri');
const DIST_DIR = join(DESKTOP_DIR, 'dist');
const CARGO_TARGET_ROOT = process.env.CARGO_TARGET_DIR
  ? resolve(process.env.CARGO_TARGET_DIR)
  : join(TAURI_DIR, 'target');
const TAURI_DEB_BUNDLE_DIR = join(CARGO_TARGET_ROOT, 'release/bundle/deb');
const DEFAULT_REPORT_PATH = join(REPO_ROOT, 'target/.tmp-review/r5-desktop-verify-report.json');

const DEB_SIZE_LIMIT_BYTES = 80_000_000;
export const SHELL_READY_P95_LIMIT_MS = 450;
export const APP_READY_P95_LIMIT_MS = 2800;
const SOFTWARE_GPU_PATTERN = /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;
const FORBIDDEN_PRODUCTION_MARKERS = ['fs01_finish_smoke', 'FS01_TEST_ALLOW_DIRECT_IO'];
export const FORBIDDEN_DESKTOP_WEB_MARKERS = Object.freeze([
  'fs01_finish_smoke',
  '__FS01_DEV_SWEEP_ENDPOINT__',
  '/__fs01_dev_sweep',
  '__FS01_WORKSTATION__',
  'HttpDevNativeSweepRunner',
]);
const PRODUCTION_BUILD_STRIP_ENV_KEYS = Object.freeze([
  'VITE_FS01_HARNESS',
  'VITE_FS01_DESKTOP_SMOKE',
]);
const WEB_DIST_DIR = join(REPO_ROOT, 'apps/web/dist');
const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const WINDOWS_SMOKE_WEBVIEW2_BASE_ARGS = Object.freeze([
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--no-first-run',
]);
const WINDOWS_SMOKE_WEBVIEW2_SOFTWARE_GPU_ARGS = Object.freeze([
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--disable-gpu-sandbox',
]);

export function buildWindowsSmokeWebView2Args({ forceSoftwareGl = false } = {}) {
  return forceSoftwareGl === true
    ? [...WINDOWS_SMOKE_WEBVIEW2_SOFTWARE_GPU_ARGS, ...WINDOWS_SMOKE_WEBVIEW2_BASE_ARGS].join(' ')
    : WINDOWS_SMOKE_WEBVIEW2_BASE_ARGS.join(' ');
}

export function resolveWindowsSmokeSoftwareGl(args = {}, env = process.env) {
  if (args?.forceSoftwareGpu === true) return true;
  if (args?.hwGpu === true || args?.requireHwGpu === true) return false;
  return env?.CI === 'true'
    || env?.CI === '1'
    || env?.GITHUB_ACTIONS === 'true'
    || env?.GITHUB_ACTIONS === '1';
}

export function buildDesktopLaunchEnv({
  platform = process.platform,
  mode,
  reportPath,
  tempDir,
  useXvfb = true,
  forceSoftwareGl = useXvfb,
  extraEnv = {},
} = {}) {
  const baseEnv = {
    FS01_SMOKE_MODE: mode,
    FS01_SMOKE_REPORT_PATH: reportPath,
    FS01_SMOKE_TEMP_DIR: tempDir,
    HTTP_PROXY: 'http://127.0.0.1:9',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    ALL_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: 'localhost,127.0.0.1,tauri.localhost,ipc.localhost,.localhost',
  };

  let webview2UserDataDir = null;
  if (platform === 'win32') {
    webview2UserDataDir = join(tempDir, 'webview2-user-data');
    baseEnv.WEBVIEW2_USER_DATA_FOLDER = webview2UserDataDir;
    baseEnv.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = buildWindowsSmokeWebView2Args({ forceSoftwareGl });
  }

  Object.assign(baseEnv, extraEnv);

  const stripEnvKeys = [];
  if (useXvfb || forceSoftwareGl) {
    if (useXvfb) {
      baseEnv.FS01_HEADLESS_XVFB = '1';
      baseEnv.GDK_BACKEND = 'x11';
    }
    if (platform !== 'win32') {
      baseEnv.WEBKIT_DISABLE_DMABUF_RENDERER = '1';
      baseEnv.LIBGL_ALWAYS_SOFTWARE = '1';
    }
  } else {
    stripEnvKeys.push('FS01_HEADLESS_XVFB', 'LIBGL_ALWAYS_SOFTWARE', 'WEBKIT_DISABLE_DMABUF_RENDERER');
  }

  return { baseEnv, stripEnvKeys, webview2UserDataDir };
}

export function formatTauriFrontendDist(
  distDir,
  platform = process.platform,
  tauriDir = TAURI_DIR,
) {
  if (platform === 'win32') {
    const absDist = win32.resolve(distDir);
    const absTauriDir = win32.resolve(tauriDir);
    const rel = win32.relative(absTauriDir, absDist);
    if (rel && !win32.isAbsolute(rel) && !/^[a-zA-Z]:/.test(rel)) {
      return rel.replace(/\\/g, '/');
    }
    return absDist.startsWith('\\\\?\\') ? absDist : `\\\\?\\${absDist}`;
  }
  return resolve(distDir).split(sep).join('/');
}

function formatNonLinuxPlatformNotice(platform) {
  const nativeSection = platform === 'win32'
    ? [
        'Recommended Windows native verification commands:',
        '  1. cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked',
        '  2. cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets --locked -- -D warnings',
        '  3. pnpm -r build && cd apps/desktop && cargo tauri build  # produces single-arch NSIS .exe (<= 80 MB)',
      ]
    : [
        'Recommended native verification commands on non-Linux hosts:',
        '  1. cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked',
        '  2. pnpm -r build && cd apps/desktop && cargo tauri build',
      ];
  return [
    `[verify-r5-desktop] Platform applicability notice (ENG-05):`,
    `  \`npm run ci:r5:desktop\` (\`tools/verify-r5-desktop.mjs\`) is the Linux real-host desktop gate`,
    `  (requires Linux \`xvfb-run\`, \`dpkg-deb\`, and a single-arch \`.deb\` bundle); detected platform "${platform}".`,
    `  On Windows, automated CI verifies Rust/Tauri unit tests and native installer packaging`,
    `  (NSIS \`.exe\` <= 80 MB) separately rather than running Linux xvfb-run E2E.`,
    ...nativeSection,
  ].join('\n');
}

function assertLinuxHost() {
  if (process.platform !== 'linux') {
    console.error(formatNonLinuxPlatformNotice(process.platform));
    process.exit(1);
  }
}

function assertCommandAvailable(cmd, hint) {
  const probe = spawnSync('which', [cmd], { env: buildEnv(), encoding: 'utf8' });
  if (probe.status !== 0) {
    throw new Error(`Required Linux tool "${cmd}" not found in PATH. ${hint}`);
  }
}

export function parseArgs(argv, env = process.env) {
  const envHwGpu = env.FS_USE_HW_GPU === '1' || env.FS_USE_HW_GPU === 'true';
  const envRequireOfficialDeb = env.FS_REQUIRE_OFFICIAL_DEB === '1' || env.FS_REQUIRE_OFFICIAL_DEB === 'true';
  const args = {
    runs: 10,
    skipWebBuild: false,
    skipRustTests: false,
    debPath: null,
    requireOfficialDeb: envRequireOfficialDeb,
    hwGpu: envHwGpu,
    requireHwGpu: false,
    forceSoftwareGpu: false,
    windowsSmoke: false,
    reportPath: DEFAULT_REPORT_PATH,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runs' && argv[i + 1]) {
      args.runs = Math.max(1, Number.parseInt(argv[++i], 10) || 10);
    } else if (a === '--skip-web-build') {
      args.skipWebBuild = true;
    } else if (a === '--skip-rust-tests') {
      args.skipRustTests = true;
    } else if (a === '--deb' && argv[i + 1]) {
      args.debPath = resolve(argv[++i]);
    } else if (a === '--require-official-deb') {
      args.requireOfficialDeb = true;
    } else if (a === '--hw-gpu') {
      args.hwGpu = true;
      args.forceSoftwareGpu = false;
    } else if (a === '--require-hw-gpu') {
      args.hwGpu = true;
      args.requireHwGpu = true;
      args.forceSoftwareGpu = false;
    } else if (a === '--software-gpu') {
      args.hwGpu = false;
      args.requireHwGpu = false;
      args.forceSoftwareGpu = true;
    } else if (a === '--windows-smoke') {
      args.windowsSmoke = true;
    } else if (a === '--report' && argv[i + 1]) {
      args.reportPath = resolve(argv[++i]);
    }
  }
  return args;
}

export function resolveLinuxDebSelection({
  debPath = null,
  officialDebPath = null,
  officialDebMtimeMs = null,
  binaryMtimeMs = 0,
  requireOfficialDeb = false,
  fallbackDistDir = DIST_DIR,
  officialBundleDir = TAURI_DEB_BUNDLE_DIR,
}) {
  if (debPath) {
    const resolvedDeb = resolve(debPath);
    const resolvedFallbackDir = resolve(fallbackDistDir);
    if (
      requireOfficialDeb
      && (resolvedDeb === resolvedFallbackDir || resolvedDeb.startsWith(`${resolvedFallbackDir}${sep}`))
    ) {
      throw new Error(
        `R5-G02 FAIL: --require-official-deb rejected fallback .deb under ${resolvedFallbackDir} (${resolvedDeb})`,
      );
    }
    return { mode: 'cli-deb', debPath: resolvedDeb, source: 'cli-deb' };
  }
  if (officialDebPath && typeof officialDebMtimeMs === 'number' && officialDebMtimeMs + 2_000 >= binaryMtimeMs) {
    return { mode: 'tauri-bundle-deb', debPath: resolve(officialDebPath), source: 'tauri-bundle-deb' };
  }
  if (requireOfficialDeb) {
    const reason = officialDebPath
      ? `official Tauri .deb is stale compared to release binary (${officialDebPath})`
      : `no official Tauri .deb found under ${officialBundleDir}`;
    throw new Error(
      `R5-G02 FAIL: --require-official-deb refused fallback-dpkg-deb packaging (${reason})`,
    );
  }
  return { mode: 'fallback-dpkg-deb', debPath: null, source: 'fallback-dpkg-deb' };
}

export function shouldReuseExistingReleaseBinary({ debPath = null, binaryExists = false } = {}) {
  return Boolean(typeof debPath === 'string' && debPath.trim().length > 0 && binaryExists);
}

function buildEnv(extra = {}, stripKeys = []) {
  const home = process.env.HOME || process.env.USERPROFILE || homedir() || '';
  const prepend = [
    join(home, '.cargo/bin'),
    join(home, '.local/share/pnpm/bin'),
    join(home, '.local/share/pnpm'),
    join(home, '.local/bin'),
  ].filter(Boolean);
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const existingPath = process.env[pathKey] || '';
  const mergedPath = [...prepend, existingPath].filter(Boolean).join(delimiter);
  const env = {
    ...process.env,
    [pathKey]: mergedPath,
    PATH: mergedPath,
    ...extra,
  };
  const stripSet = new Set(stripKeys);
  const stripUpper = new Set(stripKeys.map((k) => k.toUpperCase()));
  for (const existingKey of Object.keys(env)) {
    if (
      stripSet.has(existingKey)
      || (process.platform === 'win32' && stripUpper.has(existingKey.toUpperCase()))
    ) {
      delete env[existingKey];
    }
  }
  return env;
}

function runSyncChecked(cmd, args, opts = {}) {
  const useShell = process.platform === 'win32' && (cmd === 'pnpm' || cmd === 'npm');
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || REPO_ROOT,
    env: buildEnv(opts.env, opts.stripEnvKeys),
    encoding: 'utf8',
    shell: useShell,
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const tail = opts.capture ? `\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}` : '';
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}${tail}`);
  }
  return res;
}

function toRepoDisplayPath(absPath) {
  const rel = relative(REPO_ROOT, absPath);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel.split(sep).join('/');
  }
  return absPath;
}

export function assertProductionWebDistClean(distDir) {
  const indexHtmlPath = join(distDir, 'index.html');
  if (existsSync(indexHtmlPath)) {
    const html = readFileSync(indexHtmlPath, 'utf8');
    for (const marker of FORBIDDEN_DESKTOP_WEB_MARKERS) {
      if (html.includes(marker)) {
        throw new Error(
          `R5-G02 FAIL: desktop production index.html contains forbidden dev/smoke marker "${marker}"`,
        );
      }
    }
  }
  const assetsDir = join(distDir, 'assets');
  if (!existsSync(assetsDir)) {
    throw new Error(`R5-G02 FAIL: desktop production assets directory not found at ${assetsDir}`);
  }
  const entries = readdirSync(assetsDir, { withFileTypes: true });
  let checkedJsFiles = 0;
  for (const entry of entries) {
    if (!entry.isFile() || (!entry.name.endsWith('.js') && !entry.name.endsWith('.mjs'))) {
      continue;
    }
    checkedJsFiles += 1;
    const content = readFileSync(join(assetsDir, entry.name), 'utf8');
    for (const marker of FORBIDDEN_DESKTOP_WEB_MARKERS) {
      if (content.includes(marker)) {
        throw new Error(
          `R5-G02 FAIL: desktop production web bundle ${entry.name} still references "${marker}"`,
        );
      }
    }
  }
  if (checkedJsFiles === 0) {
    throw new Error(`R5-G02 FAIL: no JavaScript assets found under ${assetsDir}`);
  }
  return { checkedJsFiles };
}

function assertStaticConfig() {
  const cargoToml = readFileSync(join(TAURI_DIR, 'Cargo.toml'), 'utf8');
  if (!/strip\s*=\s*"symbols"/.test(cargoToml)) {
    throw new Error('apps/desktop/src-tauri/Cargo.toml must set strip = "symbols" in [profile.release]');
  }
  if (!/^\s*desktop-smoke\s*=\s*\[\s*\]/m.test(cargoToml)) {
    throw new Error('apps/desktop/src-tauri/Cargo.toml must define optional `desktop-smoke = []` feature');
  }
  const defaultFeatureMatch = /^\s*default\s*=\s*\[([^\]]*)\]/m.exec(cargoToml);
  if (defaultFeatureMatch && defaultFeatureMatch[1].includes('desktop-smoke')) {
    throw new Error('apps/desktop/src-tauri/Cargo.toml must NOT enable `desktop-smoke` in default features');
  }
  const tauriConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'));
  const targets = tauriConf?.bundle?.targets;
  if (!Array.isArray(targets)) {
    throw new Error('tauri.conf.json bundle.targets must be an array');
  }
  const lower = targets.map((t) => String(t).toLowerCase());
  if (lower.includes('appimage') || lower.includes('universal') || lower.includes('dmg')) {
    throw new Error(`tauri.conf.json bundle.targets must exclude appimage/universal/dmg, got ${JSON.stringify(targets)}`);
  }
  for (const required of ['deb', 'nsis']) {
    if (!lower.includes(required)) {
      throw new Error(`tauri.conf.json bundle.targets missing required desktop target "${required}"`);
    }
  }
  const csp = String(tauriConf?.app?.security?.csp || '');
  if (/https?:\/\/(?!ipc\.localhost|tauri\.localhost)/i.test(csp)) {
    throw new Error(`tauri.conf.json CSP must remain strictly offline (no remote hosts): ${csp}`);
  }
  if (!csp.includes("'wasm-unsafe-eval'") || !csp.includes("'unsafe-eval'")) {
    throw new Error(
      `tauri.conf.json CSP must include 'wasm-unsafe-eval' and 'unsafe-eval' (required by Three.js basis_transcoder.js Embind in WebView2 blob workers): ${csp}`,
    );
  }
  const disableAssetCspMod = tauriConf?.app?.security?.dangerousDisableAssetCspModification;
  if (!Array.isArray(disableAssetCspMod) || !disableAssetCspMod.includes('style-src')) {
    throw new Error(
      `tauri.conf.json app.security.dangerousDisableAssetCspModification must include "style-src", got ${JSON.stringify(disableAssetCspMod)}`,
    );
  }
  return {
    productName: tauriConf.productName,
    version: tauriConf.version,
    identifier: tauriConf.identifier,
    targets,
    stripSymbols: true,
  };
}

function detectDebianArch() {
  const out = runSyncChecked('dpkg', ['--print-architecture'], { capture: true }).stdout.trim();
  return out || (process.arch === 'arm64' ? 'arm64' : 'amd64');
}

function findOfficialTauriDeb() {
  if (!existsSync(TAURI_DEB_BUNDLE_DIR)) return null;
  const candidates = readdirSync(TAURI_DEB_BUNDLE_DIR)
    .filter((name) => name.endsWith('.deb'))
    .map((name) => {
      const absPath = join(TAURI_DEB_BUNDLE_DIR, name);
      return { absPath, mtimeMs: statSync(absPath).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.absPath ?? null;
}

function findPackagedBinaryInDir(rootDir) {
  const usrBin = join(rootDir, 'usr/bin');
  if (!existsSync(usrBin)) return null;
  const preferred = join(usrBin, 'fs01-desktop');
  if (existsSync(preferred)) return preferred;
  const entries = readdirSync(usrBin, { withFileTypes: true }).filter((e) => e.isFile());
  return entries[0] ? join(usrBin, entries[0].name) : null;
}

function inspectLinuxDeb(debPath, fallbackBinaryPath, source) {
  if (!existsSync(debPath)) {
    throw new Error(`Expected .deb artifact not found at ${debPath}`);
  }
  const debBytes = statSync(debPath).size;
  if (debBytes > DEB_SIZE_LIMIT_BYTES) {
    throw new Error(
      `R5-G02 FAIL: .deb size ${debBytes} B (${(debBytes / 1e6).toFixed(2)} MB) exceeds ${DEB_SIZE_LIMIT_BYTES.toLocaleString('en-US')} B limit (${debPath})`,
    );
  }

  const infoText = runSyncChecked('dpkg-deb', ['-I', debPath], { capture: true }).stdout;
  const archMatch = /^\s*Architecture:\s*(\S+)/m.exec(infoText);
  const arch = archMatch ? archMatch[1] : detectDebianArch();

  let binaryBytes = existsSync(fallbackBinaryPath) ? statSync(fallbackBinaryPath).size : 0;
  let strippedVerified = false;
  let smokeBackdoorStripped = false;

  const extractDir = mkdtempSync(join(tmpdir(), 'fs01-deb-inspect-'));
  try {
    runSyncChecked('dpkg-deb', ['-x', debPath, extractDir], { capture: true });
    const packagedBin = findPackagedBinaryInDir(extractDir) || fallbackBinaryPath;
    if (!packagedBin || !existsSync(packagedBin)) {
      throw new Error(`R5-G02 FAIL: packaged binary not found inside ${debPath}`);
    }
    binaryBytes = statSync(packagedBin).size;
    const fileProbe = spawnSync('file', [packagedBin], { env: buildEnv(), encoding: 'utf8' });
    if (fileProbe.error || fileProbe.status !== 0) {
      throw new Error(
        `R5-G02 FAIL: failed to inspect ${packagedBin} with "file": ${fileProbe.error?.message || fileProbe.stderr || `exit ${fileProbe.status}`}`,
      );
    }
    strippedVerified = /\bstripped\b/.test(fileProbe.stdout) && !/not stripped/.test(fileProbe.stdout);
    if (!strippedVerified) {
      throw new Error(
        `R5-G02 FAIL: binary inside ${debPath} is not stripped (expected strip = "symbols"): ${fileProbe.stdout.trim()}`,
      );
    }
    const rawBinary = readFileSync(packagedBin);
    const leakedMarkers = FORBIDDEN_PRODUCTION_MARKERS.filter((marker) =>
      rawBinary.includes(Buffer.from(marker, 'utf8')),
    );
    if (leakedMarkers.length > 0) {
      throw new Error(
        `R5-G02 FAIL: production binary inside ${debPath} contains forbidden smoke backdoor residue: ${leakedMarkers.join(', ')}`,
      );
    }
    smokeBackdoorStripped = true;
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }

  return {
    debPath: toRepoDisplayPath(debPath),
    source,
    arch,
    binaryBytes,
    debBytes,
    debMegabytes: Number((debBytes / 1_000_000).toFixed(3)),
    limitBytes: DEB_SIZE_LIMIT_BYTES,
    strippedVerified,
    smokeBackdoorStripped,
    dpkgInfoSnippet: infoText.split('\n').slice(0, 12).join('\n'),
  };
}

function packageFallbackLinuxDeb(binaryPath, version) {
  mkdirSync(DIST_DIR, { recursive: true });
  const arch = detectDebianArch();
  const debName = `fs01-desktop_${version}_${arch}.deb`;
  const debPath = join(DIST_DIR, debName);

  const stage = mkdtempSync(join(tmpdir(), 'fs01-deb-'));
  try {
    const debianDir = join(stage, 'DEBIAN');
    const binDir = join(stage, 'usr/bin');
    const appsDir = join(stage, 'usr/share/applications');
    const icon32 = join(stage, 'usr/share/icons/hicolor/32x32/apps');
    const icon128 = join(stage, 'usr/share/icons/hicolor/128x128/apps');
    const icon256 = join(stage, 'usr/share/icons/hicolor/256x256/apps');
    for (const d of [debianDir, binDir, appsDir, icon32, icon128, icon256]) {
      mkdirSync(d, { recursive: true });
    }

    const binBuf = readFileSync(binaryPath);
    writeFileSync(join(binDir, 'fs01-desktop'), binBuf, { mode: 0o755 });
    writeFileSync(join(icon32, 'fs01-desktop.png'), readFileSync(join(TAURI_DIR, 'icons/32x32.png')));
    writeFileSync(join(icon128, 'fs01-desktop.png'), readFileSync(join(TAURI_DIR, 'icons/128x128.png')));
    writeFileSync(join(icon256, 'fs01-desktop.png'), readFileSync(join(TAURI_DIR, 'icons/128x128@2x.png')));

    const desktopEntry = [
      '[Desktop Entry]',
      'Name=FS-01 Formula Simulator',
      'Comment=Formula Simulator FS-01 5-layer F1 vehicle dynamics rig',
      'Exec=fs01-desktop',
      'Icon=fs01-desktop',
      'Terminal=false',
      'Type=Application',
      'Categories=Development;Science;Simulation;',
      '',
    ].join('\n');
    writeFileSync(join(appsDir, 'fs01-desktop.desktop'), desktopEntry);

    const installedSizeKb = Math.ceil(binBuf.byteLength / 1024);
    const control = [
      'Package: fs01-desktop',
      `Version: ${version}`,
      `Architecture: ${arch}`,
      'Maintainer: FS-01 Engineering <dev@fs01.local>',
      `Installed-Size: ${installedSizeKb}`,
      'Depends: libwebkit2gtk-4.1-0, libgtk-3-0',
      'Section: devel',
      'Priority: optional',
      'Description: Formula Simulator FS-01 desktop workbench',
      ' Hybrid Tauri v2 desktop workbench with WASM real-time physics,',
      ' native multi-core Rayon parameter sweeps, binary preset comparison,',
      ' and Parquet export.',
      '',
    ].join('\n');
    writeFileSync(join(debianDir, 'control'), control);

    runSyncChecked('dpkg-deb', ['-Zxz', '-z9', '--root-owner-group', '--build', stage, debPath], {
      capture: true,
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  return inspectLinuxDeb(debPath, binaryPath, 'fallback-dpkg-deb');
}

export function detectSoftwareGpuRun(report, launchOpts = {}) {
  const hm = report?.hostMilestones || {};
  const milestones = report?.milestones || {};
  const gpuProbe = report?.gpuProbe || {};
  const rendererParts = [gpuProbe.renderer, gpuProbe.vendor, hm.gpuAdapterInfo, milestones.gpuAdapterInfo]
    .filter((v) => typeof v === 'string' && v.trim().length > 0);
  const combinedRenderer = rendererParts.join(' / ');

  const reasons = [];
  if (launchOpts.useXvfb) reasons.push('xvfb-run');
  if (launchOpts.forceSoftwareGl) reasons.push('forceSoftwareGl');
  if (hm.deferredNoHwGpu === true) reasons.push('hostMilestones.deferredNoHwGpu');
  if (milestones.deferredNoHwGpu === true) reasons.push('milestones.deferredNoHwGpu');
  if (gpuProbe.softwareGpu === true) reasons.push('gpuProbe.softwareGpu');
  if (combinedRenderer && SOFTWARE_GPU_PATTERN.test(combinedRenderer)) {
    reasons.push(`renderer:${combinedRenderer}`);
  }

  return {
    softwareGpu: reasons.length > 0,
    reasons,
    renderer: gpuProbe.renderer || hm.gpuAdapterInfo || milestones.gpuAdapterInfo || null,
  };
}

function assertCleanDesktopRunReport(report, label) {
  const swRegs = report?.serviceWorkerRegistrations ?? report?.offlineChecks?.serviceWorkerRegistrations;
  if (swRegs !== 0) {
    throw new Error(`${label} violated SW-free desktop gate: serviceWorkerRegistrations=${JSON.stringify(swRegs)}`);
  }
  if (!Array.isArray(report?.consoleErrors) || report.consoleErrors.length !== 0) {
    throw new Error(`${label} recorded consoleErrors: ${JSON.stringify(report?.consoleErrors)}`);
  }
  if (!Array.isArray(report?.pageErrors) || report.pageErrors.length !== 0) {
    throw new Error(`${label} recorded pageErrors: ${JSON.stringify(report?.pageErrors)}`);
  }
}

export function validateDesktopHostMilestones(hm, label) {
  if (!hm || typeof hm !== 'object') {
    throw new Error(`${label} missing hostMilestones object: ${JSON.stringify(hm)}`);
  }
  const requiredFields = [
    'spawnToShellReadyMs',
    'spawnToGpuContextReadyMs',
    'spawnToFirstFrameFenceMs',
    'spawnToAppReadyMs',
    'webShellReadyMs',
    'webFirstFrameFenceMs',
    'webAppReadyMs',
  ];
  for (const field of requiredFields) {
    const val = hm[field];
    if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
      throw new Error(`${label} missing or invalid hostMilestones.${field}: ${JSON.stringify(hm)}`);
    }
  }
  if (hm.bootFailed === true) {
    throw new Error(`${label} reported hostMilestones.bootFailed=true: ${JSON.stringify(hm)}`);
  }
  if (hm.spawnToFirstFrameFenceMs < hm.spawnToShellReadyMs) {
    throw new Error(
      `${label} violated host causal milestone order: spawnToFirstFrameFenceMs (${hm.spawnToFirstFrameFenceMs}) < spawnToShellReadyMs (${hm.spawnToShellReadyMs})`,
    );
  }
  if (hm.spawnToFirstFrameFenceMs < hm.spawnToGpuContextReadyMs) {
    throw new Error(
      `${label} violated host causal milestone order: spawnToFirstFrameFenceMs (${hm.spawnToFirstFrameFenceMs}) < spawnToGpuContextReadyMs (${hm.spawnToGpuContextReadyMs})`,
    );
  }
  if (hm.spawnToAppReadyMs < hm.spawnToFirstFrameFenceMs) {
    throw new Error(
      `${label} violated host causal milestone order: spawnToAppReadyMs (${hm.spawnToAppReadyMs}) < spawnToFirstFrameFenceMs (${hm.spawnToFirstFrameFenceMs})`,
    );
  }
  if (hm.webFirstFrameFenceMs < hm.webShellReadyMs) {
    throw new Error(
      `${label} violated web causal milestone order: webFirstFrameFenceMs (${hm.webFirstFrameFenceMs}) < webShellReadyMs (${hm.webShellReadyMs})`,
    );
  }
  if (hm.webAppReadyMs < hm.webFirstFrameFenceMs) {
    throw new Error(
      `${label} violated web causal milestone order: webAppReadyMs (${hm.webAppReadyMs}) < webFirstFrameFenceMs (${hm.webFirstFrameFenceMs})`,
    );
  }
  const hasRevealField = Object.prototype.hasOwnProperty.call(hm, 'spawnToWindowRevealedMs')
    || Object.prototype.hasOwnProperty.call(hm, 'spawn_to_window_revealed_ms');
  const rawRevealMs = hm.spawnToWindowRevealedMs !== undefined
    ? hm.spawnToWindowRevealedMs
    : hm.spawn_to_window_revealed_ms;
  let validatedRevealMs = null;
  if (hasRevealField && rawRevealMs !== undefined && rawRevealMs !== null) {
    if (typeof rawRevealMs !== 'number' || !Number.isFinite(rawRevealMs) || rawRevealMs <= 0) {
      throw new Error(`${label} invalid hostMilestones.spawnToWindowRevealedMs: ${JSON.stringify(hm)}`);
    }
    if (rawRevealMs < hm.spawnToShellReadyMs) {
      throw new Error(
        `${label} violated host window reveal order: spawnToWindowRevealedMs (${rawRevealMs}) < spawnToShellReadyMs (${hm.spawnToShellReadyMs})`,
      );
    }
    if (hm.deferredNoHwGpu !== true && rawRevealMs < hm.spawnToFirstFrameFenceMs) {
      throw new Error(
        `${label} violated host window reveal order: spawnToWindowRevealedMs (${rawRevealMs}) < spawnToFirstFrameFenceMs (${hm.spawnToFirstFrameFenceMs})`,
      );
    }
    validatedRevealMs = Number(rawRevealMs.toFixed(2));
  }
  return {
    spawnToShellReadyMs: Number(hm.spawnToShellReadyMs.toFixed(2)),
    spawnToGpuContextReadyMs: Number(hm.spawnToGpuContextReadyMs.toFixed(2)),
    spawnToFirstFrameFenceMs: Number(hm.spawnToFirstFrameFenceMs.toFixed(2)),
    spawnToAppReadyMs: Number(hm.spawnToAppReadyMs.toFixed(2)),
    spawnToWindowRevealedMs: validatedRevealMs,
    webShellReadyMs: Number(hm.webShellReadyMs.toFixed(2)),
    webFirstFrameFenceMs: Number(hm.webFirstFrameFenceMs.toFixed(2)),
    webAppReadyMs: Number(hm.webAppReadyMs.toFixed(2)),
    bootFailed: Boolean(hm.bootFailed),
  };
}

function spawnDesktopRun(binaryPath, mode, opts = {}) {
  const {
    useXvfb = true,
    forceSoftwareGl = useXvfb,
    extraEnv = {},
    timeoutMs = 60_000,
  } = opts;

  return new Promise((resolvePromise, rejectPromise) => {
    const tempDir = mkdtempSync(join(tmpdir(), `fs01-smoke-${mode}-`));
    const reportPath = join(tempDir, 'report.json');
    const t0 = performance.now();

    const { baseEnv, stripEnvKeys, webview2UserDataDir } = buildDesktopLaunchEnv({
      platform: process.platform,
      mode,
      reportPath,
      tempDir,
      useXvfb,
      forceSoftwareGl,
      extraEnv,
    });
    if (webview2UserDataDir) {
      mkdirSync(webview2UserDataDir, { recursive: true });
    }

    const env = buildEnv(baseEnv, stripEnvKeys);
    const cmd = useXvfb ? 'xvfb-run' : binaryPath;
    const cmdArgs = useXvfb ? ['-a', '-s', '-screen 0 1440x900x24', binaryPath] : [];

    const child = spawn(cmd, cmdArgs, {
      cwd: REPO_ROOT,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    const cleanupTempDir = () => {
      try {
        rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
      }
    };

    const killProcessGroup = (signal = 'SIGKILL') => {
      if (process.platform === 'win32') {
        if (child.pid) {
          try {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
            return;
          } catch {
          }
        }
      } else if (child.pid) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
        }
      }
      try {
        child.kill(signal);
      } catch {
      }
    };

    const onSigInt = () => {
      killProcessGroup('SIGKILL');
      cleanupTempDir();
      process.exit(130);
    };
    const onSigTerm = () => {
      killProcessGroup('SIGKILL');
      cleanupTempDir();
      process.exit(143);
    };
    const removeSignalHandlers = () => {
      process.removeListener('SIGINT', onSigInt);
      process.removeListener('SIGTERM', onSigTerm);
    };
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);

    const collectTimeoutDiagnostics = () => {
      const lines = [];
      try {
        lines.push(`tempDirEntries=${JSON.stringify(readdirSync(tempDir))}`);
      } catch {
      }
      if (existsSync(reportPath)) {
        try {
          const raw = readFileSync(reportPath, 'utf8');
          lines.push(`partialReportBytes=${raw.length}`);
          lines.push(`partialReportSnippet=${raw.slice(0, 2000)}`);
        } catch (err) {
          lines.push(`partialReportReadError=${String(err)}`);
        }
      } else {
        lines.push('partialReport=missing');
      }
      return lines.join('\n');
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeSignalHandlers();
      killProcessGroup('SIGKILL');
      const diagnostics = collectTimeoutDiagnostics();
      cleanupTempDir();
      rejectPromise(
        new Error(
          `Timed out (${timeoutMs} ms) waiting for fs01-desktop (${mode}).\nDIAGNOSTICS:\n${diagnostics}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
        ),
      );
    }, timeoutMs);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeSignalHandlers();
      killProcessGroup('SIGKILL');
      cleanupTempDir();
      rejectPromise(err);
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      removeSignalHandlers();
      killProcessGroup('SIGKILL');
      if (settled) {
        cleanupTempDir();
        return;
      }
      settled = true;
      const wallTotalMs = performance.now() - t0;
      let report = null;
      if (existsSync(reportPath)) {
        try {
          report = JSON.parse(readFileSync(reportPath, 'utf8'));
        } catch {
          report = null;
        }
      }
      let parquetDiskCheck = null;
      if (mode === 'e2e') {
        const pqPath = join(tempDir, 'smoke-sweep.parquet');
        if (existsSync(pqPath)) {
          const buf = readFileSync(pqPath);
          const hasMinLength = buf.length >= 8;
          const headMagic = hasMinLength ? buf.subarray(0, 4).toString('ascii') : '';
          const tailMagic = hasMinLength ? buf.subarray(buf.length - 4).toString('ascii') : '';
          parquetDiskCheck = {
            exists: true,
            bytes: buf.byteLength,
            headMagic,
            tailMagic,
            validParquetMagic: hasMinLength && headMagic === 'PAR1' && tailMagic === 'PAR1',
          };
        } else {
          parquetDiskCheck = { exists: false, validParquetMagic: false };
        }
      }
      cleanupTempDir();
      resolvePromise({
        exitCode: code,
        signal,
        wallTotalMs,
        report,
        parquetDiskCheck,
        stdout,
        stderr,
      });
    });
  });
}

function buildSmokeVerificationBinary(smokeRoot, releaseBinaryPath) {
  const smokeWebDist = join(smokeRoot, 'web-dist');
  const prodBackupPath = join(smokeRoot, `fs01-desktop-prod.bak${EXE_SUFFIX}`);
  const smokeBinaryPath = join(smokeRoot, `fs01-desktop-smoke${EXE_SUFFIX}`);
  const defaultPermsPath = join(TAURI_DIR, 'permissions/autogenerated/default.toml');
  const smokePermPath = join(TAURI_DIR, 'permissions/autogenerated/fs01_finish_smoke.toml');
  const savedDefaultPerms = existsSync(defaultPermsPath) ? readFileSync(defaultPermsPath, 'utf8') : null;

  console.log('[verify-r5-desktop] Building isolated smoke frontend (`VITE_FS01_DESKTOP_SMOKE=1`)...');
  runSyncChecked(
    'pnpm',
    ['--dir', 'apps/web', 'exec', 'vite', 'build', '--mode', 'desktop', '--outDir', smokeWebDist, '--emptyOutDir'],
    {
      env: { VITE_FS01_DESKTOP_SMOKE: '1', VITE_FS01_TAURI_BUILD: '1' },
    },
  );
  if (!existsSync(join(smokeWebDist, 'index.html'))) {
    throw new Error(`Expected smoke frontend build at ${smokeWebDist}`);
  }

  const hadProdBinary = existsSync(releaseBinaryPath);
  if (hadProdBinary) {
    copyFileSync(releaseBinaryPath, prodBackupPath);
  }
  try {
    const tauriFrontendDist = formatTauriFrontendDist(smokeWebDist);
    console.log(
      `[verify-r5-desktop] Building smoke verification binary (\`--features desktop-smoke\`, frontendDist=${tauriFrontendDist})...`,
    );
    runSyncChecked(
      'cargo',
      [
        'build',
        '--manifest-path',
        join(TAURI_DIR, 'Cargo.toml'),
        '--release',
        '--features',
        'desktop-smoke',
        '--locked',
      ],
      {
        env: {
          TAURI_CONFIG: JSON.stringify({
            build: {
              frontendDist: tauriFrontendDist,
            },
          }),
        },
      },
    );
    if (!existsSync(releaseBinaryPath)) {
      throw new Error(`Expected smoke verification binary at ${releaseBinaryPath}`);
    }
    copyFileSync(releaseBinaryPath, smokeBinaryPath);
    if (process.platform !== 'win32') {
      chmodSync(smokeBinaryPath, 0o755);
    }
  } finally {
    if (hadProdBinary && existsSync(prodBackupPath)) {
      copyFileSync(prodBackupPath, releaseBinaryPath);
      if (process.platform !== 'win32') {
        chmodSync(releaseBinaryPath, 0o755);
      }
    }
    if (savedDefaultPerms !== null) {
      writeFileSync(defaultPermsPath, savedDefaultPerms);
    }
    rmSync(smokePermPath, { force: true });
  }

  return smokeBinaryPath;
}

async function runWindowsSmokeGate(args) {
  if (process.platform !== 'win32') {
    throw new Error(`--windows-smoke requires a Windows (win32) host, detected "${process.platform}"`);
  }
  console.log('[verify-r5-desktop] Checking static Tauri & Cargo configuration...');
  const staticConfig = assertStaticConfig();

  if (!args.skipWebBuild) {
    console.log('[verify-r5-desktop] Building production frontend dist (`pnpm --dir apps/web run build:desktop`)...');
    runSyncChecked('pnpm', ['--dir', 'apps/web', 'run', 'build:desktop'], {
      env: { VITE_FS01_TAURI_BUILD: '1' },
      stripEnvKeys: PRODUCTION_BUILD_STRIP_ENV_KEYS,
    });
  }
  assertProductionWebDistClean(WEB_DIST_DIR);

  const binaryPath = join(CARGO_TARGET_ROOT, `release/fs01-desktop${EXE_SUFFIX}`);
  if (!existsSync(binaryPath)) {
    console.log('[verify-r5-desktop] Building production Windows release binary (`--release --locked`)...');
    runSyncChecked('cargo', [
      'build',
      '--manifest-path',
      join(TAURI_DIR, 'Cargo.toml'),
      '--release',
      '--locked',
    ], {
      stripEnvKeys: PRODUCTION_BUILD_STRIP_ENV_KEYS,
    });
  }
  if (!existsSync(binaryPath)) {
    throw new Error(`Expected Windows release binary not found at ${binaryPath}`);
  }
  const rawBinary = readFileSync(binaryPath);
  const leakedMarkers = FORBIDDEN_PRODUCTION_MARKERS.filter((marker) =>
    rawBinary.includes(Buffer.from(marker, 'utf8')),
  );
  if (leakedMarkers.length > 0) {
    throw new Error(
      `R5-G02 FAIL: Windows production binary ${binaryPath} contains forbidden smoke backdoor residue: ${leakedMarkers.join(', ')}`,
    );
  }

  mkdirSync(CARGO_TARGET_ROOT, { recursive: true });
  const smokeRoot = mkdtempSync(join(CARGO_TARGET_ROOT, 'fs01-win-smoke-'));
  const forceSoftwareGl = resolveWindowsSmokeSoftwareGl(args);
  let e2eRun;
  let gpuDetection;
  try {
    const smokeBinaryPath = buildSmokeVerificationBinary(smokeRoot, binaryPath);
    console.log(
      `[verify-r5-desktop] Running single-round Windows WebView2 desktop-smoke E2E verification (forceSoftwareGl=${forceSoftwareGl})...`,
    );
    e2eRun = await spawnDesktopRun(smokeBinaryPath, 'e2e', {
      useXvfb: false,
      forceSoftwareGl,
      extraEnv: { FS01_TEST_ALLOW_DIRECT_IO: '1' },
      timeoutMs: 120_000,
    });
    if (e2eRun.exitCode !== 0 || !e2eRun.report || !e2eRun.report.ok) {
      throw new Error(
        `Windows desktop-smoke E2E failed (exit=${e2eRun.exitCode}): ${JSON.stringify(e2eRun.report, null, 2)}\nSTDOUT:\n${e2eRun.stdout}\nSTDERR:\n${e2eRun.stderr}`,
      );
    }
    assertCleanDesktopRunReport(e2eRun.report, 'Windows Desktop Smoke E2E');
    const winMilestones = validateDesktopHostMilestones(e2eRun.report.hostMilestones, 'Windows Desktop Smoke E2E');
    gpuDetection = detectSoftwareGpuRun(e2eRun.report, { useXvfb: false, forceSoftwareGl });
    if (args.requireHwGpu && gpuDetection.softwareGpu) {
      throw new Error(
        `R5-G01 FAIL: --require-hw-gpu was requested on win32 but software rasterizer was detected (${JSON.stringify(gpuDetection.reasons)})`,
      );
    }
    console.log(
      `[verify-r5-desktop] Windows smoke milestones: shell=${winMilestones.spawnToShellReadyMs.toFixed(1)} ms, gpu=${winMilestones.spawnToGpuContextReadyMs.toFixed(1)} ms, fence=${winMilestones.spawnToFirstFrameFenceMs.toFixed(1)} ms, app=${winMilestones.spawnToAppReadyMs.toFixed(1)} ms, swGpu=${gpuDetection.softwareGpu}`,
    );
    if (!e2eRun.parquetDiskCheck?.validParquetMagic) {
      throw new Error(
        `Windows Parquet file on disk failed PAR1 magic validation: ${JSON.stringify(e2eRun.parquetDiskCheck)}`,
      );
    }
  } finally {
    rmSync(smokeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  const finalReport = {
    schemaVersion: 1,
    timestampIso: new Date().toISOString(),
    ok: true,
    platform: 'win32',
    launchMode: {
      useXvfb: false,
      forceSoftwareGl,
      hwGpuRequested: args.hwGpu,
      requireHwGpu: args.requireHwGpu,
    },
    gpuDetection,
    staticConfig,
    e2e: {
      ...e2eRun.report,
      parquetDiskCheck: e2eRun.parquetDiskCheck,
    },
  };
  await writeJsonReport(args.reportPath, finalReport);
  console.log(`[verify-r5-desktop] WINDOWS DESKTOP-SMOKE E2E GATE PASSED! Report written to ${args.reportPath}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.windowsSmoke) {
    await runWindowsSmokeGate(args);
    return;
  }
  assertLinuxHost();

  const useXvfb = !args.hwGpu;
  const forceSoftwareGl = args.forceSoftwareGpu || useXvfb;

  assertCommandAvailable('dpkg-deb', 'Install dpkg (e.g. `sudo apt-get install dpkg`).');
  assertCommandAvailable('file', 'Install file utility (e.g. `sudo apt-get install file`).');
  if (args.debPath && !existsSync(args.debPath)) {
    throw new Error(`--deb artifact not found at ${args.debPath}`);
  }
  if (args.requireOfficialDeb) {
    if (args.debPath) {
      resolveLinuxDebSelection({
        debPath: args.debPath,
        requireOfficialDeb: true,
      });
    } else if (!findOfficialTauriDeb()) {
      resolveLinuxDebSelection({
        debPath: null,
        officialDebPath: null,
        officialDebMtimeMs: null,
        binaryMtimeMs: 0,
        requireOfficialDeb: true,
      });
    }
  }
  if (useXvfb) {
    assertCommandAvailable('xvfb-run', 'Install xvfb (e.g. `sudo apt-get install xvfb`) or pass --hw-gpu on a live display.');
  } else if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error('--hw-gpu / FS_USE_HW_GPU=1 requires an active DISPLAY or WAYLAND_DISPLAY session.');
  }

  console.log('[verify-r5-desktop] Checking static Tauri & Cargo configuration...');
  const staticConfig = assertStaticConfig();

  if (!args.skipWebBuild) {
    console.log('[verify-r5-desktop] Building production frontend dist (`pnpm --dir apps/web run build:desktop`)...');
    runSyncChecked('pnpm', ['--dir', 'apps/web', 'run', 'build:desktop'], {
      env: { VITE_FS01_TAURI_BUILD: '1' },
      stripEnvKeys: PRODUCTION_BUILD_STRIP_ENV_KEYS,
    });
  }
  assertProductionWebDistClean(WEB_DIST_DIR);

  if (!args.skipRustTests) {
    console.log('[verify-r5-desktop] Running root workspace Rust tests (`cargo test --workspace --locked`)...');
    runSyncChecked('cargo', ['test', '--workspace', '--locked']);
    console.log('[verify-r5-desktop] Running desktop production Rust unit tests (`cargo test --locked`)...');
    runSyncChecked('cargo', ['test', '--manifest-path', join(TAURI_DIR, 'Cargo.toml'), '--locked']);
    console.log('[verify-r5-desktop] Running desktop smoke-feature Rust unit tests (`--features desktop-smoke`)...');
    runSyncChecked('cargo', [
      'test',
      '--manifest-path',
      join(TAURI_DIR, 'Cargo.toml'),
      '--features',
      'desktop-smoke',
      '--locked',
    ]);
  }

  const binaryPath = join(CARGO_TARGET_ROOT, 'release/fs01-desktop');
  const canReuseExistingBinary = shouldReuseExistingReleaseBinary({
    debPath: args.debPath,
    binaryExists: existsSync(binaryPath),
  });

  if (!canReuseExistingBinary) {
    console.log('[verify-r5-desktop] Building production release binary (`strip = "symbols"`, no smoke feature)...');
    runSyncChecked('cargo', [
      'build',
      '--manifest-path',
      join(TAURI_DIR, 'Cargo.toml'),
      '--release',
      '--locked',
    ], {
      stripEnvKeys: PRODUCTION_BUILD_STRIP_ENV_KEYS,
    });
  }

  if (!existsSync(binaryPath)) {
    throw new Error(`Expected release binary not found at ${binaryPath}`);
  }

  const officialDeb = args.debPath ? null : findOfficialTauriDeb();
  const officialDebMtimeMs = officialDeb ? statSync(officialDeb).mtimeMs : null;
  const binMtime = statSync(binaryPath).mtimeMs;
  const debSelection = resolveLinuxDebSelection({
    debPath: args.debPath,
    officialDebPath: officialDeb,
    officialDebMtimeMs,
    binaryMtimeMs: binMtime,
    requireOfficialDeb: args.requireOfficialDeb,
  });

  let debInfo;
  if (debSelection.mode === 'cli-deb') {
    console.log(`[verify-r5-desktop] Verifying caller-provided production .deb artifact (${debSelection.debPath})...`);
    debInfo = inspectLinuxDeb(debSelection.debPath, binaryPath, 'cli-deb');
  } else if (debSelection.mode === 'tauri-bundle-deb') {
    console.log(`[verify-r5-desktop] Reusing official Tauri .deb artifact (${debSelection.debPath})...`);
    debInfo = inspectLinuxDeb(debSelection.debPath, binaryPath, 'tauri-bundle-deb');
  } else {
    console.log('[verify-r5-desktop] Official Tauri .deb not found or stale; falling back to local dpkg-deb packaging...');
    debInfo = packageFallbackLinuxDeb(binaryPath, staticConfig.version);
  }
  console.log(
    `[verify-r5-desktop] Production .deb verified [packaging.source=${debInfo.source}]: ${debInfo.debPath} (${debInfo.debBytes} B = ${debInfo.debMegabytes} MB <= ${(DEB_SIZE_LIMIT_BYTES / 1_000_000).toFixed(3)} MB, binary=${debInfo.binaryBytes} B, stripped=${debInfo.strippedVerified}, smokeBackdoorStripped=${debInfo.smokeBackdoorStripped})`,
  );

  const smokeRoot = mkdtempSync(join(tmpdir(), 'fs01-desktop-smoke-build-'));
  let ttiRuns;
  let shellSummary;
  let gpuContextSummary;
  let firstFrameFenceSummary;
  let appSummary;
  let anySoftwareGpu;
  let ttiGateStatus;
  let e2eRun;
  try {
    const smokeBinaryPath = buildSmokeVerificationBinary(smokeRoot, binaryPath);

    const launchOpts = { useXvfb, forceSoftwareGl };
    const launchModeLabel = useXvfb ? 'xvfb-run (headless software GL)' : 'direct display (hardware GPU candidate)';
    console.log(`[verify-r5-desktop] Running ${args.runs} independent spawns via ${launchModeLabel} for Tauri TTI...`);

    ttiRuns = [];
    for (let i = 0; i < args.runs; i += 1) {
      const run = await spawnDesktopRun(smokeBinaryPath, 'tti', { ...launchOpts, timeoutMs: 60_000 });
      if (run.exitCode !== 0 || !run.report || !run.report.ok) {
        throw new Error(
          `TTI spawn #${i + 1} failed (exit=${run.exitCode}): ${JSON.stringify(run.report)}\nSTDERR:\n${run.stderr}`,
        );
      }
      assertCleanDesktopRunReport(run.report, `TTI spawn #${i + 1}`);
      const hm = run.report.hostMilestones;
      const validated = validateDesktopHostMilestones(hm, `TTI spawn #${i + 1}`);
      const gpuDetection = detectSoftwareGpuRun(run.report, launchOpts);
      ttiRuns.push({
        runIndex: i + 1,
        spawnToShellReadyMs: validated.spawnToShellReadyMs,
        spawnToGpuContextReadyMs: validated.spawnToGpuContextReadyMs,
        spawnToFirstFrameFenceMs: validated.spawnToFirstFrameFenceMs,
        spawnToAppReadyMs: validated.spawnToAppReadyMs,
        webShellReadyMs: validated.webShellReadyMs,
        webFirstFrameFenceMs: validated.webFirstFrameFenceMs,
        webAppReadyMs: validated.webAppReadyMs,
        bootFailed: validated.bootFailed,
        transport: hm.transport,
        backend: hm.backend,
        deferredNoHwGpu: gpuDetection.softwareGpu,
        softwareGpu: gpuDetection.softwareGpu,
        softwareGpuReasons: gpuDetection.reasons,
        gpuAdapterInfo: gpuDetection.renderer,
        serviceWorkerRegistrations: run.report.serviceWorkerRegistrations,
        consoleErrorCount: run.report.consoleErrors.length,
      });
      console.log(
        `  [run ${i + 1}/${args.runs}] shell=${validated.spawnToShellReadyMs.toFixed(1)} ms, gpu=${validated.spawnToGpuContextReadyMs.toFixed(1)} ms, fence=${validated.spawnToFirstFrameFenceMs.toFixed(1)} ms, app=${validated.spawnToAppReadyMs.toFixed(1)} ms, backend=${hm.backend}, transport=${hm.transport}, swGpu=${gpuDetection.softwareGpu}`,
      );
    }

    shellSummary = summarizeTimings(ttiRuns.map((r) => r.spawnToShellReadyMs));
    gpuContextSummary = summarizeTimings(ttiRuns.map((r) => r.spawnToGpuContextReadyMs));
    firstFrameFenceSummary = summarizeTimings(ttiRuns.map((r) => r.spawnToFirstFrameFenceMs));
    appSummary = summarizeTimings(ttiRuns.map((r) => r.spawnToAppReadyMs));
    anySoftwareGpu = args.forceSoftwareGpu || ttiRuns.some((r) => r.softwareGpu);
    if (args.requireHwGpu && anySoftwareGpu) {
      throw new Error(
        `R5-G01 FAIL: --require-hw-gpu was requested but software rasterizer was detected (${JSON.stringify(ttiRuns.map((r) => r.softwareGpuReasons))})`,
      );
    }
    const ttiWithinRef = shellSummary.p95Ms <= SHELL_READY_P95_LIMIT_MS && appSummary.p95Ms <= APP_READY_P95_LIMIT_MS;
    ttiGateStatus = anySoftwareGpu
      ? 'DEFERRED_NO_HW_GPU'
      : (ttiWithinRef ? 'PASS' : (args.requireHwGpu ? 'FAIL' : 'TELEMETRY_REPORT_ONLY'));
    console.log(
      `[telemetry] Tauri TTI (${args.requireHwGpu ? 'hard-gate --require-hw-gpu' : 'telemetry'}): status=${ttiGateStatus}, shell p95=${shellSummary.p95Ms}ms (limit ${SHELL_READY_P95_LIMIT_MS}ms), gpu p95=${gpuContextSummary.p95Ms}ms, fence p95=${firstFrameFenceSummary.p95Ms}ms, app p95=${appSummary.p95Ms}ms (limit ${APP_READY_P95_LIMIT_MS}ms)`,
    );
    if (args.requireHwGpu && !ttiWithinRef) {
      throw new Error(
        `R5-G01 FAIL: Tauri hardware-GPU TTI exceeded threshold (shell p95=${shellSummary.p95Ms}ms > ${SHELL_READY_P95_LIMIT_MS}ms or app p95=${appSummary.p95Ms}ms > ${APP_READY_P95_LIMIT_MS}ms)`,
      );
    }

    console.log(`[verify-r5-desktop] Running full real-host E2E verification via ${launchModeLabel}...`);
    e2eRun = await spawnDesktopRun(smokeBinaryPath, 'e2e', {
      ...launchOpts,
      extraEnv: { FS01_TEST_ALLOW_DIRECT_IO: '1' },
      timeoutMs: 90_000,
    });
    if (e2eRun.exitCode !== 0 || !e2eRun.report || !e2eRun.report.ok) {
      throw new Error(
        `Desktop E2E failed (exit=${e2eRun.exitCode}): ${JSON.stringify(e2eRun.report, null, 2)}\nSTDERR:\n${e2eRun.stderr}`,
      );
    }
    assertCleanDesktopRunReport(e2eRun.report, 'Desktop E2E');
    const e2eMilestones = validateDesktopHostMilestones(e2eRun.report.hostMilestones, 'Desktop E2E');
    console.log(
      `[verify-r5-desktop] Desktop E2E milestones: shell=${e2eMilestones.spawnToShellReadyMs.toFixed(1)} ms, gpu=${e2eMilestones.spawnToGpuContextReadyMs.toFixed(1)} ms, fence=${e2eMilestones.spawnToFirstFrameFenceMs.toFixed(1)} ms, app=${e2eMilestones.spawnToAppReadyMs.toFixed(1)} ms`,
    );
    if (!e2eRun.parquetDiskCheck?.validParquetMagic) {
      throw new Error(`Parquet file on disk failed PAR1 magic validation: ${JSON.stringify(e2eRun.parquetDiskCheck)}`);
    }
  } finally {
    rmSync(smokeRoot, { recursive: true, force: true });
  }

  const finalReport = {
    schemaVersion: 1,
    timestampIso: new Date().toISOString(),
    ok: true,
    launchMode: {
      useXvfb,
      forceSoftwareGl,
      hwGpuRequested: args.hwGpu,
      requireHwGpu: args.requireHwGpu,
      requireOfficialDeb: args.requireOfficialDeb,
    },
    staticConfig,
    packaging: debInfo,
    tti: {
      runs: args.runs,
      gateStatus: ttiGateStatus,
      deferredNoHwGpu: anySoftwareGpu,
      limits: {
        shellReadyP95Ms: SHELL_READY_P95_LIMIT_MS,
        appReadyP95Ms: APP_READY_P95_LIMIT_MS,
      },
      spawnToShellReady: shellSummary,
      spawnToGpuContextReady: gpuContextSummary,
      spawnToFirstFrameFence: firstFrameFenceSummary,
      spawnToAppReady: appSummary,
      samples: ttiRuns,
    },
    e2e: {
      ...e2eRun.report,
      parquetDiskCheck: e2eRun.parquetDiskCheck,
    },
  };

  await writeJsonReport(args.reportPath, finalReport);
  console.log(
    `[verify-r5-desktop] ALL R5-1 DESKTOP GATES PASSED (${ttiGateStatus}, packaging.source=${debInfo.source})! Report written to ${args.reportPath}`,
  );
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    console.error('[verify-r5-desktop] FAILED:', err);
    process.exit(1);
  });
}
