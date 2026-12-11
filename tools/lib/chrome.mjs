import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export const CANDIDATES = [
  process.env.CHROME_PATH,
  process.env.GOOGLE_CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);

export const WEBGPU_HW_FLAGS = Object.freeze(['--enable-unsafe-webgpu']);

export const WEBGPU_SWIFTSHADER_FLAGS = Object.freeze([
  '--enable-unsafe-webgpu',
  '--use-angle=vulkan',
  '--enable-features=Vulkan',
  '--use-vulkan=swiftshader',
  '--enable-unsafe-swiftshader',
]);

export const SWIFTSHADER_WEBGL_FLAGS = Object.freeze([
  '--enable-unsafe-swiftshader',
  '--use-angle=swiftshader',
]);

export const DEFAULT_VERIFY_TIMEOUT_MS = Number(process.env.FS_VERIFY_TIMEOUT_MS) || 600_000;

export const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

export class BrowserEnvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BrowserEnvError';
  }
}

export function findChrome() {
  const explicit = process.env.CHROME_PATH || process.env.GOOGLE_CHROME_BIN;
  if (explicit) return existsSync(explicit) ? explicit : null;
  return CANDIDATES.find((candidate) => existsSync(candidate)) || null;
}

export function requiredChrome(argv = process.argv) {
  return process.env.FS_REQUIRE_CHROME === '1'
    || process.env.FS_REQUIRE_CHROME === 'true'
    || process.env.CI === '1'
    || process.env.CI === 'true'
    || (Array.isArray(argv) && argv.includes('--require-chrome'));
}

export function isHwGpuEnabled() {
  return process.env.FS_USE_HW_GPU === '1' || process.env.FS_USE_HW_GPU === 'true';
}

export function getGpuFlags(mode = 'webgpu-auto') {
  if (mode === 'webgpu-auto' || mode === 'auto') {
    return isHwGpuEnabled() ? [...WEBGPU_HW_FLAGS] : [...WEBGPU_SWIFTSHADER_FLAGS];
  }
  if (mode === 'webgpu-swiftshader') return [...WEBGPU_SWIFTSHADER_FLAGS];
  if (mode === 'webgpu-hw') return [...WEBGPU_HW_FLAGS];
  if (mode === 'webgl-swiftshader' || mode === 'swiftshader') return [...SWIFTSHADER_WEBGL_FLAGS];
  if (mode === 'none') return [];
  throw new Error(`Unknown Chrome GPU mode: ${mode}`);
}

export function browserGate(label, { required = requiredChrome() } = {}) {
  const explicitSkip = process.env.FS_SKIP_BROWSER === '1' || process.env.FS_SKIP_BROWSER === 'true';
  if (explicitSkip && required) {
    console.error('FAIL ' + label + ': FS_SKIP_BROWSER=1 conflicts with --require-chrome / FS_REQUIRE_CHROME=1');
    process.exit(1);
  }
  if (explicitSkip) {
    console.log('SKIP ' + label + ': FS_SKIP_BROWSER=1');
    process.exit(0);
  }
  const chromePath = findChrome();
  if (!chromePath) {
    const message = label + ': no Chrome/Chromium binary found (set CHROME_PATH to enable)';
    if (required) {
      console.error('FAIL ' + message);
      process.exit(1);
    }
    console.log('SKIP ' + message);
    process.exit(0);
  }
  if (typeof WebSocket !== 'function') {
    const message = label + ': global WebSocket requires Node >= 21 (current ' + process.version + ')';
    if (required) {
      console.error('FAIL ' + message);
      process.exit(1);
    }
    console.log('SKIP ' + message);
    process.exit(0);
  }
  return chromePath;
}

export function getChromeCliVersion(chromePath) {
  const res = spawnSync(chromePath, ['--version'], { encoding: 'utf8' });
  return {
    cliVersion: res.status === 0 ? res.stdout.trim() : null,
    cliError: res.status === 0 ? null : res.stderr.trim(),
  };
}

