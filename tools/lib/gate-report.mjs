import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, totalmem } from 'node:os';
import { dirname } from 'node:path';
import { ROOT } from './chrome.mjs';

export function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function errorInfo(error) {
  return {
    name: error?.name ? String(error.name) : 'Error',
    message: error?.message ? String(error.message) : String(error),
    stack: error?.stack ? String(error.stack).split('\n').slice(0, 8).join('\n') : null,
  };
}

/** Nearest-rank percentile (R4-F25): never drops the worst sample when n is small. */
export function nearestRankPercentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[idx];
}

export const percentile = nearestRankPercentile;

export function summarizeTimings(values, decimals = 2) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length === 0
    ? 0
    : (sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2);
  const round = (n) => Number(n.toFixed(decimals));
  return {
    count: sorted.length,
    minMs: sorted.length ? round(sorted[0]) : 0,
    medianMs: round(median),
    p95Ms: round(nearestRankPercentile(sorted, 0.95)),
    maxMs: sorted.length ? round(sorted[sorted.length - 1]) : 0,
  };
}

export function createGateRecorder({ logDetailOnPass = true, checks = [] } = {}) {
  function record(name, ok, detail = null, ms = null) {
    const passed = Boolean(ok);
    const entry = ms !== null
      ? { name, ok: passed, ms, detail }
      : { name, ok: passed, detail };
    checks.push(entry);
    const msTag = typeof ms === 'number' ? ` (${(ms / 1000).toFixed(1)}s)` : '';
    const showDetail = Boolean(detail) && (logDetailOnPass || !passed);
    console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${msTag}${showDetail ? '  ' + JSON.stringify(detail) : ''}`);
    return passed;
  }

  return {
    checks,
    record,
    passedCount: () => checks.filter((c) => c.ok).length,
    allPassed: () => checks.length > 0 && checks.every((c) => c.ok),
    summary: () => ({
      passed: checks.filter((c) => c.ok).length,
      total: checks.length,
      ok: checks.length > 0 && checks.every((c) => c.ok),
    }),
  };
}

export async function writeJsonReport(reportPath, report, { trailingNewline = false } = {}) {
  await mkdir(dirname(reportPath), { recursive: true });
  const text = JSON.stringify(report, null, 2) + (trailingNewline ? '\n' : '');
  await writeFile(reportPath, text);
}

export async function finalizeGateReport({
  reportPath,
  report,
  label = null,
  checks = null,
  trailingNewline = false,
} = {}) {
  await writeJsonReport(reportPath, report, { trailingNewline });
  const list = checks || report.checks || [];
  if (label) {
    const passed = list.filter((c) => c.ok).length;
    const status = report.ok ? 'PASS' : 'FAIL';
    console.log(`\n${label}: ${passed}/${list.length} checks ${status} -> ${reportPath}`);
  }
  if (!report.ok) {
    process.exitCode = 1;
  }
}

export function detectPhysicalCores(logicalCores) {
  try {
    const out = execSync('lscpu -p=CORE,SOCKET', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const pairs = new Set();
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      pairs.add(trimmed);
    }
    if (pairs.size > 0) return pairs.size;
  } catch { /* fallback to /proc/cpuinfo */ }
  try {
    if (existsSync('/proc/cpuinfo')) {
      const text = readFileSync('/proc/cpuinfo', 'utf8');
      const pairs = new Set();
      let phys = null;
      let core = null;
      for (const line of text.split('\n')) {
        if (!line.trim()) {
          if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
          phys = null;
          core = null;
          continue;
        }
        const mPhys = /^physical id\s*:\s*(\d+)/.exec(line);
        if (mPhys) phys = mPhys[1];
        const mCore = /^core id\s*:\s*(\d+)/.exec(line);
        if (mCore) core = mCore[1];
      }
      if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
      if (pairs.size > 0) return pairs.size;
    }
  } catch { /* fallback */ }
  return logicalCores;
}

export function detectEnvironmentThrottling(gpuInfo = null) {
  const parts = ['CPU/network unthrottled (CDP throttling disabled)'];
  try {
    const govPath = '/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor';
    if (existsSync(govPath)) {
      const gov = readFileSync(govPath, 'utf8').trim();
      if (gov) parts.push(`governor=${gov}`);
    }
  } catch { /* ignore */ }
  let runtimeEnv = process.env.GITHUB_ACTIONS ? 'github-actions' : process.platform;
  try {
    if (existsSync('/proc/version')) {
      const pv = readFileSync('/proc/version', 'utf8');
      if (/microsoft|wsl/i.test(pv)) runtimeEnv = 'WSL2';
    }
  } catch { /* ignore */ }

  const adapterInfo = gpuInfo?.adapter?.info;
  if (adapterInfo) {
    const mode = adapterInfo.isFallbackAdapter
      ? `software fallback adapter (${adapterInfo.vendor || 'unknown'}/${adapterInfo.architecture || 'unknown'})`
      : `hardware GPU (${adapterInfo.vendor || 'unknown'}/${adapterInfo.device || adapterInfo.architecture || 'unknown'})`;
    parts.push(`${mode} in headless ${runtimeEnv}`);
  } else if (gpuInfo?.deferredNoHwGpu) {
    const adapterDesc = typeof gpuInfo.gpuAdapterInfo === 'string'
      ? gpuInfo.gpuAdapterInfo
      : gpuInfo.gpuAdapterInfo?.description;
    const desc = adapterDesc || gpuInfo.webglRenderer || 'software fallback';
    parts.push(`software GPU (${desc}) in headless ${runtimeEnv}`);
  } else if (gpuInfo?.backend) {
    const adapterDesc = typeof gpuInfo.gpuAdapterInfo === 'string'
      ? gpuInfo.gpuAdapterInfo
      : gpuInfo.gpuAdapterInfo?.description;
    parts.push(`hardware GPU (${gpuInfo.backend}${adapterDesc ? ': ' + adapterDesc : ''}) in headless ${runtimeEnv}`);
  } else {
    parts.push(`headless ${runtimeEnv}`);
  }
  return parts.join('; ');
}

export function collectHostMetadata({
  root = ROOT,
  width = 1280,
  height = 720,
  dpr = 1,
  gpuInfo = null,
} = {}) {
  const cpuList = cpus();
  const logicalCores = cpuList.length;
  const physicalCores = detectPhysicalCores(logicalCores);
  let gitHash = 'unknown';
  try {
    gitHash = execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim();
  } catch { /* ignore */ }
  let osPretty = `${process.platform} ${process.arch}`;
  try {
    osPretty = execSync('uname -srmo', { encoding: 'utf8' }).trim();
  } catch { /* ignore */ }
  return {
    cpuModel: cpuList[0]?.model || 'unknown',
    physicalCores,
    logicalCores,
    memoryBytes: totalmem(),
    memoryGiB: Number((totalmem() / (1024 ** 3)).toFixed(2)),
    os: osPretty,
    nodeVersion: process.version,
    gitHash,
    viewportWidth: width,
    viewportHeight: height,
    dpr,
    throttling: detectEnvironmentThrottling(gpuInfo),
  };
}
