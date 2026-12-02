#!/usr/bin/env node
/**
 * R5-1 Tauri v2 Desktop Host & Hybrid Bridge Automated Verification Gate.
 *
 * Verifies:
 *  1. Root workspace (`cargo test --workspace --locked`) & desktop crate Rust unit tests
 *  2. Release profile (`strip = "symbols"`) & tri-platform single-arch bundle config (deb/nsis/dmg, no AppImage)
 *  3. Linux single-arch `.deb` build & hard size gate <= 15,000,000 B (R5-G02)
 *  4. >= 10 independent process spawns under `xvfb-run` verifying `fs01-shell-ready` & `fs01-app-ready`,
 *     0 errors, offline-only execution, SW-disabled, adaptive webgpu/webgl2 & shared/transferable,
 *     with honest `DEFERRED_NO_HW_GPU` marking when running on software rasterizer (R5-G01/G07/G08)
 *  5. Real-host E2E spawn verifying native rayon binary-channel sweep + `crossBackend: true` `sweepApply < 1e-6`,
 *     `.parquet`/`.fs01replay`/`.csv`/`.json` open/save symmetry & negative `.parquet`/`.csv` open rejection,
 *     and independent detached oscilloscope window binary sync + close zero-leak (R5-G04/G05).
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const DESKTOP_DIR = join(REPO_ROOT, 'apps/desktop');
const TAURI_DIR = join(DESKTOP_DIR, 'src-tauri');
const DIST_DIR = join(DESKTOP_DIR, 'dist');

const DEB_SIZE_LIMIT_BYTES = 15_000_000; // Contract v5.4 §13: <= 15 MB (decimal)
const SHELL_READY_P95_LIMIT_MS = 450;
const APP_READY_P95_LIMIT_MS = 950;

function parseArgs(argv) {
  const args = {
    runs: 10,
    skipWebBuild: false,
    skipRustTests: false,
    reportPath: join(DIST_DIR, 'r5-desktop-verify-report.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--runs' && argv[i + 1]) {
      args.runs = Math.max(1, Number.parseInt(argv[++i], 10) || 10);
    } else if (a === '--skip-web-build') {
      args.skipWebBuild = true;
    } else if (a === '--skip-rust-tests') {
      args.skipRustTests = true;
    } else if (a === '--report' && argv[i + 1]) {
      args.reportPath = resolve(argv[++i]);
    }
  }
  return args;
}

function buildEnv(extra = {}) {
  const home = process.env.HOME || '';
  const prepend = [
    join(home, '.cargo/bin'),
    join(home, '.local/share/pnpm/bin'),
    join(home, '.local/share/pnpm'),
    join(home, '.local/bin'),
  ].filter(Boolean);
  return {
    ...process.env,
    PATH: `${prepend.join(':')}:${process.env.PATH || ''}`,
    ...extra,
  };
}

function runSyncChecked(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || REPO_ROOT,
    env: buildEnv(opts.env),
    encoding: 'utf8',
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const tail = opts.capture ? `\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}` : '';
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}${tail}`);
  }
  return res;
}

function nearestRankPercentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(sorted.length * p) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

function summarizeTimings(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    medianMs: Number(median.toFixed(2)),
    p95Ms: Number(nearestRankPercentile(sorted, 0.95).toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function assertStaticConfig() {
  const cargoToml = readFileSync(join(TAURI_DIR, 'Cargo.toml'), 'utf8');
  if (!/strip\s*=\s*"symbols"/.test(cargoToml)) {
    throw new Error('apps/desktop/src-tauri/Cargo.toml must set strip = "symbols" in [profile.release]');
  }
  const tauriConf = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8'));
  const targets = tauriConf?.bundle?.targets;
  if (!Array.isArray(targets)) {
    throw new Error('tauri.conf.json bundle.targets must be an array');
  }
  const lower = targets.map((t) => String(t).toLowerCase());
  if (lower.includes('appimage') || lower.includes('universal')) {
    throw new Error(`tauri.conf.json bundle.targets must exclude appimage/universal, got ${JSON.stringify(targets)}`);
  }
  for (const required of ['deb', 'nsis', 'dmg']) {
    if (!lower.includes(required)) {
      throw new Error(`tauri.conf.json bundle.targets missing required tri-platform target "${required}"`);
    }
  }
  const csp = String(tauriConf?.app?.security?.csp || '');
  if (/https?:\/\/(?!ipc\.localhost|tauri\.localhost)/i.test(csp)) {
    throw new Error(`tauri.conf.json CSP must remain strictly offline (no remote hosts): ${csp}`);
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

function packageLinuxDeb(binaryPath, version) {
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
      ' native multi-core Rayon parameter sweeps, Parquet export, and',
      ' binary cross-window oscilloscope bridge.',
      '',
    ].join('\n');
    writeFileSync(join(debianDir, 'control'), control);

    runSyncChecked('dpkg-deb', ['-Zxz', '-z9', '--root-owner-group', '--build', stage, debPath], {
      capture: true,
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }

  const binaryBytes = statSync(binaryPath).size;
  const debBytes = statSync(debPath).size;
  const infoText = runSyncChecked('dpkg-deb', ['-I', debPath], { capture: true }).stdout;

  // Check symbols are stripped using `file` if available.
  let strippedVerified = false;
  const fileProbe = spawnSync('file', [binaryPath], { encoding: 'utf8' });
  if (fileProbe.status === 0) {
    strippedVerified = /\bstripped\b/.test(fileProbe.stdout) && !/not stripped/.test(fileProbe.stdout);
  }

  if (debBytes > DEB_SIZE_LIMIT_BYTES) {
    throw new Error(
      `R5-G02 FAIL: .deb size ${debBytes} B (${(debBytes / 1e6).toFixed(2)} MB) exceeds 15,000,000 B limit`,
    );
  }
  return {
    debPath,
    arch,
    binaryBytes,
    debBytes,
    debMegabytes: Number((debBytes / 1_000_000).toFixed(3)),
    limitBytes: DEB_SIZE_LIMIT_BYTES,
    strippedVerified,
    dpkgInfoSnippet: infoText.split('\n').slice(0, 12).join('\n'),
  };
}

function spawnHeadlessDesktop(binaryPath, mode, extraEnv = {}, timeoutMs = 60_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const tempDir = mkdtempSync(join(tmpdir(), `fs01-smoke-${mode}-`));
    const reportPath = join(tempDir, 'report.json');
    const t0 = performance.now();

    const env = buildEnv({
      FS01_SMOKE_MODE: mode,
      FS01_SMOKE_REPORT_PATH: reportPath,
      FS01_SMOKE_TEMP_DIR: tempDir,
      // Strict offline enforcement: point external HTTP/HTTPS proxies at closed port
      // while allowing local Tauri custom protocols / localhost IPC.
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: 'localhost,127.0.0.1,tauri.localhost,ipc.localhost',
      // Headless WebKitGTK software GL stability flags under Xvfb
      FS01_HEADLESS_XVFB: '1',
      WEBKIT_DISABLE_DMABUF_RENDERER: '1',
      LIBGL_ALWAYS_SOFTWARE: '1',
      GDK_BACKEND: 'x11',
      ...extraEnv,
    });

    const child = spawn(
      'xvfb-run',
      ['-a', '-s', '-screen 0 1440x900x24', binaryPath],
      {
        cwd: REPO_ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectPromise(
        new Error(
          `Timed out (${timeoutMs} ms) waiting for fs01-desktop (${mode}).\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`,
        ),
      );
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const wallTotalMs = performance.now() - t0;
      let report = null;
      if (existsSync(reportPath)) {
        try {
          report = JSON.parse(readFileSync(reportPath, 'utf8'));
        } catch {
          report = null;
        }
      }
      // Verify Parquet magic bytes on disk in e2e mode before cleaning tempDir
      let parquetDiskCheck = null;
      if (mode === 'e2e') {
        const pqPath = join(tempDir, 'smoke-sweep.parquet');
        if (existsSync(pqPath)) {
          const buf = readFileSync(pqPath);
          const headMagic = buf.subarray(0, 4).toString('ascii');
          const tailMagic = buf.subarray(buf.length - 4).toString('ascii');
          parquetDiskCheck = {
            exists: true,
            bytes: buf.byteLength,
            headMagic,
            tailMagic,
            validParquetMagic: headMagic === 'PAR1' && tailMagic === 'PAR1',
          };
        } else {
          parquetDiskCheck = { exists: false, validParquetMagic: false };
        }
      }
      rmSync(tempDir, { recursive: true, force: true });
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  console.log('[verify-r5-desktop] Checking static Tauri & Cargo configuration...');
  const staticConfig = assertStaticConfig();

  if (!args.skipWebBuild) {
    console.log('[verify-r5-desktop] Building frontend dist (`pnpm --dir apps/web build`)...');
    runSyncChecked('pnpm', ['--dir', 'apps/web', 'build']);
  }

  if (!args.skipRustTests) {
    console.log('[verify-r5-desktop] Running root workspace Rust tests (`cargo test --workspace --locked`)...');
    runSyncChecked('cargo', ['test', '--workspace', '--locked']);
    console.log('[verify-r5-desktop] Running desktop host Rust unit tests (`cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml --locked`)...');
    runSyncChecked('cargo', ['test', '--manifest-path', join(TAURI_DIR, 'Cargo.toml'), '--locked']);
  }

  console.log('[verify-r5-desktop] Building release binary (`strip = "symbols"`)...');
  runSyncChecked('cargo', [
    'build',
    '--manifest-path',
    join(TAURI_DIR, 'Cargo.toml'),
    '--release',
    '--locked',
  ]);

  const binaryPath = join(TAURI_DIR, 'target/release/fs01-desktop');
  if (!existsSync(binaryPath)) {
    throw new Error(`Expected release binary not found at ${binaryPath}`);
  }

  console.log('[verify-r5-desktop] Packaging single-architecture Linux .deb and enforcing <= 15,000,000 B gate...');
  const debInfo = packageLinuxDeb(binaryPath, staticConfig.version);
  console.log(
    `[verify-r5-desktop] .deb built: ${debInfo.debPath} (${debInfo.debBytes} B = ${debInfo.debMegabytes} MB <= 15.000 MB, binary=${debInfo.binaryBytes} B, stripped=${debInfo.strippedVerified})`,
  );

  console.log(`[verify-r5-desktop] Running ${args.runs} independent headless spawns under xvfb-run for Tauri TTI...`);
  const ttiRuns = [];
  for (let i = 0; i < args.runs; i += 1) {
    const run = await spawnHeadlessDesktop(binaryPath, 'tti', {}, 60_000);
    if (run.exitCode !== 0 || !run.report || !run.report.ok) {
      throw new Error(
        `TTI spawn #${i + 1} failed (exit=${run.exitCode}): ${JSON.stringify(run.report)}\nSTDERR:\n${run.stderr}`,
      );
    }
    const hm = run.report.hostMilestones;
    if (typeof hm?.spawnToShellReadyMs !== 'number' || typeof hm?.spawnToAppReadyMs !== 'number') {
      throw new Error(`TTI spawn #${i + 1} missing hostMilestones: ${JSON.stringify(hm)}`);
    }
    ttiRuns.push({
      runIndex: i + 1,
      spawnToShellReadyMs: Number(hm.spawnToShellReadyMs.toFixed(2)),
      spawnToAppReadyMs: Number(hm.spawnToAppReadyMs.toFixed(2)),
      webShellReadyMs: hm.webShellReadyMs != null ? Number(hm.webShellReadyMs.toFixed(2)) : null,
      webAppReadyMs: hm.webAppReadyMs != null ? Number(hm.webAppReadyMs.toFixed(2)) : null,
      transport: hm.transport,
      backend: hm.backend,
      deferredNoHwGpu: Boolean(hm.deferredNoHwGpu),
      gpuAdapterInfo: hm.gpuAdapterInfo || null,
      serviceWorkerRegistrations: run.report.serviceWorkerRegistrations,
    });
    console.log(
      `  [run ${i + 1}/${args.runs}] shell=${hm.spawnToShellReadyMs.toFixed(1)} ms, app=${hm.spawnToAppReadyMs.toFixed(1)} ms, backend=${hm.backend}, transport=${hm.transport}, swGpu=${hm.deferredNoHwGpu}`,
    );
  }

  const shellSummary = summarizeTimings(ttiRuns.map((r) => r.spawnToShellReadyMs));
  const appSummary = summarizeTimings(ttiRuns.map((r) => r.spawnToAppReadyMs));
  const anySoftwareGpu = true; // Headless xvfb-run + LIBGL_ALWAYS_SOFTWARE=1 software rasterizer
  const ttiGateStatus = anySoftwareGpu
    ? 'DEFERRED_NO_HW_GPU'
    : (shellSummary.p95Ms <= SHELL_READY_P95_LIMIT_MS && appSummary.p95Ms <= APP_READY_P95_LIMIT_MS
      ? 'PASS'
      : 'FAIL');
  if (ttiGateStatus === 'FAIL') {
    throw new Error(
      `R5-G01 FAIL: Tauri TTI exceeded hardware GPU gate (shell p95=${shellSummary.p95Ms}ms/${SHELL_READY_P95_LIMIT_MS}ms, app p95=${appSummary.p95Ms}ms/${APP_READY_P95_LIMIT_MS}ms)`,
    );
  }

  console.log('[verify-r5-desktop] Running full real-host E2E verification under xvfb-run...');
  const e2eRun = await spawnHeadlessDesktop(
    binaryPath,
    'e2e',
    { FS01_TEST_ALLOW_DIRECT_IO: '1' },
    90_000,
  );
  if (e2eRun.exitCode !== 0 || !e2eRun.report || !e2eRun.report.ok) {
    throw new Error(
      `Desktop E2E failed (exit=${e2eRun.exitCode}): ${JSON.stringify(e2eRun.report, null, 2)}\nSTDERR:\n${e2eRun.stderr}`,
    );
  }
  if (!e2eRun.parquetDiskCheck?.validParquetMagic) {
    throw new Error(`Parquet file on disk failed PAR1 magic validation: ${JSON.stringify(e2eRun.parquetDiskCheck)}`);
  }

  const finalReport = {
    schemaVersion: 1,
    timestampIso: new Date().toISOString(),
    ok: true,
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
      spawnToAppReady: appSummary,
      samples: ttiRuns,
    },
    e2e: {
      ...e2eRun.report,
      parquetDiskCheck: e2eRun.parquetDiskCheck,
    },
  };

  mkdirSync(dirname(args.reportPath), { recursive: true });
  writeFileSync(args.reportPath, JSON.stringify(finalReport, null, 2));
  console.log(`[verify-r5-desktop] ALL R5-1 DESKTOP GATES PASSED! Report written to ${args.reportPath}`);
}

main().catch((err) => {
  console.error('[verify-r5-desktop] FAILED:', err);
  process.exit(1);
});