export function readDevToolsPortSync(profile) {
  try {
    const lines = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
    const port = Number(lines[0]);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

export async function waitForDevToolsPort(profile, {
  attempts = 120,
  delayMs = 100,
  getStderr = null,
  errorClass: ErrorCtor = Error,
  errorMessage = null,
} = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const port = readDevToolsPortSync(profile);
    if (port) return port;
    await sleep(delayMs);
  }
  const rawTail = getStderr ? String(getStderr() ?? '').trim() : '';
  const tail = rawTail ? `: ${rawTail.slice(-800).trim()}` : '';
  const baseMessage = errorMessage || 'Timed out waiting for Chrome DevToolsActivePort';
  throw new ErrorCtor(`${baseMessage}${tail}`);
}

export function buildChromeArgs({
  profile,
  width = 1440,
  height = 900,
  url = 'about:blank',
  gpuMode = 'webgpu-auto',
  flags = null,
  extraFlags = [],
}) {
  const resolvedGpuFlags = Array.isArray(flags) ? flags : getGpuFlags(gpuMode);
  return [
    '--headless=new',
    '--hide-scrollbars',
    '--mute-audio',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    ...resolvedGpuFlags,
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    ...extraFlags,
    url,
  ];
}

export function createWatchdog({
  label,
  timeoutMs = DEFAULT_VERIFY_TIMEOUT_MS,
  cleanups = new Set(),
  exitCode = 2,
  formatMessage = null,
} = {}) {
  let timer = setTimeout(() => {
    Promise.allSettled(Array.from(cleanups, (fn) => fn())).finally(() => {
      const msg = formatMessage
        ? formatMessage(timeoutMs)
        : `FATAL ${label} timed out after ${timeoutMs} ms`;
      console.error(msg);
      process.exit(exitCode);
    });
  }, timeoutMs);

  return {
    cleanups,
    timeoutMs,
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

export async function launchChromeProcess({
  chromePath,
  profilePrefix = 'fs-chrome-',
  width = 1440,
  height = 900,
  url = 'about:blank',
  gpuMode = 'webgpu-auto',
  flags = null,
  extraFlags = [],
  stderrLimit = 16000,
  onStderrLine = null,
  onUnexpectedExit = null,
  cleanups = null,
  cleanupDelayMs = 150,
  devToolsPortAttempts = 120,
  devToolsPortDelayMs = 100,
  errorClass: ErrorCtor = Error,
  devToolsErrorMessage = null,
} = {}) {
  if (!chromePath) throw new ErrorCtor('no Chrome/Chromium path');
  const profile = mkdtempSync(join(tmpdir(), profilePrefix));
  const args = buildChromeArgs({
    profile,
    width,
    height,
    url,
    gpuMode,
    flags,
    extraFlags,
  });

  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderrTail = '';
  let stderrLineBuf = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderrTail = (stderrTail + text).slice(-stderrLimit);
    if (onStderrLine) {
      stderrLineBuf += text;
      const lines = stderrLineBuf.split('\n');
      stderrLineBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) onStderrLine(trimmed);
      }
    }
  });

  let closed = false;
  let beforeKill = null;

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    if (cleanups) cleanups.delete(cleanup);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    if (onStderrLine && stderrLineBuf.trim()) {
      const remaining = stderrLineBuf.trim();
      stderrLineBuf = '';
      try { onStderrLine(remaining); } catch {}
    }
    if (beforeKill) {
      try { beforeKill(); } catch {}
    }
    try { child.kill('SIGKILL'); } catch {}
    await sleep(cleanupDelayMs);
    try { rmSync(profile, { recursive: true, force: true }); } catch {}
  };

  const onSigInt = () => { cleanup().finally(() => process.exit(130)); };
  const onSigTerm = () => { cleanup().finally(() => process.exit(143)); };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  if (cleanups) cleanups.add(cleanup);

  child.once('exit', (code, signal) => {
    if (!closed && onUnexpectedExit) {
      onUnexpectedExit(code, signal);
    }
  });

  try {
    const port = await waitForDevToolsPort(profile, {
      attempts: devToolsPortAttempts,
      delayMs: devToolsPortDelayMs,
      getStderr: () => stderrTail,
      errorClass: ErrorCtor,
      errorMessage: devToolsErrorMessage,
    });
    return {
      child,
      profile,
      port,
      getStderr: () => stderrTail,
      isClosed: () => closed,
      setBeforeKill(fn) { beforeKill = fn; },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
